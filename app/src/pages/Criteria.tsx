import { useMemo, useState } from 'react';
import { Check, Paperclip, X } from 'lucide-react';
import { RULES } from '../../../shared/verdict';
import { CRITERIA_REASONS, db, invalidateSites, loadSites, must, type Me } from '../lib/api';
import { compressImage, day, nf, useAsync } from '../lib/util';
import { DataTable, Drawer, ErrorBox, FileLink, Loading, Tone, useToast } from '../components/ui';

interface Rev { id: string; site_code: string; requested_by_name: string | null; requested_at: string; current_kwh: number | null; proposed_kwh: number; reason: string; reason_detail: string | null; l1_kw: number | null; l2_kw: number | null; l3_kw: number | null; rms_kwh_per_hour: number | null; battery_ah: number | null; charging_coefficient: number | null; equipment: string | null; omo_details: string | null; evidence_paths: string[]; status: string; approved_kwh: number | null; decided_by_name: string | null; decided_at: string | null; decision_note: string | null }

export default function Criteria({ me, initialSite }: { me: Me; initialSite?: string }) {
  const revs = useAsync(() => must(db.from('criteria_revisions').select('*').order('requested_at', { ascending: false }).limit(2000)) as Promise<Rev[]>, []);
  const [view, setView] = useState<Rev | null>(null);
  const [status, setStatus] = useState('Pending');
  const list = (revs.data ?? []).filter(r => status === 'All' || r.status === status);
  return (
    <>
      <div className="callout t-info">Use this when the telecom load itself has grown (MIMO, TDD 5G, Li-ion battery, traffic) and the RMS load is above the HQ criteria. The administrator's approval locks the new HQ criteria; the old value is archived.</div>
      {me.role !== 'viewer' && <RequestForm initialSite={initialSite} onSaved={revs.reload} />}
      <div className="card">
        <div className="card-head"><h3>Requests</h3><div className="seg">{['Pending', 'Approved', 'Rejected', 'All'].map(s => <button key={s} className={s === status ? 'on' : ''} onClick={() => setStatus(s)}>{s}</button>)}</div></div>
        {revs.loading && !revs.data ? <Loading /> : revs.error ? <ErrorBox error={revs.error} /> :
          <DataTable rows={list} onRow={setView} cols={[
            { key: 'site_code', label: 'Site' }, { key: 'reason', label: 'Reason' },
            { key: 'current_kwh', label: 'Current', num: true, render: r => nf(r.current_kwh) },
            { key: 'proposed_kwh', label: 'Proposed', num: true, render: r => nf(r.proposed_kwh) },
            { key: 'chg', label: 'Change', num: true, value: r => r.current_kwh ? r.proposed_kwh / r.current_kwh : null, render: r => r.current_kwh ? `+${nf((r.proposed_kwh / r.current_kwh - 1) * 100, 1)}%` : '—' },
            { key: 'requested_by_name', label: 'Requested by', hideSm: true }, { key: 'requested_at', label: 'Date', render: r => day(r.requested_at) },
            { key: 'status', label: 'Status', render: r => <Tone tone={r.status === 'Approved' ? 'ok' : r.status === 'Rejected' ? 'bad' : 'info'}>{r.status}{r.approved_kwh ? ` · ${nf(r.approved_kwh)}` : ''}</Tone> },
          ]} />}
      </div>
      {view && <Decision rev={view} me={me} onClose={() => setView(null)} onDone={() => { setView(null); revs.reload(); invalidateSites(); }} />}
    </>
  );
}

function RequestForm({ initialSite, onSaved }: { initialSite?: string; onSaved: () => void }) {
  const toast = useToast();
  const sites = useAsync(() => loadSites(), []);
  const [code, setCode] = useState(initialSite ?? '');
  const site = useMemo(() => sites.data?.find(s => s.site_code === code.trim()), [sites.data, code]);
  const [f, setF] = useState<Record<string, string>>({ reason: 'TDD 5G' });
  const [files, setFiles] = useState<File[]>([]), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const n = (k: string) => f[k] === undefined || f[k] === '' ? null : Number(f[k]);
  const phaseKw = (n('l1_kw') ?? 0) + (n('l2_kw') ?? 0) + (n('l3_kw') ?? 0);
  const suggested = phaseKw > 0 ? phaseKw * RULES.hoursPerMonth : site?.rmsPerHour ? site.rmsPerHour * RULES.hoursPerMonth : null;

  async function submit() {
    setErr('');
    if (!site) return setErr('Enter a site in your scope.');
    if (!(Number(f.proposed_kwh) > 0)) return setErr('Enter the proposed monthly kWh.');
    if (phaseKw <= 0) return setErr('Enter the measured L1, L2 and L3 load (kW).');
    if (!files.length) return setErr('Attach at least one photo (clamp meter, RMS / CSU screen or equipment).');
    setBusy(true);
    try {
      const { data: u } = await db.auth.getUser();
      const id = crypto.randomUUID(), paths: string[] = [];
      for (const file of files) {
        const path = `${u.user!.id}/${site.site_code}/criteria-${id.slice(0, 8)}/${crypto.randomUUID().slice(0, 8)}.jpg`;
        const up = await db.storage.from('mg-investigation-evidence').upload(path, await compressImage(file), { contentType: 'image/jpeg' });
        if (up.error) throw new Error(up.error.message);
        paths.push(path);
      }
      await must(db.from('criteria_revisions').insert({
        id, site_code: site.site_code, current_kwh: site.hq_kwh, proposed_kwh: Number(f.proposed_kwh), reason: f.reason, reason_detail: f.reason_detail || null,
        l1_kw: n('l1_kw'), l2_kw: n('l2_kw'), l3_kw: n('l3_kw'), rms_kwh_per_hour: site.rmsPerHour, battery_ah: n('battery_ah'), charging_coefficient: n('charging_coefficient'),
        equipment: f.equipment || null, omo_details: f.omo_details || null, evidence_paths: paths,
      }));
      toast('Criteria revision request submitted'); setF({ reason: f.reason }); setFiles([]); onSaved();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }

  return (
    <div className="card grid" style={{ gap: 12 }}>
      <h3>New criteria revision request</h3>
      <div className="grid g4">
        <label className="f">Site ID<input value={code} onChange={e => setCode(e.target.value)} inputMode="numeric" />{code && <small>{site ? `HQ ${nf(site.hq_kwh)} kWh · RMS ${nf(site.rmsPerHour, 2)} kWh/h · actual ${nf(site.actualPerHour, 2)} kWh/h` : 'Not in your scope'}</small>}</label>
        <label className="f">Reason<select value={f.reason} onChange={set('reason')}>{CRITERIA_REASONS.map(r => <option key={r}>{r}</option>)}</select></label>
        <label className="f">Proposed monthly kWh<input inputMode="decimal" value={f.proposed_kwh ?? ''} onChange={set('proposed_kwh')} />{suggested && <small>Measured load × 720 h = {nf(suggested)} kWh <a href="#" onClick={e => { e.preventDefault(); setF({ ...f, proposed_kwh: String(Math.round(suggested)) }); }}>use</a></small>}</label>
        <label className="f">Details<input value={f.reason_detail ?? ''} onChange={set('reason_detail')} placeholder="e.g. 64T64R AAU added on 12 Nov" /></label>
        <label className="f">L1 load (kW)<input inputMode="decimal" value={f.l1_kw ?? ''} onChange={set('l1_kw')} /></label>
        <label className="f">L2 load (kW)<input inputMode="decimal" value={f.l2_kw ?? ''} onChange={set('l2_kw')} /></label>
        <label className="f">L3 load (kW)<input inputMode="decimal" value={f.l3_kw ?? ''} onChange={set('l3_kw')} /></label>
        <label className="f">Battery capacity (Ah)<input inputMode="decimal" value={f.battery_ah ?? ''} onChange={set('battery_ah')} /></label>
        <label className="f">Charging coefficient<input inputMode="decimal" value={f.charging_coefficient ?? ''} onChange={set('charging_coefficient')} placeholder="e.g. 0.15" /></label>
        <label className="f">Equipment<input value={f.equipment ?? ''} onChange={set('equipment')} placeholder="BBU, RRUs, AAU, rectifier modules" /></label>
        <label className="f">OMO details<input value={f.omo_details ?? ''} onChange={set('omo_details')} placeholder="Operator, phase loads, CSU screen, backup" /></label>
        <label className="f">Evidence photos<label className="btn"><Paperclip size={15} />{files.length ? `${files.length} photo(s)` : 'Attach'}<input type="file" accept="image/*" multiple hidden onChange={e => setFiles(Array.from(e.target.files ?? []))} /></label></label>
      </div>
      {err && <div className="err">{err}</div>}
      <div><button className="btn primary" disabled={busy} onClick={submit}>{busy ? 'Submitting…' : 'Submit request'}</button></div>
    </div>
  );
}

function Decision({ rev: r, me, onClose, onDone }: { rev: Rev; me: Me; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [kwh, setKwh] = useState(String(r.proposed_kwh)), [note, setNote] = useState(''), [busy, setBusy] = useState(false);
  async function decide(approve: boolean) {
    setBusy(true);
    const { error } = await db.http(`/api/criteria/${r.id}/decide`, { body: { approve, approved_kwh: Number(kwh), note } });
    setBusy(false);
    if (error) return toast(error.message, true);
    toast(approve ? `Criteria locked at ${nf(Number(kwh))} kWh` : 'Request rejected'); onDone();
  }
  return (
    <Drawer title={`Criteria revision · site ${r.site_code}`} onClose={onClose}>
      <div className="calc">
        <div>Reason: <b>{r.reason}</b> {r.reason_detail ? `— ${r.reason_detail}` : ''}</div>
        <div>Current HQ: <b>{nf(r.current_kwh)} kWh</b> → proposed <b>{nf(r.proposed_kwh)} kWh</b></div>
        <div>Phase load: L1 {nf(r.l1_kw, 2)} · L2 {nf(r.l2_kw, 2)} · L3 {nf(r.l3_kw, 2)} kW = <b>{nf((r.l1_kw ?? 0) + (r.l2_kw ?? 0) + (r.l3_kw ?? 0), 2)} kW</b> ({nf(((r.l1_kw ?? 0) + (r.l2_kw ?? 0) + (r.l3_kw ?? 0)) * RULES.hoursPerMonth)} kWh/month)</div>
        <div>RMS at request: {nf(r.rms_kwh_per_hour, 2)} kWh/h ({nf((r.rms_kwh_per_hour ?? 0) * RULES.hoursPerMonth)} kWh/month)</div>
        <div>Battery: {nf(r.battery_ah)} Ah · charging coefficient {r.charging_coefficient ?? '—'}</div>
        <div>Equipment: {r.equipment ?? '—'}</div><div>OMO: {r.omo_details ?? '—'}</div>
        <div>Requested by {r.requested_by_name ?? '—'} on {day(r.requested_at)}</div>
      </div>
      <div className="thumbs">{(r.evidence_paths ?? []).map((p, i) => <FileLink key={p} bucket="mg-investigation-evidence" path={p} label={`Photo ${i + 1}`} />)}</div>
      {r.status !== 'Pending' ? <div className={`callout t-${r.status === 'Approved' ? 'ok' : 'bad'}`}>{r.status}{r.approved_kwh ? ` at ${nf(r.approved_kwh)} kWh` : ''} by {r.decided_by_name ?? '—'} on {day(r.decided_at)}. {r.decision_note}</div>
        : me.role === 'admin' ? <>
          <label className="f">Approved monthly kWh<input inputMode="decimal" value={kwh} onChange={e => setKwh(e.target.value)} /></label>
          <label className="f">Note<input value={note} onChange={e => setNote(e.target.value)} /></label>
          <div className="row"><button className="btn primary" disabled={busy} onClick={() => decide(true)}><Check size={16} />Approve and lock</button><button className="btn danger" disabled={busy} onClick={() => decide(false)}><X size={16} />Reject</button></div>
        </> : <div className="muted">Awaiting administrator decision.</div>}
    </Drawer>
  );
}
