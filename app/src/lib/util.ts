import { useCallback, useEffect, useRef, useState } from 'react';

// ---------- formatting (Pakistan Standard Time, en-PK digits) ----------
const PKT = 'Asia/Karachi';
export const nf = (v: number | null | undefined, digits = 0) =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toLocaleString('en-PK', { minimumFractionDigits: digits, maximumFractionDigits: digits });
export const pkr = (v: number | null | undefined) => v === null || v === undefined ? '—' : 'PKR ' + (Math.abs(v) >= 1e6 ? nf(v / 1e6, 2) + 'M' : nf(v));
export const dt = (iso: string | null | undefined) => !iso ? '—' :
  new Date(iso).toLocaleString('en-GB', { timeZone: PKT, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
export const day = (iso: string | null | undefined) => !iso ? '—' : new Date(iso.length === 10 ? iso + 'T00:00:00+05:00' : iso).toLocaleDateString('en-GB', { timeZone: PKT, day: '2-digit', month: 'short', year: 'numeric' });
export const month = (iso: string | null | undefined) => !iso ? '—' : new Date(iso.slice(0, 7) + '-15T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
/** 'YYYY-MM-DDTHH:mm' in PKT for <input type=datetime-local>, and back to an ISO instant. */
export const toLocalInput = (d = new Date()) => new Date(d.getTime() + 5 * 3600_000).toISOString().slice(0, 16);
export const fromLocalInput = (s: string) => new Date(s + ':00+05:00').toISOString();
export const hoursAgo = (iso: string | null | undefined) => iso ? (Date.now() - Date.parse(iso)) / 3600_000 : null;

// ---------- data hooks ----------
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, set] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const seq = useRef(0);
  const run = useCallback(() => {
    const id = ++seq.current;
    set(s => ({ ...s, loading: true, error: null }));
    fn().then(data => { if (id === seq.current) set({ data, error: null, loading: false }); })
      .catch(e => { if (id === seq.current) set(s => ({ ...s, error: e instanceof Error ? e.message : String(e), loading: false })); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { run(); }, [run]);
  return { ...state, reload: run };
}

export function useHashRoute(): [string, string[], (to: string) => void] {
  const read = () => (location.hash.replace(/^#\/?/, '') || '');
  const [h, setH] = useState(read());
  useEffect(() => { const on = () => setH(read()); addEventListener('hashchange', on); return () => removeEventListener('hashchange', on); }, []);
  const parts = h.split('?')[0].split('/').filter(Boolean).map(decodeURIComponent);
  return [parts[0] ?? '', parts.slice(1), (to: string) => { location.hash = '/' + to; }];
}

// ---------- CSV ----------
const esc = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function downloadCsv(name: string, header: string[], rows: unknown[][]) {
  const blob = new Blob(['﻿' + [header, ...rows].map(r => r.map(esc).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
/** RFC-4180 CSV parser (quotes, commas and newlines inside quotes). Returns objects keyed by the lower-cased header. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  text = text.replace(/^\uFEFF/, '');
  const firstLine = text.split(/\r?\n/, 1)[0];
  const sep = firstLine.split('\t').length > firstLine.split(',').length ? '\t' : ','; // RMS exports are tab-separated
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter(r => r.some(x => x.trim()));
  if (!head) return [];
  const keys = head.map(h => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
  return body.map(r => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

// ---------- images: phone photos are 3-8 MB; shrink to ≤1600 px JPEG before upload ----------
export async function compressImage(file: File, maxSide = 1600, quality = 0.82): Promise<Blob> {
  if (!file.type.startsWith('image/')) throw new Error('Please choose a photo');
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * k); canvas.height = Math.round(bmp.height * k);
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, 'image/jpeg', quality));
    if (blob && blob.size < file.size) return blob;
  } catch { /* HEIC on some browsers: fall back to the original */ }
  if (file.size > 8 * 1024 * 1024) throw new Error('Photo is larger than 8 MB');
  return file;
}

export function getPosition(): Promise<GeolocationPosition | null> {
  return new Promise(resolve => {
    if (!('geolocation' in navigator)) return resolve(null);
    navigator.geolocation.getCurrentPosition(resolve, () => resolve(null), { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  });
}
