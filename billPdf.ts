// Reads a DISCO (LESCO / FESCO / GEPCO / MEPCO) electricity bill PDF in the browser and finds the
// meter reading date and the present register readings. Bills are tables: a label (READING DATE,
// PRESENT READING, MF ...) with its value in the same column on the line below, or to its right.
// Works on bills that contain text (online/duplicate bills). Scanned photos have no text to read.

export type BillFields = {
  readingDate: string | null;   // yyyy-mm-dd
  issueDate: string | null;     // yyyy-mm-dd
  billMonth: string | null;     // yyyy-mm
  total: number | null;         // present total register
  peak: number | null;          // present peak register (time-of-use meters)
  offPeak: number | null;       // present off-peak register
  mf: number | null;            // multiplying factor
  units: number | null;         // units billed this month
  reference: string | null;     // consumer reference number
  found: string[];              // what was read, for the on-screen note
  hasText: boolean;
};

type Item = { str: string; x0: number; x1: number; y: number; page: number };
type Line = { page: number; y: number; items: Item[]; text: string; starts: number[] };

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const NUM = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$|^\d+(?:\.\d+)?$/;
const DATE_RE = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b|\b(\d{1,2})[\s\-\/.]{0,3}([A-Za-z]{3,4}|\d{1,2})[\s\-\/.,']{0,3}(\d{4}|\d{2})\b/;
const MONTH_RE = /\b([A-Za-z]{3,4})[\s\-\/.,']{0,3}(\d{4}|\d{2})\b|\b(\d{1,2})[\/\-](\d{4})\b/;

const pad = (n: number) => String(n).padStart(2, '0');
const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
const num = (s: string) => Number(s.replace(/,/g, ''));

export function parseDate(s: string): string | null {
  const m = s.match(DATE_RE);
  if (!m) return null;
  let d: number, mo: number, y: number;
  if (m[1]) { y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]); }
  else {
    d = Number(m[4]); y = year(m[6]);
    mo = /^\d+$/.test(m[5]) ? Number(m[5]) : MONTHS[m[5].toLowerCase()] ?? 0;
  }
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100)) return null;
  const iso = `${y}-${pad(mo)}-${pad(d)}`;
  return new Date(iso + 'T00:00:00Z').toISOString().slice(0, 10) === iso ? iso : null;
}

export function parseMonth(s: string): string | null {
  const m = s.match(MONTH_RE);
  if (!m) return null;
  if (m[3]) { const mo = Number(m[3]); return mo >= 1 && mo <= 12 ? `${m[4]}-${pad(mo)}` : null; }
  const mo = MONTHS[m[1].toLowerCase()];
  return mo ? `${year(m[2])}-${pad(mo)}` : null;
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
    const after = lines[i].text.slice(s.end).replace(/^[\s:.\-]+/, '');
    const same = after.match(value);
    if (same && same.index === 0) return { text: after, match: same };
    const width = s.x1 - s.x0, pad = Math.max(12, width * 0.35);
    for (let j = i + 1; j < lines.length && j <= i + depth && lines[j].page === lines[i].page; j++) {
      const cell = lines[j].items.filter(it => it.x1 >= s.x0 - pad && it.x0 <= s.x1 + pad).map(it => it.str).join(' ').trim();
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

export function parseBillItems(items: Item[]): BillFields {
  const lines = toLines(items.filter(i => i.str.trim()));
  const all = lines.map(l => l.text).join('\n');
  const out: BillFields = { readingDate: null, issueDate: null, billMonth: null, total: null, peak: null, offPeak: null, mf: null, units: null, reference: null, found: [], hasText: all.replace(/\s/g, '').length > 40 };
  if (!out.hasText) return out;

  const rd = valueNear(lines, /(?:METER\s+)?READ(?:ING)?\s*\.?\s*DATE|RDG\.?\s*DATE/i, DATE_RE);
  if (rd) out.readingDate = parseDate(rd.match[0]);
  const issue = valueNear(lines, /ISSU(?:E|ANCE)\s*DATE/i, DATE_RE);
  if (issue) out.issueDate = parseDate(issue.match[0]);
  const bm = valueNear(lines, /BILL(?:ING)?\s*MONTH/i, MONTH_RE);
  if (bm) out.billMonth = parseMonth(bm.match[0]);

  const mf = valueNear(lines, /\bM\.?\s?F\.?\b|MULT(?:IPLY(?:ING)?)?\.?\s*FACTOR/i, /\d+(?:\.\d+)?/);
  if (mf) { const v = Number(mf.match[0]); if (v > 0 && v <= 10000) out.mf = v; }
  const units = valueNear(lines, /UNITS\s*CONSUMED|TOTAL\s*UNITS|BILLED\s*UNITS|UNITS\s*BILLED/i, /\d{1,3}(?:,\d{3})+|\d+/);
  if (units) out.units = num(units.match[0]);
  const ref = all.match(/\b(\d{2})\s*(\d{5})\s*(\d{7})\s*([A-Z])?\b/);
  if (ref) out.reference = [ref[1], ref[2], ref[3], ref[4]].filter(Boolean).join(' ');

  // Present readings: find the PRESENT column, then read the peak / off-peak / total rows under it.
  for (let i = 0; i < lines.length && out.total == null && out.peak == null; i++) {
    const s = span(lines[i], /PRES(?:ENT|\.)?(?:\s*READ(?:ING)?)?|CURRENT\s*READ(?:ING)?/i);
    if (!s) continue;
    for (let j = i + 1; j < lines.length && j <= i + 8 && lines[j].page === lines[i].page; j++) {
      const t = lines[j].text;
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
  return out;
}

/** Load the PDF with pdf.js (loaded only when a bill is chosen) and read its first two pages. */
export async function readBillPdf(file: File): Promise<BillFields> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const worker = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = worker;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const items: Item[] = [];
  for (let p = 1; p <= Math.min(doc.numPages, 2); p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    for (const raw of content.items) {
      if (!('str' in raw)) continue;
      const x = raw.transform[4], y = raw.transform[5];
      items.push({ str: raw.str, x0: x, x1: x + (raw.width || raw.str.length * 4), y, page: p });
    }
  }
  await doc.destroy();
  return parseBillItems(items);
}
