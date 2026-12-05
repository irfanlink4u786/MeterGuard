// MeterGuard verdict engine — the single place where the billing intelligence lives.
// Used by the Worker API (running-bill list, exports) and by the web app (instant verdict after a reading).
//
// Inputs per site:
//   HQ criteria    : locked monthly kWh approved by HQ  -> HQ kWh/h = monthly / 720 h
//   RMS            : telecom + battery-charging load measured every 5 min by ZTE CSU / Huawei SMU (kWh/h).
//                    RMS never includes the owner's load, so field consumption above RMS is non-telecom load.
//   R0             : bill reading date and total register from the latest DISCO bill (replaces the first visit)
//   field readings : total register snapshots taken on site visits (peak + off-peak + total)
//
// Logic (all thresholds below, shown to users in the app):
//   actual kWh/h   = (latest total − R0 total) × multiplier ÷ hours between them
//   recent kWh/h   = (latest total − previous total) × multiplier ÷ hours between the last two readings
//   projected bill = units already consumed since R0 + actual kWh/h × hours left to the next bill reading date
//   verdict        : NORMAL            actual ≤ HQ × 1.10
//                    THEFT_SUSPECT     actual > HQ × 1.10 and actual > RMS × 1.10  (load that RMS cannot see)
//                    CRITERIA_REVISION actual > HQ × 1.10 but ≤ RMS × 1.10        (genuine telecom load growth)
//                    HIGH_NO_RMS       actual > HQ × 1.10 and no RMS value to separate the cause
//                    METER_FAULT       register did not advance over ≥ 24 h although the site draws load
//                    CHECK_READING     implausible rate (> 40 kWh/h and > 8 × HQ/RMS): almost always a typing error
//                    AWAITING_READING  bill baseline (R0) present, no field reading yet in this cycle
//                    NO_DATA           neither a baseline nor two readings
//   DISCO excess   : units billed for the previous cycle − units the meter actually advanced between the two
//                    bill readings; flagged when the difference is > 10 % and > 300 kWh.

export const RULES = {
  hoursPerMonth: 720,
  tolerance: 1.10,          // 10 % allowance over HQ or RMS before flagging
  stuckMinHours: 24,        // meter not advancing for this long = suspect faulty meter
  implausibleKwhPerHour: 40, // no telecom site plus owner load reaches this; treat as an entry error
  implausibleFactor: 8,      // ... or 8 × the larger of HQ and RMS per hour
  discoExcessPct: 1.10,
  discoExcessMinKwh: 300,
  pkrPerKwh: 55,
  dcVolts: 50,              // RMS load in amps -> kW = 50 V × A ÷ 1000; monthly kWh = kW × 30 × 24
  bands: [
    { name: 'Below 2,000', min: 0, max: 2000 },
    { name: '2,000–4,000', min: 2000, max: 4000 },
    { name: '4,000–6,000', min: 4000, max: 6000 },
    { name: '6,000–8,000', min: 6000, max: 8000 },
    { name: 'Above 8,000', min: 8000, max: Infinity },
  ],
} as const;

export type Verdict = 'NORMAL' | 'THEFT_SUSPECT' | 'CRITERIA_REVISION' | 'HIGH_NO_RMS' | 'METER_FAULT' | 'CHECK_READING' | 'AWAITING_READING' | 'NO_DATA';

export const VERDICT_INFO: Record<Verdict, { label: string; tone: 'ok' | 'bad' | 'warn' | 'info' | 'muted'; action: string }> = {
  NORMAL: { label: 'Normal', tone: 'ok', action: 'Consumption within HQ criteria. No action.' },
  THEFT_SUSPECT: { label: 'CP theft suspected', tone: 'bad', action: 'Field load is above the RMS telecom load. Inspect the premises for owner connections with security, disconnect and record written undertaking before month end.' },
  CRITERIA_REVISION: { label: 'Criteria revision', tone: 'warn', action: 'Telecom load (RMS) itself is above HQ criteria (MIMO / TDD 5G / Li-ion BB / traffic). Submit a criteria revision request with phase-load evidence.' },
  HIGH_NO_RMS: { label: 'High – RMS missing', tone: 'warn', action: 'Consumption above HQ criteria and RMS data is not available. Restore RMS or measure phase loads to separate telecom load from owner load.' },
  METER_FAULT: { label: 'Meter not advancing', tone: 'bad', action: 'Register is not advancing while the site is on CP. Raise CP meter replacement with the DISCO to avoid average (estimated) billing.' },
  CHECK_READING: { label: 'Check reading', tone: 'warn', action: 'The calculated consumption is not physically possible for this site — most likely a typing error in a register value. Compare the entry with the total-register photo and take a fresh reading.' },
  AWAITING_READING: { label: 'Awaiting field reading', tone: 'info', action: 'Bill baseline loaded. Take a field reading (peak, off-peak, total) to compute the running bill.' },
  NO_DATA: { label: 'No baseline', tone: 'muted', action: 'Upload the latest bill (reading date + total register) or take two field readings.' },
};

export interface SiteInputs {
  hqMonthlyKwh: number | null;
  rmsKwhPerHour: number | null;
  multiplier?: number | null;
  r0At?: string | null; r0Total?: number | null; nextReadingAt?: string | null; billedLastKwh?: number | null;
  prevR0At?: string | null; prevR0Total?: number | null;     // baseline of the previous billing cycle (for DISCO check)
  latestAt?: string | null; latestTotal?: number | null;     // latest field reading (within the cycle when a cycle exists)
  previousAt?: string | null; previousTotal?: number | null; // reading before the latest one
  readingsInCycle?: number;
}

export interface SiteVerdict {
  verdict: Verdict;
  hqPerHour: number | null;
  rmsPerHour: number | null;
  actualPerHour: number | null;
  recentPerHour: number | null;
  hoursObserved: number | null;
  unitsSinceR0: number | null;
  hoursToNextBill: number | null;
  projectedKwh: number | null;
  projectedBand: string | null;
  projectedVsHqKwh: number | null;
  excessLoadPerHour: number | null;          // actual − RMS when theft suspected
  avoidableKwhIfFixedNow: number | null;     // excess load × hours left in the cycle
  avoidablePkrIfFixedNow: number | null;
  discoMeasuredKwh: number | null;
  discoExcessKwh: number | null;
  discoExcessFlag: boolean;
  recentJump: boolean;                       // last interval ≥ 30 % above the cycle average
  avoidableBasis: 'cycle' | 'month' | null;  // 'month' when no bill baseline gives the remaining hours
  billWillBeHigh: boolean | null;
}

const hoursBetween = (a?: string | null, b?: string | null) => a && b ? (Date.parse(b) - Date.parse(a)) / 3_600_000 : null;
const num = (v: unknown) => v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
export const bandOf = (kwh: number | null) => kwh === null ? null : RULES.bands.find(b => kwh >= b.min && kwh < b.max)?.name ?? null;

export function evaluate(i: SiteInputs): SiteVerdict {
  const mult = num(i.multiplier) ?? 1;
  const hq = num(i.hqMonthlyKwh), hqPerHour = hq && hq > 0 ? hq / RULES.hoursPerMonth : null;
  const rmsPerHour = num(i.rmsKwhPerHour) && num(i.rmsKwhPerHour)! > 0 ? num(i.rmsKwhPerHour) : null;
  const r0Total = num(i.r0Total), latestTotal = num(i.latestTotal), previousTotal = num(i.previousTotal);

  // Window for the average rate: R0 -> latest reading, or previous -> latest reading when there is no baseline.
  let unitsSinceR0: number | null = null, hoursObserved: number | null = null;
  const startAt = i.r0At && r0Total !== null ? i.r0At : i.previousAt, startTotal = i.r0At && r0Total !== null ? r0Total : previousTotal;
  if (startAt && i.latestAt && startTotal !== null && latestTotal !== null) {
    const h = hoursBetween(startAt, i.latestAt);
    if (h && h > 0 && latestTotal >= startTotal) { hoursObserved = h; unitsSinceR0 = (latestTotal - startTotal) * mult; }
  }
  const actualPerHour = unitsSinceR0 !== null && hoursObserved ? unitsSinceR0 / hoursObserved : null;

  let recentPerHour: number | null = null, recentHours: number | null = null;
  if (i.previousAt && i.latestAt && previousTotal !== null && latestTotal !== null && latestTotal >= previousTotal) {
    recentHours = hoursBetween(i.previousAt, i.latestAt);
    if (recentHours && recentHours > 0) recentPerHour = (latestTotal - previousTotal) * mult / recentHours;
  }

  // Projection to the next bill reading date (or a 30-day month when no cycle is loaded).
  let hoursToNextBill: number | null = null, projectedKwh: number | null = null;
  if (actualPerHour !== null) {
    if (i.r0At && i.nextReadingAt && unitsSinceR0 !== null) {
      hoursToNextBill = Math.max(0, hoursBetween(i.latestAt, i.nextReadingAt) ?? 0);
      projectedKwh = unitsSinceR0 + actualPerHour * hoursToNextBill;
    } else {
      projectedKwh = actualPerHour * RULES.hoursPerMonth;
    }
  }

  // DISCO excessive units: what the last bill charged vs what the meter advanced between the two bill readings.
  let discoMeasuredKwh: number | null = null, discoExcessKwh: number | null = null;
  const prevR0Total = num(i.prevR0Total), billed = num(i.billedLastKwh);
  if (prevR0Total !== null && r0Total !== null && r0Total >= prevR0Total && billed !== null) {
    discoMeasuredKwh = (r0Total - prevR0Total) * mult;
    discoExcessKwh = billed - discoMeasuredKwh;
  }
  const discoExcessFlag = discoExcessKwh !== null && discoMeasuredKwh !== null &&
    billed! > discoMeasuredKwh * RULES.discoExcessPct && discoExcessKwh > RULES.discoExcessMinKwh;

  const T = RULES.tolerance;
  const stuck = latestTotal !== null && previousTotal !== null && latestTotal === previousTotal &&
    (recentHours ?? hoursBetween(i.previousAt, i.latestAt) ?? 0) >= RULES.stuckMinHours && (rmsPerHour ?? hqPerHour ?? 0) > 0;
  let verdict: Verdict;
  const ref = Math.max(hqPerHour ?? 0, rmsPerHour ?? 0);
  const implausible = actualPerHour !== null && actualPerHour > RULES.implausibleKwhPerHour && (ref === 0 || actualPerHour > ref * RULES.implausibleFactor);
  if (stuck) verdict = 'METER_FAULT';
  else if (implausible) verdict = 'CHECK_READING';
  else if (actualPerHour === null) verdict = i.r0At && r0Total !== null ? 'AWAITING_READING' : 'NO_DATA';
  else if (hqPerHour === null) verdict = rmsPerHour !== null && actualPerHour > rmsPerHour * T ? 'THEFT_SUSPECT' : 'NORMAL';
  else if (actualPerHour <= hqPerHour * T) verdict = 'NORMAL';
  else if (rmsPerHour === null) verdict = 'HIGH_NO_RMS';
  else if (actualPerHour > rmsPerHour * T) verdict = 'THEFT_SUSPECT';
  else verdict = 'CRITERIA_REVISION';

  if (implausible) { projectedKwh = null; hoursToNextBill = null; }
  const excessLoadPerHour = verdict === 'THEFT_SUSPECT' && rmsPerHour !== null && actualPerHour !== null ? actualPerHour - rmsPerHour : null;
  // With a bill baseline: units still to be billed this cycle. Without one: one month of excess load.
  const avoidableKwhIfFixedNow = excessLoadPerHour !== null ? excessLoadPerHour * (hoursToNextBill ?? RULES.hoursPerMonth) : null;

  return {
    verdict, hqPerHour, rmsPerHour, actualPerHour, recentPerHour, hoursObserved, unitsSinceR0, hoursToNextBill,
    projectedKwh, projectedBand: bandOf(projectedKwh), projectedVsHqKwh: projectedKwh !== null && hq ? projectedKwh - hq : null,
    excessLoadPerHour, avoidableKwhIfFixedNow, avoidableBasis: avoidableKwhIfFixedNow === null ? null : hoursToNextBill === null ? 'month' : 'cycle', avoidablePkrIfFixedNow: avoidableKwhIfFixedNow === null ? null : avoidableKwhIfFixedNow * RULES.pkrPerKwh,
    discoMeasuredKwh, discoExcessKwh, discoExcessFlag,
    recentJump: recentPerHour !== null && actualPerHour !== null && actualPerHour > 0 && recentPerHour > actualPerHour * 1.3,
    billWillBeHigh: projectedKwh === null || hq === null ? null : projectedKwh > hq * T,
  };
}

/** Common CT meter multipliers on DISCO bills. */
export const CT_FACTORS = [5, 10, 15, 20, 25, 30, 40, 50, 60, 80, 100, 120, 150, 200];
/**
 * When the register is read without its multiplier, billed kWh/h ÷ field kWh/h lands close to a CT factor.
 * Returns that factor when the match is within 12 % and the ratio is well above 1, else null.
 */
export function guessMultiplier(billedPerHour: number | null, fieldPerHour: number | null): number | null {
  if (!billedPerHour || !fieldPerHour || fieldPerHour <= 0) return null;
  const ratio = billedPerHour / fieldPerHour;
  if (ratio < 4) return null;
  const best = CT_FACTORS.reduce((a, f) => Math.abs(ratio / f - 1) < Math.abs(ratio / a - 1) ? f : a);
  return Math.abs(ratio / best - 1) <= 0.12 ? best : null;
}
