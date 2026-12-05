import { useEffect, useMemo, useState } from 'react';
import { Download, Plus } from 'lucide-react';
import { RULES } from '../../../shared/verdict';
import { CASE_STATUSES, CASE_TYPES, db, invalidateSites, loadSites, must, type Me, type SiteStatus } from '../lib/api';
import { day, downloadCsv, nf, pkr, useAsync } from '../lib/util';
import { DataTable, Drawer, ErrorBox, Kpi, Loading, Tone, VerdictBadge, useToast } from '../components/ui';

interface Case { id?: string; site_id: string; grid: string; case_type: string; status: string; owner_name: string; due_date: string | null; investigation_findings: string; corrective_action: string; evidence_reference: string; latest_followup_at: string | null; latest_followup_notes: string; consumption_normalized: boolean; bill_settled: boolean; bill_settlement_reference: string; created_by?: string; updated_at?: string }

const suggestType = (s: SiteStatus) => s.verdict === 'THEFT_SUSPECT' ? 'CP theft' : s.verdict === 'METER_FAULT' ? 'CP meter faulty' : s.discoExcessFlag ? 'Excessive DISCO billing' : s.verdict === 'CRITERIA_REVISION' ? 'HQ criteria revision' : 'Other investigation';
const TEMPLATES: Record<string, string> = {
  'CP theft': 'Security supervisor to visit with GTL, photograph the owner connection, disconnect it, call the owner to the police station and obtain a written apology / undertaking. Re-read the meter after 48 h.',
  'CP meter faulty': 'Lodge meter replacement with the DISCO SDO, keep photos of the dead/stuck display, and dispute any average (estimated) bill until replacement.',
  'Excessive DISCO billing': 'Submit meter photographs and the reading history to the DISCO revenue office and request a units adjustment (credit) on the next bill.',
  'HQ criteria revision': 'Measure L1/L2/L3 load, capture RMS screen and equipment list, then submit a criteria revision request.',
};

export default function Cases({ me, go, initialSite }: { me: Me; go: (to: string) => void; initialSite?: string }) {
  const toast = useToast();
  const cases = useAsync(() => must(db.from('mg_case_action_register').select('*').order('updated_at', { ascending: false }).limit(5000)) as Promise<Case[]>, []);
  const sites = useAsync(() => loadSites(), []);
  const [edit, setEdit] = useState<Case | null>(null);
  const [type, setType] = useState(''), [status, setStatus] = useState('open');
  const byCode = useMemo(() => new Map((sites.data ?? []).map(s => [s.site_code, s])), [sites.data]);
  const canEdit = me.role === 'admin' || me.role === 'rm';

  const blank = (s: SiteStatus | undefined, code: string): Case => ({
    site_id: code, grid: s?.grid ?? '', case_type: s ? suggestType(s) : 'CP theft', status: 'Open', owner_name: s?.ms_gtl ?? s?.cluster_owner ?? '', due_date: null,
    investigation_findings: s ? `${s.verdictLabel}: actual ${nf(s.actualPerHour, 2)} kWh/h vs HQ ${nf(s.hqPerHour, 2)} and RMS ${nf(s.rmsPerHour, 2)} kWh/h; projected ${nf(s.projectedKwh)} kWh.` : '',
    corrective_action: s ? TEMPLATES[suggestType(s)] ?? '' : '', evidence_reference: '', latest_followup_at: null, latest_followup_notes: '',
    consumption_normalized: false, bill_settled: false, bill_settlement_reference: '',
  });
  useEffect(() => {
    if (!initialSite || !cases.data || !sites.data) return;
    const existing = cases.data.find(c => c.site_id === initialSite);
    setEdit(existing ?? blank(byCode.get(initialSite), initialSite));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSite, cases.data, sites.data]);

  const open = (cases.data ?? []).filter(c => !c.status.startsWith('Closed'));
  const openSites = new Set((cases.data ?? []).map(c => c.site_id));
  const suggested = (sites.data ?? []).filter(s => !openSites.has(s.site_code) && (s.verdict === 'THEFT_SUSPECT' || s.verdict === 'METER_FAULT' || s.discoExcessFlag))
    .sort((a, b) => (b.avoidablePkrIfFixedNow ?? 0) - (a.avoidablePkrIfFixedNow ?? 0));
  const list = (cases.data ?? []).filter(c => (!type || c.case_type === type) && (status === 'all' || (status === 'open' ? !c.status.startsWith('Closed') : c.status === status)));
  const overdue = open.filter(c => c.due_date && c.due_date < new Date().toISOString().slice(0, 10)).length;

  async function save(c: Case) {
    try {
      const { id, created_by: _c, updated_at: _u, ...payload } = c;
      if (id) await must(db.from('mg_case_action_register').update(payload).eq('id', id));
      else await must(db.from('mg_case_action_register').insert(payload));
      toast('Case saved'); setEdit(null); cases.reload(); invalidateSites();
      if (initialSite) go('cases');
    } catch (e) { toast(e instanceof Error ? e.message : String(e), true); }
  }

  if ((cases.loading && !cases.data) || (sites.loading && !sites.data)) return <Loading />;
  if (cases.error) return <ErrorBox error={cases.error} retry={cases.reload} />;
  return (
    <>
      <div className="kpis">
        <Kpi color="red" label="Open cases" value={nf(open.length)} sub={`${nf(overdue)} past due date`} />
        {CASE_TYPES.slice(0, 4).map((t, i) => <Kpi key={t} color={['orange', 'purple', 'blue', 'teal'][i]} label={t} value={nf(open.filter(c => c.case_type === t).length)} sub="open" onClick={() => setType(t)} />)}
        <Kpi color="green" label="Closed – bill verified" value={nf((cases.data ?? []).filter(c => c.status === 'Closed - Bill Verified').length)} sub="Bill normalised and settled" />
      </div>

      {canEdit && suggested.length > 0 && <div className="card">
        <div className="card-head"><h3>Suggested from field data · {nf(suggested.length)} sites without a case</h3></div>
        <DataTable rows={suggested} max={50} cols={[
          { key: 'site_code', label: 'Site' }, { key: 'grid', label: 'Grid' },
          { key: 'verdict', label: 'Finding', render: s => s.discoExcessFlag && s.verdict === 'NORMAL' ? <Tone tone="warn">DISCO excess {nf(s.discoExcessKwh)} kWh</Tone> : <VerdictBadge v={s.verdict} /> },
          { key: 'avoidablePkrIfFixedNow', label: 'At stake', num: true, render: s => pkr(s.avoidablePkrIfFixedNow ?? (s.discoExcessKwh ?? 0) * RULES.pkrPerKwh) },
          { key: 'x', label: '', render: s => <button className="btn sm primary" onClick={() => setEdit(blank(s, s.site_code))}><Plus size={14} />Open case</button> },
        ]} />
      </div>}

      <div className="card">
        <div className="card-head">
          <h3>Case register</h3>
          <div className="filters">
            <select value={type} onChange={e => setType(e.target.value)}><option value="">All types</option>{CASE_TYPES.map(t => <option key={t}>{t}</option>)}</select>
            <select value={status} onChange={e => setStatus(e.target.value)}><option value="open">Open (all stages)</option><option value="all">All</option>{CASE_STATUSES.map(s => <option key={s}>{s}</option>)}</select>
            <button className="btn" onClick={() => downloadCsv('MeterGuard_Cases.csv', ['Site', 'Grid', 'Type', 'Status', 'Owner', 'Due', 'Findings', 'Corrective action', 'Evidence', 'Follow-up date', 'Follow-up notes', 'Consumption normalised', 'Bill settled', 'Settlement ref', 'Updated'],
              list.map(c => [c.site_id, c.grid, c.case_type, c.status, c.owner_name, c.due_date, c.investigation_findings, c.corrective_action, c.evidence_reference, c.latest_followup_at, c.latest_followup_notes, c.consumption_normalized ? 'Yes' : 'No', c.bill_settled ? 'Yes' : 'No', c.bill_settlement_reference, c.updated_at]))}><Download size={15} />Export</button>
            {canEdit && <button className="btn primary" onClick={() => setEdit(blank(undefined, ''))}><Plus size={15} />New case</button>}
          </div>
        </div>
        <DataTable rows={list} onRow={c => canEdit ? setEdit(c) : go('site/' + c.site_id)} cols={[
          { key: 'site_id', label: 'Site' }, { key: 'grid', label: 'Grid', hideSm: true }, { key: 'case_type', label: 'Type' },
          { key: 'status', label: 'Status', render: c => <Tone tone={c.status.startsWith('Closed') ? 'ok' : c.status.startsWith('Resolved') ? 'info' : 'warn'}>{c.status}</Tone> },
          { key: 'owner_name', label: 'Owner' },
          { key: 'due_date', label: 'Due', render: c => c.due_date ? <span style={{ color: c.due_date < new Date().toISOString().slice(0, 10) && !c.status.startsWith('Closed') ? 'var(--bad)' : undefined }}>{day(c.due_date)}</span> : '—' },
          { key: 'verdict', label: 'Live verdict', hideSm: true, render: c => byCode.get(c.site_id) ? <VerdictBadge v={byCode.get(c.site_id)!.verdict} /> : '—' },
          { key: 'updated_at', label: 'Updated', hideSm: true, render: c => day(c.updated_at) },
        ]} />
      </div>
      {edit && <CaseEditor c={edit} me={me} site={byCode.get(edit.site_id)} onClose={() => { setEdit(null); if (initialSite) go('cases'); }} onSave={save} />}
    </>
  );
}

function CaseEditor({ c: initial, site, onClose, onSave }: { c: Case; me: Me; site?: SiteStatus; onClose: () => void; onSave: (c: Case) => void }) {
  const [c, setC] = useState(initial);
  const set = <K extends keyof Case>(k: K, v: Case[K]) => setC({ ...c, [k]: v });
  const closing = c.status === 'Closed - Bill Verified';
  const closeOk = c.consumption_normalized && c.bill_settled && c.bill_settlement_reference.trim() && c.evidence_reference.trim();
  return (
    <Drawer title={c.id ? `Case · site ${c.site_id}` : 'New case'} onClose={onClose}>
      {site && <div className="callout t-muted small">Live: <VerdictBadge v={site.verdict} /> actual {nf(site.actualPerHour, 2)} kWh/h · HQ {nf(site.hqPerHour, 2)} · RMS {nf(site.rmsPerHour, 2)} · projected {nf(site.projectedKwh)} kWh</div>}
      <div className="grid g2">
        <label className="f">Site ID<input value={c.site_id} disabled={!!c.id} onChange={e => set('site_id', e.target.value.trim())} /></label>
        <label className="f">Grid<input value={c.grid} onChange={e => set('grid', e.target.value)} /></label>
        <label className="f">Case type<select value={c.case_type} onChange={e => setC({ ...c, case_type: e.target.value, corrective_action: c.corrective_action || TEMPLATES[e.target.value] || '' })}>{CASE_TYPES.map(t => <option key={t}>{t}</option>)}</select></label>
        <label className="f">Status<select value={c.status} onChange={e => set('status', e.target.value)}>{CASE_STATUSES.map(s => <option key={s}>{s}</option>)}</select></label>
        <label className="f">Owner (accountable)<input value={c.owner_name} onChange={e => set('owner_name', e.target.value)} /></label>
        <label className="f">Due date<input type="date" value={c.due_date ?? ''} onChange={e => set('due_date', e.target.value || null)} /></label>
      </div>
      <label className="f">Investigation findings<textarea value={c.investigation_findings} onChange={e => set('investigation_findings', e.target.value)} /></label>
      <label className="f">Corrective action<small>e.g. owner connection removed, police station, written apology, DISCO complaint no.</small><textarea value={c.corrective_action} onChange={e => set('corrective_action', e.target.value)} /></label>
      <label className="f">Evidence reference<small>Photo dates, FIR / complaint no., DISCO letter</small><input value={c.evidence_reference} onChange={e => set('evidence_reference', e.target.value)} /></label>
      <div className="grid g2">
        <label className="f">Latest follow-up<input type="date" value={c.latest_followup_at ?? ''} onChange={e => set('latest_followup_at', e.target.value || null)} /></label>
        <label className="f">Follow-up notes<input value={c.latest_followup_notes} onChange={e => set('latest_followup_notes', e.target.value)} /></label>
      </div>
      <div className="card grid" style={{ gap: 8 }}>
        <b className="small">Closure (all required for “Closed – Bill Verified”)</b>
        <label className="row small"><input type="checkbox" checked={c.consumption_normalized} onChange={e => set('consumption_normalized', e.target.checked)} />Consumption back within criteria (confirmed by readings)</label>
        <label className="row small"><input type="checkbox" checked={c.bill_settled} onChange={e => set('bill_settled', e.target.checked)} />Bill corrected / settled</label>
        <label className="f">Bill settlement reference (credit note, adjusted bill)<input value={c.bill_settlement_reference} onChange={e => set('bill_settlement_reference', e.target.value)} /></label>
      </div>
      {closing && !closeOk && <div className="err">To close: tick both checks and fill the evidence and settlement references.</div>}
      <button className="btn primary" disabled={!c.site_id || !c.owner_name.trim() || (closing && !closeOk)} onClick={() => onSave(c)}>Save case</button>
    </Drawer>
  );
}
