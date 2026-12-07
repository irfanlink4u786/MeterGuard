/**
 * Keeps an unfinished meter-reading form on the phone, so it survives the app being closed or reloaded
 * (Android often closes the app while the camera is open). Text fields go to localStorage, photos to IndexedDB.
 */
export type Draft = {
  region: string; selected: string; modalSearch: string; date: string; peak: string; offPeak: string; total: string;
  cpTheft: string; status: string; notes: string; scanMeta: unknown; savedAt: number;
};
const KEY = 'mg_reading_draft';
const DB = 'mg-draft', STORE = 'photos';

export function loadDraft(region: string, maxAgeH = 12): Draft | null {
  try {
    const d = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Draft | null;
    return d && d.region === region && Date.now() - d.savedAt < maxAgeH * 3600000 ? d : null;
  } catch { return null; }
}
export function saveDraft(d: Omit<Draft, 'savedAt'>) {
  try {
    const empty = !d.selected && !d.peak && !d.offPeak && !d.total && !d.notes;
    if (empty) localStorage.removeItem(KEY); else localStorage.setItem(KEY, JSON.stringify({ ...d, savedAt: Date.now() }));
  } catch { /* storage blocked */ }
}

function db(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  });
}
export async function savePhoto(kind: string, file: File | null) {
  try {
    const d = await db(); const tx = d.transaction(STORE, 'readwrite');
    if (file) tx.objectStore(STORE).put(file, kind); else tx.objectStore(STORE).delete(kind);
    await new Promise(r => { tx.oncomplete = r; tx.onerror = r; });
  } catch { /* IndexedDB unavailable */ }
}
export async function loadPhotos(): Promise<Record<string, File>> {
  try {
    const d = await db(); const tx = d.transaction(STORE, 'readonly'); const s = tx.objectStore(STORE);
    const out: Record<string, File> = {};
    await Promise.all(['peak', 'off_peak', 'total'].map(k => new Promise<void>(res => {
      const q = s.get(k); q.onsuccess = () => { if (q.result instanceof Blob) out[k] = q.result as File; res(); }; q.onerror = () => res();
    })));
    return out;
  } catch { return {}; }
}
export async function clearDraft() {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  for (const k of ['peak', 'off_peak', 'total']) await savePhoto(k, null);
}
