import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { FileText, UploadCloud, X } from 'lucide-react';
import { readBillPdf, type BillFields } from './billPdf';
import { unzipSync } from 'fflate';

type Bill = BillFields & { ocr: boolean };
type BulkItem = { file: File; site?: BillSite; status: 'waiting' | 'reading' | 'saved' | 'review' | 'error'; text: string; bill?: Bill };

export type BillSite = { id: string; site_code: string; grid: string | null; cluster_owner: string | null };
export type BillCycle = {
  id: string; site_id: string; billing_month: string; reading_date: string | null; issuance_date: string | null;
  baseline_total: number | null; baseline_peak: number | null; baseline_offpeak: number | null; multiplier: number;
  last_billed_kwh: number | null; consumer_id: string | null; bill_pdf_path: string | null; created_at: string;
};

type Form = { month: string; date: string; time: string; total: string; peak: string; offPeak: string; mf: string; units: string; reference: string; issue: string };
const blank: Form = { month: '', date: '', time: '12:00', total: '', peak: '', offPeak: '', mf: '1', units: '', reference: '', issue: '' };
const nf = (v: number | null | undefined, d = 0) => v == null ? '—' : Number(v).toLocaleString('en-PK', { maximumFractionDigits: d, minimumFractionDigits: d });
const pkt = (iso: string | null) => iso ? new Date(iso).toLocaleString('en-PK', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '—';
const monthLabel = (m: string) => new Date(m.slice(0, 7) + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const numOrNull = (s: string) => s.trim() === '' ? null : Number(s.replace(/,/g, ''));

export function fromBill(f: BillFields): Form {
  const month = f.billMonth ?? (f.readingDate ? f.readingDate.slice(0, 7) : '');
  return {
    month, date: f.readingDate ?? '', time: '12:00',
    total: f.total != null ? String(f.total) : '', peak: f.peak != null ? String(f.peak) : '', offPeak: f.offPeak != null ? String(f.offPeak) : '',
    mf: f.mf != null ? String(f.mf) : '1', units: f.units != null ? String(f.units) : '', reference: f.reference ?? '', issue: f.issueDate ?? '',
  };
}

export default function BillUpload({ client, region, sites, cycles, onSaved }: { client: SupabaseClient; region: string; sites: BillSite[]; cycles: BillCycle[]; onSaved: () => void }) {
  const [search, setSearch] = useState('');
  const [siteId, setSiteId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState('');
  const [form, setForm] = useState<Form>(blank);
  const [reading, setReading] = useState(false);
  const [note, setNote] = useState<{ kind: 'ok' | 'warn' | 'err' | 'info'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [listQuery, setListQuery] = useState('');
  const [bulk, setBulk] = useState<BulkItem[]>([]);
  const [bulkRunning, setBulkRunning] = useState(false);

  const site = sites.find(s => s.id === siteId) ?? null;
  const matches = useMemo(() => sites.filter(s => s.site_code.includes(search.trim())).slice(0, 50), [sites, search]);
  const siteById = useMemo(() => new Map(sites.map(s => [s.id, s])), [sites]);
  const siteCycles = useMemo(() => cycles.filter(c => c.site_id === siteId), [cycles, siteId]);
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
  const siteFromName = (name: string) => { const code = name.match(/\d{4,6}/)?.[0]; return code ? sites.find(s => s.site_code === code) : undefined; };

  /** Validates one bill and stores its PDF and reading. Returns a one-line summary, or throws a message for the user. */
  async function storeBill(target: BillSite, pdf: File, f: Form): Promise<string> {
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
    const up = await client.storage.from('meter-bills').upload(path, pdf, { contentType: 'application/pdf', upsert: false });
    if (up.error) throw Error('PDF upload failed: ' + up.error.message);
    const row = {
      site_id: target.id, billing_month: f.month + '-01', reading_date: readingAt.toISOString(), issuance_date: f.issue || null,
      baseline_total: total, baseline_peak: peak, baseline_offpeak: offPeak, multiplier: mf, last_billed_kwh: units,
      consumer_id: f.reference.trim() || null, bill_pdf_path: path, bill_pdf_page: 1,
    };
    const res = await client.from('meter_billing_cycles').upsert(row, { onConflict: 'site_id,billing_month' });
    if (res.error) { await client.storage.from('meter-bills').remove([path]); throw Error(res.error.message); }
    return `${monthLabel(f.month)} bill read ${pkt(readingAt.toISOString())}, total register ${nf(total, 2)} kWh`;
  }

  async function choose(f: File | null, known?: { bill: Bill; site?: BillSite }) {
    setNote(null);
    if (!f) return;
    if (f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name)) return setNote({ kind: 'err', text: 'Choose a PDF bill.' });
    if (f.size > 20 * 1024 * 1024) return setNote({ kind: 'err', text: 'The PDF is larger than 20 MB.' });
    if (preview) URL.revokeObjectURL(preview);
    setFile(f); setPreview(URL.createObjectURL(f)); setForm(blank);
    const hit = known?.site ?? (!siteId ? siteFromName(f.name) : undefined);
    if (hit) { setSiteId(hit.id); setSearch(hit.site_code); }
    if (known) { setForm(fromBill(known.bill)); setNote(noteFor(known.bill)); return; }
    setReading(true);
    try {
      const bill = await readBillPdf(f, text => setNote({ kind: 'info', text }));
      setForm(fromBill(bill)); setNote(noteFor(bill));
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
      const summary = await storeBill(site, file, form);
      setNote({ kind: 'ok', text: `Saved: site ${site.site_code}, ${summary}. Field readings for this site now start from this bill reading.` });
      setBulk(q => q.map(x => x.file === file ? { ...x, status: 'saved', text: summary } : x));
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
    const queue: BulkItem[] = files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf').map(f => ({ file: f, site: siteFromName(f.name), status: 'waiting', text: '' }));
    setBulk(queue); setBulkRunning(true);
    let saved = 0;
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      const update = (patch: Partial<BulkItem>) => { Object.assign(item, patch); setBulk([...queue]); };
      if (!item.site) { update({ status: 'review', text: `No ${region} site ID in the file name` }); continue; }
      update({ status: 'reading', text: 'Reading…' });
      try {
        const bill = await readBillPdf(item.file, t => update({ text: t }));
        item.bill = bill;
        const ok = bill.verified && !bill.estimated && !bill.note && bill.readingDate && bill.total != null;
        if (!ok) { update({ status: 'review', text: noteFor(bill).text }); continue; }
        update({ status: 'saved', text: await storeBill(item.site, item.file, fromBill(bill)) }); saved++;
      } catch (e) { update({ status: item.bill ? 'review' : 'error', text: e instanceof Error ? e.message : String(e) }); }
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
    <section className="mg-reading-panel">
      <div className="mg-section-title"><FileText size={20} /> Read a DISCO bill PDF</div>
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
            <label>Reading time (PKT)<input type="time" value={form.time} onChange={set('time')} /><small>Bills show the date only; 12:00 is used unless you know the time.</small></label>
            <label className="wide">Total register — present reading (kWh) *<input inputMode="decimal" value={form.total} onChange={set('total')} placeholder="e.g. 48215" /></label>
            <label>Peak present reading<input inputMode="decimal" value={form.peak} onChange={set('peak')} placeholder="time-of-use meters" /></label>
            <label>Off-peak present reading<input inputMode="decimal" value={form.offPeak} onChange={set('offPeak')} placeholder="time-of-use meters" /></label>
            <label>MF (multiplying factor)<input inputMode="decimal" value={form.mf} onChange={set('mf')} /></label>
            <label>Units billed (kWh)<input inputMode="numeric" value={form.units} onChange={set('units')} /></label>
            <label>Reference no.<input value={form.reference} onChange={set('reference')} /></label>
            <label>Issue date<input type="date" value={form.issue} onChange={set('issue')} /></label>
          </div>
          {form.total === '' && form.peak !== '' && form.offPeak !== '' && <small className="mg-bill-hint">Total will be saved as peak + off-peak = {nf(Number(form.peak) + Number(form.offPeak), 2)} kWh.</small>}
          <button className="primary full" disabled={saving || reading}>{saving ? 'Saving…' : 'Save bill reading'}</button>
        </div>
      </form>
    </section>

    <section className="mg-reading-panel">
      <div className="mg-section-title"><UploadCloud size={19} /> Bulk upload — many bills at once</div>
      <p>Choose all the bill PDFs for {region}, or one <b>.zip</b> file containing them. Each PDF must be named with its site ID (e.g. <code>6775.pdf</code> or <code>44418_Oct-26 Bill.pdf</code>). A bill is saved automatically only when its reading date is found and present − previous × MF matches the units printed on it; every other bill stays below for you to review. Scanned bills take about 7–10 seconds each, so keep this page open.</p>
      <label className={'btn mg-bill-bulk-btn' + (bulkRunning ? ' disabled' : '')}><UploadCloud size={16} /> {bulkRunning ? 'Reading bills…' : 'Choose bill PDFs or a .zip'}
        <input type="file" accept="application/pdf,.pdf,.zip,application/zip,application/x-zip-compressed" multiple hidden disabled={bulkRunning} onChange={e => { const fs = [...(e.target.files ?? [])]; e.target.value = ''; if (fs.length) runBulk(fs); }} /></label>
      {bulk.length > 0 && <>
        <div className="mg-bill-bulk-stats"><span><b>{bulk.length}</b> bills</span><span className="ok"><b>{bulkCount('saved')}</b> saved</span><span className="warn"><b>{bulkCount('review')}</b> to review</span><span className="err"><b>{bulkCount('error')}</b> failed</span><span><b>{bulkCount('waiting') + bulkCount('reading')}</b> remaining</span></div>
        <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>File</th><th>Site</th><th>Status</th><th>Result</th><th /></tr></thead>
          <tbody>{bulk.map((x, i) => <tr key={i} className={'bulk-' + x.status}><td>{x.file.name}</td><td>{x.site?.site_code ?? '—'}</td><td><span className={'mg-bill-tag ' + x.status}>{x.status === 'review' ? 'Review' : x.status === 'saved' ? 'Saved' : x.status === 'error' ? 'Failed' : x.status === 'reading' ? 'Reading' : 'Waiting'}</span></td><td className="mg-bill-result">{x.text}</td>
            <td>{(x.status === 'review' || x.status === 'error') && <button type="button" className="photo-btn" disabled={bulkRunning} onClick={() => { choose(x.file, x.bill ? { bill: x.bill, site: x.site } : undefined); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>Review</button>}</td></tr>)}</tbody></table></div>
      </>}
    </section>

    <section className="mg-reading-panel">
      <div className="mg-section-title"><FileText size={19} /> Bills recorded in {region} · {nf(cycles.length)}</div>
      <input className="mg-bill-filter" value={listQuery} onChange={e => setListQuery(e.target.value)} placeholder="Filter by site ID" />
      <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>Site</th><th>Bill month</th><th>Reading date</th><th>Total register</th><th>Peak / Off-peak</th><th>MF</th><th>Units billed</th><th>Bill</th></tr></thead>
        <tbody>{listed.slice(0, 300).map(c => { const s = siteById.get(c.site_id); return <tr key={c.id}><td><b>{s?.site_code ?? '—'}</b><small>{s?.grid ?? ''}</small></td><td>{monthLabel(c.billing_month)}</td><td>{pkt(c.reading_date)}</td><td>{nf(c.baseline_total, 2)}</td><td>{c.baseline_peak == null && c.baseline_offpeak == null ? '—' : `${nf(c.baseline_peak, 2)} / ${nf(c.baseline_offpeak, 2)}`}</td><td>{nf(c.multiplier, 2)}</td><td>{nf(c.last_billed_kwh)}</td><td>{c.bill_pdf_path ? <button type="button" className="photo-btn" onClick={() => openPdf(c.bill_pdf_path)}>View PDF</button> : '—'}</td></tr>; })}
          {!listed.length && <tr><td colSpan={8} className="mg-bill-empty-row">No bills recorded yet in {region}.</td></tr>}</tbody></table></div>
    </section>
  </div>;
}
