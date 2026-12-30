/** Recover unsubmitted readings after Android closes or reloads the web app. */
export type Draft = {
  region: string; selected: string; modalSearch: string; date: string; peak: string; offPeak: string; total: string;
  cpTheft: string; status: string; notes: string; scanMeta: unknown; hasPhotos?: boolean; savedAt: number;
};
const KEY = 'mg_reading_draft', DB = 'mg-draft', STORE = 'photos';
const kinds = ['peak', 'off_peak', 'total'];
const keyFor = (region: string) => KEY + ':' + region;
const photoKey = (region: string, kind: string) => region + ':' + kind;
function legacyDraft(): Draft | null { try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; } }
export function loadDraft(region: string, maxAgeH = 72): Draft | null {
  try {
    const d = JSON.parse(localStorage.getItem(keyFor(region)) ?? 'null') as Draft | null;
    const found = d ?? legacyDraft();
    return found && found.region === region && Date.now() - found.savedAt < maxAgeH * 3600000 ? found : null;
  } catch { return null; }
}
export function saveDraft(d: Omit<Draft, 'savedAt'>) {
  try {
    if (!d.selected && !d.modalSearch && !d.peak && !d.offPeak && !d.total && !d.notes && !d.hasPhotos) localStorage.removeItem(keyFor(d.region));
    else localStorage.setItem(keyFor(d.region), JSON.stringify({ ...d, savedAt: Date.now() }));
  } catch { /* device storage may be unavailable */ }
}
function db(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE); };
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); r.onblocked = () => no(Error('Draft storage unavailable'));
  });
}
function complete(tx: IDBTransaction) { return new Promise<void>((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = () => no(tx.error); tx.onabort = () => no(tx.error); }); }
export async function savePhoto(region: string, kind: string, file: File | null): Promise<boolean> {
  let d: IDBDatabase | undefined;
  try {
    d = await db(); const tx = d.transaction(STORE, 'readwrite'), done = complete(tx);
    if (file) tx.objectStore(STORE).put(file, photoKey(region, kind)); else tx.objectStore(STORE).delete(photoKey(region, kind));
    await done; return true;
  } catch { return false; } finally { d?.close(); }
}
export async function loadPhotos(region: string): Promise<Record<string, File>> {
  let d: IDBDatabase | undefined;
  try {
    d = await db(); const tx = d.transaction(STORE, 'readonly'), store = tx.objectStore(STORE);
    const old = legacyDraft(), fromLegacy = old?.region === region && Date.now() - old.savedAt < 72*3600000;
    const out: Record<string, File> = {};
    const get = (k: string) => new Promise<unknown>(res => { const q = store.get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(null); });
    const pairs = await Promise.all(kinds.map(k => Promise.all([get(photoKey(region,k)), fromLegacy ? get(k) : Promise.resolve(null)]).then(([file,legacy])=>({k,file,legacy}))));
    for (const {k,file,legacy} of pairs) { const v = file ?? legacy; if (v instanceof Blob) out[k] = v instanceof File ? v : new File([v], k+'.jpg', {type:v.type}); }
    // Copy old photos into this region before the previous keys can be retired.
    if (fromLegacy) for (const {k,file} of pairs) if (!(file instanceof Blob) && out[k]) await savePhoto(region,k,out[k]);
    return out;
  } catch { return {}; } finally { d?.close(); }
}
export async function clearDraft(region: string) {
  const legacy = legacyDraft()?.region === region;
  try { localStorage.removeItem(keyFor(region)); if(legacy)localStorage.removeItem(KEY); } catch { /* ignore */ }
  let d: IDBDatabase | undefined;
  try {
    d = await db(); const tx = d.transaction(STORE,'readwrite'), done = complete(tx);
    for (const k of kinds) { tx.objectStore(STORE).delete(photoKey(region,k)); if(legacy)tx.objectStore(STORE).delete(k); }
    await done;
  } catch { /* ignore */ } finally { d?.close(); }
}

/** Snapshot an Android content-provider File while the picker still owns it.
 * Byte-for-byte copy only; no image decoding, resizing, compression or OCR. */
export async function copyEvidencePhoto(file:File):Promise<File>{
  if(!file.size||file.size>8*1024*1024)throw Error('Invalid photo size');
  const bytes=await file.arrayBuffer();
  if(bytes.byteLength!==file.size)throw Error('Camera file changed during attachment');
  return new File([bytes],file.name||'meter.jpg',{type:file.type,lastModified:file.lastModified});
}
