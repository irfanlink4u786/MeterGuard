import { useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Camera, ScanLine, UploadCloud, CheckCircle2, AlertTriangle } from 'lucide-react';
import { scanMeterPhoto, assignRegisters, type MeterScan, type Register } from './meterPhoto';

type Site = { id: string; site_code: string };
export type Prior = Partial<Record<Register, number | null>>;
export type ScanResult = {
  siteId?: string; at?: string; stamp?: { at?: string; lat?: number; lng?: number; reference?: string; name?: string }; values: Partial<Record<Register, number>>; photos: Partial<Record<Register, File>>; note: string;
};

const LABEL: Record<Register, string> = { total: 'Total (4)', peak: 'Peak (5)', off_peak: 'Off-peak (6)' };
const nf = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 2 });

/** Fills unreadable digits / a missing decimal point only when exactly one completion fits just above the last reading. */
export function withPrior(digits: string, kwh: number | null, prior: number | null | undefined): { v: number | null; completed: boolean } {
  if (kwh != null && (prior == null || (kwh >= prior - 1 && kwh <= prior * 1.5 + 5000))) return { v: kwh, completed: false };
  if (prior == null) return { v: kwh, completed: false };
  const raw = digits.replace(/\./g, '').replace(/^[^\d?]+/, '');
  const q = (raw.match(/\?/g) ?? []).length;
  if (!raw || q > 2 || raw.length < 5) return { v: null, completed: false };
  const fits = new Set<number>();
  for (let n = 0; n < 10 ** q; n++) {
    let k = 0; const fill = String(n).padStart(q, '0');
    const s = raw.replace(/\?/g, () => fill[k++]);
    for (const dec of [0, 1, 2]) {
      const v = dec ? Number(s.slice(0, -dec) + '.' + s.slice(-dec)) : Number(s);
      if (v >= prior - 1 && v <= prior * 1.3 + 3000) fits.add(v);
    }
  }
  return fits.size === 1 ? { v: [...fits][0], completed: true } : { v: null, completed: false };
}

export default function MeterPhotoScan({ client, sites, prior, onApply }: {
  client: SupabaseClient; sites: Site[]; prior: (siteId: string) => Prior; onApply: (r: ScanResult) => void;
}) {
  const [scans, setScans] = useState<(MeterScan & { reg: Register | null; value: string; completed: boolean })[]>([]);
  const [busy, setBusy] = useState('');
  const [site, setSite] = useState<{ id?: string; text: string } | null>(null);

  async function findSite(ref?: string): Promise<{ id?: string; text: string }> {
    if (!ref) return { text: 'No reference number read from the photo stamp — select the site below.' };
    const r14 = ref.slice(0, 14);
    const { data } = await client.from('meter_site_accounts').select('site_id,reference_no').ilike('reference_no', `%${r14.slice(-7)}%`).limit(20);
    const hit = (data ?? []).find(a => (a.reference_no ?? '').replace(/\D/g, '').startsWith(r14))
      ?? ((data ?? []).length === 1 ? data![0] : undefined);
    if (!hit) return { text: `Reference ${r14} is not linked to any site — select the site below.` };
    const s = sites.find(x => x.id === hit.site_id);
    return s ? { id: s.id, text: `Reference ${r14} → site ${s.site_code}` } : { text: `Reference ${r14} belongs to a site outside this sub-region.` };
  }

  async function add(files: FileList | null) {
    if (!files?.length) return;
    const list = [...files];
    const done: MeterScan[] = [];
    for (let i = 0; i < list.length; i++) {
      setBusy(`Scanning photo ${i + 1} of ${list.length}…`);
      try { done.push(await scanMeterPhoto(list[i], t => setBusy(`Photo ${i + 1} of ${list.length}: ${t}`))); }
      catch (e) { done.push({ file: list[i], stamp: { raw: '' }, digits: '', kwh: null, code: null, lcd: null, thumb: '', error: e instanceof Error ? e.message : String(e) }); }
    }
    const all = [...scans, ...done];
    setBusy('Matching the site…');
    const refs = [...new Set(all.map(s => s.stamp.reference).filter(Boolean) as string[])].sort((a, b) => Math.abs(a.length - 14) - Math.abs(b.length - 14));
    let found = await findSite(refs[0]);
    for (const r of refs.slice(1)) { if (found.id) break; const f = await findSite(r); if (f.id) found = f; }
    setSite(found);
    const p = found.id ? prior(found.id) : {};
    const regs = assignRegisters(all.map(s => ({ kwh: s.kwh, code: s.code })), p);
    setScans(all.map((s, i) => {
      const reg = regs[i];
      const w = withPrior(s.digits, s.kwh, reg ? p[reg] : null);
      return { ...s, reg, value: w.v == null ? '' : String(w.v), completed: w.completed };
    }));
    setBusy('');
  }

  const vals: Partial<Record<Register, number>> = {};
  for (const s of scans) if (s.reg && s.value !== '' && Number.isFinite(Number(s.value))) vals[s.reg] = Number(s.value);
  const sumOk = vals.total != null && vals.peak != null && vals.off_peak != null ? Math.abs(vals.total - vals.peak - vals.off_peak) <= 1.5 : null;
  const times = scans.map(s => s.stamp.at).filter(Boolean).sort() as string[];
  const dupReg = (['total', 'peak', 'off_peak'] as Register[]).filter(r => scans.filter(s => s.reg === r).length > 1);

  function apply() {
    const values = { ...vals };
    if (values.total == null && values.peak != null && values.off_peak != null) values.total = Math.round((values.peak + values.off_peak) * 100) / 100;
    const photos: Partial<Record<Register, File>> = {};
    for (const s of scans) if (s.reg && !photos[s.reg]) photos[s.reg] = s.file;
    const st = scans.find(s => s.stamp.at || s.stamp.reference)?.stamp;
    const note = st ? `Photo stamp: ${[st.name, st.at?.replace('T', ' '), st.reference && 'Ref ' + st.reference, st.lat != null ? `GPS ${st.lat},${st.lng}` : ''].filter(Boolean).join(' · ')}` : '';
    onApply({ siteId: site?.id, at: times[0], stamp: st ? { at: st.at, lat: st.lat, lng: st.lng, reference: st.reference, name: st.name } : undefined, values, photos, note });
  }

  const input = (capture: boolean) => (
    <label className="photo-btn" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, padding: '10px 14px' }}>
      {capture ? <Camera size={17} /> : <UploadCloud size={17} />} {capture ? 'Take photo' : 'Choose photos'}
      <input type="file" accept="image/jpeg,image/png,image/webp" multiple={!capture} {...(capture ? { capture: 'environment' as const } : {})} style={{ display: 'none' }}
        onChange={e => { void add(e.target.files); e.target.value = ''; }} disabled={!!busy} />
    </label>
  );

  return (
    <div className="mg-scan">
      <div className="mg-scan-head"><ScanLine size={19} /><div><strong>Scan meter photos</strong><small>Reads the photo stamp (date, time, reference, GPS) and the kWh display. Register codes: 4 = Total · 5 = Peak · 6 = Off-peak.</small></div></div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>{input(true)}{input(false)}{scans.length > 0 && <button type="button" className="photo-btn" onClick={() => { setScans([]); setSite(null); }} disabled={!!busy}>Clear</button>}</div>
      {busy && <div className="mg-scan-busy">{busy}</div>}
      {site && <div className={'mg-scan-site ' + (site.id ? 'ok' : 'warn')}>{site.id ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />} {site.text}</div>}
      {scans.map((s, i) => (
        <div key={i} className="mg-scan-row">
          {s.lcd ? <img src={s.lcd} alt="Meter display" className="mg-scan-lcd" /> : s.thumb ? <img src={s.thumb} alt="Meter photo" className="mg-scan-lcd" /> : null}
          {s.engine === 'gemini' && <small style={{ display: 'inline-block', marginTop: 4, fontSize: 11, fontWeight: 700, color: '#185fa5', background: '#e8f3fd', borderRadius: 8, padding: '1px 7px' }}>Read by Gemini</small>}
          <div className="mg-scan-fields">
            <select value={s.reg ?? ''} onChange={e => setScans(x => x.map((y, j) => j === i ? { ...y, reg: (e.target.value || null) as Register | null } : y))}>
              <option value="">Register…</option>{(Object.keys(LABEL) as Register[]).map(r => <option key={r} value={r}>{LABEL[r]}</option>)}
            </select>
            <input type="number" step="0.01" inputMode="decimal" placeholder="kWh as shown" value={s.value}
              onChange={e => setScans(x => x.map((y, j) => j === i ? { ...y, value: e.target.value, completed: false } : y))} />
            <small>{s.error ? s.error
              : s.value === '' ? `Type the reading from the display${s.digits ? ` (read: ${s.digits})` : ''}`
              : s.completed ? `Completed from the last reading (read: ${s.digits}) — check against the display`
              : `Read from the display${s.code ? ` · code ${s.code}` : ''} — check`}
              {s.stamp.at ? ` · ${s.stamp.at.replace('T', ' ')}` : ''}</small>
          </div>
        </div>
      ))}
      {scans.length > 0 && <div className="mg-scan-foot">
        {dupReg.length > 0 && <span className="warn">Two photos set to {dupReg.map(r => LABEL[r]).join(', ')} — fix the register.</span>}
        {sumOk === true && <span className="ok">✓ Total = Peak + Off-peak</span>}
        {sumOk === false && <span className="warn">Total ≠ Peak + Off-peak ({nf(vals.total!)} vs {nf(vals.peak! + vals.off_peak!)}) — check the readings.</span>}
        {vals.total == null && vals.peak != null && vals.off_peak != null && <span>Total will be Peak + Off-peak = {nf(vals.peak + vals.off_peak)}. Add the Total (4) photo too.</span>}
        <button type="button" className="primary" onClick={apply} disabled={!!busy || dupReg.length > 0}>Fill the form from these photos</button>
      </div>}
    </div>
  );
}
