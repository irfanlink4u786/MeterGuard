import { useMemo, useState } from 'react';
import { Camera, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { RULES, VERDICT_INFO, guessMultiplier } from '../../../shared/verdict';
import { db, loadSites, must, type Me, type SiteStatus } from '../lib/api';
import { day, dt, month, nf, pkr, useAsync } from '../lib/util';
import { ErrorBox, FileLink, Loading, Tone, VerdictBadge } from '../components/ui';
import { LineChart } from '../components/charts';
import { BillVsRmsSite } from './BillVsRms';

interface Detail {
  site: SiteStatus; master: Record<string, string | null> | null;
  cycles: Record<string, any>[]; readings: Record<string, any>[]; bills: { billing_month: string; billed_kwh: number; bill_amount_pkr: number | null }[];
  cases: Record<string, any>[]; revisions: Record<string, any>[];
}

export default function SiteDetail({ code, me, go }: { code?: string; me: Me; go: (to: string) => void }) {
  if (!code) return <SitePicker go={go} />;
  return <Site key={code} code={code} me={me} go={go} />;
}

function SitePicker({ go }: { go: (to: string) => void }) {
  const sites = useAsync(() => loadSites(), []);
  const [q, setQ] = useState('');
  const list = useMemo(() => (sites.data ?? []).filter(s => !q || s.site_code.startsWith(q.trim()) || (s.grid ?? '').toLowerCase().includes(q.toLowerCase())).slice(0, 30), [sites.data, q]);
  return (
    <div className="card grid" style={{ gap: 10, maxWidth: 760 }}>
      <h2>Find a site</h2>
      <input className="big" autoFocus inputMode="numeric" placeholder="Site ID or grid" value={q} onChange={e => setQ(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && list[0]) go('site/' + list[0].site_code); }} />
      {sites.loading ? <Loading /> : sites.error ? <ErrorBox error={sites.error} /> : list.map(s => (
        <button key={s.id} className="btn" style={{ justifyContent: 'space-between' }} onClick={() => go('site/' + s.site_code)}>
          <span><b>{s.site_code}</b> <span className="muted">{s.grid} · {s.sub_region}</span></span><VerdictBadge v={s.verdict} />
        </button>))}
    </div>
  );
}

function Site({ code, me, go }: { code: string; me: Me; go: (to: string) => void }) {
  const d = useAsync(() => must(db.http<Detail>(`/api/analysis/site/${encodeURIComponent(code)}`)), [code]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorBox error={d.error} retry={d.reload} />;
  const { site: s, readings, cycles, bills, cases, revisions, master } = d.data!;
  const info = VERDICT_INFO[s.verdict];
  const canAct = me.role !== 'viewer';

  // Consumption between consecutive readings, shown next to each reading.
  const asc = [...readings].reverse();
  const deltas = new Map<string, { units: number; hours: number }>();
  asc.forEach((r, i) => {
    const p = asc[i - 1];
    if (p && r.total_register !== null && p.total_register !== null) {
      const hours = (Date.parse(r.reading_at) - Date.parse(p.reading_at)) / 3600_000;
      if (hours > 0) deltas.set(r.id, { units: (r.total_register - p.total_register) * (s.multiplier ?? 1), hours });
    }
  });

  // Register read without its CT multiplier? Compare the latest bill's kWh/h with the field rate.
  const lastBill = [...bills].reverse().find(b => b.billed_kwh > 0);
  const mfGuess = (s.multiplier ?? 1) === 1 ? guessMultiplier(lastBill ? lastBill.billed_kwh / RULES.hoursPerMonth : null, s.actualPerHour) : null;

  return (
    <div className="grid" style={{ gap: 14 }}>
      {mfGuess && <div className="callout t-warn">
        <b>Meter multiplier missing — likely ×{mfGuess}.</b> The register advances {nf(s.actualPerHour, 2)} kWh/h but the {month(lastBill!.billing_month)} bill works out to {nf(lastBill!.billed_kwh / RULES.hoursPerMonth, 2)} kWh/h
        ({nf(s.actualPerHour, 2)} × {mfGuess} = {nf((s.actualPerHour ?? 0) * mfGuess, 2)} kWh/h). Confirm the MF on the bill and enter it on the bill baseline; until then the verdict below understates consumption {mfGuess}-fold.
        {s.rmsPerHour ? <> With ×{mfGuess} the site uses {nf((s.actualPerHour ?? 0) * mfGuess, 2)} kWh/h against RMS {nf(s.rmsPerHour, 2)} kWh/h.</> : null}
      </div>}
      <div className="card">
        <div className="card-head">
          <div>
            <h2>Site {s.site_code} <VerdictBadge v={s.verdict} /></h2>
            <div className="muted small">{[s.grid, s.sub_region, s.disco, master?.revenue_category, master?.technology].filter(Boolean).join(' · ')}</div>
            <div className="muted small">CO: {s.cluster_owner ?? master?.cluster_owner ?? '—'} · GTL: {s.ms_gtl ?? master?.ms_gtl ?? '—'} · Zone lead: {s.zone_lead ?? master?.zone_lead ?? '—'}</div>
          </div>
          {canAct && <div className="row">
            <button className="btn primary" onClick={() => go('reading/' + s.site_code)}><Camera size={16} />Take reading</button>
            {me.role !== 'field' && <button className="btn" onClick={() => go('cases/' + s.site_code)}><ShieldAlert size={16} />Case</button>}
            <button className="btn" onClick={() => go('criteria/' + s.site_code)}><SlidersHorizontal size={16} />Criteria</button>
          </div>}
        </div>
        <div className={`callout t-${info.tone}`}>{info.action}</div>
      </div>

      <div className="kpis">
        <div className={`kpi ${s.verdict === 'CHECK_READING' ? 'k-orange' : 'k-green'}`}><div className="l">Actual consumption{s.verdict === 'CHECK_READING' ? ' (check entry)' : ''}</div><div className="v">{nf(s.actualPerHour, 2)}</div><div className="s">kWh/h · {nf(s.hoursObserved, 1)} h observed</div></div>
        <div className="kpi k-blue"><div className="l">HQ criteria</div><div className="v">{nf(s.hqPerHour, 2)}</div><div className="s">kWh/h · {nf(s.hq_kwh)} kWh/month</div></div>
        <div className="kpi k-teal"><div className="l">RMS telecom load</div><div className="v">{nf(s.rmsPerHour, 2)}</div><div className="s">kWh/h (CSU / SMU)</div></div>
        <div className={`kpi ${s.billWillBeHigh ? 'k-red' : 'k-lime'}`}><div className="l">Projected bill</div><div className="v">{nf(s.projectedKwh)}</div><div className="s">{s.projectedBand ?? 'kWh'} {s.projectedVsHqKwh !== null ? `· ${s.projectedVsHqKwh > 0 ? '+' : ''}${nf(s.projectedVsHqKwh)} vs HQ` : ''}</div></div>
        <div className="kpi k-purple"><div className="l">Next bill reading</div><div className="v">{s.daysToBill === null ? '—' : nf(Math.max(0, s.daysToBill), 0) + ' d'}</div><div className="s">{day(s.next_reading_date)}{s.next_date_estimated ? ' (estimated)' : ''}</div></div>
        {s.avoidablePkrIfFixedNow !== null && s.avoidablePkrIfFixedNow > 0 && <div className="kpi k-orange"><div className="l">Avoidable if fixed now</div><div className="v">{pkr(s.avoidablePkrIfFixedNow)}</div><div className="s">{nf(s.avoidableKwhIfFixedNow)} kWh {s.avoidableBasis === 'month' ? 'per month' : 'this cycle'}</div></div>}
      </div>

      <div className="grid g2">
        <div className="card calc">
          <h3>How the verdict is calculated</h3>
          {s.r0_at && <div>R0 (bill reading): <b>{nf(s.r0_total)}</b> on {dt(s.r0_at)}</div>}
          {s.latest_at && <div>Latest field reading: <b>{nf(s.latest_total)}</b> on {dt(s.latest_at)}</div>}
          {s.unitsSinceR0 !== null && <div>Units consumed: <code>{nf(s.unitsSinceR0, 2)} kWh</code> in <code>{nf(s.hoursObserved, 2)} h</code> → actual <b>{nf(s.actualPerHour, 2)} kWh/h</b></div>}
          {s.recentPerHour !== null && <div>Last interval: <b>{nf(s.recentPerHour, 2)} kWh/h</b>{s.recentJump && <> <Tone tone="bad">jumped ≥30 %</Tone></>}</div>}
          <div>HQ: {nf(s.hq_kwh)} kWh ÷ {RULES.hoursPerMonth} h = <b>{nf(s.hqPerHour, 2)} kWh/h</b> · RMS: <b>{nf(s.rmsPerHour, 2)} kWh/h</b></div>
          {s.projectedKwh !== null && (s.hoursToNextBill !== null
            ? <div>Projected: {nf(s.unitsSinceR0, 0)} + {nf(s.actualPerHour, 2)} × {nf(s.hoursToNextBill, 0)} h to the next bill = <b>{nf(s.projectedKwh)} kWh</b></div>
            : <div>Projected (no bill baseline): {nf(s.actualPerHour, 2)} × {RULES.hoursPerMonth} h = <b>{nf(s.projectedKwh)} kWh</b> per month</div>)}
          {s.verdict === 'CHECK_READING' && <div style={{ color: 'var(--warn)', fontWeight: 700 }}>Rate above {RULES.implausibleKwhPerHour} kWh/h and {RULES.implausibleFactor}× the HQ/RMS load: check the register entry against its photo.</div>}
          <div className="muted small" style={{ marginTop: 6 }}>Rule: above HQ × {RULES.tolerance} and above RMS × {RULES.tolerance} → CP theft suspected; above HQ but within RMS → criteria revision.</div>
        </div>
        <div className="card calc">
          <h3>DISCO billing check</h3>
          {s.discoMeasuredKwh === null ? <div className="muted">Needs two consecutive bill baselines (this month and the previous month) with the billed units.</div> : <>
            <div>Meter advanced between bill readings: <b>{nf(s.discoMeasuredKwh)} kWh</b> ({nf(s.prev_r0_total)} → {nf(s.r0_total)})</div>
            <div>Units billed: <b>{nf(s.last_billed_kwh)} kWh</b></div>
            <div>Difference: <b>{nf(s.discoExcessKwh)} kWh</b> {s.discoExcessFlag ? <Tone tone="bad">Excessive units charged · {pkr((s.discoExcessKwh ?? 0) * RULES.pkrPerKwh)}</Tone> : <Tone tone="ok">Within tolerance</Tone>}</div>
          </>}
          <div className="muted small" style={{ marginTop: 6 }}>An average (estimated) bill or a meter that stops advancing is reported as a faulty meter case.</div>
        </div>
      </div>

      <div className="card">
        <div className="card-head"><h3>Monthly billed units (last 13 months)</h3><span className="legend"><span><i style={{ background: '#11744a' }} />Billed kWh</span><span><i style={{ background: '#c62828' }} />HQ criteria</span></span></div>
        <LineChart points={bills.map(b => ({ label: month(b.billing_month), value: b.billed_kwh }))} refValue={s.hq_kwh} refLabel="HQ" />
        {bills.some(b => b.bill_amount_pkr) && <div className="tbl-wrap" style={{ marginTop: 10 }}><table>
          <thead><tr><th>Month</th>{bills.map(b => <th key={b.billing_month} className="num">{month(b.billing_month)}</th>)}</tr></thead>
          <tbody>
            <tr><td><b>kWh</b></td>{bills.map(b => <td key={b.billing_month} className="num" style={{ color: s.hq_kwh && b.billed_kwh > s.hq_kwh * RULES.tolerance ? 'var(--bad)' : undefined }}>{nf(b.billed_kwh)}</td>)}</tr>
            <tr><td><b>PKR</b></td>{bills.map(b => <td key={b.billing_month} className="num">{b.bill_amount_pkr ? nf(b.bill_amount_pkr) : '—'}</td>)}</tr>
            <tr><td className="muted">PKR/kWh</td>{bills.map(b => <td key={b.billing_month} className="num muted">{b.bill_amount_pkr && b.billed_kwh > 0 ? nf(b.bill_amount_pkr / b.billed_kwh, 1) : '—'}</td>)}</tr>
          </tbody></table></div>}
      </div>

      <div className="card">
        <div className="card-head"><h3>Bill vs RMS · last 12 months</h3><a className="small" href={`#/rms?site=${s.site_code}`}>Regional view</a></div>
        <BillVsRmsSite code={s.site_code} compact />
      </div>

      <div className="card">
        <h3>Field readings</h3>
        {!readings.length ? <div className="empty">No field readings yet</div> : <div className="tbl-wrap"><table>
          <thead><tr><th>Date (PKT)</th><th>Submitted by</th><th className="num">Peak</th><th className="num">Off-peak</th><th className="num">Total</th><th className="num">Units</th><th className="num">kWh/h</th><th>CP theft</th><th>Owner connection</th><th>GPS</th><th>Photos</th></tr></thead>
          <tbody>{readings.map(r => { const dlt = deltas.get(r.id); return (
            <tr key={r.id}>
              <td className="nowrap">{dt(r.reading_at)}</td>
              <td>{r.submitter_name ?? '—'}<div className="muted small">{[r.submitter_designation, r.submitter_mobile].filter(Boolean).join(' · ')}</div></td>
              <td className="num">{nf(r.peak, 1)}</td><td className="num">{nf(r.off_peak, 1)}</td><td className="num"><b>{nf(r.total_register, 1)}</b></td>
              <td className="num">{dlt ? nf(dlt.units, 1) : '—'}</td><td className="num">{dlt ? nf(dlt.units / dlt.hours, 2) : '—'}</td>
              <td>{r.cp_theft_observed === null ? '—' : r.cp_theft_observed ? <Tone tone="bad">Yes</Tone> : <Tone tone="ok">No</Tone>}</td>
              <td className="small">{r.connection_status}</td>
              <td>{r.gps_lat ? <a href={`https://maps.google.com/?q=${r.gps_lat},${r.gps_lng}`} target="_blank" rel="noreferrer">±{r.gps_accuracy_m} m</a> : '—'}</td>
              <td><div className="thumbs">
                <FileLink bucket="meter-evidence" path={r.peak_photo_path} label="Peak" />
                <FileLink bucket="meter-evidence" path={r.off_peak_photo_path} label="Off" />
                <FileLink bucket="meter-evidence" path={r.total_photo_path ?? r.photo_path} label="Total" />
              </div></td>
            </tr>); })}</tbody></table></div>}
      </div>

      <div className="grid g2">
        <div className="card">
          <h3>Bill baselines (R0)</h3>
          {!cycles.length ? <div className="empty">No bill uploaded. {me.role === 'admin' || me.role === 'rm' ? <a href="#/baselines">Add the latest bill</a> : null}</div> : <div className="tbl-wrap"><table>
            <thead><tr><th>Month</th><th>Reading date</th><th className="num">Total</th><th className="num">Billed</th><th>Next reading</th><th>Bill</th></tr></thead>
            <tbody>{cycles.map(c => <tr key={c.id}><td>{month(c.billing_month)}</td><td>{day(c.reading_date)}</td><td className="num">{nf(c.baseline_total)}</td><td className="num">{nf(c.last_billed_kwh)}</td><td>{day(c.next_reading_date)}{c.next_date_estimated ? '*' : ''}</td><td><FileLink bucket="meter-bills" path={c.bill_pdf_path} label="PDF" /></td></tr>)}</tbody>
          </table></div>}
        </div>
        <div className="card">
          <h3>Cases and criteria requests</h3>
          {!cases.length && !revisions.length && <div className="empty">None</div>}
          {cases.map(c => <div key={c.id} className="row" style={{ padding: '6px 0', borderBottom: '1px solid var(--line)' }}><Tone tone={c.status.startsWith('Closed') ? 'ok' : 'warn'}>{c.status}</Tone><b>{c.case_type}</b><span className="muted small">{c.owner_name} · updated {day(c.updated_at)}</span></div>)}
          {revisions.map(r => <div key={r.id} className="row" style={{ padding: '6px 0', borderBottom: '1px solid var(--line)' }}><Tone tone={r.status === 'Approved' ? 'ok' : r.status === 'Rejected' ? 'bad' : 'info'}>{r.status}</Tone><b>Criteria {nf(r.current_kwh)} → {nf(r.approved_kwh ?? r.proposed_kwh)} kWh</b><span className="muted small">{r.reason} · {day(r.requested_at)}</span></div>)}
        </div>
      </div>
    </div>
  );
}
