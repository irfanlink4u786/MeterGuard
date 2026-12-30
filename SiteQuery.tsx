import { useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Download, ExternalLink, FileText, Search } from 'lucide-react';
import { readBillPdf } from './billPdf';
import BillVerification from './BillVerification';

type Site = { id: string; site_code: string; site_name: string | null; grid: string | null; sub_region: string | null; cluster_owner: string | null; monthly_limit: number | null; disco: string | null; revenue_category: string | null; priority: string | null };
type Account = { disco: string | null; consumer_id: string | null; reference_no: string | null; source: string | null };
type Cycle = { billing_month: string; reading_date: string | null; issuance_date: string | null; baseline_total: number | null; baseline_peak: number | null; baseline_offpeak: number | null; multiplier: number | null; last_billed_kwh: number | null; bill_pdf_path: string | null };
type Rca = {bill_month:string;rca_category:string|null;rca_reason:string|null;rca_status:string|null;sub_region:string|null};
type Reading = { connection_status: string; cp_theft_observed: boolean|null; supervisor_name: string|null; reading_at: string; total_register: number | null; peak: number | null; off_peak: number | null; submitter_name: string | null };
type MonthRow = { month: string; hq: number | null; criteria: number | null; amount: number | null; billKwh: number | null; mdi: number | null; billRs: number | null; payment: number | null; status: string | null };

const START = '2026-01';
const fmt = (n: number | null | undefined, d = 0) => n == null || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString('en-PK', { maximumFractionDigits: d });
const monthLabel = (m: string) => new Date(m + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'short', year: '2-digit' });
const dateLabel = (d: string | null) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
function monthsFrom(start: string, end: string) {
  const out: string[] = []; let [y, m] = start.split('-').map(Number); const [ey, em] = end.split('-').map(Number);
  while (y < ey || (y === ey && m <= em)) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } }
  return out;
}

export default function SiteQuery({ client, region }: { client: SupabaseClient; region: string }) {
  const [q, setQ] = useState('');
  const [matches, setMatches] = useState<Site[]>([]);
  const [site, setSite] = useState<Site | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [rows, setRows] = useState<MonthRow[]>([]);
  const rowsRef = useRef<MonthRow[]>([]); rowsRef.current = rows;
  const [cycles, setCycles] = useState<Cycle[]>([]);
  const [rca,setRca]=useState<Rca[]>([]);const [rcaError,setRcaError]=useState('');
  const [readings, setReadings] = useState<Reading[]>([]);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [dlUrl, setDlUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [histNote, setHistNote] = useState('');
  const [historyNeeded,setHistoryNeeded]=useState(false),[historyReading,setHistoryReading]=useState(false);
  const [err, setErr] = useState('');

  // Site search (RLS limits it to the signed-in user's regions).
  useEffect(() => {
    const term = q.trim(); if (term.length < 2) { setMatches([]); return; }
    let alive = true;
    const t = setTimeout(async () => {
      const { data } = await client.from('meter_sites').select('id,site_code,site_name,grid,sub_region,cluster_owner,monthly_limit,disco,revenue_category,priority')
        .or(`site_code.ilike.${term.replace(/[%,()]/g, '')}%,site_name.ilike.%${term.replace(/[%,()]/g, '')}%`).order('site_code').limit(12);
      const candidates=(data as Site[]) ?? [];
      if(!candidates.length){if(alive)setMatches([]);return;}
      const allowed=await client.from('mg_site_db').select('site_id').in('site_id',candidates.map(x=>x.site_code));
      if(alive){const ids=new Set((allowed.data??[]).map(x=>String(x.site_id)));setMatches(allowed.error?[]:candidates.filter(x=>ids.has(x.site_code)));if(allowed.error)setErr('Unable to verify CMPAK site scope.');else if(!candidates.some(x=>ids.has(x.site_code)))setErr('Site outside CMPAK billing scope.');else setErr('');}
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [q, client]);

  async function fillHistory(s: Site, url: string, billMonth: string) {
    setHistoryReading(true);
    try {
      setHistNote('Reading the monthly history printed on the bill…');
      const blob = await (await fetch(url)).blob();
      const bill = await readBillPdf(new File([blob], 'bill.pdf', { type: 'application/pdf' }));
      const hist = bill.history ?? [];
      if (!hist.length) { setHistNote(''); return; }
      await client.from('meter_bill_history_lines').upsert(hist.map(h => ({ site_id: s.id, month: h.month + '-01', kwh: h.kwh, mdi: h.mdi, bill_amount: h.bill, payment: h.payment, from_bill_month: billMonth, updated_at: new Date().toISOString() })), { onConflict: 'site_id,month' });
      setRows(rs => rs.map(r => { const h = hist.find(x => x.month === r.month); return h ? { ...r, billKwh: h.kwh, mdi: h.mdi, billRs: h.bill, payment: h.payment } : r; }));
      const have = new Set(rowsRef.current.map(r => r.month)), extra = hist.filter(h => !have.has(h.month));
      if (extra.length) setRows(rs => [...rs, ...extra.map(h => ({ month: h.month, hq: null, criteria: null, amount: null, billKwh: h.kwh, mdi: h.mdi, billRs: h.bill, payment: h.payment, status: null }))].sort((a, b) => b.month.localeCompare(a.month)));
      setHistoryNeeded(false);setHistNote(`${hist.length} months read from the bill and saved.`);
    } catch { setHistNote('Could not read bill history. Please retry.'); } finally {setHistoryReading(false);}
  }

  async function open(s: Site) {
    setSite(null);setRows([]);setAccounts([]);setCycles([]);setReadings([]);setRca([]);setRcaError('');
    const allowed=await client.from('mg_site_db').select('site_id').eq('site_id',s.site_code).maybeSingle();
    if(allowed.error||!allowed.data){setMatches([]);setErr(allowed.error?'Unable to verify CMPAK site scope.':'Site outside CMPAK billing scope.');return;}
    setSite(s); setMatches([]); setQ(s.site_code); setErr(''); setBusy(true); setPdfUrl(null); setDlUrl(null); setHistNote('');setHistoryNeeded(false);
    try {
      const from = START + '-01';
      const [acc, hq, master, cp, lines, cyc, rd, rc] = await Promise.all([
        client.from('meter_site_accounts').select('disco,consumer_id,reference_no,source').eq('site_id', s.id),
        client.from('mg_hq_billing_history').select('billing_month,billed_kwh,hq_criteria_kwh,billing_status').eq('site_id', s.site_code).gte('billing_month', from),
        client.from('mg_master_billing_consumption').select('billing_month,billed_kwh,bill_amount').eq('site_id', s.site_code).gte('billing_month', from),
        client.from('cp_billing_history').select('billed_month,total_units').eq('site_id', s.site_code).gte('billed_month', from),
        client.from('meter_bill_history_lines').select('month,kwh,mdi,bill_amount,payment').eq('site_id', s.id).order('month'),
        client.from('meter_billing_cycles').select('billing_month,reading_date,issuance_date,baseline_total,baseline_peak,baseline_offpeak,multiplier,last_billed_kwh,bill_pdf_path').eq('site_id', s.id).order('billing_month', { ascending: false }).limit(12),
        client.from('meter_readings').select('reading_at,total_register,peak,off_peak,submitter_name,connection_status,cp_theft_observed,supervisor_name').eq('site_id', s.id).order('reading_at', { ascending: false }).limit(500),
        client.from('mg_master_high_bills').select('bill_month,rca_category,rca_reason,rca_status,sub_region').eq('site_id',s.site_code).order('bill_month',{ascending:false}),
      ]);
      setAccounts((acc.data as Account[]) ?? []);
      const byMonth = new Map<string, MonthRow>();
      const row = (m: string) => { const k = m.slice(0, 7); let r = byMonth.get(k); if (!r) { r = { month: k, hq: null, criteria: null, amount: null, billKwh: null, mdi: null, billRs: null, payment: null, status: null }; byMonth.set(k, r); } return r; };
      for (const x of (cp.data ?? []) as { billed_month: string; total_units: number }[]) row(x.billed_month).hq = Number(x.total_units);
      for (const x of (master.data ?? []) as { billing_month: string; billed_kwh: number; bill_amount: number | null }[]) { const r = row(x.billing_month); r.hq = Number(x.billed_kwh); if (x.bill_amount != null) r.amount = Number(x.bill_amount); }
      for (const x of (hq.data ?? []) as { billing_month: string; billed_kwh: number; hq_criteria_kwh: number | null; billing_status: string | null }[]) { const r = row(x.billing_month); r.hq = Number(x.billed_kwh); r.criteria = x.hq_criteria_kwh == null ? null : Number(x.hq_criteria_kwh); r.status = x.billing_status; }
      for (const x of (lines.data ?? []) as { month: string; kwh: number | null; mdi: number | null; bill_amount: number | null; payment: number | null }[]) { const r = row(x.month); r.billKwh = x.kwh; r.mdi = x.mdi; r.billRs = x.bill_amount; r.payment = x.payment; }
      const now = new Date().toISOString().slice(0, 7);
      const first = [START, ...byMonth.keys()].sort()[0];
      setRows(monthsFrom(first, now).map(m => byMonth.get(m) ?? { month: m, hq: null, criteria: null, amount: null, billKwh: null, mdi: null, billRs: null, payment: null, status: null }).reverse());
      const cs = (cyc.data as Cycle[]) ?? []; setCycles(cs);
      setReadings((rd.data as Reading[]) ?? []);setRca((rc.data as Rca[])??[]);if(rc.error)setRcaError(rc.error.message);if(rd.error)setErr(rd.error.message);
      const latest = cs.find(c => c.bill_pdf_path);
      if (latest?.bill_pdf_path) {
        const name = `Bill_${s.site_code}_${latest.billing_month.slice(0, 7)}.pdf`;
        const [v, d] = await Promise.all([client.storage.from('meter-bills').createSignedUrl(latest.bill_pdf_path, 1800), client.storage.from('meter-bills').createSignedUrl(latest.bill_pdf_path, 1800, { download: name })]);
        setPdfUrl(v.data?.signedUrl ?? null); setDlUrl(d.data?.signedUrl ?? null);
        // Bills uploaded before the history reader existed: read the 12-month history from the PDF once and save it.
        setHistoryNeeded(!(lines.data ?? []).length && !!v.data?.signedUrl);
      }
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }

  const limit = site?.monthly_limit ?? null;
  const ytd = useMemo(() => rows.filter(r => r.month >= START && r.hq != null), [rows]);
  const total = ytd.reduce((a, r) => a + (r.hq ?? 0), 0);
  const avg = ytd.length ? total / ytd.length : null;
  const above = ytd.filter(r => { const c = r.criteria ?? limit; return c != null && c > 0 && (r.hq ?? 0) > c * 1.1; }).length;
  const peak = Math.max(1, ...rows.map(r => Math.max(r.hq ?? 0, r.billKwh ?? 0, r.criteria ?? limit ?? 0)));
  const latestBill = cycles.find(c => c.bill_pdf_path) ?? cycles[0];

  const ordered=cycles.filter(c=>c.reading_date&&c.baseline_total!=null ).sort((a,b)=>Date.parse(a.reading_date!)-Date.parse(b.reading_date!));
  const comparisons=ordered.map((base,i)=>{
    const next=ordered[i+1];const start=Date.parse(base.reading_date!);const end=next?Date.parse(next.reading_date!):Infinity;
    const visits=readings.filter(r=>r.total_register!=null&&Date.parse(r.reading_at)>start&&Date.parse(r.reading_at)<end).sort((a,b)=>Date.parse(a.reading_at)-Date.parse(b.reading_at));
    const first=visits[0],second=visits[1],mf=Number(base.multiplier)||1;
    const rate=(a:number,b:number,days:number)=>days>0&&b>=a?(b-a)*mf/days:null;
    const before=first?rate(Number(base.baseline_total),Number(first.total_register),(Date.parse(first.reading_at)-start)/864e5):null;
    const after=first&&second?rate(Number(first.total_register),Number(second.total_register),(Date.parse(second.reading_at)-Date.parse(first.reading_at))/864e5):null;
    const latest=second??first; const forecast=latest?rate(Number(base.baseline_total),Number(latest.total_register),(Date.parse(latest.reading_at)-start)/864e5):null;
    const units=forecast==null?null:forecast*30;const actual=next?.last_billed_kwh??null;
    const reduction=before!=null&&before>0&&after!=null?(before-after)/before*100:null;
    const confirmed=first?.connection_status==='connected'&&second?.connection_status==='disconnected'&&second.cp_theft_observed===false&&reduction!=null&&reduction>0;
    return {base,next,first,second,before,after,reduction,units,actual,confirmed};
  }).reverse();
  return <section className="mg-site-query">
    <div className="mg-sq-search">
      <Search size={18} />
      <input value={q} onChange={e => {setQ(e.target.value);setSite(null);setErr('');setMatches([]);}} placeholder={`Search site ID or name · ${region}`} autoFocus />
      {matches.length > 0 && <ul className="mg-sq-matches">{matches.map(m => <li key={m.id}><button type="button" onClick={() => open(m)}><strong>{m.site_code}</strong> {m.site_name ?? ''} <span>{m.sub_region} · {m.grid ?? ''}</span></button></li>)}</ul>}
    </div>
    {err && <p className="mg-sq-err">{err}</p>}
    {!site && <p className="mg-sq-hint">Search a site to see its billing history from January 2026, the latest DISCO bill and the monthly history printed on that bill.</p>}
    {site && <>
      <div className="mg-sq-head">
        <div><h3>{site.site_code} <small>{site.site_name}</small></h3>
          <p>{site.sub_region} · Grid {site.grid ?? '—'} · {site.cluster_owner ?? '—'}{site.revenue_category ? ' · ' + site.revenue_category : ''}</p></div>
        <div className="mg-sq-acc">{accounts.length ? accounts.map((a, i) => <span key={i}><b>{a.disco ?? site.disco ?? 'DISCO'}</b> Consumer {a.consumer_id ?? '—'} · Ref {a.reference_no ?? '—'}</span>) : <span>No DISCO account linked yet</span>}</div>
      </div>
      <div className="mg-sq-kpis">
        <div><span>Billed Jan–now</span><strong>{fmt(total)} kWh</strong><em>{ytd.length} months</em></div>
        <div><span>Monthly average</span><strong>{fmt(avg)} kWh</strong><em>Criteria {fmt(limit)} kWh</em></div>
        <div className={above ? 'bad' : ''}><span>Months above criteria +10%</span><strong>{above}</strong><em>of {ytd.length}</em></div>
        <div><span>Latest bill</span><strong>{latestBill ? monthLabel(latestBill.billing_month.slice(0, 7)) : '—'}</strong><em>Total reading {fmt(latestBill?.baseline_total, 2)}</em></div>
        <div><span>Latest field reading</span><strong>{fmt(readings[0]?.total_register, 2)}</strong><em>{dateLabel(readings[0]?.reading_at ?? null)}</em></div>
      </div>
      {!busy&&<div className="mg-sq-card"><h4>Regional RCA · {site.sub_region}</h4>{rcaError?<p>RCA unavailable: {rcaError}</p>:rca.length===0?<p>No regional high-billing RCA record found.</p>:<div className="mg-sq-table"><table><thead><tr><th>Month</th><th>Category</th><th>RCA reason</th><th>Status</th></tr></thead><tbody>{rca.map((x,i)=><tr key={i}><td>{x.bill_month}</td><td>{x.rca_category??'—'}</td><td>{x.rca_reason?.trim()||'Not submitted'}</td><td>{x.rca_status||'Pending'}</td></tr>)}</tbody></table></div>}</div>}
      {!busy&&<BillVerification key={site.id} client={client} cycles={cycles}/>}
      {!busy&&<div className="mg-sq-card"><h4>Visit effectiveness &amp; historical forecast</h4><p className="mg-sq-note">Reconstructed 30-day forecasts from one or two saved visits in each original bill cycle. Not a stored forecast snapshot.</p>{comparisons.length===0?<p>No eligible bill cycle.</p>:comparisons.map(x=><div key={x.base.billing_month} style={{marginBottom:16}}><h4>{monthLabel(x.base.billing_month.slice(0,7))}</h4><div className="mg-sq-kpis"><div><span>Before / after first visit</span><strong>{fmt(x.before,1)} / {fmt(x.after,1)}</strong><em>kWh/day · reduction {fmt(x.reduction,1)}%</em></div><div><span>Forecast / next bill</span><strong>{fmt(x.units)} / {fmt(x.actual)}</strong><em>kWh · variance {fmt(x.units!=null&&x.actual!=null?x.actual-x.units:null)}</em></div><div><span>Rectification verification</span><strong>{x.confirmed?'Confirmed':'Not confirmed'}</strong><em>{x.confirmed?'Field team appreciation · responsible supervisor requires verification':'Requires documented connection removal and reduced consumption'}</em></div></div></div>)}</div>}
      {busy ? <p className="mg-sq-hint">Loading site…</p> : <div className="mg-sq-grid">
        <div className="mg-sq-card">
          <h4>Monthly billing history</h4>
          <p className="mg-sq-note">Billed units and amount per month: from the billing records, else read from the bill history table printed on the latest DISCO bill PDF.{histNote && <b> {histNote}</b>}{historyNeeded&&pdfUrl&&site&&<button type="button" className="photo-btn" disabled={historyReading} onClick={()=>{const latest=cycles.find(x=>x.bill_pdf_path);if(latest)void fillHistory(site,pdfUrl,latest.billing_month)}}>{historyReading?'Reading…':'Read history from PDF'}</button>}</p>
          <div className="mg-sq-table"><table><thead><tr><th>Month</th><th>Bill kWh</th><th>Bill amount (Rs)</th><th>Criteria kWh</th><th>vs criteria</th><th>MDI</th><th className="mg-sq-barcol"></th></tr></thead>
            <tbody>{rows.map(r => { const c = r.criteria ?? limit; const kwh = r.hq ?? r.billKwh, amt = r.amount ?? r.payment ?? r.billRs; const pct = c && kwh != null ? (kwh / c - 1) * 100 : null; return <tr key={r.month} className={r.month < START ? 'old' : ''}>
              <td>{monthLabel(r.month)}</td><td><b>{fmt(kwh)}</b></td><td>{fmt(amt)}</td><td>{fmt(c)}</td>
              <td className={pct != null && pct > 10 ? 'bad' : pct != null ? 'ok' : ''}>{pct == null ? '—' : (pct > 0 ? '+' : '') + pct.toFixed(0) + '%'}</td>
              <td>{fmt(r.mdi, 1)}</td>
              <td className="mg-sq-barcol"><div className="mg-sq-bar"><i style={{ width: `${((kwh ?? 0) / peak) * 100}%` }} className={pct != null && pct > 10 ? 'bad' : ''} />{c ? <s style={{ left: `${(c / peak) * 100}%` }} /> : null}</div></td>
            </tr>; })}</tbody></table></div>
          {readings.length > 0 && <><h4 style={{ marginTop: 18 }}>Complete field visit history ({readings.length})</h4>
            <div className="mg-sq-table"><table><thead><tr><th>Date</th><th>Total</th><th>Peak</th><th>Off-peak</th><th>By</th><th>Connection</th><th>CP theft</th><th>Supervisor</th></tr></thead>
              <tbody>{readings.map((x, i) => <tr key={i}><td>{new Date(x.reading_at).toLocaleString('en-GB',{timeZone:'Asia/Karachi'})}</td><td><b>{fmt(x.total_register, 2)}</b></td><td>{fmt(x.peak, 2)}</td><td>{fmt(x.off_peak, 2)}</td><td>{x.submitter_name ?? '—'}</td><td>{x.connection_status??'—'}</td><td>{x.cp_theft_observed==null?'—':x.cp_theft_observed?'Yes':'No'}</td><td>{x.supervisor_name??'—'}</td></tr>)}</tbody></table></div></>}
        </div>
        <div className="mg-sq-card mg-sq-pdf">
          <h4><FileText size={16} /> Latest DISCO bill {latestBill ? '· ' + monthLabel(latestBill.billing_month.slice(0, 7)) : ''}</h4>
          {latestBill && <p className="mg-sq-note">Read {dateLabel(latestBill.reading_date)} · Issued {dateLabel(latestBill.issuance_date)} · Off-peak {fmt(latestBill.baseline_offpeak, 2)} · Peak {fmt(latestBill.baseline_peak, 2)} · MF {fmt(latestBill.multiplier, 2)} · Units {fmt(latestBill.last_billed_kwh)}</p>}
          {pdfUrl ? <><div className="mg-sq-pdfbtns"><a className="photo-btn" href={pdfUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} /> Open full screen</a>{dlUrl && <a className="photo-btn" href={dlUrl}><Download size={14} /> Download PDF</a>}</div><iframe title="Latest bill" src={pdfUrl} loading="lazy" /></>
            : <p className="mg-sq-hint">No bill PDF uploaded for this site yet. Upload it in DISCO Bills & Visit Plan.</p>}
        </div>
      </div>}
    </>}
  </section>;
}
