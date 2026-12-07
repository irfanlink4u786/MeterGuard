import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Camera, Pencil, Check, AlertTriangle, Loader2, MapPin, RotateCcw, Image as ImageIcon } from 'lucide-react';
import { scanMeterPhoto, codeRegister, type Register } from './meterPhoto';
import { withPrior, type Prior, type ScanResult } from './MeterPhotoScan';

type Site = { id: string; site_code: string; grid: string | null; monthly_limit: number | null };
type Stamp = NonNullable<ScanResult['stamp']>;

const REG: { key: Register; code: 4 | 5 | 6; label: string; tone: string }[] = [
  { key: 'total', code: 4, label: 'Total', tone: 'total' },
  { key: 'peak', code: 5, label: 'Peak', tone: 'peak' },
  { key: 'off_peak', code: 6, label: 'Off-peak', tone: 'off' },
];
const nf = (v: number, d = 2) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtAt = (local: string) => { const d = new Date(local + ':00+05:00'); return isNaN(+d) ? local : d.toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }); };

type Slot = { busy?: boolean; lcd?: string | null; read?: string; note?: string; warn?: boolean };

export default function ReadingSnapForm(p: {
  client: SupabaseClient; sites: Site[]; region: string;
  selected: string; setSelected: (v: string) => void; search: string; setSearch: (v: string) => void;
  prior: (siteId: string) => Prior; last: { total: number | null; at: string } | null;
  values: Record<Register, string>; setValue: (r: Register, v: string) => void;
  photos: Record<Register, File | null>; setPhoto: (r: Register, f: File | null) => void;
  date: string; setDate: (v: string) => void; stamp: Stamp | null; setStamp: (s: Stamp | null) => void;
  edited: Register[]; setEdited: (r: Register[]) => void;
  cpTheft: string; setCpTheft: (v: string) => void; status: string; setStatus: (v: string) => void;
  notes: string; setNotes: (v: string) => void; officer: string; onChangeOfficer: () => void; busy: boolean;
}) {
  const [slots, setSlots] = useState<Partial<Record<Register, Slot>>>({});
  const [editing, setEditing] = useState<Register | null>(null);
  const [siteNote, setSiteNote] = useState('');
  const site = p.sites.find(s => s.id === p.selected);
  const urls = useMemo(() => Object.fromEntries((['total', 'peak', 'off_peak'] as Register[]).map(r => [r, p.photos[r] ? URL.createObjectURL(p.photos[r]!) : ''])) as Record<Register, string>, [p.photos.total, p.photos.peak, p.photos.off_peak]);
  useEffect(() => () => { Object.values(urls).forEach(u => u && URL.revokeObjectURL(u)); }, [urls]);
  const put = (r: Register, s: Slot) => setSlots(x => ({ ...x, [r]: { ...x[r], ...s } }));

  async function siteFromRef(ref?: string) {
    if (!ref || p.selected) return p.selected;
    const { data } = await p.client.from('meter_site_accounts').select('site_id,reference_no').ilike('reference_no', `%${ref.slice(0, 14).slice(-7)}%`).limit(20);
    const hit = (data ?? []).find(a => (a.reference_no ?? '').replace(/\D/g, '').startsWith(ref.slice(0, 14))) ?? ((data ?? []).length === 1 ? data![0] : undefined);
    const s = hit && p.sites.find(x => x.id === hit.site_id);
    if (s) { p.setSelected(s.id); p.setSearch(s.site_code); setSiteNote(`Site ${s.site_code} found from the photo reference`); return s.id; }
    setSiteNote(hit ? 'Photo reference belongs to another sub-region — check the site' : `Reference ${ref.slice(0, 14)} not linked to a site — select it below`);
    return '';
  }

  async function snap(r: Register, file: File | null) {
    if (!file) return;
    p.setPhoto(r, file); p.setEdited(p.edited.filter(x => x !== r));
    put(r, { busy: true, note: 'Reading the meter…', warn: false, lcd: null });
    try {
      const s = await scanMeterPhoto(file);
      const st = s.stamp;
      if (st.at || st.reference || st.lat != null) {
        const merged: Stamp = { ...(p.stamp ?? {}), ...Object.fromEntries(Object.entries({ at: st.at, lat: st.lat, lng: st.lng, reference: st.reference, name: st.name }).filter(([, v]) => v != null)) };
        p.setStamp(merged);
        if (st.at && (!p.stamp?.at || st.at < p.stamp.at)) p.setDate(st.at);
      }
      const siteId = await siteFromRef(st.reference);
      const pr = siteId ? p.prior(siteId)[r] : null;
      const w = withPrior(s.digits, s.kwh, pr);
      const other = codeRegister(s.code);
      const mismatch = other && other !== r;
      p.setValue(r, w.v == null ? '' : String(w.v));
      put(r, {
        busy: false, lcd: s.lcd ?? s.thumb, read: s.digits, warn: w.v == null || !!mismatch,
        note: mismatch ? `Display shows code ${s.code} — this may be the ${REG.find(x => x.key === other)!.label} photo`
          : w.v == null ? 'Could not read the display clearly — tap Edit and type it' : w.completed ? 'Read — check against the photo' : 'Read from the photo',
      });
      if (w.v == null) setEditing(r);
    } catch (e) {
      put(r, { busy: false, warn: true, note: (e instanceof Error ? e.message : 'Could not read the photo') + ' — tap Edit and type it' });
      setEditing(r);
    }
  }

  const num = (r: Register) => (p.values[r] === '' ? null : Number(p.values[r]));
  const t = num('total'), pk = num('peak'), op = num('off_peak');
  const sumOk = t != null && pk != null && op != null ? Math.abs(t - pk - op) <= 1.5 : null;
  const since = p.last?.total != null && t != null ? (() => {
    const days = (Date.parse(p.date + ':00+05:00') - Date.parse(p.last!.at)) / 86400000;
    return days > 0 ? { units: t - p.last!.total!, days, perDay: (t - p.last!.total!) / days } : null;
  })() : null;
  const critDay = site?.monthly_limit ? site.monthly_limit / 30 : null;

  return <>
    <div className="rf-officer">Submitting as <b>{p.officer}</b> <button type="button" onClick={p.onChangeOfficer}>Change</button></div>

    <section className="rf-block">
      <div className="rf-site">
        <MapPin size={17} />
        <input value={p.search} onChange={e => { p.setSearch(e.target.value); p.setSelected(''); setSiteNote(''); }} placeholder="Site ID" inputMode="numeric" />
        <select required value={p.selected} onChange={e => { p.setSelected(e.target.value); setSiteNote(''); }}>
          <option value="">{p.search.trim() ? `${p.sites.filter(s => s.site_code.includes(p.search.trim())).length} match` : 'Select site'}</option>
          {p.sites.filter(s => s.site_code.includes(p.search.trim())).slice(0, 50).map(s => <option key={s.id} value={s.id}>{s.site_code}{s.grid ? ' · ' + s.grid : ''}</option>)}
        </select>
      </div>
      {siteNote && <small className="rf-hint">{siteNote}</small>}
      {site && <div className="rf-chips">
        <span><i>Last reading</i>{p.last?.total != null ? nf(p.last.total) : '—'}<em>{p.last ? new Date(p.last.at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'Asia/Karachi' }) : ''}</em></span>
        <span><i>Criterion</i>{critDay != null ? nf(critDay, 1) : '—'}<em>kWh/day</em></span>
      </div>}
    </section>

    <section className="rf-snaps">
      {REG.map(R => {
        const s = slots[R.key] ?? {}; const has = !!p.photos[R.key]; const isEdit = editing === R.key; const wasEdited = p.edited.includes(R.key);
        return <div key={R.key} className={'rf-snap rf-' + R.tone + (has ? ' has' : '')}>
          <div className="rf-snap-head"><span className="rf-code">{R.code}</span><b>{R.label}</b>
            {wasEdited && <span className="rf-tag">Edited</span>}
            <label className="rf-cam">{s.busy ? <Loader2 size={16} className="spin" /> : has ? <RotateCcw size={15} /> : <Camera size={16} />}{has ? 'Retake' : 'Snap'}
              <input type="file" accept="image/*" capture="environment" hidden disabled={s.busy || p.busy} onChange={e => { void snap(R.key, e.target.files?.[0] ?? null); e.target.value = ''; }} /></label>
            <label className="rf-gal" title="Choose from gallery"><ImageIcon size={16} /><span>Gallery</span>
              <input type="file" accept="image/*" hidden disabled={s.busy || p.busy} onChange={e => { void snap(R.key, e.target.files?.[0] ?? null); e.target.value = ''; }} /></label>
          </div>
          {(s.lcd || urls[R.key]) && <img src={s.lcd || urls[R.key]} alt={`${R.label} display`} className="rf-lcd" />}
          {s.busy && <small className="rf-note"><Loader2 size={13} className="spin" /> Reading the meter…</small>}
          {(has || s.busy) && <div className="rf-value">
            {isEdit
              ? <input autoFocus type="number" step="0.01" inputMode="decimal" value={p.values[R.key]} placeholder="kWh as on the display"
                  onChange={e => { p.setValue(R.key, e.target.value); put(R.key, { note: 'Entered by hand — saved as edited', warn: false }); if (!p.edited.includes(R.key)) p.setEdited([...p.edited, R.key]); }} />
              : <strong>{s.busy ? '…' : p.values[R.key] === '' ? '—' : nf(Number(p.values[R.key]))}<small> kWh</small></strong>}
            <button type="button" className="rf-edit" onClick={() => setEditing(isEdit ? null : R.key)}>{isEdit ? <><Check size={15} /> Done</> : <><Pencil size={14} /> Edit</>}</button>
          </div>}
          {s.note && !s.busy && <small className={'rf-note' + (s.warn ? ' warn' : '')}>{s.warn && <AlertTriangle size={13} />}{s.note}</small>}
        </div>;
      })}
    </section>

    {(t != null || pk != null) && <section className="rf-result">
      <span className={sumOk == null ? '' : sumOk ? 'ok' : 'bad'}>{sumOk == null ? 'Total = Peak + Off-peak' : sumOk ? '✓ Total = Peak + Off-peak' : `✗ Peak + Off-peak = ${nf((pk ?? 0) + (op ?? 0))}`}</span>
      {since && <span className={critDay != null && since.perDay > critDay * 1.1 ? 'bad' : 'ok'}>{nf(since.units, 0)} kWh in {nf(since.days, 1)} days · <b>{nf(since.perDay, 1)} kWh/day</b>{critDay != null ? ` vs ${nf(critDay, 1)}` : ''}</span>}
      {since && since.units < 0 && <span className="bad">Reading is lower than the last one — retake the Total photo</span>}
    </section>}

    {REG.some(R => p.photos[R.key]) && <section className="rf-evidence">
      <span className="rf-lbl">Evidence {REG.filter(R => p.photos[R.key]).length}/3</span>
      <div className="rf-ev-grid">{REG.map(R => <figure key={R.key} className={'rf-ev rf-' + R.tone}>
        {urls[R.key] ? <a href={urls[R.key]} target="_blank" rel="noreferrer"><img src={urls[R.key]} alt={`${R.label} photo`} /></a> : <div className="rf-ev-missing">Not taken</div>}
        <figcaption><span className="rf-code">{R.code}</span><b>{p.values[R.key] === '' ? '—' : nf(Number(p.values[R.key]))}</b>{p.edited.includes(R.key) && <i>edited</i>}</figcaption>
      </figure>)}</div>
      {p.stamp && (p.stamp.at || p.stamp.lat != null) && <small className="rf-ev-stamp">{[p.stamp.name, p.stamp.at && fmtAt(p.stamp.at), p.stamp.reference && 'Ref ' + p.stamp.reference, p.stamp.lat != null && `GPS ${p.stamp.lat}, ${p.stamp.lng}`].filter(Boolean).join(' · ')}</small>}
    </section>}

    <section className="rf-block rf-row">
      <span className="rf-lbl">Visit time</span>
      <b>{fmtAt(p.date)}</b><small>{p.stamp?.at ? 'from photo' : 'phone time'}</small>
    </section>

    <section className="rf-block">
      <span className="rf-lbl">CP theft observed? <i className="required">*</i></span>
      <div className="rf-seg">
        {(['no', 'yes'] as const).map(v => <button key={v} type="button" className={p.cpTheft === v ? 'on ' + v : ''} onClick={() => p.setCpTheft(v)}>{v === 'yes' ? 'Yes' : 'No'}</button>)}
      </div>
      <select value={p.status} onChange={e => p.setStatus(e.target.value)} className="rf-status">
        <option value="unknown">Supply status — not checked</option>
        <option value="disconnected">No unauthorised wire</option>
        <option value="suspected">Suspicious connection</option>
        <option value="connected">Unauthorised connection</option>
      </select>
      <textarea rows={2} placeholder="Remarks (optional)" value={p.notes} onChange={e => p.setNotes(e.target.value)} />
    </section>
  </>;
}
