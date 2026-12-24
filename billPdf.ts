// Reads a DISCO (LESCO / FESCO / GEPCO / MEPCO) electricity bill PDF in the browser and finds the
// meter reading date and the present register readings. Bills are tables: a label (READING DATE,
// PRESENT READING, MF ...) with its value in the same column on the line below, or to its right.
// Works on bills that contain text (online/duplicate bills). Scanned photos have no text to read.

export type BillFields = {
  photoPeak?: number | null;
  photoOffPeak?: number | null;
  adjustment?: number | null;
  meterNumber?: string | null;
  meterStatus?: string | null;
  qr?: string | null;
  readingDate: string | null;   // yyyy-mm-dd
  readingTime?: string | null;  // HH:MM from the meter reader's photo stamp on the bill
  printedReadingDate?: string | null; // the date printed on the bill, when the photo stamp gives a different day
  issueDate: string | null;     // yyyy-mm-dd
  billMonth: string | null;     // yyyy-mm
  total: number | null;         // present total register
  peak: number | null;          // present peak register (time-of-use meters)
  offPeak: number | null;       // present off-peak register
  mf: number | null;            // multiplying factor
  units: number | null;         // units billed this month
  reference: string | null;     // consumer reference number
  consumerId?: string | null;   // DISCO consumer / customer ID
  history?: HistoryLine[];      // the bill's own 12-month BILL HISTORY table
  found: string[];              // what was read, for the on-screen note
  hasText: boolean;
  verified: boolean;            // present - previous x MF matches the units printed on the bill
  note: string | null;          // meter replaced, a value rebuilt from units, ...
  estimated: boolean;           // present = previous but units were billed: the meter was not read
};

type Item = { str: string; x0: number; x1: number; y: number; page: number };
type Line = { page: number; y: number; items: Item[]; text: string; starts: number[] };

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const NUM = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$|^\d+(?:\.\d+)?$/;
const DATE_RE = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b|\b(\d{1,2})[\s\-\/.]{0,3}([A-Za-z]{3,4})[\s\-\/.,']{0,3}(\d{4}|\d{2})\b|\b(\d{1,2})[\-\/.](\d{1,2})[\-\/.](\d{4}|\d{2})\b/;
const MONTH_RE = /\b([A-Za-z]{3,4})[\s\-\/.,']{0,3}(\d{4}|\d{2})\b|\b(\d{1,2})[\/\-](\d{4})\b/;

const pad = (n: number) => String(n).padStart(2, '0');
const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
const num = (s: string) => Number(s.replace(/,/g, ''));

/** OCR often reads the letter O as zero and runs the day into the month: "310CT 26" -> "31 OCT 26". */
const MONTH_FIX: Record<string, string> = { '0': 'O', '1': 'I', '5': 'S', '8': 'B', '6': 'G', '4': 'A' };
export function fixOcrDate(s: string): string {
  return s.replace(/\b(\d{1,2})?([A-Z0-9]{3,4})(?=[\s\-\/.,']*\d{2,4}\b)/gi, (all, d: string | undefined, mon: string) => {
    if (/^\d+$/.test(mon)) return all;
    const fixed = mon.toUpperCase().replace(/[0-9]/g, c => MONTH_FIX[c] ?? c);
    return fixed.toLowerCase() in MONTHS ? (d ? d + ' ' : '') + fixed : all;
  });
}

export function parseDate(raw: string): string | null {
  const m = fixOcrDate(raw).match(DATE_RE);
  if (!m) return null;
  let d: number, mo: number, y: number;
  if (m[1]) { y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]); }
  else if (m[4]) { d = Number(m[4]); y = year(m[6]); mo = MONTHS[m[5].toLowerCase()] ?? 0; }
  else { d = Number(m[7]); mo = Number(m[8]); y = year(m[9]); }
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= new Date().getFullYear() - 2 && y <= new Date().getFullYear() + 1)) return null;
  const iso = `${y}-${pad(mo)}-${pad(d)}`;
  return new Date(iso + 'T00:00:00Z').toISOString().slice(0, 10) === iso ? iso : null;
}

export function parseMonth(raw: string): string | null {
  const m = fixOcrDate(raw).replace(/\b([A-Z0-9]{3})(?=\s*\d{2}\b)/gi, x => fixOcrDate(x + ' 26').slice(0, -3)).match(MONTH_RE);
  if (!m) return null;
  const okYear = (y: number) => y >= new Date().getFullYear() - 2 && y <= new Date().getFullYear() + 1;
  if (m[3]) { const mo = Number(m[3]); return mo >= 1 && mo <= 12 && okYear(Number(m[4])) ? `${m[4]}-${pad(mo)}` : null; }
  const mo = MONTHS[m[1].toLowerCase()];
  return mo && okYear(year(m[2])) ? `${year(m[2])}-${pad(mo)}` : null;
}

function toLines(items: Item[]): Line[] {
  const sorted = [...items].sort((a, b) => a.page - b.page || b.y - a.y || a.x0 - b.x0);
  const lines: Line[] = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    if (last && last.page === it.page && Math.abs(last.y - it.y) <= 3) last.items.push(it);
    else lines.push({ page: it.page, y: it.y, items: [it], text: '', starts: [] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x0 - b.x0);
    let t = '';
    for (const it of l.items) { if (t) t += ' '; l.starts.push(t.length); t += it.str; }
    l.text = t;
  }
  return lines;
}

/** x-range of the text matched by `re` within a line. */
function span(line: Line, re: RegExp): { x0: number; x1: number; end: number } | null {
  const m = re.exec(line.text);
  if (!m) return null;
  const from = m.index, to = m.index + m[0].length;
  const hit = line.items.filter((_, i) => line.starts[i] < to && line.starts[i] + line.items[i].str.length > from);
  if (!hit.length) return null;
  return { x0: Math.min(...hit.map(h => h.x0)), x1: Math.max(...hit.map(h => h.x1)), end: to };
}

/** Text in the same column directly under a label (or right after it on the same line). */
function valueNear(lines: Line[], label: RegExp, value: RegExp, depth = 4): { text: string; match: RegExpMatchArray } | null {
  for (let i = 0; i < lines.length; i++) {
    const s = span(lines[i], label);
    if (!s) continue;
    const fix = value === DATE_RE ? fixOcrDate : (t: string) => t;
    const after = fix(lines[i].text.slice(s.end).replace(/^[\s:.\-]+/, ''));
    const same = after.match(value);
    if (same && same.index === 0) return { text: after, match: same };
    const width = s.x1 - s.x0, pad = Math.max(12, width * 0.35);
    for (let j = i + 1; j < lines.length && j <= i + depth && lines[j].page === lines[i].page; j++) {
      const cell = fix(lines[j].items.filter(it => it.x1 >= s.x0 - pad && it.x0 <= s.x1 + pad).map(it => it.str).join(' ').trim());
      const m = cell.match(value);
      if (m) return { text: cell, match: m };
    }
  }
  return null;
}

function numberInColumn(line: Line, x0: number, x1: number): number | null {
  const pad = Math.max(10, (x1 - x0) * 0.4);
  for (const it of line.items) {
    const c = (it.x0 + it.x1) / 2;
    const s = it.str.trim();
    if (c >= x0 - pad && c <= x1 + pad && NUM.test(s)) return num(s);
  }
  return null;
}

const center = (it: Item) => (it.x0 + it.x1) / 2;
const numOf = (s: string) => { const t = s.replace(/[^\d.,]/g, '').replace(/[.,]+$/, ''); return NUM.test(t) ? num(t) : null; };

/**
 * GEPCO / PITC "METER INFO" table: METER | TYPE | PREVIOUS | PRESENT | MF | UNITS.
 * The KWH row of a time-of-use meter has two stacked values per column: off-peak (O) on top, peak (P) below,
 * and UNITS reads "(O) 4454 (P) 934". In a meter-replacement month there are four rows: old and new meter
 * off-peak, then old and new meter peak; the new meter (previous reading 0) is the one the team reads next.
 * Each result is checked: (present - previous) x MF must add up to the units printed on the bill.
 */
type Table = { offPeak: number | null; peak: number | null; total: number | null; mf: number | null; units: number | null; verified: boolean; note: string | null; estimated: boolean };
function parseMeterTable(items: Item[]): Table | null {
  const pres = items.find(i => /^PRESENT$/i.test(i.str.trim()));
  if (!pres) return null;
  const head = items.filter(i => Math.abs(i.y - pres.y) <= 4);
  const prev = head.find(i => /^PREVIOUS$/i.test(i.str.trim()));
  const mfH = head.find(i => /^MF$/i.test(i.str.trim()));
  const unitsH = head.find(i => /^UNITS$/i.test(i.str.trim()));
  const kwh = items.find(i => /^KWH$/i.test(i.str.trim()) && i.y < pres.y && pres.y - i.y < 40);
  if (!prev || !kwh) return null;
  const kvarh = items.find(i => /^KVARH$/i.test(i.str.trim()) && i.y < kwh.y && kwh.y - i.y < 40);
  const bottom = kvarh ? kvarh.y + (kwh.y - kvarh.y) / 2 - 1 : kwh.y - 12;
  const inBlock = (i: Item) => i.y < pres.y - 2 && i.y > bottom;
  const colEnd = (h: Item, next?: Item) => (next ? next.x0 - 2 : h.x1 + 40);
  const column = (h: Item, next?: Item) => items.filter(i => inBlock(i) && !/[()]/.test(i.str) && center(i) >= h.x0 - 12 && center(i) <= colEnd(h, next))
    .map(i => ({ y: i.y, v: numOf(i.str) })).filter((r): r is { y: number; v: number } => r.v != null).sort((a, b) => b.y - a.y);
  const prevVals = column(prev, pres), presVals = column(pres, mfH);
  if (!presVals.length) return null;
  const mf = mfH ? column(mfH, unitsH).map(r => r.v).find(v => v > 0) ?? null : null;
  let uO: number | null = null, uP: number | null = null;
  if (unitsH) {
    const cell = items.filter(i => inBlock(i) && i.x0 >= unitsH.x0 - 25).sort((a, b) => a.x0 - b.x0).map(i => i.str).join(' ');
    const m = cell.match(/\(?\s*[O0Q]\s*\)?\s*([\d,]+)\D*?\(?\s*P\s*\)?\s*([\d,]+)/i);
    if (m) { uO = num(m[1]); uP = num(m[2]); }
  }
  const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, b * 0.002);
  let mfFound = mf;
  if (mfFound == null && presVals.length === 2 && prevVals.length === 2 && uO != null && uP != null) {
    const dO = presVals[0].v - prevVals[0].v, dP = presVals[1].v - prevVals[1].v;
    for (const f of [1, 2, 2.5, 4, 5, 8, 10, 12, 15, 16, 20, 24, 25, 30, 40, 50, 60, 80, 100, 120, 150, 160, 200, 240, 300, 400, 500, 600, 800, 1000])
      if (dO > 0 && dP > 0 && close(dO * f, uO) && close(dP * f, uP)) { mfFound = f; break; }
  }
  const k = mfFound ?? 1;
  const units = uO != null && uP != null ? uO + uP : null;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const out = (o: number, p: number, verified: boolean, note: string | null, estimated = false): Table => ({ offPeak: o, peak: p, total: r2(o + p), mf: mfFound, units, verified, note, estimated });

  // Meter replaced this month: old O, new O, old P, new P.
  if (presVals.length === 4) {
    const P = presVals.map(r => r.v);
    // Previous column: match each present row to the previous value on the same line; a missing one is a 0 (new meter).
    const Q = [0, 0, 0, 0], used = new Set<number>();
    const pairs = presVals.flatMap((r, i) => prevVals.map((q, j) => ({ i, j, d: Math.abs(q.y - r.y) }))).filter(x => x.d <= 3).sort((a, b) => a.d - b.d);
    const done = new Set<number>();
    for (const x of pairs) if (!done.has(x.i) && !used.has(x.j)) { Q[x.i] = prevVals[x.j].v; done.add(x.i); used.add(x.j); }
    const verified = uO != null && uP != null && close((P[0] - Q[0] + P[1] - Q[1]) * k, uO) && close((P[2] - Q[2] + P[3] - Q[3]) * k, uP);
    const nw = Q[1] === 0 && Q[3] === 0 ? 1 : Q[0] === 0 && Q[2] === 0 ? 0 : 1;
    return out(P[nw], P[2 + nw], verified, `Meter replaced this month. Starting reading is the new meter's (off-peak ${P[nw]}, peak ${P[2 + nw]}); old meter's final readings were ${P[1 - nw]} / ${P[3 - nw]}.`);
  }
  if (presVals.length >= 2) {
    const [o, p] = presVals;
    if (prevVals.length >= 2 && o.v === prevVals[0].v && p.v === prevVals[1].v && (units ?? 0) > 0)
      return out(o.v, p.v, false, `Meter not read: present readings equal last month's, yet ${units} units were billed (estimated / average billing). The register reading is last month's; raise with the DISCO.`, true);
    const verified = prevVals.length >= 2 && uO != null && uP != null && close((o.v - prevVals[0].v) * k, uO) && close((p.v - prevVals[1].v) * k, uP);
    return out(o.v, p.v, verified, verified || uO == null ? null : 'Readings do not match the units on the bill. Check them on the PDF.');
  }
  // One present value read but the bill shows two registers: rebuild the missing one from previous + units / MF.
  if (prevVals.length >= 2 && uO != null && uP != null) {
    const one = presVals[0];
    const isPeak = Math.abs(one.y - prevVals[1].y) < Math.abs(one.y - prevVals[0].y);
    const o = isPeak ? r2(prevVals[0].v + uO / k) : one.v, p = isPeak ? one.v : r2(prevVals[1].v + uP / k);
    const okRead = isPeak ? close((p - prevVals[1].v) * k, uP) : close((o - prevVals[0].v) * k, uO);
    return out(o, p, false, okRead ? `The ${isPeak ? 'off-peak' : 'peak'} present reading was not legible and was calculated as previous + units. Check it on the bill.` : 'Readings do not match the units on the bill. Check them on the PDF.');
  }
  const total = presVals[0].v;
  const verified = prevVals.length >= 1 && uO != null && uP == null && close((total - prevVals[0].v) * k, uO);
  return { offPeak: null, peak: null, total, mf: mfFound, units: uO, verified, note: null, estimated: false };
}

/**
 * LESCO MDI bill "METER INFO": MF | KWH PREVIOUS | KWH PRESENT | KVARH PREVIOUS | KVARH PRESENT | MDI PRESENT,
 * two rows (off-peak on top, peak below), then UNITS CONSUMED "(O)3266 (P)491" under the kWh columns.
 * Only the kWh columns (the first PREVIOUS / PRESENT on the header line) are used.
 */
function parseLescoMdi(items: Item[]): Table | null {
  const heads = items.filter(i => /^PRESENT$/i.test(i.str.trim()));
  if (heads.length < 3) return null;
  const headY = heads.sort((a, b) => a.x0 - b.x0)[0].y;
  // OCR can report the same word twice at nearly the same spot: keep one per column.
  const uniq = (xs: Item[]) => xs.sort((a, b) => a.x0 - b.x0).filter((x, i, arr) => i === 0 || x.x0 - arr[i - 1].x0 > 15);
  const line = items.filter(i => Math.abs(i.y - headY) <= 4);
  const pres = uniq(line.filter(i => /^PRESENT$/i.test(i.str.trim())));
  const prevs = uniq(line.filter(i => /^PREVIOUS$/i.test(i.str.trim())));
  const mfH = line.find(i => /^MF$/i.test(i.str.trim()));
  // LESCO MDI layout: PREVIOUS PRESENT (kWh) PREVIOUS PRESENT (kVArh) PRESENT (MDI) on one header line.
  if (pres.length < 3 || prevs.length < 2 || !(prevs[0].x0 < pres[0].x0 && pres[0].x0 < prevs[1].x0 && prevs[1].x0 < pres[1].x0)) return null;
  const unitsH = items.filter(i => /^(UNITS|CONSUMED)/i.test(i.str.trim()) && i.y < headY && headY - i.y < 140).sort((a, b) => b.y - a.y)[0];
  if (!unitsH) return null;
  const inRows = (i: Item) => i.y < headY - 4 && i.y > unitsH.y + 6;
  const col = (x0: number, x1: number) => items.filter(i => inRows(i) && center(i) >= x0 && center(i) <= x1)
    .map(i => ({ y: i.y, v: numOf(i.str) })).filter((r): r is { y: number; v: number } => r.v != null).sort((a, b) => b.y - a.y);
  const prevVals = col(prevs[0].x0 - 20, pres[0].x0 - 4), presVals = col(pres[0].x0 - 12, prevs[1].x0 - 4);
  const mfVals = mfH ? col(mfH.x0 - 25, prevs[0].x0 - 21).map(r => r.v).filter(v => v > 0 && v <= 1000) : [];
  // Units: the first "(O) n (P) m" on the units line (the kWh block is the left-most).
  // The kWh units cell sits under MF / PREVIOUS / PRESENT; the KVARH units cell starts under the second PREVIOUS.
  const uLine = items.filter(i => Math.abs(i.y - unitsH.y) <= 12 && i.x0 > unitsH.x1 && center(i) < prevs[1].x0 - 8).sort((a, b) => a.x0 - b.x0).map(i => i.str).join(' ');
  // OCR reads 0 as O/Q/D and 8 as B in these grey cells; a wrong guess fails the units check below and goes to review.
  const digits = (s: string) => num(s.replace(/[OoQD]/g, '0').replace(/[Il|]/g, '1').replace(/S/g, '5').replace(/B/g, '8'));
  const um = uLine.match(/\(\s*[O0Q]\s*\)\s*([\dOoQDBSIl|,.]+)\s*\(?\s*P\s*\)?\s*([\dOoQDBSIl|,.]+)/);
  const uO = um ? digits(um[1]) : null, uP = um ? digits(um[2]) : null;
  if (presVals.length === 1 && prevVals.length === 1 && mfVals.length === 1) {
    // Single-register LESCO MDI: kWh units are printed as a plain number, not O/P.
    const candidates = items.filter(i => i.page === unitsH.page && Math.abs(i.y - unitsH.y) <= 16 && center(i) > unitsH.x1 && center(i) < prevs[1].x0 && NUM.test(i.str.trim())).map(i => num(i.str.trim()));
    const mf = mfVals[0], total = presVals[0].v, previous = prevVals[0].v;
    const expected = (total - previous) * mf;
    const units = candidates.length === 1 ? candidates[0] : null;
    const verified = units != null && expected >= 0 && Math.abs(expected - units) <= Math.max(2, units * 0.002);
    return {offPeak:null,peak:null,total,mf,units,verified,estimated:total===previous && (units??0)>0,note:verified?null:'Single-register bill: check printed units and multiplication factor.'};
  }
  if (presVals.length < 2) return null;
  const mf = mfVals[0] ?? 1;
  const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, b * 0.002);
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const [o, p] = presVals;
  const units = uO != null && uP != null ? uO + uP : null;
  const base = { offPeak: o.v, peak: p.v, total: r2(o.v + p.v), mf, units, estimated: false };
  if (presVals.length > 2) return { ...base, verified: false, note: 'The meter table has more than two rows (meter replaced?). Check the readings on the bill.' };
  if (prevVals.length === 2 && (uO == null || uP == null) && mfVals.length >= 1 && mfVals.every(v=>v===mf)) {
    const expected = r2((o.v-prevVals[0].v+p.v-prevVals[1].v)*mf);
    const candidates = items.filter(i=>i.page===unitsH.page && Math.abs(i.y-unitsH.y)<=16 && center(i)>unitsH.x1 && center(i)<prevs[1].x0-8 && /^\d[\d,]*(?:\.\d+)?$/.test(i.str.trim())).map(i=>num(i.str.trim()));
    if(o.v>=prevVals[0].v && p.v>=prevVals[1].v && expected>0 && candidates.length===1 && candidates[0]!=null && close(expected,candidates[0])) return {...base,units:candidates[0],verified:true,note:null};
    if(o.v>=prevVals[0].v && p.v>=prevVals[1].v && expected>0 && candidates.length===0) return {...base,units:expected,verified:false,note:'Units calculated from previous and present readings × MF; printed units not independently verified.'};
  }
  if (prevVals.length < 2 || uO == null || uP == null) return { ...base, verified: false, note: 'Units on the bill could not be read, so the readings were not checked. Compare them with the PDF.' };
  const same = o.v === prevVals[0].v && p.v === prevVals[1].v;
  if (same && units! > 0) return { ...base, verified: false, estimated: true, note: `Meter not read: present readings equal last month's, yet ${units} units were billed (estimated / average billing). Raise with LESCO.` };
  const verified = close((o.v - prevVals[0].v) * mf, uO) && close((p.v - prevVals[1].v) * mf, uP);
  if (!verified) return { ...base, verified, note: 'Readings do not match the units on the bill. Check them on the PDF.' };
  if (same) return { ...base, verified, note: 'Zero units on this bill: present = previous reading. The site is either off, disconnected or the meter is stuck — check before relying on it.' };
  return { ...base, verified, note: null };
}

export type HistoryLine = { month: string; kwh: number | null; mdi: number | null; bill: number | null; payment: number | null };
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** "SEP25" (OCR may read O as 0) -> "2025-09". */
function histMonth(s: string): string | null {
  const m = s.trim().toUpperCase().match(/^([A-Z0]{3,4})[-' ]?(\d{2})$/);
  if (!m) return null;
  const i = MON.indexOf(m[1].slice(-3).replace(/0/g, 'O'));
  return i < 0 ? null : `20${m[2]}-${String(i + 1).padStart(2, '0')}`;
}
/**
 * The 12-month BILL HISTORY table printed on DISCO bills: MONTH | MDI | KWH UNITS | BILL (RS.) | PAYMENT (RS.), in two
 * halves side by side. Each number on a month's line goes to the column whose header is nearest.
 */
export function parseBillHistory(items: Item[]): HistoryLine[] {
  const months = items.filter(i => /^MONTH$/i.test(i.str.trim()));
  for (const mh of months) {
    const line = items.filter(i => Math.abs(i.y - mh.y) <= 4);
    const kwh = line.filter(i => /^(KWH|UNITS?$)/i.test(i.str.trim()));
    if (!kwh.length) continue;
    const heads = line.filter(i => /^MONTH$/i.test(i.str.trim())).sort((a, b) => a.x0 - b.x0);
    const col = (re: RegExp) => line.filter(i => re.test(i.str.trim())).map(center);
    const cols = { mdi: col(/^MDI$/i), kwh: kwh.map(center), bill: col(/^BILL$/i), payment: col(/^PAYMENT$/i) };
    // OCR can miss a heading in one half: copy its position from the other half, shifted by the MONTH heading offset.
    if (heads.length === 2) {
      const [l, r] = heads, d = r.x0 - l.x0;
      for (const k of Object.keys(cols) as (keyof typeof cols)[]) {
        const inL = cols[k].filter(x => x < r.x0), inR = cols[k].filter(x => x >= r.x0);
        if (!inL.length && inR.length) cols[k].push(...inR.map(x => x - d));
        if (!inR.length && inL.length) cols[k].push(...inL.map(x => x + d));
      }
    }
    const out = new Map<string, HistoryLine>();
    for (const t of items) {
      const month = histMonth(t.str);
      if (!month || t.y >= mh.y - 2 || mh.y - t.y > 130) continue;
      const half = heads.filter(h => h.x0 <= t.x0 + 6).pop() ?? heads[0];
      const next = heads.find(h => h.x0 > half.x0 + 20);
      const row: HistoryLine = { month, kwh: null, mdi: null, bill: null, payment: null };
      for (const v of items) {
        if (Math.abs(v.y - t.y) > 3.5 || v.x0 <= t.x1 || (next && v.x0 >= next.x0 - 4)) continue;
        let n = numOf(v.str);
        if (n == null) continue;
        if (/^-/.test(v.str.trim())) n = -n;
        const c = center(v);
        let best: keyof typeof cols | null = null, dist = Infinity;
        for (const k of Object.keys(cols) as (keyof typeof cols)[]) for (const x of cols[k]) {
          if (x < half.x0 || (next && x >= next.x0)) continue;
          const d = Math.abs(x - c); if (d < dist) { dist = d; best = k; }
        }
        if (best && dist < 30 && row[best] == null) row[best] = n;
      }
      if (row.kwh != null && !out.has(month)) out.set(month, row);
    }
    if (out.size >= 3) return [...out.values()].sort((a, b) => a.month.localeCompare(b.month));
  }
  return [];
}

/**
 * LESCO "WEB BILL" printed from bill.lesco.gov.pk: every heading (REFERENCE NO, READING DATE, PRESENT, ...) is an
 * image, so only the values are text. Fields are found by their shape and place instead of by their labels.
 */
type WebBill = { consumerId: string | null; billMonth: string | null; readingDate: string | null; issueDate: string | null; table: Table | null; history: HistoryLine[] };
function parseWebBill(items: Item[], lines: Line[]): WebBill | null {
  const all = lines.map(l => l.text).join('\n');
  if (!/WEB\s*BILL/i.test(all)) return null;
  const out: WebBill = { consumerId: null, billMonth: null, readingDate: null, issueDate: null, table: null, history: [] };
  // Footer: "Nov 26 - 4001618 - 44 11712 1097102U - 321203 - 16 Dec 26 - ..."
  const foot = all.match(/\b([A-Za-z]{3})\s+(\d{2})\s*-\s*(\d{6,10})\s*-\s*\d{2}\s*\d{5}\s*\d{7}/);
  if (foot) { out.consumerId = foot[3]; out.billMonth = parseMonth(foot[1] + ' ' + foot[2]); }
  out.billMonth ??= (() => { for (const l of lines) { const m = l.text.match(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+(20\d{2})\b/i); if (m) return parseMonth(m[0]); } return null; })();
  // READING DATE and ISSUE DATE sit side by side: the first line with two increasing dates.
  for (const l of lines) {
    const ds = [...fixOcrDate(l.text).matchAll(new RegExp(DATE_RE.source, 'g'))].map(m => parseDate(m[0])).filter((d): d is string => !!d);
    if (ds.length === 2 && ds[0] < ds[1] && Date.parse(ds[1]) - Date.parse(ds[0]) <= 20 * 864e5) { out.readingDate = ds[0]; out.issueDate = ds[1]; break; }
  }
  // KWH meter rows: MF | KWH previous | KWH present | KVARH previous | KVARH present | MDI. Off-peak row first, then peak.
  const isNum = (t: string) => NUM.test(t.trim());
  const rows: number[][] = [];
  let unitsLine: Line | null = null;
  for (const l of lines) {
    // Leading numbers of the line only: the same line also carries the payable-after-due-date box on the right.
    const all6 = l.items.map(i => i.str.trim()).filter(Boolean), t: string[] = [];
    for (const x of all6) { if (!isNum(x)) break; t.push(x); }
    if (t.length === 6 && Number(t[0]) > 0 && Number(t[0]) <= 1000) rows.push(t.map(Number));
    else if (rows.length && !unitsLine && /\(O\)\s*\d/.test(l.text)) { unitsLine = l; break; }
  }
  if (rows.length) {
    const u = unitsLine?.text.match(/\(O\)\s*([\d,]+)\s*\(P\)\s*([\d,]+)/);
    const uO = u ? num(u[1]) : null, uP = u ? num(u[2]) : null, mf = rows[0][0];
    const units = uO != null && uP != null ? uO + uP : null;
    const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, b * 0.005);
    if (rows.length === 2) {
      const [o, p] = rows;
      const verified = uO != null && uP != null && close((o[2] - o[1]) * mf, uO) && close((p[2] - p[1]) * p[0], uP);
      const same = o[2] === o[1] && p[2] === p[1] && (units ?? 0) > 0;
      out.table = { offPeak: o[2], peak: p[2], total: Math.round((o[2] + p[2]) * 100) / 100, mf, units, verified: verified && !same, estimated: same,
        note: same ? `Meter not read: present readings equal last month's, yet ${units} units were billed (estimated / average billing). Raise with LESCO.` : verified ? null : 'Readings do not match the units on the bill. Check them on the PDF.' };
    } else if (rows.length === 1) {
      const r = rows[0], one = unitsLine?.text.match(/\d[\d,]*/), un = one ? num(one[0]) : null;
      out.table = { offPeak: null, peak: null, total: r[2], mf, units: un, verified: un != null && close((r[2] - r[1]) * mf, un), estimated: false, note: null };
    } else out.table = { offPeak: null, peak: null, total: null, mf, units, verified: false, estimated: false, note: `The meter table has ${rows.length} rows (meter replaced?). Type the new meter's present readings from the PDF.` };
  }
  // History: MONTH | MDI | UNITS | BILL | PAYMENT, in two blocks of six months side by side. Values are placed by column.
  const months = items.filter(i => /^[A-Z0]{3}\d{2}$/.test(i.str.trim()) && histMonth(i.str.trim()));
  const blocks = [...new Set(months.map(m => Math.round(m.x0 / 25)))].sort((a, b) => a - b).map(k => months.filter(m => Math.round(m.x0 / 25) === k));
  const hist = new Map<string, HistoryLine>();
  blocks.forEach((block, bi) => {
    const left = Math.max(...block.map(m => m.x1)), right = bi + 1 < blocks.length ? Math.min(...blocks[bi + 1].map(m => m.x0)) : Infinity;
    const top = Math.max(...block.map(m => m.y)) + 4, bottom = Math.min(...block.map(m => m.y)) - 4;
    const vals = items.filter(i => i.page === block[0].page && i.x0 > left && i.x1 < right && i.y <= top && i.y >= bottom && /^-?\d[\d,]*(\.\d+)?$/.test(i.str.trim()));
    // Column = right edge of the numbers (they are right-aligned); cluster within 12 pt.
    const cols: number[] = [];
    for (const v of [...vals].sort((a, b) => a.x1 - b.x1)) if (!cols.length || v.x1 - cols[cols.length - 1] > 12) cols.push(v.x1); else cols[cols.length - 1] = Math.max(cols[cols.length - 1], v.x1);
    if (cols.length !== 4) return;
    for (const m of block) {
      const month = histMonth(m.str.trim())!;
      const row: HistoryLine = { month, mdi: null, kwh: null, bill: null, payment: null };
      for (const v of vals) if (Math.abs(v.y - m.y) <= 3) {
        const c = cols.findIndex(x => Math.abs(x - v.x1) <= 12), n = Number(v.str.replace(/,/g, ''));
        if (c === 0) row.mdi = n; else if (c === 1) row.kwh = n; else if (c === 2) row.bill = n; else if (c === 3) row.payment = n;
      }
      if (row.kwh != null) hist.set(month, row);
    }
  });
  out.history = [...hist.values()].sort((a, b) => a.month.localeCompare(b.month));
  return out;
}

export function parseBillItems(items: Item[]): BillFields {
  const lines = toLines(items.filter(i => i.str.trim()));
  const all = lines.map(l => l.text).join('\n');
  const out: BillFields = { readingDate: null, issueDate: null, billMonth: null, total: null, peak: null, offPeak: null, mf: null, units: null, reference: null, found: [], hasText: all.replace(/\s/g, '').length > 40, verified: false, note: null, estimated: false };
  if (!out.hasText) return out;

  const bm = valueNear(lines, /BILL(?:ING)?\s*MONTH/i, MONTH_RE);
  if (bm) out.billMonth = parseMonth(bm.match[0]);
  const issue = valueNear(lines, /ISSU(?:E|ANCE)\s*DATE/i, DATE_RE);
  if (issue) out.issueDate = parseDate(issue.match[0]);
  // A reading date is only accepted if it fits the bill: from the start of the bill month (less 10 days) to the issue date.
  const plausible = (d: string | null) => {
    if (!d) return false;
    if (out.issueDate && (d > out.issueDate || Date.parse(out.issueDate) - Date.parse(d) > 45 * 864e5)) return false;
    if (out.billMonth) { const from = Date.parse(out.billMonth + '-01') - 10 * 864e5, to = Date.parse(out.billMonth + '-01') + 62 * 864e5; const t = Date.parse(d); if (t < from || t > to) return false; }
    return d <= new Date().toISOString().slice(0, 10);
  };
  const datesIn = (l: Line) => [...fixOcrDate(l.text).matchAll(new RegExp(DATE_RE.source, 'g'))].map(m => parseDate(m[0])).filter((d): d is string => !!d);
  const rd = valueNear(lines, /(?:METER\s+)?READ(?:ING)?\s*\.?\s*DATE|RDG\.?\s*DATE/i, DATE_RE);
  if (rd && plausible(parseDate(rd.match[0]))) out.readingDate = parseDate(rd.match[0]);
  // Header word READING not legible: the reading date is the date printed just left of the issue date (BILL MONTH | READING DATE | ISSUE DATE).
  if (!out.readingDate && out.issueDate) {
    for (const l of lines) {
      const ds = datesIn(l), at = ds.indexOf(out.issueDate);
      if (at > 0 && plausible(ds[at - 1])) { out.readingDate = ds[at - 1]; break; }
    }
  }
  // Still missing: a row of three or more dates in increasing order is READING | ISSUE | DUE.
  if (!out.readingDate) {
    for (const l of lines) {
      const ds = datesIn(l);
      if (ds.length >= 3 && ds.every((d, i) => i === 0 || ds[i - 1] <= d)) { out.issueDate ??= ds[1]; if (plausible(ds[0])) { out.readingDate = ds[0]; break; } }
    }
  }

  const mf = valueNear(lines, /\bM\.?\s?F\.?\b|MULT(?:IPLY(?:ING)?)?\.?\s*FACTOR/i, /\d+(?:\.\d+)?/);
  if (mf) { const v = Number(mf.match[0]); if (v > 0 && v <= 1000) out.mf = v; }
  const units = valueNear(lines, /UNITS\s*CONSUMED|TOTAL\s*UNITS|BILLED\s*UNITS|UNITS\s*BILLED/i, /\d{1,3}(?:,\d{3})+|\d+/);
  if (units) out.units = num(units.match[0]);
  const ref = all.match(/\b(\d{2})\s*(\d{5})\s*(\d{7})\s*([A-Z])?\b/);
  if (ref) out.reference = [ref[1], ref[2], ref[3], ref[4]].filter(Boolean).join(' ');

  const cid = valueNear(lines, /CONSUMER\s*ID|CUSTOMER\s*ID/i, /\b\d{6,10}\b/);
  if (cid) out.consumerId = cid.match[0];
  const clean = items.filter(i => i.str.trim());
  out.history = parseBillHistory(clean);
  if (out.history.length) out.found.push(`bill history (${out.history.length} months)`);
  const web = parseWebBill(clean, lines);
  if (web) {
    out.consumerId ??= web.consumerId; out.billMonth ??= web.billMonth;
    if (!out.readingDate && web.readingDate) out.readingDate = web.readingDate;
    out.issueDate ??= web.issueDate;
    if (!out.history.length && web.history.length) { out.history = web.history; out.found.push(`bill history (${web.history.length} months)`); }
  }
  const mdi = parseLescoMdi(clean);
  const table = mdi?.verified ? mdi : web?.table?.verified ? web.table : mdi ?? web?.table ?? parseMeterTable(clean);
  if (table) {
    out.offPeak = table.offPeak; out.peak = table.peak; out.total = table.total; out.verified = table.verified; out.note = table.note; out.estimated = table.estimated;
    if (table.mf != null) out.mf = table.mf;
    if (table.units != null) out.units = table.units;
    if (table.peak != null) out.found.push('total = peak + off-peak');
  }
  // Present readings: find the PRESENT column, then read the peak / off-peak / total rows under it.
  for (let i = 0; !table && i < lines.length && out.total == null && out.peak == null; i++) {
    const s = span(lines[i], /PRES(?:ENT|\.)?(?:\s*READ(?:ING)?)?|CURRENT\s*READ(?:ING)?/i);
    if (!s) continue;
    for (let j = i + 1; j < lines.length && j <= i + 8 && lines[j].page === lines[i].page; j++) {
      const t = lines[j].text;
      const md = lines[j].items.some(it => /^M\.?D\.?$/i.test(it.str.trim()) && it.x1 >= s.x0 - 15 && it.x0 <= s.x1 + 15);
      if (md) { out.note = 'The bill shows MD (meter defective) instead of a present reading, so the units billed were assessed, not metered. Raise with the DISCO.'; out.estimated = true; break; }
      const v = numberInColumn(lines[j], s.x0, s.x1);
      if (v == null) continue;
      if (/OFF\s*-?\s*PEAK/i.test(t)) out.offPeak ??= v;
      else if (/\bPEAK\b/i.test(t)) out.peak ??= v;
      else if (/\bTOTAL\b/i.test(t)) out.total ??= v;
      else if (out.peak == null && out.offPeak == null) { out.total ??= v; break; }
      if (out.peak != null && out.offPeak != null && out.total != null) break;
    }
  }
  if (out.total == null && out.peak != null && out.offPeak != null) { out.total = out.peak + out.offPeak; out.found.push('total = peak + off-peak'); }

  if (out.readingDate) out.found.push('reading date');
  if (out.total != null) out.found.push('total register');
  if (out.peak != null) out.found.push('peak');
  if (out.offPeak != null) out.found.push('off-peak');
  if (out.billMonth) out.found.push('bill month');
  if (out.mf != null) out.found.push('MF');
  if (out.units != null) out.found.push('units');
  if (out.reference) out.found.push('reference number');
  if (out.consumerId) out.found.push('consumer ID');
  return out;
}

type Read = BillFields & { ocr: boolean };
type Ocr = { recognize: (c: HTMLCanvasElement) => Promise<{ data: { words: { text: string; confidence: number; bbox: { x0: number; x1: number; y0: number; y1: number } }[] } }>; terminate: () => Promise<unknown> };

/** Grey table cells (LESCO) are hard for OCR: turn every light pixel white and the rest black. */
function boostContrast(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height), d = img.data;
  for (let i = 0; i < d.length; i += 4) { const v = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] > 165 ? 255 : 0; d[i] = d[i + 1] = d[i + 2] = v; }
  ctx.putImageData(img, 0, 0);
}
const score = (b: BillFields) => (b.verified ? 4 : 0) + (b.total != null ? 2 : 0) + (b.readingDate ? 1 : 0);

/**
 * Opens a bill PDF once so that each page can be read on its own: a merged PDF from the DISCO holds one bill per page.
 * Text bills are read directly; scanned or image bills (GEPCO, LESCO web bills) are drawn at 300 dpi and read with OCR
 * in the browser, first as they are and, when that does not give checked readings, again with the contrast boosted.
 */
export async function openBillPdf(file: File, onProgress?: (message: string) => void) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf/pdf.worker.min.mjs', document.baseURI).href;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  let ocr: Ocr | null = null;

  async function textItems(p: number): Promise<Item[]> {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const items: Item[] = [];
    for (const raw of content.items) {
      if (!('str' in raw)) continue;
      const x = raw.transform[4], y = raw.transform[5];
      items.push({ str: raw.str, x0: x, x1: x + (raw.width || raw.str.length * 4), y, page: p });
    }
    return items;
  }

  async function ocrPage(p: number): Promise<Read> {
    onProgress?.('Scanned bill: preparing the page…');
    const page = await doc.getPage(p);
    const scale = 300 / 72;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width); canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const pageHeight = viewport.height / scale;
    // Gemini first: when its reading passes the bill's own check, use it; otherwise the built-in OCR runs and the better reading wins.
    let ai: Read | null = null;
    try {
      onProgress?.('Scanned bill: reading with Gemini…');
      const { geminiReadBill } = await import('./geminiRead');
      const g = await geminiReadBill(canvas);
      if (g) ai = { ...g, ocr: true };
    } catch { ai = null; }
    if (ai && ai.verified && ai.readingDate) return ai;
    if (!ocr) {
      const { createWorker, PSM } = await import('tesseract.js');
      const base = new URL('ocr/', document.baseURI).href;
      const w = await createWorker('eng', 1, {
        workerPath: base + 'worker.min.js', corePath: base, langPath: base + 'lang', gzip: true,
        logger: m => { if (m.status === 'recognizing text') onProgress?.(`Reading scanned bill… ${Math.round(m.progress * 100)}%`); else if (/loading|initializ/i.test(m.status)) onProgress?.('Scanned bill: loading the text reader…'); },
      });
      await w.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
      ocr = w as unknown as Ocr;
    }
    const run = async () => {
      const { data } = await ocr!.recognize(canvas);
      const words: Item[] = data.words.filter(w => w.text.trim() && w.confidence > 5).map(w => ({
        str: w.text, x0: w.bbox.x0 / scale, x1: w.bbox.x1 / scale, y: pageHeight - (w.bbox.y0 + w.bbox.y1) / 2 / scale, page: 1,
      }));
      return parseBillItems(words);
    };
    const first = await run();
    if (first.verified && first.readingDate) return ai ? merge({ ...first, ocr: true }, ai) : { ...first, ocr: true };
    onProgress?.('Reading the bill again with stronger contrast…');
    boostContrast(canvas);
    const second = await run();
    const local: Read = { ...(score(second) >= score(first) ? second : first), ocr: true };
    return ai ? merge(local, ai) : local;
  }

  /**
   * A bill is complete when its reading date, total register and units check out. When the text layer does not give
   * that (a DISCO changed its layout, headings drawn as pictures, a new bill design), the page is scanned as an image
   * (OCR) and read again, so headings printed on the bill are found wherever they are. The better reading wins and the
   * other fills in any field it is missing.
   */
  const complete = (b: BillFields) => b.verified && !!b.readingDate && b.total != null;
  function merge(a: Read, b: Read): Read {
    const [best, other] = score(b) > score(a) ? [b, a] : [a, b];
    const out: Read = { ...best };
    for (const k of ['readingDate', 'issueDate', 'billMonth', 'reference', 'consumerId', 'mf'] as const) if (out[k] == null && other[k] != null) (out as Record<string, unknown>)[k] = other[k];
    if (!out.history?.length && other.history?.length) out.history = other.history;
    out.found = [...new Set([...(best.found ?? []), ...(other.found ?? [])])];
    return out;
  }
  async function readText(items: Item[], page: number): Promise<Read> {
    const direct: Read = { ...parseBillItems(items), ocr: false };
    const lines=toLines(items);
    for(const line of lines){const adjustment=line.text.match(/\bADJUSTMENTS?\s*[:]?\s*(-?\d[\d,]*(?:\.\d+)?)(?:\s|$)/i);if(adjustment)direct.adjustment=Number(adjustment[1].replace(/,/g,''));const meter=line.text.match(/\bMETER\s*NO\.?\s*:?\s*([A-Z0-9-]+)/i);if(meter)direct.meterNumber=meter[1];const status=line.text.match(/\bSTATUS\s*:\s*(.*)$/i);if(status)direct.meterStatus=status[1].trim()||'OK';}
    if (!direct.hasText) return ocrPage(page);
    if (complete(direct)) return direct;
    onProgress?.('Bill layout not recognised from its text — scanning the page…');
    try { return merge(direct, await ocrPage(page)); } catch { return direct; }
  }
  /**
   * The meter reader's photo printed on the bill carries a stamp such as "ZUBAIR 30-11-2026 14:51 <ref>".
   * That is when the meter was actually read, so its date and time replace the printed reading date
   * (kept as printedReadingDate) when the two are within a week of each other.
   */
  async function withPhotoTime(r: Read, page: number): Promise<Read> {
    if (!r.readingDate) return r;
    try {
      onProgress?.('Reading the meter photo time on the bill…');
      const pg = await doc.getPage(page);
      const vp = pg.getViewport({ scale: 3 });
      const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const cx = c.getContext('2d', { willReadFrequently: true })!; cx.fillStyle = '#fff'; cx.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: cx, viewport: vp }).promise;
      const { readStampAnywhere } = await import('./meterPhoto');
      const st = await readStampAnywhere(c);
      const {scanMeterPhoto}=await import('./meterPhoto');
      // Locate blue watermark bands independently, then scan each associated meter image.
      const W=c.width,H=c.height,pixels=cx.getImageData(0,0,W,H).data;
      const bands:{top:number;bottom:number;left:number;right:number}[]=[];
      for(let y=0;y<H;y++){let left=W,right=0,count=0;for(let x=0;x<W;x++){const i=(y*W+x)*4;if(pixels[i+2]>pixels[i]+35&&pixels[i+2]>pixels[i+1]+25&&pixels[i+2]>80){left=Math.min(left,x);right=Math.max(right,x);count++;}}if(count<12||right-left<W*.06)continue;const last=bands[bands.length-1];if(last&&y-last.bottom< H*.012){last.bottom=y;last.left=Math.min(last.left,left);last.right=Math.max(last.right,right);}else bands.push({top:y,bottom:y,left,right});}
      const candidates=bands.filter(b=>b.bottom-b.top>=3&&b.right-b.left<W*.65);
      const stamps:string[]=[];
      for(let i=0;i<candidates.length;i++){const b=candidates[i];const next=candidates[i+1];const width=Math.min(W-b.left,Math.max(b.right-b.left+20,W*.22));const height=Math.min(H-b.top,width*.85,next&&next.top-b.top>width*.25?next.top-b.top:width*.85);if(height<width*.25)continue;const crop=document.createElement('canvas');crop.width=Math.round(width*2);crop.height=Math.round(height*2);crop.getContext('2d')!.drawImage(c,b.left,b.top,width,height,0,0,crop.width,crop.height);try{const blob=await new Promise<Blob|null>(resolve=>crop.toBlob(resolve,'image/png'));if(!blob)continue;const scan=await scanMeterPhoto(new File([blob],'meter.png'),undefined,{ai:false});if(scan.stamp.at)stamps.push(scan.stamp.at);if(scan.kwh!=null&&scan.code===5)r.photoPeak=scan.kwh;if(scan.kwh!=null&&scan.code===6)r.photoOffPeak=scan.kwh;}catch{/* independent scan failed */}}
      if(stamps.length&&stamps.every(x=>x===stamps[0]))st.at=stamps[0];
      try{const detector=(globalThis as unknown as {BarcodeDetector?:new(o:{formats:string[]})=>{detect(c:HTMLCanvasElement):Promise<{rawValue:string}[]>}}).BarcodeDetector;if(detector){const codes=await new detector({formats:['qr_code']}).detect(c);r.qr=codes[0]?.rawValue??null;}}catch{/* browser QR support optional */}
      if (!st.at) return r;
      const day = st.at.slice(0, 10), diff = (Date.parse(day) - Date.parse(r.readingDate)) / 864e5;
      if (diff < -3 || diff > 7) return r;
      return { ...r, printedReadingDate: day !== r.readingDate ? r.readingDate : null, readingDate: day, readingTime: st.at.slice(11, 16), found: [...r.found, 'meter photo time'] };
    } catch { return r; }
  }
  async function read(items: Item[], page: number): Promise<Read> { return withPhotoTime(await readText(items, page), page); }

  return {
    pages: doc.numPages,
    /** One page as one bill. */
    async readPage(p: number): Promise<Read> { return read(await textItems(p), p); },
    /** The whole PDF as one bill (text bills may run over two pages). */
    async readWhole(): Promise<Read> {
      const items: Item[] = [];
      for (let p = 1; p <= Math.min(doc.numPages, 2); p++) items.push(...await textItems(p));
      return read(items, 1);
    },
    async close() { if (ocr) await ocr.terminate(); await doc.destroy(); },
  };
}

/** Reads a single bill PDF. */
export async function readBillPdf(file: File, onProgress?: (message: string) => void): Promise<Read> {
  const pdf = await openBillPdf(file, onProgress);
  try { return await pdf.readWhole(); } finally { await pdf.close(); }
}

/** Account numbers as stored: digits only. */
export const accountKey = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');

/** The meter reader's photo time on a saved bill (yyyy-mm-ddTHH:MM, Pakistan time), or null when the bill has no stamped photo. */
export async function billPhotoTime(file: Blob): Promise<string | null> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf/pdf.worker.min.mjs', document.baseURI).href;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  try {
    const pg = await doc.getPage(1); const vp = pg.getViewport({ scale: 3 });
    const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const cx = c.getContext('2d', { willReadFrequently: true })!; cx.fillStyle = '#fff'; cx.fillRect(0, 0, c.width, c.height);
    await pg.render({ canvasContext: cx, viewport: vp }).promise;
    const { readStampAnywhere } = await import('./meterPhoto');
    return (await readStampAnywhere(c)).at ?? null;
  } finally { await doc.destroy(); }
}
