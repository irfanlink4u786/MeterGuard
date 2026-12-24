/**
 * Gemini reader — sends one meter photo or one scanned bill page to the Supabase Edge Function `mg-gemini-read`
 * (which holds the Gemini key) and maps the answer into MeterGuard's own fields.
 * Every caller falls back to the built-in Tesseract reader when this returns null
 * (Gemini not set up, quota reached, offline, or nothing legible).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillFields } from './billPdf';
import type { Stamp } from './meterPhoto';

let client: SupabaseClient | null = null;
let disabledUntil = 0; // after "not set up" / quota errors, stop asking for a while
export function setGeminiClient(c: SupabaseClient | null) { client = c; }
export const geminiAvailable = () => !!client && Date.now() >= disabledUntil;

function toJpeg(src: HTMLCanvasElement, maxSide: number): string {
  const s = Math.min(1, maxSide / Math.max(src.width, src.height));
  const c = document.createElement('canvas'); c.width = Math.round(src.width * s); c.height = Math.round(src.height * s);
  const cx = c.getContext('2d')!; cx.fillStyle = '#fff'; cx.fillRect(0, 0, c.width, c.height); cx.imageSmoothingQuality = 'high';
  cx.drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.88).split(',')[1];
}

async function call<T>(kind: 'meter' | 'bill', canvas: HTMLCanvasElement, maxSide: number): Promise<T | null> {
  if (!geminiAvailable()) return null;
  try {
    const { data, error } = await client!.functions.invoke('mg-gemini-read', { body: { kind, image: toJpeg(canvas, maxSide), mime: 'image/jpeg' } });
    if (error) {
      // FunctionsHttpError carries the response; pause Gemini when it is not set up or out of quota
      const ctx = (error as { context?: Response }).context;
      let code = '';
      try { code = ctx ? (await ctx.clone().json())?.code ?? '' : ''; } catch { /* ignore */ }
      if (code === 'no_key') disabledUntil = Date.now() + 30 * 60e3;
      else if (code === 'quota') disabledUntil = Date.now() + 2 * 60e3;
      return null;
    }
    return data?.ok ? (data.data as T) : null;
  } catch { return null; }
}

const num = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const isDate = (s: unknown): s is string => typeof s === 'string' && /^20\d\d-[01]\d-[0-3]\d$/.test(s);
const isTime = (s: unknown): s is string => typeof s === 'string' && /^[0-2]\d:[0-5]\d$/.test(s);

// ---------- meter photo ----------
type MeterAi = { display_value?: string | null; register_code?: number | null; display_legible?: boolean; stamp_name?: string | null; stamp_date?: string | null; stamp_time?: string | null; stamp_reference?: string | null; lat?: number | null; lng?: number | null };
export type MeterRead = { digits: string; kwh: number | null; code: 4 | 5 | 6 | null; stamp: Stamp };

export async function geminiReadMeter(src: HTMLCanvasElement): Promise<MeterRead | null> {
  const r = await call<MeterAi>('meter', src, 1600);
  if (!r) return null;
  const digits = (r.display_legible !== false ? String(r.display_value ?? '') : '').replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1');
  const kwh = digits && /\d{4,}/.test(digits) ? num(digits) : null;
  const code = r.register_code === 4 || r.register_code === 5 || r.register_code === 6 ? r.register_code : null;
  const stamp: Stamp = { raw: 'Gemini' };
  if (isDate(r.stamp_date)) stamp.at = `${r.stamp_date}T${isTime(r.stamp_time) ? r.stamp_time : '12:00'}`;
  const ref = String(r.stamp_reference ?? '').replace(/\D/g, '');
  if (ref.length >= 13 && ref.length <= 15) stamp.reference = ref;
  if (r.stamp_name && r.stamp_name.trim().length >= 2) stamp.name = r.stamp_name.trim();
  const lat = num(r.lat), lng = num(r.lng);
  if (lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { stamp.lat = lat; stamp.lng = lng; }
  return { digits, kwh, code, stamp };
}

// ---------- scanned bill page ----------
type BillAi = {
  reference?: string | null; consumer_id?: string | null; bill_month?: string | null; reading_date?: string | null; issue_date?: string | null; mf?: number | null;
  units_billed?: number | null; previous_total?: number | null; present_total?: number | null; previous_peak?: number | null; present_peak?: number | null; units_peak?: number | null;
  previous_offpeak?: number | null; present_offpeak?: number | null; units_offpeak?: number | null; meter_number?: string | null; meter_status?: string | null;
  photo_date?: string | null; photo_time?: string | null; history?: { month?: string | null; kwh?: number | null }[] | null;
};

const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, Math.abs(b) * 0.002);
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Reads a scanned bill page. The result goes through the same check as text bills: (present − previous) × MF must equal the units printed. */
export async function geminiReadBill(page: HTMLCanvasElement): Promise<BillFields | null> {
  const r = await call<BillAi>('bill', page, 2200);
  if (!r) return null;
  const mf = num(r.mf) ?? 1;
  const pO = num(r.present_offpeak), qO = num(r.previous_offpeak), pP = num(r.present_peak), qP = num(r.previous_peak);
  const pT = num(r.present_total), qT = num(r.previous_total);
  const uO = num(r.units_offpeak), uP = num(r.units_peak), uB = num(r.units_billed);
  const tou = pO != null && pP != null;
  let total: number | null, peak: number | null = null, offPeak: number | null = null, verified = false, estimated = false, note: string | null = null;
  let units = uB ?? (uO != null && uP != null ? uO + uP : null);
  if (tou) {
    offPeak = pO; peak = pP; total = r2(pO! + pP!);
    if (qO != null && qP != null) {
      if (uO != null && uP != null) verified = close((pO! - qO) * mf, uO) && close((pP! - qP) * mf, uP);
      else if (units != null) verified = close((pO! - qO + pP! - qP) * mf, units);
      if (pO === qO && pP === qP && (units ?? 0) > 0) { estimated = true; verified = false; note = `Meter not read: present readings equal last month's, yet ${units} units were billed (estimated / average billing).`; }
    }
  } else {
    total = pT;
    if (pT != null && qT != null && units != null) verified = close((pT - qT) * mf, units);
    if (pT != null && pT === qT && (units ?? 0) > 0) { estimated = true; verified = false; note = `Meter not read: present reading equals last month's, yet ${units} units were billed (estimated / average billing).`; }
  }
  if (!verified && !note && total != null) note = 'Read by Gemini; readings do not match the units on the bill — check them on the PDF.';
  let readingDate = isDate(r.reading_date) ? r.reading_date : null, readingTime: string | null = null, printedReadingDate: string | null = null;
  if (isDate(r.photo_date) && readingDate) {
    const diff = (Date.parse(r.photo_date) - Date.parse(readingDate)) / 864e5;
    if (diff >= -3 && diff <= 7) { if (r.photo_date !== readingDate) printedReadingDate = readingDate; readingDate = r.photo_date; if (isTime(r.photo_time)) readingTime = r.photo_time; }
  }
  const ref = String(r.reference ?? '').replace(/\D/g, '');
  const history = (r.history ?? []).filter(h => h && typeof h.month === 'string' && /^20\d\d-[01]\d$/.test(h.month)).map(h => ({ month: h.month as string, kwh: num(h.kwh), mdi: null, bill: null, payment: null }));
  const out: BillFields = {
    readingDate, readingTime, printedReadingDate, issueDate: isDate(r.issue_date) ? r.issue_date : null,
    billMonth: typeof r.bill_month === 'string' && /^20\d\d-[01]\d$/.test(r.bill_month) ? r.bill_month : null,
    total, peak, offPeak, mf: num(r.mf), units, reference: ref.length >= 10 ? ref : null, consumerId: r.consumer_id ? String(r.consumer_id).trim() : null,
    meterNumber: r.meter_number ?? null, meterStatus: r.meter_status ?? null, history: history.length ? history : undefined,
    found: [], hasText: true, verified, estimated, note,
  } as BillFields;
  if (out.readingDate) out.found.push('reading date'); if (out.total != null) out.found.push('readings'); if (out.mf != null) out.found.push('MF');
  if (out.units != null) out.found.push('units'); if (out.reference) out.found.push('reference number'); if (out.consumerId) out.found.push('consumer ID');
  if (readingTime) out.found.push('meter photo time');
  out.found.push('read by Gemini');
  return out;
}
