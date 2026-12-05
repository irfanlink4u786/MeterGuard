// Generates migrations/0001_schema.sql from src/tables.ts.
// Run: node --experimental-strip-types scripts/gen-schema.ts
import { writeFileSync } from 'node:fs';
import { TABLES, type ColType } from '../src/tables.ts';

const SQL_TYPE: Record<ColType, string> = { t: 'TEXT', n: 'REAL', i: 'INTEGER', b: 'INTEGER', d: 'TEXT', ts: 'TEXT', j: 'TEXT', u: 'TEXT' };
const NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

// CHECK constraints carried over from PostgreSQL.
const CHECKS: Record<string, string[]> = {
  meter_sites: ['monthly_limit IS NULL OR monthly_limit > 0'],
  meter_readings: ['peak >= 0', 'off_peak >= 0', "connection_status IN ('disconnected','suspected','connected','unknown')"],
  mg_field_visits: ['total_kwh >= 0', 'peak_kwh IS NULL OR peak_kwh >= 0', 'offpeak_kwh IS NULL OR offpeak_kwh >= 0', 'criteria_days IS NULL OR criteria_days > 0'],
  mg_investigation_cases: ["case_type IN ('theft','criteria','meter_fault')", "status IN ('Open','Under Investigation','Resolved','Closed')"],
  meter_rms_criteria: ['hourly_kwh > 0'],
  mg_master_billing_consumption: ['billed_kwh >= 0'],
  mg_master_rms_consumption: ['rms_kwh >= 0'],
  mg_master_hq_locked_criteria: ['locked_kwh >= 0'],
  mg_hq_billing_history: ['billed_kwh >= 0'],
  mg_meter_replacements: ["status IN ('replaced','meter_ok')"],
  mg_case_action_register: [
    "case_type IN ('CP theft','CP meter faulty','Excessive DISCO billing','HQ criteria revision','Network load increase','Other investigation')",
    "status IN ('Open','Under Investigation','Corrective Action','Weekly Monitoring','Resolved - Pending Bill','Closed - Bill Verified')",
    "status <> 'Closed - Bill Verified' OR (consumption_normalized = 1 AND bill_settled = 1 AND length(trim(bill_settlement_reference)) > 0 AND length(trim(evidence_reference)) > 0)",
  ],
  criteria_revisions: ["reason IN ('MIMO','TDD 5G','Li-ion battery','Traffic growth','New equipment','Other')", "status IN ('Pending','Approved','Rejected')", 'proposed_kwh > 0', 'approved_kwh IS NULL OR approved_kwh > 0'],
  meter_billing_cycles: [
    "substr(billing_month, 9, 2) = '01'", 'baseline_total IS NULL OR baseline_total >= 0', 'multiplier > 0',
    'last_billed_kwh IS NULL OR last_billed_kwh >= 0', 'hq_kwh IS NULL OR hq_kwh >= 0', 'rms_kwh IS NULL OR rms_kwh >= 0',
    'next_reading_date IS NULL OR reading_date IS NULL OR next_reading_date > reading_date', 'bill_pdf_page IS NULL OR bill_pdf_page > 0',
  ],
};

// SQL expression mirroring regionKey() in src/query.ts
const regionKey = (x: string) => `(SELECT CASE WHEN k GLOB 'c[0-9]*' THEN substr(k, 2) ELSE k END FROM (SELECT replace(replace(replace(lower(trim(${x})), 'central', ''), ' ', ''), '-', '') AS k))`;

const lit = (v: unknown) => typeof v === 'boolean' ? (v ? '1' : '0') : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`;

let out = `-- MeterGuard D1 schema (generated from src/tables.ts — do not edit by hand)
-- All timestamps are stored as UTC ISO-8601 text; booleans as 0/1; json as text.
PRAGMA foreign_keys = OFF;
`;

for (const [name, t] of Object.entries(TABLES)) {
  if (t.view) continue;
  const lines = Object.entries(t.cols).map(([c, ty]) => {
    let s = `  ${c} ${SQL_TYPE[ty]}`;
    if (t.notNull?.includes(c) || t.pk.includes(c)) s += ' NOT NULL';
    const d = t.defaults?.[c];
    if (d === 'now') s += ` DEFAULT ${NOW}`;
    else if (d !== undefined && d !== 'uuid' && d !== 'uid') s += ` DEFAULT ${lit(d)}`;
    return s;
  });
  lines.push(`  PRIMARY KEY (${t.pk.join(', ')})`);
  for (const u of t.unique ?? []) lines.push(`  UNIQUE (${u.join(', ')})`);
  for (const c of CHECKS[name] ?? []) lines.push(`  CHECK (${c})`);
  out += `\nCREATE TABLE IF NOT EXISTS ${name} (\n${lines.join(',\n')}\n);\n`;
}

out += `
-- ---------- users, sessions, regional access ----------
CREATE TABLE IF NOT EXISTS app_users (
  id TEXT NOT NULL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,       -- e.g. c1rm, admin, field-c6
  email TEXT COLLATE NOCASE,
  full_name TEXT NOT NULL,
  designation TEXT,                                  -- Security Supervisor, Fueling Supervisor, CO, GTL, QAC Telco, RM, DD, RCTO ...
  mobile TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin','rm','field','viewer')),
  password_hash TEXT NOT NULL,                       -- pbkdf2$... or bcrypt $2... (migrated, upgraded on first login)
  must_change_password INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT ${NOW},
  updated_at TEXT NOT NULL DEFAULT ${NOW}
);
-- '*' grants every sub-region. Admins see everything regardless.
CREATE TABLE IF NOT EXISTS user_regions (
  user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  sub_region TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (user_id, sub_region)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ${NOW},
  last_used_at TEXT NOT NULL DEFAULT ${NOW},
  expires_at TEXT NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS app_config (
  key TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT ${NOW},
  user_id TEXT, action TEXT NOT NULL, target TEXT, detail TEXT
);

-- ---------- site -> sub-region lookup used for regional access ----------
-- Replaces the per-row RLS function meter_can_access_code(), which caused statement timeouts.
-- region_key normalises 'Central-1', 'C-1', 'C1', 'central 1' -> '1' and 'SB' -> 'sb'.
-- meter_sites is authoritative; mg_site_master fills sites that are not monitored yet.
CREATE TABLE IF NOT EXISTS site_scope (
  site_code TEXT NOT NULL PRIMARY KEY,
  site_uuid TEXT,
  region_key TEXT
);
CREATE INDEX IF NOT EXISTS site_scope_region ON site_scope(region_key, site_code);
CREATE INDEX IF NOT EXISTS site_scope_uuid ON site_scope(site_uuid);
CREATE TRIGGER IF NOT EXISTS meter_sites_scope_ins AFTER INSERT ON meter_sites BEGIN
  INSERT INTO site_scope (site_code, site_uuid, region_key) VALUES (NEW.site_code, NEW.id, ${regionKey('NEW.sub_region')})
  ON CONFLICT (site_code) DO UPDATE SET site_uuid = excluded.site_uuid, region_key = coalesce(excluded.region_key, site_scope.region_key);
END;
CREATE TRIGGER IF NOT EXISTS meter_sites_scope_upd AFTER UPDATE OF site_code, sub_region, id ON meter_sites BEGIN
  INSERT INTO site_scope (site_code, site_uuid, region_key) VALUES (NEW.site_code, NEW.id, ${regionKey('NEW.sub_region')})
  ON CONFLICT (site_code) DO UPDATE SET site_uuid = excluded.site_uuid, region_key = coalesce(excluded.region_key, site_scope.region_key);
END;
CREATE TRIGGER IF NOT EXISTS site_master_scope_ins AFTER INSERT ON mg_site_master BEGIN
  INSERT INTO site_scope (site_code, region_key) VALUES (NEW.site_id, ${regionKey('NEW.sub_region')})
  ON CONFLICT (site_code) DO UPDATE SET region_key = coalesce(site_scope.region_key, excluded.region_key);
END;
CREATE TRIGGER IF NOT EXISTS site_master_scope_upd AFTER UPDATE OF site_id, sub_region ON mg_site_master BEGIN
  INSERT INTO site_scope (site_code, region_key) VALUES (NEW.site_id, ${regionKey('NEW.sub_region')})
  ON CONFLICT (site_code) DO UPDATE SET region_key = CASE WHEN site_scope.site_uuid IS NULL THEN excluded.region_key ELSE site_scope.region_key END;
END;

-- ---------- indexes ----------
CREATE INDEX IF NOT EXISTS meter_readings_site_date ON meter_readings(site_id, reading_at);
CREATE INDEX IF NOT EXISTS meter_readings_date ON meter_readings(reading_at);
CREATE INDEX IF NOT EXISTS billing_cons_month ON mg_master_billing_consumption(billing_month);
CREATE INDEX IF NOT EXISTS hq_billing_month ON mg_hq_billing_history(billing_month);
CREATE INDEX IF NOT EXISTS hq_high_month ON mg_hq_high_billing_2026(bill_month);
CREATE INDEX IF NOT EXISTS cp_hist_month ON cp_billing_history(billed_month);
CREATE INDEX IF NOT EXISTS field_visits_site ON mg_field_visits(site_id, visited_at);
CREATE INDEX IF NOT EXISTS inv_cases_site ON mg_investigation_cases(site_id, created_at);
CREATE INDEX IF NOT EXISTS cycles_site_month ON meter_billing_cycles(site_id, billing_month);
CREATE INDEX IF NOT EXISTS criteria_rev_status ON criteria_revisions(status, requested_at);
CREATE INDEX IF NOT EXISTS readings_creator ON meter_readings(created_by, reading_at);

-- ---------- evidence integrity (same rules as the PostgreSQL triggers) ----------
CREATE TRIGGER IF NOT EXISTS meter_readings_no_update BEFORE UPDATE ON meter_readings
BEGIN SELECT RAISE(ABORT, 'Submitted meter readings are immutable'); END;
CREATE TRIGGER IF NOT EXISTS meter_readings_no_delete BEFORE DELETE ON meter_readings
BEGIN SELECT RAISE(ABORT, 'Submitted meter readings are immutable'); END;
CREATE TRIGGER IF NOT EXISTS meter_readings_validate BEFORE INSERT ON meter_readings
WHEN EXISTS (
  SELECT 1 FROM (SELECT peak, off_peak FROM meter_readings
                 WHERE site_id = NEW.site_id AND reading_at < NEW.reading_at
                 ORDER BY reading_at DESC LIMIT 1) p
  WHERE NEW.peak < p.peak OR NEW.off_peak < p.off_peak)
BEGIN SELECT RAISE(ABORT, 'Meter reading lower than previous: meter replacement or rollover requires administrative review'); END;
CREATE TRIGGER IF NOT EXISTS mg_case_action_touch AFTER UPDATE ON mg_case_action_register
WHEN NEW.updated_at = OLD.updated_at
BEGIN UPDATE mg_case_action_register SET updated_at = ${NOW} WHERE id = NEW.id; END;

-- ---------- views (ported from PostgreSQL) ----------
CREATE VIEW IF NOT EXISTS mg_c6_canonical_cases AS
SELECT site_id, grid, final_reason, management_action,
  CASE
    WHEN coalesce(final_reason,'') LIKE '%cp electricity theft%' THEN 'CP theft'
    WHEN coalesce(final_reason,'') LIKE '%faulty%meter%' OR coalesce(final_reason,'') LIKE '%meter%fault%' OR coalesce(final_reason,'') LIKE '%meter%display%' THEN 'CP meter faulty'
    WHEN coalesce(final_reason,'') LIKE '%combined%billing%' OR coalesce(final_reason,'') LIKE '%lesco%' OR coalesce(final_reason,'') LIKE '%excessive unit%' OR coalesce(final_reason,'') LIKE '%billed units exceed rms%' THEN 'DISCO / billing discrepancy'
    WHEN coalesce(final_reason,'') LIKE '%network load increase%' OR coalesce(final_reason,'') LIKE '%criteria revision%' OR coalesce(final_reason,'') LIKE '%rms load above hq%' OR coalesce(final_reason,'') LIKE '%hq criteria above rms%' THEN 'HQ / load revision'
    ELSE 'Investigation required'
  END AS category
FROM mg_c6_billing;

CREATE VIEW IF NOT EXISTS mg_site_employee_billing AS
SELECT m.site_id, m.grid, m.sub_region, m.cluster_owner, m.ms_gtl, m.zone_lead, m.revenue_category, m.site_group,
  b.final_reason, b.verification, b.action_category, b.management_action, b.hb_months,
  b.mar_units, b.apr_units, b.may_units, b.jun_units, b.jul_units, b.aug_units, b.sep_units
FROM mg_site_master m LEFT JOIN mg_c6_billing b ON trim(b.site_id) = m.site_id;

-- Billing-cycle forecast: R0 = bill baseline, R1/R2 = first two field readings inside the cycle.
-- Hours use julianday() differences on UTC ISO timestamps.
CREATE VIEW IF NOT EXISTS meter_cycle_forecast AS
WITH a AS (
  SELECT c.*, (SELECT r.id FROM meter_readings r
               WHERE r.site_id = c.site_id AND r.reading_at > c.reading_date AND r.reading_at < c.next_reading_date
                 AND r.total_register >= c.baseline_total
               ORDER BY r.reading_at, r.id LIMIT 1) AS r1_id
  FROM meter_billing_cycles c
), b AS (
  SELECT a.*, r1.reading_at AS r1_at, r1.total_register AS r1_total,
    (SELECT r.id FROM meter_readings r
     WHERE r.site_id = a.site_id AND r.reading_at > r1.reading_at AND r.reading_at < a.next_reading_date
       AND r.total_register >= r1.total_register
     ORDER BY r.reading_at, r.id LIMIT 1) AS r2_id
  FROM a LEFT JOIN meter_readings r1 ON r1.id = a.r1_id
), q AS (
  SELECT b.*, r2.reading_at AS r2_at, r2.total_register AS r2_total,
    CASE WHEN r2.id IS NOT NULL
      THEN (r2.total_register - b.r1_total) * b.multiplier / NULLIF((julianday(r2.reading_at) - julianday(b.r1_at)) * 24, 0)
      ELSE (b.r1_total - b.baseline_total) * b.multiplier / NULLIF((julianday(b.r1_at) - julianday(b.reading_date)) * 24, 0)
    END AS rate
  FROM b LEFT JOIN meter_readings r2 ON r2.id = b.r2_id
)
SELECT id, site_id, billing_month, reading_date, issuance_date, next_reading_date, next_date_estimated, baseline_total,
  multiplier, last_billed_kwh, hq_kwh, rms_kwh, high_billing, created_at, r1_id, r1_at, r1_total, r2_id, r2_at, r2_total,
  CASE WHEN rate >= 0 THEN rate END AS actual_kwh_per_hour,
  CASE WHEN rate >= 0 AND next_reading_date IS NOT NULL
    THEN round((coalesce(r2_total, r1_total) - baseline_total) * multiplier
               + rate * (julianday(next_reading_date) - julianday(coalesce(r2_at, r1_at))) * 24, 2)
  END AS projected_kwh,
  bill_pdf_path, consumer_id, baseline_peak, baseline_offpeak, bill_pdf_page
FROM q;
`;

writeFileSync(new URL('../migrations/0001_schema.sql', import.meta.url), out);
console.log('wrote migrations/0001_schema.sql', out.length, 'bytes');
