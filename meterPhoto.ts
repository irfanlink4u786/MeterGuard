/**
 * Meter photo scanner.
 * - Stamp (field-camera watermark): "Name dd-mm-yyyy hh:mm <14-digit reference>" and "lat lng" — read with OCR.
 * - LCD: the display frame is located, the seven-segment digits are decoded, and the small register code
 *   above them (4 = Total, 5 = Peak, 6 = Off-peak) is read when legible.
 * The result is a suggestion: the form shows the enlarged display beside each value so it can be checked.
 */

export type Register = 'total' | 'peak' | 'off_peak';
export type Stamp = { name?: string; at?: string; reference?: string; lat?: number; lng?: number; raw: string };
export type MeterScan = {
  file: File; stamp: Stamp; digits: string; kwh: number | null; code: 4 | 5 | 6 | null;
  lcd: string | null; thumb: string; error?: string;
};

const CODE: Record<number, Register> = { 4: 'total', 5: 'peak', 6: 'off_peak' };
export const codeRegister = (c: number | null) => (c ? CODE[c] ?? null : null);

type Ocr = { recognize: (c: HTMLCanvasElement) => Promise<{ data: { text: string } }>; setParameters: (p: Record<string, unknown>) => Promise<unknown>; terminate: () => Promise<unknown> };
let ocrP: Promise<Ocr> | null = null;
function ocr(onProgress?: (t: string) => void): Promise<Ocr> {
  if (!ocrP) ocrP = (async () => {
    onProgress?.('Loading the text reader…');
    const { createWorker, PSM } = await import('tesseract.js');
    const base = new URL('ocr/', document.baseURI).href;
    const w = await createWorker('eng', 1, { workerPath: base + 'worker.min.js', corePath: base, langPath: base + 'lang', gzip: true });
    await w.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
    return w as unknown as Ocr;
  })();
  const pending=ocrP;pending.catch(() => { if(ocrP===pending)ocrP=null; });
  return pending;
}

const mobileDevice=()=>/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)||window.matchMedia('(max-width:760px)').matches;
function releaseCanvas(c:HTMLCanvasElement){c.width=0;c.height=0;}
function releaseOcr(){const p=ocrP;ocrP=null;if(p)void p.then(w=>w.terminate()).catch(()=>{});}
async function load(file: File): Promise<HTMLCanvasElement> {
  if(mobileDevice()&&file.type==='image/jpeg'){
    const bytes=new Uint8Array(await file.slice(0,256*1024).arrayBuffer());
    for(let p=2;p+9<bytes.length;){
      if(bytes[p]!==255)break;while(bytes[p]===255)p++;const marker=bytes[p++];if(marker===0xda||marker===0xd9||p+2>bytes.length)break;
      const n=bytes[p]*256+bytes[p+1];if(n<2||p+n>bytes.length)break;
      if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)&&n>=7){const h=bytes[p+3]*256+bytes[p+4],w=bytes[p+5]*256+bytes[p+6];if(w*h>16000000)throw Error('Large photo retained; enter reading manually.');break;}
      p+=n;
    }
  }
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions); }
  catch { throw Error('This photo format cannot be opened in the browser (use JPG or PNG).'); }
  const s = Math.min(1, (mobileDevice()?1600:2200) / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return c;
}

// ---------- stamp ----------
const fixDigits = (t: string) => t.replace(/[Oo]/g, '0').replace(/[Il|!]/g, '1').replace(/[Ss]/g, '5').replace(/B/g, '8').replace(/Z/g, '2');

export function parseStamp(raw: string): Stamp {
  const st: Stamp = { raw: raw.replace(/\s+/g, ' ').trim() };
  for (const line of raw.split(/\n/)) {
    const L = line.trim(); if (!L) continue;
    const d = L.match(/([0-3]?\d)\s*[-/.]\s*([01]?\d)\s*[-/.]\s*(20\d\d)/);
    if (d && !st.at) {
      const after = L.slice((d.index ?? 0) + d[0].length);
      const tm = fixDigits(after).match(/^\s*([0-2]?\d)\s*[:.;°'\"·,\s]\s*([0-5]\d)(?:\s*[:.]\s*[0-5]\d)?\s*(AM|PM|A\.M|P\.M)?/i);
      const day = +d[1], mon = +d[2];
      if (day >= 1 && day <= 31 && mon >= 1 && mon <= 12) {
        let hh = tm ? +tm[1] : NaN; const mm = tm ? tm[2] : '';
        if (tm?.[3] && /p/i.test(tm[3]) && hh < 12) hh += 12;
        if (tm?.[3] && /a/i.test(tm[3]) && hh === 12) hh = 0;
        if (Number.isFinite(hh) && hh < 24) st.at = `${d[3]}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${mm}`;
        const name = L.slice(0, d.index).replace(/[^A-Za-z .]/g, ' ').trim();
        if (name.length >= 2) st.name = name;
        const rest = fixDigits(tm ? after.slice(tm[0].length) : after).replace(/[^\d ]/g, ' ');
        const ref = rest.replace(/\s+/g, '').match(/\d{13,15}/) ?? rest.match(/\d{13,15}/);
        if (ref) st.reference = ref[0];
      }
    }
    const g = L.match(/(-?\d{1,2}\.\d{3,7})\s*[,;\s]\s*(-?\d{1,3}\.\d{3,7})/);
    if (g && st.lat == null) { const a = +g[1], b = +g[2]; if (Math.abs(a) <= 90 && Math.abs(b) <= 180) { st.lat = a; st.lng = b; } }
  }
  if (!st.reference) { const r = fixDigits(raw).replace(/[^\d\n ]/g, ' ').match(/\b\d{14}\b/); if (r) st.reference = r[0]; }
  return st;
}

/** Isolates coloured (blue) watermark text as black on white; falls back to the top and bottom strips. */
function stampCanvases(src: HTMLCanvasElement): HTMLCanvasElement[] {
  const W = src.width, H = src.height;
  const px = src.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
  const blue = new Uint8Array(W * H); const rows = new Uint32Array(H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const r = px[p], g = px[p + 1], b = px[p + 2];
    if (b > r + 35 && b > g + 25 && b > 80) { blue[i] = 1; rows[(i / W) | 0]++; }
  }
  const bands: [number, number][] = []; let s = -1;
  for (let y = 0; y <= H; y++) {
    const on = y < H && rows[y] > W * 0.004;
    if (on && s < 0) s = y;
    if (!on && s >= 0) { if (y - s > H * 0.006) bands.push([s, y]); s = -1; }
  }
  const out: HTMLCanvasElement[] = [];
  const merged: [number, number][] = [];
  for (const b of bands) { const l = merged[merged.length - 1]; if (l && b[0] - l[1] < H * 0.02) l[1] = b[1]; else merged.push([...b]); }
  for (const [y0, y1] of merged.slice(0, 3)) {
    const pad = Math.round((y1 - y0) * 0.3), a = Math.max(0, y0 - pad), b = Math.min(H, y1 + pad);
    const k = Math.min(Math.max(1, Math.min(3, Math.round(60 / Math.max(10, (y1 - y0) / 2)))), 2400/W, Math.sqrt(1500000/Math.max(1,W*(b-a))));
    const c = document.createElement('canvas'); c.width = Math.max(1,Math.round(W*k)); c.height = Math.max(1,Math.round((b-a)*k));
    const t = document.createElement('canvas'); t.width = W; t.height = b - a;
    const tc = t.getContext('2d')!; const img = tc.createImageData(W, b - a);
    for (let y = a; y < b; y++) for (let x = 0; x < W; x++) {
      const v = blue[y * W + x] ? 0 : 255, q = ((y - a) * W + x) * 4;
      img.data[q] = img.data[q + 1] = img.data[q + 2] = v; img.data[q + 3] = 255;
    }
    tc.putImageData(img, 0, 0);
    const cc = c.getContext('2d')!; cc.imageSmoothingQuality = 'high'; cc.drawImage(t, 0, 0, c.width, c.height);releaseCanvas(t);
    out.push(c);
  }
  if (!out.length) for (const [a, b] of [[0, 0.16], [0.84, 1]]) {
    const c = document.createElement('canvas'); c.width = W; c.height = Math.round(H * (b - a));
    const cc = c.getContext('2d')!; cc.filter = 'grayscale(1) contrast(1.6)'; cc.drawImage(src, 0, -Math.round(H * a));
    out.push(c);
  }
  return out;
}

/** Whole-page version for bills: every blue-printed line on the page is read in one pass. */
export async function readStampAnywhere(src: HTMLCanvasElement, onProgress?: (t: string) => void): Promise<Stamp> {
  const W = src.width, H = src.height;
  const px = src.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const oc = out.getContext('2d')!; const img = oc.createImageData(W, H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const r = px[p], g = px[p + 1], b = px[p + 2]; const v = b > r + 35 && b > g + 25 && b > 80 ? 0 : 255;
    img.data[p] = img.data[p + 1] = img.data[p + 2] = v; img.data[p + 3] = 255;
  }
  oc.putImageData(img, 0, 0);
  const w = await ocr(onProgress);
  const { PSM } = await import('tesseract.js');
  await w.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
  try { const { data } = await w.recognize(out); return parseStamp(data.text); }
  finally { await w.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK }); }
}

export async function readStamp(src: HTMLCanvasElement, onProgress?: (t: string) => void, signal?:AbortSignal): Promise<Stamp> {
  const w = await ocr(onProgress);
  if(signal?.aborted)throw Error('Scan timed out');
  const found: Stamp[] = [], canvases=stampCanvases(src);
  const clean=()=>canvases.forEach(releaseCanvas);signal?.addEventListener('abort',clean,{once:true});
  try{for (const c of canvases) {
    if(signal?.aborted)throw Error('Scan timed out');
    const { data } = await w.recognize(c);
    const st = parseStamp(data.text);
    if (st.at || st.reference || st.lat != null) found.push(st);
    releaseCanvas(c);
  }}finally{signal?.removeEventListener('abort',clean);clean();}
  const best: Stamp = { raw: found.map(f => f.raw).join(' | ') };
  const vote = <K extends keyof Stamp>(k: K) => {
    const n = new Map<string, number>();
    for (const f of found) if (f[k] != null) n.set(String(f[k]), (n.get(String(f[k])) ?? 0) + (k === 'reference' && String(f[k]).length === 14 ? 2 : 1));
    return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  const at = vote('at'), ref = vote('reference'), lat = vote('lat'), lng = vote('lng'), name = vote('name');
  if (at) best.at = at; if (ref) best.reference = ref; if (name) best.name = name;
  if (lat) best.lat = +lat; if (lng) best.lng = +lng;
  return best;
}

// ---------- seven-segment display ----------
function boxBlur(a: Float32Array, W: number, H: number, r: number): Float32Array {
  let src: Float32Array = a; const tmp = new Float32Array(W * H); let dst: Float32Array = new Float32Array(W * H);
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < H; y++) {
      let acc = 0; const o = y * W;
      for (let x = -r; x <= r; x++) acc += src[o + Math.min(W - 1, Math.max(0, x))];
      for (let x = 0; x < W; x++) {
        tmp[o + x] = acc / (2 * r + 1);
        acc += src[o + Math.min(W - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < W; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(H - 1, Math.max(0, y)) * W + x];
      for (let y = 0; y < H; y++) {
        dst[y * W + x] = acc / (2 * r + 1);
        acc += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x];
      }
    }
    if (pass === 0) { src = dst; dst = new Float32Array(W * H); } else { const t = src; src = dst; dst = t; }
  }
  return src;
}

function darkMask(g: Float32Array, W: number, H: number): Uint8Array {
  const s = boxBlur(g, W, H, 1), bg = boxBlur(s, W, H, 11);
  const hp = new Float32Array(W * H), sq = new Float32Array(W * H);
  for (let i = 0; i < hp.length; i++) { hp[i] = s[i] - bg[i]; sq[i] = hp[i] * hp[i]; }
  const v = boxBlur(sq, W, H, 24);
  const m = new Uint8Array(W * H);
  for (let i = 0; i < m.length; i++) m[i] = hp[i] < -0.9 * (Math.sqrt(v[i]) + 1) ? 1 : 0;
  const e = new Uint8Array(W * H), o = new Uint8Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x; e[i] = m[i] & m[i - 1] & m[i + 1] & m[i - W] & m[i + W] & m[i - W - 1] & m[i - W + 1] & m[i + W - 1] & m[i + W + 1];
  }
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x; o[i] = e[i] | e[i - 1] | e[i + 1] | e[i - W] | e[i + W] | e[i - W - 1] | e[i - W + 1] | e[i + W - 1] | e[i + W + 1];
  }
  return o;
}

type Blob = { id: number; x0: number; y0: number; x1: number; y1: number; n: number };
function label(m: Uint8Array, W: number, H: number): { lab: Int32Array; blobs: Blob[] } {
  const lab = new Int32Array(W * H); const blobs: Blob[] = []; const stack: number[] = [];
  for (let i = 0; i < m.length; i++) {
    if (!m[i] || lab[i]) continue;
    const b: Blob = { id: blobs.length + 1, x0: W, y0: H, x1: 0, y1: 0, n: 0 };
    lab[i] = b.id; stack.push(i);
    while (stack.length) {
      const j = stack.pop()!, x = j % W, y = (j / W) | 0;
      b.n++; if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
      if (x > 0 && m[j - 1] && !lab[j - 1]) { lab[j - 1] = b.id; stack.push(j - 1); }
      if (x < W - 1 && m[j + 1] && !lab[j + 1]) { lab[j + 1] = b.id; stack.push(j + 1); }
      if (y > 0 && m[j - W] && !lab[j - W]) { lab[j - W] = b.id; stack.push(j - W); }
      if (y < H - 1 && m[j + W] && !lab[j + W]) { lab[j + W] = b.id; stack.push(j + W); }
    }
    b.x1++; b.y1++; blobs.push(b);
  }
  return { lab, blobs };
}

const SEG: [number[], string][] = [
  [[1, 1, 1, 1, 1, 1, 0], '0'], [[0, 1, 1, 0, 0, 0, 0], '1'], [[1, 1, 0, 1, 1, 0, 1], '2'], [[1, 1, 1, 1, 0, 0, 1], '3'],
  [[0, 1, 1, 0, 0, 1, 1], '4'], [[1, 0, 1, 1, 0, 1, 1], '5'], [[1, 0, 1, 1, 1, 1, 1], '6'], [[1, 1, 1, 0, 0, 0, 0], '7'],
  [[1, 1, 1, 1, 1, 1, 1], '8'], [[1, 1, 1, 1, 0, 1, 1], '9'],
];
/** Decodes one digit cell; returns '?' when no pattern fits clearly. */
function digit(m: Uint8Array, W: number, x0: number, x1: number, y0: number, y1: number): string {
  const ww = x1 - x0, hh = y1 - y0;
  if (ww < hh * 0.3) return '1';
  const z = (a: number, b: number, c: number, d: number) => {
    let n = 0, t = 0;
    for (let y = y0 + Math.floor(a * hh); y < Math.max(y0 + Math.floor(a * hh) + 1, y0 + Math.floor(b * hh)); y++)
      for (let x = x0 + Math.floor(c * ww); x < Math.max(x0 + Math.floor(c * ww) + 1, x0 + Math.floor(d * ww)); x++) { t++; n += m[y * W + x]; }
    return t ? n / t : 0;
  };
  const zs = [z(0, .18, .25, .75), z(.12, .45, .6, 1), z(.55, .88, .55, 1), z(.82, 1, .2, .75), z(.55, .88, 0, .45), z(.12, .45, 0, .4), z(.4, .6, .25, .75)];
  const scored = SEG.map(([bits, d]) => ({ d, s: bits.reduce((a, b, i) => a + (b ? zs[i] - (zs[i] < 0.12 ? 0.3 : 0) : -1.5 * zs[i]), 0) })).sort((a, b) => b.s - a.s);
  return scored[0].s - scored[1].s > 0.12 ? scored[0].d : '?';
}

function readLcd(src: HTMLCanvasElement, makePreview = true): { digits: string; code: 4 | 5 | 6 | null; crop: string | null } {
  const s = Math.min(1,(mobileDevice()?700:900) / Math.max(src.width, src.height));
  const W = Math.round(src.width * s), H = Math.round(src.height * s);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const cx = c.getContext('2d', { willReadFrequently: true })!; cx.drawImage(src, 0, 0, W, H);
  const px = cx.getImageData(0, 0, W, H).data;releaseCanvas(c); const g = new Float32Array(W * H);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) g[i] = 0.299 * px[p] + 0.587 * px[p + 1] + 0.114 * px[p + 2];
  const m = darkMask(g, W, H);
  const { lab, blobs } = label(m, W, H);
  const frame = blobs.filter(b => {
    const w = b.x1 - b.x0, h = b.y1 - b.y0;
    return w > W * 0.25 && h > H * 0.08 && w / h > 1.8 && w / h < 7 && b.n / (w * h) < 0.35;
  }).sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0))[0];
  if (!frame) return { digits: '', code: null, crop: null };
  let cropUrl: string | null = null;
  if (makePreview) {
  const crop = document.createElement('canvas');
  const fx = frame.x0 / s, fy = frame.y0 / s, fw = (frame.x1 - frame.x0) / s, fh = (frame.y1 - frame.y0) / s;
  crop.width = Math.round(Math.min(1100, fw)); crop.height = Math.round(crop.width * fh / fw);
  crop.getContext('2d')!.drawImage(src, fx, fy, fw, fh, 0, 0, crop.width, crop.height);
  cropUrl = crop.toDataURL('image/jpeg', 0.85);releaseCanvas(crop);
  }
  // Inside the frame: drop blobs touching the frame edge, then find the tallest row band (the digits).
  const { x0, y0, x1, y1 } = frame; const iw = x1 - x0, ih = y1 - y0;
  const inner = new Uint8Array(iw * ih); const edge = new Set<number>([frame.id]);
  for (let x = x0; x < x1; x++) { edge.add(lab[y0 * W + x]); edge.add(lab[(y1 - 1) * W + x]); }
  for (let y = y0; y < y1; y++) { edge.add(lab[y * W + x0]); edge.add(lab[y * W + x1 - 1]); }
  for (let y = 0; y < ih; y++) for (let x = 0; x < iw; x++) { const l = lab[(y + y0) * W + x + x0]; if (l && !edge.has(l)) inner[y * iw + x] = 1; }
  const rowp = new Uint32Array(ih); for (let y = 0; y < ih; y++) for (let x = 0; x < iw; x++) rowp[y] += inner[y * iw + x];
  const runs: [number, number][] = []; let st = -1;
  for (let y = 0; y <= ih; y++) { const on = y < ih && rowp[y] > iw * 0.02; if (on && st < 0) st = y; if (!on && st >= 0) { if (y - st > ih * 0.2) runs.push([st, y]); st = -1; } }
  if (!runs.length) return { digits: '', code: null, crop: cropUrl };
  const [t, b] = runs.sort((a, c2) => (c2[1] - c2[0]) - (a[1] - a[0]))[0]; const bh = b - t;
  const col = new Uint8Array(iw); for (let x = 0; x < iw; x++) for (let y = t; y < b; y++) if (inner[y * iw + x]) { col[x] = 1; break; }
  const cells: [number, number][] = [];
  for (let x = 0; x < iw;) { if (!col[x]) { x++; continue; } let j = x; while (j < iw && col[j]) j++; const l = cells[cells.length - 1]; if (l && x - l[1] < bh * 0.1 && j - l[0] < bh * 0.75) l[1] = j; else cells.push([x, j]); x = j; }
  let digits = '';
  for (const [c0, c1] of cells) {
    let top = -1, bot = -1;
    for (let y = t; y < b; y++) for (let x = c0; x < c1; x++) if (inner[y * iw + x]) { if (top < 0) top = y; bot = y; break; }
    if (top < 0) continue;
    const ch = bot - top + 1;
    if (ch < bh * 0.35) { if (c1 - c0 < bh * 0.3 && bot > t + bh * 0.7) digits += '.'; continue; }
    digits += digit(inner, iw, c0, c1, top, bot + 1);
  }
  // Register code: a small digit above the left end of the main digits.
  let code: 4 | 5 | 6 | null = null;
  const small = blobs.filter(q => q.y1 <= y0 + t && q.y0 > y0 && q.x0 > x0 && q.x1 < x0 + iw * 0.3 && !edge.has(q.id) && q.y1 - q.y0 > bh * 0.15);
  if (small.length) {
    const sx0 = Math.min(...small.map(q => q.x0)) - x0, sx1 = Math.max(...small.map(q => q.x1)) - x0;
    const sy0 = Math.min(...small.map(q => q.y0)) - y0, sy1 = Math.max(...small.map(q => q.y1)) - y0;
    if (sy1 - sy0 > bh * 0.25 && sy1 - sy0 < bh * 0.8) { const d = digit(inner, iw, sx0, sx1, sy0, sy1); if (d === '4' || d === '5' || d === '6') code = +d as 4 | 5 | 6; }
  }
  return { digits, code, crop: cropUrl };
}

/** Value from decoded digits: needs at least 5 clear digits; a decimal point is honoured when seen. */
export function digitsValue(d: string): number | null {
  const t = d.replace(/^\.+|\.+$/g, '');
  if (!t || t.includes('?')) return null;
  const parts = t.split('.').filter(Boolean);
  if (parts.length > 2) return null;
  const v = Number(parts.join('.'));
  return parts[0].length >= 5 && Number.isFinite(v) ? v : null;
}

/** Optional, display-only OCR: no watermark recognition, remote call or preview creation. */
export async function readMeterDisplay(file: File): Promise<{digits:string;kwh:number|null;code:4|5|6|null}> {
  const src = await load(file);
  try {
    const result = readLcd(src, false);
    return { digits:result.digits, kwh:digitsValue(result.digits), code:result.code };
  } finally { releaseCanvas(src); }
}

export async function scanMeterPhoto(file: File, onProgress?: (t: string) => void): Promise<MeterScan> {
  const src = await load(file);
  const th = document.createElement('canvas'); th.width = 240; th.height = Math.round(240 * src.height / src.width);
  th.getContext('2d')!.drawImage(src, 0, 0, th.width, th.height);
  const thumb = th.toDataURL('image/jpeg', 0.7);releaseCanvas(th);
  onProgress?.('Reading the display…');
  let lcd: ReturnType<typeof readLcd> = { digits: '', code: null, crop: null };
  try { lcd = readLcd(src); } catch { /* keep blank */ }
  onProgress?.('Reading the photo stamp…');
  let stamp: Stamp = { raw: '' };
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  try {stamp=await Promise.race([readStamp(src,onProgress,controller.signal),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();releaseOcr();reject(Error('Scan timed out'));},10000)})]);}catch{stamp={raw:''};}finally{clearTimeout(timer);releaseCanvas(src);if(mobileDevice()&&!controller.signal.aborted)releaseOcr();}
  return { file, stamp, digits: lcd.digits, kwh: digitsValue(lcd.digits), code: lcd.code, lcd: lcd.crop, thumb };
}

/**
 * Picks a register for each photo. Order of evidence: the previous bill/visit readings (each value goes to the
 * register it sits just above), the register code read on the display, then size (Total > Off-peak > Peak).
 */
export function assignRegisters(vals: { kwh: number | null; code: 4 | 5 | 6 | null }[], prior?: Partial<Record<Register, number | null>>): (Register | null)[] {
  const out: (Register | null)[] = vals.map(v => codeRegister(v.code));
  const p = prior ?? {};
  const regs: Register[] = ['total', 'peak', 'off_peak'];
  vals.forEach((v, i) => {
    if (v.kwh == null) return;
    const fits = regs.filter(r => p[r] != null && v.kwh! >= p[r]! - 1 && v.kwh! <= p[r]! * 1.5 + 5000)
      .sort((a, b) => (v.kwh! - p[a]!) - (v.kwh! - p[b]!));
    if (fits.length) out[i] = fits[0];
  });
  const free = vals.map((v, i) => ({ v, i })).filter(x => !out[x.i] && x.v.kwh != null).sort((a, b) => b.v.kwh! - a.v.kwh!);
  const left = regs.filter(r => !out.includes(r));
  const order: Register[] = free.length + (3 - left.length) >= 3 ? ['total', 'off_peak', 'peak'] : ['off_peak', 'peak', 'total'];
  for (const x of free) { const r = order.find(o => left.includes(o)); if (r) { out[x.i] = r; left.splice(left.indexOf(r), 1); } }
  return out;
}
