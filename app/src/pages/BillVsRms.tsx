import { useMemo, useState } from 'react';
import { Download, ExternalLink } from 'lucide-react';
import { RULES } from '../../../shared/verdict';
import { db, must } from '../lib/api';
import { downloadCsv, month, nf, pkr, useAsync } from '../lib/util';
import { DataTable, Drawer, ErrorBox, Kpi, Loading, Tone } from '../components/ui';
import { LineChart } from '../components/charts';

export interface BvrSite {
  site_code: string; sub_region: string | null; grid: string | null; cluster_owner: string | null; ms_gtl: string | null; monitored_id: string | null;
  rms_kwh_per_hour: number; rms_kwh_month: number; total_load_a: number | null; actual_load_a: number | null; bb_charging_a: number | null; power_systems: number | null; rms_vendor: string | null;
  hq_kwh: number | null; last_month: string | null; last_billed_kwh: number | null; last_bill_pkr: number | null; last_billed_kwh_per_hour: number | null;
  last_excess_kwh: number | null; last_excess_pkr: number | null; last_rate_pkr: number | null;
  months: number; billed_months: number; months_above: number; billed_kwh_12m: number | null; billed_pkr_12m: number | null;
  excess_kwh_12m: number | null; excess_pkr_12m: number | null; status: 'Above RMS' | 'Within RMS' | 'Zero bill' | 'No bill';
}
interface BvrMonth { billing_month: string; billed_kwh: number; bill_amount_pkr: number | null; billed_kwh_per_hour: number; rms_kwh_month: number; excess_kwh: number | null; excess_pct: number | null; rate_pkr: number | null; excess_pkr: number | null }

const tone = (s: BvrSite['status']) => s === 'Above RMS' ? 'bad' : s === 'Within RMS' ? 'ok' : 'muted';
const signed = (v: number | null, d = 0) => v === null ? '—' : (v > 0 ? '+' : '') + nf(v, d);

export default function BillVsRms({ go }: { go: (to: string) => void }) {
  const q0 = new URLSearchParams(location.hash.split('?')[1] ?? '').get('site') ?? '';
  const data = useAsync(() => must(db.http<BvrSite[]>('/api/analysis/bill-vs-rms')), []);
  const [q, setQ] = useState(''), [region, setRegion] = useState(''), [grid, setGrid] = useState(''), [status, setStatus] = useState('Above RMS'), [minMonths, setMinMonths] = useState(0);
  const [open, setOpen] = useState<string>(q0);
  const all = data.data ?? [];
  const regions = useMemo(() => [...new Set(all.map(s => s.sub_region).filter(Boolean))].sort() as string[], [all]);
  const grids = useMemo(() => [...new Set(all.filter(s => !region || s.sub_region === region).map(s => s.grid).filter(Boolean))].sort() as string[], [all, region]);
  const inRegion = all.filter(s => (!region || s.sub_region === region) && (!grid || s.grid === grid));
  const rows = inRegion.filter(s => (!q || s.site_code.includes(q.trim())) && (!status || s.status === status) && s.months_above >= minMonths);
  const above = inRegion.filter(s => s.status === 'Above RMS');
  const lastMonth = all.find(s => s.last_month)?.last_month ?? null;
  const sum = (xs: BvrSite[], f: (s: BvrSite) => number | null) => xs.reduce((a, s) => a + Math.max(0, f(s) ?? 0), 0);

  if (data.loading && !data.data) return <Loading text="Comparing every bill with its RMS load…" />;
  if (data.error) return <ErrorBox error={data.error} retry={data.reload} />;
  if (!all.length) return <div className="card empty">No RMS data yet. An administrator can upload the RMS export under Data Upload → RMS load.</div>;

  return (
    <>
      <div className="callout t-info small">
        RMS kWh/h = {RULES.dcVolts} V × Total Load (A) ÷ 1000 · RMS month = kWh/h × 720 h · Excess = billed kWh − RMS month, priced at each bill's own PKR/kWh.
        A bill more than {Math.round((RULES.tolerance - 1) * 100)} % above RMS means load the telecom equipment does not explain (owner connection) or units the DISCO over-charged.
      </div>
      <div className="kpis">
        <Kpi color="green" label="Sites with RMS data" value={nf(inRegion.length)} sub={`${nf(inRegion.filter(s => (s.last_billed_kwh ?? 0) > 0).length)} with a ${month(lastMonth)} bill`} />
        <Kpi color="red" label="Billed above RMS" value={nf(above.length)} sub={`${inRegion.length ? nf(above.length / inRegion.length * 100, 1) : 0}% of sites · ${month(lastMonth)}`} onClick={() => setStatus('Above RMS')} />
        <Kpi color="orange" label="Excess units" value={nf(sum(above, s => s.last_excess_kwh))} sub={`kWh above RMS in ${month(lastMonth)}`} />
        <Kpi color="purple" label="Excess cost" value={pkr(sum(above, s => s.last_excess_pkr))} sub={`${month(lastMonth)} · at each bill's PKR/kWh`} />
        <Kpi color="slate" label="12-month excess" value={pkr(sum(inRegion, s => s.excess_pkr_12m))} sub="Sum of each site's net excess, last 12 months" />
        <Kpi color="teal" label="Above RMS ≥ 6 of 12 months" value={nf(inRegion.filter(s => s.months_above >= 6).length)} sub="Persistent: inspect first" onClick={() => { setStatus(''); setMinMonths(6); }} />
      </div>
      <div className="card">
        <div className="card-head">
          <div><h2>Bill vs RMS</h2><div className="muted small">{nf(rows.length)} sites shown · click a site for the month-by-month comparison</div></div>
          <button className="btn primary" onClick={() => downloadCsv(`MeterGuard_Bill_vs_RMS_${lastMonth?.slice(0, 7) ?? ''}.csv`,
            ['Site ID', 'Sub-region', 'Grid', 'Cluster Owner', 'GTL', 'Power systems', 'Total Load (A)', 'Actual Load (A)', 'BB charging (A)', 'RMS kWh/h', 'RMS kWh/month', 'HQ kWh/month',
              'Latest month', 'Billed kWh', 'Billed kWh/h', 'Bill PKR', 'PKR/kWh', 'Excess kWh', 'Excess PKR', 'Status', 'Months above RMS (12)', 'Billed kWh 12m', 'Billed PKR 12m', 'Excess kWh 12m', 'Excess PKR 12m'],
            rows.map(s => [s.site_code, s.sub_region, s.grid, s.cluster_owner, s.ms_gtl, s.power_systems, s.total_load_a, s.actual_load_a, s.bb_charging_a, round(s.rms_kwh_per_hour, 2), round(s.rms_kwh_month), s.hq_kwh === null ? '' : round(s.hq_kwh),
              s.last_month?.slice(0, 7), s.last_billed_kwh, round(s.last_billed_kwh_per_hour, 2), s.last_bill_pkr === null ? '' : round(s.last_bill_pkr), round(s.last_rate_pkr, 2), round(s.last_excess_kwh), round(s.last_excess_pkr), s.status, s.months_above,
              round(s.billed_kwh_12m), round(s.billed_pkr_12m), round(s.excess_kwh_12m), round(s.excess_pkr_12m)]))}><Download size={15} />Export CSV</button>
        </div>
        <div className="filters" style={{ marginBottom: 12 }}>
          <input placeholder="Site ID" value={q} onChange={e => setQ(e.target.value)} style={{ width: 120 }} />
          <select value={region} onChange={e => { setRegion(e.target.value); setGrid(''); }}><option value="">All sub-regions</option>{regions.map(r => <option key={r}>{r}</option>)}</select>
          <select value={grid} onChange={e => setGrid(e.target.value)}><option value="">All grids</option>{grids.map(g => <option key={g}>{g}</option>)}</select>
          <select value={status} onChange={e => setStatus(e.target.value)}><option value="">All statuses</option>{['Above RMS', 'Within RMS', 'Zero bill', 'No bill'].map(s => <option key={s}>{s}</option>)}</select>
          <select value={minMonths} onChange={e => setMinMonths(Number(e.target.value))}><option value={0}>Any history</option>{[3, 6, 9].map(n => <option key={n} value={n}>Above RMS ≥ {n} months</option>)}</select>
        </div>
        <DataTable rows={rows} onRow={s => setOpen(s.site_code)} initialSort={['last_excess_pkr', 'desc']} cols={[
          { key: 'site_code', label: 'Site' }, { key: 'grid', label: 'Grid', hideSm: true },
          { key: 'rms_kwh_per_hour', label: 'RMS kWh/h', num: true, render: s => nf(s.rms_kwh_per_hour, 2) },
          { key: 'last_billed_kwh_per_hour', label: 'Billed kWh/h', num: true, render: s => <b>{nf(s.last_billed_kwh_per_hour, 2)}</b> },
          { key: 'rms_kwh_month', label: 'RMS kWh', num: true, hideSm: true, render: s => nf(s.rms_kwh_month) },
          { key: 'last_billed_kwh', label: 'Billed kWh', num: true, render: s => nf(s.last_billed_kwh) },
          { key: 'last_excess_kwh', label: 'Excess kWh', num: true, render: s => <span style={{ color: (s.last_excess_kwh ?? 0) > 0 ? 'var(--bad)' : 'var(--ok)', fontWeight: 700 }}>{signed(s.last_excess_kwh)}</span> },
          { key: 'last_excess_pkr', label: 'Excess PKR', num: true, render: s => s.last_excess_pkr ? pkr(s.last_excess_pkr) : '—' },
          { key: 'months_above', label: 'Months above', num: true, hideSm: true, render: s => `${s.months_above} / ${s.months}` },
          { key: 'excess_pkr_12m', label: '12-month excess', num: true, hideSm: true, render: s => (s.excess_pkr_12m ?? 0) > 0 ? pkr(s.excess_pkr_12m) : '—' },
          { key: 'status', label: 'Status', render: s => <Tone tone={tone(s.status)}>{s.status}</Tone> },
        ]} />
      </div>
      {open && <Drawer wide title={`Bill vs RMS · site ${open}`} onClose={() => setOpen('')}><BillVsRmsSite code={open} go={go} /></Drawer>}
    </>
  );
}

/** Month-by-month comparison for one site; used in the drawer and on the Site Query page. */
export function BillVsRmsSite({ code, go, compact = false }: { code: string; go?: (to: string) => void; compact?: boolean }) {
  const d = useAsync(() => must(db.http<{ site: BvrSite; months: BvrMonth[] }>(`/api/analysis/bill-vs-rms/${encodeURIComponent(code)}`)), [code]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <div className="muted">{d.error}</div>;
  const { site: s, months } = d.data!;
  const withAmount = months.filter(m => m.excess_pkr !== null);
  const netKwh = months.reduce((a, m) => a + (m.excess_kwh ?? 0), 0), netPkr = withAmount.reduce((a, m) => a + (m.excess_pkr ?? 0), 0);
  const above = months.filter(m => m.billed_kwh > s.rms_kwh_month * RULES.tolerance).length;
  return (
    <div className="grid" style={{ gap: 12 }}>
      <div className={`callout t-${netKwh > 0 && above > months.length / 2 ? 'bad' : 'ok'}`}>
        Billed above RMS in <b>{above} of {months.length}</b> months · net <b>{signed(netKwh)} kWh</b>{withAmount.length ? <> ≈ <b>{pkr(netPkr)}</b> at each bill's rate</> : null}.
        {!compact && go && s.monitored_id && <> <button className="btn sm" style={{ marginLeft: 8 }} onClick={() => go('site/' + s.site_code)}><ExternalLink size={13} />Site page</button></>}
      </div>
      <div className="calc">
        <div>RMS: {s.power_systems && s.power_systems > 1 ? `${s.power_systems} power systems, ` : ''}Total Load <b>{nf(s.total_load_a, 2)} A</b>
          {s.actual_load_a !== null && <> (telecom {nf(s.actual_load_a, 2)} A + battery charging {nf(s.bb_charging_a)} A)</>}</div>
        <div>{RULES.dcVolts} V × {nf(s.total_load_a, 2)} A ÷ 1000 = <b>{nf(s.rms_kwh_per_hour, 2)} kWh/h</b> × 720 h = <b>{nf(s.rms_kwh_month)} kWh/month</b>
          {s.hq_kwh ? <> · HQ criteria {nf(s.hq_kwh)} kWh ({nf(s.hq_kwh / RULES.hoursPerMonth, 2)} kWh/h)</> : null}</div>
      </div>
      <LineChart points={months.map(m => ({ label: month(m.billing_month), value: m.billed_kwh }))} refValue={s.rms_kwh_month} refLabel="RMS" />
      <div className="tbl-wrap"><table>
        <thead><tr><th>Month</th><th className="num">Billed kWh</th><th className="num">kWh/h</th><th className="num">Bill − RMS</th><th className="num">Over RMS</th><th className="num">PKR/kWh</th><th className="num">Excess PKR</th></tr></thead>
        <tbody>
          {months.map(m => <tr key={m.billing_month}>
            <td>{month(m.billing_month)}</td><td className="num">{nf(m.billed_kwh)}</td><td className="num">{nf(m.billed_kwh_per_hour, 1)}</td>
            <td className="num" style={{ color: (m.excess_kwh ?? 0) > 0 ? 'var(--bad)' : 'var(--ok)', fontWeight: 700 }}>{signed(m.excess_kwh)}</td>
            <td className="num">{m.excess_pct === null ? '—' : signed(m.excess_pct) + '%'}</td><td className="num">{nf(m.rate_pkr, 1)}</td>
            <td className="num">{m.excess_pkr === null ? (m.bill_amount_pkr ? '—' : 'no amount') : nf(m.excess_pkr)}</td>
          </tr>)}
          <tr style={{ fontWeight: 800 }}><td>Total</td><td className="num">{nf(months.reduce((a, m) => a + m.billed_kwh, 0))}</td><td /><td className="num">{signed(netKwh)}</td><td /><td /><td className="num">{nf(netPkr)}</td></tr>
        </tbody></table></div>
    </div>
  );
}
const round = (v: number | null, d = 0) => v === null || v === undefined ? '' : Math.round(v * 10 ** d) / 10 ** d;
