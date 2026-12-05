import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { FileText, UploadCloud, X } from 'lucide-react';
import { readBillPdf, type BillFields } from './billPdf';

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
  const [note, setNote] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [listQuery, setListQuery] = useState('');

  const site = sites.find(s => s.id === siteId) ?? null;
  const matches = useMemo(() => sites.filter(s => s.site_code.includes(search.trim())).slice(0, 50), [sites, search]);
  const siteById = useMemo(() => new Map(sites.map(s => [s.id, s])), [sites]);
  const siteCycles = useMemo(() => cycles.filter(c => c.site_id === siteId), [cycles, siteId]);
  const listed = useMemo(() => cycles.filter(c => (siteById.get(c.site_id)?.site_code ?? '').includes(listQuery.trim())), [cycles, siteById, listQuery]);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, [k]: e.target.value }));

  async function choose(f: File | null) {
    setNote(null);
    if (!f) return;
    if (f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name)) return setNote({ kind: 'err', text: 'Choose a PDF bill.' });
    if (f.size > 20 * 1024 * 1024) return setNote({ kind: 'err', text: 'The PDF is larger than 20 MB.' });
    if (preview) URL.revokeObjectURL(preview);
    setFile(f); setPreview(URL.createObjectURL(f)); setReading(true); setForm(blank);
    if (!siteId) { const code = f.name.match(/\d{4,6}/)?.[0]; const hit = code ? sites.find(s => s.site_code === code) : undefined; if (hit) { setSiteId(hit.id); setSearch(hit.site_code); } }
    try {
      const bill = await readBillPdf(f);
      setForm(fromBill(bill));
      if (!bill.hasText) setNote({ kind: 'warn', text: 'This PDF is a scanned image, so it has no text to read. Type the reading date and total register from the bill shown on the left.' });
      else if (!bill.readingDate || bill.total == null) setNote({ kind: 'warn', text: `Read ${bill.found.length ? bill.found.join(', ') : 'nothing'} from the bill. Fill in the ${[!bill.readingDate && 'reading date', bill.total == null && 'total register'].filter(Boolean).join(' and ')} from the PDF.` });
      else setNote({ kind: 'ok', text: `Read from the bill: ${bill.found.join(', ')}. Check the values against the PDF, then save.` });
    } catch (e) {
      setNote({ kind: 'warn', text: 'Could not read this PDF automatically (' + (e instanceof Error ? e.message : String(e)) + '). Type the values from the bill.' });
    } finally { setReading(false); }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault(); setNote(null);
    if (!site) return setNote({ kind: 'err', text: `Select the ${region} site this bill belongs to.` });
    if (!file) return setNote({ kind: 'err', text: 'Choose the bill PDF.' });
    const peak = numOrNull(form.peak), offPeak = numOrNull(form.offPeak), mf = numOrNull(form.mf) ?? 1, units = numOrNull(form.units);
    let total = numOrNull(form.total);
    if (total == null && peak != null && offPeak != null) total = peak + offPeak;
    if (!/^\d{4}-\d{2}$/.test(form.month)) return setNote({ kind: 'err', text: 'Enter the bill month.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return setNote({ kind: 'err', text: 'Enter the meter reading date printed on the bill.' });
    if (total == null || !Number.isFinite(total) || total < 0) return setNote({ kind: 'err', text: 'Enter the total register reading (present reading) from the bill.' });
    if ([peak, offPeak, units].some(v => v != null && (!Number.isFinite(v) || v < 0)) || !(mf > 0)) return setNote({ kind: 'err', text: 'Readings, units and MF must be positive numbers.' });
    const readingAt = new Date(`${form.date}T${form.time || '12:00'}:00+05:00`);
    if (readingAt.getTime() > Date.now() + 5 * 60000) return setNote({ kind: 'err', text: 'The reading date cannot be in the future.' });
    const later = siteCycles.find(c => c.reading_date && new Date(c.reading_date) > readingAt && c.baseline_total != null && c.baseline_total < total!);
    if (later) return setNote({ kind: 'err', text: `A later bill (${monthLabel(later.billing_month)}) has a lower total register (${nf(later.baseline_total, 2)}). Check the reading.` });

    setSaving(true);
    const path = `${site.id}/${form.month}-${crypto.randomUUID().slice(0, 8)}.pdf`;
    try {
      const up = await client.storage.from('meter-bills').upload(path, file, { contentType: 'application/pdf', upsert: false });
      if (up.error) throw Error('PDF upload failed: ' + up.error.message);
      const row = {
        site_id: site.id, billing_month: form.month + '-01', reading_date: readingAt.toISOString(), issuance_date: form.issue || null,
        baseline_total: total, baseline_peak: peak, baseline_offpeak: offPeak, multiplier: mf, last_billed_kwh: units,
        consumer_id: form.reference.trim() || null, bill_pdf_path: path, bill_pdf_page: 1,
      };
      const res = await client.from('meter_billing_cycles').upsert(row, { onConflict: 'site_id,billing_month' });
      if (res.error) { await client.storage.from('meter-bills').remove([path]); throw Error(res.error.message); }
      setNote({ kind: 'ok', text: `Saved: site ${site.site_code}, ${monthLabel(form.month)} bill read on ${pkt(readingAt.toISOString())}, total register ${nf(total, 2)} kWh. Field readings for this site now start from this bill reading.` });
      setFile(null); if (preview) URL.revokeObjectURL(preview); setPreview(''); setForm(blank);
      onSaved();
    } catch (err) { setNote({ kind: 'err', text: err instanceof Error ? err.message : String(err) }); }
    finally { setSaving(false); }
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
          <label className="mg-bill-drop"><UploadCloud size={26} /><b>{file ? file.name : 'Choose bill PDF'}</b><small>{reading ? 'Reading the bill…' : 'PDF up to 20 MB · a file named with the site ID selects the site'}</small>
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
      <div className="mg-section-title"><FileText size={19} /> Bills recorded in {region} · {nf(cycles.length)}</div>
      <input className="mg-bill-filter" value={listQuery} onChange={e => setListQuery(e.target.value)} placeholder="Filter by site ID" />
      <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>Site</th><th>Bill month</th><th>Reading date</th><th>Total register</th><th>Peak / Off-peak</th><th>MF</th><th>Units billed</th><th>Bill</th></tr></thead>
        <tbody>{listed.slice(0, 300).map(c => { const s = siteById.get(c.site_id); return <tr key={c.id}><td><b>{s?.site_code ?? '—'}</b><small>{s?.grid ?? ''}</small></td><td>{monthLabel(c.billing_month)}</td><td>{pkt(c.reading_date)}</td><td>{nf(c.baseline_total, 2)}</td><td>{c.baseline_peak == null && c.baseline_offpeak == null ? '—' : `${nf(c.baseline_peak, 2)} / ${nf(c.baseline_offpeak, 2)}`}</td><td>{nf(c.multiplier, 2)}</td><td>{nf(c.last_billed_kwh)}</td><td>{c.bill_pdf_path ? <button type="button" className="photo-btn" onClick={() => openPdf(c.bill_pdf_path)}>View PDF</button> : '—'}</td></tr>; })}
          {!listed.length && <tr><td colSpan={8} className="mg-bill-empty-row">No bills recorded yet in {region}.</td></tr>}</tbody></table></div>
    </section>
  </div>;
}
