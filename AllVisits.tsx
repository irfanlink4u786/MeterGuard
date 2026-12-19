import { useMemo, useState } from 'react';
import type { ReconCycle, ReconReading, ReconSite } from './SiteRecon';
import { compareBills } from './ForecastActual';

// All Visits — every field visit kept and analysed, whether the site's bill is old, new or missing.
// Sites with the most visits come first. Each visit is compared with the visit before it (kWh used × MF,
// kWh per day against HQ) and placed against the DISCO bill it follows, so no visit is wasted.

export type VisitRow = { site: ReconSite; co: string; gtl: string; mf: number; hq: number | null };
type Visit = ReconReading & { cp_theft_observed?: boolean | null; connection_status?: string | null; notes?: string | null; submission_source?: string | null };

const H = 3600e3;
const n0 = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString('en-US');
const n2 = (v: number | null | undefined) => v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
const monthKey = (iso: string) => new Date(Date.parse(iso) + 5 * H).toISOString().slice(0, 7); // PKT month
const monthLabel = (k: string) => new Date(k + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const stamp = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Karachi' });
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'Asia/Karachi' });

// What the visits found, why, and what to do so the site is billed normally (at or near its HQ).
export type ResultKind = 'theft' | 'disco' | 'high' | 'meter' | 'need2' | 'improved' | 'normal';
export const RESULT: Record<ResultKind, { label: string; bg: string; ink: string; action: boolean; order: number }> = {
  theft: { label: 'CP theft — remove illegal load', bg: '#fdecec', ink: '#a32d2d', action: true, order: 0 },
  disco: { label: 'Bill higher than meter — DISCO', bg: '#fdf1e3', ink: '#9a5b00', action: true, order: 1 },
  high: { label: 'Above HQ — find the extra load', bg: '#fdeef3', ink: '#9b2459', action: true, order: 2 },
  meter: { label: 'Reading problem — recheck meter', bg: '#eef0fb', ink: '#3b3f8f', action: true, order: 3 },
  need2: { label: 'One visit only — 2nd visit needed', bg: '#f3ecfb', ink: '#5b3aa0', action: true, order: 4 },
  improved: { label: 'Improved after visit — monitor', bg: '#e8f3fd', ink: '#185fa5', action: false, order: 5 },
  normal: { label: 'Normal — within HQ', bg: '#e7f6ef', ink: '#0f6e56', action: false, order: 6 },
};
const SHORT: Record<ResultKind, string> = {
  theft: 'Remove illegal connection · re-visit in 7 days', disco: 'Raise bill correction with DISCO', high: 'Find extra load · re-visit with security',
  meter: 'Recheck register photo / MF', need2: 'Visit again (1–7 days later)', improved: 'One more visit before next bill', normal: 'No action · confirm next bill',
};
type Result = { kind: ResultKind; why: string; action: string; nextBill: number | null; hqMonth: number | null; latestPct: number | null; forecast: string | null; forecastHigh: boolean; perDay: number | null; hqDay: number | null; span: string };

export function judge(r: VisitRow, analysed: { v: Visit; used: number | null; hours: number | null; perDay: number | null; vsHq: number | null }[], cycles: ReconCycle[], reads: ReconReading[]): Result {
  const hqDay = r.hq ? r.hq / 30 : null, hqMonth = r.hq ?? null;
  const valid = analysed.filter(x => x.perDay != null && x.perDay >= 0 && (x.hours ?? 0) >= 12);
  const latest = valid[valid.length - 1] || null;
  const last = analysed[analysed.length - 1];
  const theftNow = !!last?.v.cp_theft_observed;
  const theftDay = theftNow ? day(last.v.reading_at) : null;
  const lastNeg = analysed.slice(-2).some(x => x.used != null && x.used < 0);
  const nextBill = latest?.perDay != null ? latest.perDay * 30 : null;
  const latestPct = latest?.vsHq ?? null;
  // Latest bill compared with the metered rate
  const bills = cycles.filter(c => String(c.site_id) === String(r.site.id) && c.last_billed_kwh != null && c.reading_date).sort((a, b) => Date.parse(b.reading_date!) - Date.parse(a.reading_date!));
  const bill = bills[0] || null, billed = bill ? Number(bill.last_billed_kwh) : null;
  // App forecast vs actual bill (latest comparison, if a new bill came after visits)
  let forecast: string | null = null, forecastHigh = false, forecastDisco = false;
  try {
    const cmp = compareBills(r, cycles, reads);
    const c = cmp[cmp.length - 1];
    if (c && c.pct != null) {
      const main = c.causes.find(x => x.kind !== 'info') || c.causes[0];
      forecast = `${c.next.billing_month.slice(0, 7)} bill: forecast ${n0(c.forecast)} kWh, billed ${n0(c.billed ?? c.metered)} kWh (${c.pct > 0 ? '+' : ''}${(100 * c.pct).toFixed(0)}%)${main ? ' — ' + main.text : ''}`;
      forecastHigh = c.verdict === 'high';
      forecastDisco = c.causes.some(x => x.kind === 'disco' || x.kind === 'reading');
    }
  } catch { /* comparison unavailable */ }
  const rateTxt = latest ? `${n0(latest.perDay)} kWh/day over ${latest.hours! >= 48 ? (latest.hours! / 24).toFixed(1) + ' days' : latest.hours!.toFixed(0) + ' h'} (to ${day(latest.v.reading_at)})` : '';
  const hqTxt = hqDay ? ` vs HQ ${n0(hqDay)} kWh/day` : ' (no HQ set)';
  const pctTxt = latestPct != null ? ` = ${latestPct > 0 ? '+' : ''}${(100 * latestPct).toFixed(0)}%` : '';
  const base = { nextBill, hqMonth, latestPct, forecast, forecastHigh, perDay: latest?.perDay ?? null, hqDay, span: latest ? `${latest.hours! >= 48 ? (latest.hours! / 24).toFixed(1) + ' days' : latest.hours!.toFixed(0) + ' h'} to ${day(latest.v.reading_at)}` : '' };

  if (lastNeg) return { ...base, nextBill: null, kind: 'meter', why: 'The total register is LOWER than the previous visit — a misread, wrong photo, meter change or MF issue.', action: 'Recheck the register photo; if correct, record a meter change / MF and take a fresh reading.' };
  if (latest && latest.perDay! > 1440) return { ...base, nextBill: null, kind: 'meter', why: `Measured ${n0(latest.perDay)} kWh/day (${n0(latest.perDay! / 24)} kWh/h) is not possible for a site — wrong register, misread digit or wrong MF (×${r.mf}).`, action: 'Recheck the register photos and the MF on the bill; correct the reading, then take a fresh reading.' };
  if (!latest) return { ...base, kind: 'need2', why: analysed.length === 1 ? 'Only one visit — usage cannot be measured from a single reading.' : 'Visits are too close together (under 12 h) to measure usage.', action: 'Visit again at least 1 day later (ideally 7 days) and capture all three registers.' };
  if (theftNow && (latestPct == null || latestPct > 0.1)) return { ...base, kind: 'theft', why: `CP theft marked "Yes" on ${theftDay}; usage ${rateTxt}${hqTxt}${pctTxt}.`, action: 'Remove the illegal connection with the CO and security supervisor, photograph the meter before/after, then re-visit in 7 days — usage must fall to HQ.' };
  if (forecastDisco || (billed != null && latest.perDay != null && (latest.hours ?? 0) >= 72 && billed > latest.perDay * 30 * 1.15 && billed - latest.perDay * 30 >= 300)) return { ...base, kind: 'disco', why: forecastDisco ? 'The DISCO bill is higher than the units the meter actually advanced.' : `Last bill ${n0(billed)} kWh is above the metered usage of ~${n0(latest.perDay! * 30)} kWh/month (${rateTxt}).`, action: 'Raise a billing correction with the DISCO (detection / estimated units / adjustment) with our visit readings and photos as proof.' };
  if (latestPct != null && latestPct > 0.1) return { ...base, kind: 'high', why: `Usage ${rateTxt}${hqTxt}${pctTxt}; no CP theft marked.`, action: 'Check for extra load (ACs, new equipment, tenant), DG/CP changeover and hidden wiring. If no reason, treat as suspected theft and re-visit with the security supervisor.' };
  const earlierHigh = valid.slice(0, -1).some(x => (x.vsHq ?? 0) > 0.1);
  if (earlierHigh) return { ...base, kind: 'improved', why: `Usage was above HQ earlier and is now ${rateTxt}${hqTxt}${pctTxt}.`, action: 'Keep monitoring: one more visit before the next bill to confirm the next bill comes at HQ.' };
  return { ...base, kind: 'normal', why: `Usage ${rateTxt}${hqTxt}${pctTxt}.`, action: theftNow ? 'Theft marked but usage is within HQ — confirm the connection is removed.' : 'No action — confirm with the next DISCO bill.' };
}

type SiteVisits = {
  r: VisitRow; visits: { v: Visit; used: number | null; hours: number | null; perDay: number | null; vsHq: number | null; bill: ReconCycle | null; afterBillDays: number | null }[];
  all: number; months: [string, number][]; last: number; bill: ReconCycle | null; beforeBill: number; afterBill: number; res: Result;
};

export default function AllVisits({ rows, readings, cycles, onEvidence, regionName }: {
  rows: VisitRow[]; readings: ReconReading[]; cycles: ReconCycle[]; onEvidence?: (siteId: string) => void; regionName: string;
}) {
  const [month, setMonth] = useState('all');
  const [repeatOnly, setRepeatOnly] = useState(false);
  const [shown, setShown] = useState(40);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [result, setResult] = useState<'all' | 'action' | ResultKind>('all');

  // Every real field visit (synthetic bill rows excluded), oldest first per site.
  const bySite = useMemo(() => {
    const m = new Map<string, Visit[]>();
    for (const r of readings) { if (String(r.id).startsWith('bill-')) continue; const a = m.get(String(r.site_id)) || []; a.push(r as Visit); m.set(String(r.site_id), a); }
    for (const a of m.values()) a.sort((x, y) => Date.parse(x.reading_at) - Date.parse(y.reading_at));
    return m;
  }, [readings]);
  const billsBySite = useMemo(() => {
    const m = new Map<string, ReconCycle[]>();
    for (const c of cycles) { if (!c.reading_date) continue; const a = m.get(String(c.site_id)) || []; a.push(c); m.set(String(c.site_id), a); }
    for (const a of m.values()) a.sort((x, y) => Date.parse(x.reading_date!) - Date.parse(y.reading_date!));
    return m;
  }, [cycles]);

  const months = useMemo(() => {
    const ids = new Set(rows.map(r => String(r.site.id))), s = new Set<string>();
    for (const [id, vs] of bySite) if (ids.has(id)) for (const v of vs) s.add(monthKey(v.reading_at));
    return [...s].sort().reverse();
  }, [rows, bySite]);

  const list: SiteVisits[] = useMemo(() => {
    const out: SiteVisits[] = [];
    for (const r of rows) {
      const allV = bySite.get(String(r.site.id)) || [];
      if (!allV.length) continue;
      const bills = billsBySite.get(String(r.site.id)) || [];
      const analysed = allV.map((v, i) => {
        const prev = i > 0 ? allV[i - 1] : null;
        const hours = prev ? (Date.parse(v.reading_at) - Date.parse(prev.reading_at)) / H : null;
        const used = prev && v.total_register != null && prev.total_register != null ? (Number(v.total_register) - Number(prev.total_register)) * r.mf : null;
        const perDay = used != null && hours && hours > 0 ? used / hours * 24 : null;
        const vsHq = perDay != null && r.hq ? perDay / (r.hq / 30) - 1 : null;
        const bill = [...bills].reverse().find(b => Date.parse(b.reading_date!) <= Date.parse(v.reading_at)) || null;
        const afterBillDays = bill ? (Date.parse(v.reading_at) - Date.parse(bill.reading_date!)) / (24 * H) : null;
        return { v, used, hours, perDay, vsHq, bill, afterBillDays };
      });
      const inWindow = month === 'all' ? analysed : analysed.filter(x => monthKey(x.v.reading_at) === month);
      if (!inWindow.length) continue;
      const mc = new Map<string, number>(); for (const v of allV) { const k = monthKey(v.reading_at); mc.set(k, (mc.get(k) || 0) + 1); }
      const bill = [...bills].reverse().find(b => b.baseline_total != null) || bills[bills.length - 1] || null;
      const billAt = bill ? Date.parse(bill.reading_date!) : null;
      out.push({
        r, visits: inWindow, all: allV.length, months: [...mc.entries()].sort((a, b) => a[0].localeCompare(b[0])),
        last: Date.parse(allV[allV.length - 1].reading_at), bill,
        beforeBill: billAt == null ? 0 : allV.filter(v => Date.parse(v.reading_at) < billAt).length,
        afterBill: billAt == null ? allV.length : allV.filter(v => Date.parse(v.reading_at) >= billAt).length,
        res: judge(r, analysed, bills, allV),
      });
    }
    return out.filter(s => !repeatOnly || s.visits.length > 1)
      .sort((a, b) => b.visits.length - a.visits.length || b.all - a.all || b.last - a.last);
  }, [rows, bySite, billsBySite, month, repeatOnly]);

  const shownList = list.filter(s => result === 'all' || (result === 'action' ? RESULT[s.res.kind].action : s.res.kind === result));
  const nowKey = monthKey(new Date().toISOString());
  const prevKey = (() => { const d = new Date(nowKey + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); })();
  const totalVisits = list.reduce((s, x) => s + x.visits.length, 0);
  const repeat = list.filter(x => x.visits.length > 1).length;
  const bothMonths = list.filter(x => x.months.some(m => m[0] === nowKey) && x.months.some(m => m[0] === prevKey)).length;
  const noNewBill = list.filter(x => !x.bill || x.afterBill === 0 || (x.bill && Date.parse(x.bill.reading_date!) < x.last - 35 * 24 * H)).length;
  const kpis = [
    { label: 'VISITS RECORDED', value: n0(totalVisits), sub: month === 'all' ? 'all months' : monthLabel(month), c: ['#e8f3fd', '#185fa5'] },
    { label: 'SITES VISITED', value: n0(list.length), sub: `of ${n0(rows.length)} sites`, c: ['#e7f6ef', '#0f6e56'] },
    { label: 'VISITED 2+ TIMES', value: n0(repeat), sub: list.length ? `${Math.round(100 * repeat / list.length)}% of visited sites` : '—', c: ['#f3ecfb', '#5b3aa0'] },
    { label: `${monthLabel(prevKey).toUpperCase()} & ${monthLabel(nowKey).toUpperCase()}`, value: n0(bothMonths), sub: 'sites visited in both months', c: ['#fdf1e3', '#9a5b00'] },
    { label: 'BILL OLD OR MISSING', value: n0(noNewBill), sub: 'visits still counted — rate from visit to visit', c: ['#fdecec', '#a32d2d'] },
  ];
  const rc = (k: ResultKind) => list.filter(s => s.res.kind === k).length;
  const needAction = list.filter(s => RESULT[s.res.kind].action).length;
  const excess = list.reduce((t, s) => t + (['theft', 'disco', 'high'].includes(s.res.kind) && s.res.nextBill != null && s.res.hqMonth ? Math.max(0, s.res.nextBill - s.res.hqMonth) : 0), 0);

  function exportCsv() {
    const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ['Site', 'Sub-region', 'Grid', 'CO', 'Supervisor', 'Visits (all)', 'Visit no.', 'Visit date & time (PKT)', 'Visited by', 'Mobile', 'Total register', 'Peak', 'Off-peak', 'MF', 'kWh since previous visit', 'Hours since previous visit', 'kWh per day', 'HQ kWh per day', 'vs HQ %', 'Follows bill month', 'Bill read on', 'Days after bill', 'CP theft', 'Source', 'Result', 'Why', 'Action for normal billing', 'Next bill if unchanged kWh', 'HQ kWh', 'Forecast vs actual'];
    const lines = [head.join(',')];
    for (const s of shownList) s.visits.forEach((x, i) => lines.push([
      s.r.site.site_code, s.r.site.sub_region, s.r.site.grid, s.r.co, s.r.site.security_supervisor || '-', s.all, i + 1, stamp(x.v.reading_at), x.v.submitter_name, x.v.submitter_mobile,
      x.v.total_register, x.v.peak, x.v.off_peak, s.r.mf, x.used == null ? '' : Math.round(x.used), x.hours == null ? '' : x.hours.toFixed(1),
      x.perDay == null ? '' : x.perDay.toFixed(1), s.r.hq ? (s.r.hq / 30).toFixed(1) : '', x.vsHq == null ? '' : (100 * x.vsHq).toFixed(1),
      x.bill ? x.bill.billing_month.slice(0, 7) : 'before first bill', x.bill ? stamp(x.bill.reading_date!) : '', x.afterBillDays == null ? '' : x.afterBillDays.toFixed(1),
      x.v.cp_theft_observed == null ? '' : x.v.cp_theft_observed ? 'Yes' : 'No', x.v.submission_source || '',
      RESULT[s.res.kind].label, s.res.why, s.res.action, s.res.nextBill == null ? '' : Math.round(s.res.nextBill), s.res.hqMonth ?? '', s.res.forecast || '',
    ].map(esc).join(',')));
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv' }));
    a.download = `MeterGuard_All_Visits_${regionName}_${month}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  return <div className="av">
    <style>{`.av{display:grid;gap:12px}.av .av-tools{display:flex;gap:10px;flex-wrap:wrap;align-items:end}.av .av-tools label{display:grid;gap:4px;font-size:11px;font-weight:700;color:#33504a}
.av .av-tools select{min-height:38px;padding:6px 10px;border-radius:9px;border:1px solid #cfe0db}.av .av-tools .chk{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;min-height:38px}
.av .av-kpis{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px}.av .av-act{cursor:pointer;border:2px solid #a32d2d !important;text-align:left;font:inherit}.av .av-act.on{box-shadow:0 0 0 3px #f3b9b9}
.av .av-sec{display:flex;align-items:baseline;gap:10px;margin-top:4px}.av .av-sec h4{margin:0;font-size:13px;letter-spacing:.06em;color:#0f3d33}.av .av-sec small{color:#55707a;font-size:12px}
.av .av-rk{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:10px}.av .av-rk button{text-align:left;font:inherit;cursor:pointer;border:1px solid transparent;border-left:6px solid;border-radius:14px;padding:11px 13px;display:grid;gap:3px;transition:transform .1s}
.av .av-rk button:hover{transform:translateY(-1px)}.av .av-rk button.on{box-shadow:0 0 0 3px #10231f22;border-color:#10231f55}.av .av-rk span{font-size:10.5px;font-weight:800;letter-spacing:.05em}.av .av-rk b{font-size:28px;color:#10231f;font-variant-numeric:tabular-nums;line-height:1.1}.av .av-rk small{font-size:11.5px;color:#40585a;line-height:1.35}
.av .av-tiles{display:grid;grid-template-columns:1.15fr .9fr .9fr 1.25fr;gap:10px;padding:12px 14px;border-top:1px solid #e3ece9;background:#fbfdfc}.av .av-tile{border-radius:12px;padding:10px 12px;display:grid;gap:3px;align-content:start;border:1px solid #e3ece9;background:#fff}
.av .av-tile span{font-size:10.5px;font-weight:800;letter-spacing:.05em;color:#55707a}.av .av-tile b{font-size:20px;color:#10231f;font-variant-numeric:tabular-nums;line-height:1.2}.av .av-tile b.t{font-size:15px}.av .av-tile small{font-size:11.5px;color:#40585a;line-height:1.35}
.av .av-fc{margin:0 14px 12px;border-radius:10px;padding:8px 11px;font-size:12.5px;background:#f2f6fb;border-left:4px solid #185fa5}@media(max-width:1000px){.av .av-tiles{grid-template-columns:1fr 1fr}}.av .av-kpis>div{border-radius:14px;padding:12px 14px;display:grid;gap:3px}.av .av-kpis span{font-size:11px;font-weight:800;letter-spacing:.04em}.av .av-kpis b{font-size:26px;color:#10231f;font-variant-numeric:tabular-nums}.av .av-kpis small{font-size:12px;color:#40585a}
.av .av-card{border:1px solid #d8e7e2;border-radius:14px;background:#fff;overflow:hidden}.av .av-card header{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:12px 14px;background:#f5faf8;cursor:pointer}
.av .av-card header b.site{font-size:18px}.av .av-badge{background:#0f6e56;color:#fff;border-radius:20px;padding:3px 10px;font-size:12px;font-weight:800}.av .av-badge.many{background:#5b3aa0}
.av .av-chip{background:#eef3f2;border-radius:16px;padding:3px 9px;font-size:12px;color:#33504a}.av .av-chip.bill{background:#e8f3fd;color:#185fa5}.av .av-chip.old{background:#fdecec;color:#a32d2d}
.av .av-card header .grow{flex:1}.av .av-card table{width:100%;border-collapse:collapse;font-size:12.5px}.av .av-card th{background:#fafcfb;text-align:left;font-size:11px;color:#55707a;padding:7px 9px;border-top:1px solid #e3ece9;white-space:nowrap}
.av .av-card td{padding:7px 9px;border-top:1px solid #eef3f1;font-variant-numeric:tabular-nums;white-space:nowrap}.av .up{color:#a32d2d;font-weight:700}.av .ok{color:#0f6e56;font-weight:700}
.av .av-wrap{overflow-x:auto}@media(max-width:900px){.av .av-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}`}</style>
    <div className="av-tools">
      <label>MONTH<select value={month} onChange={e => { setMonth(e.target.value); setShown(40); }}><option value="all">All months</option>{months.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}</select></label>
      <label className="chk"><input type="checkbox" checked={repeatOnly} onChange={e => setRepeatOnly(e.target.checked)} /> Visited 2+ times only</label>
      <button type="button" className="recon-export" onClick={exportCsv}>Export all visits</button>
    </div>
    <div className="av-kpis">{kpis.map(k => <div key={k.label} style={{ background: k.c[0] }}><span style={{ color: k.c[1] }}>{k.label}</span><b>{k.value}</b><small>{k.sub}</small></div>)}
      <button type="button" className={'av-act' + (result === 'action' ? ' on' : '')} style={{ background: '#fff5f5', borderRadius: 14, padding: '12px 14px', display: 'grid', gap: 3 }} onClick={() => setResult(result === 'action' ? 'all' : 'action')}>
        <span style={{ color: '#a32d2d', fontSize: 11, fontWeight: 800, letterSpacing: '.04em' }}>ACTION FOR NORMAL BILLING</span><b style={{ fontSize: 26, color: '#10231f' }}>{n0(needAction)}</b>
        <small style={{ fontSize: 12, color: '#40585a' }}>theft {rc('theft')} · DISCO {rc('disco')} · above HQ {rc('high')} · 2nd visit {rc('need2')}{rc('meter') ? ` · reading ${rc('meter')}` : ''}{excess ? ` · ~${n0(excess)} kWh/month above HQ to recover` : ''}</small>
      </button></div>
    <div className="av-sec"><h4>RESULT OF VISITS</h4><small>what the visits found at each site · click a card to list those sites</small></div>
    <div className="av-rk">
      <button type="button" className={result === 'all' ? 'on' : ''} style={{ background: '#f4f7f6', borderLeftColor: '#0f3d33' }} onClick={() => setResult('all')}><span style={{ color: '#0f3d33' }}>ALL VISITED SITES</span><b>{n0(list.length)}</b><small>{n0(list.length - needAction)} normal / improved</small></button>
      {(Object.keys(RESULT) as ResultKind[]).sort((a, b) => RESULT[a].order - RESULT[b].order).map(k => {
        const items = list.filter(s => s.res.kind === k), over = !['theft', 'disco', 'high'].includes(k) ? 0 : items.reduce((t, s) => t + (s.res.nextBill != null && s.res.hqMonth ? Math.max(0, s.res.nextBill - s.res.hqMonth) : 0), 0);
        return <button type="button" key={k} className={result === k ? 'on' : ''} disabled={!items.length} style={{ background: RESULT[k].bg, borderLeftColor: RESULT[k].ink, opacity: items.length ? 1 : .5 }} onClick={() => setResult(result === k ? 'all' : k)}>
          <span style={{ color: RESULT[k].ink }}>{RESULT[k].label.split(' — ')[0].toUpperCase()}</span><b>{n0(items.length)}</b>
          <small>{SHORT[k]}{over >= 1 ? <><br /><b style={{ fontSize: 12, color: RESULT[k].ink }}>~{n0(over)} kWh/month above HQ</b></> : null}</small></button>;
      })}
    </div>
    {!list.length && <p>No field visits recorded{month === 'all' ? '' : ' in ' + monthLabel(month)} for this selection.</p>}
    {shownList.slice(0, shown).map(s => {
      const id = String(s.r.site.id), isOpen = open[id] ?? s === shownList[0], R = RESULT[s.res.kind];
      const billOld = s.bill && s.bill.reading_date && Date.parse(s.bill.reading_date) < s.last - 35 * 24 * H;
      return <article key={id} className="av-card">
        <header onClick={() => setOpen(o => ({ ...o, [id]: !isOpen }))}>
          <b className="site">Site {s.r.site.site_code}</b>
          <span className={'av-badge' + (s.visits.length > 2 ? ' many' : '')}>{s.visits.length} visit{s.visits.length === 1 ? '' : 's'}{month !== 'all' && s.all !== s.visits.length ? ` (${s.all} in all)` : ''}</span>
          <span>{s.r.site.grid || '—'} · <b>CO</b> {s.r.co} · <b>Supervisor</b> {s.r.site.security_supervisor || '-'}</span>
          {s.months.map(([m, n]) => <span key={m} className="av-chip">{monthLabel(m)} ×{n}</span>)}
          <span className={'av-chip ' + (s.bill ? (billOld ? 'old' : 'bill') : 'old')}>{s.bill ? `Bill ${monthLabel(s.bill.billing_month.slice(0, 7))} read ${day(s.bill.reading_date!)}${billOld ? ' — old' : ''} · ${s.afterBill} visit${s.afterBill === 1 ? '' : 's'} after${s.beforeBill ? `, ${s.beforeBill} before` : ''}` : 'No bill in MeterGuard — visits compared with each other'}</span>
          <span className="grow" />
          <span style={{ fontSize: 12, color: '#55707a' }}>Last visit {day(new Date(s.last).toISOString())}</span>
          {onEvidence && <button type="button" className="recon-evidence" onClick={e => { e.stopPropagation(); onEvidence(id); }}>View evidence</button>}
        </header>
        <div className="av-tiles">
          <div className="av-tile" style={{ background: R.bg, borderColor: R.ink + '44', borderLeft: `5px solid ${R.ink}` }}><span style={{ color: R.ink }}>RESULT OF VISITS</span><b className="t" style={{ color: R.ink }}>{R.label.split(' — ')[0]}</b><small>{s.res.why}</small></div>
          <div className="av-tile"><span>USAGE vs HQ (per day)</span><b>{s.res.perDay == null ? '—' : n0(s.res.perDay)}<small style={{ fontSize: 13 }}> / {s.res.hqDay ? n0(s.res.hqDay) : '—'} kWh</small></b>
            {s.res.latestPct != null ? <small className={s.res.latestPct > 0.1 ? 'up' : 'ok'} style={{ fontSize: 14 }}>{s.res.latestPct > 0 ? '+' : ''}{(100 * s.res.latestPct).toFixed(0)}% vs HQ</small> : <small>needs 2 visits</small>}<small>{s.res.span}</small></div>
          <div className="av-tile"><span>NEXT BILL IF UNCHANGED</span><b>{s.res.nextBill == null ? '—' : '~' + n0(s.res.nextBill)}<small style={{ fontSize: 13 }}> kWh</small></b><small>HQ {s.res.hqMonth ? n0(s.res.hqMonth) + ' kWh' : 'not set'}</small>
            {s.res.nextBill != null && s.res.hqMonth ? <small className={s.res.nextBill > s.res.hqMonth * 1.1 ? 'up' : 'ok'} style={{ fontSize: 13 }}>{s.res.nextBill > s.res.hqMonth ? `${n0(s.res.nextBill - s.res.hqMonth)} kWh above HQ` : 'within HQ'}</small> : null}</div>
          <div className="av-tile" style={{ borderLeft: `5px solid ${R.action ? '#a32d2d' : '#0f6e56'}` }}><span>ACTION FOR NORMAL BILLING</span><b className="t">{SHORT[s.res.kind]}</b><small>{s.res.action}</small></div>
        </div>
        {s.res.forecast && <div className="av-fc" style={{ background: s.res.forecastHigh ? '#fdf1f1' : undefined, borderLeftColor: s.res.forecastHigh ? '#a32d2d' : undefined }}><b>App forecast vs actual bill · </b>{s.res.forecast}</div>}
        {isOpen && <div className="av-wrap"><table>
          <thead><tr><th>#</th><th>Visit (PKT)</th><th>Visited by</th><th>Total</th><th>Peak</th><th>Off-peak</th><th>kWh since prev. (×{n2(s.r.mf)})</th><th>Hours</th><th>kWh/day</th><th>vs HQ/day</th><th>Follows bill</th><th>CP theft</th></tr></thead>
          <tbody>{s.visits.map((x, i) => <tr key={x.v.id}>
            <td>{s.all === s.visits.length ? i + 1 : '·'}</td>
            <td>{stamp(x.v.reading_at)}</td>
            <td>{x.v.submitter_name || '—'}{x.v.submission_source === 'office' ? ' (office)' : ''}</td>
            <td><b>{n2(x.v.total_register)}</b></td><td>{n2(x.v.peak)}</td><td>{n2(x.v.off_peak)}</td>
            <td>{x.used == null ? (x === s.visits[0] && s.all === s.visits.length ? 'first visit' : '—') : x.used < 0 ? <span className="up">{n0(x.used)} (register lower)</span> : n0(x.used)}</td>
            <td>{x.hours == null ? '—' : x.hours >= 48 ? (x.hours / 24).toFixed(1) + ' d' : x.hours.toFixed(1) + ' h'}</td>
            <td>{x.perDay == null || x.perDay < 0 ? '—' : n0(x.perDay)}</td>
            <td>{x.vsHq == null || x.perDay! < 0 ? '—' : <span className={x.vsHq > 0.1 ? 'up' : 'ok'}>{x.vsHq > 0 ? '+' : ''}{(100 * x.vsHq).toFixed(0)}%</span>}</td>
            <td>{x.bill ? `${monthLabel(x.bill.billing_month.slice(0, 7))} (+${x.afterBillDays!.toFixed(0)} d)` : 'before first bill'}</td>
            <td>{x.v.cp_theft_observed == null ? '—' : x.v.cp_theft_observed ? <span className="up">Yes</span> : 'No'}</td>
          </tr>)}</tbody>
        </table></div>}
      </article>;
    })}
    {shownList.length > shown && <button type="button" className="recon-export" onClick={() => setShown(n => n + 40)}>Show more sites ({shownList.length - shown} left)</button>}
  </div>;
}

// Same result as the All visits card, for one site — used by Grid analysis.
export function siteVisitResult(r: VisitRow, visits: ReconReading[], bills: ReconCycle[]) {
  const vs = visits.filter(v => !String(v.id).startsWith('bill-')).sort((a, b) => Date.parse(a.reading_at) - Date.parse(b.reading_at)) as Visit[];
  if (!vs.length) return null;
  const analysed = vs.map((v, i) => {
    const prev = i > 0 ? vs[i - 1] : null;
    const hours = prev ? (Date.parse(v.reading_at) - Date.parse(prev.reading_at)) / H : null;
    const used = prev && v.total_register != null && prev.total_register != null ? (Number(v.total_register) - Number(prev.total_register)) * r.mf : null;
    const perDay = used != null && hours && hours > 0 ? used / hours * 24 : null;
    const vsHq = perDay != null && r.hq ? perDay / (r.hq / 30) - 1 : null;
    return { v, used, hours, perDay, vsHq };
  });
  return judge(r, analysed, bills.filter(b => b.reading_date), vs);
}
