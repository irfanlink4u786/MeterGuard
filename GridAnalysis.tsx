import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MasterSite } from './SiteMasterTypes';
import type { ReconCycle, ReconReading, ReconSite } from './SiteRecon';
import { RESULT, siteVisitResult, type ResultKind } from './AllVisits';

// Grid analysis — one scorecard per grid: billing against HQ, field visit coverage, visit results and the
// action needed for normal billing, bill data health, CO & security-supervisor league and a 6-month trend.
// Billed units: the latest DISCO bill saved in MeterGuard (meter_billing_cycles); months without one come from
// the HQ billing history (mg_hq_billing_history). HQ = HQ locked criteria (mg_master_hq_locked_criteria), else the site's
// monthly limit. Billed vs HQ is compared only for sites that have both.

type Site = ReconSite & { site_name?: string | null };
type Cycle = ReconCycle & { consumer_id?: string | null };
type Account = { site_id: string; consumer_id: string | null; reference_no: string | null };
type Hist = { site_id: string; billing_month: string; billed_kwh: number | null };

const RATE = 55; // PKR per kWh, as used in the savings modules
const n0 = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString('en-US');
const pkr = (v: number) => v >= 1e6 ? (v / 1e6).toFixed(2) + ' M' : v >= 1e3 ? (v / 1e3).toFixed(0) + ' K' : n0(v);
const pc = (a: number, b: number) => b ? Math.round(100 * a / b) : 0;
const mKey = (d: Date) => d.toISOString().slice(0, 7);
const mLabel = (k: string) => new Date(k + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
const ACTION_KINDS: ResultKind[] = ['theft', 'disco', 'high', 'meter', 'need2'];

type SiteRow = {
  s: Site; grid: string; co: string; sup: string; hq: number | null; billed: number | null; billedMonth: string | null; excess: number;
  above: boolean; suspect: boolean; visits: number; result: ResultKind | null; recover: number; billState: 'latest' | 'old' | 'none'; pdfMissing: boolean; noRef: boolean;
};
type GridRow = {
  grid: string; sites: SiteRow[]; guarded: number; billed: number; hq: number; excess: number; above: number; billedSites: number;
  visited: number; never: number; repeat: number; visits: number; res: Record<ResultKind, number>; action: number; recover: number;
  latest: number; old: number; noBill: number; pdfMissing: number; noRef: number; suspect: number; score: number;
};

async function pages<T>(q: (a: number, b: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const out: T[] = [];
  for (let a = 0; a < 60000; a += 1000) { const { data, error } = await q(a, a + 999); if (error) throw error; out.push(...(data || [])); if ((data || []).length < 1000) break; }
  return out;
}

export default function GridAnalysis({ client, region, sites, readings, cycles, masterSites }: {
  client: SupabaseClient; region: string; sites: Site[]; readings: ReconReading[]; cycles: Cycle[]; masterSites: MasterSite[];
}) {
  const [hist, setHist] = useState<Hist[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [locked, setLocked] = useState<Record<string, number>>({});
  const [err, setErr] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [picked, setPicked] = useState(false);
  const [sort, setSort] = useState<'excess' | 'action' | 'never' | 'grid'>('excess');
  const [league, setLeague] = useState<'co' | 'sup'>('co');

  const now = new Date();
  const months = useMemo(() => Array.from({ length: 6 }, (_, i) => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6 + i, 1)); return mKey(d); }), []); // last 6 full months
  const prevMonth = months[months.length - 1];

  useEffect(() => {
    let alive = true; setErr('');
    const codes = sites.map(s => s.site_code), ids = sites.map(s => String(s.id));
    (async () => {
      try {
        const h: Hist[] = [], acc: Account[] = [], lk: { site_id: string; locked_kwh: number | null }[] = [];
        for (let i = 0; i < codes.length; i += 300) h.push(...await pages<Hist>((a, b) => client.from('mg_hq_billing_history').select('site_id,billing_month,billed_kwh').in('site_id', codes.slice(i, i + 300)).gte('billing_month', months[0] + '-01').order('site_id').order('billing_month').range(a, b)));
        for (let i = 0; i < ids.length; i += 300) acc.push(...await pages<Account>((a, b) => client.from('meter_site_accounts').select('site_id,consumer_id,reference_no').in('site_id', ids.slice(i, i + 300)).order('site_id').range(a, b)));
        for (let i = 0; i < codes.length; i += 300) lk.push(...await pages<{ site_id: string; locked_kwh: number | null }>((a, b) => client.from('mg_master_hq_locked_criteria').select('site_id,locked_kwh').in('site_id', codes.slice(i, i + 300)).order('site_id').range(a, b)));
        if (alive) { setHist(h); setAccounts(acc); setLocked(Object.fromEntries(lk.filter(x => Number(x.locked_kwh) > 0).map(x => [String(x.site_id), Number(x.locked_kwh)]))); }
      } catch (e) { if (alive) setErr(e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e)); }
    })();
    return () => { alive = false; };
  }, [client, sites, months]);

  const rows: SiteRow[] = useMemo(() => {
    const master = new Map(masterSites.map(m => [String(m.site_id), m]));
    const vBy = new Map<string, ReconReading[]>(); for (const r of readings) { if (String(r.id).startsWith('bill-')) continue; const a = vBy.get(String(r.site_id)) || []; a.push(r); vBy.set(String(r.site_id), a); }
    const cBy = new Map<string, Cycle[]>(); for (const c of cycles) { const a = cBy.get(String(c.site_id)) || []; a.push(c); cBy.set(String(c.site_id), a); }
    const hBy = new Map<string, Hist[]>(); for (const h of hist) { const a = hBy.get(String(h.site_id)) || []; a.push(h); hBy.set(String(h.site_id), a); }
    const ref = new Set(accounts.filter(a => (a.reference_no || a.consumer_id || '').trim()).map(a => String(a.site_id)));
    return sites.map(s => {
      const m = master.get(s.site_code), id = String(s.id);
      const cs = (cBy.get(id) || []).slice().sort((a, b) => b.billing_month.localeCompare(a.billing_month));
      const withUnits = cs.find(c => c.last_billed_kwh != null);
      const hs = (hBy.get(s.site_code) || []).filter(h => h.billed_kwh != null).sort((a, b) => b.billing_month.localeCompare(a.billing_month));
      const billed = withUnits ? Number(withUnits.last_billed_kwh) : hs[0] ? Number(hs[0].billed_kwh) : null;
      const billedMonth = withUnits ? withUnits.billing_month.slice(0, 7) : hs[0] ? hs[0].billing_month.slice(0, 7) : null;
      const ml = s.monthly_limit != null && Number(s.monthly_limit) > 0 ? Number(s.monthly_limit) : null;
      const hq = locked[s.site_code] ?? ml;
      const mf = Number(cs.find(c => c.multiplier)?.multiplier) || 1;
      const vs = vBy.get(id) || [];
      const res = vs.length ? siteVisitResult({ site: s, co: m?.cluster_owner || s.cluster_owner || '—', gtl: m?.ms_gtl || '—', mf, hq: ml }, vs, cs) : null; // same HQ as All visits
      const recover = res && ['theft', 'disco', 'high'].includes(res.kind) && res.nextBill != null && res.hqMonth ? Math.max(0, res.nextBill - res.hqMonth) : 0;
      const latestBill = cs[0];
      return {
        s, grid: s.grid || m?.grid || 'No grid', co: (m?.cluster_owner || s.cluster_owner || '').trim() || '—', sup: (s.security_supervisor || '').trim() || '-',
        hq, billed, billedMonth, ...(() => { const suspect = billed != null && !!hq && billed > hq * 10 && billed - hq > 20000; // bill > 10x HQ: data to check
          return { suspect, excess: !suspect && billed != null && hq ? Math.max(0, billed - hq) : 0, above: !suspect && billed != null && hq != null && billed > hq * 1.1 }; })(),
        visits: vs.length, result: res?.kind ?? null, recover,
        billState: !latestBill ? 'none' : latestBill.billing_month.slice(0, 7) >= prevMonth ? 'latest' : 'old',
        pdfMissing: !!latestBill && !latestBill.bill_pdf_path, noRef: !ref.has(id),
      } as SiteRow;
    });
  }, [sites, readings, cycles, hist, accounts, masterSites, prevMonth, locked]);

  const grids: GridRow[] = useMemo(() => {
    const m = new Map<string, SiteRow[]>(); for (const r of rows) { const a = m.get(r.grid) || []; a.push(r); m.set(r.grid, a); }
    const out = [...m.entries()].map(([grid, ss]) => {
      const res = Object.fromEntries((Object.keys(RESULT) as ResultKind[]).map(k => [k, ss.filter(x => x.result === k).length])) as Record<ResultKind, number>;
      const g: GridRow = {
        grid, sites: ss, guarded: ss.filter(x => x.sup !== '-').length,
        billed: ss.reduce((t, x) => t + (x.billed != null && x.hq && !x.suspect ? x.billed : 0), 0), hq: ss.reduce((t, x) => t + (x.billed != null && x.hq && !x.suspect ? x.hq : 0), 0),
        excess: ss.reduce((t, x) => t + x.excess, 0), above: ss.filter(x => x.above).length, billedSites: ss.filter(x => x.billed != null && x.hq && !x.suspect).length,
        visited: ss.filter(x => x.visits > 0).length, never: ss.filter(x => !x.visits).length, repeat: ss.filter(x => x.visits > 1).length, visits: ss.reduce((t, x) => t + x.visits, 0),
        res, action: ACTION_KINDS.reduce((t, k) => t + res[k], 0), recover: ss.reduce((t, x) => t + x.recover, 0),
        latest: ss.filter(x => x.billState === 'latest').length, old: ss.filter(x => x.billState === 'old').length, noBill: ss.filter(x => x.billState === 'none').length,
        pdfMissing: ss.filter(x => x.pdfMissing).length, noRef: ss.filter(x => x.noRef).length, suspect: ss.filter(x => x.suspect).length, score: 0,
      };
      // Attention score: excess share + uncovered share + action share (higher = needs attention first)
      g.score = (g.hq ? g.excess / g.hq : 0) * 50 + (g.never / ss.length) * 30 + (g.visited ? g.action / g.visited : 0) * 20;
      return g;
    });
    return out;
  }, [rows]);

  const sorted = useMemo(() => [...grids].sort((a, b) => sort === 'grid' ? a.grid.localeCompare(b.grid, undefined, { numeric: true }) : sort === 'action' ? b.action - a.action : sort === 'never' ? b.never - a.never : b.excess - a.excess), [grids, sort]);
  useEffect(() => { if (!picked && sorted.length) setSel([...grids].sort((a, b) => b.excess - a.excess)[0].grid); }, [grids]);
  const g = grids.find(x => x.grid === sel) || null;

  const T = useMemo(() => grids.reduce((t, x) => ({ sites: t.sites + x.sites.length, billed: t.billed + x.billed, hq: t.hq + x.hq, excess: t.excess + x.excess, above: t.above + x.above, billedSites: t.billedSites + x.billedSites, visited: t.visited + x.visited, never: t.never + x.never, action: t.action + x.action, recover: t.recover + x.recover, latest: t.latest + x.latest, noRef: t.noRef + x.noRef, pdf: t.pdf + x.pdfMissing }), { sites: 0, billed: 0, hq: 0, excess: 0, above: 0, billedSites: 0, visited: 0, never: 0, action: 0, recover: 0, latest: 0, noRef: 0, pdf: 0 }), [grids]);

  // 6-month trend for the selected grid: DISCO bill in MeterGuard first, otherwise the HQ billing history.
  const trend = useMemo(() => {
    if (!g) return [];
    const ids = new Set(g.sites.map(x => String(x.s.id))), codes = new Set(g.sites.map(x => x.s.site_code));
    const per = new Map<string, Map<string, number>>(); // month -> site -> kWh
    for (const h of hist) if (codes.has(String(h.site_id)) && h.billed_kwh != null) { const k = h.billing_month.slice(0, 7); const mm = per.get(k) || new Map(); mm.set(String(h.site_id), Number(h.billed_kwh)); per.set(k, mm); }
    const code = new Map(g.sites.map(x => [String(x.s.id), x.s.site_code]));
    for (const c of cycles) if (ids.has(String(c.site_id)) && c.last_billed_kwh != null) { const k = c.billing_month.slice(0, 7); const mm = per.get(k) || new Map(); mm.set(code.get(String(c.site_id))!, Number(c.last_billed_kwh)); per.set(k, mm); }
    const hqOf = new Map(g.sites.filter(x => x.hq && !x.suspect).map(x => [x.s.site_code, x.hq!]));
    return months.map(k => { const mm = per.get(k); let kwh = 0, hq = 0; let n = 0; if (mm) for (const [c, v] of mm) { const h = hqOf.get(c); if (!h) continue; kwh += v; hq += h; n++; } return { k, kwh, hq, n }; });
  }, [g, hist, cycles, months]);

  const leagueRows = useMemo(() => {
    if (!g) return [];
    const m = new Map<string, SiteRow[]>(); for (const x of g.sites) { const k = league === 'co' ? x.co : x.sup; const a = m.get(k) || []; a.push(x); m.set(k, a); }
    return [...m.entries()].map(([name, ss]) => ({ name, sites: ss.length, visited: ss.filter(x => x.visits).length, never: ss.filter(x => !x.visits).length, action: ss.filter(x => x.result && ACTION_KINDS.includes(x.result)).length, theft: ss.filter(x => x.result === 'theft').length, excess: ss.reduce((t, x) => t + x.excess, 0), recover: ss.reduce((t, x) => t + x.recover, 0) }))
      .sort((a, b) => b.action - a.action || b.excess - a.excess || b.never - a.never);
  }, [g, league]);

  const topSites = useMemo(() => g ? [...g.sites].filter(x => x.suspect || x.excess > 0 || (x.result && ACTION_KINDS.includes(x.result))).sort((a, b) => Number(b.suspect) - Number(a.suspect) || (b.recover || b.excess) - (a.recover || a.excess)).slice(0, 15) : [], [g]);

  function exportCsv() {
    const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ['Grid', 'Sites', 'Guarded sites', 'Billed kWh (latest)', 'HQ kWh', 'Excess kWh', `Excess PKR @${RATE}`, 'Sites above HQ', 'Visits', 'Sites visited', 'Never visited', 'Coverage %', 'Visited 2+', 'CP theft', 'Bill > meter (DISCO)', 'Above HQ', 'Reading problem', '2nd visit needed', 'Improved', 'Normal', 'Action for normal billing', 'kWh/month to recover', 'Latest bill in MeterGuard', 'Old bill', 'No bill', 'PDF missing', 'No reference no.'];
    const lines = [head.join(','), ...sorted.map(x => [x.grid, x.sites.length, x.guarded, Math.round(x.billed), Math.round(x.hq), Math.round(x.excess), Math.round(x.excess * RATE), x.above, x.visits, x.visited, x.never, pc(x.visited, x.sites.length), x.repeat, x.res.theft, x.res.disco, x.res.high, x.res.meter, x.res.need2, x.res.improved, x.res.normal, x.action, Math.round(x.recover), x.latest, x.old, x.noBill, x.pdfMissing, x.noRef].map(esc).join(','))];
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv' }));
    a.download = `MeterGuard_Grid_Analysis_${region}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  const maxEx = Math.max(1, ...grids.map(x => x.excess));
  const maxT = Math.max(1, ...trend.map(t => Math.max(t.kwh, t.hq)));
  const kpi = (label: string, value: string, sub: string, c: [string, string]) => <div className="ga-k" style={{ background: c[0] }}><span style={{ color: c[1] }}>{label}</span><b>{value}</b><small>{sub}</small></div>;

  return <section className="ga">
    <style>{`.ga{display:grid;gap:16px}.ga h3{margin:0;font-size:15px;color:#0f3d33;letter-spacing:.02em}.ga .ga-head{display:flex;justify-content:space-between;align-items:end;gap:12px;flex-wrap:wrap}.ga .ga-head p{margin:4px 0 0;color:#55707a;font-size:13px}
.ga .ga-btn{min-height:38px;padding:0 16px;border-radius:10px;border:0;background:#0f6e56;color:#fff;font-weight:700;cursor:pointer}.ga .ga-k{border-radius:14px;padding:12px 14px;display:grid;gap:3px}.ga .ga-k span{font-size:10.5px;font-weight:800;letter-spacing:.05em}.ga .ga-k b{font-size:24px;color:#10231f;font-variant-numeric:tabular-nums;line-height:1.15}.ga .ga-k small{font-size:12px;color:#40585a}
.ga .ga-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}.ga .ga-card{background:#fff;border:1px solid #d8e7e2;border-radius:16px;padding:14px 16px}
.ga .ga-bars{display:grid;gap:6px;margin-top:10px}.ga .ga-bar{display:grid;grid-template-columns:90px 1fr 250px;gap:10px;align-items:center;font-size:12.5px;cursor:pointer;border-radius:8px;padding:3px 6px}.ga .ga-bar:hover,.ga .ga-bar.on{background:#eef6f3}.ga .ga-bar i{display:block;height:16px;border-radius:5px;background:linear-gradient(90deg,#e06c6c,#a32d2d)}.ga .ga-bar b{font-variant-numeric:tabular-nums}
.ga .ga-tw{overflow-x:auto;margin-top:10px}.ga table{width:100%;border-collapse:collapse;font-size:12.5px}.ga th{font-size:10.5px;color:#55707a;text-align:right;padding:7px 8px;white-space:nowrap;background:#f6faf8}.ga th:first-child,.ga td:first-child,.ga td.t,.ga th.t{text-align:left}.ga thead tr.grp th{text-align:center;font-size:10.5px;letter-spacing:.05em}
.ga td{padding:7px 8px;border-top:1px solid #eef3f1;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.ga tbody tr{cursor:pointer}.ga tbody tr:hover{background:#f6faf8}.ga tbody tr.on{background:#e7f6ef;box-shadow:inset 4px 0 0 #0f6e56}.ga .r{color:#a32d2d;font-weight:700}.ga .g{color:#0f6e56;font-weight:700}.ga .m{color:#94a3a8}
.ga .ga-sort{display:flex;gap:6px;flex-wrap:wrap}.ga .ga-sort button,.ga .ga-tabs button{border:1px solid #d8e7e2;background:#fff;border-radius:16px;padding:4px 11px;font-size:12px;cursor:pointer}.ga .ga-sort button.on,.ga .ga-tabs button.on{background:#0f3d33;color:#fff;border-color:#0f3d33}
.ga .ga-two{display:grid;grid-template-columns:1fr 1fr;gap:14px}.ga .ga-trend{display:flex;align-items:end;gap:14px;height:190px;padding:10px 4px 0;border-bottom:1px solid #d8e7e2;position:relative}.ga .ga-trend>div{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:end;height:100%;position:relative}
.ga .ga-trend .col{width:60%;border-radius:6px 6px 0 0}.ga .ga-trend .hq{position:absolute;left:8%;right:8%;border-top:3px dashed #0f3d33}.ga .ga-trend small{font-size:11px;color:#40585a;margin-top:4px}.ga .ga-trend em{font-style:normal;font-size:11px;font-weight:700;color:#10231f;margin-bottom:3px}
.ga .ga-chip{display:inline-block;border-radius:12px;padding:2px 8px;font-size:11.5px;font-weight:700}@media(max-width:1000px){.ga .ga-two{grid-template-columns:1fr}.ga .ga-bar{grid-template-columns:70px 1fr 120px}}`}</style>

    <div className="ga-head"><div><h3>GRID ANALYSIS · {region.toUpperCase()}</h3><p>Billing against HQ, visit coverage, visit results and bill data — one scorecard per grid. Click a grid for its detail.</p></div><button type="button" className="ga-btn" onClick={exportCsv}>Export grid scorecard</button></div>
    {err && <div className="notice">Some billing history could not be loaded: {err}</div>}

    <div className="ga-kpis">
      {kpi('GRIDS', n0(grids.length), `${n0(T.sites)} sites`, ['#e8f3fd', '#185fa5'])}
      {kpi('EXCESS ABOVE HQ', n0(T.excess) + ' kWh', `PKR ${pkr(T.excess * RATE)} on the latest bills`, ['#fdecec', '#a32d2d'])}
      {kpi('SITES ABOVE HQ +10%', n0(T.above), `${pc(T.above, T.billedSites)}% of billed sites`, ['#fdf1e3', '#9a5b00'])}
      {kpi('VISIT COVERAGE', pc(T.visited, T.sites) + '%', `${n0(T.visited)} visited · ${n0(T.never)} never`, ['#e7f6ef', '#0f6e56'])}
      {kpi('ACTION FOR NORMAL BILLING', n0(T.action), `~${n0(T.recover)} kWh/month to recover`, ['#fff5f5', '#a32d2d'])}
      {kpi('BILL DATA HEALTH', pc(T.latest, T.sites) + '%', `latest bill · ${n0(T.noRef)} no ref. · ${n0(T.pdf)} PDF missing`, ['#f3ecfb', '#5b3aa0'])}
    </div>

    <div className="ga-card"><h3>GRID RANKING · EXCESS kWh ABOVE HQ (latest bill)</h3>
      <div className="ga-bars">{[...grids].sort((a, b) => b.excess - a.excess).map(x => <div key={x.grid} className={'ga-bar' + (x.grid === sel ? ' on' : '')} onClick={() => { setSel(x.grid); setPicked(true); }}>
        <b>{x.grid}</b><div><i style={{ width: `${Math.max(1, 100 * x.excess / maxEx)}%`, opacity: x.excess ? 1 : .25 }} /></div>
        <span><b>{n0(x.excess)} kWh</b> · PKR {pkr(x.excess * RATE)} · {x.above} sites</span></div>)}</div>
    </div>

    <div className="ga-card"><div className="ga-head"><h3>GRID SCORECARD</h3><div className="ga-sort">Sort: {([['excess', 'Excess kWh'], ['action', 'Action needed'], ['never', 'Never visited'], ['grid', 'Grid']] as const).map(([k, l]) => <button type="button" key={k} className={sort === k ? 'on' : ''} onClick={() => setSort(k)}>{l}</button>)}</div></div>
      <div className="ga-tw"><table>
        <thead><tr className="grp"><th></th><th colSpan={6} style={{ background: '#fdecec', color: '#a32d2d' }}>BILLING vs HQ</th><th colSpan={4} style={{ background: '#e7f6ef', color: '#0f6e56' }}>FIELD VISIT COVERAGE</th><th colSpan={6} style={{ background: '#fdf1e3', color: '#9a5b00' }}>VISIT RESULTS & ACTION</th><th colSpan={5} style={{ background: '#f3ecfb', color: '#5b3aa0' }}>BILL DATA HEALTH</th></tr>
          <tr><th>Grid</th><th>Sites</th><th>Billed kWh</th><th>HQ kWh</th><th>Excess kWh</th><th>PKR</th><th>Above HQ</th><th>Visited</th><th>Never</th><th>Coverage</th><th>2+ visits</th><th>Theft</th><th>DISCO</th><th>Above HQ</th><th>2nd visit</th><th>Action</th><th>kWh to recover</th><th>Latest bill</th><th>Old / none</th><th>PDF missing</th><th>No ref.</th><th>Bill &gt;10× HQ</th></tr></thead>
        <tbody>{sorted.map(x => <tr key={x.grid} className={x.grid === sel ? 'on' : ''} onClick={() => { setSel(x.grid); setPicked(true); }}>
          <td><b>{x.grid}</b></td><td>{x.sites.length}</td><td>{n0(x.billed)}</td><td>{n0(x.hq)}</td><td className={x.excess ? 'r' : 'm'}>{n0(x.excess)}</td><td>{pkr(x.excess * RATE)}</td><td>{x.above}</td>
          <td>{x.visited}</td><td className={x.never ? 'r' : 'g'}>{x.never}</td><td className={pc(x.visited, x.sites.length) >= 50 ? 'g' : 'r'}>{pc(x.visited, x.sites.length)}%</td><td>{x.repeat}</td>
          <td className={x.res.theft ? 'r' : 'm'}>{x.res.theft}</td><td className={x.res.disco ? 'r' : 'm'}>{x.res.disco}</td><td className={x.res.high ? 'r' : 'm'}>{x.res.high}</td><td>{x.res.need2}</td><td><b>{x.action}</b></td><td>{n0(x.recover)}</td>
          <td>{pc(x.latest, x.sites.length)}%</td><td>{x.old + x.noBill}</td><td className={x.pdfMissing ? 'r' : 'm'}>{x.pdfMissing}</td><td className={x.noRef ? 'r' : 'm'}>{x.noRef}</td><td className={x.suspect ? 'r' : 'm'}>{x.suspect}</td></tr>)}
          <tr style={{ fontWeight: 800, background: '#f6faf8', cursor: 'default' }}><td>Total</td><td>{n0(T.sites)}</td><td>{n0(T.billed)}</td><td>{n0(T.hq)}</td><td>{n0(T.excess)}</td><td>{pkr(T.excess * RATE)}</td><td>{T.above}</td><td>{T.visited}</td><td>{T.never}</td><td>{pc(T.visited, T.sites)}%</td><td>{grids.reduce((t, x) => t + x.repeat, 0)}</td>
            {(['theft', 'disco', 'high', 'need2'] as ResultKind[]).map(k => <td key={k}>{grids.reduce((t, x) => t + x.res[k], 0)}</td>)}<td>{T.action}</td><td>{n0(T.recover)}</td><td>{pc(T.latest, T.sites)}%</td><td>{grids.reduce((t, x) => t + x.old + x.noBill, 0)}</td><td>{T.pdf}</td><td>{T.noRef}</td><td>{grids.reduce((t, x) => t + x.suspect, 0)}</td></tr>
        </tbody></table></div>
      <p style={{ margin: '8px 0 0', fontSize: 11.5, color: '#55707a' }}>Billed = latest DISCO bill saved in MeterGuard, otherwise the latest HQ billing month; billed and HQ are summed only for sites with both. HQ = HQ locked criteria. Excess = billed above the site's HQ; a bill more than 10× HQ is treated as a data error ("Bill {'>'}10× HQ") and left out. PKR at {RATE}/kWh. Visit results are the same as Site Investigation → All visits.</p>
    </div>

    {g && <>
      <div className="ga-head"><h3 style={{ fontSize: 18 }}>GRID {g.grid} · {g.sites.length} sites · {g.guarded} guarded</h3></div>
      <div className="ga-kpis">
        {kpi('BILLED vs HQ (kWh)', `${n0(g.billed)} / ${n0(g.hq)}`, `${g.hq ? (g.billed >= g.hq ? '+' : '') + Math.round(100 * (g.billed / g.hq - 1)) + '%' : '—'} · ${g.billedSites} billed sites`, ['#e8f3fd', '#185fa5'])}
        {kpi('EXCESS ABOVE HQ', n0(g.excess) + ' kWh', `PKR ${pkr(g.excess * RATE)} · ${g.above} sites above HQ`, ['#fdecec', '#a32d2d'])}
        {kpi('VISIT COVERAGE', pc(g.visited, g.sites.length) + '%', `${g.visits} visits · ${g.never} never visited`, ['#e7f6ef', '#0f6e56'])}
        {kpi('ACTION FOR NORMAL BILLING', n0(g.action), `theft ${g.res.theft} · DISCO ${g.res.disco} · above HQ ${g.res.high} · 2nd visit ${g.res.need2}`, ['#fff5f5', '#a32d2d'])}
        {kpi('kWh TO RECOVER', '~' + n0(g.recover), `per month · PKR ${pkr(g.recover * RATE)}`, ['#fdf1e3', '#9a5b00'])}
        {kpi('BILL DATA HEALTH', pc(g.latest, g.sites.length) + '%', `${g.old} old · ${g.noBill} none · ${g.pdfMissing} PDF missing · ${g.noRef} no ref.${g.suspect ? ` · ${g.suspect} bill >10× HQ` : ''}`, ['#f3ecfb', '#5b3aa0'])}
      </div>
      <div className="ga-two">
        <div className="ga-card"><h3>6-MONTH TREND · BILLED kWh vs HQ</h3>
          <div className="ga-trend">{trend.map(t => <div key={t.k}>
            <em>{t.n ? n0(t.kwh) : '—'}</em>
            <div className="col" style={{ height: `${t.n ? Math.max(2, 150 * t.kwh / maxT) : 2}px`, background: t.n && t.hq && t.kwh > t.hq * 1.1 ? '#d9534f' : t.n ? '#0f6e56' : '#e3ece9' }} />
            {t.n > 0 && t.hq > 0 && <i className="hq" style={{ bottom: `${150 * t.hq / maxT + 18}px` }} title={`HQ ${n0(t.hq)} kWh`} />}
            <small>{mLabel(t.k)} · {t.n}</small></div>)}</div>
          <p style={{ margin: '8px 0 0', fontSize: 11.5, color: '#55707a' }}>Bars: billed kWh (red when &gt;10% above HQ). Dashed line: HQ of the same sites. "· n" = sites billed that month (sites with HQ only).</p>
        </div>
        <div className="ga-card"><div className="ga-head"><h3>{league === 'co' ? 'CO LEAGUE' : 'SECURITY SUPERVISOR LEAGUE'}</h3><div className="ga-tabs"><button type="button" className={league === 'co' ? 'on' : ''} onClick={() => setLeague('co')}>By CO</button> <button type="button" className={league === 'sup' ? 'on' : ''} onClick={() => setLeague('sup')}>By supervisor</button></div></div>
          <div className="ga-tw" style={{ maxHeight: 260, overflowY: 'auto' }}><table><thead><tr><th>{league === 'co' ? 'CO' : 'Supervisor'}</th><th>Sites</th><th>Visited</th><th>Never</th><th>Action</th><th>Theft</th><th>Excess kWh</th><th>To recover</th></tr></thead>
            <tbody>{leagueRows.map(x => <tr key={x.name} style={{ cursor: 'default' }}><td><b>{x.name}</b></td><td>{x.sites}</td><td>{x.visited}</td><td className={x.never ? 'r' : 'g'}>{x.never}</td><td><b>{x.action}</b></td><td className={x.theft ? 'r' : 'm'}>{x.theft}</td><td>{n0(x.excess)}</td><td>{n0(x.recover)}</td></tr>)}</tbody></table></div>
        </div>
      </div>
      <div className="ga-card"><h3>TOP SITES TO ACT ON · GRID {g.grid}</h3>
        {!topSites.length ? <p style={{ fontSize: 13 }}>No site above HQ or needing action in this grid.</p> :
        <div className="ga-tw"><table><thead><tr><th>Site</th><th className="t">CO</th><th className="t">Supervisor</th><th>Bill month</th><th>Billed kWh</th><th>HQ kWh</th><th>Excess kWh</th><th>Visits</th><th className="t">Result of visits</th><th>kWh/month to recover</th></tr></thead>
          <tbody>{topSites.map(x => <tr key={x.s.id} style={{ cursor: 'default' }}><td><b>{x.s.site_code}</b></td><td className="t">{x.co}</td><td className={'t' + (x.sup === '-' ? ' m' : '')}>{x.sup}</td><td>{x.billedMonth ? mLabel(x.billedMonth) : '—'}</td><td>{n0(x.billed)}</td><td>{n0(x.hq)}</td><td className={x.excess ? 'r' : 'm'}>{x.suspect ? <span className="ga-chip" style={{ background: '#eef0fb', color: '#3b3f8f' }}>Check bill data</span> : n0(x.excess)}</td>
            <td className={x.visits ? '' : 'r'}>{x.visits || 'never'}</td>
            <td className="t">{x.result ? <span className="ga-chip" style={{ background: RESULT[x.result].bg, color: RESULT[x.result].ink }}>{RESULT[x.result].label.split(' — ')[0]}</span> : <span className="ga-chip" style={{ background: '#fdecec', color: '#a32d2d' }}>Not visited</span>}</td>
            <td>{x.recover ? n0(x.recover) : '—'}</td></tr>)}</tbody></table></div>}
      </div>
    </>}
  </section>;
}
