import { useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { db, invalidateSites, must } from '../lib/api';
import { downloadCsv, nf, parseCsv } from '../lib/util';
import { useToast } from '../components/ui';
import { RULES } from '../../../shared/verdict';

type Kind = 'text' | 'num' | 'date' | 'month' | 'bool';
interface Spec { key: string; title: string; table: string; onConflict: string; help: string; cols: { name: string; kind: Kind; required?: boolean; target?: string }[]; extra?: (r: Record<string, unknown>) => Record<string, unknown>; require?: (r: Record<string, unknown>) => string | null; example: string[] }
const today = () => new Date().toISOString().slice(0, 10);

const SPECS: Spec[] = [
  { key: 'sites', title: 'Monitored sites', table: 'meter_sites', onConflict: 'site_code', help: 'Adds new sites (e.g. Central-2 to Central-5) or updates existing ones. sub_region must be written like Central-2.',
    cols: [{ name: 'site_code', kind: 'text', required: true }, { name: 'sub_region', kind: 'text', required: true }, { name: 'grid', kind: 'text' }, { name: 'site_name', kind: 'text' }, { name: 'disco', kind: 'text' }, { name: 'cluster_owner', kind: 'text' }, { name: 'ms_gtl', kind: 'text' }, { name: 'zone_lead', kind: 'text' }, { name: 'monthly_limit', kind: 'num' }, { name: 'monitoring_assigned', kind: 'bool' }],
    extra: r => ({ monitoring_assigned: r.monitoring_assigned ?? true, assigned_source: 'CSV upload ' + today() }),
    example: ['44103', 'Central-2', 'C2001', 'Example site', 'LESCO', 'CO name', 'GTL name', 'Zone lead', '3420', '1'] },
  { key: 'hq', title: 'HQ locked criteria', table: 'mg_master_hq_locked_criteria', onConflict: 'site_id', help: 'Monthly kWh approved by HQ. Replaces the current locked value for each site.',
    cols: [{ name: 'site_id', kind: 'text', required: true }, { name: 'locked_kwh', kind: 'num', required: true }, { name: 'source', kind: 'text' }],
    extra: r => ({ source: r.source ?? 'HQ criteria upload ' + today() }), example: ['5574', '3420', 'HQ criteria Dec 2026'] },
  { key: 'rms', title: 'RMS consumption (kWh/h)', table: 'meter_rms_criteria', onConflict: 'site_code',
    help: `Telecom load per hour from ZTE CSU / Huawei SMU. Give hourly_kwh, or load_a (DC amps) and it is converted as kW = ${RULES.dcVolts} V × A ÷ 1000.`,
    cols: [{ name: 'site_code', kind: 'text', required: true }, { name: 'hourly_kwh', kind: 'num' }, { name: 'load_a', kind: 'num' }],
    extra: r => ({ hourly_kwh: r.hourly_kwh ?? (r.load_a === undefined ? undefined : Math.round(Number(r.load_a) * RULES.dcVolts) / 1000), load_a: undefined }),
    require: r => typeof r.hourly_kwh === 'number' && r.hourly_kwh > 0 ? null : 'hourly_kwh or load_a must be above 0',
    example: ['5574', '', '93.95'] },
  { key: 'billing', title: 'Monthly billed units', table: 'mg_master_billing_consumption', onConflict: 'site_id,billing_month', help: 'Billed kWh per site per month (from DISCO bills or the HQ billing report).',
    cols: [{ name: 'site_id', kind: 'text', required: true }, { name: 'billing_month', kind: 'month', required: true }, { name: 'billed_kwh', kind: 'num', required: true }, { name: 'bill_amount_pkr', kind: 'num' }, { name: 'source', kind: 'text' }],
    extra: r => ({ source: r.source ?? 'Billing upload ' + today() }), example: ['5574', '2026-11', '4120', '245300', 'LESCO Nov 2026'] },
  { key: 'master', title: 'Site master (ownership)', table: 'mg_site_master', onConflict: 'site_id', help: 'Grid, cluster owner, GTL and zone lead for accountability views.',
    cols: [{ name: 'site_id', kind: 'text', required: true }, { name: 'sub_region', kind: 'text' }, { name: 'grid', kind: 'text' }, { name: 'cluster_owner', kind: 'text' }, { name: 'ms_gtl', kind: 'text' }, { name: 'zone_lead', kind: 'text' }, { name: 'revenue_category', kind: 'text' }, { name: 'technology', kind: 'text' }, { name: 'sharing_status', kind: 'text' }],
    example: ['5574', 'C-6', 'C6002', 'CO name', 'GTL name', 'Zone lead', 'Gold', '4G/5G', 'Shared'] },
  { key: 'replacements', title: 'CP meter replacements', table: 'mg_meter_replacements', onConflict: 'site_id', help: 'status: replaced or meter_ok. replaced_at as YYYY-MM-DD.',
    cols: [{ name: 'site_id', kind: 'text', required: true }, { name: 'sub_region', kind: 'text', required: true }, { name: 'replaced_at', kind: 'date' }, { name: 'status', kind: 'text', required: true }, { name: 'note', kind: 'text' }],
    example: ['4920', 'Central-1', '2026-11-20', 'replaced', ''] },
];

function convert(spec: Spec, raw: Record<string, string>) {
  const out: Record<string, unknown> = {}, errs: string[] = [];
  for (const c of spec.cols) {
    const v = (raw[c.name] ?? '').trim();
    if (!v) { if (c.required) errs.push(`${c.name} missing`); continue; }
    if (c.kind === 'num') { const n = Number(v.replace(/,/g, '')); if (!Number.isFinite(n) || n < 0) errs.push(`${c.name} not a number`); else out[c.name] = n; }
    else if (c.kind === 'month') { const m = v.slice(0, 7); if (!/^\d{4}-\d{2}$/.test(m)) errs.push(`${c.name} must be YYYY-MM`); else out[c.name] = m + '-01'; }
    else if (c.kind === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) errs.push(`${c.name} must be YYYY-MM-DD`); else out[c.name] = v; }
    else if (c.kind === 'bool') out[c.name] = /^(1|yes|true|y)$/i.test(v);
    else out[c.name] = v;
  }
  if (errs.length) return { row: null, errs };
  const row: Record<string, unknown> = { ...out, ...(spec.extra?.(out) ?? {}) };
  for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];
  const bad = spec.require?.(row);
  return bad ? { row: null, errs: [bad] } : { row, errs };
}

export default function DataUpload() {
  const toast = useToast();
  const [spec, setSpec] = useState(SPECS[0]);
  const [rows, setRows] = useState<ReturnType<typeof convert>[]>([]), [busy, setBusy] = useState('');
  const valid = rows.filter(r => r.row);

  async function load(file?: File) { if (file) setRows(parseCsv(await file.text()).map(r => convert(spec, r))); }
  async function upload() {
    try {
      for (let i = 0; i < valid.length; i += 500) {
        setBusy(`Saving ${Math.min(i + 500, valid.length)} of ${valid.length}…`);
        await must(db.from(spec.table).upsert(valid.slice(i, i + 500).map(r => r.row), { onConflict: spec.onConflict }));
      }
      toast(`${nf(valid.length)} rows saved to ${spec.title}`); setRows([]); invalidateSites();
    } catch (e) { toast(e instanceof Error ? e.message : String(e), true); } finally { setBusy(''); }
  }

  return (
    <div className="grid" style={{ gap: 12 }}>
      <div className="seg" style={{ flexWrap: 'wrap' }}>{SPECS.map(s => <button key={s.key} className={s.key === spec.key ? 'on' : ''} onClick={() => { setSpec(s); setRows([]); }}>{s.title}</button>)}</div>
      <div className="card grid" style={{ gap: 10 }}>
        <h3>{spec.title}</h3>
        <div className="muted">{spec.help} Existing rows with the same {spec.onConflict.replace(',', ' + ')} are updated.</div>
        <div className="small">Columns: {spec.cols.map(c => <code key={c.name} style={{ marginRight: 6 }}>{c.name}{c.required ? '*' : ''}</code>)}</div>
        <div className="row">
          <button className="btn" onClick={() => downloadCsv(`MeterGuard_${spec.key}_template.csv`, spec.cols.map(c => c.name), [spec.example])}><Download size={15} />Template</button>
          <label className="btn"><Upload size={15} />Choose CSV<input type="file" accept=".csv,text/csv" hidden onChange={e => { load(e.target.files?.[0]); e.target.value = ''; }} /></label>
        </div>
        {rows.length > 0 && <>
          <div><b>{nf(valid.length)}</b> valid · <b style={{ color: 'var(--bad)' }}>{nf(rows.length - valid.length)}</b> with errors</div>
          {rows.some(r => !r.row) && <div className="tbl-wrap" style={{ maxHeight: 200, padding: 8, fontSize: 12 }}>{rows.map((r, i) => r.row ? null : <div key={i}>Row {i + 2}: {r.errs.join('; ')}</div>)}</div>}
          <div><button className="btn primary" disabled={!valid.length || !!busy} onClick={upload}>{busy || `Upload ${nf(valid.length)} rows`}</button></div>
        </>}
      </div>
    </div>
  );
}
