import Masters from './Masters';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AlertTriangle, ArrowLeft, ArrowRight, Repeat, ShieldCheck, TrendingUp, Trophy } from 'lucide-react';
import { useHighBill, monthLabel, kpiCard as card, type Finding, type SiteMonth } from './HighBill';

type Region = { key: string; short: string; color: string };
type HB = ReturnType<typeof useHighBill>;
const nf = (v: number | null | undefined, d = 0) => v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-PK', { maximumFractionDigits: d, minimumFractionDigits: d });
const pct = (v: number | null) => v == null || !Number.isFinite(v) ? '—' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
const prevOf = (m: string) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7); };

/** Loads one sub-region with the same rules as its Overview page and hands the result up. */
function Loader({ client, region, onData }: { client: SupabaseClient; region: string; onData: (r: string, hb: HB) => void }) {
  const hb = useHighBill(client, region);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (!hb.loading) onData(region, hb); }, [hb.loading, hb.bills, hb.findings, hb.visits, hb.crit]);
  return null;
}

type Row = SiteMonth & { region: string; month: string; f?: Finding; repeat: number; visited: boolean; hq?: string };
type Sum = { hqHigh: number; hqMonth: string; r: Region; month: string; sites: number; billed: number; billedBoth: number; last: number; change: number | null; high: number; excess: number; rca: number; actual: number; highBilling: number; visited: number; noBill: number; rows: Row[]; repeaters: Row[]; ups: Row[] };

function summarise(r: Region, hb: HB): Sum | null {
  const L = hb.latest; if (!L) return null;
  const P = prevOf(L), P2 = prevOf(P);
  const now = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 7);
  const rows = hb.siteMonth(L), flaggedP = new Set(hb.siteMonth(P).filter(x => x.flagged).map(x => x.id)), flaggedP2 = new Set(hb.siteMonth(P2).filter(x => x.flagged).map(x => x.id));
  const fmap = new Map(hb.findings.filter(f => f.billing_month.slice(0, 7) === L).map(f => [f.site_id, f]));
  const visitedIds = new Set(hb.visits.filter(v => new Date(Date.parse(v.reading_at) + 5 * 3600e3).toISOString().slice(0, 7) === now).map(v => v.site_id));
  const both = rows.filter(x => x.last != null);
  const billed = both.reduce((a, x) => a + x.kwh, 0), last = both.reduce((a, x) => a + (x.last ?? 0), 0);
  const all: Row[] = rows.map(x => ({ ...x, region: r.key, month: L, f: fmap.get(x.id), repeat: (x.flagged ? 1 : 0) + (flaggedP.has(x.id) ? 1 : 0) + (flaggedP2.has(x.id) ? 1 : 0), visited: visitedIds.has(hb.uuid.get(x.id) ?? ''), hq: hb.hqCat.get(x.id)?.cat }));
  const high = all.filter(x => x.flagged);
  const hqRows = [...hb.hqCat.values()];
  return {
    hqHigh: hqRows.filter(x => x.cat === 'High Billing Site').length, hqMonth: hqRows[0]?.month ?? '',
    r, month: L, sites: rows.length, billed: rows.reduce((a, x) => a + x.kwh, 0), billedBoth: billed, last, change: last ? (billed - last) / last * 100 : null,
    high: high.length, excess: high.reduce((a, x) => a + x.excess, 0), rca: high.filter(x => x.f?.sub_category).length,
    actual: high.filter(x => x.f?.category === 'As per Actual').length, highBilling: high.filter(x => x.f?.category === 'High Billing').length,
    visited: high.filter(x => x.visited).length, noBill: Math.max(0, hb.bills.size - rows.length), rows: high,
    repeaters: high.filter(x => x.repeat === 3),
    ups: all.filter(x => x.last != null && x.last > 0 && x.kwh - x.last >= 1000),
  };
}

export default function Overall({ client, regions, onBack, onOpen }: { client: SupabaseClient; regions: readonly Region[]; onBack: () => void; onOpen: (region: string) => void }) {
  const [centralPage,setCentralPage]=useState<'overview'|'rms'|'project'>('overview');
  const [data, setData] = useState<Record<string, HB>>({});
  const [acts, setActs] = useState<{ sub_region: string | null; action_type: string; surveillance_status: string; saving_kwh_month: number | null }[]>([]);
  useEffect(() => { void client.from('mg_master_action_impact').select('sub_region,action_type,surveillance_status,saving_kwh_month').limit(10000).then(({ data: d }) => setActs((d ?? []) as typeof acts)); }, [client]);
  const onData = useCallback((r: string, hb: HB) => setData(d => ({ ...d, [r]: hb })), []);
  const sums = useMemo(() => regions.map(r => data[r.key] ? summarise(r, data[r.key]) : null), [regions, data]);
  const done = sums.filter((s): s is Sum => !!s), loading = regions.length - Object.keys(data).length;
  const tot = done.reduce((a, s) => ({ sites: a.sites + s.sites, billed: a.billed + s.billed, last: a.last + s.last, high: a.high + s.high, excess: a.excess + s.excess, rca: a.rca + s.rca, visited: a.visited + s.visited }), { sites: 0, billed: 0, last: 0, high: 0, excess: 0, rca: 0, visited: 0 });
  const billedBoth = done.reduce((a, s) => a + s.billedBoth, 0);
  const change = tot.last ? (billedBoth - tot.last) / tot.last * 100 : null;
  const worst = done.flatMap(s => s.rows).sort((a, b) => b.excess - a.excess).slice(0, 20);
  const repeaters = done.flatMap(s => s.repeaters).sort((a, b) => b.excess - a.excess).slice(0, 10);
  const ups = done.flatMap(s => s.ups).sort((a, b) => (b.kwh - (b.last ?? 0)) - (a.kwh - (a.last ?? 0))).slice(0, 10);
  const short = (k: string) => regions.find(r => r.key === k)?.short ?? k;
  const months = [...new Set(done.map(s => s.month))].sort();

  return <div className="shell"><aside className="sidebar" style={{overflowY:'auto'}}><div className="brand">METER GUARD</div><div className="mg-nav-group">Central navigation</div>{([["overview","Overview"],["rms","RMS Working Uploader"],["project","Project"]] as const).map(([key,label])=><button key={key} type="button" className={centralPage===key?'nav active':'nav'} onClick={()=>setCentralPage(key)}>{label}</button>)}<div className="mg-nav-group">Sub-regions</div>{regions.map(r=><button key={r.key} className="nav" onClick={()=>onOpen(r.key)}>{r.short} · {r.key}</button>)}<button className="nav" onClick={onBack}><ArrowLeft size={16}/> Sub-region selection</button><div className="side-bottom"><button className="nav" onClick={()=>client.auth.signOut()}>Sign out</button></div></aside><div className="main"><div className="content"><div className="mg-overall">
    {regions.map(r => <Loader key={r.key} client={client} region={r.key} onData={onData} />)}
    <header className="mg-overall-head" style={{minHeight:160,padding:'24px 28px',background:'linear-gradient(90deg,#022d25 0%,rgba(3,53,47,.98) 42%,rgba(3,53,47,.55) 72%,rgba(2,38,42,.12) 100%),url(/brand/zte-technician.jpg) right center/auto 150% no-repeat,#03352f',justifyContent:'flex-start',gap:24,flexWrap:'wrap',color:'#fff'}}>
      <button type="button" onClick={onBack}><ArrowLeft size={16} /> Sub-regions</button>
      <div><small>MS VENDOR · METER GUARD</small><h1>{centralPage==="project"?"Central Project":centralPage==="rms"?"RMS Working Uploader":"Central Overview"}</h1><p>Latest bills of every sub-region{months.length ? ` (${months.map(monthLabel).join(' / ')})` : ''} against criteria +10%.{loading > 0 ? ` Loading ${loading} sub-region${loading > 1 ? 's' : ''}…` : ''}</p></div>
    </header>

    <div hidden={centralPage!=="rms"}><Masters client={client} region="Central-1" centralUpload /></div>
    {centralPage==="project"&&<div className="hb"><h3 className="mg-overall-h">Priority Project — Claim vs Actual Verification</h3><p className="hb-note">Reported project baseline. Claims are not verified closures or confirmed savings. Site-level evidence integration is pending.</p><div className="hb-kpis">{card('Reported cases','1,106','Initial project baseline','info')}{card('Claimed closed','982','Reported only','neutral')}{card('Reported open','124','Pending actions','bad')}{card('Verified closures','—','Evidence integration pending','neutral')}</div><h3 className="mg-overall-h">Region-wise reported progress</h3><div className="hb-table"><table><thead><tr><th>Sub-region</th><th>Theft total / open / closed</th><th>Meter faulty total / open / closed</th><th>Criteria revision total / open / closed</th><th>Claimed progress</th><th>Verified progress</th></tr></thead><tbody>{[[1,23,2,57,28,110,3],[2,29,9,28,5,112,0],[3,31,20,19,9,252,10],[4,24,0,31,2,63,3],[5,84,1,14,3,89,4],[6,37,9,33,14,70,2]].map(([r,a,b,c,d,e,f])=>{const p=100*(a+c+e-b-d-f)/(a+c+e);return <tr key={r}><td>Central-{r}</td><td>{a} / {b} / {a-b}</td><td>{c} / {d} / {c-d}</td><td>{e} / {f} / {e-f}</td><td style={{background:p>=95?'#dcfce7':p>=85?'#fef3c7':'#fee2e2',color:'#173b32',fontWeight:700}}>{p.toFixed(1)}%</td><td>—</td></tr>})}<tr className="mg-overall-total"><td>Central</td><td>228 / 41 / 187</td><td>182 / 61 / 121</td><td>696 / 22 / 674</td><td>88.8%</td><td>—</td></tr></tbody></table></div></div>}
    <div className="hb" hidden={centralPage!=="overview"}>
      <div className="hb-kpis">
        {card('Billed consumption', nf(tot.billed) + ' kWh', `${nf(tot.sites)} sites billed`, 'info')}
        {card('Change vs last month', pct(change), 'same sites, both months', change != null && change > 0 ? 'bad' : 'ok', <TrendingUp size={15} />)}
        {card('High bills flagged', nf(tot.high), `${tot.sites ? (tot.high / tot.sites * 100).toFixed(1) : '—'}% of billed sites`, 'bad', <AlertTriangle size={15} />)}
        {card('Excess units', nf(tot.excess) + ' kWh', 'above criteria on flagged sites', 'bad')}
        {card('RCA given', `${nf(tot.rca)} / ${nf(tot.high)}`, `${tot.high ? Math.round(tot.rca / tot.high * 100) : 0}% of high bills`, tot.rca === tot.high ? 'ok' : 'neutral')}
        {card('Visited this month', `${nf(tot.visited)} / ${nf(tot.high)}`, 'high-bill sites with a field reading', tot.visited === tot.high ? 'ok' : 'neutral')}
      </div>

      <h3 className="mg-overall-h">Sub-regional summary</h3>
      <div className="hb-table"><table><thead><tr><th>Sub-region</th><th>Bill month</th><th>Sites billed</th><th>Billed kWh</th><th>vs last month</th><th>High bills</th><th>HQ high billing</th><th>Excess kWh</th><th>RCA given</th><th>As per Actual</th><th>High Billing</th><th>Visited</th><th>Repeat high (3 months)</th><th /></tr></thead>
        <tbody>{regions.map((r, i) => { const s = sums[i]; return <tr key={r.key}>
          <td><b style={{ color: r.color }}>{r.short}</b> <small>{r.key}</small></td>
          {s ? <><td>{monthLabel(s.month)}</td><td>{nf(s.sites)}{s.noBill ? <small>{nf(s.noBill)} without this bill</small> : null}</td><td>{nf(s.billed)}</td>
            <td className={s.change != null && s.change > 0 ? 'bad' : 'ok'}>{pct(s.change)}</td><td className="bad"><b>{nf(s.high)}</b><small>{s.sites ? (s.high / s.sites * 100).toFixed(1) + '%' : ''}</small></td><td>{nf(s.hqHigh)}<small>{s.hqMonth ? 'HQ ' + monthLabel(s.hqMonth) : ''}</small></td>
            <td className="bad">{nf(s.excess)}</td><td className={s.rca === s.high ? 'ok' : ''}>{nf(s.rca)} / {nf(s.high)}</td><td>{nf(s.actual)}</td><td>{nf(s.highBilling)}</td>
            <td className={s.visited === s.high ? 'ok' : ''}>{nf(s.visited)} / {nf(s.high)}</td><td className={s.repeaters.length ? 'bad' : ''}>{nf(s.repeaters.length)}</td></>
            : <td colSpan={12} className="hb-empty">{data[r.key] ? 'No billing data' : 'Loading…'}</td>}
          <td><button type="button" className="photo-btn" onClick={() => onOpen(r.key)}>Open <ArrowRight size={13} /></button></td></tr>; })}
          {done.length > 1 && <tr className="mg-overall-total"><td><b>Central</b></td><td>{months.map(m => monthLabel(m).slice(0, 3)).join('/')}</td><td>{nf(tot.sites)}</td><td>{nf(tot.billed)}</td><td>{pct(change)}</td><td><b>{nf(tot.high)}</b></td><td>{nf(done.reduce((a, s) => a + s.hqHigh, 0))}</td><td>{nf(tot.excess)}</td><td>{nf(tot.rca)} / {nf(tot.high)}</td><td>{nf(done.reduce((a, s) => a + s.actual, 0))}</td><td>{nf(done.reduce((a, s) => a + s.highBilling, 0))}</td><td>{nf(tot.visited)} / {nf(tot.high)}</td><td>{nf(done.reduce((a, s) => a + s.repeaters.length, 0))}</td><td /></tr>}</tbody></table></div>

      <h3 className="mg-overall-h"><ShieldCheck size={17} /> Action Tracker &amp; Savings</h3>
      <div className="hb-table"><table><thead><tr><th>Sub-region</th><th>Actions</th><th>CP meter replaced</th><th>CP theft removed</th><th>Other actions</th><th>Under surveillance</th><th>Verified (2 visits)</th><th>Saving verified kWh/month</th></tr></thead>
        <tbody>{[...regions.map(r => ({ key: r.key, label: <><b style={{ color: r.color }}>{r.short}</b> <small>{r.key}</small></>, list: acts.filter(a => a.sub_region === r.key) })), { key: 'all', label: <b>Central</b>, list: acts }].map(g => {
          const v = g.list.filter(a => a.surveillance_status.startsWith('Verified'));
          return <tr key={g.key} className={g.key === 'all' ? 'mg-overall-total' : ''}><td>{g.label}</td><td>{nf(g.list.length)}</td>
            <td>{nf(g.list.filter(a => a.action_type === 'CP meter replaced (faulty)').length)}</td><td>{nf(g.list.filter(a => a.action_type === 'CP theft removed').length)}</td>
            <td>{nf(g.list.filter(a => !['CP meter replaced (faulty)', 'CP theft removed'].includes(a.action_type)).length)}</td>
            <td className={g.list.length - v.length ? 'bad' : ''}>{nf(g.list.length - v.length)}</td><td className="ok">{nf(v.length)}</td>
            <td className="ok"><b>{nf(v.reduce((s, a) => s + Math.max(0, Number(a.saving_kwh_month ?? 0)), 0))}</b></td></tr>;
        })}</tbody></table></div>
      {!acts.length && <p className="hb-note">No actions uploaded yet. Each sub-region uploads its actions on the <b>Action Tracker &amp; Savings</b> page; the sites then stay under surveillance until two field visits confirm the saving.</p>}

      <h3 className="mg-overall-h"><Trophy size={17} /> Worst 20 high-bill sites — all sub-regions</h3>
      <div className="hb-table"><table><thead><tr><th>#</th><th>Site</th><th>Sub-region</th><th>Grid</th><th>Team Lead</th><th>Bill month</th><th>Billed kWh</th><th>Criteria kWh</th><th>Excess kWh</th><th>× criteria</th><th>High in last 3 bills</th><th>HQ category (Sep-26)</th><th>RCA</th><th>Visited this month</th></tr></thead>
        <tbody>{worst.map((x, i) => <tr key={x.region + x.id}>
          <td>{i + 1}</td><td><b>{x.id}</b></td><td>{short(x.region)}</td><td>{x.grid}</td><td>{x.tl}</td><td>{monthLabel(x.month)}</td><td>{nf(x.kwh)}</td><td>{nf(x.criteria)}<small>{x.basis}</small></td>
          <td className="bad"><b>{nf(x.excess)}</b></td><td className="bad">{x.criteria ? (x.kwh / x.criteria).toFixed(1) + '×' : '—'}</td>
          <td className={x.repeat === 3 ? 'bad' : ''}>{x.repeat} of 3</td><td className={x.hq === 'High Billing Site' ? 'bad' : ''}>{x.hq || '—'}</td><td><span className={'hb-tag ' + (x.f?.sub_category ? 'pend' : 'info')}>{x.f?.sub_category ?? 'Pending RCA'}</span></td>
          <td className={x.visited ? 'ok' : 'bad'}>{x.visited ? 'Yes' : 'No'}</td></tr>)}
          {!worst.length && <tr><td colSpan={14} className="hb-empty">{loading ? 'Loading…' : 'No high bills.'}</td></tr>}</tbody></table></div>

      <div className="mg-overall-two">
        <div><h3 className="mg-overall-h"><Repeat size={17} /> Repeat offenders — high in each of the last 3 bills</h3>
          <div className="hb-table"><table><thead><tr><th>Site</th><th>Sub-region</th><th>Grid</th><th>Billed</th><th>Excess</th><th>RCA</th></tr></thead>
            <tbody>{repeaters.map(x => <tr key={x.region + x.id}><td><b>{x.id}</b></td><td>{short(x.region)}</td><td>{x.grid}</td><td>{nf(x.kwh)}</td><td className="bad">{nf(x.excess)}</td><td>{x.f?.sub_category ?? 'Pending'}</td></tr>)}
              {!repeaters.length && <tr><td colSpan={6} className="hb-empty">None.</td></tr>}</tbody></table></div></div>
        <div><h3 className="mg-overall-h"><TrendingUp size={17} /> Biggest increases vs last month</h3>
          <div className="hb-table"><table><thead><tr><th>Site</th><th>Sub-region</th><th>Grid</th><th>Last month</th><th>This bill</th><th>Increase</th></tr></thead>
            <tbody>{ups.map(x => <tr key={x.region + x.id}><td><b>{x.id}</b></td><td>{short(x.region)}</td><td>{x.grid}</td><td>{nf(x.last)}</td><td>{nf(x.kwh)}</td><td className="bad">+{nf(x.kwh - (x.last ?? 0))}<small>{pct(x.change)}</small></td></tr>)}
              {!ups.length && <tr><td colSpan={6} className="hb-empty">None.</td></tr>}</tbody></table></div></div>
      </div>
    </div>
  </div></div></div></div>;
}