import { useMemo, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { RULES, VERDICT_INFO, type Verdict } from '../../../shared/verdict';
import { loadSites } from '../lib/api';
import { day, downloadCsv, dt, nf, pkr, useAsync } from '../lib/util';
import { DataTable, ErrorBox, Loading, VerdictBadge } from '../components/ui';

export default function RunningBills({ go }: { go: (to: string) => void }) {
  const initialV = new URLSearchParams(location.hash.split('?')[1] ?? '').get('v') ?? '';
  const sites = useAsync(() => loadSites(true), []);
  const [q, setQ] = useState(''), [region, setRegion] = useState(''), [grid, setGrid] = useState(''), [verdict, setVerdict] = useState(initialV), [band, setBand] = useState(''), [flag, setFlag] = useState('');
  const all = sites.data ?? [];
  const regions = useMemo(() => [...new Set(all.map(s => s.sub_region).filter(Boolean))].sort() as string[], [all]);
  const grids = useMemo(() => [...new Set(all.filter(s => !region || s.sub_region === region).map(s => s.grid).filter(Boolean))].sort() as string[], [all, region]);
  const rows = useMemo(() => all.filter(s =>
    (!q || s.site_code.includes(q.trim()) || (s.cluster_owner ?? '').toLowerCase().includes(q.toLowerCase()) || (s.ms_gtl ?? '').toLowerCase().includes(q.toLowerCase())) &&
    (!region || s.sub_region === region) && (!grid || s.grid === grid) && (!verdict || s.verdict === verdict) &&
    (!band || s.projectedBand === band) &&
    (!flag || (flag === 'high' && s.billWillBeHigh) || (flag === 'disco' && s.discoExcessFlag) || (flag === 'jump' && s.recentJump) || (flag === 'nocase' && !s.open_case_type && ['THEFT_SUSPECT', 'METER_FAULT'].includes(s.verdict)) || (flag === 'stale' && (!s.last_visit_at || Date.now() - Date.parse(s.last_visit_at) > 14 * 86400_000)))
  ), [all, q, region, grid, verdict, band, flag]);

  function exportCsv() {
    downloadCsv(`MeterGuard_Running_Bills_${new Date().toISOString().slice(0, 10)}.csv`,
      ['Site ID', 'Sub-region', 'Grid', 'DISCO', 'Cluster Owner', 'GTL', 'Verdict', 'Action', 'HQ kWh/month', 'HQ kWh/h', 'RMS kWh/h', 'Actual kWh/h', 'Last-interval kWh/h',
        'R0 date', 'R0 total', 'Latest reading', 'Latest total', 'Hours observed', 'Units since R0', 'Next bill reading', 'Hours to bill', 'Projected kWh', 'Projected band',
        'Projected vs HQ kWh', 'Avoidable kWh if fixed now', 'Avoidable PKR', 'Billed (last bill)', 'Metered between bills', 'DISCO excess kWh', 'DISCO excess flag', 'Open case', 'Last visit'],
      rows.map(s => [s.site_code, s.sub_region, s.grid, s.disco, s.cluster_owner, s.ms_gtl, s.verdictLabel, s.action, s.hq_kwh, r2(s.hqPerHour), r2(s.rmsPerHour), r2(s.actualPerHour), r2(s.recentPerHour),
        s.r0_at?.slice(0, 10), s.r0_total, s.latest_at, s.latest_total, r2(s.hoursObserved), r2(s.unitsSinceR0), s.next_reading_date?.slice(0, 10), r2(s.hoursToNextBill), r0(s.projectedKwh), s.projectedBand,
        r0(s.projectedVsHqKwh), r0(s.avoidableKwhIfFixedNow), r0(s.avoidablePkrIfFixedNow), s.last_billed_kwh, r0(s.discoMeasuredKwh), r0(s.discoExcessKwh), s.discoExcessFlag ? 'Yes' : 'No', s.open_case_type ?? '', s.last_visit_at ?? '']));
  }

  if (sites.loading && !sites.data) return <Loading text="Calculating running bills…" />;
  if (sites.error) return <ErrorBox error={sites.error} retry={sites.reload} />;
  return (
    <div className="card">
      <div className="card-head">
        <div><h2>Running bill forecast</h2><div className="muted small">Bill baseline (R0) + field readings → kWh/h → projected units at the next bill reading. {nf(rows.length)} of {nf(all.length)} sites.</div></div>
        <div className="row"><button className="btn" onClick={sites.reload}><RefreshCw size={15} />Refresh</button><button className="btn primary" onClick={exportCsv}><Download size={15} />Export CSV</button></div>
      </div>
      <div className="filters" style={{ marginBottom: 12 }}>
        <input placeholder="Site, CO or GTL" value={q} onChange={e => setQ(e.target.value)} style={{ width: 160 }} />
        <select value={region} onChange={e => { setRegion(e.target.value); setGrid(''); }}><option value="">All sub-regions</option>{regions.map(r => <option key={r}>{r}</option>)}</select>
        <select value={grid} onChange={e => setGrid(e.target.value)}><option value="">All grids</option>{grids.map(g => <option key={g}>{g}</option>)}</select>
        <select value={verdict} onChange={e => setVerdict(e.target.value)}><option value="">All verdicts</option>{(Object.keys(VERDICT_INFO) as Verdict[]).map(v => <option key={v} value={v}>{VERDICT_INFO[v].label}</option>)}</select>
        <select value={band} onChange={e => setBand(e.target.value)}><option value="">All projected bands</option>{RULES.bands.map(b => <option key={b.name}>{b.name}</option>)}</select>
        <select value={flag} onChange={e => setFlag(e.target.value)}>
          <option value="">No extra filter</option><option value="high">Bill heading above HQ</option><option value="jump">Consumption jumped recently</option>
          <option value="disco">DISCO excess units</option><option value="nocase">Theft/fault without a case</option><option value="stale">Not visited in 14 days</option>
        </select>
      </div>
      <DataTable rows={rows} onRow={r => go('site/' + r.site_code)} initialSort={['projectedVsHqKwh', 'desc']} cols={[
        { key: 'site_code', label: 'Site' }, { key: 'grid', label: 'Grid', hideSm: true },
        { key: 'verdict', label: 'Verdict', value: r => r.verdictLabel, render: r => <VerdictBadge v={r.verdict} /> },
        { key: 'r0_at', label: 'R0', hideSm: true, render: r => r.r0_at ? <span title={`Total ${nf(r.r0_total)}`}>{day(r.r0_at)}</span> : <span className="muted">—</span> },
        { key: 'latest_at', label: 'Latest reading', hideSm: true, render: r => r.latest_at ? dt(r.latest_at) : <span className="muted">—</span> },
        { key: 'actualPerHour', label: 'Actual/h', num: true, render: r => <b>{nf(r.actualPerHour, 2)}</b> },
        { key: 'hqPerHour', label: 'HQ/h', num: true, render: r => nf(r.hqPerHour, 2) },
        { key: 'rmsPerHour', label: 'RMS/h', num: true, render: r => nf(r.rmsPerHour, 2), hideSm: true },
        { key: 'projectedKwh', label: 'Projected', num: true, render: r => nf(r.projectedKwh) },
        { key: 'projectedVsHqKwh', label: 'vs HQ', num: true, render: r => r.projectedVsHqKwh === null ? '—' : <span style={{ color: r.projectedVsHqKwh > 0 ? 'var(--bad)' : 'var(--ok)', fontWeight: 700 }}>{r.projectedVsHqKwh > 0 ? '+' : ''}{nf(r.projectedVsHqKwh)}</span> },
        { key: 'daysToBill', label: 'Days left', num: true, hideSm: true, render: r => r.daysToBill === null ? '—' : nf(Math.max(0, r.daysToBill)) },
        { key: 'avoidablePkrIfFixedNow', label: 'At stake', num: true, hideSm: true, render: r => r.avoidablePkrIfFixedNow ? pkr(r.avoidablePkrIfFixedNow) : '—' },
        { key: 'open_case_type', label: 'Case', hideSm: true, render: r => r.open_case_type ? <span className="small">{r.open_case_type}</span> : <span className="muted">—</span> },
      ]} />
    </div>
  );
}
const r2 = (v: number | null) => v === null ? '' : Math.round(v * 100) / 100;
const r0 = (v: number | null) => v === null ? '' : Math.round(v);
