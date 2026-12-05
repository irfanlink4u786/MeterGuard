// Unit checks of the verdict engine with hand-calculated numbers.
//   node --experimental-strip-types test/verdict.test.ts
import { evaluate, bandOf, guessMultiplier } from '../../shared/verdict.ts';

let pass = 0, fail = 0;
const near = (a: number | null, b: number, eps = 1e-6) => a !== null && Math.abs(a - b) < eps;
const ok = (name: string, c: boolean, v?: unknown) => { c ? pass++ : fail++; console.log(c ? '  ✓' : '  ✗', name, c ? '' : JSON.stringify(v)); };

// HQ 3,420 kWh/month -> 4.75 kWh/h. RMS 4.5 kWh/h. R0 on 1 Dec 00:00 at 10,000; bill reading due 31 Dec 00:00 (720 h).
const base = { hqMonthlyKwh: 3420, rmsKwhPerHour: 4.5, r0At: '2026-12-01T00:00:00Z', r0Total: 10000, nextReadingAt: '2026-12-31T00:00:00Z' };

let v = evaluate({ ...base, latestAt: '2026-12-06T00:00:00Z', latestTotal: 10540 });           // 540 kWh in 120 h = 4.5 kWh/h
ok('normal: 4.5 kWh/h vs HQ 4.75', v.verdict === 'NORMAL' && near(v.actualPerHour, 4.5) && near(v.hqPerHour, 4.75), v);
ok('projected = 540 + 4.5 × 600 h = 3,240', near(v.projectedKwh, 3240) && v.billWillBeHigh === false && v.projectedBand === '2,000–4,000', v);

v = evaluate({ ...base, latestAt: '2026-12-06T00:00:00Z', latestTotal: 11200 });                // 1,200 in 120 h = 10 kWh/h
ok('theft: 10 kWh/h > HQ and > RMS', v.verdict === 'THEFT_SUSPECT' && near(v.actualPerHour, 10), v);
ok('excess load 5.5 kWh/h, avoidable 5.5 × 600 = 3,300 kWh = PKR 181,500', near(v.excessLoadPerHour, 5.5) && near(v.avoidableKwhIfFixedNow, 3300) && near(v.avoidablePkrIfFixedNow, 181500), v);
ok('projected 1,200 + 10 × 600 = 7,200 (6,000–8,000 band), bill high', near(v.projectedKwh, 7200) && v.projectedBand === '6,000–8,000' && v.billWillBeHigh === true, v);

v = evaluate({ ...base, rmsKwhPerHour: 6.2, latestAt: '2026-12-06T00:00:00Z', latestTotal: 10720 }); // 6 kWh/h, RMS 6.2
ok('criteria revision: 6 kWh/h above HQ but within RMS', v.verdict === 'CRITERIA_REVISION', v);

v = evaluate({ ...base, rmsKwhPerHour: null, latestAt: '2026-12-06T00:00:00Z', latestTotal: 10720 });
ok('high with RMS missing', v.verdict === 'HIGH_NO_RMS', v);

v = evaluate({ ...base });
ok('baseline only -> awaiting reading', v.verdict === 'AWAITING_READING' && v.projectedKwh === null, v);
v = evaluate({ hqMonthlyKwh: 3420, rmsKwhPerHour: 4.5 });
ok('nothing -> no data', v.verdict === 'NO_DATA', v);

v = evaluate({ ...base, previousAt: '2026-12-03T00:00:00Z', previousTotal: 10300, latestAt: '2026-12-05T00:00:00Z', latestTotal: 10300 });
ok('register unchanged for 48 h -> meter fault', v.verdict === 'METER_FAULT', v);

v = evaluate({ ...base, previousAt: '2026-12-05T00:00:00Z', previousTotal: 10400, latestAt: '2026-12-06T00:00:00Z', latestTotal: 10640 });
ok('recent jump: last 24 h at 10 kWh/h vs 5.33 average', v.recentJump && near(v.recentPerHour, 10), v);

// Without a bill baseline: two field readings, 30-day projection.
v = evaluate({ hqMonthlyKwh: 3420, rmsKwhPerHour: 4.5, previousAt: '2026-12-01T00:00:00Z', previousTotal: 500, latestAt: '2026-12-02T03:00:00Z', latestTotal: 600.85 });
ok('two readings only: 100.85 kWh in 27 h, × 720 h', near(v.actualPerHour, 100.85 / 27) && near(v.projectedKwh, 100.85 / 27 * 720), v);

// DISCO excessive units: previous bill reading 8,000 -> this bill reading 10,000 = 2,000 kWh metered, billed 4,500.
v = evaluate({ ...base, prevR0At: '2026-11-01T00:00:00Z', prevR0Total: 8000, billedLastKwh: 4500 });
ok('DISCO excess 2,500 kWh flagged', v.discoExcessFlag && near(v.discoExcessKwh, 2500) && near(v.discoMeasuredKwh, 2000), v);
v = evaluate({ ...base, prevR0At: '2026-11-01T00:00:00Z', prevR0Total: 8000, billedLastKwh: 2150 });
ok('billed within 10 % of meter -> not flagged', !v.discoExcessFlag, v);
v = evaluate({ ...base, multiplier: 2, latestAt: '2026-12-06T00:00:00Z', latestTotal: 10270 });
ok('CT multiplier 2 applied: 270 × 2 ÷ 120 = 4.5', near(v.actualPerHour, 4.5), v);

v = evaluate({ hqMonthlyKwh: 4843, rmsKwhPerHour: null, previousAt: '2026-11-01T11:39:00Z', previousTotal: 169002.8, latestAt: '2026-11-03T15:43:00Z', latestTotal: 16933079 });
ok('typo 16,933,079 (real site 41414) -> check reading, no projection', v.verdict === 'CHECK_READING' && v.projectedKwh === null, v);
v = evaluate({ hqMonthlyKwh: 3420, rmsKwhPerHour: 4.5, previousAt: '2026-12-01T00:00:00Z', previousTotal: 1000, latestAt: '2026-12-02T00:00:00Z', latestTotal: 1576 });
ok('24 kWh/h (heavy AC theft) is still theft, not an entry error', v.verdict === 'THEFT_SUSPECT', v);
ok('no baseline: avoidable = excess × 720 h (per month)', v.avoidableBasis === 'month' && near(v.avoidableKwhIfFixedNow, (24 - 4.5) * 720), v);
ok('site 4242: billed 25.5 kWh/h vs register 1.24 kWh/h -> CT ×20', guessMultiplier(18360 / 720, 27.7 / 22.3) === 20);
ok('no multiplier when bill and register agree', guessMultiplier(4.6, 4.5) === null);
ok('bands', bandOf(1999) === 'Below 2,000' && bandOf(2000) === '2,000–4,000' && bandOf(8000) === 'Above 8,000');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
