import { useMemo, useState } from 'react';
import { Download, FileUp, Upload } from 'lucide-react';
import { db, invalidateSites, loadSites, must, type Me, type SiteStatus } from '../lib/api';
import { day, downloadCsv, month, nf, parseCsv, useAsync } from '../lib/util';
import { DataTable, ErrorBox, FileLink, Loading, useToast } from '../components/ui';

const TEMPLATE = ['site_code', 'billing_month', 'consumer_id', 'reading_date', 'issuance_date', 'next_reading_date', 'baseline_total', 'baseline_peak', 'baseline_offpeak', 'last_billed_kwh', 'multiplier'];
const thisMonth = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 7);
const pktMidnight = (d: string) => d ? new Date(d + 'T00:00:00+05:00').toISOString() : null;
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400_000).toISOString().slice(0, 10);

interface CycleIn { site_code: string; billing_month: string; consumer_id?: string; reading_date: string; issuance_date?: string; next_reading_date?: string; baseline_total: string; baseline_peak?: string; baseline_offpeak?: string; last_billed_kwh?: string; multiplier?: string }

/** Validates one baseline and converts it into a meter_billing_cycles row. */
function toCycle(r: CycleIn, byCode: Map<string, SiteStatus>) {
  const errs: string[] = [];
  const site = byCode.get(String(r.site_code ?? '').trim());
  if (!site) errs.push('site not in your scope');
  const m = String(r.billing_month ?? '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(m)) errs.push('billing_month must be YYYY-MM');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.reading_date ?? '')) errs.push('reading_date must be YYYY-MM-DD');
  const total = Number(r.baseline_total);
  if (r.baseline_total === '' || !(total >= 0)) errs.push('baseline_total missing');
  const next = r.next_reading_date || (r.reading_date ? addDays(r.reading_date, 30) : '');
  if (next && r.reading_date && next <= r.reading_date) errs.push('next_reading_date must be after reading_date');
  const n = (v?: string) => v === undefined || v === '' ? null : Number(v);
  return {
    errs, site,
    row: site && !errs.length ? {
      site_id: site.id, billing_month: m + '-01', consumer_id: r.consumer_id || null, reading_date: pktMidnight(r.reading_date),
      issuance_date: r.issuance_date || null, next_reading_date: pktMidnight(next), next_date_estimated: !r.next_reading_date,
      baseline_total: total, baseline_peak: n(r.baseline_peak), baseline_offpeak: n(r.baseline_offpeak),
      last_billed_kwh: n(r.last_billed_kwh), multiplier: n(r.multiplier) ?? 1, high_billing: true,
    } : null,
  };
}

export default function Baselines({ me }: { me: Me }) {
  const sites = useAsync(() => loadSites(true), []);
  const byCode = useMemo(() => new Map((sites.data ?? []).map(s => [s.site_code, s])), [sites.data]);
  const [tab, setTab] = useState<'one' | 'bulk' | 'list'>('one');
  if (sites.loading && !sites.data) return <Loading />;
  if (sites.error) return <ErrorBox error={sites.error} retry={sites.reload} />;
  const withR0 = (sites.data ?? []).filter(s => s.r0_at).length;
  return (
    <>
      <div className="callout t-info">
        The latest DISCO bill replaces the first site visit: its <b>reading date</b> and <b>total register</b> become reading R0.
        One field visit later in the month (R1) is then enough to calculate kWh/h and forecast the next bill.
        {' '}{nf(withR0)} of {nf(sites.data?.length)} sites have a baseline.
      </div>
      <div className="seg"><button className={tab === 'one' ? 'on' : ''} onClick={() => setTab('one')}>Single bill</button><button className={tab === 'bulk' ? 'on' : ''} onClick={() => setTab('bulk')}>Bulk upload (CSV + PDFs)</button><button className={tab === 'list' ? 'on' : ''} onClick={() => setTab('list')}>Coverage</button></div>
      {tab === 'one' && <SingleBill byCode={byCode} onSaved={sites.reload} />}
      {tab === 'bulk' && <BulkBills byCode={byCode} onSaved={sites.reload} me={me} />}
      {tab === 'list' && <Coverage sites={sites.data ?? []} />}
    </>
  );
}

function SingleBill({ byCode, onSaved }: { byCode: Map<string, SiteStatus>; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState<CycleIn>({ site_code: '', billing_month: thisMonth(), reading_date: '', baseline_total: '', multiplier: '1' });
  const [pdf, setPdf] = useState<File | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const set = (k: keyof CycleIn) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const site = byCode.get(f.site_code.trim());

  async function save() {
    setErr('');
    const { errs, row } = toCycle(f, byCode);
    if (errs.length) return setErr(errs.join('; '));
    if (pdf && pdf.type !== 'application/pdf') return setErr('Bill must be a PDF');
    setBusy(true);
    try {
      let bill_pdf_path: string | null = null;
      if (pdf) {
        bill_pdf_path = `${row!.site_id}/${f.billing_month.slice(0, 7)}-${crypto.randomUUID().slice(0, 8)}.pdf`;
        const up = await db.storage.from('meter-bills').upload(bill_pdf_path, pdf, { contentType: 'application/pdf' });
        if (up.error) throw new Error('PDF: ' + up.error.message);
      }
      await must(db.from('meter_billing_cycles').upsert([{ ...row, ...(bill_pdf_path ? { bill_pdf_path, bill_pdf_page: 1 } : {}) }], { onConflict: 'site_id,billing_month' }));
      invalidateSites(); onSaved();
      toast(`Baseline saved for site ${f.site_code}`);
      setF({ site_code: '', billing_month: f.billing_month, reading_date: '', baseline_total: '', multiplier: '1' }); setPdf(null);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }

  return (
    <div className="card grid" style={{ gap: 12, maxWidth: 900 }}>
      <div className="grid g3">
        <label className="f">Site ID<input value={f.site_code} onChange={set('site_code')} inputMode="numeric" />{f.site_code && <small>{site ? `${site.grid ?? ''} · ${site.sub_region ?? ''}${site.r0_at ? ` · current R0 ${day(site.r0_at)}` : ''}` : 'Not in your scope'}</small>}</label>
        <label className="f">Billing month<input type="month" value={f.billing_month} onChange={set('billing_month')} /></label>
        <label className="f">Consumer / reference no.<input value={f.consumer_id ?? ''} onChange={set('consumer_id')} /></label>
        <label className="f">Bill reading date<input type="date" value={f.reading_date} onChange={set('reading_date')} /></label>
        <label className="f">Bill issue date<input type="date" value={f.issuance_date ?? ''} onChange={set('issuance_date')} /></label>
        <label className="f">Next reading date<small>Blank = reading date + 30 days (estimated)</small><input type="date" value={f.next_reading_date ?? ''} onChange={set('next_reading_date')} /></label>
        <label className="f">Present total reading (R0)<input className="big" inputMode="decimal" value={f.baseline_total} onChange={set('baseline_total')} /></label>
        <label className="f">Peak reading<input inputMode="decimal" value={f.baseline_peak ?? ''} onChange={set('baseline_peak')} /></label>
        <label className="f">Off-peak reading<input inputMode="decimal" value={f.baseline_offpeak ?? ''} onChange={set('baseline_offpeak')} /></label>
        <label className="f">Units billed on this bill<input inputMode="decimal" value={f.last_billed_kwh ?? ''} onChange={set('last_billed_kwh')} /></label>
        <label className="f">Meter multiplier (MF)<input inputMode="decimal" value={f.multiplier ?? '1'} onChange={set('multiplier')} /></label>
        <label className="f">Bill PDF<input type="file" accept="application/pdf" onChange={e => setPdf(e.target.files?.[0] ?? null)} /></label>
      </div>
      {err && <div className="err">{err}</div>}
      <div><button className="btn primary" disabled={busy} onClick={save}><FileUp size={16} />{busy ? 'Saving…' : 'Save bill baseline'}</button></div>
    </div>
  );
}

function BulkBills({ byCode, onSaved, me }: { byCode: Map<string, SiteStatus>; onSaved: () => void; me: Me }) {
  const toast = useToast();
  const [rows, setRows] = useState<ReturnType<typeof toCycle>[]>([]);
  const [busy, setBusy] = useState(''), [log, setLog] = useState<string[]>([]);
  const [pdfMonth, setPdfMonth] = useState(thisMonth());
  const valid = rows.filter(r => r.row);

  async function readCsv(file?: File) {
    if (!file) return;
    const parsed = parseCsv(await file.text()) as unknown as CycleIn[];
    setRows(parsed.map(r => toCycle(r, byCode)));
  }
  async function importRows() {
    setBusy('Saving baselines…'); setLog([]);
    try {
      for (let i = 0; i < valid.length; i += 200) {
        await must(db.from('meter_billing_cycles').upsert(valid.slice(i, i + 200).map(r => r.row), { onConflict: 'site_id,billing_month' }));
        setBusy(`Saved ${Math.min(i + 200, valid.length)} of ${valid.length}…`);
      }
      invalidateSites(); onSaved(); toast(`${valid.length} bill baselines saved`); setRows([]);
    } catch (e) { toast(e instanceof Error ? e.message : String(e), true); } finally { setBusy(''); }
  }
  /** PDFs named <site_id>.pdf are attached to that site's baseline for the chosen month. */
  async function attachPdfs(files: FileList | null) {
    if (!files?.length) return;
    const out: string[] = [];
    const cycles = await must(db.from('meter_billing_cycles').select('id,site_id').eq('billing_month', pdfMonth + '-01').limit(10000)) as { id: string; site_id: string }[];
    const bySite = new Map(cycles.map(c => [c.site_id, c.id]));
    let n = 0;
    for (const file of Array.from(files)) {
      setBusy(`Uploading ${++n} of ${files.length}…`);
      const code = file.name.replace(/\.pdf$/i, '').trim().split(/[\s_-]/)[0];
      const site = byCode.get(code), cycleId = site && bySite.get(site.id);
      if (!site) { out.push(`✗ ${file.name}: site ${code} not in your scope`); continue; }
      if (!cycleId) { out.push(`✗ ${file.name}: no ${pdfMonth} baseline for site ${code} (import the CSV first)`); continue; }
      const path = `${site.id}/${pdfMonth}-${crypto.randomUUID().slice(0, 8)}.pdf`;
      const up = await db.storage.from('meter-bills').upload(path, file, { contentType: 'application/pdf' });
      if (up.error) { out.push(`✗ ${file.name}: ${up.error.message}`); continue; }
      const res = await db.from('meter_billing_cycles').update({ bill_pdf_path: path, bill_pdf_page: 1 }).eq('id', cycleId);
      out.push(res.error ? `✗ ${file.name}: ${res.error.message}` : `✓ ${file.name} → site ${code}`);
    }
    setLog(out); setBusy(''); invalidateSites(); onSaved();
  }

  return (
    <div className="grid g2">
      <div className="card grid" style={{ gap: 10 }}>
        <h3>1 · Bill readings (CSV)</h3>
        <div className="muted small">One row per site. Dates as YYYY-MM-DD, month as YYYY-MM. Leave next_reading_date blank to estimate it as +30 days. Re-uploading the same site and month updates it.</div>
        <div className="row">
          <button className="btn" onClick={() => downloadCsv('MeterGuard_Bill_Baselines_Template.csv', TEMPLATE, [['5574', thisMonth(), '04 11211 1234567', `${thisMonth()}-03`, `${thisMonth()}-08`, '', '125430', '30210', '95220', '4120', '1']])}><Download size={15} />Template</button>
          <label className="btn"><Upload size={15} />Choose CSV<input type="file" accept=".csv,text/csv" hidden onChange={e => readCsv(e.target.files?.[0])} /></label>
        </div>
        {rows.length > 0 && <>
          <div className="row"><b>{nf(valid.length)}</b> ready · <b style={{ color: 'var(--bad)' }}>{nf(rows.length - valid.length)}</b> with errors</div>
          <div className="tbl-wrap" style={{ maxHeight: 260 }}><table><thead><tr><th>Site</th><th>Month</th><th className="num">R0 total</th><th>Status</th></tr></thead>
            <tbody>{rows.slice(0, 300).map((r, i) => <tr key={i}><td>{r.site?.site_code ?? '?'}</td><td>{r.row?.billing_month?.slice(0, 7) ?? ''}</td><td className="num">{nf(r.row?.baseline_total)}</td><td className="small">{r.errs.length ? <span style={{ color: 'var(--bad)' }}>{r.errs.join('; ')}</span> : 'OK'}</td></tr>)}</tbody></table></div>
          <button className="btn primary" disabled={!valid.length || !!busy} onClick={importRows}>{busy || `Import ${valid.length} baselines`}</button>
        </>}
      </div>
      <div className="card grid" style={{ gap: 10 }}>
        <h3>2 · Bill PDFs</h3>
        <div className="muted small">Name each file with its Site ID (e.g. <code>5574.pdf</code>). They are attached to that site's baseline for the month below.</div>
        <label className="f">Billing month<input type="month" value={pdfMonth} onChange={e => setPdfMonth(e.target.value)} /></label>
        <label className="btn"><FileUp size={15} />Choose PDFs<input type="file" accept="application/pdf" multiple hidden onChange={e => attachPdfs(e.target.files)} /></label>
        {busy && <div className="muted">{busy}</div>}
        {log.length > 0 && <div className="tbl-wrap" style={{ maxHeight: 260, padding: 8, fontSize: 12 }}>{log.map((l, i) => <div key={i}>{l}</div>)}</div>}
        {me.role !== 'admin' && <div className="muted small">Bills you upload are visible to your RM and the administrator.</div>}
      </div>
    </div>
  );
}

function Coverage({ sites }: { sites: SiteStatus[] }) {
  return (
    <div className="card">
      <DataTable rows={sites} initialSort={['r0_at', 'asc']} cols={[
        { key: 'site_code', label: 'Site' }, { key: 'grid', label: 'Grid' }, { key: 'sub_region', label: 'Sub-region', hideSm: true },
        { key: 'billing_month', label: 'Latest bill', render: s => s.billing_month ? month(s.billing_month) : <span className="badge t-muted">Missing</span> },
        { key: 'r0_at', label: 'Reading date', render: s => day(s.r0_at) },
        { key: 'r0_total', label: 'R0 total', num: true, render: s => nf(s.r0_total) },
        { key: 'last_billed_kwh', label: 'Billed', num: true, render: s => nf(s.last_billed_kwh) },
        { key: 'next_reading_date', label: 'Next reading', render: s => <>{day(s.next_reading_date)}{s.next_date_estimated ? ' *' : ''}</> },
        { key: 'bill_pdf_path', label: 'PDF', render: s => <FileLink bucket="meter-bills" path={s.bill_pdf_path} label="View" /> },
      ]} />
      <div className="muted small" style={{ marginTop: 6 }}>* next reading date estimated as bill reading date + 30 days.</div>
    </div>
  );
}
