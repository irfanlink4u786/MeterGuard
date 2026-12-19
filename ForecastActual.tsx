import { useMemo, useState } from 'react';
import type { ReconCycle, ReconReading } from './SiteRecon';
import type { VisitRow } from './AllVisits';

// Forecast vs actual — every new DISCO bill that had field visits in the cycle before it is checked against what
// those visits forecast: the register expected on the new bill's reading date and the units it implies. When the
// actual bill is abnormally high (or low) the likely cause is worked out from the bill and visit numbers.

const H = 3600e3, D = 24 * H;
const n0 = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString('en-US');
const n2 = (v: number | null | undefined) => v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
const day = (t: number | string) => new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Karachi' });
const monthLabel = (k: string) => new Date(k.slice(0, 7) + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const HIGH = 0.15, MIN_KWH = 300;

type Verdict = 'high' | 'low' | 'ok' | 'na';
type Cause = { kind: 'disco' | 'usage' | 'reading' | 'period' | 'mf' | 'info' | 'good'; text: string };
export type Comparison = {
  r: VisitRow; prev: ReconCycle; next: ReconCycle; visits: ReconReading[]; mf: number;
  rate: number; rateBasis: string; expectedReg: number; forecast: number; metered: number; billed: number | null;
  afterRate: number | null; variance: number | null; pct: number | null; verdict: Verdict; causes: Cause[]; days: number;
};

/** Compare each bill with the forecast made from the previous bill and the field visits in between. */
export function compareBills(r: VisitRow, cycles: ReconCycle[], reads: ReconReading[]): Comparison[] {
  const bills = cycles.filter(c => c.reading_date && c.baseline_total != null).sort((a, b) => Date.parse(a.reading_date!) - Date.parse(b.reading_date!));
  const visitsAll = reads.filter(v => v.total_register != null && !String(v.id).startsWith('bill-')).sort((a, b) => Date.parse(a.reading_at) - Date.parse(b.reading_at));
  const out: Comparison[] = [];
  for (let i = 1; i < bills.length; i++) {
    const prev = bills[i - 1], next = bills[i];
    const t0 = Date.parse(prev.reading_date!), t1 = Date.parse(next.reading_date!), r0 = Number(prev.baseline_total), r1 = Number(next.baseline_total);
    const visits = visitsAll.filter(v => Date.parse(v.reading_at) > t0 + H && Date.parse(v.reading_at) < t1 - H);
    // Only a bill that directly follows the previous one (one billing cycle, 20–40 days): over a gap of missing
    // bills the billed units cover one month while the forecast would cover several.
    if (!visits.length || t1 <= t0 || (t1 - t0) / D < 20 || (t1 - t0) / D > 40) continue;
    const mf = Number(prev.multiplier) || r.mf || 1;
    const first = visits[0], last = visits[visits.length - 1];
    // Rate measured by the team: between visits when there are two or more, else from the bill to the first visit.
    let rate: number, rateBasis: string;
    const between = visits.length > 1 ? (Number(last.total_register) - Number(first.total_register)) * mf / ((Date.parse(last.reading_at) - Date.parse(first.reading_at)) / H) : NaN;
    if (Number.isFinite(between) && between >= 0) { rate = between; rateBasis = `${visits.length} visits (${day(first.reading_at)} → ${day(last.reading_at)})`; }
    else { rate = (Number(first.total_register) - r0) * mf / ((Date.parse(first.reading_at) - t0) / H); rateBasis = `bill → 1st visit (${day(first.reading_at)})`; }
    if (!Number.isFinite(rate) || rate < 0) continue;
    const hoursAfter = (t1 - Date.parse(last.reading_at)) / H;
    const expectedReg = Number(last.total_register) + rate * hoursAfter / mf;
    const forecast = (expectedReg - r0) * mf;
    const metered = (r1 - r0) * mf;
    const billed = next.last_billed_kwh != null ? Number(next.last_billed_kwh) : null;
    const afterRate = hoursAfter > 12 ? (r1 - Number(last.total_register)) * mf / hoursAfter : null;
    const actual = billed ?? metered;
    const variance = forecast > 0 ? actual - forecast : null;
    const pct = forecast > 0 ? actual / forecast - 1 : null;
    const verdict: Verdict = variance == null || pct == null ? 'na' : pct > HIGH && variance >= MIN_KWH ? 'high' : pct < -HIGH && -variance >= MIN_KWH ? 'low' : 'ok';
    const days = (t1 - t0) / D;
    const causes: Cause[] = [];
    if (r1 + 0.5 < Number(last.total_register)) causes.push({ kind: 'reading', text: `The bill reading (${n2(r1)}) is LOWER than our visit reading of ${day(last.reading_at)} (${n2(last.total_register)}). A register cannot go back: the DISCO reading is estimated or wrong — raise it with the DISCO.` });
    if (billed != null && billed - metered >= MIN_KWH && billed > metered * 1.1) causes.push({ kind: 'disco', text: `The DISCO billed ${n0(billed)} kWh but the meter advanced only ${n0(metered)} kWh (${n2(r0)} → ${n2(r1)} ×${n2(mf)}): ${n0(billed - metered)} kWh extra — detection, estimated units or adjustment. Raise with the DISCO.` });
    if (afterRate != null && rate > 0 && afterRate > rate * 1.25 && (afterRate - rate) * hoursAfter >= MIN_KWH / 2) causes.push({ kind: 'usage', text: `Usage rose after the last visit: ${n2(afterRate)} kWh/h from ${day(last.reading_at)} to the bill vs ${n2(rate)} kWh/h measured during visits (+${Math.round(100 * (afterRate / rate - 1))}%). Check load added (ACs, equipment), CP theft or an illegal connection after the visit.` });
    if (afterRate != null && rate > 0 && afterRate < rate * 0.75 && verdict !== 'high') causes.push({ kind: 'good', text: `Usage fell after the last visit: ${n2(afterRate)} kWh/h vs ${n2(rate)} kWh/h during visits (−${Math.round(100 * (1 - afterRate / rate))}%) — the visit/intervention effect.` });
    if (days > 33) causes.push({ kind: 'period', text: `Longer billing period: ${days.toFixed(0)} days (normal ~30). At the visit rate that adds about ${n0(rate * (days - 30) * 24)} kWh.` });
    if (next.multiplier != null && prev.multiplier != null && Number(next.multiplier) !== Number(prev.multiplier)) causes.push({ kind: 'mf', text: `MF changed on the bill: ${n2(prev.multiplier)} → ${n2(next.multiplier)}.` });
    if (verdict === 'high' && !causes.some(c => c.kind !== 'info' && c.kind !== 'good')) causes.push({ kind: 'usage', text: `Billed units are ${Math.round(100 * pct!)}% above the forecast and the meter advanced the same way — consumption itself was higher than during the visits. Verify the load and CP connection at site.` });
    if (visits.length === 1) causes.push({ kind: 'info', text: 'Forecast from one visit only (bill → 1st visit rate) — a 2nd visit makes it firmer.' });
    out.push({ r, prev, next, visits, mf, rate, rateBasis, expectedReg, forecast, metered, billed, afterRate, variance, pct, verdict, causes, days });
  }
  return out;
}

const TONE: Record<Verdict, { bg: string; ink: string; label: string }> = {
  high: { bg: '#fdecec', ink: '#a32d2d', label: 'Abnormally high' },
  low: { bg: '#e8f3fd', ink: '#185fa5', label: 'Lower than forecast' },
  ok: { bg: '#e7f6ef', ink: '#0f6e56', label: 'As forecast (±15%)' },
  na: { bg: '#f1f1ef', ink: '#55707a', label: 'No forecast' },
};
const CAUSE_ICON: Record<Cause['kind'], string> = { disco: '🧾', usage: '⚡', reading: '⚠️', period: '📅', mf: '✖️', info: 'ℹ️', good: '✅' };

export default function ForecastActual({ rows, readings, cycles, onEvidence, regionName }: {
  rows: VisitRow[]; readings: ReconReading[]; cycles: ReconCycle[]; onEvidence: (siteId: string) => void; regionName: string;
}) {
  const [verdict, setVerdict] = useState<'all' | Verdict>('all');
  const [month, setMonth] = useState('latest');
  const [shown, setShown] = useState(40);

  const all = useMemo(() => {
    const cyc = new Map<string, ReconCycle[]>(), rd = new Map<string, ReconReading[]>();
    for (const c of cycles) { const a = cyc.get(String(c.site_id)) || []; a.push(c); cyc.set(String(c.site_id), a); }
    for (const v of readings) { const a = rd.get(String(v.site_id)) || []; a.push(v); rd.set(String(v.site_id), a); }
    return rows.flatMap(r => compareBills(r, cyc.get(String(r.site.id)) || [], rd.get(String(r.site.id)) || []));
  }, [rows, readings, cycles]);
  const months = useMemo(() => [...new Set(all.map(c => c.next.billing_month.slice(0, 7)))].sort().reverse(), [all]);
  // Default: each site's newest compared bill.
  const inMonth = useMemo(() => {
    if (month !== 'latest') return all.filter(c => c.next.billing_month.slice(0, 7) === month);
    const latest = new Map<string, Comparison>();
    for (const c of all) { const o = latest.get(String(c.r.site.id)); if (!o || Date.parse(c.next.reading_date!) > Date.parse(o.next.reading_date!)) latest.set(String(c.r.site.id), c); }
    return [...latest.values()];
  }, [all, month]);
  const order: Record<Verdict, number> = { high: 0, low: 1, ok: 2, na: 3 };
  const list = inMonth.filter(c => verdict === 'all' || c.verdict === verdict).sort((a, b) => order[a.verdict] - order[b.verdict] || (b.variance ?? 0) - (a.variance ?? 0));
  const count = (v: Verdict) => inMonth.filter(c => c.verdict === v).length;
  const sum = (f: (c: Comparison) => number | null) => inMonth.reduce((s, c) => s + (f(c) ?? 0), 0);

  function exportCsv() {
    const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ['Site', 'Grid', 'CO', 'Previous bill', 'Previous register', 'New bill', 'New bill read on', 'Days', 'Visits', 'Rate basis', 'Rate kWh/h', 'MF', 'Expected register', 'Actual register', 'Forecast kWh', 'Billed kWh', 'Meter advanced kWh', 'Variance kWh', 'Variance %', 'Rate after last visit kWh/h', 'Result', 'Likely cause'];
    const lines = [head.join(',')];
    for (const c of list) lines.push([c.r.site.site_code, c.r.site.grid, c.r.co, monthLabel(c.prev.billing_month), c.prev.baseline_total, monthLabel(c.next.billing_month), day(c.next.reading_date!), c.days.toFixed(0), c.visits.length, c.rateBasis, c.rate.toFixed(2), c.mf,
      c.expectedReg.toFixed(2), c.next.baseline_total, Math.round(c.forecast), c.billed == null ? '' : Math.round(c.billed), Math.round(c.metered), c.variance == null ? '' : Math.round(c.variance), c.pct == null ? '' : (100 * c.pct).toFixed(1),
      c.afterRate == null ? '' : c.afterRate.toFixed(2), TONE[c.verdict].label, c.causes.map(x => x.text).join(' | ')].map(esc).join(','));
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv' }));
    a.download = `MeterGuard_Forecast_vs_Actual_${regionName}_${month}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  return <div className="fa">
    <style>{`.fa{display:grid;gap:12px}.fa .fa-tools{display:flex;gap:10px;flex-wrap:wrap;align-items:end}.fa .fa-tools label{display:grid;gap:4px;font-size:11px;font-weight:700;color:#33504a}.fa .fa-tools select{min-height:38px;padding:6px 10px;border-radius:9px;border:1px solid #cfe0db}
.fa .fa-kpis{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}.fa .fa-kpis button{border:2px solid transparent;border-radius:14px;padding:12px 14px;display:grid;gap:3px;text-align:left;cursor:pointer}.fa .fa-kpis button.on{border-color:#e6b94e}.fa .fa-kpis span{font-size:11px;font-weight:800;letter-spacing:.04em}.fa .fa-kpis b{font-size:26px;color:#10231f}.fa .fa-kpis small{font-size:12px;color:#40585a}
.fa .fa-card{border:1px solid #d8e7e2;border-radius:14px;background:#fff;overflow:hidden}.fa .fa-card header{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:11px 14px;background:#f5faf8}.fa .fa-card header b.site{font-size:18px}.fa .pill{border-radius:20px;padding:4px 11px;font-size:12.5px;font-weight:800}
.fa .fa-cols{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;padding:12px 14px}.fa .fa-col{border-radius:12px;padding:10px 12px;font-size:13px;line-height:1.55}.fa .fa-col h4{margin:0 0 4px;font-size:11px;letter-spacing:.05em}.fa .fa-col .big{font-size:22px;font-weight:800;font-variant-numeric:tabular-nums}
.fa .fa-causes{padding:0 14px 12px;display:grid;gap:6px}.fa .fa-causes div{border-radius:10px;padding:8px 10px;font-size:13px;line-height:1.45}.fa .grow{flex:1}
@media(max-width:900px){.fa .fa-cols{grid-template-columns:1fr}.fa .fa-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}`}</style>
    <div className="fa-tools">
      <label>NEW BILL<select value={month} onChange={e => { setMonth(e.target.value); setShown(40); }}><option value="latest">Each site's latest bill</option>{months.map(m => <option key={m} value={m}>{monthLabel(m)} bills</option>)}</select></label>
      <button type="button" className="recon-export" onClick={exportCsv}>Export</button>
      <span style={{ fontSize: 12, color: '#55707a' }}>A new bill is compared when the team visited the site at least once in the cycle before it. Abnormal = more than 15% and {MIN_KWH} kWh away from the forecast.</span>
    </div>
    <div className="fa-kpis">
      <button type="button" className={verdict === 'all' ? 'on' : ''} style={{ background: '#e8f3fd' }} onClick={() => setVerdict('all')}><span style={{ color: '#185fa5' }}>BILLS COMPARED</span><b>{n0(inMonth.length)}</b><small>forecast {n0(sum(c => c.forecast))} · billed {n0(sum(c => c.billed ?? c.metered))} kWh</small></button>
      {(['high', 'low', 'ok'] as Verdict[]).map(v => <button type="button" key={v} className={verdict === v ? 'on' : ''} style={{ background: TONE[v].bg }} onClick={() => setVerdict(v)}><span style={{ color: TONE[v].ink }}>{TONE[v].label.toUpperCase()}</span><b>{n0(count(v))}</b><small>{v === 'high' ? `${n0(sum(c => c.verdict === 'high' ? c.variance : 0))} kWh above forecast` : v === 'low' ? `${n0(Math.abs(sum(c => c.verdict === 'low' ? c.variance : 0)))} kWh below forecast` : 'within ±15%'}</small></button>)}
      <div style={{ background: '#fdf1e3', borderRadius: 14, padding: '12px 14px', display: 'grid', gap: 3 }}><span style={{ color: '#9a5b00', fontSize: 11, fontWeight: 800 }}>DISCO BILLED {'>'} METER</span><b style={{ fontSize: 26 }}>{n0(inMonth.filter(c => c.causes.some(x => x.kind === 'disco' || x.kind === 'reading')).length)}</b><small style={{ fontSize: 12 }}>raise with the DISCO</small></div>
    </div>
    {!list.length && <p>No new bill with field visits before it{month === 'latest' ? '' : ' in ' + monthLabel(month)}. A comparison appears as soon as a site's next bill is saved after a visit.</p>}
    {list.slice(0, shown).map(c => { const t = TONE[c.verdict]; return <article key={c.r.site.id + c.next.billing_month} className="fa-card" style={{ borderColor: c.verdict === 'high' ? '#f3b9b9' : undefined }}>
      <header>
        <b className="site">Site {c.r.site.site_code}</b>
        <span>{c.r.site.grid || '—'} · {c.r.co}</span>
        <span className="pill" style={{ background: '#eef3f2', color: '#33504a' }}>{monthLabel(c.prev.billing_month)} → {monthLabel(c.next.billing_month)} bill · {c.days.toFixed(0)} days · {c.visits.length} visit{c.visits.length === 1 ? '' : 's'}</span>
        <span className="grow" />
        <span className="pill" style={{ background: t.bg, color: t.ink }}>{t.label}{c.pct != null ? ` ${c.pct > 0 ? '+' : ''}${Math.round(100 * c.pct)}%` : ''}</span>
        <button type="button" className="recon-evidence" onClick={() => onEvidence(String(c.r.site.id))}>View evidence</button>
      </header>
      <div className="fa-cols">
        <div className="fa-col" style={{ background: '#f3f7fd' }}><h4 style={{ color: '#185fa5' }}>WHAT WE FORECAST</h4>
          <div className="big">{n0(c.forecast)} kWh</div>
          Expected register on {day(c.next.reading_date!)}: <b>{n2(c.expectedReg)}</b><br />
          From {monthLabel(c.prev.billing_month)} bill {n2(c.prev.baseline_total)} ({day(c.prev.reading_date!)}) at <b>{n2(c.rate)} kWh/h</b> ×MF {n2(c.mf)}<br />
          <small>Rate from {c.rateBasis}</small></div>
        <div className="fa-col" style={{ background: c.verdict === 'high' ? '#fdf1f1' : '#f3faf6' }}><h4 style={{ color: c.verdict === 'high' ? '#a32d2d' : '#0f6e56' }}>WHAT ACTUALLY HAPPENED</h4>
          <div className="big">{n0(c.billed ?? c.metered)} kWh billed</div>
          Bill register on {day(c.next.reading_date!)}: <b>{n2(c.next.baseline_total)}</b><br />
          Meter advanced: <b>{n0(c.metered)} kWh</b>{c.billed != null && Math.abs(c.billed - c.metered) >= 50 ? <> (billed {c.billed > c.metered ? '+' : ''}{n0(c.billed - c.metered)})</> : null}<br />
          {c.afterRate != null && <>After last visit: <b>{n2(c.afterRate)} kWh/h</b></>}</div>
        <div className="fa-col" style={{ background: t.bg }}><h4 style={{ color: t.ink }}>VARIANCE</h4>
          <div className="big" style={{ color: t.ink }}>{c.variance == null ? '—' : (c.variance > 0 ? '+' : '') + n0(c.variance) + ' kWh'}</div>
          {c.pct != null && <>{c.pct > 0 ? '+' : ''}{(100 * c.pct).toFixed(1)}% against the forecast<br /></>}
          Register: {n2(Number(c.next.baseline_total) - c.expectedReg)} vs expected<br />
          {c.r.hq ? <>vs HQ {n0(c.r.hq)}: {(c.billed ?? c.metered) > c.r.hq ? '+' : ''}{Math.round(100 * ((c.billed ?? c.metered) / c.r.hq - 1))}%</> : null}</div>
      </div>
      {c.causes.length > 0 && <div className="fa-causes">{c.causes.map((x, i) => <div key={i} style={{ background: x.kind === 'good' ? '#e7f6ef' : x.kind === 'info' ? '#f4f6f5' : x.kind === 'disco' || x.kind === 'reading' ? '#fdf1e3' : '#fdecec' }}>{CAUSE_ICON[x.kind]} {x.text}</div>)}</div>}
    </article>; })}
    {list.length > shown && <button type="button" className="recon-export" onClick={() => setShown(n => n + 40)}>Show more ({list.length - shown} left)</button>}
  </div>;
}
