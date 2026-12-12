import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { FileText, UploadCloud, X } from 'lucide-react';
import { readBillPdf, openBillPdf, accountKey, billPhotoTime, type BillFields, type HistoryLine } from './billPdf';
import { unzipSync } from 'fflate';
import BillsDue from './BillsDue';
import VisitPlan from './VisitPlan';
import CorporateImport from './CorporateImport';

type Bill = BillFields & { ocr: boolean };
type BulkItem = { file: File; page?: number; pages?: number; site?: BillSite; matchedBy?: string; status: 'waiting' | 'reading' | 'saved' | 'review' | 'error'; text: string; bill?: Bill };
type Account = { site_id: string; consumer_id: string | null; reference_no: string | null; ru?: string | null; disco?: string | null };

/** One page of a merged PDF as its own PDF, so each site keeps only its own bill. */
const SAVED_KEY = 'mg-bulk-saved';
const fileKey = (f: File) => `${f.name}|${f.size}`;
function savedKeys(): Set<string> { try { return new Set(JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]') as string[]); } catch { return new Set(); } }
function rememberSaved(f: File) { try { const k = [...savedKeys(), fileKey(f)].slice(-5000); localStorage.setItem(SAVED_KEY, JSON.stringify(k)); } catch { /* storage full or blocked */ } }

async function pagePdf(file: File, page: number): Promise<File> {
  const { PDFDocument } = await import('pdf-lib');
  const src = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
  const out = await PDFDocument.create();
  const [copy] = await out.copyPages(src, [page - 1]);
  out.addPage(copy);
  return new File([(await out.save()) as Uint8Array<ArrayBuffer>], file.name.replace(/\.pdf$/i, '') + `-p${page}.pdf`, { type: 'application/pdf' });
}

export type BillSite = { id: string; site_code: string; grid: string | null; cluster_owner: string | null };
export type BillCycle = {
  id: string; site_id: string; billing_month: string; reading_date: string | null; issuance_date: string | null;
  baseline_total: number | null; baseline_peak: number | null; baseline_offpeak: number | null; multiplier: number;
  last_billed_kwh: number | null; consumer_id: string | null; bill_pdf_path: string | null; created_at: string;
};

type Form = { month: string; date: string; time: string; total: string; peak: string; offPeak: string; mf: string; units: string; reference: string; consumer: string; issue: string };
const blank: Form = { month: '', date: '', time: '12:00', total: '', peak: '', offPeak: '', mf: '1', units: '', reference: '', consumer: '', issue: '' };
const nf = (v: number | null | undefined, d = 0) => v == null ? '—' : Number(v).toLocaleString('en-PK', { maximumFractionDigits: d, minimumFractionDigits: d });
const pkt = (iso: string | null) => iso ? new Date(iso).toLocaleString('en-PK', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '—';
const monthLabel = (m: string) => new Date(m.slice(0, 7) + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const numOrNull = (s: string) => s.trim() === '' ? null : Number(s.replace(/,/g, ''));

export function fromBill(f: BillFields): Form {
  const month = f.billMonth ?? (f.readingDate ? f.readingDate.slice(0, 7) : '');
  return {
    month, date: f.readingDate ?? '', time: f.readingTime ?? '12:00',
    total: f.total != null ? String(f.total) : '', peak: f.peak != null ? String(f.peak) : '', offPeak: f.offPeak != null ? String(f.offPeak) : '',
    mf: f.mf != null ? String(f.mf) : '1', units: f.units != null ? String(f.units) : '', reference: f.reference ?? '', consumer: f.consumerId ?? '', issue: f.issueDate ?? '',
  };
}

export default function BillUpload({ client, region, sites, cycles, onSaved, uploadOnly }: { client: SupabaseClient; region: string; sites: BillSite[]; cycles: BillCycle[]; onSaved: () => void; uploadOnly?: boolean }) {
  const [search, setSearch] = useState('');
  const [siteId, setSiteId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState('');
  const [form, setForm] = useState<Form>(blank);
  const [history, setHistory] = useState<HistoryLine[]>([]);
  const [reading, setReading] = useState(false);
  const [note, setNote] = useState<{ kind: 'ok' | 'warn' | 'err' | 'info'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [listQuery, setListQuery] = useState('');
  const [bulk, setBulk] = useState<BulkItem[]>([]);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [reviewing, setReviewing] = useState<BulkItem | null>(null);
  const [uploadMode, setUploadMode] = useState<'single' | 'bulk'>('bulk');
  const [siteDisco, setSiteDisco] = useState<Map<string, string | null>>(() => new Map());

  // DISCO accounts (consumer ID / reference no.) of the sites this user can see: used to match merged bills to sites.
  useEffect(() => {
    let live = true;
    (async () => {
      const all: Account[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client.from('meter_site_accounts').select('site_id,consumer_id,reference_no,ru,disco').range(from, from + 999);
        if (error || !data) break;
        all.push(...data); if (data.length < 1000) break;
      }
      if (live) setAccounts(all);
      const { data: d } = await client.from('meter_sites').select('id,disco').not('disco', 'is', null);
      if (live && d) setSiteDisco(new Map(d.map(r => [r.id as string, r.disco as string])));
    })();
    return () => { live = false; };
  }, [client]);

  const site = sites.find(s => s.id === siteId) ?? null;
  const matches = useMemo(() => sites.filter(s => s.site_code.includes(search.trim())).slice(0, 50), [sites, search]);
  const siteById = useMemo(() => new Map(sites.map(s => [s.id, s])), [sites]);
  const siteCycles = useMemo(() => cycles.filter(c => c.site_id === siteId), [cycles, siteId]);
  const [timeFix, setTimeFix] = useState<{ running: boolean; done: number; total: number; changed: number } | null>(null);
  /** Saved bills still at the 12:00 default: read the meter photo stamp on each PDF and store its real date and time. */
  async function fixReadingTimes() {
    const ids = new Set(sites.map(x => x.id));
    const todo = cycles.filter(c => ids.has(c.site_id) && c.bill_pdf_path && c.reading_date && new Date(c.reading_date).getUTCHours() === 7 && new Date(c.reading_date).getUTCMinutes() === 0);
    const st = { running: true, done: 0, total: todo.length, changed: 0 }; setTimeFix({ ...st });
    for (const c of todo) {
      try {
        const { data } = await client.storage.from('meter-bills').download(c.bill_pdf_path!);
        const at = data ? await billPhotoTime(data) : null;
        if (at) {
          const diff = (Date.parse(at.slice(0, 10)) - Date.parse(new Date(Date.parse(c.reading_date!) + 5 * 3600e3).toISOString().slice(0, 10))) / 864e5;
          if (diff >= -3 && diff <= 7) {
            const { error } = await client.from('meter_billing_cycles').update({ reading_date: new Date(at + ':00+05:00').toISOString() }).eq('id', c.id);
            if (!error) st.changed++;
          }
        }
      } catch { /* skip this bill */ }
      st.done++; setTimeFix({ ...st });
    }
    st.running = false; setTimeFix({ ...st });
    if (st.changed) onSaved();
  }
  const bulkCount = (st: BulkItem['status']) => bulk.filter(x => x.status === st).length;
  const listed = useMemo(() => cycles.filter(c => (siteById.get(c.site_id)?.site_code ?? '').includes(listQuery.trim())), [cycles, siteById, listQuery]);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, [k]: e.target.value }));

  function noteFor(bill: Bill): { kind: 'ok' | 'warn' | 'err'; text: string } {
    const missing = [!bill.readingDate && 'reading date', bill.total == null && 'total register'].filter(Boolean).join(' and ');
    const how = bill.ocr ? 'Scanned bill read with OCR' : 'Read from the bill';
    if (bill.estimated) return { kind: 'err', text: `${bill.note} ${missing ? `Fill in the ${missing} from the PDF.` : ''}` };
    if (!bill.hasText && !bill.ocr) return { kind: 'warn', text: 'No text could be read from this PDF. Type the reading date and total register from the bill.' };
    if (missing) return { kind: 'warn', text: `${how}: ${bill.found.length ? bill.found.join(', ') : 'nothing usable'}. Fill in the ${missing} from the PDF.${bill.note ? ' ' + bill.note : ''}` };
    if (bill.verified) return { kind: 'ok', text: `${how} and checked: present − previous readings × MF match the ${nf(bill.units)} units printed on the bill.${bill.note ? ' ' + bill.note : ''} Confirm the reading date, then save.` };
    return { kind: 'warn', text: `${how}: ${bill.found.join(', ')}. ${bill.note ?? 'These readings could not be checked against the units on the bill.'} Compare them with the PDF before saving.` };
  }
  const byConsumer = useMemo(() => new Map(accounts.filter(a => a.consumer_id).map(a => [accountKey(a.consumer_id), a.site_id])), [accounts]);
  const byReference = useMemo(() => new Map(accounts.filter(a => a.reference_no).map(a => [accountKey(a.reference_no), a.site_id])), [accounts]);
  /** The site a bill belongs to, from the consumer ID or reference number printed on it. */
  const siteFromBill = (b: BillFields): { site: BillSite; by: string } | undefined => {
    const c = accountKey(b.consumerId), r = accountKey(b.reference);
    const id = (c && byConsumer.get(c)) || (r.length === 14 && byReference.get(r));
    const site = id ? siteById.get(id) : undefined;
    return site ? { site, by: c && byConsumer.get(c) ? 'consumer ID ' + c : 'reference ' + b.reference } : undefined;
  };
  const siteFromName = (name: string) => { const code = name.match(/\d{4,6}/)?.[0]; return code ? sites.find(s => s.site_code === code) : undefined; };

  /** Validates one bill and stores its PDF and reading. Returns a one-line summary, or throws a message for the user. */
  async function storeBill(target: BillSite, pdf: File, f: Form, hist?: HistoryLine[]): Promise<string> {
    const peak = numOrNull(f.peak), offPeak = numOrNull(f.offPeak), mf = numOrNull(f.mf) ?? 1, units = numOrNull(f.units);
    let total = numOrNull(f.total);
    if (total == null && peak != null && offPeak != null) total = peak + offPeak;
    if (!/^\d{4}-\d{2}$/.test(f.month)) throw Error('Enter the bill month.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date)) throw Error('Enter the meter reading date printed on the bill.');
    if (total == null || !Number.isFinite(total) || total < 0) throw Error('Enter the total register reading (present reading) from the bill.');
    if ([peak, offPeak, units].some(v => v != null && (!Number.isFinite(v) || v < 0)) || !(mf > 0)) throw Error('Readings, units and MF must be positive numbers.');
    const readingAt = new Date(`${f.date}T${f.time || '12:00'}:00+05:00`);
    if (readingAt.getTime() > Date.now() + 5 * 60000) throw Error('The reading date cannot be in the future.');
    const later = cycles.find(c => c.site_id === target.id && c.reading_date && new Date(c.reading_date) > readingAt && c.baseline_total != null && c.baseline_total < total!);
    if (later) throw Error(`A later bill (${monthLabel(later.billing_month)}) has a lower total register (${nf(later.baseline_total, 2)}). Check the reading.`);
    const path = `${target.id}/${f.month}-${crypto.randomUUID().slice(0, 8)}.pdf`;
    let up = await client.storage.from('meter-bills').upload(path, pdf, { contentType: 'application/pdf', upsert: false }).catch(e => ({ error: e as Error }));
    for (let n = 1; up.error && n < 4; n++) { await new Promise(r => setTimeout(r, 2000 * n)); up = await client.storage.from('meter-bills').upload(path, pdf, { contentType: 'application/pdf', upsert: true }).catch(e => ({ error: e as Error })); }
    if (up.error) throw Error('PDF upload failed: ' + up.error.message);
    const row = {
      site_id: target.id, billing_month: f.month + '-01', reading_date: readingAt.toISOString(), issuance_date: f.issue || null,
      baseline_total: total, baseline_peak: peak, baseline_offpeak: offPeak, multiplier: mf, last_billed_kwh: units,
      consumer_id: f.reference.trim() || null, bill_pdf_path: path, bill_pdf_page: 1,
    };
    let res = await client.from('meter_billing_cycles').upsert(row, { onConflict: 'site_id,billing_month' });
    for (let n = 1; res.error && /fetch|network|timeout|gateway/i.test(res.error.message) && n < 4; n++) { await new Promise(r => setTimeout(r, 2000 * n)); res = await client.from('meter_billing_cycles').upsert(row, { onConflict: 'site_id,billing_month' }); }
    if (res.error) { await client.storage.from('meter-bills').remove([path]); throw Error(res.error.message); }
    // The bill's own 12-month history (units, MDI, bill, payment per month) for the Site Query page.
    if (hist?.length) {
      await client.from('meter_bill_history_lines').upsert(hist.map(h => ({ site_id: target.id, month: h.month + '-01', kwh: h.kwh, mdi: h.mdi, bill_amount: h.bill, payment: h.payment, from_bill_month: f.month + '-01', updated_at: new Date().toISOString() })), { onConflict: 'site_id,month' });
    }
    // Remember this site's DISCO account so its next bills are matched automatically.
    const consumer = accountKey(f.consumer), reference = accountKey(f.reference);
    if (consumer || reference.length === 14) {
      const acc = { site_id: target.id, consumer_id: consumer || null, reference_no: reference.length === 14 ? reference : null, ru: (f.reference.trim().match(/([UR])$/i)?.[1] ?? '').toUpperCase() || null, source: 'bill', updated_at: new Date().toISOString() };
      const known = accounts.find(a => a.site_id === target.id);
      const merged = { ...acc, consumer_id: acc.consumer_id ?? known?.consumer_id ?? null, reference_no: acc.reference_no ?? known?.reference_no ?? null };
      const { error } = await client.from('meter_site_accounts').upsert(merged, { onConflict: 'site_id' });
      if (!error) setAccounts(list => [...list.filter(a => a.site_id !== target.id), merged]);
    }
    window.dispatchEvent(new CustomEvent('mg-bill-saved', { detail: { site_id: target.id, billing_month: f.month + '-01', reading_date: readingAt.toISOString() } }));
    return `${monthLabel(f.month)} bill read ${pkt(readingAt.toISOString())}, total register ${nf(total, 2)} kWh`;
  }

  async function choose(f: File | null, known?: { bill: Bill; site?: BillSite; page?: number }) {
    setNote(null);
    if (!f) return;
    if (f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name)) return setNote({ kind: 'err', text: 'Choose a PDF bill.' });
    if (f.size > 20 * 1024 * 1024) return setNote({ kind: 'err', text: 'The PDF is larger than 20 MB.' });
    if (preview) URL.revokeObjectURL(preview);
    let one = f;
    if (known?.page) { try { one = await pagePdf(f, known.page); } catch { /* keep the whole file */ } }
    setFile(one); setPreview(URL.createObjectURL(one)); setForm(blank); setHistory([]);
    const hit = known?.site ?? (!siteId ? siteFromName(f.name) : undefined);
    if (hit) { setSiteId(hit.id); setSearch(hit.site_code); }
    if (known) { setForm(fromBill(known.bill)); setHistory(known.bill.history ?? []); setNote(noteFor(known.bill)); return; }
    setReading(true);
    try {
      const bill = await readBillPdf(f, text => setNote({ kind: 'info', text }));
      setForm(fromBill(bill)); setHistory(bill.history ?? []); setNote(noteFor(bill));
      const linked = !siteId && !hit ? siteFromBill(bill) : undefined;
      if (linked) { setSiteId(linked.site.id); setSearch(linked.site.site_code); }
    } catch (e) {
      setNote({ kind: 'warn', text: 'Could not read this PDF automatically (' + (e instanceof Error ? e.message : String(e)) + '). Type the values from the bill.' });
    } finally { setReading(false); }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault(); setNote(null);
    if (!site) return setNote({ kind: 'err', text: `Select the ${region} site this bill belongs to.` });
    if (!file) return setNote({ kind: 'err', text: 'Choose the bill PDF.' });
    setSaving(true);
    try {
      const summary = await storeBill(site, file, form, history);
      setNote({ kind: 'ok', text: `Saved: site ${site.site_code}, ${summary}. Field readings for this site now start from this bill reading.` });
      setBulk(q => q.map(x => x === reviewing ? { ...x, status: 'saved', text: summary } : x)); if (reviewing) setUploadMode('bulk'); setReviewing(null);
      setFile(null); if (preview) URL.revokeObjectURL(preview); setPreview(''); setForm(blank);
      onSaved();
    } catch (err) { setNote({ kind: 'err', text: err instanceof Error ? err.message : String(err) }); }
    finally { setSaving(false); }
  }

  /** Bulk: read each PDF (named with its site ID); save the ones that check out, keep the rest for review. */
  async function runBulk(picked: File[]) {
    // Zip files are opened in the browser: every PDF inside is taken, folders ignored.
    const files: File[] = [];
    for (const f of picked) {
      if (!/\.zip$/i.test(f.name)) { files.push(f); continue; }
      try {
        const inside = unzipSync(new Uint8Array(await f.arrayBuffer()), { filter: e => /\.pdf$/i.test(e.name) && !/(^|\/)__MACOSX\//.test(e.name) });
        for (const [name, data] of Object.entries(inside)) files.push(new File([data], name.split('/').pop()!, { type: 'application/pdf' }));
      } catch { setNote({ kind: 'err', text: `Could not open ${f.name}. Make sure it is a .zip of PDF bills.` }); }
    }
    if (!files.length) { setNote({ kind: 'err', text: 'No PDF bills found in the selected files.' }); return; }
    const pdfs = files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    const done = savedKeys();
    const recent = (siteId?: string) => cycles.find(c => c.site_id === siteId && c.bill_pdf_path && c.reading_date && Date.now() - Date.parse(c.reading_date) < 25 * 86400000);
    const queue: BulkItem[] = pdfs.map(f => {
      const site = siteFromName(f.name); const r = recent(site?.id);
      if (done.has(fileKey(f))) return { file: f, site, status: 'saved', text: 'Saved earlier — skipped' } as BulkItem;
      if (r) return { file: f, site, status: 'saved', text: `Already saved: ${monthLabel(r.billing_month)} bill read ${pkt(r.reading_date)} — skipped` } as BulkItem;
      return { file: f, site, status: 'waiting', text: '' } as BulkItem;
    });
    setBulk(queue);
    await processQueue(queue);
  }

  /** Puts failed bills back in the queue and reads them again. */
  async function retryFailed() {
    const queue = bulk;
    for (const x of queue) if (x.status === 'error' || (x.status === 'review' && /upload failed|fetch|worker|network/i.test(x.text))) { x.status = 'waiting'; x.text = ''; x.bill = undefined; }
    setBulk([...queue]);
    await processQueue(queue);
  }

  async function processQueue(queue: BulkItem[]) {
    setBulkRunning(true);
    let saved = 0;
    const show = () => setBulk([...queue]);
    // A bill is saved on its own only when its readings check out against the units printed on it.
    const settle = async (item: BulkItem, bill: Bill, pdf: File) => {
      item.bill = bill;
      if (!item.site) { const m = siteFromBill(bill); if (m) { item.site = m.site; item.matchedBy = m.by; } }
      if (!item.site) { item.status = 'review'; item.text = `Not linked to a ${region} site yet${bill.consumerId ? ` (consumer ID ${bill.consumerId})` : bill.reference ? ` (ref ${bill.reference})` : ''}. Review it, pick the site once, and its next bills match automatically.`; return; }
      const matched = siteFromBill(bill);
      const known = accounts.find(a => a.site_id === item.site!.id);
      const ids = [accountKey(bill.reference),accountKey(bill.consumerId)].filter(Boolean);
      const expected = [accountKey(known?.reference_no),accountKey(known?.consumer_id)].filter(Boolean);
      if ((matched && matched.site.id !== item.site.id) || (ids.length && expected.length && !ids.some(id=>expected.includes(id)))) { item.status='review'; item.text='Account mismatch — confirm site before saving.'; return; }
      const f = fromBill(bill);
      const verified = bill.verified && !bill.estimated && !bill.note && !!bill.readingDate && bill.total != null;
      if (!verified) {
        const month = f.month || (!item.page ? item.file.name.match(/(20\\d{2}-(?:0[1-9]|1[0-2]))/)?.[1] : undefined);
        if (!month || !/^\\d{4}-\\d{2}$/.test(month)) { item.status='review'; item.text='Billing month required to retain PDF.'; return; }
        const existing = await client.from('meter_billing_cycles').select('bill_pdf_path').eq('site_id',item.site.id).eq('billing_month',month+'-01').maybeSingle();
        if(existing.error) throw Error(existing.error.message);
        if(existing.data?.bill_pdf_path){item.status='saved';item.text='PDF already retained — existing record preserved.';return;}
        const path = item.site.id+'/'+month+'-pending-'+crypto.randomUUID()+'.pdf';
        const up=await client.storage.from('meter-bills').upload(path,pdf,{contentType:'application/pdf'});
        if(up.error) throw Error(up.error.message);
        const res=await client.from('meter_billing_cycles').upsert({site_id:item.site.id,billing_month:month+'-01',bill_pdf_path:path,bill_pdf_page:1},{onConflict:'site_id,billing_month'});
        if(res.error){await client.storage.from('meter-bills').remove([path]);throw Error(res.error.message);}
        item.status='saved';item.text='Saved — verification pending. PDF retained; unverified readings not applied. '+noteFor(bill).text;saved++;
        return;
      }
      item.status = 'saved'; item.text = await storeBill(item.site, pdf, fromBill(bill), bill.history); saved++;
      if (!item.page) rememberSaved(item.file);
    };
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      if (item.status !== 'waiting') continue;
      item.status = 'reading'; item.text = 'Reading…'; show();
      let pdf: Awaited<ReturnType<typeof openBillPdf>> | null = null;
      try {
        pdf = await openBillPdf(item.file, t => { item.text = t; show(); });
        // Several bills in one PDF (a DISCO "merged bills" file): each page is a bill of its own.
        let merged = false, first: Bill | null = null;
        if (pdf.pages > 1) {
          first = await pdf.readPage(1);
          const second = await pdf.readPage(2);
          const id = (b: Bill) => accountKey(b.consumerId) || accountKey(b.reference);
          merged = !!id(second) && id(second) !== id(first);
          if (merged) {
            const extra: BulkItem[] = [];
            for (let p = 2; p <= pdf.pages; p++) extra.push({ file: item.file, page: p, pages: pdf.pages, status: 'waiting', text: '' });
            item.page = 1; item.pages = pdf.pages; item.site = undefined;
            queue.splice(i + 1, 0, ...extra); show();
            await settle(item, first, await pagePdf(item.file, 1)); show();
            const p2 = extra[0]; p2.status = 'reading'; show();
            await settle(p2, second, await pagePdf(item.file, 2)); show();
            for (let p = 3; p <= pdf.pages; p++) {
              const it = extra[p - 2]; it.status = 'reading'; it.text = 'Reading…'; show();
              try { await settle(it, await pdf.readPage(p), await pagePdf(item.file, p)); }
              catch (e) { it.status = it.bill ? 'review' : 'error'; it.text = e instanceof Error ? e.message : String(e); }
              show();
            }
            continue;
          }
        }
        await settle(item, first ?? await pdf.readWhole(), item.file);
      } catch (e) { item.status = item.bill ? 'review' : 'error'; item.text = e instanceof Error ? e.message : String(e); }
      finally { await pdf?.close(); show(); }
    }
    setBulkRunning(false);
    if (saved) onSaved();
  }

  async function openPdf(path: string | null) {
    if (!path) return;
    const { data, error } = await client.storage.from('meter-bills').createSignedUrl(path, 120);
    if (error) setNote({ kind: 'err', text: error.message }); else window.open(data.signedUrl, '_blank', 'noopener,noreferrer');
  }

  return <div className="mg-bill">
    {!uploadOnly && <VisitPlan client={client} region={region} sites={sites} cycles={cycles} accounts={accounts} />}
    {!uploadOnly && <BillsDue region={region} sites={sites} cycles={cycles} accounts={accounts} siteDisco={siteDisco} />}
    <section className="mg-reading-panel mg-bill-upload">
      <div className="mg-section-title"><UploadCloud size={20} /> DISCO Bill Upload</div>
      <div className="mg-upload-switch" role="tablist" aria-label="Upload type">
        <button type="button" role="tab" aria-selected={uploadMode === 'single'} className={uploadMode === 'single' ? 'on' : ''} onClick={() => setUploadMode('single')}><FileText size={16} /> Single bill</button>
        <button type="button" role="tab" aria-selected={uploadMode === 'bulk'} className={uploadMode === 'bulk' ? 'on' : ''} onClick={() => setUploadMode('bulk')}><UploadCloud size={16} /> Bulk — PDFs, ZIP or merged file{bulk.length ? ` (${bulk.length})` : ''}</button>
      </div>
      {uploadMode === 'single' && <>
      {reviewing && <button type="button" className="link-btn mg-upload-back" onClick={() => setUploadMode('bulk')}>← Back to bulk results</button>}
      <p>Choose the site and its electricity bill. The app reads the <b>meter reading date</b> and <b>total register</b> (or peak and off-peak) from the bill, plus MF, units and reference number. Check the values, then save. The bill reading becomes the site's starting reading for the next field visits.</p>
      <form onSubmit={save} className="mg-bill-grid">
        <div className="mg-bill-left">
          <label>Search {region} Site ID<input value={search} onChange={e => { setSearch(e.target.value); setSiteId(''); }} placeholder="Type site ID e.g. 4061" inputMode="numeric" /></label>
          <label>Site<select value={siteId} onChange={e => setSiteId(e.target.value)} required>
            <option value="">{search.trim() ? `Select site (${sites.filter(s => s.site_code.includes(search.trim())).length} match)` : `Select site (${nf(sites.length)} sites)`}</option>
            {matches.map(s => <option key={s.id} value={s.id}>{s.site_code} — {s.grid || 'No grid'} · {s.cluster_owner || 'CO unassigned'}</option>)}
          </select></label>
          <label className="mg-bill-drop"><UploadCloud size={26} /><b>{file ? file.name : 'Choose bill PDF'}</b><small>{reading ? 'Reading the bill… scanned bills take 10–30 seconds' : 'PDF up to 20 MB · a file named with the site ID selects the site'}</small>
            <input type="file" accept="application/pdf,.pdf" hidden onChange={e => { choose(e.target.files?.[0] ?? null); e.target.value = ''; }} /></label>
          {preview ? <><iframe className="mg-bill-preview" src={preview} title="Bill PDF preview" /><a className="primary mg-bill-open" href={preview} target="_blank" rel="noopener noreferrer"><FileText size={17} /> Open bill PDF to check values</a></> : <div className="mg-bill-preview mg-bill-empty">The bill appears here so you can check the values.</div>}
        </div>
        <div className="mg-bill-right">
          {site && siteCycles[0] && <div className="previous-visit"><strong>Last saved bill · {monthLabel(siteCycles[0].billing_month)}</strong><span>Read {pkt(siteCycles[0].reading_date)} · Total {nf(siteCycles[0].baseline_total, 2)} kWh · MF {nf(siteCycles[0].multiplier, 2)}</span></div>}
          {note && <div className={'mg-bill-note ' + note.kind}>{note.text}<button type="button" onClick={() => setNote(null)} aria-label="Dismiss"><X size={14} /></button></div>}
          <div className="mg-bill-fields">
            <label>Bill month *<input type="month" required value={form.month} onChange={set('month')} /></label>
            <label>Meter reading date *<input type="date" required value={form.date} onChange={set('date')} /></label>
            <label>Reading time (PKT)<input type="time" value={form.time} onChange={set('time')} /><small>Taken from the meter photo stamp on the bill when present; otherwise 12:00.</small></label>
            <label className="wide">Total register — present reading (kWh) *<input inputMode="decimal" value={form.total} onChange={set('total')} placeholder="e.g. 48215" /></label>
            <label>Peak present reading<input inputMode="decimal" value={form.peak} onChange={set('peak')} placeholder="time-of-use meters" /></label>
            <label>Off-peak present reading<input inputMode="decimal" value={form.offPeak} onChange={set('offPeak')} placeholder="time-of-use meters" /></label>
            <label>MF (multiplying factor)<input inputMode="decimal" value={form.mf} onChange={set('mf')} /></label>
            <label>Units billed (kWh)<input inputMode="numeric" value={form.units} onChange={set('units')} /></label>
            <label>Reference no.<input value={form.reference} onChange={set('reference')} /></label>
            <label>Consumer ID<input value={form.consumer} onChange={set('consumer')} inputMode="numeric" /></label>
            <label>Issue date<input type="date" value={form.issue} onChange={set('issue')} /></label>
          </div>
          {form.total === '' && form.peak !== '' && form.offPeak !== '' && <small className="mg-bill-hint">Total will be saved as peak + off-peak = {nf(Number(form.peak) + Number(form.offPeak), 2)} kWh.</small>}
          <button className="primary full" disabled={saving || reading}>{saving ? 'Saving…' : 'Save bill reading'}</button>
        </div>
      </form>
      </>}

      {uploadMode === 'bulk' && <>
      <div className="mg-timefix"><div><b>Meter reading time from bill photos</b><small>Saved bills show 12:00 by default. This reads the meter reader's photo stamp on each saved bill and stores the real date and time.</small></div>
        {timeFix?.running ? <span>Updating {timeFix.done}/{timeFix.total}… ({timeFix.changed} updated)</span>
          : <button type="button" className="photo-btn" onClick={() => void fixReadingTimes()}>{timeFix ? `Done — ${timeFix.changed} of ${timeFix.total} updated · Run again` : 'Update reading times'}</button>}
      </div>
      <p>Choose the bill PDFs for {region}, a <b>.zip</b> of them, or a <b>merged PDF</b> with one bill on each page (e.g. LESCO's merged bills). Each bill is matched to its site by the <b>consumer ID or reference number</b> printed on it, or by the site ID in the file name. A bill not yet linked waits for review: pick its site once and the app remembers it for every later month. Matched bills are retained even if reading verification fails. Unverified readings are not applied to forecasts. Scanned bills take about 7–10 seconds each, so keep this page open.</p>
      <label className={'btn mg-bill-bulk-btn' + (bulkRunning ? ' disabled' : '')}><UploadCloud size={16} /> {bulkRunning ? 'Reading bills…' : 'Choose bill PDFs or a .zip'}
        <input type="file" accept="application/pdf,.pdf,.zip,application/zip,application/x-zip-compressed" multiple hidden disabled={bulkRunning} onChange={e => { const fs = [...(e.target.files ?? [])]; e.target.value = ''; if (fs.length) runBulk(fs); }} /></label>
      {bulk.length > 0 && <>
        <div className="mg-bill-bulk-stats"><span><b>{bulk.length}</b> bills</span><span className="ok"><b>{bulkCount('saved')}</b> saved</span><span className="warn"><b>{bulkCount('review')}</b> to review</span><span className="err"><b>{bulkCount('error')}</b> failed</span><span><b>{bulkCount('waiting') + bulkCount('reading')}</b> remaining</span>{!bulkRunning && bulk.some(x => x.status === 'error' || (x.status === 'review' && /upload failed|fetch|worker|network/i.test(x.text))) && <button type="button" className="photo-btn" onClick={() => void retryFailed()}>Retry failed</button>}</div>
        {bulkRunning && <p className="mg-bill-bulk-hint">Keeps running while you use other tabs. Don't close or reload this page until it finishes.</p>}
        <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>File</th><th>Site</th><th>Status</th><th>Result</th><th /></tr></thead>
          <tbody>{bulk.map((x, i) => <tr key={i} className={'bulk-' + x.status}><td>{x.file.name}{x.page ? <small> · bill {x.page} of {x.pages}</small> : null}</td><td>{x.site?.site_code ?? '—'}{x.matchedBy ? <small>by {x.matchedBy}</small> : null}</td><td><span className={'mg-bill-tag ' + x.status}>{x.status === 'review' ? 'Review' : x.status === 'saved' ? 'Saved' : x.status === 'error' ? 'Failed' : x.status === 'reading' ? 'Reading' : 'Waiting'}</span></td><td className="mg-bill-result">{x.text}</td>
            <td>{(x.status === 'review' || x.status === 'error' || x.text.startsWith('Saved — verification pending')) && <button type="button" className="photo-btn" disabled={bulkRunning} onClick={() => { setReviewing(x); setUploadMode('single'); choose(x.file, x.bill ? { bill: x.bill, site: x.site, page: x.page } : undefined); document.querySelector('.mg-bill-upload')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}>Review</button>}</td></tr>)}</tbody></table></div>
      </>}
      </>}
    </section>

    {!uploadOnly && <CorporateImport client={client} region={region} sites={sites} cycles={cycles} onSaved={onSaved} />}

    <section className="mg-reading-panel">
      <div className="mg-section-title"><FileText size={19} /> Recorded DISCO Bills — {region} · {nf(cycles.length)}</div>
      <input className="mg-bill-filter" value={listQuery} onChange={e => setListQuery(e.target.value)} placeholder="Filter by site ID" />
      <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>Site</th><th>Bill month</th><th>Reading date</th><th>Total register</th><th>Peak / Off-peak</th><th>MF</th><th>Units billed</th><th>Bill</th></tr></thead>
        <tbody>{listed.slice(0, 300).map(c => { const s = siteById.get(c.site_id); return <tr key={c.id}><td><b>{s?.site_code ?? '—'}</b><small>{s?.grid ?? ''}</small></td><td>{monthLabel(c.billing_month)}</td><td>{pkt(c.reading_date)}</td><td>{nf(c.baseline_total, 2)}</td><td>{c.baseline_peak == null && c.baseline_offpeak == null ? '—' : `${nf(c.baseline_peak, 2)} / ${nf(c.baseline_offpeak, 2)}`}</td><td>{nf(c.multiplier, 2)}</td><td>{nf(c.last_billed_kwh)}</td><td>{c.bill_pdf_path ? <button type="button" className="photo-btn" onClick={() => openPdf(c.bill_pdf_path)}>View PDF</button> : '—'}</td></tr>; })}
          {!listed.length && <tr><td colSpan={8} className="mg-bill-empty-row">No bills recorded yet in {region}.</td></tr>}</tbody></table></div>
    </section>
  </div>;
}
