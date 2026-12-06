import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, TrendingDown, TrendingUp, UploadCloud } from 'lucide-react';
import { readTable } from './CorporateImport';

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
  const [state, setState] = useState<{ loading: boolean; error: string; bills: Map<string, { grid: string; tl: string; m: Record<string, number> }>; crit: Map<string, { kwh: number; basis: string }>; findings: Finding[]; tableMissing: boolean }>({ loading: true, error: '', bills: new Map(), crit: new Map(), findings: [], tableMissing: false });
  const load = useCallback(async () => {
    setState(s => ({ ...s, loading: true, error: '' }));
    try {
      const [rows, hq, rms, sites, db] = await Promise.all([
        pages<{ site_id: string; grid: string | null; team_leader: string | null; months: Record<string, number> }>((a, b) => client.rpc('mg_region_billing', { p_region: region }).range(a, b)),
        pages<{ site_id: string; locked_kwh: number }>((a, b) => client.from('mg_master_hq_locked_criteria').select('site_id,locked_kwh').range(a, b)),
        pages<{ site_id: string; rms_kwh: number }>((a, b) => client.from('mg_master_rms_consumption').select('site_id,rms_kwh').range(a, b)),
        pages<{ site_code: string; monthly_limit: number | null }>((a, b) => client.from('meter_sites').select('site_code,monthly_limit').eq('sub_region', region).range(a, b)),
        pages<{ site_id: string; grid: string | null; team_leader: string | null }>((a, b) => client.from('mg_site_db').select('site_id,grid,team_leader').eq('sub_region', region).range(a, b)),
      ]);
      const sdb = new Map(db.map(x => [x.site_id, x]));
      const bills = new Map<string, { grid: string; tl: string; m: Record<string, number> }>();
      for (const r of rows) bills.set(r.site_id, { grid: (sdb.get(r.site_id)?.grid || r.grid || 'Unassigned').toUpperCase(), tl: sdb.get(r.site_id)?.team_leader || r.team_leader || '—', m: r.months || {} });
      const crit = new Map<string, { kwh: number; basis: string }>();
      for (const x of rms) if (Number(x.rms_kwh) > 0) crit.set(String(x.site_id), { kwh: Number(x.rms_kwh), basis: 'RMS' });
      for (const x of sites) if (Number(x.monthly_limit) > 0) crit.set(String(x.site_code), { kwh: Number(x.monthly_limit), basis: 'HQ limit' });
      for (const x of hq) if (Number(x.locked_kwh) > 0) crit.set(String(x.site_id), { kwh: Number(x.locked_kwh), basis: 'HQ locked' });
      let findings: Finding[] = [], tableMissing = false;
      const f = await client.from('mg_high_bill_findings').select('*').eq('sub_region', region).limit(10000);
      if (f.error) tableMissing = /does not exist|schema cache/i.test(f.error.message); else findings = (f.data as Finding[]) ?? [];
      setState({ loading: false, error: '', bills, crit, findings, tableMissing });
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
      {card('Good', nf(down.length), `sites reduced vs ${monthLabel(pm)}`, 'ok')}
      {card('Bad', nf(up.length), `sites increased vs ${monthLabel(pm)}`, 'bad')}
      {card('High bills flagged', nf(flagged.length), `${nf(flagged.reduce((a, r) => a + r.excess, 0))} kWh above criteria`, 'bad', <AlertTriangle size={15} />)}
    </div>

    <h3 className="hb-h">2 · High bills categorization</h3>
    <div className="hb-kpis">
      {card('Findings given', `${nf(given)} / ${nf(flagged.length)}`, 'by sub-region', given === flagged.length ? 'ok' : 'neutral')}
      {card('Pending finding', nf(flagged.length - given), 'sub-region to classify', flagged.length - given ? 'bad' : 'ok')}
      {card('As per Actual', nf(byCat('As per Actual')), 'billed = meter reading', 'info')}
      {card('High Billing', nf(byCat('High Billing')), 'bill ≠ real consumption', 'info')}
    </div>
    <div className="hb-split">{SUBS.map(s => { const n = f.filter(x => x?.sub_category === s).length; return <div key={s} className={isActual(s) ? 'a' : 'b'}><small>{isActual(s) ? 'As per Actual' : 'High Billing'}</small><b>{n}</b>{s}</div>; })}</div>
    <div className="hb-actions"><button type="button" className="primary" onClick={() => onOpen('hb-review')}><FileSpreadsheet size={16} /> Open High Bill Review</button><button type="button" className="photo-btn" onClick={() => onOpen('hb-cases')}>Open Field Cases</button></div>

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
const HEAD_FILL = ['Category', 'Reason', 'Meter Fault Type', 'Finding Remarks', 'Field Total Reading', 'Field Reading Date', 'DISCO Billed Reading', 'Evidence Ref', 'Action Required', 'Action Owner', 'Target Date', 'Status', 'Closing Remarks'];

async function exportExcel(region: string, month: string, rows: SiteMonth[], fmap: Map<string, Finding>, name: string) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook(); wb.creator = 'Meter Guard';
  const ws = wb.addWorksheet('Findings', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
  const lists = wb.addWorksheet('Lists', { state: 'veryHidden' });
  [CATEGORIES, SUBS, FAULTS, STATUSES].forEach((l, c) => l.forEach((v, r) => { lists.getCell(r + 1, c + 1).value = v; }));
  ws.columns = [...HEAD_PRE, ...HEAD_FILL].map(h => ({ header: h, key: h, width: Math.max(12, h.length + 4) }));
  ws.getColumn('Finding Remarks').width = 42; ws.getColumn('Action Required').width = 30; ws.getColumn('Reason').width = 26; ws.getColumn('Closing Remarks').width = 30;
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
      'Field Total Reading': f?.field_total_reading ?? '', 'Field Reading Date': f?.field_reading_date ?? '', 'DISCO Billed Reading': f?.disco_billed_reading ?? '', 'Evidence Ref': f?.evidence_ref ?? '',
      'Action Required': f?.action_required ?? '', 'Action Owner': f?.action_owner ?? '', 'Target Date': f?.target_date ?? '', Status: f?.status ?? 'Pending finding', 'Closing Remarks': f?.closing_remarks ?? '',
    });
  }
  const n = rows.length + 1, col = (h: string) => ws.getColumn(h).letter;
  const dv = (h: string, ref: string) => { for (let i = 2; i <= Math.max(n, 2); i++) ws.getCell(`${col(h)}${i}`).dataValidation = { type: 'list', allowBlank: true, formulae: [ref], showErrorMessage: true, errorTitle: 'Choose from the list', error: 'Pick a value from the dropdown.' }; };
  dv('Category', `Lists!$A$1:$A$${CATEGORIES.length}`); dv('Reason', `Lists!$B$1:$B$${SUBS.length}`); dv('Meter Fault Type', `Lists!$C$1:$C$${FAULTS.length}`); dv('Status', `Lists!$D$1:$D$${STATUSES.length}`);
  for (let i = 2; i <= n; i++) {
    const row = ws.getRow(i);
    for (let c = 1; c <= HEAD_PRE.length; c++) row.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F4F3' } };
    for (const h of ['Billed kWh', 'Last Month kWh', 'Criteria kWh', 'Excess kWh', 'Field Total Reading', 'DISCO Billed Reading']) row.getCell(h).numFmt = '#,##0';
  }
  ws.autoFilter = { from: 'A1', to: `${col('Closing Remarks')}1` };
  const help = wb.addWorksheet('How to fill');
  help.getColumn(1).width = 30; help.getColumn(2).width = 90;
  [['Grey columns', 'Filled by Meter Guard. Do not change.'], ['Category', 'As per Actual = DISCO billed exactly what the meter shows. High Billing = bill does not match real consumption.'],
   ['As per Actual → CP theft by owner', 'Meter is correct; owner is taking power from the CP connection.'], ['As per Actual → Network expansion', 'No theft; load increased (new technology, rectifiers, AC). Criteria revision needed.'],
   ['As per Actual → Not identified yet', 'Billed as per meter but cause not found; field visit needed.'], ['High Billing → Meter faulty', 'Choose Meter Fault Type: Meter burnt, Direct connection or Meter display faulty.'],
   ['High Billing → Excessive units charged', 'Meter reading on site differs from the reading the DISCO billed. Fill Field Total Reading, its date, and DISCO Billed Reading.'],
   ['High Billing → Other', 'Anything else. Finding Remarks required.'], ['Status', 'Pending finding → Finding given → Field verification → Action taken → Closed (bill came down).'],
   ['Dates', 'Use dd-mmm-yyyy or yyyy-mm-dd.'], ['Import', 'Upload this same file in Meter Guard → High Bill Review → Import findings.']].forEach((r, i) => { help.getCell(i + 1, 1).value = r[0]; help.getCell(i + 1, 1).font = { bold: true }; help.getCell(i + 1, 2).value = r[1]; help.getCell(i + 1, 2).alignment = { wrapText: true }; });
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })); a.download = name; a.click(); URL.revokeObjectURL(a.href);
}

const excelDate = (v: string) => {
  const t = String(v ?? '').trim(); if (!t) return null;
  if (/^\d{4,5}(\.\d+)?$/.test(t)) { const d = new Date(Date.UTC(1899, 11, 30) + Number(t) * 864e5); return d.toISOString().slice(0, 10); }
  const d = new Date(t); return isNaN(d.getTime()) ? undefined : new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
};
const numOrNull = (v: string) => { const t = String(v ?? '').replace(/,/g, '').trim(); if (!t) return null; const n = Number(t); return Number.isFinite(n) ? n : undefined; };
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
        const fault = pick(FAULTS, get(r, 'Meter Fault Type')), status = pick(STATUSES, get(r, 'Status'));
        const fr = numOrNull(get(r, 'Field Total Reading')), dr = numOrNull(get(r, 'DISCO Billed Reading'));
        const frd = excelDate(get(r, 'Field Reading Date')), td = excelDate(get(r, 'Target Date'));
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
        if (status === undefined) return bad('Status is not in the list.');
        if (fr === undefined || dr === undefined) return bad('Readings must be numbers.');
        if (frd === undefined || td === undefined) return bad('Dates are not valid.');
        if (sub === 'Excessive units charged' && (fr == null || dr == null)) return bad('Excessive units charged needs Field Total Reading and DISCO Billed Reading.');
        const old = fmap.get(id + '|' + m);
        recs.push({
          site_id: id, billing_month: m + '-01', sub_region: region, grid: s?.grid ?? old?.grid ?? null, team_leader: s?.tl ?? old?.team_leader ?? null,
          billed_kwh: s?.kwh ?? old?.billed_kwh ?? null, last_month_kwh: s?.last ?? old?.last_month_kwh ?? null, criteria_kwh: s?.criteria ?? old?.criteria_kwh ?? null, criteria_basis: s?.basis ?? old?.criteria_basis ?? null, excess_kwh: s?.excess ?? old?.excess_kwh ?? null,
          category: cat ?? null, sub_category: sub ?? null, meter_fault_type: fault ?? null, remarks: remarks || null,
          field_total_reading: fr ?? null, field_reading_date: frd ?? null, disco_billed_reading: dr ?? null, evidence_ref: get(r, 'Evidence Ref') || null,
          action_required: get(r, 'Action Required') || null, action_owner: get(r, 'Action Owner') || null, target_date: td ?? null,
          status: status ?? (sub ? (old?.status && old.status !== 'Pending finding' ? old.status : 'Finding given') : 'Pending finding'), closing_remarks: get(r, 'Closing Remarks') || null, updated_at: new Date().toISOString(),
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
      <button type="button" className="primary" onClick={() => exportExcel(region, month, flagged, fmap, `High_Bill_Review_${short}_${month}.xlsx`)}><Download size={16} /> Export high bills ({flagged.length})</button>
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

export function FieldCases({ hb, region }: { hb: HB; region: string }) {
  const [sub, setSub] = useState<string>(SUBS[0]);
  const [open, setOpen] = useState<'open' | 'closed'>('open');
  if (hb.loading) return <p className="hb-note">Loading…</p>;
  const all = hb.findings.filter(f => f.sub_category);
  const list = all.filter(f => f.sub_category === sub && (open === 'open' ? f.status !== 'Closed' : f.status === 'Closed')).sort((a, b) => (b.excess_kwh ?? 0) - (a.excess_kwh ?? 0));
  const today = new Date().toISOString().slice(0, 10);
  const fmap = new Map(hb.findings.map(f => [findingKey(f), f]));
  // next bill after the finding month: did it come down below criteria +10%?
  const nextBill = (f: Finding) => { const [y, m] = f.billing_month.split('-').map(Number); const nm = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); return hb.bills.get(f.site_id)?.m[nm] ?? null; };
  const asRows = (fs: Finding[]): SiteMonth[] => fs.map(f => ({ id: f.site_id, grid: f.grid ?? '', tl: f.team_leader ?? '', kwh: f.billed_kwh ?? 0, last: f.last_month_kwh, change: null, criteria: f.criteria_kwh, basis: f.criteria_basis ?? '', excess: f.excess_kwh ?? 0, flagged: true }));
  return <div className="hb">
    <div className="hb-subtabs">{SUBS.map(s => { const n = all.filter(f => f.sub_category === s && f.status !== 'Closed').length; return <button key={s} type="button" className={(sub === s ? 'on ' : '') + (isActual(s) ? 'a' : 'b')} onClick={() => setSub(s)}>{s}<b>{n}</b></button>; })}</div>
    <div className="hb-bar">
      <div className="hb-chips">{(['open', 'closed'] as const).map(k => <button key={k} type="button" className={open === k ? 'on' : ''} onClick={() => setOpen(k)}>{k === 'open' ? 'Open cases' : 'Closed'}</button>)}</div>
      <button type="button" className="primary" disabled={!list.length} onClick={() => { const m = list[0]?.billing_month.slice(0, 7) ?? ''; void exportExcel(region, m, asRows(list.filter(f => f.billing_month.slice(0, 7) === m)), fmap, `Field_Cases_${sub.replace(/\s+/g, '_')}_${region.replace('Central-', 'C')}_${m}.xlsx`); }}><Download size={16} /> Export to update status</button>
    </div>
    <p className="hb-note">Field staff work these sites. Update Action, Owner, Target Date and Status in the exported file and import it in High Bill Review. A case is closed when the next bill is back within criteria.</p>
    <div className="hb-table"><table><thead><tr><th>Site</th><th>Grid</th><th>Team Lead</th><th>Bill month</th><th>Billed</th><th>Excess</th>{sub === 'Meter faulty' && <th>Fault</th>}{sub === 'Excessive units charged' && <><th>Field reading</th><th>DISCO reading</th></>}<th>Finding</th><th>Action</th><th>Owner</th><th>Target</th><th>Next bill</th><th>Status</th></tr></thead>
      <tbody>{list.map(f => { const nb = nextBill(f), late = f.target_date && f.target_date < today && f.status !== 'Closed', down = nb != null && f.criteria_kwh != null && nb <= f.criteria_kwh * FLAG; return <tr key={findingKey(f)}>
        <td><b>{f.site_id}</b></td><td>{f.grid}</td><td>{f.team_leader}</td><td>{monthLabel(f.billing_month)}</td><td>{nf(f.billed_kwh)}</td><td className="bad">{nf(f.excess_kwh)}</td>
        {sub === 'Meter faulty' && <td>{f.meter_fault_type}</td>}{sub === 'Excessive units charged' && <><td>{nf(f.field_total_reading, 2)}</td><td>{nf(f.disco_billed_reading, 2)}</td></>}
        <td className="wrap">{f.remarks}</td><td className="wrap">{f.action_required}</td><td>{f.action_owner}</td><td className={late ? 'bad' : ''}>{f.target_date ?? '—'}{late ? ' · overdue' : ''}</td>
        <td className={nb == null ? '' : down ? 'ok' : 'bad'}>{nb == null ? 'awaited' : nf(nb) + (down ? ' ✓' : '')}</td><td><span className={'hb-tag ' + (f.status === 'Closed' ? 'ok' : 'info')}>{f.status}</span></td></tr>; })}
        {!list.length && <tr><td colSpan={14} className="hb-empty">No {open} cases in {sub}.</td></tr>}</tbody></table></div>
  </div>;
}

/** The three linked tabs share one load of the sub-region's billing and findings. */
export function HighBillArea({ client, region, tab, setTab }: { client: SupabaseClient; region: string; tab: 'hb-overview' | 'hb-review' | 'hb-cases'; setTab: (t: 'hb-overview' | 'hb-review' | 'hb-cases') => void }) {
  const hb = useHighBill(client, region);
  return tab === 'hb-overview' ? <BillingOverview hb={hb} region={region} onOpen={setTab} /> : tab === 'hb-review' ? <HighBillReview client={client} hb={hb} region={region} /> : <FieldCases hb={hb} region={region} />;
}
