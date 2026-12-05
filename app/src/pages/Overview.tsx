import { useMemo, useState } from 'react';
import { RULES, VERDICT_INFO, type Verdict } from '../../../shared/verdict';
import { db, loadSites, must, type SiteStatus } from '../lib/api';
import { month, nf, pkr, useAsync } from '../lib/util';
import { DataTable, ErrorBox, Kpi, Loading, VerdictBadge } from '../components/ui';
import { BarList, LineChart } from '../components/charts';

const TONE_COLOR = { ok: '#16905c', bad: '#c62828', warn: '#d97a00', info: '#1e6fd0', muted: '#9aa8a0' };
const ORDER: Verdict[] = ['THEFT_SUSPECT', 'METER_FAULT', 'CHECK_READING', 'HIGH_NO_RMS', 'CRITERIA_REVISION', 'NORMAL', 'AWAITING_READING', 'NO_DATA'];

export default function Overview({ go }: { go: (to: string) => void }) {
  const sites = useAsync(() => loadSites(true), []);
  const trend = useAsync(() => must(db.http<{ billing_month: string; billed_kwh: number; sites: number; sites_above_hq: number; kwh_above_hq: number; bill_amount_pkr: number | null; kwh_with_amount: number | null }[]>('/api/analysis/billing-trend')), []);
  const [region, setRegion] = useState('All');
  const all = sites.data ?? [];
  const regions = useMemo(() => ['All', ...new Set(all.map(s => s.sub_region ?? '—'))].sort(), [all]);
  const rows = region === 'All' ? all : all.filter(s => (s.sub_region ?? '—') === region);

  const k = useMemo(() => {
    const c = (f: (s: SiteStatus) => boolean) => rows.filter(f).length;
    const theft = rows.filter(s => s.verdict === 'THEFT_SUSPECT');
    return {
      total: rows.length, baseline: c(s => !!s.r0_at), read: c(s => s.latest_at !== null), theft: theft.length,
      fault: c(s => s.verdict === 'METER_FAULT'), criteria: c(s => s.verdict === 'CRITERIA_REVISION'), high: c(s => s.billWillBeHigh === true),
      disco: c(s => s.discoExcessFlag), discoKwh: rows.reduce((a, s) => a + (s.discoExcessFlag ? s.discoExcessKwh ?? 0 : 0), 0),
      avoidable: theft.reduce((a, s) => a + (s.avoidablePkrIfFixedNow ?? 0), 0), openCases: c(s => !!s.open_case_type),
      observed: c(s => !!s.theft_seen_at),
    };
  }, [rows]);

  const byGrid = useMemo(() => {
    const m = new Map<string, { grid: string; sites: number; read: number; theft: number; high: number; criteria: number; fault: number }>();
    for (const s of rows) {
      const g = s.grid ?? '—', r = m.get(g) ?? { grid: g, sites: 0, read: 0, theft: 0, high: 0, criteria: 0, fault: 0 };
      r.sites++; if (s.latest_at) r.read++; if (s.verdict === 'THEFT_SUSPECT') r.theft++; if (s.billWillBeHigh) r.high++;
      if (s.verdict === 'CRITERIA_REVISION') r.criteria++; if (s.verdict === 'METER_FAULT') r.fault++;
      m.set(g, r);
    }
    return [...m.values()];
  }, [rows]);

  const urgent = rows.filter(s => s.verdict === 'THEFT_SUSPECT' || s.verdict === 'METER_FAULT' || s.discoExcessFlag)
    .sort((a, b) => (b.avoidablePkrIfFixedNow ?? (b.discoExcessKwh ?? 0) * RULES.pkrPerKwh) - (a.avoidablePkrIfFixedNow ?? (a.discoExcessKwh ?? 0) * RULES.pkrPerKwh)).slice(0, 10);

  if (sites.loading && !sites.data) return <Loading text="Calculating running bills for every site…" />;
  if (sites.error) return <ErrorBox error={sites.error} retry={sites.reload} />;
  const pct = (a: number, b: number) => b ? nf((a / b) * 100, 1) + '%' : '—';

  return (
    <>
      <div className="row">
        <div className="seg">{regions.map(r => <button key={r} className={r === region ? 'on' : ''} onClick={() => setRegion(r)}>{r}</button>)}</div>
        <span className="spacer" /><span className="muted small">Live from field readings and bill baselines · refreshed on open</span>
      </div>

      <div className="kpis">
        <Kpi color="green" label="Sites monitored" value={nf(k.total)} sub={`${nf(k.baseline)} with bill baseline (${pct(k.baseline, k.total)})`} />
        <Kpi color="blue" label="Read this cycle" value={nf(k.read)} sub={`${pct(k.read, k.total)} field coverage`} onClick={() => go('bills')} />
        <Kpi color="red" label="CP theft suspected" value={nf(k.theft)} sub={`${nf(k.observed)} sites with theft seen on visit`} onClick={() => go('bills?v=THEFT_SUSPECT')} />
        <Kpi color="orange" label="Bills heading high" value={nf(k.high)} sub="Projected above HQ before month end" onClick={() => go('bills')} />
        <Kpi color="purple" label="Faulty / stuck meters" value={nf(k.fault)} sub="Risk of average billing" />
        <Kpi color="teal" label="Criteria revision" value={nf(k.criteria)} sub="Genuine telecom load growth" onClick={() => go('criteria')} />
        <Kpi color="slate" label="DISCO excess units" value={nf(k.disco)} sub={`${nf(k.discoKwh)} kWh to claim back`} />
        <Kpi color="lime" label="Avoidable if fixed now" value={pkr(k.avoidable)} sub={`Theft sites · this cycle or per month · PKR ${RULES.pkrPerKwh}/kWh`} />
      </div>

      <div className="grid g2">
        <div className="card">
          <h3>Verdict distribution</h3>
          <BarList items={ORDER.map(v => ({ key: v, label: VERDICT_INFO[v].label, value: rows.filter(s => s.verdict === v).length, color: TONE_COLOR[VERDICT_INFO[v].tone] }))} onPick={v => go('bills?v=' + v)} />
        </div>
        <div className="card">
          <h3>Projected bill bands (this cycle)</h3>
          <BarList items={RULES.bands.map((b, i) => ({ label: b.name + ' kWh', value: rows.filter(s => s.projectedBand === b.name).length, color: ['#16905c', '#5aa832', '#d9a400', '#e0741a', '#c62828'][i] }))} />
          <div className="muted small" style={{ marginTop: 8 }}>{nf(rows.filter(s => s.projectedBand === null).length)} sites without enough readings for a projection.</div>
        </div>
      </div>

      <div className="card">
        <div className="card-head"><h3>Monthly billed units · {region === 'All' ? 'your scope' : region}</h3><span className="muted small">From the billing master</span></div>
        {trend.loading ? <Loading /> : trend.error ? <ErrorBox error={trend.error} /> :
          <LineChart points={(trend.data ?? []).map(t => ({ label: month(t.billing_month), value: t.billed_kwh }))} unit="kWh" />}
        {trend.data && trend.data.length > 0 && (() => { const t = trend.data[trend.data.length - 1]; return <div className="row small muted">
          {month(t.billing_month)}: {nf(t.sites)} bills · {nf(t.billed_kwh)} kWh{t.bill_amount_pkr ? <> · billed {pkr(t.bill_amount_pkr)} ({nf(t.kwh_with_amount ? t.bill_amount_pkr / t.kwh_with_amount : null, 1)} PKR/kWh actual)</> : null}
          {' '}· {nf(t.sites_above_hq)} above HQ (+10 %) · {nf(t.kwh_above_hq)} kWh above HQ ({pkr(t.kwh_above_hq * RULES.pkrPerKwh)})
        </div>; })()}
      </div>

      <div className="card">
        <div className="card-head"><h3>Urgent sites · act before the next bill reading</h3><button className="btn sm" onClick={() => go('bills')}>All sites</button></div>
        <DataTable rows={urgent} onRow={r => go('site/' + r.site_code)} empty="No urgent sites. Keep collecting readings."
          cols={[
            { key: 'site_code', label: 'Site' }, { key: 'grid', label: 'Grid', hideSm: true },
            { key: 'verdict', label: 'Verdict', render: r => <VerdictBadge v={r.verdict} /> },
            { key: 'actualPerHour', label: 'Actual kWh/h', num: true, render: r => nf(r.actualPerHour, 2) },
            { key: 'rmsPerHour', label: 'RMS kWh/h', num: true, render: r => nf(r.rmsPerHour, 2), hideSm: true },
            { key: 'projectedKwh', label: 'Projected', num: true, render: r => nf(r.projectedKwh) },
            { key: 'daysToBill', label: 'Days left', num: true, render: r => r.daysToBill === null ? '—' : nf(Math.max(0, r.daysToBill)), hideSm: true },
            { key: 'avoidablePkrIfFixedNow', label: 'At stake', num: true, render: r => r.discoExcessFlag && !r.avoidablePkrIfFixedNow ? pkr((r.discoExcessKwh ?? 0) * RULES.pkrPerKwh) : pkr(r.avoidablePkrIfFixedNow) },
          ]} />
      </div>

      <div className="card">
        <h3>Grid accountability</h3>
        <DataTable rows={byGrid} initialSort={['theft', 'desc']} cols={[
          { key: 'grid', label: 'Grid' }, { key: 'sites', label: 'Sites', num: true },
          { key: 'read', label: 'Read', num: true }, { key: 'cov', label: 'Coverage', num: true, value: r => r.sites ? r.read / r.sites : 0, render: r => pct(r.read, r.sites) },
          { key: 'theft', label: 'Theft suspected', num: true }, { key: 'high', label: 'Bills high', num: true },
          { key: 'fault', label: 'Meter faults', num: true }, { key: 'criteria', label: 'Criteria revision', num: true },
        ]} />
      </div>
    </>
  );
}
