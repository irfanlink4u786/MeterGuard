import { useEffect, useMemo, useState } from 'react';
import { Camera, CheckCircle2, LocateFixed, MapPin, RotateCcw } from 'lucide-react';
import { evaluate, VERDICT_INFO, RULES } from '../../../shared/verdict';
import { db, loadSites, invalidateSites, must, DESIGNATIONS, type Me, type SiteStatus } from '../lib/api';
import { compressImage, day, dt, fromLocalInput, getPosition, nf, pkr, toLocalInput, useAsync } from '../lib/util';
import { ErrorBox, Loading, Stat, VerdictBadge, useToast } from '../components/ui';
import { LineChart } from '../components/charts';

type Kind = 'peak' | 'off_peak' | 'total';
const KINDS: { kind: Kind; label: string }[] = [
  { kind: 'peak', label: 'Peak register (5–10 pm)' }, { kind: 'off_peak', label: 'Off-peak register' }, { kind: 'total', label: 'Total register' },
];
const STATUS = [
  { v: 'unknown', label: 'Not checked' }, { v: 'disconnected', label: 'No owner connection found' },
  { v: 'suspected', label: 'Owner connection suspected' }, { v: 'connected', label: 'Owner connection found (live)' },
];

export default function Reading({ code, me, go }: { code?: string; me: Me; go: (to: string) => void }) {
  const sites = useAsync(() => loadSites(), []);
  const [query, setQuery] = useState(code ?? '');
  const site = sites.data?.find(s => s.site_code === (code ?? '').trim()) ?? null;
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !sites.data) return [];
    return sites.data.filter(s => s.site_code.toLowerCase().startsWith(q) || (s.site_name ?? '').toLowerCase().includes(q)).slice(0, 8);
  }, [query, sites.data]);

  if (sites.loading && !sites.data) return <Loading text="Loading your sites…" />;
  if (sites.error) return <ErrorBox error={sites.error} retry={sites.reload} />;
  if (!site) {
    return (
      <div className="card grid" style={{ gap: 12, maxWidth: 680 }}>
        <h2>Which site are you at?</h2>
        <input className="big" inputMode="numeric" autoFocus placeholder="Type Site ID" value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && matches[0]) go('reading/' + matches[0].site_code); }} />
        {matches.map(s => (
          <button key={s.id} className="btn" style={{ justifyContent: 'space-between' }} onClick={() => go('reading/' + s.site_code)}>
            <span><b>{s.site_code}</b> <span className="muted">{s.grid ?? ''} · {s.sub_region ?? ''}</span></span><VerdictBadge v={s.verdict} />
          </button>))}
        {query && !matches.length && <div className="muted">No site {query} in your sub-region. Check the ID or ask your RM to add it.</div>}
        <div className="muted small">{nf(sites.data?.length)} sites in your scope.</div>
      </div>
    );
  }
  return <ReadingForm key={site.id} site={site} me={me} go={go} />;
}

function ReadingForm({ site, me, go }: { site: SiteStatus; me: Me; go: (to: string) => void }) {
  const toast = useToast();
  const shared = me.username === 'meter' || (me.role === 'field' && !me.designation); // shared logins must say who is on site
  const [who, setWho] = useState(() => { try { return JSON.parse(localStorage.getItem('mg-submitter') ?? '{}'); } catch { return {}; } });
  const canBackdate = me.role === 'admin';
  const [when, setWhen] = useState(toLocalInput());
  const [peak, setPeak] = useState(''), [off, setOff] = useState(''), [total, setTotal] = useState('');
  const [photos, setPhotos] = useState<Partial<Record<Kind, { blob: Blob; url: string }>>>({});
  const [theft, setTheft] = useState<'' | 'yes' | 'no'>(''), [status, setStatus] = useState('unknown'), [notes, setNotes] = useState('');
  const [gps, setGps] = useState<GeolocationPosition | null | 'pending'>('pending');
  const [busy, setBusy] = useState(''), [err, setErr] = useState(''), [rechecked, setRechecked] = useState(false);
  const [done, setDone] = useState<{ site: SiteStatus; bills: { billing_month: string; billed_kwh: number }[] } | null>(null);

  const locate = () => { setGps('pending'); getPosition().then(setGps); };
  useEffect(locate, []);

  const t = total === '' ? null : Number(total);
  const lastTotal = site.latest_total ?? site.r0_total;
  const lower = t !== null && lastTotal !== null && t < lastTotal;
  const preview = useMemo(() => t === null || lower ? null : evaluate({
    hqMonthlyKwh: site.hq_kwh, rmsKwhPerHour: site.rms_kwh_per_hour, multiplier: site.multiplier,
    r0At: site.r0_at, r0Total: site.r0_total, nextReadingAt: site.next_reading_date, billedLastKwh: site.last_billed_kwh,
    prevR0At: site.prev_r0_at, prevR0Total: site.prev_r0_total,
    previousAt: site.latest_at, previousTotal: site.latest_total, latestAt: canBackdate ? fromLocalInput(when) : new Date().toISOString(), latestTotal: t,
  }), [t, lower, site, when, canBackdate]);

  async function pick(kind: Kind, file?: File) {
    if (!file) return;
    try { const blob = await compressImage(file); setPhotos(p => ({ ...p, [kind]: { blob, url: URL.createObjectURL(blob) } })); }
    catch (e) { toast(e instanceof Error ? e.message : String(e), true); }
  }

  async function submit() {
    setErr('');
    const p = Number(peak), o = Number(off);
    if ([peak, off, total].some(v => v === '' || !Number.isFinite(Number(v)) || Number(v) < 0)) return setErr('Enter peak, off-peak and total register readings.');
    if (lower) return setErr(`Total ${nf(t)} is lower than the previous ${nf(lastTotal)}. If the meter was replaced, report it to the administrator.`);
    if (KINDS.some(k => !photos[k.kind])) return setErr('Take all three photographs: peak, off-peak and total register.');
    if (!theft) return setErr('Answer the CP theft question.');
    if (preview?.verdict === 'CHECK_READING' && !rechecked) return setErr('The total looks wrong (impossible consumption). Re-check the display and tick the confirmation.');
    if (shared && (!who.name?.trim() || !/^03\d{9}$/.test(String(who.mobile ?? '').replace(/\D/g, '')) || !who.designation)) return setErr('Enter your name, designation and mobile number (03XXXXXXXXX).');
    const readingAt = canBackdate ? fromLocalInput(when) : new Date().toISOString();
    const visitId = crypto.randomUUID().slice(0, 8);
    const folder = `${site.site_code.replace(/[^a-zA-Z0-9_-]/g, '_')}/${readingAt.slice(0, 10)}_${visitId}`;
    const uploaded: string[] = [];
    try {
      setBusy('Uploading photos…');
      const paths: Record<string, string> = {};
      for (const k of KINDS) {
        const path = `${folder}/${k.kind}.jpg`;
        const { error } = await db.storage.from('meter-evidence').upload(path, photos[k.kind]!.blob, { contentType: 'image/jpeg', upsert: false });
        if (error) throw new Error(`${k.label} photo: ${error.message}`);
        uploaded.push(path); paths[k.kind] = path;
      }
      setBusy('Saving reading…');
      const pos = gps && gps !== 'pending' ? gps.coords : null;
      if (shared) localStorage.setItem('mg-submitter', JSON.stringify(who));
      await must(db.from('meter_readings').insert({
        site_id: site.id, reading_at: readingAt, peak: p, off_peak: o, total_register: t,
        photo_path: paths.total, peak_photo_path: paths.peak, off_peak_photo_path: paths.off_peak, total_photo_path: paths.total,
        connection_status: status, cp_theft_observed: theft === 'yes', notes: notes.trim() || null,
        ...(shared ? { submitter_name: who.name.trim(), submitter_mobile: String(who.mobile).replace(/\D/g, ''), submitter_designation: who.designation } : {}),
        gps_lat: pos?.latitude ?? null, gps_lng: pos?.longitude ?? null, gps_accuracy_m: pos ? Math.round(pos.accuracy) : null,
      }));
      setBusy('Calculating verdict…');
      invalidateSites();
      const detail = await must(db.http<{ site: SiteStatus; bills: { billing_month: string; billed_kwh: number }[] }>(`/api/analysis/site/${encodeURIComponent(site.site_code)}`));
      setDone(detail);
      toast('Reading saved');
    } catch (e) {
      if (uploaded.length) await db.storage.from('meter-evidence').remove(uploaded);
      setErr(e instanceof Error ? e.message : String(e));
    } finally { setBusy(''); }
  }

  if (done) return <ReadingResult site={done.site} bills={done.bills} go={go} />;
  const hqH = site.hq_kwh ? site.hq_kwh / RULES.hoursPerMonth : null;

  return (
    <div className="grid" style={{ gap: 12, maxWidth: 820 }}>
      <div className="card">
        <div className="card-head">
          <div><h2>Site {site.site_code}</h2><div className="muted small">{[site.grid, site.sub_region, site.disco].filter(Boolean).join(' · ')}</div></div>
          <div className="row"><VerdictBadge v={site.verdict} /><button className="btn sm" onClick={() => go('reading')}>Change site</button></div>
        </div>
        <div className="grid g4 g2 keep">
          <Stat label="HQ criteria" value={nf(site.hq_kwh)} sub={`${nf(hqH, 2)} kWh/h`} />
          <Stat label="RMS load" value={site.rms_kwh_per_hour ? nf(site.rms_kwh_per_hour, 2) : '—'} sub="kWh/h telecom + BB" />
          <Stat label="Bill reading (R0)" value={site.r0_total === null ? '—' : nf(site.r0_total)} sub={site.r0_at ? day(site.r0_at) : 'No bill loaded'} />
          <Stat label="Last field reading" value={site.latest_total === null ? '—' : nf(site.latest_total)} sub={site.latest_at ? dt(site.latest_at) : 'None this cycle'} />
        </div>
      </div>

      <div className="card grid" style={{ gap: 14 }}>
        <div className="row">
          <h2>Meter readings</h2><span className="spacer" />
          <span className={`badge ${gps === 'pending' ? 't-muted' : gps ? 't-ok' : 't-warn'}`}>
            <MapPin size={13} />{gps === 'pending' ? 'Locating…' : gps ? `GPS ±${Math.round(gps.coords.accuracy)} m` : 'No GPS'}
          </span>
          {gps === null && <button className="btn sm" onClick={locate}><LocateFixed size={14} />Retry</button>}
        </div>
        {canBackdate
          ? <label className="f">Reading date & time (PKT)<input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} /></label>
          : <div className="muted small">Reading time is recorded automatically when you submit ({dt(new Date().toISOString())} PKT).</div>}
        <div className="grid g3">
          <label className="f">Peak (kWh)<input className="big" inputMode="decimal" value={peak} onChange={e => setPeak(e.target.value)} /></label>
          <label className="f">Off-peak (kWh)<input className="big" inputMode="decimal" value={off} onChange={e => setOff(e.target.value)} /></label>
          <label className="f">Total (kWh)<input className="big" inputMode="decimal" value={total} onChange={e => setTotal(e.target.value)} />
            {lower && <small style={{ color: 'var(--bad)' }}>Lower than previous {nf(lastTotal)}</small>}
            {!lower && peak && off && total && Math.abs(Number(peak) + Number(off) - Number(total)) > 1 && <small>Peak + off-peak = {nf(Number(peak) + Number(off), 2)} (differs from total; check the display)</small>}
          </label>
        </div>

        <div>
          <div className="small" style={{ fontWeight: 600, marginBottom: 6 }}>Photographs (all three required)</div>
          <div className="photo-grid">
            {KINDS.map(k => (
              <label key={k.kind} className={`photo-slot ${photos[k.kind] ? 'done' : ''}`}>
                {photos[k.kind] ? <><img src={photos[k.kind]!.url} alt={k.label} /><span className="tag">{k.label.split(' ')[0]} ✓</span></> : <><Camera size={24} />{k.label}</>}
                <input type="file" accept="image/*" capture="environment" hidden onChange={e => pick(k.kind, e.target.files?.[0])} />
              </label>))}
          </div>
        </div>

        <div className="grid g2">
          <div className="f" style={{ fontSize: 12, fontWeight: 600 }}>Did you observe CP theft (owner using Zong CP supply)?
            <div className="yn" style={{ marginTop: 5 }}>
              <button type="button" className={`yes ${theft === 'yes' ? 'on' : ''}`} onClick={() => setTheft('yes')}>Yes</button>
              <button type="button" className={`no ${theft === 'no' ? 'on' : ''}`} onClick={() => setTheft('no')}>No</button>
            </div>
          </div>
          <label className="f">Owner connection status<select value={status} onChange={e => setStatus(e.target.value)}>{STATUS.map(s => <option key={s.v} value={s.v}>{s.label}</option>)}</select></label>
        </div>
        <label className="f">Remarks<small>e.g. AC running in owner portion, meter seal broken, DISCO line man visited</small><textarea value={notes} onChange={e => setNotes(e.target.value)} /></label>

        {shared && <div className="grid g3">
          <label className="f">Your name<input value={who.name ?? ''} onChange={e => setWho({ ...who, name: e.target.value })} /></label>
          <label className="f">Designation<select value={who.designation ?? ''} onChange={e => setWho({ ...who, designation: e.target.value })}><option value="">Select…</option>{DESIGNATIONS.map(d => <option key={d}>{d}</option>)}</select></label>
          <label className="f">Mobile<input inputMode="tel" placeholder="03XXXXXXXXX" value={who.mobile ?? ''} onChange={e => setWho({ ...who, mobile: e.target.value })} /></label>
        </div>}

        {preview && <div className={`callout t-${VERDICT_INFO[preview.verdict].tone}`}>
          <div className="row"><b>Preview if saved:</b><VerdictBadge v={preview.verdict} /></div>
          <div className="small" style={{ marginTop: 6 }}>
            Actual {nf(preview.actualPerHour, 2)} kWh/h vs HQ {nf(preview.hqPerHour, 2)} · RMS {nf(preview.rmsPerHour, 2)} kWh/h
            {preview.projectedKwh !== null && <> · projected bill <b>{nf(preview.projectedKwh)} kWh</b> ({preview.projectedBand})</>}
          </div>
        </div>}
        {preview?.verdict === 'CHECK_READING' && <label className="row small" style={{ color: 'var(--warn)', fontWeight: 600 }}>
          <input type="checkbox" checked={rechecked} onChange={e => setRechecked(e.target.checked)} />I re-checked the meter display and the total is correct
        </label>}
        {err && <div className="err">{err}</div>}
        <button className="btn primary block" disabled={!!busy} onClick={submit}>{busy || 'Submit reading'}</button>
      </div>
    </div>
  );
}

export function ReadingResult({ site, bills, go }: { site: SiteStatus; bills: { billing_month: string; billed_kwh: number }[]; go: (to: string) => void }) {
  const info = VERDICT_INFO[site.verdict];
  const last3 = bills.slice(-3);
  return (
    <div className="grid" style={{ gap: 12, maxWidth: 820 }}>
      <div className={`callout t-${info.tone}`}>
        <div className="row"><CheckCircle2 size={20} /><h2>Reading saved · Site {site.site_code}</h2><span className="spacer" /><VerdictBadge v={site.verdict} /></div>
        <p style={{ margin: '8px 0 0' }}>{info.action}</p>
      </div>
      <div className="card">
        <h3>Running bill</h3>
        <div className="grid g4 g2 keep">
          <Stat label="Actual" value={`${nf(site.actualPerHour, 2)}`} sub="kWh per hour" />
          <Stat label="HQ" value={nf(site.hqPerHour, 2)} sub="kWh per hour" />
          <Stat label="RMS" value={nf(site.rmsPerHour, 2)} sub="kWh per hour" />
          <Stat label="Projected bill" value={nf(site.projectedKwh)} sub={site.projectedBand ?? '—'} />
        </div>
        {site.avoidableKwhIfFixedNow !== null && site.avoidableKwhIfFixedNow > 0 &&
          <div className="callout t-bad" style={{ marginTop: 10 }}>Fixing the owner load now avoids about <b>{nf(site.avoidableKwhIfFixedNow)} kWh</b> ({pkr(site.avoidablePkrIfFixedNow)}) {site.avoidableBasis === 'month' ? 'per month' : 'on this bill'}. Call security now.</div>}
      </div>
      <div className="card">
        <h3>Last three bills</h3>
        {last3.length ? <LineChart points={last3.map(b => ({ label: b.billing_month.slice(0, 7), value: b.billed_kwh }))} refValue={site.hq_kwh} refLabel="HQ" height={200} /> : <div className="empty">No billing history for this site</div>}
      </div>
      <div className="row">
        <button className="btn" onClick={() => go('site/' + site.site_code)}>Open site details</button>
        {(site.verdict === 'THEFT_SUSPECT' || site.verdict === 'METER_FAULT') && <button className="btn danger" onClick={() => go('cases/' + site.site_code)}>Open a case</button>}
        {site.verdict === 'CRITERIA_REVISION' && <button className="btn" onClick={() => go('criteria/' + site.site_code)}>Request criteria revision</button>}
        <span className="spacer" />
        <button className="btn primary" onClick={() => { go('reading'); }}><RotateCcw size={16} />Next site</button>
      </div>
    </div>
  );
}
