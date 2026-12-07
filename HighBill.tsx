import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, TrendingDown, TrendingUp, UploadCloud } from 'lucide-react';
import { readTable } from './CorporateImport';
import { dayIn, useReadingDays } from './readingDates';

// One monthly loop: Overview -> High Bill Review (sub-region findings, Excel) -> Field Cases -> closed on next bill.

export const CATEGORIES = ['As per Actual', 'High Billing'] as const;
export const SUBS = ['CP theft by owner', 'Network expansion', 'Not identified yet', 'Meter faulty', 'Excessive units charged', 'Other'] as const;
/** Which major category each reason belongs to. */
export const isActual = (sub: string) => (['CP theft by owner', 'Network expansion', 'Not identified yet'] as string[]).includes(sub);
export const FAULTS = ['Meter burnt', 'Direct connection', 'Meter display faulty'] as const;
export const STATUSES = ['Pending finding', 'Finding given', 'Field verification', 'Action taken', 'Closed'] as const;
const FLAG = 1.10; // billed above criteria + 10%

export type Finding = {
  site_id: string; billing_month: string; sub_region: string | null; grid: string | null; team_leader: string | null;
  billed_kwh: number | null; last_month_kwh: number | null; criteria_kwh: number | null; criteria_basis: string | null; excess_kwh: number | null;
  category: string | null; sub_category: string | null; meter_fault_type: string | null; remarks: string | null;
  field_total_reading: number | null; field_reading_date: string | null; disco_billed_reading: number | null; evidence_ref: string | null;
  action_required: string | null; action_owner: string | null; target_date: string | null; status: string; closing_remarks: string | null; updated_at?: string;
};
export type SiteMonth = {
  id: string; grid: string; tl: string; kwh: number; last: number | null; change: number | null;
  criteria: number | null; basis: string; excess: number; flagged: boolean;
};

const nf = (v: number | null | undefined, d = 0) => v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-PK', { maximumFractionDigits: d, minimumFractionDigits: d });
const pct = (v: number | null) => v == null || !Number.isFinite(v) ? '—' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
export const monthLabel = (m: string) => new Date(m.slice(0, 7) + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const prevMonth = (m: string) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7); };

async function pages<T>(q: (a: number, b: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>) {
  const out: T[] = [];
  for (let o = 0; o < 100000; o += 1000) { const { data, error } = await q(o, o + 999); if (error) throw Error(error.message); out.push(...(data ?? [])); if ((data ?? []).length < 1000) break; }
  return out;
}

/** Billing of one sub-region with criteria, flags and findings for the latest month. */
export function useHighBill(client: SupabaseClient, region: string) {
  const [state, setState] = useState<{ visits: { site_id: string; reading_at: string }[]; uuid: Map<string, string>; cycles: { site_id: string; reading_date: string | null }[]; loading: boolean; error: string; bills: Map<string, { grid: string; tl: string; m: Record<string, number> }>; crit: Map<string, { kwh: number; basis: string }>; findings: Finding[]; tableMissing: boolean; hqCat: Map<string, { cat: string; month: string }> }>({ visits: [], uuid: new Map(), cycles: [], loading: true, error: '', bills: new Map(), crit: new Map(), findings: [], tableMissing: false, hqCat: new Map() });
  const load = useCallback(async () => {
    setState(s => ({ ...s, loading: true, error: '' }));
    try {
      const [rows, hq, rms, sites, db, hqf] = await Promise.all([
        pages<{ site_id: string; grid: string | null; team_leader: string | null; months: Record<string, number> }>((a, b) => client.rpc('mg_region_billing', { p_region: region }).range(a, b)),
        pages<{ site_id: string; locked_kwh: number }>((a, b) => client.from('mg_master_hq_locked_criteria').select('site_id,locked_kwh').range(a, b)),
        pages<{ site_id: string; rms_kwh: number }>((a, b) => client.from('mg_master_rms_consumption').select('site_id,rms_kwh').range(a, b)),
        pages<{ id: string; site_code: string; monthly_limit: number | null }>((a, b) => client.from('meter_sites').select('id,site_code,monthly_limit').eq('sub_region', region).range(a, b)),
        pages<{ site_id: string; grid: string | null; team_leader: string | null }>((a, b) => client.from('mg_site_db').select('site_id,grid,team_leader').eq('sub_region', region).range(a, b)),
        pages<{ site_id: string; final_criteria_kwh: number | null; site_category: string | null; month: string }>((a, b) => client.from('mg_master_hq_final_criteria').select('site_id,final_criteria_kwh,site_category,month').eq('sub_region', region).range(a, b)).catch(() => []),
      ]);
      const sdb = new Map(db.map(x => [x.site_id, x]));
      const bills = new Map<string, { grid: string; tl: string; m: Record<string, number> }>();
      for (const r of rows) bills.set(r.site_id, { grid: (sdb.get(r.site_id)?.grid || r.grid || 'Unassigned').toUpperCase(), tl: sdb.get(r.site_id)?.team_leader || r.team_leader || '—', m: r.months || {} });
      const crit = new Map<string, { kwh: number; basis: string }>();
      for (const x of rms) if (Number(x.rms_kwh) > 0) crit.set(String(x.site_id), { kwh: Number(x.rms_kwh), basis: 'RMS' });
      // HQ Final criteria (HQ Site Wise Working): ahead of RMS, behind the HQ limit and HQ locked values.
      for (const x of hqf) if (Number(x.final_criteria_kwh) > 0) crit.set(String(x.site_id), { kwh: Number(x.final_criteria_kwh), basis: 'HQ final' });
      const hqCat = new Map(hqf.map(x => [String(x.site_id), { cat: x.site_category ?? '', month: String(x.month).slice(0, 7) }]));
      for (const x of sites) if (Number(x.monthly_limit) > 0) crit.set(String(x.site_code), { kwh: Number(x.monthly_limit), basis: 'HQ limit' });
      for (const x of hq) if (Number(x.locked_kwh) > 0) crit.set(String(x.site_id), { kwh: Number(x.locked_kwh), basis: 'HQ locked' });
      let findings: Finding[] = [], tableMissing = false;
      const f = await client.from('mg_high_bill_findings').select('*').eq('sub_region', region).limit(10000);
      if (f.error) tableMissing = /does not exist|schema cache/i.test(f.error.message); else findings = (f.data as Finding[]) ?? [];
      const uuid = new Map(sites.map(x => [String(x.site_code), x.id]));
      const ids = [...new Set([...rows.map(r => uuid.get(r.site_id)), ...findings.map(f => uuid.get(f.site_id))].filter((x): x is string => !!x))], cycles: { site_id: string; reading_date: string | null }[] = [];
      const chunks: string[][] = []; for (let k = 0; k < ids.length; k += 150) chunks.push(ids.slice(k, k + 150));
      for (const part of await Promise.all(chunks.map(c => pages<{ site_id: string; reading_date: string | null }>((a, b) => client.from('meter_billing_cycles').select('site_id,reading_date').in('site_id', c).range(a, b))))) cycles.push(...part);
      // Field readings of the last 9 months: visits per month, and which high bills were never visited.
      const monthStart = (() => { const d = new Date(Date.now() + 5 * 3600e3); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 8, 1) - 5 * 3600e3).toISOString(); })();
      const visits: { site_id: string; reading_at: string }[] = [];
      for (const part of await Promise.all(chunks.map(c => pages<{ site_id: string; reading_at: string }>((a, b) => client.from('meter_readings').select('site_id,reading_at').in('site_id', c).gte('reading_at', monthStart).order('reading_at').range(a, b))))) visits.push(...part);
      setState({ visits, uuid, cycles, loading: false, error: '', bills, crit, findings, tableMissing, hqCat });
    } catch (e) { setState(s => ({ ...s, loading: false, error: e instanceof Error ? e.message : String(e) })); }
  }, [client, region]);
  useEffect(() => { void load(); }, [load]);

  const months = useMemo(() => {
    const c = new Map<string, number>();
    for (const b of state.bills.values()) for (const m of Object.keys(b.m)) c.set(m, (c.get(m) ?? 0) + 1);
    const max = Math.max(0, ...c.values());
    return [...c].filter(([, n]) => n >= max * 0.5).map(([m]) => m).sort();
  }, [state.bills]);
  const latest = months[months.length - 1] ?? '';
  const prev = latest ? prevMonth(latest) : '';

  const siteMonth = useCallback((month: string): SiteMonth[] => {
    const pm = prevMonth(month), out: SiteMonth[] = [];
    for (const [id, b] of state.bills) {
      const kwh = b.m[month]; if (kwh == null) continue;
      const last = b.m[pm] ?? null;
      let c = state.crit.get(id) ?? null;
      if (!c) { // no criteria: the site's own average of the 3 months before
        const back = [1, 2, 3].map(k => { const [y, mo] = month.split('-').map(Number); return b.m[new Date(Date.UTC(y, mo - 1 - k, 1)).toISOString().slice(0, 7)]; }).filter((v): v is number => v != null && v > 0);
        if (back.length >= 2) c = { kwh: back.reduce((a, v) => a + v, 0) / back.length, basis: '3-month avg' };
      }
      const flagged = !!c && kwh > c.kwh * FLAG;
      out.push({ id, grid: b.grid, tl: b.tl, kwh, last, change: last ? (kwh - last) / last * 100 : null, criteria: c?.kwh ?? null, basis: c?.basis ?? 'None', excess: c ? Math.max(0, kwh - c.kwh) : 0, flagged });
    }
    return out.sort((a, b) => b.excess - a.excess);
  }, [state.bills, state.crit]);

  return { ...state, months, latest, prev, siteMonth, reload: load };
}

type HB = ReturnType<typeof useHighBill>;
const card = (label: string, value: string, note: string, tone: 'ok' | 'bad' | 'neutral' | 'info' = 'neutral', icon?: JSX.Element) =>
  <div className={'hb-kpi ' + tone} key={label}><span>{icon}{label}</span><strong>{value}</strong><em>{note}</em></div>;

export const kpiCard = card;

function findingKey(f: { site_id: string; billing_month: string }) { return f.site_id + '|' + f.billing_month.slice(0, 7); }

// ---------------------------------------------------------------- Overview

export function BillingOverview({ hb, region, onOpen }: { hb: HB; region: string; onOpen: (tab: 'hb-review' | 'hb-cases') => void }) {
  const [month, setMonth] = useState('');
  useEffect(() => { if (hb.latest) setMonth(hb.latest); }, [hb.latest]);
  const rows = useMemo(() => month ? hb.siteMonth(month) : [], [hb, month]);
  const fmap = useMemo(() => new Map(hb.findings.map(f => [findingKey(f), f])), [hb.findings]);
  if (hb.loading) return <p className="hb-note">Loading {region} billing…</p>;
  if (hb.error) return <p className="hb-note bad">{hb.error}</p>;
  if (!month) return <p className="hb-note">No billing loaded for {region} yet. Upload billing history in HQ High Billing Data Upload.</p>;
  const pm = prevMonth(month);
  const total = rows.reduce((a, r) => a + r.kwh, 0);
  const both = rows.filter(r => r.last != null);
  const lastTotal = both.reduce((a, r) => a + (r.last ?? 0), 0), sameTotal = both.reduce((a, r) => a + r.kwh, 0);
  const assessed = rows.filter(r => r.criteria != null), flagged = rows.filter(r => r.flagged), within = assessed.length - flagged.length;
  const down = both.filter(r => r.kwh < (r.last ?? 0)), up = both.filter(r => r.kwh > (r.last ?? 0));
  const f = flagged.map(r => fmap.get(r.id + '|' + month));
  const given = f.filter(x => x?.category).length;
  const byCat = (c: string) => f.filter(x => x?.category === c).length;
  const grids = [...new Set(rows.map(r => r.grid))].sort().map(g => {
    const gr = rows.filter(r => r.grid === g), gb = gr.filter(r => r.last != null), gf = gr.filter(r => r.flagged);
    const l = gb.reduce((a, r) => a + (r.last ?? 0), 0), c = gb.reduce((a, r) => a + r.kwh, 0);
    const tl = [...gr.reduce((m, r) => m.set(r.tl, (m.get(r.tl) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '—';
    return { g, tl, sites: gr.length, kwh: gr.reduce((a, r) => a + r.kwh, 0), change: l ? (c - l) / l * 100 : null, flagged: gf.length, pending: gf.filter(r => !fmap.get(r.id + '|' + month)?.category).length, excess: gf.reduce((a, r) => a + r.excess, 0) };
  });
  const delta = both.map(r => ({ ...r, d: r.kwh - (r.last ?? 0) }));
  const inc = [...delta].sort((a, b) => b.d - a.d).slice(0, 10).filter(r => r.d > 0), dec = [...delta].sort((a, b) => a.d - b.d).slice(0, 10).filter(r => r.d < 0);
  const trend = hb.months.slice(-13).map(m => ({ m, kwh: [...hb.bills.values()].reduce((a, b) => a + (b.m[m] ?? 0), 0) }));
  const tmax = Math.max(1, ...trend.map(t => t.kwh));

  return <div className="hb">
    <div className="hb-bar">
      <label>Billing month <select value={month} onChange={e => setMonth(e.target.value)}>{[...hb.months].reverse().map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}</select></label>
      <span>Latest month with bills: <b>{monthLabel(hb.latest)}</b> · compared with {monthLabel(pm)}</span>
    </div>

    <h3 className="hb-h">1 · Consumption — {monthLabel(month)}</h3>
    <div className="hb-kpis">
      {card('Billed consumption', nf(total) + ' kWh', `${nf(rows.length)} billed sites`, 'info')}
      {card(`Change vs ${monthLabel(pm)}`, (sameTotal - lastTotal >= 0 ? '+' : '') + nf(sameTotal - lastTotal) + ' kWh', `${pct(lastTotal ? (sameTotal - lastTotal) / lastTotal * 100 : null)} · ${nf(both.length)} sites billed both months`, sameTotal > lastTotal ? 'bad' : 'ok', sameTotal > lastTotal ? <TrendingUp size={15} /> : <TrendingDown size={15} />)}
      {card('Achievement', assessed.length ? (within / assessed.length * 100).toFixed(1) + '%' : '—', `${nf(within)} of ${nf(assessed.length)} sites within criteria +10%`, 'ok', <CheckCircle2 size={15} />)}
      {card('Consumption reduced', nf(down.length), `sites billed lower than ${monthLabel(pm)} · ${nf(up.length)} higher`, 'ok', <TrendingDown size={15} />)}
      {card('High bills flagged', nf(flagged.length), `billed above criteria +10% · ${nf(flagged.reduce((a, r) => a + r.excess, 0))} kWh excess`, 'bad', <AlertTriangle size={15} />)}
    </div>

    <h3 className="hb-h">2 · High bills categorization</h3>
    <div className="hb-kpis">
      {card('Findings given', `${nf(given)} / ${nf(flagged.length)}`, 'by sub-region', given === flagged.length ? 'ok' : 'neutral')}
      {card('Pending finding', nf(flagged.length - given), 'sub-region to classify', flagged.length - given ? 'bad' : 'ok')}
      {card('As per Actual', nf(byCat('As per Actual')), 'billed = meter reading', 'info')}
      {card('High Billing', nf(byCat('High Billing')), 'bill ≠ real consumption', 'info')}
    </div>
    <div className="hb-split">{SUBS.map(s => { const n = f.filter(x => x?.sub_category === s).length; return <div key={s} className={isActual(s) ? 'a' : 'b'}><small>{isActual(s) ? 'As per Actual' : 'High Billing'}</small><b>{n}</b>{s}</div>; })}</div>
    <div className="hb-actions"><button type="button" className="primary" onClick={() => onOpen('hb-review')}><FileSpreadsheet size={16} /> Open Import &amp; Export RCA</button><button type="button" className="photo-btn" onClick={() => onOpen('hb-cases')}>Open Summary &amp; Visit Plan</button></div>

    <h3 className="hb-h">3 · {monthLabel(month)} vs {monthLabel(pm)} by grid</h3>
    <div className="hb-table"><table><thead><tr><th>Grid</th><th>Team Lead</th><th>Billed sites</th><th>kWh</th><th>Change vs last month</th><th>High bills</th><th>Pending findings</th><th>kWh above criteria</th></tr></thead>
      <tbody>{grids.map(g => <tr key={g.g}><td><b>{g.g}</b></td><td>{g.tl}</td><td>{g.sites}</td><td>{nf(g.kwh)}</td><td className={g.change != null && g.change > 0 ? 'bad' : 'ok'}>{pct(g.change)}</td><td>{g.flagged}</td><td className={g.pending ? 'bad' : ''}>{g.pending}</td><td>{nf(g.excess)}</td></tr>)}</tbody></table></div>

    <div className="hb-two">
      <div><h3 className="hb-h">Top 10 increases</h3><div className="hb-table"><table><thead><tr><th>Site</th><th>Grid</th><th>{monthLabel(pm)}</th><th>{monthLabel(month)}</th><th>Change</th></tr></thead><tbody>{inc.map(r => <tr key={r.id}><td><b>{r.id}</b></td><td>{r.grid}</td><td>{nf(r.last)}</td><td>{nf(r.kwh)}</td><td className="bad">+{nf(r.d)}</td></tr>)}</tbody></table></div></div>
      <div><h3 className="hb-h">Top 10 decreases</h3><div className="hb-table"><table><thead><tr><th>Site</th><th>Grid</th><th>{monthLabel(pm)}</th><th>{monthLabel(month)}</th><th>Change</th></tr></thead><tbody>{dec.map(r => <tr key={r.id}><td><b>{r.id}</b></td><td>{r.grid}</td><td>{nf(r.last)}</td><td>{nf(r.kwh)}</td><td className="ok">{nf(r.d)}</td></tr>)}</tbody></table></div></div>
    </div>

    <h3 className="hb-h">4 · Monthly trend</h3>
    <div className="hb-trend">{trend.map(t => <div key={t.m} className={t.m === month ? 'on' : ''} title={nf(t.kwh) + ' kWh'}><small>{(t.kwh / 1e6).toFixed(2)}M</small><i style={{ height: `${t.kwh / tmax * 140}px` }} /><span>{monthLabel(t.m).replace(' 20', ' ')}</span></div>)}</div>
    <p className="hb-note">Criteria: HQ locked, else HQ monthly limit, else RMS monthly; sites with none use their own 3-month average. A site is a high bill when billed above criteria +10%.</p>
  </div>;
}

// ---------------------------------------------------------------- Excel format

const HEAD_PRE = ['Site ID', 'Sub-Region', 'Grid', 'Team Lead', 'Billing Month', 'Billed kWh', 'Last Month kWh', 'Change %', 'Criteria kWh', 'Criteria Basis', 'Excess kWh'];
const HEAD_FILL = ['Category', 'Reason', 'Meter Fault Type', 'Finding Remarks'];

async function exportExcel(region: string, month: string, rows: SiteMonth[], fmap: Map<string, Finding>, name: string) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook(); wb.creator = 'Meter Guard';
  const ws = wb.addWorksheet('Findings', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
  const lists = wb.addWorksheet('Lists', { state: 'veryHidden' });
  [CATEGORIES, SUBS, FAULTS, STATUSES].forEach((l, c) => l.forEach((v, r) => { lists.getCell(r + 1, c + 1).value = v; }));
  ws.columns = [...HEAD_PRE, ...HEAD_FILL].map(h => ({ header: h, key: h, width: Math.max(12, h.length + 4) }));
  ws.getColumn('Finding Remarks').width = 42; ws.getColumn('Reason').width = 26;
  ws.getRow(1).height = 30;
  ws.getRow(1).eachCell((c, i) => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: i <= HEAD_PRE.length ? 'FF4B5D58' : 'FF0A7A5A' } };
  });
  for (const r of rows) {
    const f = fmap.get(r.id + '|' + month);
    ws.addRow({
      'Site ID': Number(r.id) || r.id, 'Sub-Region': region, Grid: r.grid, 'Team Lead': r.tl, 'Billing Month': month, 'Billed kWh': r.kwh, 'Last Month kWh': r.last ?? '',
      'Change %': r.change == null ? '' : Number(r.change.toFixed(1)), 'Criteria kWh': r.criteria == null ? '' : Math.round(r.criteria), 'Criteria Basis': r.basis, 'Excess kWh': Math.round(r.excess),
      Category: f?.category ?? '', Reason: f?.sub_category ?? '', 'Meter Fault Type': f?.meter_fault_type ?? '', 'Finding Remarks': f?.remarks ?? '',
    });
  }
  const n = rows.length + 1, col = (h: string) => ws.getColumn(h).letter;
  const dv = (h: string, ref: string) => { for (let i = 2; i <= Math.max(n, 2); i++) ws.getCell(`${col(h)}${i}`).dataValidation = { type: 'list', allowBlank: true, formulae: [ref], showErrorMessage: true, errorTitle: 'Choose from the list', error: 'Pick a value from the dropdown.' }; };
  dv('Category', `Lists!$A$1:$A$${CATEGORIES.length}`); dv('Reason', `Lists!$B$1:$B$${SUBS.length}`); dv('Meter Fault Type', `Lists!$C$1:$C$${FAULTS.length}`);
  for (let i = 2; i <= n; i++) {
    const row = ws.getRow(i);
    for (let c = 1; c <= HEAD_PRE.length; c++) row.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F4F3' } };
    for (const h of ['Billed kWh', 'Last Month kWh', 'Criteria kWh', 'Excess kWh']) row.getCell(h).numFmt = '#,##0';
  }
  ws.autoFilter = { from: 'A1', to: `${col('Finding Remarks')}1` };
  const help = wb.addWorksheet('How to fill');
  help.getColumn(1).width = 30; help.getColumn(2).width = 90;
  [['Grey columns', 'Filled by Meter Guard. Do not change.'], ['Category', 'As per Actual = DISCO billed exactly what the meter shows. High Billing = bill does not match real consumption.'],
   ['As per Actual → CP theft by owner', 'Meter is correct; owner is taking power from the CP connection.'], ['As per Actual → Network expansion', 'No theft; load increased (new technology, rectifiers, AC). Criteria revision needed.'],
   ['As per Actual → Not identified yet', 'Billed as per meter but cause not found; field visit needed.'], ['High Billing → Meter faulty', 'Choose Meter Fault Type: Meter burnt, Direct connection or Meter display faulty.'],
   ['High Billing → Excessive units charged', 'Meter reading on site differs from the reading the DISCO billed.'],
   ['High Billing → Other', 'Anything else. Finding Remarks required.'], ['Import', 'Upload this same file in Meter Guard → Import & Export RCA → Import findings.']].forEach((r, i) => { help.getCell(i + 1, 1).value = r[0]; help.getCell(i + 1, 1).font = { bold: true }; help.getCell(i + 1, 2).value = r[1]; help.getCell(i + 1, 2).alignment = { wrapText: true }; });
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })); a.download = name; a.click(); URL.revokeObjectURL(a.href);
}

const pick = <T extends string>(list: readonly T[], v: string) => { const t = String(v ?? '').trim().toLowerCase(); if (!t) return null; return list.find(x => x.toLowerCase() === t) ?? list.find(x => x.toLowerCase().startsWith(t)) ?? undefined; };

// ---------------------------------------------------------------- High Bill Review

export function HighBillReview({ client, hb, region }: { client: SupabaseClient; hb: HB; region: string }) {
  const [month, setMonth] = useState('');
  const [show, setShow] = useState<'all' | 'pending' | 'given'>('all');
  const [note, setNote] = useState<{ kind: 'ok' | 'bad' | 'info'; text: string; errors?: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (hb.latest) setMonth(hb.latest); }, [hb.latest]);
  const fmap = useMemo(() => new Map(hb.findings.map(f => [findingKey(f), f])), [hb.findings]);
  const rows = useMemo(() => month ? hb.siteMonth(month) : [], [hb, month]);
  const flagged = rows.filter(r => r.flagged);
  const known = useMemo(() => new Map(rows.map(r => [r.id, r])), [rows]);
  if (hb.loading) return <p className="hb-note">Loading…</p>;
  const shown = flagged.filter(r => { const f = fmap.get(r.id + '|' + month); return show === 'all' || (show === 'pending' ? !f?.category : !!f?.category); });
  const short = region.replace('Central-', 'C');

  async function importFile(file: File) {
    setBusy(true); setNote({ kind: 'info', text: 'Reading ' + file.name + '…' });
    try {
      const raw = await readTable(file);
      const get = (r: Record<string, string>, h: string) => { const k = Object.keys(r).find(x => x.trim().toLowerCase() === h.toLowerCase()); return k ? String(r[k] ?? '').trim() : ''; };
      const errors: string[] = [], recs: Finding[] = [];
      raw.forEach((r, i) => {
        const line = i + 2, id = get(r, 'Site ID').replace(/\.0$/, ''); if (!id) return;
        const m = get(r, 'Billing Month').slice(0, 7) || month;
        const s = known.get(id);
        if (!/^\d{4}-\d{2}$/.test(m)) { errors.push(`Row ${line} (${id}): Billing Month must look like 2026-10.`); return; }
        if (!s && m === month) { errors.push(`Row ${line}: site ${id} has no ${monthLabel(month)} bill in ${region}.`); return; }
        const sub = pick(SUBS, get(r, 'Reason'));
        let cat = pick(CATEGORIES, get(r, 'Category'));
        const fault = pick(FAULTS, get(r, 'Meter Fault Type'));
        const remarks = get(r, 'Finding Remarks');
        const bad = (msg: string) => errors.push(`Row ${line} (${id}): ${msg}`);
        if (sub === undefined) return bad('Reason is not in the list.');
        if (cat === undefined) return bad('Category must be As per Actual or High Billing.');
        if (sub && !cat) cat = isActual(sub) ? 'As per Actual' : 'High Billing';
        if (sub && cat && isActual(sub) !== (cat === 'As per Actual')) return bad(`${sub} belongs to ${isActual(sub) ? 'As per Actual' : 'High Billing'}.`);
        if (cat && !sub) return bad('Choose a Reason.');
        if (sub && !remarks) return bad('Finding Remarks are required.');
        if (sub === 'Meter faulty' && !fault) return bad('Choose a Meter Fault Type for Meter faulty.');
        if (fault === undefined) return bad('Meter Fault Type is not in the list.');
        const old = fmap.get(id + '|' + m);
        recs.push({
          site_id: id, billing_month: m + '-01', sub_region: region, grid: s?.grid ?? old?.grid ?? null, team_leader: s?.tl ?? old?.team_leader ?? null,
          billed_kwh: s?.kwh ?? old?.billed_kwh ?? null, last_month_kwh: s?.last ?? old?.last_month_kwh ?? null, criteria_kwh: s?.criteria ?? old?.criteria_kwh ?? null, criteria_basis: s?.basis ?? old?.criteria_basis ?? null, excess_kwh: s?.excess ?? old?.excess_kwh ?? null,
          category: cat ?? null, sub_category: sub ?? null, meter_fault_type: fault ?? null, remarks: remarks || null,
          field_total_reading: old?.field_total_reading ?? null, field_reading_date: old?.field_reading_date ?? null, disco_billed_reading: old?.disco_billed_reading ?? null, evidence_ref: old?.evidence_ref ?? null,
          action_required: old?.action_required ?? null, action_owner: old?.action_owner ?? null, target_date: old?.target_date ?? null,
          status: sub ? (old?.status && old.status !== 'Pending finding' ? old.status : 'Finding given') : 'Pending finding', closing_remarks: old?.closing_remarks ?? null, updated_at: new Date().toISOString(),
        });
      });
      if (errors.length) { setNote({ kind: 'bad', text: `Import stopped: ${errors.length} row(s) need correction. Nothing was saved.`, errors: errors.slice(0, 40) }); return; }
      if (!recs.length) throw Error('No rows with a Site ID found on the first sheet.');
      for (let i = 0; i < recs.length; i += 300) { const { error } = await client.from('mg_high_bill_findings').upsert(recs.slice(i, i + 300), { onConflict: 'site_id,billing_month' }); if (error) throw Error(error.message); }
      const withF = recs.filter(r => r.category).length;
      setNote({ kind: 'ok', text: `${recs.length} rows saved · ${withF} with findings · ${recs.length - withF} still pending.` });
      await hb.reload();
    } catch (e) { setNote({ kind: 'bad', text: 'Import failed: ' + (e instanceof Error ? e.message : String(e)) }); } finally { setBusy(false); }
  }

  return <div className="hb">
    {hb.tableMissing && <p className="hb-note bad">The findings table is not set up in the database yet, so findings can be exported but not imported.</p>}
    <div className="hb-bar">
      <label>Billing month <select value={month} onChange={e => setMonth(e.target.value)}>{[...hb.months].reverse().map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}</select></label>
      <button type="button" className="primary" onClick={() => exportExcel(region, month, flagged, fmap, `RCA_${short}_${month}.xlsx`)}><Download size={16} /> Export high bills ({flagged.length})</button>
      <label className={'photo-btn' + (busy ? ' busy' : '')}><UploadCloud size={16} /> {busy ? 'Importing…' : 'Import findings (.xlsx)'}<input type="file" accept=".xlsx,.csv" hidden disabled={busy || hb.tableMissing} onChange={e => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ''; }} /></label>
    </div>
    <p className="hb-note">Sub-region steps: <b>1.</b> Export the high bills. <b>2.</b> For each site choose Category and Reason from the dropdowns and write the finding. <b>3.</b> Import the same file. The file can be imported again any time to update findings or status.</p>
    {note && <div className={'hb-msg ' + note.kind}>{note.text}{note.errors && <ul>{note.errors.map(e => <li key={e}>{e}</li>)}</ul>}</div>}
    <div className="hb-chips">{(['all', 'pending', 'given'] as const).map(k => <button key={k} type="button" className={show === k ? 'on' : ''} onClick={() => setShow(k)}>{k === 'all' ? `All high bills (${flagged.length})` : k === 'pending' ? `Pending finding (${flagged.filter(r => !fmap.get(r.id + '|' + month)?.category).length})` : `Finding given (${flagged.filter(r => fmap.get(r.id + '|' + month)?.category).length})`}</button>)}</div>
    <div className="hb-table"><table><thead><tr><th>Site</th><th>Grid</th><th>Team Lead</th><th>Billed kWh</th><th>Last month</th><th>Criteria</th><th>Excess kWh</th><th>Category</th><th>Finding</th><th>Status</th></tr></thead>
      <tbody>{shown.map(r => { const f = fmap.get(r.id + '|' + month); return <tr key={r.id}><td><b>{r.id}</b></td><td>{r.grid}</td><td>{r.tl}</td><td>{nf(r.kwh)}</td><td>{nf(r.last)}</td><td>{nf(r.criteria)}<small>{r.basis}</small></td><td className="bad">{nf(r.excess)}</td><td>{f?.sub_category ?? <span className="hb-tag pend">Pending</span>}</td><td className="wrap">{f?.remarks ?? ''}</td><td><span className={'hb-tag ' + (f?.status === 'Closed' ? 'ok' : f?.category ? 'info' : 'pend')}>{f?.status ?? 'Pending finding'}</span></td></tr>; })}
        {!shown.length && <tr><td colSpan={10} className="hb-empty">No sites in this list.</td></tr>}</tbody></table></div>
  </div>;
}

// ---------------------------------------------------------------- Field Cases

export function FieldCases({ client, hb, region }: { client: SupabaseClient; hb: HB; region: string }) {
  const [sub, setSub] = useState<string>('All');
  const nowMonth = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 7);
  const [vm, setVm] = useState(nowMonth);
  const readingDay = useReadingDays(client, region, hb.cycles);
  const nextOf = (m: string) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7); };
  const visitMonths = useMemo(() => { const out: string[] = []; let m = nextOf(nowMonth); for (let k = 0; k < 8; k++) { out.push(m); m = prevMonth(m); } return out; }, [nowMonth]);
  const flaggedBy = useMemo(() => new Map(hb.months.slice(-9).map(m => [m, hb.siteMonth(m).filter(r => r.flagged)])), [hb]);
  if (hb.loading) return <p className="hb-note">Loading…</p>;
  const now = Date.now(), DAY = 864e5, PKT = 5 * 3600e3;
  const bm = prevMonth(vm); // the bills reviewed in visit month vm: last month's bills
  const monthOf = (t: number) => new Date(t + PKT).toISOString().slice(0, 7);
  const fmap = new Map(hb.findings.map(f => [findingKey(f), f]));
  const visitsBy = new Map<string, number[]>(); for (const v of hb.visits) { const a = visitsBy.get(v.site_id) ?? []; a.push(Date.parse(v.reading_at)); visitsBy.set(v.site_id, a); }
  for (const a of visitsBy.values()) a.sort((x, y) => x - y);
  const visitsIn = (code: string, from: string, to: string) => { const id = hb.uuid.get(code); return id ? (visitsBy.get(id) ?? []).filter(t => { const m = monthOf(t); return m >= from && m <= to; }) : []; };
  const nextBill = (code: string, m: string) => hb.bills.get(code)?.m[nextOf(m)] ?? null;
  const isResolved = (code: string, m: string, crit: number | null) => { const nb = nextBill(code, m); return nb != null && crit != null && nb <= crit * FLAG; };

  // High bills of last month, plus older high bills that were never visited in their visit month and are not yet back
  // within criteria: they carry over month after month until a field visit is done.
  type Case = { id: string; grid: string; tl: string; month: string; excess: number; criteria: number | null; f?: Finding; carriedFrom?: string; alsoHigh: string[] };
  const cases = new Map<string, Case>();
  for (const r of flaggedBy.get(bm) ?? []) cases.set(r.id, { id: r.id, grid: r.grid, tl: r.tl, month: bm, excess: r.excess, criteria: r.criteria, f: fmap.get(r.id + '|' + bm), alsoHigh: [] });
  const older: { id: string; grid: string; tl: string; month: string; excess: number; criteria: number | null }[] = [];
  for (const [m, list] of flaggedBy) if (m < bm) for (const r of list) older.push({ id: r.id, grid: r.grid, tl: r.tl, month: m, excess: r.excess, criteria: r.criteria });
  for (const f of hb.findings) { const m = f.billing_month.slice(0, 7); if (f.sub_category && m < bm && !older.some(o => o.id === f.site_id && o.month === m)) older.push({ id: f.site_id, grid: f.grid ?? '', tl: f.team_leader ?? '', month: m, excess: f.excess_kwh ?? 0, criteria: f.criteria_kwh }); }
  older.sort((a, b) => b.month.localeCompare(a.month));
  for (const o of older) {
    const planned = nextOf(o.month);
    if (visitsIn(o.id, planned, prevMonth(vm)).length) continue;        // visited in its own month (or since)
    if (isResolved(o.id, o.month, o.criteria)) continue;               // next bill back within criteria
    const have = cases.get(o.id);
    if (have) { if (!have.alsoHigh.includes(o.month)) have.alsoHigh.push(o.month); if (!have.carriedFrom || planned < have.carriedFrom) have.carriedFrom = have.month === bm ? have.carriedFrom ?? planned : planned; continue; }
    cases.set(o.id, { ...o, f: fmap.get(o.id + '|' + o.month), carriedFrom: planned, alsoHigh: [] });
  }
  const all = [...cases.values()];
  const resolved = (c: Case) => isResolved(c.id, c.month, c.criteria);
  const visit = (c: Case) => { const id = hb.uuid.get(c.id), rd = id ? readingDay(id) : null; if (!rd) return null; const [y, mo] = vm.split('-').map(Number); return dayIn(y, mo - 1, rd.day); };
  const win = (t: number) => { const d = (x: number) => new Date(x + PKT).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' }); return `${d(t - 2 * DAY)} – ${d(t + 2 * DAY)}`; };
  const reason = (c: Case) => c.f?.sub_category ?? 'Pending RCA';
  const lastRead = new Map<string, number>(); for (const x of hb.cycles) if (x.reading_date) { const t = Date.parse(x.reading_date); if (t > (lastRead.get(x.site_id) ?? 0)) lastRead.set(x.site_id, t); }
  const dt = (t: number | null | undefined) => t == null ? '—' : new Date(t + PKT).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' });
  const vis = (c: Case, k: number) => visitsIn(c.id, vm, vm)[k] ?? null;
  const open = all.filter(c => !resolved(c));
  const visited = all.filter(c => vis(c, 0) != null);
  const carried = all.filter(c => c.carriedFrom && c.month !== bm);
  const missed = vm <= nowMonth ? open.filter(c => vis(c, 0) == null && (() => { const t = visit(c); return vm < nowMonth || (t != null && t + 2 * DAY < now); })()) : [];
  const dueWeek = vm === nowMonth || vm === nextOf(nowMonth) ? open.filter(c => { const t = visit(c); return vis(c, 0) == null && t != null && t + 2 * DAY >= now && t - 2 * DAY <= now + 7 * DAY; }) : [];
  const list = (sub === 'All' ? all : sub === 'Carried over' ? carried : all.filter(c => reason(c) === sub)).sort((a, b) => Number(resolved(a)) - Number(resolved(b)) || (visit(a) ?? 9e15) - (visit(b) ?? 9e15) || b.excess - a.excess);
  const n = (cat: string) => all.filter(c => c.f?.category === cat).length;
  const vmShort = monthLabel(vm).slice(0, 3);
  const rca = all.filter(c => c.f?.sub_category).length;
  const exportRows: SiteMonth[] = list.map(c => ({ id: c.id, grid: c.grid, tl: c.tl, kwh: hb.bills.get(c.id)?.m[c.month] ?? 0, last: null, change: null, criteria: c.criteria, basis: c.carriedFrom && c.month !== bm ? 'Carried from ' + monthLabel(c.carriedFrom) : '', excess: c.excess, flagged: true }));
  return <div className="hb">
    <div className="hb-bar"><label>Visit month <select value={vm} onChange={e => { setVm(e.target.value); setSub('All'); }}>{visitMonths.map(m => <option key={m} value={m}>{monthLabel(m)}{m === nowMonth ? ' (this month)' : ''}</option>)}</select></label>
      <span>Visits in <b>{monthLabel(vm)}</b> for the <b>{monthLabel(bm)}</b> high bills, plus older high bills not visited in their month (carried over).</span></div>
    <div className="hb-kpis">
      {card('Sites to visit · ' + monthLabel(vm), nf(all.length), `${nf(all.length - carried.length)} high bills of ${monthLabel(bm)} + ${nf(carried.length)} carried over`, 'bad', <AlertTriangle size={15} />)}
      {card('Visited in ' + vmShort, `${nf(visited.length)} / ${nf(all.length)}`, `${nf(missed.length)} window passed, not visited — carry to ${monthLabel(nextOf(vm))}`, visited.length === all.length ? 'ok' : 'neutral')}
      {card('RCA given', `${nf(rca)} / ${nf(all.length)}`, `As per Actual ${nf(n('As per Actual'))} · High Billing ${nf(n('High Billing'))}`, rca === all.length ? 'ok' : 'neutral')}
      {card('Resolved on next bill', nf(all.length - open.length), 'back within criteria +10%', 'ok', <CheckCircle2 size={15} />)}
      {card('Visits due in 7 days', nf(dueWeek.length), 'DISCO reading date ±2 days', dueWeek.length ? 'bad' : 'ok')}
    </div>
    <div className="hb-subtabs">{['All', 'Carried over', 'Pending RCA', ...SUBS].map(s => { const c = s === 'All' ? open.length : s === 'Carried over' ? carried.length : open.filter(x => reason(x) === s).length; return <button key={s} type="button" className={(sub === s ? 'on ' : '') + (['All', 'Pending RCA', 'Carried over'].includes(s) ? '' : isActual(s) ? 'a' : 'b')} onClick={() => setSub(s)}>{s === 'All' ? 'All sites' : s}<b>{c}</b></button>; })}</div>
    <div className="hb-bar"><span style={{ marginLeft: 0 }}>Field staff visit each site inside its window: the DISCO meter-reading date in {monthLabel(vm)} ±2 days. A site not visited in its month moves to the next month's plan until it is visited or its next bill is back within criteria.</span>
      <button type="button" className="primary" style={{ marginLeft: 'auto' }} disabled={!exportRows.length} onClick={() => void exportExcel(region, bm, exportRows, fmap, `Visit_Plan_${region.replace('Central-', 'C')}_${vm}.xlsx`)}><Download size={16} /> Export</button></div>
    <div className="hb-table"><table><thead><tr><th>Site</th><th>Grid</th><th>Team Lead</th><th>High bill</th><th>Reason</th><th>Excess kWh</th><th>Last bill reading</th><th>1st visit ({vmShort})</th><th>2nd visit ({vmShort})</th><th>Visit window</th><th>Next bill expected</th><th>Next bill</th></tr></thead>
      <tbody>{list.map(c => { const nb = nextBill(c.id, c.month), ok = resolved(c), t = visit(c), r = reason(c), v1 = vis(c, 0), late = !ok && !v1 && t != null && (vm < nowMonth || t + 2 * DAY < now); return <tr key={c.id + c.month} title={c.f?.remarks ?? ''}>
        <td><b>{c.id}</b></td><td>{c.grid}</td><td>{c.tl}</td>
        <td>{monthLabel(c.month)}{c.carriedFrom && c.month !== bm ? <small className="hb-carry">Carried over · not visited in {monthLabel(c.carriedFrom)}</small> : c.alsoHigh.length ? <small className="hb-carry">Also high {c.alsoHigh.map(monthLabel).join(', ')}, not visited</small> : null}</td>
        <td><span className={'hb-tag ' + (!c.f?.sub_category ? 'info' : isActual(r) ? 'ok' : 'pend')}>{r}{c.f?.meter_fault_type ? ' · ' + c.f.meter_fault_type : ''}</span></td>
        <td className="bad">{nf(c.excess)}</td><td>{dt(lastRead.get(hb.uuid.get(c.id) ?? ''))}</td>
        <td className={v1 ? 'ok' : late ? 'bad' : ''}>{v1 ? dt(v1) : late ? 'Missed → ' + monthLabel(nextOf(vm)).slice(0, 3) : 'Not done'}</td><td className={vis(c, 1) ? 'ok' : ''}>{vis(c, 1) ? dt(vis(c, 1)) : 'Not done'}</td>
        <td className={!ok && !v1 && t != null && t - 2 * DAY <= now + 7 * DAY && t + 2 * DAY >= now ? 'bad' : ''}>{ok ? '—' : t == null ? 'Reading day unknown' : win(t)}</td><td>{t == null ? '—' : <>{dt(t + 5 * DAY)}<small>read {dt(t)}</small></>}</td>
        <td className={nb == null ? '' : ok ? 'ok' : 'bad'}>{nb == null ? 'Awaited' : ok ? 'Resolved · ' + nf(nb) : 'Still high · ' + nf(nb)}</td></tr>; })}
        {!list.length && <tr><td colSpan={12} className="hb-empty">No sites to visit in this list.</td></tr>}</tbody></table></div>
  </div>;
}

/** The three linked tabs share one load of the sub-region's billing and findings. */
export function HighBillArea({ client, region, tab, setTab, uploads }: { client: SupabaseClient; region: string; tab: 'hb-overview' | 'hb-review' | 'hb-cases'; setTab: (t: 'hb-overview' | 'hb-review' | 'hb-cases') => void; uploads?: JSX.Element | null }) {
  const hb = useHighBill(client, region);
  return tab === 'hb-overview' ? <BillingOverview hb={hb} region={region} onOpen={setTab} /> : tab === 'hb-review' ? <><HighBillReview client={client} hb={hb} region={region} />{uploads && <details className="hb-uploads"><summary>Data upload (admin): billing history</summary>{uploads}</details>}</> : <FieldCases client={client} hb={hb} region={region} />;
}
