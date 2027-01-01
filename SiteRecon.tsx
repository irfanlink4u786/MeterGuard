import { useEffect, useMemo, useState } from 'react';
import AllVisits from './AllVisits';
import NeverVisited from './NeverVisited';
import ForecastActual from './ForecastActual';
import PerformanceCard from './PerformanceCard';
import { ANSWER, PERF, evaluate, unitsChange, type Perf, type PerfAction } from './performance';
import type { SupabaseClient } from '@supabase/supabase-js';
import { dayIn, monthBefore, nextOnDay, useReadingDays, type ReadingDay } from './readingDates';

// Site-wise bill reconciliation, shared by every sub-region (C1–C6): one component, so a change here applies to all.
// Cycle: last DISCO bill reading (R0) -> 1st field visit -> 2nd field visit -> next bill.
// Expected next bill = units used since R0 x MF + latest rate x hours left to the next bill.
// Without a bill, any noted field reading is the starting point: the rate between noted readings is projected to the
// site's predicted DISCO reading date, and the monthly bill = rate x hours between two DISCO reading dates.

export type ReconSite = { id: string; site_code: string; grid: string | null; sub_region: string | null; cluster_owner: string | null; monthly_limit: number | null; security_supervisor?: string | null; guard_name?: string | null };
export type ReconReading = { id: string; site_id: string; reading_at: string; total_register: number | null; peak?: number | null; off_peak?: number | null; total_photo_path?: string | null; peak_photo_path?: string | null; off_peak_photo_path?: string | null; submitter_name?: string | null; submitter_mobile?: string | null };
export type ReconCycle = { id: string; site_id: string; billing_month: string; reading_date: string | null; next_reading_date?: string | null; baseline_total: number | null; baseline_peak: number | null; baseline_offpeak: number | null; multiplier: number; last_billed_kwh: number | null; bill_pdf_path: string | null };
type Master = { site_id: string; cluster_owner?: string | null; ms_gtl?: string | null };

const TOL = 1.10, DISCO_MIN_KWH = 300, PKR_PER_KWH = 55, H = 3600000;
type Tone = 'ok' | 'watch' | 'high' | 'disco' | 'wait';
const TONE: Record<Tone, { bg: string; ink: string; edge: string; head: string }> = {
  ok: { bg: '#e3f4e9', ink: '#0f5c31', edge: '#bfe3cc', head: '#1d8a4c' },
  watch: { bg: '#fff0d6', ink: '#7a4300', edge: '#f3d29c', head: '#b36b00' },
  high: { bg: '#fde3e8', ink: '#8f0f28', edge: '#f2b8c4', head: '#c8203f' },
  disco: { bg: '#e3ebfc', ink: '#173f86', edge: '#bccdf2', head: '#2f66c9' },
  wait: { bg: '#eceeed', ink: '#33403a', edge: '#d3d9d6', head: '#6b7770' },
};
const FILTERS: { key: string; label: string; tone: Tone; test: (r: Row) => boolean }[] = [
  { key: 'all', label: 'All sites', tone: 'wait', test: () => true },
  { key: 'high', label: 'Above HQ / RMS', tone: 'high', test: r => r.tone === 'high' },
  { key: 'disco', label: 'Bill higher than meter', tone: 'disco', test: r => r.tone === 'disco' },
  { key: 'watch', label: 'Watch', tone: 'watch', test: r => r.tone === 'watch' },
  { key: 'ok', label: 'On track', tone: 'ok', test: r => r.tone === 'ok' },
  { key: 'visit', label: 'Awaiting visit', tone: 'wait', test: r => r.tone === 'wait' && r.hasBill },
  { key: 'nobill', label: 'No bill uploaded', tone: 'wait', test: r => !r.hasBill },
];

const n0 = (v: number) => Math.round(v).toLocaleString('en-PK');
const n2 = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short' });
const stamp = (iso: string) => new Date(iso).toLocaleString('en-PK', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
const pct = (a: number, b: number) => { const p = Math.round((a / b - 1) * 1000) / 10; return (p > 0 ? '+' : '') + p + '%'; };

type Step = { label: string; date: string; big: string; line1: string; line2: string; done: boolean; ink?: string };
type Cmp = { label: string; value: number; pct: string; ink: string };
type Row = {
  site: ReconSite; co: string; gtl: string; hasBill: boolean; cycle: ReconCycle | null; mf: number;
  r0At: number | null; r0: number | null; v1: ReconReading | null; v2: ReconReading | null; nextAt: number | null; nextEstimated: boolean;
  usedSoFar: number | null; rate: number | null; rateBasis: string; hoursLeft: number | null; expected: number | null; expectedReading: number | null;
  hq: number | null; rmsHour: number | null; lastBilled: number | null; lastDiscoAt?: number | null; monthReadAt?: number | null; status: string; tone: Tone; steps: Step[]; cmp: Cmp[]; note: string; sort: number;
  start: ReconReading | null; stale: boolean;
};

/** Performance card figures: only once the 2nd visit is done. */
export function performanceOf(r: Row, actions: PerfAction[] | null): Perf | null {
  if (!r.v1 || !r.v2) return null;
  const num = (v: number | null | undefined) => v == null ? null : Number(v);
  const point = (v: ReconReading) => ({ at: Date.parse(v.reading_at), total: Number(v.total_register), peak: num(v.peak) });
  const start = r.r0At != null && r.r0 != null ? { at: r.r0At, total: r.r0, peak: num(r.cycle?.baseline_peak) } : r.start ? point(r.start) : null;
  const baselineDoubt = r.stale ? 'The starting bill is reference only, so the "before" rate is approximate.'
    : r.hasBill && r.lastBilled === 0 ? 'The last bill shows 0 units, so its reading may be old and the "before" rate too high.' : null;
  return evaluate({ start, v1: point(r.v1), v2: point(r.v2), mf: r.mf, hqHour: r.hq != null ? r.hq / 720 : null, rmsHour: r.rmsHour, baselineDoubt, actions });
}

export function build(site: ReconSite, reads: ReconReading[], cycle: ReconCycle | null, rmsHour: number | null, m: Master | undefined, now: number, rd: ReadingDay | null): Row {
  const mf = Number(cycle?.multiplier) || 1;
  const hasBill = !!(cycle && cycle.reading_date && cycle.baseline_total != null);
  const r0At = hasBill ? Date.parse(cycle!.reading_date!) : null;
  const r0 = hasBill ? Number(cycle!.baseline_total) : null;
  const seen = new Set<string>();
  const field = reads.filter(r => r.total_register != null && (r0At == null || Date.parse(r.reading_at) > r0At)).sort((a, b) => Date.parse(a.reading_at) - Date.parse(b.reading_at) || a.id.localeCompare(b.id)).filter(r => { const key = Date.parse(r.reading_at) + ':' + Number(r.total_register); if (seen.has(key)) return false; seen.add(key); return true; });
  // Without a bill, the first field reading starts the cycle.
  const start = hasBill ? null : field[0] ?? null;
  const visits = hasBill ? field : field.slice(1);
  const v1 = visits[0] ?? null, v2 = visits.length > 1 ? visits[visits.length - 1] : null;
  const baseAt = r0At ?? (start ? Date.parse(start.reading_at) : null), base = r0 ?? (start ? Number(start.total_register) : null);
  const latest = v2 ?? v1 ?? (hasBill ? null : start);
  let nextAt = hasBill ? (cycle!.next_reading_date ? Date.parse(cycle!.next_reading_date) : r0At! + 720 * H) : null, prevAt: number | null = null;
  // No bill: the next DISCO reading is the site's reading day after its latest noted reading.
  if (!hasBill && rd && latest) { nextAt = nextOnDay(rd.day, Math.max(Date.parse(latest.reading_at), now - 2 * 24 * H)); prevAt = nextAt != null ? monthBefore(nextAt) : null; }
  // Old bill (its next reading date has already passed before the latest noted reading): the bill reading is just
  // another noted reading, and the forecast rolls forward to the next reading on the same day of the month.
  // Bill is a starting point only when its PDF is on file and it is not past its next reading date; otherwise reference only.
  const noPdf = hasBill && !cycle!.bill_pdf_path;
  // Rule: a bill starts the cycle only with its PDF on file and a 1st visit within 28 days; otherwise it is reference only
  // and the visits are taken in time order.
  const lateFirst = hasBill && v1 != null && Date.parse(v1.reading_at) - r0At! > 28 * 24 * H;
  const stale = hasBill && ((latest != null && nextAt != null && nextAt < Date.parse(latest.reading_at)) || (noPdf && latest != null) || lateFirst);
  if (stale) { const d = new Date(r0At! + 5 * H).getUTCDate(); nextAt = nextOnDay(rd?.day ?? d, Math.max(Date.parse(latest!.reading_at), now - 2 * 24 * H)); prevAt = nextAt != null ? monthBefore(nextAt) : null; }
  const nextEstimated = !hasBill || stale || !cycle!.next_reading_date;
  let rate: number | null = null, rateBasis = '', usedSoFar: number | null = null, invalid = false, invalidNote = '';
  if (latest && base != null && baseAt != null && (hasBill || latest !== start)) {
    usedSoFar = (Number(latest.total_register) - base) * mf;
    const fromAt = v2 ? Date.parse(v1!.reading_at) : baseAt, fromVal = v2 ? Number(v1!.total_register) : base;
    const hrs = (Date.parse(latest.reading_at) - fromAt) / H, used = (Number(latest.total_register) - fromVal) * mf;
    if (hrs > 0 && used >= 0 && usedSoFar >= 0) { rate = used / hrs; rateBasis = v2 ? 'rate between the two visits' : hasBill ? (stale ? 'average rate since the reference bill (needs a 2nd visit to confirm)' : 'rate since the bill') : 'rate since the first reading'; }
    else invalid = true;
    // Implausible jump (typo, wrong register or a skipped digit): a telecom site does not draw more than ~60 kWh/h,
    // nor 8x its own HQ / RMS / last-bill level. Such a reading is flagged instead of being projected.
    const typical = Math.max(site.monthly_limit ? Number(site.monthly_limit) / 720 : 0, rmsHour ?? 0, cycle?.last_billed_kwh ? Number(cycle.last_billed_kwh) / 720 : 0);
    if (rate != null && (rate > 60 || (typical > 0 && rate > typical * 8))) {
      invalid = true;
      invalidNote = `Reading jump not plausible: +${Math.round(used).toLocaleString('en-PK')} kWh in ${Math.round(hrs)} h = ${rate.toFixed(1)} kWh/h${typical > 0 ? ` (site normally ~${typical.toFixed(1)} kWh/h)` : ''}. Check the meter photo: likely a typo or a different register.`;
      rate = null;
    }
  }
  const hoursLeft = nextAt != null && latest ? Math.max(0, (nextAt - Date.parse(latest.reading_at)) / H) : null;
  const expected = rate == null ? null : hasBill && !stale ? usedSoFar! + rate * (hoursLeft ?? 0) : nextAt != null && prevAt != null ? rate * (nextAt - prevAt) / H : rate * 720;
  const expectedReading = expected == null ? null : r0 != null && !stale ? r0 + expected / mf
    : latest && nextAt != null ? Number(latest.total_register) + rate! * (nextAt - Date.parse(latest.reading_at)) / H / mf : null;
  const hq = site.monthly_limit != null && site.monthly_limit > 0 ? Number(site.monthly_limit) : null;
  const rms = rmsHour != null && rmsHour > 0 ? rmsHour * 720 : null;
  const lastBilled = hasBill && cycle!.last_billed_kwh != null ? Number(cycle!.last_billed_kwh) : null;

  let status = '', tone: Tone = 'wait', sort = 5, note = '';
  if (!hasBill && visits.length === 0 && !start) { status = 'No bill or visit yet'; sort = 7; note = 'Upload the latest bill to start the cycle.'; }
  else if (invalid) { status = 'Check reading'; tone = 'high'; sort = 0; note = invalidNote || 'A reading is lower than the one before it, or out of time order.'; }
  else if (!hasBill && rate == null) { status = '1 reading noted'; sort = 6; note = 'One more noted reading gives the rate: the forecast starts from any noted reading, no bill needed.'; }
  else if (hasBill && !v1) { status = 'Awaiting 1st visit'; sort = 4; note = 'A 1st visit is needed for a projection.'; }
  else if (expected != null) {
    if (!stale && lastBilled != null && lastBilled > expected * TOL && lastBilled - expected >= DISCO_MIN_KWH) { status = 'Bill higher than meter'; tone = 'disco'; sort = 1; note = `Last bill ${n0(lastBilled)} kWh is ${pct(lastBilled, expected)} above metered use: raise with the DISCO.`; }
    else if (rms != null && expected > rms * TOL) { status = 'Above RMS ' + pct(expected, rms); tone = 'high'; sort = 0; note = 'Check for CP supply taken by others, or request an HQ revision if the load has grown.'; }
    else if (hq != null && expected > hq * TOL) { status = 'Above HQ ' + pct(expected, hq); tone = 'high'; sort = 0; note = 'Metered use is above the HQ locked criteria: investigate or request a revision.'; }
    else if ((hq != null && expected > hq) || (rms != null && expected > rms)) { status = 'Watch'; tone = 'watch'; sort = 2; note = 'Within 10% above a criterion.'; }
    else if (hq == null && rms == null) { status = 'Criteria not set'; tone = 'wait'; sort = 3; note = 'No HQ or RMS criteria for this site yet.'; }
    else { status = 'On track'; tone = 'ok'; sort = 3; note = 'Within HQ and RMS criteria.'; }
  }

  const flagged = tone === 'high' || tone === 'disco' || tone === 'watch';
  const s1: Step = start && !hasBill
    ? { label: 'NOTED READING', date: day(start.reading_at), big: n2(Number(start.total_register)), line1: 'starting point', line2: 'no bill needed', done: true }
    : hasBill ? { label: stale ? 'LAST BILL · REFERENCE' : 'LAST BILL', date: day(cycle!.reading_date!), big: n2(r0!), line1: stale ? (noPdf ? 'no bill PDF — reference only' : lateFirst ? '1st visit after 28 days — reference' : 'old bill — reference only') : 'kWh on the bill' + (mf !== 1 ? ` · MF ${mf}` : ''), line2: lastBilled != null ? 'billed ' + n0(lastBilled) : 'bill reading', done: true, ink: stale ? '#8a4b00' : '#0b6851' }
    : { label: 'LAST BILL', date: '—', big: 'Upload', line1: 'no bill yet', line2: 'Bills page', done: false, ink: '#7a4300' };
  const visitStep = (label: string, v: ReconReading | null, prevAt: number | null, prevVal: number | null): Step => {
    if (!v) return { label, date: '', big: '', line1: '', line2: '', done: false };
    const hrs = prevAt != null ? (Date.parse(v.reading_at) - prevAt) / H : null, used = prevVal != null ? (Number(v.total_register) - prevVal) * mf : null;
    return { label, date: day(v.reading_at), big: n2(Number(v.total_register)), line1: used != null && hrs != null ? `+${n0(used)} kWh in ${n0(hrs)} h` : 'field reading', line2: used != null && hrs && hrs > 0 ? n2(used / hrs) + ' kWh/h' : '', done: true };
  };
  const s2 = v1 ? visitStep('1ST VISIT', v1, baseAt, base) : { label: '1ST VISIT', date: 'pending', big: 'Not done', line1: 'needed for a projection', line2: 'visit now', done: false, ink: '#b0122f' };
  const overdue = v1 && now - Date.parse(v1.reading_at) > 12 * 24 * H;
  // Once the bill date has passed, the 2nd visit is due before the next monthly reading instead.
  const billPassed = nextAt != null && day(new Date(nextAt).toISOString()) !== day(new Date(now).toISOString()) && nextAt < now;
  const visitBy = billPassed ? nextOnDay(rd?.day ?? new Date(nextAt! + 5 * H).getUTCDate(), now) : nextAt;
  const s3 = v2 ? visitStep('2ND VISIT', v2, Date.parse(v1!.reading_at), Number(v1!.total_register))
    : !v1 ? { label: '2ND VISIT', date: '—', big: '—', line1: 'after the 1st visit', line2: '', done: false }
    : flagged ? { label: '2ND VISIT', date: overdue ? 'overdue' : 'advised', big: overdue ? 'Visit now' : 'Advised', line1: billPassed ? `to confirm the rate · upload the ${day(new Date(nextAt!).toISOString())} bill` : 'to confirm the rate', line2: visitBy ? 'before ' + day(new Date(visitBy).toISOString()) : '', done: false, ink: overdue ? '#b0122f' : '#8a4b00' }
    : { label: '2ND VISIT', date: 'optional', big: 'Not needed', line1: tone === 'ok' ? 'on track after the 1st visit' : 'optional', line2: tone === 'ok' ? 'OK' : '', done: false, ink: '#0b6b34' };
  const daysLeft = nextAt != null ? Math.round((nextAt - now) / (24 * H)) : null;
  const s4: Step = nextAt == null ? { label: 'NEXT BILL', date: '—', big: '?', line1: hasBill ? 'needs the bill date' : 'reading day not known yet', line2: '', done: false, ink: '#0b6851' }
    : { label: 'NEXT BILL', date: day(new Date(nextAt).toISOString()) + (nextEstimated ? ' est.' : ''), big: expectedReading != null ? '≈ ' + n0(expectedReading) : '?', line1: expectedReading != null ? (hasBill ? 'expected meter reading' : 'projected from noted readings') : hasBill ? 'needs the 1st visit' : 'needs a 2nd noted reading', line2: daysLeft == null ? '' : daysLeft > 0 ? `in ${daysLeft} days` : daysLeft === 0 ? 'today' : `${-daysLeft} days ago`, done: false, ink: '#0b6851' };

  const cmp: Cmp[] = expected == null ? [] : ([['last bill', lastBilled], ['HQ', hq], ['RMS', rms]] as [string, number | null][]).filter(x => x[1]).map(([label, value]) => {
    const d = expected / value! - 1;
    return { label, value: value!, pct: pct(expected, value!), ink: d > 0.1 ? '#b0122f' : d > 0 ? '#9a5200' : d < -0.1 && label === 'last bill' ? '#1d4b9b' : '#0b6b34' };
  });
  return { site, co: m?.cluster_owner || site.cluster_owner || '—', gtl: m?.ms_gtl || '—', hasBill, cycle, mf, r0At, r0, v1, v2, nextAt, nextEstimated, usedSoFar, rate, rateBasis, hoursLeft, expected, expectedReading, hq, rmsHour, lastBilled, status, tone, steps: [s1, s2, s3, s4], cmp, note, sort, start, stale };
}

/** Before the 2nd visit: YES / NO is not known yet, but the less / extra units of the 1st visit forecast are. */
function FirstVisitView({ row: r }: { row: Row }) {
  const rms = r.rmsHour && r.rmsHour > 0 ? r.rmsHour : null, limitHour = rms ?? (r.hq != null ? r.hq / 720 : null), basis = rms ? 'RMS' : 'HQ';
  const diff = r.expected != null && limitHour != null ? Math.round(r.expected - limitHour * 720) : null;
  const limit = limitHour != null ? limitHour * PERF.tolerance : null;
  return <><b style={{ fontSize: 20, color: '#33403a' }}>NOT YET KNOWN</b><br />
    {diff != null && <><b style={{ fontSize: 15, color: diff > 0 ? '#8f0f28' : '#0f5c31' }}>{diff > 0 ? '▲ Extra units: +' : diff < 0 ? '▼ Less units: −' : 'Same units: '}{n0(Math.abs(diff))} kWh vs {basis}</b> (next bill forecast)<br /></>}
    {r.rate != null && limit != null && r.rate > limit ? <>Now {n2(r.rate)} kWh/h. For YES, the 2nd visit must show <b>{n2(Math.min(limit, r.rate * (1 - PERF.minDrop / 100)))} kWh/h or less</b></>
      : r.rate != null && limit != null ? <>Now {n2(r.rate)} kWh/h, within the {basis} limit</> : 'Awaiting 2nd visit'}</>;
}

function CycleKpis({row:r, perf, perfLoading, history, reads}:{row:Row;perf:Perf|null;perfLoading:boolean;history:ReconCycle[];reads:ReconReading[]}) {
 const D=24*H;
 const ordered=history.filter(c=>c.reading_date&&c.baseline_total!=null&&c.bill_pdf_path).sort((a,b)=>Date.parse(a.reading_date!)-Date.parse(b.reading_date!));
 const calc=(c:ReconCycle,next?:ReconCycle)=>{
  const start=Date.parse(c.reading_date!), end=c.next_reading_date?Date.parse(c.next_reading_date):start+30*D;
  const cutoff=Math.min(end,next?Date.parse(next.reading_date!):end);
  const visits=reads.filter(v=>v.total_register!=null&&Date.parse(v.reading_at)>start&&Date.parse(v.reading_at)<cutoff).sort((a,b)=>Date.parse(a.reading_at)-Date.parse(b.reading_at));
  const a=visits[0],mf=Number(c.multiplier)||1;
  if(!a||end<=start)return null;
  const before=(Number(a.total_register)-Number(c.baseline_total))*mf/((Date.parse(a.reading_at)-start)/H);
  if(!Number.isFinite(before)||before<0||before>60)return null;
  const b=visits.find(v=>Date.parse(v.reading_at)>Date.parse(a.reading_at)&&Number(v.total_register)>=Number(a.total_register));
  const candidate=b?(Number(b.total_register)-Number(a.total_register))*mf/((Date.parse(b.reading_at)-Date.parse(a.reading_at))/H):null;
  const after=candidate!=null&&Number.isFinite(candidate)&&candidate>=0&&candidate<=60?candidate:null;
  const latest=after!=null&&b?b:a;
  const forecast=(Number(latest.total_register)-Number(c.baseline_total))*mf+(after??before)*(end-Date.parse(latest.reading_at))/H;
  return {before,after,forecast,a,b};
 };
 const current=r.cycle?.bill_pdf_path?calc(r.cycle):null;
 const previous=ordered.length>1?calc(ordered[ordered.length-2],ordered[ordered.length-1]):null;
 const result=current||previous;
 const actual=previous?ordered[ordered.length-1].last_billed_kwh:null;
 const reduction=result&&result.after!=null&&result.before>0?(1-result.after/result.before)*100:null;
 const start=r.r0At, end=r.nextAt;
 const date=(v:number)=>day(new Date(v).toISOString());
 const pkDay=(ms:number)=>Math.floor((ms+5*H)/D);
 const schedule=(a:number,b:number,v:ReconReading|null)=>date(a)+' – '+date(b)+' · '+(v?(pkDay(Date.parse(v.reading_at))>pkDay(b)?'Completed late ('+day(v.reading_at)+')':'Completed'):Date.now()>b+D?'Overdue':Date.now()>=a?'Due':'Upcoming');
 const tile=(label:string,body:React.ReactNode)=><div style={{border:'1px solid #cde0d8',borderRadius:10,padding:10,minWidth:0,background:'#f5faf7'}}><strong style={{fontSize:12,color:'#0b6851'}}>{label}</strong><div style={{fontSize:13,lineHeight:1.5,marginTop:5,overflowWrap:'anywhere'}}>{body}</div></div>;
 const ft=TONE[r.tone];
 return <div className="recon-kpi2" style={{padding:'0 clamp(12px,2.4vw,24px) 14px'}}><div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,300px),1fr))',gap:10}}>
 {perf?<PerformanceCard perf={perf} loading={perfLoading}/>:tile('IMPROVED? (1ST → 2ND VISIT)',result&&result.after!=null?<><b>{n2(result.before)} → {n2(result.after)} kWh/h</b><br/><span style={{color:reduction!=null&&reduction>0?'#0b6b34':reduction!=null&&reduction<0?'#b0122f':'#475569'}}>{reduction==null?'Zero baseline':reduction>0?n2(reduction)+'% reduced':reduction<0?n2(-reduction)+'% increased':'No change'}</span><br/><small>{reduction!=null&&reduction>0?'Positive improvement — supervisor appreciation subject to verified illegal connection removal.':'Compare visit evidence before closure.'}</small></>:r.v1?<FirstVisitView row={r}/>:'Awaiting 1st and 2nd visit')}
 <div style={{border:`1px solid ${ft.edge}`,borderRadius:10,padding:12,minWidth:0,background:ft.bg,overflowWrap:'anywhere'}}>
  <strong style={{fontSize:12,color:ft.ink}}>NEXT BILL FORECAST</strong>
  <div style={{fontSize:13,lineHeight:1.5,marginTop:5}}>{r.expected==null?<b>{r.note||'Awaiting visit'}</b>:<>
   <b style={{fontSize:20,color:ft.ink}}>{n0(r.expected)} kWh</b> <span>PKR ≈ {n0(r.expected*PKR_PER_KWH)}</span><br/>
   {r.cmp.length>0&&<><b>{r.cmp.map(c=>`${c.pct} vs ${c.label}`).join(' · ')}</b><br/></>}
   {r.v2&&r.rate!=null&&<span>Full month at the latest rate ≈ <b>{n0(r.rate*720)} kWh</b></span>}
  </>}
  {previous&&actual!=null&&<div>Last cycle: forecast {n0(previous.forecast)}, actual {n0(Number(actual))} kWh{previous.forecast>0?` (${pct(Number(actual),previous.forecast)})`:''}</div>}</div>
 </div>
 </div>
 {start!=null&&end!=null&&end-start>=14*D&&<p style={{margin:'8px 2px 0',fontSize:12,color:'#4b5a52'}}>Visit dates: 1st {schedule(start+D,start+7*D,r.v1)} | 2nd {schedule(end-7*D,end-D,r.v2)} | Next reading {date(end)}{r.nextEstimated?' (estimated)':''}</p>}
 </div>;
}

export default function SiteRecon({ sites, readings, cycles, rmsCriteria, masterSites, regionName, client, renderCompare }: {
  sites: ReconSite[]; readings: ReconReading[]; cycles: ReconCycle[]; rmsCriteria: Record<string, number>; masterSites: Master[]; regionName: string;
  client: SupabaseClient | null; renderCompare?: (siteCode: string, actualPerHour: number, hqPerHour: number | null, rmsPerHour: number | null) => React.ReactNode;
}) {
  const [filter, setFilter] = useState('all');
  const [grid, setGrid] = useState('All');
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(40);
  const [open, setOpen] = useState<string | null>(null);
  const [view, setView] = useState<'recon' | 'visits' | 'never' | 'forecast'>('recon');
  const readingDay = useReadingDays(client, regionName, cycles);
  // Security actions from the Action Tracker, by site code: the performance card credits only logged actions.
  const [actions, setActions] = useState<{ state: 'loading' | 'ready' | 'error'; bySite: Map<string, PerfAction[]> }>({ state: 'loading', bySite: new Map() });
  useEffect(() => {
    let live = true; setActions({ state: 'loading', bySite: new Map() });
    (async () => {
      if (!client) { if (live) setActions({ state: 'error', bySite: new Map() }); return; }
      const bySite = new Map<string, PerfAction[]>();
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client.from('mg_action_taken').select('site_id,action_type,action_date,details').eq('sub_region', regionName).order('action_date', { ascending: false }).order('site_id').order('action_type').range(from, from + 999);
        if (!live) return;
        if (error) { setActions({ state: 'error', bySite: new Map() }); return; }
        for (const a of (data ?? []) as PerfAction[]) { const k = String(a.site_id), l = bySite.get(k) || []; l.push(a); bySite.set(k, l); }
        if (!data || data.length < 1000) break;
      }
      setActions({ state: 'ready', bySite });
    })();
    return () => { live = false; };
  }, [client, regionName]);

  const rows = useMemo(() => {
    const now = Date.now();
    const byReads = new Map<string, ReconReading[]>();
    for (const r of readings) { if (String(r.id).startsWith('bill-')) continue; const a = byReads.get(String(r.site_id)) || []; a.push(r); byReads.set(String(r.site_id), a); }
    const byCycle = new Map<string, ReconCycle>();
    for (const c of cycles) { if (!c.reading_date || c.baseline_total == null) continue; const o = byCycle.get(c.site_id); if (!o || Date.parse(c.reading_date) > Date.parse(o.reading_date!)) byCycle.set(c.site_id, c); }
    const master = new Map(masterSites.map(m => [String(m.site_id), m]));
    // Latest available reading first: a bill read more than 90 days before the site's first field reading after it
    // (e.g. an old corporate-file reading) is not used for the rate; the field readings are the starting point.
    const usable = (c: ReconCycle | undefined, rs: ReconReading[]) => {
      if (!c) return null;
      const after = rs.filter(r => r.total_register != null && Date.parse(r.reading_at) > Date.parse(c.reading_date!)).map(r => Date.parse(r.reading_at));
      if (!after.length) return c;
      if (Math.min(...after) - Date.parse(c.reading_date!) > 90 * 24 * H) return null;
      // The bill reading must be on the same register as the field readings: if the jump from the bill to the first
      // field reading is not plausible (> 60 kWh/h, or > 8x the billed level), the bill is ignored and the estimate
      // comes from the field readings alone.
      const first = rs.filter(r => r.total_register != null && Date.parse(r.reading_at) === Math.min(...after))[0];
      const hrs = (Date.parse(first.reading_at) - Date.parse(c.reading_date!)) / H, used = (Number(first.total_register) - Number(c.baseline_total)) * (Number(c.multiplier) || 1);
      const level = c.last_billed_kwh ? Number(c.last_billed_kwh) / 720 : 0;
      if (hrs > 0 && (used < 0 || used / hrs > 60 || (level > 0 && used / hrs > level * 8))) return null;
      return c;
    };
    const pkNow = new Date(now + 5 * H);
    return sites.map(s => {
      const raw = byCycle.get(String(s.id)), rd = readingDay(String(s.id));
      const row = build(s, byReads.get(String(s.id)) || [], usable(raw, byReads.get(String(s.id)) || []), rmsCriteria[s.site_code] ?? null, master.get(s.site_code), now, rd);
      // Shown beside the site id: the DISCO's last reading date and its reading date in the current month.
      row.lastDiscoAt = raw?.reading_date ? Date.parse(raw.reading_date) : null;
      const dd = rd?.day ?? (raw?.reading_date ? new Date(Date.parse(raw.reading_date) + 5 * H).getUTCDate() : null);
      row.monthReadAt = dd ? dayIn(pkNow.getUTCFullYear(), pkNow.getUTCMonth(), dd) : null;
      return row;
    })
      .sort((a, b) => a.sort - b.sort || (b.expected ?? -1) - (a.expected ?? -1) || a.site.site_code.localeCompare(b.site.site_code, undefined, { numeric: true }));
  }, [sites, readings, cycles, rmsCriteria, masterSites, readingDay]);

  const grids = useMemo(() => [...new Set(rows.map(r => r.site.grid || 'Unknown'))].sort(), [rows]);
  const scoped = rows.filter(r => (grid === 'All' || (r.site.grid || 'Unknown') === grid) && `${r.site.site_code} ${r.site.grid || ''} ${r.co} ${r.gtl} ${r.site.security_supervisor || ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  const scopedIds = new Set(scoped.map(r => String(r.site.id)));
  const visitedIds = useMemo(() => new Set(readings.filter(v => !String(v.id).startsWith('bill-')).map(v => String(v.site_id))), [readings]);
  const active = FILTERS.find(f => f.key === filter) ?? FILTERS[0];
  const list = scoped.filter(active.test);
  useEffect(() => setShown(40), [filter, grid, query, regionName]);

  const withExp = scoped.filter(r => r.expected != null && r.lastBilled != null);
  const k = {
    bills: scoped.filter(r => r.hasBill).length, v1: scoped.filter(r => r.v1).length, v2: scoped.filter(r => r.v2).length,
    exp: withExp.reduce((s, r) => s + r.expected!, 0), last: withExp.reduce((s, r) => s + r.lastBilled!, 0),
  };
  const perfFor = (r: Row) => performanceOf(r, actions.state === 'error' ? null : actions.bySite.get(r.site.site_code) ?? []);
  const perfs = scoped.map(perfFor).filter((p): p is Perf => p != null), verdicts = perfs.map(p => p.verdict);
  // Less / extra units are totalled only where the two visits can be compared fairly.
  const comparable = perfs.filter(p => p.verdict !== 'Cannot evaluate'), doubtful = comparable.filter(p => p.baselineDoubt).length;
  const unitDiffs = comparable.filter(p => !p.baselineDoubt).map(p => unitsChange(p) ?? 0);
  const less = unitDiffs.filter(u => u < 0), extra = unitDiffs.filter(u => u > 0), unitLine = (a: number[], sign: string) => a.length ? `${sign}${n0(Math.abs(a.reduce((s, u) => s + u, 0)))}/month (${n0(a.length)} ${a.length === 1 ? 'site' : 'sites'})` : 'none';
  const nV = (v: Perf['verdict']) => verdicts.filter(x => x === v).length;
  const kpis = [
    { label: 'BILLS LOADED', value: `${n0(k.bills)} / ${n0(scoped.length)}`, sub: 'last bill reading = R0', c: ['#e6f6f2', '#0b6851', '#cdebe3'] },
    { label: '1ST VISIT DONE', value: n0(k.v1), sub: k.bills ? `${Math.round(100 * scoped.filter(r => r.hasBill && r.v1).length / k.bills)}% of billed sites` : 'after the bill', c: ['#e6f2f9', '#0a4f73', '#cbe2f0'] },
    { label: '2ND VISIT DONE', value: n0(k.v2), sub: 'optional unless flagged', c: ['#eef6e8', '#2a5f1b', '#d6e9cb'] },
    { label: 'IMPROVED? (1ST → 2ND VISIT)', wide: true, value: actions.state === 'loading' ? '…' : <><span className="recon-yes">YES {n0(nV('Improved') + nV('Partly improved'))}</span><span className="recon-no">NO {n0(nV('Not improved'))}</span></>,
      sub: <><strong style={{ color: '#8f0f28' }}>▲ Extra units: {unitLine(extra, '+')}</strong><br /><strong style={{ color: '#0f5c31' }}>▼ Less units: {unitLine(less, '−')}</strong><br />{n0(nV('Cannot evaluate'))} need another reading · {n0(nV('No excess found'))} were not high{doubtful > 0 && <><br />{n0(doubtful)} {doubtful === 1 ? 'site' : 'sites'} not in units: doubtful bill reading</>}</>, c: ['#e3f4e9', '#0f5c31', '#bfe3cc'] },
    { label: 'NEXT BILL FORECAST', value: n0(k.exp), sub: `kWh · last bills ${n0(k.last)}${k.last > 0 ? ` (${pct(k.exp, k.last)})` : ''}`, c: ['#fdf0e3', '#8a4b00', '#f3d8bb'] },
  ];

  const exportCsv = () => {
    const q = (v: unknown) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const head = ['Site', 'Sub-region', 'Grid', 'CO', 'GTL', 'Last bill date', 'Last bill reading', 'MF', 'Last billed kWh', '1st visit', '1st reading', '2nd visit', '2nd reading', 'Next bill date', 'Rate kWh/h', 'Expected kWh', 'Expected reading', 'HQ kWh', 'RMS kWh', 'Status', 'Improved?', 'Less (-) / extra (+) units kWh per month', 'Improvement note'];
    const lines = list.map(r => { const p = perfFor(r), u = p && unitsChange(p); return [r.site.site_code, r.site.sub_region, r.site.grid, r.co, r.gtl, r.cycle?.reading_date && stamp(r.cycle.reading_date), r.r0, r.mf, r.lastBilled, r.v1 && stamp(r.v1.reading_at), r.v1?.total_register, r.v2 && stamp(r.v2.reading_at), r.v2?.total_register, r.nextAt && stamp(new Date(r.nextAt).toISOString()), r.rate?.toFixed(2), r.expected?.toFixed(0), r.expectedReading?.toFixed(2), r.hq, r.rmsHour && (r.rmsHour * 720).toFixed(0), r.status, p && ANSWER[p.verdict] + (p.provisional ? ' (provisional)' : ''), u?.toFixed(0), p && [p.short, p.baselineDoubt].filter(Boolean).join('. ')].map(q).join(','); });
    const blob = new Blob(['﻿' + [head.map(q).join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `MeterGuard_${regionName}_Bill_Recon.csv`; a.click(); URL.revokeObjectURL(a.href);
  };

  const openRow = rows.find(r => r.site.id === open) ?? null;
  return <section className="recon">
    <style>{`.recon .recon-kpis5 {grid-template-columns:repeat(auto-fit,minmax(145px,1fr));grid-auto-flow:dense}
.recon .recon-kpis5 .recon-wide {grid-column:span 2}
.recon .recon-kpis5 .recon-yes,.recon .recon-kpis5 .recon-no {display:inline-block;font-size:inherit!important;letter-spacing:0;color:#0f5c31;margin-right:16px}
.recon .recon-kpis5 .recon-no {color:#8f0f28;margin-right:0}
@media (min-width: 1100px) {.recon .recon-kpis5 {grid-template-columns:1fr .8fr .8fr 1.9fr 1.1fr}.recon .recon-kpis5 .recon-wide {grid-column:auto}}
@media (max-width: 767px) {
.recon {min-width:0;max-width:100%;padding:12px!important;box-sizing:border-box}
.recon .recon-head {display:flex;flex-direction:column;align-items:stretch;gap:12px;margin-bottom:12px}
.recon .recon-eyebrow {font-size:10px!important;letter-spacing:.05em;line-height:1.4}
.recon .recon-head h2 {font-size:21px!important;line-height:1.2;margin:5px 0 6px!important}
.recon .recon-head p {font-size:12px!important;line-height:1.45;margin:0!important}
.recon .recon-tools {display:grid!important;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px!important;width:100%;min-width:0}
.recon .recon-tools label {font-size:10px!important;min-width:0}
.recon .recon-tools input,.recon .recon-tools select {font-size:16px!important;width:100%;min-width:0;box-sizing:border-box;padding:8px!important;min-height:40px}
.recon .recon-export {font-size:12px!important;min-height:40px;padding:8px 14px!important;justify-self:start}
.recon .recon-kpis {display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px!important}
.recon .recon-kpis>div {padding:10px!important;min-width:0;min-height:0!important;border-radius:10px!important}
.recon .recon-kpis span {font-size:10px!important;line-height:1.3;letter-spacing:0!important}
.recon .recon-kpis b {font-size:clamp(18px,5.4vw,24px)!important;line-height:1.2;white-space:nowrap;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.recon .recon-kpis small {font-size:11px!important;line-height:1.35}
.recon .recon-chips button {font-size:11px!important;padding:7px 9px!important}
.recon .recon-card header {flex-wrap:wrap;gap:6px}
.recon .recon-site {font-size:15px!important}
.recon .recon-meta,.recon .recon-dates,.recon .recon-status,.recon .recon-evidence {font-size:11px!important}
.recon .recon-tiles {display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px!important}
.recon .recon-tile {min-width:0}
.recon .recon-tile-head {font-size:10px!important;flex-wrap:wrap}
.recon .recon-tile-body {padding:8px!important}
.recon .recon-tile-body b {font-size:16px!important;overflow-wrap:anywhere}
.recon .recon-tile-body span,.recon .recon-tile-body strong {font-size:11px!important}
.recon .recon-exp {grid-column:1/-1}
.recon .recon-drawer {width:100%!important;max-width:100vw!important}
.recon .recon-ev-kpis {grid-template-columns:repeat(2,minmax(0,1fr))!important}
.recon .recon-steps pre {white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px!important}
}`}</style>
    <div className="recon-head">
      <div><span className="recon-eyebrow">{regionName.toUpperCase()} · CP BILL RECONCILIATION</span><h2>Site-wise Bill Reconciliation</h2><p>Last DISCO bill → field visits → next bill. The expected bill is projected from metered use after the 1st visit.</p></div>
      <div className="recon-tools">
        <label>GRID<select value={grid} onChange={e => setGrid(e.target.value)}><option value="All">All grids</option>{grids.map(g => <option key={g}>{g}</option>)}</select></label>
        <label>SEARCH<input value={query} onChange={e => setQuery(e.target.value)} placeholder="Site ID, grid, CO or supervisor" /></label>
        <button type="button" className="recon-export" onClick={exportCsv}>Export</button>
      </div>
    </div>
    <div className="recon-chips" style={{ marginBottom: 10 }}>
      <button type="button" className={view === 'recon' ? 'on' : ''} onClick={() => setView('recon')}>Bill reconciliation</button>
      <button type="button" className={view === 'forecast' ? 'on' : ''} onClick={() => setView('forecast')}>Forecast vs actual bill</button>
      <button type="button" className={view === 'visits' ? 'on' : ''} onClick={() => setView('visits')}>All visits <b>{n0(readings.filter(v => !String(v.id).startsWith('bill-') && scopedIds.has(String(v.site_id))).length)}</b></button>
      <button type="button" className={view === 'never' ? 'on' : ''} onClick={() => setView('never')}>Never visited <b>{n0(scoped.filter(r => !visitedIds.has(String(r.site.id))).length)}</b></button>
    </div>
    {view === 'never' ? <NeverVisited rows={scoped} readings={readings} regionName={regionName} onEvidence={id => setOpen(id)} />
    : view === 'visits' ? <AllVisits rows={scoped} readings={readings} cycles={cycles} regionName={regionName} onEvidence={id => setOpen(id)} />
    : view === 'forecast' ? <ForecastActual rows={scoped} readings={readings} cycles={cycles} regionName={regionName} onEvidence={id => setOpen(id)} /> : <>
    <div className="recon-kpis recon-kpis5">{kpis.map(x => <div key={x.label} className={'wide' in x ? 'recon-wide' : undefined} style={{ background: x.c[0], borderColor: x.c[2] }}><span style={{ color: x.c[1] }}>{x.label}</span><b>{x.value}</b><small>{x.sub}</small></div>)}</div>
    <div className="recon-chips">{FILTERS.map(f => { const on = f.key === filter; return <button type="button" key={f.key} onClick={() => setFilter(f.key)} className={on ? 'on' : ''}><i style={{ background: TONE[f.tone].head }} />{f.label} <b>{n0(scoped.filter(f.test).length)}</b></button>; })}</div>

    <div className="recon-list">
      {list.slice(0, shown).map(r => { const t = TONE[r.tone]; return <article key={r.site.id} className="recon-card" style={{ borderColor: t.edge }}>
        <header>
          <b className="recon-site">Site {r.site.site_code}</b><span className="recon-dates"><span>Last DISCO reading <b>{r.lastDiscoAt ? day(new Date(r.lastDiscoAt).toISOString()) : '—'}</b></span><span>Reading this month <b>{r.monthReadAt ? day(new Date(r.monthReadAt).toISOString()) : '—'}</b></span></span><span className="recon-meta">{r.site.grid || 'No grid'} · {r.co} / {r.gtl}</span>
          <span className="recon-status" style={{ background: t.bg, color: t.ink }}>{r.status}</span>
          <button type="button" className="recon-evidence" onClick={() => setOpen(r.site.id)}>View evidence</button>
        </header>
        <div className="recon-tiles" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))' }}>
          {r.steps.map(s => <div key={s.label} className={'recon-tile' + (s.done ? ' done' : '')}>
            <div className="recon-tile-head"><span>{s.label}</span><span>{s.date}</span></div>
            <div className="recon-tile-body"><b style={{ color: s.done ? '#10261b' : s.ink || '#4b5a52' }}>{s.big}</b><span>{s.line1}</span><strong style={{ color: s.done ? s.ink || '#0b6b34' : s.ink || '#3d5246' }}>{s.line2}</strong></div>
          </div>)}
        </div>
        <CycleKpis row={r} perf={performanceOf(r, actions.state === 'error' ? null : actions.bySite.get(r.site.site_code) ?? [])} perfLoading={actions.state === 'loading'} history={cycles.filter(c=>String(c.site_id)===String(r.site.id))} reads={readings.filter(v=>String(v.site_id)===String(r.site.id)&&!String(v.id).startsWith('bill-'))}/>
      </article>; })}
      {!list.length && <p className="recon-empty">No sites match this filter.</p>}
      {list.length > shown && <button type="button" className="recon-more" onClick={() => setShown(s => s + 40)}>Show more sites ({n0(list.length - shown)} left)</button>}
    </div>
    </>}
    {openRow && <Evidence row={openRow} client={client} onClose={() => setOpen(null)} renderCompare={renderCompare} />}
  </section>;
}

function Evidence({ row: r, client, onClose, renderCompare }: { row: Row; client: SupabaseClient | null; onClose: () => void; renderCompare?: (siteCode: string, a: number, h: number | null, m: number | null) => React.ReactNode }) {
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const [compare, setCompare] = useState(false);
  const [photoErrors, setPhotoErrors] = useState<Record<string,string>>({});
  useEffect(() => {
    let live = true; setPhotos({}); setPhotoErrors({});
    (async () => { for (const v of [r.v1, r.v2]) { if (!v) continue; for (const path of [v.total_photo_path,v.peak_photo_path,v.off_peak_photo_path]) { if (!path) continue; try { if (!client) throw Error('Storage connection unavailable'); const {data,error}=await client.storage.from('meter-evidence').createSignedUrl(path,600); if(error||!data?.signedUrl) throw Error(error?.message||'Photo unavailable'); if(live)setPhotos(p=>({...p,[path]:data.signedUrl})); } catch(e){if(live)setPhotoErrors(p=>({...p,[path]:e instanceof Error?e.message:'Photo unavailable'}));} } } })();
    return () => { live = false; };
  }, [r.v1?.id, r.v2?.id, client]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  const openBill = async () => { if (!client || !r.cycle?.bill_pdf_path) return; const { data } = await client.storage.from('meter-bills').createSignedUrl(r.cycle.bill_pdf_path, 300); if (data?.signedUrl) window.open(data.signedUrl, '_blank', 'noopener,noreferrer'); };
  const t = TONE[r.tone];
  const baseAt = r.r0At, base = r.r0;
  const hrs = (a: string | number, b: string | number) => (Date.parse(String(typeof b === 'number' ? new Date(b).toISOString() : b)) - Date.parse(String(typeof a === 'number' ? new Date(a).toISOString() : a))) / H;
  const photo = (v: ReconReading) => ([['Total',v.total_photo_path],['Peak',v.peak_photo_path],['Off-peak',v.off_peak_photo_path]] as const).map(([label,path])=><div key={label}><b>{label}</b>{path&&photos[path]&&!photoErrors[path]?<a href={photos[path]} target="_blank" rel="noopener noreferrer"><img src={photos[path]} alt={label+' register photo, '+stamp(v.reading_at)} onError={()=>setPhotoErrors(p=>({...p,[path]:'Image could not be loaded'}))}/></a>:<div className="recon-nophoto">{path?(photoErrors[path]||'Loading photo…'):'No photo submitted'}</div>}</div>);
  return <div className="recon-overlay" role="dialog" aria-modal="true" aria-label={`Evidence for site ${r.site.site_code}`} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <aside className="recon-drawer">
      <div className="recon-drawer-head"><div><span>EVIDENCE · HOW THE EXPECTED BILL WAS CALCULATED</span><h3>Site {r.site.site_code}</h3><small>{r.site.sub_region} · {r.site.grid || 'No grid'} · {r.co} / {r.gtl} · MF {r.mf}</small></div><button type="button" aria-label="Close evidence" onClick={onClose}>×</button></div>
      <div className="recon-drawer-body">
        <div className="recon-ev-kpis">
          <div style={{ background: t.bg }}><span>EXPECTED NEXT BILL</span><b>{r.expected == null ? '—' : n0(r.expected) + ' kWh'}</b><small>{r.expected == null ? 'no projection yet' : 'PKR ≈ ' + n0(r.expected * PKR_PER_KWH)}</small></div>
          <div style={{ background: '#e6f6f2' }}><span>LAST BILL</span><b>{r.lastBilled == null ? '—' : n0(r.lastBilled) + ' kWh'}</b><small>{r.expected != null && r.lastBilled ? 'expected ' + pct(r.expected, r.lastBilled) : r.hasBill ? 'units not on bill' : 'no bill uploaded'}</small></div>
          <div style={{ background: t.bg }}><span>VERDICT</span><b style={{ color: t.ink }}>{r.status}</b><small>{r.note}</small></div>
        </div>
        <ol className="recon-steps">
          <li><h4>Last bill reading (R0)</h4>{r.hasBill ? <><p>Bill {new Date(r.cycle!.billing_month + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })} · read <b>{stamp(r.cycle!.reading_date!)}</b><br />Total register <b>{n2(r.r0!)} kWh</b>{r.cycle!.baseline_peak != null && r.cycle!.baseline_offpeak != null ? ` (off-peak ${n2(Number(r.cycle!.baseline_offpeak))} + peak ${n2(Number(r.cycle!.baseline_peak))})` : ''}<br />{r.lastBilled != null ? `Billed ${n0(r.lastBilled)} kWh · ` : ''}MF {r.mf}</p>{r.cycle!.bill_pdf_path && <button type="button" className="recon-link" onClick={openBill}>Open bill PDF</button>}</> : <p>No bill uploaded for this site. Upload it on the <b>Bills</b> page: its reading starts the cycle.</p>}</li>
          <li><h4>1st field visit</h4>{r.v1 ? <><p><b>{stamp(r.v1.reading_at)}</b>{r.v1.submitter_name ? ` · ${r.v1.submitter_name}${r.v1.submitter_mobile ? ', ' + r.v1.submitter_mobile : ''}` : ''}<br />Total register <b>{n2(Number(r.v1.total_register))} kWh</b></p>
            {base != null && baseAt != null && <pre>{`${n2(Number(r.v1.total_register))} − ${n2(base)} = ${n2((Number(r.v1.total_register) - base) * r.mf)} kWh × MF ${r.mf}\n${stamp(new Date(baseAt).toISOString())} → ${stamp(r.v1.reading_at)} = ${n2(hrs(baseAt, r.v1.reading_at))} h\nRate = ${n2((Number(r.v1.total_register) - base) * r.mf / hrs(baseAt, r.v1.reading_at))} kWh/h`}</pre>}
            <div className="recon-photos">{photo(r.v1)}</div></> : <p>Not done yet. A 1st visit after the bill is needed for a projection.</p>}</li>
          <li><h4>2nd field visit {r.v2 ? <em className="ok">done · confirms the rate</em> : <em>optional</em>}</h4>{r.v2 && r.v1 ? <><p><b>{stamp(r.v2.reading_at)}</b>{r.v2.submitter_name ? ` · ${r.v2.submitter_name}` : ''} · Total register <b>{n2(Number(r.v2.total_register))} kWh</b></p>
            <pre>{`Since 1st visit: ${n2((Number(r.v2.total_register) - Number(r.v1.total_register)) * r.mf)} kWh ÷ ${n2(hrs(r.v1.reading_at, r.v2.reading_at))} h = ${n2(r.rate!)} kWh/h`}{base != null && baseAt != null ? `\nSince the bill: ${n2((Number(r.v2.total_register) - base) * r.mf)} kWh ÷ ${n2(hrs(baseAt, r.v2.reading_at))} h = ${n2((Number(r.v2.total_register) - base) * r.mf / hrs(baseAt, r.v2.reading_at))} kWh/h` : ''}</pre>
            <div className="recon-photos">{photo(r.v2)}</div></> : <p>Without a 2nd visit the projection uses the {r.rateBasis || 'rate since the bill'}.</p>}</li>
          <li><h4>Expected next bill</h4>{r.expected != null ? <><p>Next reading date <b>{r.nextAt ? stamp(new Date(r.nextAt).toISOString()) : '—'}</b>{r.nextEstimated ? ' (estimated: bill date + 30 days)' : ''}</p>
            <pre className="exp">{r.hasBill ? `Used so far: ${n2(r.usedSoFar!)} kWh\nRemaining: ${n2(r.hoursLeft ?? 0)} h × ${n2(r.rate!)} kWh/h = ${n0((r.hoursLeft ?? 0) * r.rate!)} kWh\nExpected = ${n0(r.usedSoFar!)} + ${n0((r.hoursLeft ?? 0) * r.rate!)} = ${n0(r.expected)} kWh\nExpected meter reading ≈ ${n2(r.expectedReading!)}` : `No bill date: one month = ${n2(r.rate!)} kWh/h × 720 h = ${n0(r.expected)} kWh`}</pre></> : <p>{r.note}</p>}</li>
          <li><h4>Compare and decide</h4>{r.cmp.length ? <table><thead><tr><th>Basis</th><th>Per hour</th><th>Per month</th><th>Expected vs</th></tr></thead><tbody>{r.cmp.map(c => <tr key={c.label}><td>{c.label === 'last bill' ? 'Last bill' : c.label === 'HQ' ? 'HQ locked criteria' : 'RMS'}</td><td>{n2(c.value / 720)}</td><td>{n0(c.value)}</td><td style={{ color: c.ink }}>{c.pct}</td></tr>)}</tbody></table> : <p>No criteria to compare yet.</p>}
            <div className="recon-verdict" style={{ background: t.bg, color: t.ink }}><b>{r.status}.</b> {r.note}</div>
            {r.rate != null && renderCompare && <button type="button" className="recon-link" onClick={() => setCompare(c => !c)}>{compare ? 'Hide 3-month billing' : 'Compare last 3 billed months'}</button>}
            {compare && r.rate != null && renderCompare?.(r.site.site_code, r.rate, r.hq != null ? r.hq / 720 : null, r.rmsHour)}
          </li>
        </ol>
      </div>
    </aside>
  </div>;
}
