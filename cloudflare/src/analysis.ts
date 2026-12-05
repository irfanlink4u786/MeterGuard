// Server-side analysis: one query per request instead of pulling tens of thousands of rows into the browser.
import { evaluate, VERDICT_INFO, RULES } from '../../shared/verdict';
import { ApiError, allRegions, isAdmin, regionKeys, type Caller } from './query';

const scopeClause = (c: Caller, col = 's.site_code') =>
  allRegions(c) ? { sql: '', params: [] as unknown[] } : { sql: ` AND ${col} IN (SELECT site_code FROM site_scope WHERE region_key IN (SELECT value FROM json_each(?)))`, params: [regionKeys(c)] };

// Latest billing cycle per site, the cycle before it, and the last two readings inside the latest cycle
// (or the last two readings overall when no bill baseline has been loaded).
const SITES_SQL = (scope: string) => `
WITH cyc AS (
  SELECT c.*, row_number() OVER (PARTITION BY c.site_id ORDER BY c.billing_month DESC) AS rn FROM meter_billing_cycles c
), cur AS (SELECT * FROM cyc WHERE rn = 1), prev AS (SELECT * FROM cyc WHERE rn = 2),
rd AS (
  SELECT r.site_id, r.reading_at, r.total_register,
         row_number() OVER (PARTITION BY r.site_id ORDER BY r.reading_at DESC, r.id DESC) AS rn,
         count(*) OVER (PARTITION BY r.site_id) AS n
  FROM meter_readings r LEFT JOIN cur ON cur.site_id = r.site_id
  WHERE r.total_register IS NOT NULL
    AND (cur.site_id IS NULL OR (r.reading_at > cur.reading_date AND (cur.next_reading_date IS NULL OR r.reading_at < cur.next_reading_date)))
), lastvisit AS (
  SELECT site_id, max(reading_at) AS at, count(*) AS total, max(CASE WHEN cp_theft_observed = 1 THEN reading_at END) AS theft_seen_at
  FROM meter_readings GROUP BY site_id
), cases AS (
  SELECT site_id, case_type, status FROM mg_case_action_register WHERE status <> 'Closed - Bill Verified'
)
SELECT s.id, s.site_code, s.site_name, s.sub_region, s.grid, s.disco, s.cluster_owner, s.ms_gtl, s.zone_lead,
  coalesce(h.locked_kwh, s.monthly_limit) AS hq_kwh,
  coalesce(rc.hourly_kwh, rm.rms_kwh / ${RULES.hoursPerMonth}.0) AS rms_kwh_per_hour,
  cur.id AS cycle_id, cur.billing_month, cur.reading_date AS r0_at, cur.baseline_total AS r0_total, cur.next_reading_date,
  cur.next_date_estimated, cur.multiplier, cur.last_billed_kwh, cur.bill_pdf_path,
  prev.reading_date AS prev_r0_at, prev.baseline_total AS prev_r0_total,
  l.reading_at AS latest_at, l.total_register AS latest_total, l.n AS readings_in_cycle,
  p.reading_at AS previous_at, p.total_register AS previous_total,
  lv.at AS last_visit_at, lv.total AS visits_total, lv.theft_seen_at,
  cs.case_type AS open_case_type, cs.status AS open_case_status
FROM meter_sites s
LEFT JOIN mg_master_hq_locked_criteria h ON h.site_id = s.site_code
LEFT JOIN meter_rms_criteria rc ON rc.site_code = s.site_code
LEFT JOIN mg_master_rms_consumption rm ON rm.site_id = s.site_code
LEFT JOIN cur ON cur.site_id = s.id
LEFT JOIN prev ON prev.site_id = s.id
LEFT JOIN rd l ON l.site_id = s.id AND l.rn = 1
LEFT JOIN rd p ON p.site_id = s.id AND p.rn = 2
LEFT JOIN lastvisit lv ON lv.site_id = s.id
LEFT JOIN cases cs ON cs.site_id = s.site_code
WHERE s.monitoring_assigned = 1 ${scope}
ORDER BY s.site_code`;

export interface SiteRow { [k: string]: unknown }

export async function siteAnalysis(db: D1Database, caller: Caller, siteCode?: string) {
  const scope = scopeClause(caller);
  let sql = SITES_SQL(scope.sql);
  const params = [...scope.params];
  if (siteCode) { sql = sql.replace('WHERE s.monitoring_assigned = 1', 'WHERE s.site_code = ?'); params.unshift(siteCode); }
  const rows = (await db.prepare(sql).bind(...params).all<SiteRow>()).results ?? [];
  const now = new Date().toISOString();
  return rows.map((r): Record<string, unknown> => {
    // Readings counted for the average must start at R0 when a cycle exists; previous reading is used for the recent rate.
    const v = evaluate({
      hqMonthlyKwh: r.hq_kwh as number, rmsKwhPerHour: r.rms_kwh_per_hour as number, multiplier: r.multiplier as number,
      r0At: r.r0_at as string, r0Total: r.r0_total as number, nextReadingAt: r.next_reading_date as string, billedLastKwh: r.last_billed_kwh as number,
      prevR0At: r.prev_r0_at as string, prevR0Total: r.prev_r0_total as number,
      latestAt: r.latest_at as string, latestTotal: r.latest_total as number,
      previousAt: r.previous_at as string, previousTotal: r.previous_total as number,
      readingsInCycle: Number(r.readings_in_cycle ?? 0),
    });
    const daysToBill = r.next_reading_date ? (Date.parse(r.next_reading_date as string) - Date.parse(now)) / 86_400_000 : null;
    return { ...r, next_date_estimated: r.next_date_estimated === 1, ...v, verdictLabel: VERDICT_INFO[v.verdict].label, action: VERDICT_INFO[v.verdict].action, daysToBill };
  });
}

export async function siteDetail(db: D1Database, caller: Caller, siteCode: string) {
  const [site] = await siteAnalysis(db, caller, siteCode);
  if (!site) throw new ApiError(404, 'Site not found or outside your sub-region');
  const id = site.id as string;
  const [cycles, readings, bills, cases, master, revisions] = await db.batch([
    db.prepare('SELECT * FROM meter_billing_cycles WHERE site_id = ? ORDER BY billing_month DESC LIMIT 6').bind(id),
    db.prepare(`SELECT id, reading_at, peak, off_peak, total_register, peak_photo_path, off_peak_photo_path, total_photo_path, photo_path,
                connection_status, cp_theft_observed, notes, submitter_name, submitter_mobile, submitter_designation, gps_lat, gps_lng, gps_accuracy_m, created_at
                FROM meter_readings WHERE site_id = ? ORDER BY reading_at DESC LIMIT 30`).bind(id),
    db.prepare(`SELECT billing_month, max(billed_kwh) AS billed_kwh, max(bill_amount_pkr) AS bill_amount_pkr FROM (
                  SELECT billing_month, billed_kwh, bill_amount_pkr FROM mg_master_billing_consumption WHERE site_id = ?1
                  UNION ALL SELECT billing_month, billed_kwh, NULL FROM mg_hq_billing_history WHERE site_id = ?1)
                GROUP BY billing_month ORDER BY billing_month DESC LIMIT 13`).bind(siteCode),
    db.prepare('SELECT * FROM mg_case_action_register WHERE site_id = ?').bind(siteCode),
    db.prepare('SELECT * FROM mg_site_master WHERE site_id = ?').bind(siteCode),
    db.prepare('SELECT * FROM criteria_revisions WHERE site_code = ? ORDER BY requested_at DESC LIMIT 10').bind(siteCode),
  ]);
  const bool = (rows: Record<string, unknown>[], cols: string[]) => rows.map(r => { for (const c of cols) if (c in r) r[c] = r[c] === null ? null : r[c] === 1; return r; });
  return {
    site,
    master: (master.results as Record<string, unknown>[])[0] ?? null,
    cycles: bool(cycles.results as Record<string, unknown>[], ['next_date_estimated', 'high_billing']),
    readings: bool(readings.results as Record<string, unknown>[], ['cp_theft_observed']),
    bills: (bills.results as Record<string, unknown>[]).reverse(),
    cases: bool(cases.results as Record<string, unknown>[], ['consumption_normalized', 'bill_settled']),
    revisions: revisions.results,
  };
}

/** Admin decision on a criteria revision: approving locks the new HQ criteria and archives the previous value. */
export async function decideRevision(db: D1Database, caller: Caller & { name?: string }, id: string, body: { approve?: boolean; approved_kwh?: number; note?: string }) {
  if (!isAdmin(caller)) throw new ApiError(403, 'Administrator required');
  const rev = await db.prepare('SELECT * FROM criteria_revisions WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!rev) throw new ApiError(404, 'Request not found');
  if (rev.status !== 'Pending') throw new ApiError(409, `Request already ${rev.status}`);
  const now = new Date().toISOString();
  if (!body.approve) {
    await db.prepare("UPDATE criteria_revisions SET status = 'Rejected', decided_by = ?, decided_by_name = ?, decided_at = ?, decision_note = ? WHERE id = ?")
      .bind(caller.id, caller.name ?? null, now, body.note ?? null, id).run();
    return { status: 'Rejected' };
  }
  const kwh = Number(body.approved_kwh ?? rev.proposed_kwh);
  if (!(kwh > 0)) throw new ApiError(400, 'Approved kWh must be greater than zero');
  const month = now.slice(0, 7) + '-01';
  const old = await db.prepare('SELECT locked_kwh, source FROM mg_master_hq_locked_criteria WHERE site_id = ?').bind(rev.site_code).first<{ locked_kwh: number; source: string }>();
  await db.batch([
    ...(old ? [db.prepare(`INSERT INTO mg_master_hq_locked_criteria_monthly_archive (site_id, effective_month, locked_kwh, source, updated_at) VALUES (?, ?, ?, ?, ?)
                           ON CONFLICT (site_id, effective_month) DO UPDATE SET locked_kwh = excluded.locked_kwh, source = excluded.source, updated_at = excluded.updated_at`)
      .bind(rev.site_code, month, old.locked_kwh, `${old.source} (superseded)`, now)] : []),
    db.prepare(`INSERT INTO mg_master_hq_locked_criteria (site_id, locked_kwh, source, updated_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (site_id) DO UPDATE SET locked_kwh = excluded.locked_kwh, source = excluded.source, updated_at = excluded.updated_at`)
      .bind(rev.site_code, kwh, `Criteria revision ${String(id).slice(0, 8)} approved ${now.slice(0, 10)}`, now),
    db.prepare("UPDATE criteria_revisions SET status = 'Approved', approved_kwh = ?, decided_by = ?, decided_by_name = ?, decided_at = ?, decision_note = ? WHERE id = ?")
      .bind(kwh, caller.id, caller.name ?? null, now, body.note ?? null, id),
  ]);
  return { status: 'Approved', approved_kwh: kwh, previous_kwh: old?.locked_kwh ?? null };
}

/** Monthly billed kWh in the caller's scope, with units billed above HQ criteria (last 13 months). */
export async function billingTrend(db: D1Database, caller: Caller) {
  const scope = scopeClause(caller, 'b.site_id');
  const rows = (await db.prepare(`
    SELECT b.billing_month, round(sum(b.billed_kwh)) AS billed_kwh, count(*) AS sites,
      sum(CASE WHEN hq.kwh > 0 AND b.billed_kwh > hq.kwh * ${RULES.tolerance} THEN 1 ELSE 0 END) AS sites_above_hq,
      round(sum(CASE WHEN hq.kwh > 0 AND b.billed_kwh > hq.kwh THEN b.billed_kwh - hq.kwh ELSE 0 END)) AS kwh_above_hq,
      round(sum(b.bill_amount_pkr)) AS bill_amount_pkr,
      round(sum(CASE WHEN b.bill_amount_pkr > 0 THEN b.billed_kwh END)) AS kwh_with_amount
    FROM mg_master_billing_consumption b
    LEFT JOIN (SELECT s.site_code, coalesce(h.locked_kwh, s.monthly_limit) AS kwh FROM meter_sites s LEFT JOIN mg_master_hq_locked_criteria h ON h.site_id = s.site_code) hq ON hq.site_code = b.site_id
    WHERE 1 = 1 ${scope.sql}
    GROUP BY b.billing_month ORDER BY b.billing_month DESC LIMIT 13`).bind(...scope.params).all()).results ?? [];
  return rows.reverse();
}

// ---------------- Bill vs RMS ----------------
// RMS monthly kWh = RMS kWh/h × 720 h (RMS kWh/h = 50 V × Total Load A ÷ 1000, stored at upload).
// For every month: excess = billed kWh − RMS monthly kWh; excess PKR uses that month's own PKR/kWh.
const BVR_SQL = (scope: string, one: boolean) => `
WITH lastm AS (SELECT max(billing_month) AS m FROM mg_master_billing_consumption),
win AS (SELECT b.* FROM mg_master_billing_consumption b, lastm WHERE b.billing_month > date(lastm.m, '-12 months'))
SELECT r.site_code, coalesce(s.sub_region, m.sub_region) AS sub_region, coalesce(s.grid, m.grid) AS grid,
  coalesce(s.cluster_owner, m.cluster_owner) AS cluster_owner, coalesce(s.ms_gtl, m.ms_gtl) AS ms_gtl, s.id AS monitored_id,
  r.hourly_kwh AS rms_kwh_per_hour, r.hourly_kwh * ${RULES.hoursPerMonth} AS rms_kwh_month, r.total_load_a, r.actual_load_a, r.bb_charging_a, r.power_systems, r.rms_vendor, r.updated_at AS rms_updated_at,
  coalesce(h.locked_kwh, s.monthly_limit) AS hq_kwh,
  (SELECT m FROM lastm) AS last_month,
  l.billed_kwh AS last_billed_kwh, l.bill_amount_pkr AS last_bill_pkr,
  count(w.billing_month) AS months, sum(CASE WHEN w.billed_kwh > 0 THEN 1 ELSE 0 END) AS billed_months,
  sum(CASE WHEN w.billed_kwh > r.hourly_kwh * ${RULES.hoursPerMonth} * ${RULES.tolerance} THEN 1 ELSE 0 END) AS months_above,
  sum(w.billed_kwh) AS billed_kwh_12m, sum(w.bill_amount_pkr) AS billed_pkr_12m,
  sum(CASE WHEN w.billed_kwh > 0 THEN w.billed_kwh - r.hourly_kwh * ${RULES.hoursPerMonth} END) AS excess_kwh_12m,
  sum(CASE WHEN w.billed_kwh > 0 AND w.bill_amount_pkr > 0 THEN (w.billed_kwh - r.hourly_kwh * ${RULES.hoursPerMonth}) * w.bill_amount_pkr / w.billed_kwh END) AS excess_pkr_12m
FROM meter_rms_criteria r
LEFT JOIN meter_sites s ON s.site_code = r.site_code
LEFT JOIN mg_site_master m ON m.site_id = r.site_code
LEFT JOIN mg_master_hq_locked_criteria h ON h.site_id = r.site_code
LEFT JOIN mg_master_billing_consumption l ON l.site_id = r.site_code AND l.billing_month = (SELECT m FROM lastm)
LEFT JOIN win w ON w.site_id = r.site_code
WHERE ${one ? 'r.site_code = ?' : '1 = 1'} ${scope.replace(/s\.site_code/g, 'r.site_code')}
GROUP BY r.site_code`;

function bvrStatus(r: Record<string, any>) {
  const rmsMonth = Number(r.rms_kwh_month);
  if (r.last_billed_kwh === null || r.last_billed_kwh === undefined) return 'No bill';
  if (r.last_billed_kwh === 0) return 'Zero bill';
  if (r.last_billed_kwh > rmsMonth * RULES.tolerance) return 'Above RMS';
  return 'Within RMS';
}
const bvrRow = (r: Record<string, any>) => {
  const rate = r.last_bill_pkr > 0 && r.last_billed_kwh > 0 ? r.last_bill_pkr / r.last_billed_kwh : null;
  const lastExcess = r.last_billed_kwh > 0 ? r.last_billed_kwh - r.rms_kwh_month : null;
  return { ...r, status: bvrStatus(r), last_rate_pkr: rate, last_excess_kwh: lastExcess,
    last_excess_pkr: lastExcess !== null && lastExcess > 0 ? lastExcess * (rate ?? RULES.pkrPerKwh) : null,
    last_billed_kwh_per_hour: r.last_billed_kwh === null ? null : r.last_billed_kwh / RULES.hoursPerMonth };
};

export async function billVsRms(db: D1Database, caller: Caller) {
  const scope = scopeClause(caller);
  const rows = (await db.prepare(BVR_SQL(scope.sql, false)).bind(...scope.params).all<Record<string, any>>()).results ?? [];
  return rows.map(bvrRow);
}

export async function billVsRmsSite(db: D1Database, caller: Caller, code: string) {
  const scope = scopeClause(caller);
  const row = (await db.prepare(BVR_SQL(scope.sql, true)).bind(code, ...scope.params).first<Record<string, any>>());
  if (!row) throw new ApiError(404, 'No RMS data for this site, or the site is outside your sub-region');
  const months = (await db.prepare(`SELECT billing_month, billed_kwh, bill_amount_pkr FROM mg_master_billing_consumption
      WHERE site_id = ? AND billing_month > date((SELECT max(billing_month) FROM mg_master_billing_consumption), '-12 months') ORDER BY billing_month`).bind(code).all<Record<string, any>>()).results ?? [];
  const rmsMonth = Number(row.rms_kwh_month);
  return {
    site: bvrRow(row),
    months: months.map(m => {
      const rate = m.bill_amount_pkr > 0 && m.billed_kwh > 0 ? m.bill_amount_pkr / m.billed_kwh : null;
      const excess = m.billed_kwh > 0 ? m.billed_kwh - rmsMonth : null;
      return { ...m, billed_kwh_per_hour: m.billed_kwh / RULES.hoursPerMonth, rms_kwh_month: rmsMonth, excess_kwh: excess,
        excess_pct: excess === null || !rmsMonth ? null : (excess / rmsMonth) * 100, rate_pkr: rate, excess_pkr: excess !== null && rate !== null ? excess * rate : null };
    }),
  };
}
