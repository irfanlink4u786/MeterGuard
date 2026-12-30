import { useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Camera, Pencil, AlertTriangle, Loader2, MapPin, RotateCcw, Image as ImageIcon } from 'lucide-react';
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

type Slot = { busy?: boolean; lcd?: string | null; read?: string; note?: string; warn?: boolean; auto?: string };

export default function ReadingSnapForm(p: {
  client: SupabaseClient; sites: Site[]; region: string;
  selected: string; setSelected: (v: string) => void; search: string; setSearch: (v: string) => void;
  prior: (siteId: string) => Prior; last: { total: number | null; at: string } | null;
  bill: { at: string; total: number; mf: number; month: string; billed: number | null; hasPdf: boolean } | null; visits: { at: string; total: number }[];
  values: Record<Register, string>; setValue: (r: Register, v: string) => void;
  photos: Record<Register, File | null>; setPhoto: (r: Register, f: File | null) => Promise<void>;
  date: string; setDate: (v: string) => void; stamp: Stamp | null; setStamp: (s: Stamp | null) => void;
  edited: Register[]; setEdited: (r: Register[]) => void;
  cpTheft: string; setCpTheft: (v: string) => void; status: string; setStatus: (v: string) => void;
  notes: string; setNotes: (v: string) => void; officer: string; onChangeOfficer: () => void; busy: boolean;
}) {
  const mobile=/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)||window.matchMedia('(max-width:760px)').matches;
  const scanLock=useRef(false), mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[]);
  const [slots, setSlots] = useState<Partial<Record<Register, Slot>>>({});
  const [siteNote, setSiteNote] = useState('');
  const site = p.sites.find(s => s.id === p.selected);
  const urls = useMemo(() => Object.fromEntries((['total', 'peak', 'off_peak'] as Register[]).map(r => [r, p.photos[r] ? URL.createObjectURL(p.photos[r]!) : ''])) as Record<Register, string>, [p.photos.total, p.photos.peak, p.photos.off_peak]);
  useEffect(() => () => { Object.values(urls).forEach(u => u && URL.revokeObjectURL(u)); }, [urls]);
  const [history, setHistory] = useState<{ month: string; kwh: number }[]>([]);
  useEffect(() => {
    setHistory([]); if (!p.selected) return;
    const code = p.sites.find(x => x.id === p.selected)?.site_code;
    let live = true;
    void Promise.all([
      p.client.from('meter_bill_history_lines').select('month,kwh').eq('site_id', p.selected).order('month', { ascending: false }).limit(3),
      code ? p.client.from('mg_billing_by_site').select('billing_month,billed_kwh').eq('site_id', code).order('billing_month', { ascending: false }).limit(3) : Promise.resolve({ data: [] }),
    ]).then(([a, b]) => {
      // Bill history printed on the DISCO bill first; monthly billing data fills any missing month.
      const m = new Map<string, number>();
      for (const h of ((b.data ?? []) as { billing_month: string; billed_kwh: number | null }[])) if (h.billed_kwh != null) m.set(h.billing_month.slice(0, 7), Number(h.billed_kwh));
      for (const h of ((a.data ?? []) as { month: string; kwh: number | null }[])) if (h.kwh != null) m.set(h.month.slice(0, 7), Number(h.kwh));
      if (live) setHistory([...m.entries()].sort((x, y) => x[0].localeCompare(y[0])).slice(-3).map(([month, kwh]) => ({ month: month + '-01', kwh })));
    });
    return () => { live = false; };
  }, [p.selected, p.client, p.sites]);
  const scanning=Object.values(slots).some(s=>s?.busy);
  const put = (r: Register, s: Slot) => setSlots(x => ({ ...x, [r]: { ...x[r], ...s } }));

  async function siteFromRef(ref?: string) {
    if (!ref || selectedRef.current) return selectedRef.current;
    const { data } = await p.client.from('meter_site_accounts').select('site_id,reference_no').ilike('reference_no', `%${ref.slice(0, 14).slice(-7)}%`).limit(20);
    const hit = (data ?? []).find(a => (a.reference_no ?? '').replace(/\D/g, '').startsWith(ref.slice(0, 14))) ?? ((data ?? []).length === 1 ? data![0] : undefined);
    const s = hit && p.sites.find(x => x.id === hit.site_id);
    if (selectedRef.current) return selectedRef.current;
    if (s) { p.setSelected(s.id); p.setSearch(s.site_code); setSiteNote(`Site ${s.site_code} found from the photo reference`); return s.id; }
    setSiteNote(hit ? 'Photo reference belongs to another sub-region — check the site' : `Reference ${ref.slice(0, 14)} not linked to a site — select it below`);
    return '';
  }

  const [fromGallery, setFromGallery] = useState<Partial<Record<Register, boolean>>>({});
  const galleryNoStamp = REG.some(R => fromGallery[R.key]) && !p.stamp?.at;
  const dateEdited = useRef(false);
  const manual = useRef<Partial<Record<Register, boolean>>>({});
  const selectedRef = useRef(p.selected); selectedRef.current = p.selected;
  async function snap(r: Register, file: File | null, gallery = false) {
    if (!file || scanLock.current) return;
    setFromGallery(x => ({ ...x, [r]: gallery }));
    manual.current[r] = false;
    p.setValue(r, '');
    scanLock.current=true;put(r,{busy:true,lcd:null,read:'',auto:'',warn:false,note:'Saving photo to draft…'});
    p.setEdited(p.edited.filter(x => x !== r));
    try{await p.setPhoto(r,file);}finally{scanLock.current=false;}
    if(!mounted.current)return;
    put(r,{busy:false,lcd:null,read:'',auto:'',warn:false,note:mobile?'Photo attached — enter the reading or tap Read photo.':'Photo attached.'});
    if(!mobile)await scan(r,file);
  }
  async function scan(r:Register,file:File){
    if(scanLock.current)return;scanLock.current=true;
    put(r, { busy: true, note: 'Reading the meter…', warn: false, lcd: null });
    try {
      const s = await scanMeterPhoto(file);
      if(!mounted.current)return;
      const st = s.stamp;
      if (st.at || st.reference || st.lat != null) {
        const merged: Stamp = { ...(p.stamp ?? {}), ...Object.fromEntries(Object.entries({ at: st.at, lat: st.lat, lng: st.lng, reference: st.reference, name: st.name }).filter(([, v]) => v != null)) };
        p.setStamp(merged);
        if (!dateEdited.current && st.at && (!p.stamp?.at || st.at < p.stamp.at)) p.setDate(st.at);
      }
      const siteId = selectedRef.current || await siteFromRef(st.reference);
      if(!mounted.current)return;
      const pr = siteId ? p.prior(siteId)[r] : null;
      const w = withPrior(s.digits, s.kwh, pr);
      const other = codeRegister(s.code);
      const mismatch = other && other !== r;
      if (!manual.current[r]) p.setValue(r, w.v == null || mismatch ? '' : String(w.v));
      put(r, {
        auto: w.v == null ? '' : String(w.v), busy: false, lcd: s.lcd ?? s.thumb, read: s.digits, warn: w.v == null || !!mismatch,
        note: mismatch ? `Display shows code ${s.code} — this may be the ${REG.find(x => x.key === other)!.label} photo`
          : w.v == null ? 'Could not read the display — type the reading from the photo' : w.completed ? 'Read — check it against the photo' : 'Read from the photo — correct it if wrong',
      });
    } catch {
      if(mounted.current)put(r, { busy: false, warn: true, auto: '', note: 'Photo not clear or scan unavailable — enter reading manually. Photo retained.' });
    } finally {scanLock.current=false;}
  }

  const num = (r: Register) => (p.values[r] === '' ? null : Number(p.values[r]));
  const t = num('total'), pk = num('peak'), op = num('off_peak');
  const sumOk = t != null && pk != null && op != null ? Math.abs(t - pk - op) <= 1.5 : null;
  const since = p.last?.total != null && t != null ? (() => {
    const days = !p.date ? 0 : (Date.parse(p.date + ':00+05:00') - Date.parse(p.last!.at)) / 86400000;
    return days > 0 ? { units: t - p.last!.total!, days, perDay: (t - p.last!.total!) / days } : null;
  })() : null;
  const critDay = site?.monthly_limit ? site.monthly_limit / 30 : null;

  return <>
    <div className="rf-officer">Submitting as <b>{p.officer}</b> <button type="button" onClick={p.onChangeOfficer}>Change</button></div>

    <section className="rf-block">
      <div className="rf-site">
        <MapPin size={17} />
        <input value={p.search} onChange={e => { p.setSearch(e.target.value); p.setSelected(p.sites.find(s => s.site_code === e.target.value.trim())?.id ?? ''); setSiteNote(''); }} placeholder="Site ID" inputMode="numeric" />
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

    {mobile&&<small className="rf-hint">Quick mode: attach photos, enter the readings, or tap Read photo if needed.</small>}
    <section className="rf-snaps">
      {REG.map(R => {
        const s = slots[R.key] ?? {}; const has = !!p.photos[R.key]; const wasEdited = p.edited.includes(R.key);
        return <div key={R.key} className={'rf-snap rf-' + R.tone + (has ? ' has' : '')}>
          <div className="rf-snap-head"><span className="rf-code">{R.code}</span><b>{R.label}</b>
            {wasEdited && <span className="rf-tag">Edited</span>}
            <label className="rf-cam">{s.busy ? <Loader2 size={16} className="spin" /> : has ? <RotateCcw size={15} /> : <Camera size={16} />}{has ? 'Retake' : 'Snap'}
              <input type="file" accept="image/*" capture="environment" hidden disabled={scanning || p.busy} onChange={e => { void snap(R.key, e.target.files?.[0] ?? null); e.target.value = ''; }} /></label>
            <label className="rf-gal" title="Choose from gallery"><ImageIcon size={16} /><span>Gallery</span>
              <input type="file" accept="image/*" hidden disabled={scanning || p.busy} onChange={e => { void snap(R.key, e.target.files?.[0] ?? null, true); e.target.value = ''; }} /></label>
          </div>
          {(s.lcd || (!mobile && urls[R.key])) && <img src={s.lcd || urls[R.key]} alt={`${R.label} display`} className="rf-lcd" />}
          {mobile&&has&&<div className="rf-note"><span>✓ Photo attached</span> <button type="button" className="photo-btn" disabled={scanning||p.busy} onClick={()=>{manual.current[R.key]=!!p.values[R.key];void scan(R.key,p.photos[R.key]!)}}>Read photo</button></div>}
          {s.busy && <small className="rf-note"><Loader2 size={13} className="spin" /> Reading the meter…</small>}
          {<div className="rf-value">
            <input type="number" step="any" inputMode="decimal" value={p.values[R.key]} placeholder="Enter reading (kWh)" disabled={p.busy}
              onChange={e => { manual.current[R.key] = true; const v = e.target.value; p.setValue(R.key, v); const changed = true; p.setEdited(changed ? [...new Set([...p.edited, R.key])] : p.edited.filter(x => x !== R.key)); put(R.key, { warn: false, note: changed ? 'Corrected by hand — saved as edited' : 'Read from the photo — correct it if wrong' }); }} />
            <span className="rf-unit">kWh</span><Pencil size={15} className="rf-pen" />
          </div>}
          {s.note && !s.busy && <small className={'rf-note' + (s.warn ? ' warn' : '')}>{s.warn && <AlertTriangle size={13} />}{s.note}</small>}
        </div>;
      })}
    </section>

    {(t != null || pk != null) && <section className="rf-result">
      <span className={sumOk == null ? '' : sumOk ? 'ok' : 'bad'}>{sumOk == null ? 'Total = Peak + Off-peak' : sumOk ? '✓ Total = Peak + Off-peak' : `✗ Peak + Off-peak = ${nf((pk ?? 0) + (op ?? 0))}`}</span>
      {t != null && ((pk != null && pk > t) || (op != null && op > t)) && <span className="bad">Peak or Off-peak is larger than Total — check the registers are not swapped</span>}
      {since && since.units < 0 && <span className="bad">Total is lower than the last reading — check the Total photo</span>}
    </section>}

    {site && <BillingKpis bill={p.bill} visits={p.visits} current={t != null && p.date ? { at: new Date(p.date + ':00+05:00').toISOString(), total: t } : null} critDay={critDay} history={history} />}

    {REG.some(R => p.photos[R.key]) && <section className="rf-evidence">
      <span className="rf-lbl">Evidence {REG.filter(R => p.photos[R.key]).length}/3</span>
      <div className="rf-ev-grid">{REG.map(R => <figure key={R.key} className={'rf-ev rf-' + R.tone}>
        {urls[R.key] ? mobile?<a href={urls[R.key]} target="_blank" rel="noreferrer" className="rf-ev-missing">✓ View photo</a>:<a href={urls[R.key]} target="_blank" rel="noreferrer"><img src={urls[R.key]} alt={`${R.label} photo`} /></a> : <div className="rf-ev-missing">Not taken</div>}
        <figcaption><span className="rf-code">{R.code}</span><b>{p.values[R.key] === '' ? '—' : nf(Number(p.values[R.key]))}</b>{p.edited.includes(R.key) && <i>edited</i>}</figcaption>
      </figure>)}</div>
      {p.stamp && (p.stamp.at || p.stamp.lat != null) && <small className="rf-ev-stamp">{[p.stamp.name, p.stamp.at && fmtAt(p.stamp.at), p.stamp.reference && 'Ref ' + p.stamp.reference, p.stamp.lat != null && `GPS ${p.stamp.lat}, ${p.stamp.lng}`].filter(Boolean).join(' · ')}</small>}
    </section>}

    <section className="rf-block rf-when">
      <span className="rf-lbl">Visit date &amp; time (PKT) <i className="required">*</i></span>
      <input type="datetime-local" required value={p.date} max={new Date(Date.now()+5*3600e3).toISOString().slice(0,16)} disabled={p.busy} onChange={e=>{dateEdited.current=true;p.setDate(e.target.value);}} />
      <small>{galleryNoStamp?'Gallery photo without timestamp — select actual visit time.':'Edit to match the actual meter reading time.'}</small>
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

const dt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
const mon = (m: string) => new Date(m.slice(0, 7) + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });

/** Bill reading (R0) → 1st visit → 2nd visit, units since the bill, time elapsed and the 30-day forecast, with the last 3 billed months. */
function BillingKpis({ bill, visits, current, critDay, history }: {
  bill: { at: string; total: number; mf: number; month: string; billed: number | null; hasPdf: boolean } | null; visits: { at: string; total: number }[];
  current: { at: string; total: number } | null; critDay: number | null; history: { month: string; kwh: number }[];
}) {
  const after = bill ? visits.filter(v => Date.parse(v.at) > Date.parse(bill.at)) : visits;
  const v1 = after[0] ?? current ?? null;
  const v2 = after[0] ? (current ?? after[1] ?? null) : null;
  const latest = v2 ?? v1;
  const mf = bill?.mf || 1;
  // Starting point rule: only a bill PDF read within 35 days before the latest visit. Otherwise it is reference only.
  // Rule: the bill is the starting point only when its PDF is on file and the 1st visit is within 28 days of it.
  const ageDays = bill && v1 ? (Date.parse(v1.at) - Date.parse(bill.at)) / 864e5 : null;
  const refOnly = !!bill && (!bill.hasPdf || (ageDays != null && ageDays > 28));
  const refWhy = !bill ? '' : !bill.hasPdf ? 'no bill PDF' : `1st visit ${Math.round(ageDays ?? 0)} days after bill`;
  const start = bill && !refOnly ? { at: bill.at, total: bill.total } : (v2 ? v1 : null);
  const end = start === v1 ? v2 : latest;
  const units = start && end ? (end.total - start.total) * mf : null;
  const hours = start && end ? (Date.parse(end.at) - Date.parse(start.at)) / 3600000 : null;
  const forecast = units != null && hours && hours > 0 && units >= 0 ? units / hours * 720 : null;
  const avg3 = history.length ? history.reduce((a, h) => a + h.kwh, 0) / history.length : null;
  const change = forecast != null && avg3 ? (forecast - avg3) / avg3 * 100 : null;
  const crit = critDay != null ? critDay * 30 : null;
  const k = (v: number | null | undefined, d = 0) => v == null ? '—' : nf(v, d);
  const beforeDays = bill && v1 ? (Date.parse(v1.at)-Date.parse(bill.at))/864e5 : 0;
  const afterDays = v1 && v2 ? (Date.parse(v2.at)-Date.parse(v1.at))/864e5 : 0;
  const before = bill && !refOnly && v1 && beforeDays>0 && v1.total>=bill.total ? (v1.total-bill.total)*mf/beforeDays : null;
  const afterRate = v1 && v2 && afterDays>0 && v2.total>=v1.total ? (v2.total-v1.total)*mf/afterDays : null;
  const reduction = before!=null && before>0 && afterRate!=null ? (before-afterRate)/before*100 : null;
  const day=(offset:number)=>bill?new Date(Date.parse(bill.at)+offset*864e5).toLocaleDateString('en-GB',{day:'numeric',month:'short',timeZone:'Asia/Karachi'}):'—';
  const cards = [
    { t: refOnly ? 'Last bill · reference' : 'Last bill reading', v: bill ? k(bill.total, 0) : '—', s: bill ? dt(bill.at) + (refOnly ? ` · ${refWhy}` : '') : 'No bill PDF on file', c: 'k1' + (refOnly ? ' ref' : '') },
    { t: '1st visit total', v: v1 ? k(v1.total, 2) : '—', s: v1 ? dt(v1.at) + (v1 === current ? ' · this visit' : '') : 'Pending', c: 'k2' },
    { t: 'Units consumed', v: k(units), s: (start === v1 ? 'kWh 1st → 2nd visit' : units != null ? 'kWh since bill' : refOnly ? 'Needs 2 visits (bill is reference)' : 'Needs a visit') + (mf !== 1 && units != null ? ` · MF ${mf}` : ''), c: 'k3' },
    { t: 'Time elapsed', v: hours != null ? `${k(hours / 24, 1)} d` : '—', s: hours != null ? `${k(hours, 0)} hours` : '', c: 'k4' },
    { t: '2nd visit total', v: v2 ? k(v2.total, 2) : '—', s: v2 ? dt(v2.at) + (v2 === current ? ' · this visit' : '') : 'Pending', c: 'k5' },
    { t: 'Forecast bill', v: forecast != null ? k(forecast) : '—', s: forecast != null ? 'kWh / 30 days' + (crit ? ` · criterion ${k(crit)}` : '') : refOnly ? 'Needs 2 visits — bill is reference only' : 'Needs bill PDF + visit', c: 'k6' + (forecast != null && crit != null && forecast > crit * 1.1 ? ' hot' : '') },
    {t:'Post-visit consumption',v:reduction==null?'Pending':(reduction>0?'↓ ':'↑ ')+k(Math.abs(reduction),1)+'%',s:before!=null&&afterRate!=null?k(before,1)+' → '+k(afterRate,1)+' kWh/day · '+(reduction!=null&&reduction>0?'Reduced; verify rectification':'Review required'):'Requires bill and two visits',c:'k3'},
    {t:'Suggested 1st visit',v:day(1)+' – '+day(7),s:v1&&after[0]?'Completed':bill&&Date.now()>Date.parse(bill.at)+7*864e5?'Overdue':'First week · estimated',c:'k2'},
    {t:'Suggested 2nd visit',v:day(23)+' – '+day(29),s:after[1]?'Completed':bill&&Date.now()>Date.parse(bill.at)+29*864e5?'Overdue':'Last week · estimated 30-day cycle',c:'k5'},
  ];
  const bars = [...history.map(h => ({ l: mon(h.month), v: h.kwh, f: false })), ...(forecast != null ? [{ l: 'Forecast', v: forecast, f: true }] : [])];
  const max = Math.max(1, ...bars.map(b => b.v), crit ?? 0);
  return <section className="rf-kpi-wrap">
    <span className="rf-lbl">Billing forecast</span>
    <div className="rf-kpis">{cards.map(c => <div key={c.t} className={'rf-kpi ' + c.c}><i>{c.t}</i><b>{c.v}</b><small>{c.s}</small></div>)}</div>
    {bars.length > 0 && <div className="rf-chart">
      <div className="rf-chart-head"><b>Last 3 months vs forecast</b>{change != null && <span className={change > 10 ? 'bad' : 'ok'}>{change >= 0 ? '+' : ''}{nf(change, 0)}% vs 3-month avg</span>}</div>
      <div className="rf-bars">{bars.map(b => <div key={b.l} className={'rf-bar' + (b.f ? ' f' : '')}>
        <span className="rf-bar-v">{nf(b.v, 0)}</span>
        <div className="rf-bar-col"><div style={{ height: `${Math.max(4, b.v / max * 100)}%` }} /></div>
        <span className="rf-bar-l">{b.l}</span></div>)}
        {crit != null && <div className="rf-crit" style={{ bottom: `calc(22px + ${crit / max} * (100% - 44px))` }}><span>Criterion {nf(crit, 0)}</span></div>}
      </div>
    </div>}
  </section>;
}
