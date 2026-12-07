import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CheckCircle2, Download, Eye, FileDown, Plus, ShieldCheck, Upload } from 'lucide-react';
import { readTable } from './CorporateImport';
import { parseDate } from './billPdf';

export const ACTION_TYPES = ['CP meter replaced (faulty)', 'CP theft removed', 'Direct connection removed', 'Excessive units corrected by DISCO', 'Load / criteria revised', 'Other'] as const;
type Impact = {
  id: string; site_id: string; sub_region: string | null; grid: string | null; team_leader: string | null; action_type: string; action_date: string; details: string | null; reference: string | null;
  pre_avg_kwh: number | null; pre_bills: number; post_avg_kwh: number | null; post_bills: number; visit1_at: string | null; visit2_at: string | null;
  field_kwh_month: number | null; after_kwh_month: number | null; criteria_kwh: number | null; saving_kwh_month: number | null; surveillance_status: string;
};
const nf = (v: number | null | undefined) => v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('en-PK', { maximumFractionDigits: 0 });
const dt = (v: string | null) => v ? new Date(v.length <= 10 ? v + 'T12:00:00+05:00' : v).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'Asia/Karachi' }) : '—';
const STATUS = ['Awaiting 1st visit', 'Awaiting 2nd visit', 'Verified: field', 'Verified: field + bill'];
const verified = (s: string) => s.startsWith('Verified');

/** Excel serial day, ISO date or "20-Nov-26" → yyyy-mm-dd. */
function toIso(v: string): string | null {
  const t = v.trim(); if (!t) return null;
  if (/^\d{5}(\.\d+)?$/.test(t)) return new Date(Math.round((Number(t) - 25569) * 864e5)).toISOString().slice(0, 10);
  return parseDate(t);
}

export default function ActionTaken({ client, region }: { client: SupabaseClient; region: string }) {
  const [rows, setRows] = useState<Impact[]>([]);
  const [busy, setBusy] = useState(true);
  const [note, setNote] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [filter, setFilter] = useState('All');
  const [form, setForm] = useState({ site: '', type: ACTION_TYPES[0] as string, date: new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10), details: '' });
  const [adding, setAdding] = useState(false);
  const [group, setGroup] = useState<'days' | 'type' | 'month'>('days');

  const load = useCallback(async () => {
    setBusy(true);
    const { data, error } = await client.from('mg_master_action_impact').select('*').eq('sub_region', region).order('action_date', { ascending: false }).limit(5000);
    if (error) setNote({ kind: 'err', text: error.message }); else setRows((data ?? []) as Impact[]);
    setBusy(false);
  }, [client, region]);
  useEffect(() => { void load(); }, [load]);

  async function save(recs: { site_id: string; sub_region: string; action_type: string; action_date: string; details: string | null; reference: string | null }[]) {
    const who = sessionStorage.getItem('mg_name') || null;
    for (let i = 0; i < recs.length; i += 200) {
      const { error } = await client.from('mg_action_taken').upsert(recs.slice(i, i + 200).map(r => ({ ...r, uploaded_by: who, updated_at: new Date().toISOString() })), { onConflict: 'site_id,action_type,action_date' });
      if (error) throw Error(error.message);
    }
  }

  async function importFile(file: File) {
    setNote({ kind: 'info', text: 'Reading ' + file.name + '…' });
    try {
      const raw = await readTable(file);
      const get = (r: Record<string, string>, h: string) => { const k = Object.keys(r).find(x => x.trim().toLowerCase() === h.toLowerCase()); return k ? String(r[k] ?? '').trim() : ''; };
      const errors: string[] = [], recs: Parameters<typeof save>[0] = [];
      raw.forEach((r, i) => {
        const line = i + 2, id = get(r, 'Site ID').replace(/\.0$/, ''); if (!id) return;
        const type = ACTION_TYPES.find(t => t.toLowerCase() === get(r, 'Action Type').toLowerCase());
        const date = toIso(get(r, 'Action Date'));
        if (!type) return void errors.push(`Row ${line} (${id}): Action Type must be one of the list.`);
        if (!date) return void errors.push(`Row ${line} (${id}): Action Date is missing or not a date.`);
        if (date > new Date().toISOString().slice(0, 10)) return void errors.push(`Row ${line} (${id}): Action Date is in the future.`);
        recs.push({ site_id: id, sub_region: region, action_type: type, action_date: date, details: get(r, 'Details') || null, reference: get(r, 'Reference / Vendor') || null });
      });
      if (!recs.length) throw Error(errors[0] ?? 'No rows found. Use the template: Site ID, Action Type, Action Date, Details, Reference / Vendor.');
      await save(recs);
      setNote({ kind: errors.length ? 'info' : 'ok', text: `${recs.length} action${recs.length > 1 ? 's' : ''} saved and put under surveillance.${errors.length ? ` ${errors.length} row(s) skipped: ${errors.slice(0, 3).join(' ')}` : ''}` });
      await load();
    } catch (e) { setNote({ kind: 'err', text: e instanceof Error ? e.message : String(e) }); }
  }

  async function template() {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Action Taken'), lists = wb.addWorksheet('Lists');
    ACTION_TYPES.forEach((t, i) => { lists.getCell(i + 1, 1).value = t; }); lists.state = 'veryHidden';
    ws.columns = [{ header: 'Site ID', key: 'a', width: 12 }, { header: 'Action Type', key: 'b', width: 34 }, { header: 'Action Date', key: 'c', width: 14 }, { header: 'Details', key: 'd', width: 50 }, { header: 'Reference / Vendor', key: 'e', width: 26 }];
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }; ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF164D43' } };
    for (let r = 2; r <= 500; r++) {
      ws.getCell(r, 2).dataValidation = { type: 'list', allowBlank: true, formulae: [`Lists!$A$1:$A$${ACTION_TYPES.length}`] };
      ws.getCell(r, 3).numFmt = 'dd-mmm-yy';
      ws.getCell(r, 3).dataValidation = { type: 'date', operator: 'greaterThan', allowBlank: true, formulae: [new Date(2025, 0, 1)] };
    }
    ws.addRow({ a: '4199', b: 'CP meter replaced (faulty)', c: new Date(), d: 'Burnt meter replaced by LESCO, new meter no. ...', e: 'LESCO / SDO City Kasur' });
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    const blob = new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `Action_Taken_${region.replace('Central-', 'C')}_template.xlsx`; a.click();
  }

  async function exportXlsx() {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Action impact');
    ws.columns = ['Site ID', 'Grid', 'Team Lead', 'Action', 'Action Date', 'Details', 'Before (avg of 3 bills) kWh', '1st visit', '2nd visit', 'After kWh/month', 'After basis', 'Saving kWh/month', 'Saving %', 'Status'].map(h => ({ header: h, width: Math.max(12, h.length + 2) }));
    for (const r of shown) ws.addRow([r.site_id, r.grid, r.team_leader, r.action_type, r.action_date, r.details, r.pre_avg_kwh, r.visit1_at?.slice(0, 10), r.visit2_at?.slice(0, 10), r.after_kwh_month, r.post_bills ? `${r.post_bills} bill(s) after action` : r.field_kwh_month != null ? 'Two field readings' : '', r.saving_kwh_month, r.pre_avg_kwh && r.saving_kwh_month != null ? Math.round(r.saving_kwh_month / r.pre_avg_kwh * 100) : null, r.surveillance_status]);
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }; ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF164D43' } };
    const blob = new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `Action_Impact_${region.replace('Central-', 'C')}.xlsx`; a.click();
  }

  async function addOne() {
    if (!form.site.trim()) return setNote({ kind: 'err', text: 'Enter the site ID.' });
    setAdding(true);
    try { await save([{ site_id: form.site.trim(), sub_region: region, action_type: form.type, action_date: form.date, details: form.details || null, reference: null }]); setNote({ kind: 'ok', text: `Action on site ${form.site.trim()} saved — the site is now under surveillance.` }); setForm(f => ({ ...f, site: '', details: '' })); await load(); }
    catch (e) { setNote({ kind: 'err', text: e instanceof Error ? e.message : String(e) }); }
    setAdding(false);
  }

  const shown = useMemo(() => rows.filter(r => filter === 'All' || r.surveillance_status === filter || r.action_type === filter), [rows, filter]);
  const ver = rows.filter(r => verified(r.surveillance_status));
  const saving = ver.reduce((a, r) => a + Math.max(0, Number(r.saving_kwh_month ?? 0)), 0);
  // Evaluation progress matrix: verified sites only count toward before / after / saving.
  const matrix = useMemo(() => {
    const today = Date.parse(new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10));
    const bucket = (r: Impact) => {
      if (group === 'type') return r.action_type;
      if (group === 'month') return new Date(r.action_date + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
      const d = Math.floor((today - Date.parse(r.action_date)) / 864e5);
      return d <= 7 ? '0–7 days' : d <= 15 ? '8–15 days' : d <= 30 ? '16–30 days' : d <= 60 ? '31–60 days' : 'Over 60 days';
    };
    const order = group === 'days' ? ['0–7 days', '8–15 days', '16–30 days', '31–60 days', 'Over 60 days'] : group === 'type' ? [...ACTION_TYPES] : [...new Set(rows.map(r => r.action_date.slice(0, 7)))].sort().reverse().map(m => new Date(m + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }));
    const make = (key: string, list: Impact[]) => {
      const v = list.filter(r => verified(r.surveillance_status));
      const by: Record<string, number> = {}; for (const r of list) by[r.surveillance_status] = (by[r.surveillance_status] ?? 0) + 1;
      return { key, n: list.length, v: v.length, by, pre: v.reduce((a, r) => a + Number(r.pre_avg_kwh ?? 0), 0), after: v.reduce((a, r) => a + Number(r.after_kwh_month ?? 0), 0), save: v.reduce((a, r) => a + Math.max(0, Number(r.saving_kwh_month ?? 0)), 0) };
    };
    const out = order.map(k => make(k, rows.filter(r => bucket(r) === k))).filter(g => g.n || group === 'days');
    return rows.length ? [...out, make('Total', rows)] : out;
  }, [rows, group]);
  const byType = ACTION_TYPES.map(t => { const x = rows.filter(r => r.action_type === t), v = x.filter(r => verified(r.surveillance_status)); return { t, n: x.length, v: v.length, s: v.reduce((a, r) => a + Math.max(0, Number(r.saving_kwh_month ?? 0)), 0) }; }).filter(x => x.n);

  return <section className="mg-reading-panel mg-actions">
    <div className="mg-section-title"><ShieldCheck size={20} /> Action Tracker &amp; Savings — {region}</div>
    <p className="hb-note">Upload what was done on a site (meter replaced, CP theft removed…). The site goes under surveillance: two field readings after the action measure the new consumption, and the next DISCO bills confirm it. Saving = average of the 3 bills before the action − consumption after it.</p>
    <div className="hb-kpis">
      <div className="hb-kpi info"><span>Actions logged</span><strong>{nf(rows.length)}</strong><em>{byType.map(b => `${b.t.split(' (')[0]} ${b.n}`).join(' · ') || 'none yet'}</em></div>
      <div className="hb-kpi bad"><span><Eye size={15} />Under surveillance</span><strong>{nf(rows.length - ver.length)}</strong><em>{nf(rows.filter(r => r.surveillance_status === 'Awaiting 1st visit').length)} need 1st visit · {nf(rows.filter(r => r.surveillance_status === 'Awaiting 2nd visit').length)} need 2nd</em></div>
      <div className="hb-kpi ok"><span><CheckCircle2 size={15} />Verified</span><strong>{nf(ver.length)}</strong><em>two field visits done after the action</em></div>
      <div className="hb-kpi ok"><span>Saving verified</span><strong>{nf(saving)} kWh</strong><em>per month, on verified sites</em></div>
    </div>
    {byType.length > 0 && <div className="mg-act-types">{byType.map(b => <button type="button" key={b.t} className={filter === b.t ? 'on' : ''} onClick={() => setFilter(filter === b.t ? 'All' : b.t)}><b>{b.t}</b><span>{b.n} sites · {b.v} verified</span><strong>{nf(b.s)} kWh/month saved</strong></button>)}</div>}
    <div className="mg-act-bulk">
      <div className="mg-act-step"><span>1</span><div><b>Download the template</b><small>Site ID · Action Type (drop-down) · Action Date · Details · Reference / Vendor</small></div><button type="button" onClick={() => void template()}><FileDown size={15} /> Template</button></div>
      <div className="mg-act-step"><span>2</span><div><b>Fill one row per site</b><small>Any number of sites in one file. A site can have more than one action on different dates.</small></div></div>
      <div className="mg-act-step"><span>3</span><div><b>Import the file</b><small>Rows are checked; errors are listed and the good rows are saved.</small></div><label className="primary"><Upload size={15} /> Import actions<input type="file" accept=".xlsx,.csv" hidden onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importFile(f); }} /></label></div>
    </div>
    <details className="mg-act-one">
      <summary><Plus size={14} /> Add a single site</summary>
      <div className="mg-act-add">
        <input className="site" placeholder="Site ID" value={form.site} onChange={e => setForm({ ...form, site: e.target.value })} />
        <select value={form.type} onChange={e => setForm({ ...form, type: e.target.value })}>{ACTION_TYPES.map(x => <option key={x}>{x}</option>)}</select>
        <input className="date" type="date" value={form.date} max={new Date().toISOString().slice(0, 10)} onChange={e => setForm({ ...form, date: e.target.value })} />
        <input className="details" placeholder="Details (optional)" value={form.details} onChange={e => setForm({ ...form, details: e.target.value })} />
        <button type="button" className="primary" disabled={adding} onClick={() => void addOne()}><Plus size={15} /> Add</button>
      </div>
    </details>
    {note && <div className={'mg-bill-note ' + note.kind}>{note.text}<button type="button" onClick={() => setNote(null)}>×</button></div>}
    <div className="mg-act-matrix-head"><h3>Evaluation progress after action date</h3>
      <div>{(['days', 'type', 'month'] as const).map(g => <button key={g} type="button" className={group === g ? 'on' : ''} onClick={() => setGroup(g)}>{g === 'days' ? 'Days since action' : g === 'type' ? 'Action type' : 'Action month'}</button>)}
        <button type="button" disabled={!shown.length} onClick={() => void exportXlsx()}><Download size={14} /> Export</button></div></div>
    <div className="hb-table mg-act-matrix"><table><thead><tr><th>{group === 'days' ? 'Days since action' : group === 'type' ? 'Action type' : 'Action month'}</th><th>Sites</th>{STATUS.map(s => <th key={s}>{s}</th>)}<th>% verified</th><th>Before kWh/month</th><th>After kWh/month</th><th>Saving kWh/month</th></tr></thead>
      <tbody>{matrix.map(g => <tr key={g.key} className={g.key === 'Total' ? 'mg-overall-total' : ''}><td><b>{g.key}</b></td><td>{nf(g.n)}</td>
        {STATUS.map(s => <td key={s} className={g.by[s] ? (verified(s) ? 'ok' : 'bad') : ''}>{g.by[s] ? nf(g.by[s]) : '·'}</td>)}
        <td><span className="mg-act-bar"><i style={{ width: (g.n ? g.v / g.n * 100 : 0) + '%' }} /></span>{g.n ? Math.round(g.v / g.n * 100) : 0}%</td>
        <td>{nf(g.pre)}</td><td>{nf(g.after)}</td><td className={g.save > 0 ? 'ok' : ''}><b>{nf(g.save)}</b></td></tr>)}
        {!rows.length && <tr><td colSpan={STATUS.length + 6} className="hb-empty">The matrix fills in as actions are imported and visited.</td></tr>}</tbody></table></div>
    <div className="hb-subtabs">{['All', ...STATUS].map(s => <button key={s} type="button" className={filter === s ? 'on' : ''} onClick={() => setFilter(s)}>{s}<b>{s === 'All' ? rows.length : rows.filter(r => r.surveillance_status === s).length}</b></button>)}</div>
    <div className="hb-table"><table><thead><tr><th>Site</th><th>Grid</th><th>Team Lead</th><th>Action</th><th>Action date</th><th>Before</th><th>1st visit</th><th>2nd visit</th><th>After</th><th>Saving / month</th><th>Status</th></tr></thead>
      <tbody>{busy ? <tr><td colSpan={11} className="hb-empty">Loading…</td></tr> : shown.map(r => {
        const pct = r.pre_avg_kwh && r.saving_kwh_month != null ? Math.round(r.saving_kwh_month / r.pre_avg_kwh * 100) : null;
        return <tr key={r.id} title={r.details ?? ''}>
          <td><b>{r.site_id}</b></td><td>{r.grid ?? '—'}</td><td>{r.team_leader ?? '—'}</td><td>{r.action_type}<small>{r.details ?? ''}</small></td><td>{dt(r.action_date)}</td>
          <td>{nf(r.pre_avg_kwh)}<small>{r.pre_bills ? `avg of ${r.pre_bills} bill${r.pre_bills > 1 ? 's' : ''}` : 'no bill before'}</small></td>
          <td className={r.visit1_at ? 'ok' : 'bad'}>{r.visit1_at ? dt(r.visit1_at) : 'Due'}</td><td className={r.visit2_at ? 'ok' : r.visit1_at ? 'bad' : ''}>{r.visit2_at ? dt(r.visit2_at) : r.visit1_at ? 'Due' : '—'}</td>
          <td>{nf(r.after_kwh_month)}<small>{r.post_bills ? `${r.post_bills} bill(s) after` : r.field_kwh_month != null ? 'from 2 field readings' : ''}</small></td>
          <td className={r.saving_kwh_month == null ? '' : r.saving_kwh_month > 0 ? 'ok' : 'bad'}>{r.saving_kwh_month == null ? '—' : <><b>{nf(r.saving_kwh_month)} kWh</b><small>{pct != null ? pct + '%' : ''}</small></>}</td>
          <td><span className={'hb-tag ' + (verified(r.surveillance_status) ? 'ok' : 'pend')}>{r.surveillance_status}</span></td></tr>;
      })}{!busy && !shown.length && <tr><td colSpan={11} className="hb-empty">No actions yet — add one above or upload the template.</td></tr>}</tbody></table></div>
  </section>;
}
