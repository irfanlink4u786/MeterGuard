// Performance evaluation after the 2nd visit: did consumption improve after the 1st visit, and if not, why.
// Before = rate from the starting reading to the 1st visit. After = rate from the 1st visit to the latest visit.
export const PERF = { tolerance: 1.10, minDrop: 10, minGapDays: 7, maxRate: 60, peakShare: 35, hoursPerMonth: 720 } as const;
const H = 3600000;

export type PerfAction = { site_id: string; action_type: string; action_date: string; details: string | null };
type Reading = { at: number; total: number; peak: number | null };
export type PerfInput = {
  start: Reading | null; v1: Reading; v2: Reading; mf: number; hqHour: number | null; rmsHour: number | null;
  /** Set when the "before" rate rests on a doubtful starting reading. */
  baselineDoubt: string | null;
  /** null when the action log could not be read: nothing is claimed about actions then. */
  actions: PerfAction[] | null;
};
export type Verdict = 'Improved' | 'Partly improved' | 'Not improved' | 'No excess found' | 'Cannot evaluate';
export type Perf = {
  verdict: Verdict; provisional: boolean; summary: string; reasons: string[]; next: string;
  /** One-line reason for the card. */
  short: string;
  before: number | null; after: number | null; change: number | null; limit: number | null; limitBasis: 'RMS' | 'HQ' | null;
  excessBefore: number | null; excessAfter: number | null; gapDays: number; peakShare: number | null; savingMonth: number | null; action: PerfAction | null;
  /** Why the "before" rate is doubtful: such a site is left out of the less / extra unit totals. */
  baselineDoubt: string | null;
};

const f = (v: number) => v.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pkDate = (ms: number) => new Date(ms + 5 * H).toISOString().slice(0, 10);

export function evaluate(x: PerfInput): Perf {
  const rate = (a: Reading, b: Reading) => { const h = (b.at - a.at) / H, r = h > 0 ? (b.total - a.total) * x.mf / h : NaN; return Number.isFinite(r) && r >= 0 && r <= PERF.maxRate ? r : null; };
  const before = x.start ? rate(x.start, x.v1) : null, after = rate(x.v1, x.v2);
  // RMS is the measured telecom load, so it is the limit; HQ is used only where there is no RMS figure.
  const limitBasis = x.rmsHour && x.rmsHour > 0 ? 'RMS' : x.hqHour && x.hqHour > 0 ? 'HQ' : null;
  const limit = limitBasis === 'RMS' ? x.rmsHour! * PERF.tolerance : limitBasis === 'HQ' ? x.hqHour! * PERF.tolerance : null;
  const change = before != null && before > 0 && after != null ? (after / before - 1) * 100 : null;
  const d1 = pkDate(x.v1.at), d2 = pkDate(x.v2.at);
  const action = (x.actions ?? []).filter(a => a.action_date >= d1 && a.action_date <= d2).sort((a, b) => b.action_date.localeCompare(a.action_date))[0] ?? null;
  const visitGap = (x.v2.at - x.v1.at) / (24 * H);
  const gapDays = action ? Math.min(visitGap, (Date.parse(d2) - Date.parse(action.action_date)) / (24 * H)) : visitGap;
  const used = (x.v2.total - x.v1.total) * x.mf, peakUsed = x.v1.peak != null && x.v2.peak != null ? (x.v2.peak - x.v1.peak) * x.mf : null;
  const peakShare = after != null && used > 0 && peakUsed != null && peakUsed >= 0 && peakUsed <= used ? peakUsed / used * 100 : null;
  const over = (r: number | null) => r == null || limit == null ? null : Math.max(0, r - limit);
  const out = { before, after, change, limit, limitBasis, excessBefore: over(before), excessAfter: over(after), gapDays, peakShare, action, baselineDoubt: x.baselineDoubt } as const;
  const none = (summary: string, next: string, short: string): Perf => ({ ...out, verdict: 'Cannot evaluate', provisional: false, summary, reasons: [], next, short, savingMonth: null });

  if (after == null) return none('The 2nd visit reading is not plausible against the 1st visit.', 'Check the meter photos and correct the reading.', '2nd visit reading is wrong: check photo');
  if (before == null) return none('There is no valid rate before the 1st visit to compare with.', 'Check the bill or starting reading.', 'No valid reading before the 1st visit');
  if (gapDays < PERF.minGapDays) return none(`Only ${f(gapDays)} days between the ${action ? 'action' : '1st visit'} and the 2nd visit; at least ${PERF.minGapDays} are needed.`, 'Take one more reading after the 7-day gap.', `Visit gap under ${PERF.minGapDays} days: take one more reading`);
  if (limit == null) return none('No RMS or HQ criteria for this site.', 'Add the RMS load or HQ criteria.', 'RMS / HQ criteria not set');

  const drop = change == null ? 0 : -change, lim = `${limitBasis} limit ${f(limit)} kWh/h`;
  const reasons: string[] = [];
  let verdict: Verdict, summary: string, next: string;
  if (before <= limit && after <= limit) {
    verdict = 'No excess found';
    summary = `Consumption was within the ${lim} before and after, so a ${change != null && change > 0 ? 'rise' : 'change'} here is not a security failure.`;
    next = x.hqHour && after > x.hqHour * PERF.tolerance ? 'Use is above HQ criteria but within RMS load: review the HQ criteria.' : 'No security action needed.';
  } else if (after <= limit) {
    verdict = drop >= PERF.minDrop ? 'Improved' : 'Partly improved';
    summary = `Consumption is now within the ${lim}.`;
    if (verdict === 'Partly improved') reasons.push(`The fall is only ${f(drop)}%, below the ${PERF.minDrop}% needed.`);
    next = 'Confirm with the next DISCO bill.';
  } else {
    verdict = drop >= PERF.minDrop ? 'Partly improved' : 'Not improved';
    summary = `Consumption is still ${f(after - limit)} kWh/h above the ${lim}.`;
    if (before <= limit) reasons.push('Use was within the limit at the 1st visit and went above it afterwards: a new load or connection.');
    else if (verdict === 'Partly improved') reasons.push(`Only ${f((before - after) / (before - limit) * 100)}% of the excess was removed.`);
    else reasons.push(`Use ${change != null && change > 0 ? `rose ${f(change)}%` : `fell only ${f(drop)}%`}; at least ${PERF.minDrop}% reduction is needed.`);
    if (peakShare != null && peakShare > PERF.peakShare) reasons.push(`${f(peakShare)}% of units were used in peak hours (5–10 pm): check owner evening use.`);
    if (x.hqHour && limitBasis === 'RMS') reasons.push('If telecom load was added (5G, MIMO, batteries), update the RMS load before blaming the site.');
    next = action ? 'Revisit: the connection may not be fully removed, or was reconnected. Escalate to the owner.' : 'Take and log a security action, then visit again.';
  }
  const credit = verdict !== 'No excess found';
  if (credit && !action) reasons.push(x.actions ? 'No action is logged between the two visits, so the result cannot be credited to security.' : 'The action log could not be loaded, so the security action is not confirmed.');
  if (credit && x.baselineDoubt) reasons.push(x.baselineDoubt);
  const provisional = credit && (!action || !!x.baselineDoubt);
  const short = verdict === 'No excess found' ? `Within ${limitBasis} limit at both visits`
    : verdict === 'Improved' ? (!x.actions ? 'Action log not loaded' : !action ? 'Within limit, but no action logged' : x.baselineDoubt ? 'Within limit; confirm with next bill' : `Now within ${limitBasis} limit`)
    : after <= limit ? `Within limit, but fell under ${PERF.minDrop}%`
    : before <= limit ? 'New excess after the 1st visit'
    : `Still ${f(after - limit)} kWh/h above ${limitBasis} limit${peakShare != null && peakShare > PERF.peakShare ? ', high peak-hour use' : ''}`;
  return { ...out, short, verdict, provisional, summary, reasons, next, savingMonth: before > limit && after < before && !x.baselineDoubt ? (before - after) * PERF.hoursPerMonth : null };
}

/** YES / NO answer shown to the user. Sites that were never high, or cannot be compared yet, get neither. */
export const ANSWER: Record<Verdict, string> = {
  'Improved': 'YES', 'Partly improved': 'YES, PARTLY', 'Not improved': 'NO', 'No excess found': 'NOT HIGH BEFORE', 'Cannot evaluate': 'NOT YET KNOWN',
};
/** Change in units over a 720 h month at the two measured rates: negative = less units, positive = extra units. */
export const unitsChange = (p: Perf): number | null => p.before == null || p.after == null ? null : (p.after - p.before) * PERF.hoursPerMonth;
