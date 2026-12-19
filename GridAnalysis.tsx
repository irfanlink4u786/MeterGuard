import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MasterSite } from './SiteMasterTypes';
import type { ReconCycle, ReconReading, ReconSite } from './SiteRecon';
import { RESULT, siteVisitResult, type ResultKind } from './AllVisits';

// Grid Analysis — pick a grid (worst risk first) and see:
//  • "What to fix early": a numbered plan, before this month's bill reading, with sites and kWh impact.
//  • Historical: 6 months of billed kWh vs HQ, months above HQ, chronic sites, and a heat-map of all grids.
//  • Current month: each site's reading date this month, forecast bill (visit rate, else last bill) vs HQ,
//    and the sites to fix BEFORE they are read — the damage is done once the DISCO reads the meter.
//  • Visited findings: what the field visits found (same results as Site Investigation → All visits).
// HQ = HQ locked criteria (mg_master_hq_locked_criteria), else the site's monthly limit. Billed units: DISCO
// bill saved in MeterGuard (meter_billing_cycles), else the HQ billing history (mg_hq_billing_history).

type Site = ReconSite & { site_name?: string | null };
type Cycle = ReconCycle;
type Account = { site_id: string; consumer_id: string | null; reference_no: string | null };
type Hist = { site_id: string; billing_month: string; billed_kwh: number | null };
type Res = NonNullable<ReturnType<typeof siteVisitResult>>;

const RATE = 55; // PKR per kWh, as in the savings modules
const DAY = 86400e3;
const n0 = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString('en-US');
const pkr = (v: number) => v >= 1e6 ? (v / 1e6).toFixed(2) + ' M' : v >= 1e3 ? (v / 1e3).toFixed(0) + ' K' : n0(v);
const pc = (a: number, b: number) => b ? Math.round(100 * a / b) : 0;
const mLabel = (k: string) => new Date(k + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
const nextMonth = (k: string) => { const d = new Date(k.slice(0, 7) + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 7); };
const prevMonthOf = (k: string) => { const d = new Date(k + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };
const dLabel = (t: number) => new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'Asia/Karachi' });
const ACTION: ResultKind[] = ['theft', 'disco', 'high', 'meter', 'need2'];

type SiteRow = {
  s: Site; grid: string; co: string; sup: string; hq: number | null; billed: number | null; billedMonth: string | null; suspect: boolean;
  months: Record<string, number>; aboveMonths: number; billedMonths: number;
  visits: number; lastVisit: number | null; visitsThisMonth: number; res: Res | null; noRef: boolean; pdfMissing: boolean;
  readAt: number | null; readDone: boolean; forecast: number | null; basis: string; fExcess: number; atRisk: boolean;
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
  const [tab, setTab] = useState<'hist' | 'now' | 'found'>('hist');
  const [span, setSpan] = useState<6 | 12>(12);
  const [hScope, setHScope] = useState<'grid' | 'all'>('grid');
  const [hView, setHView] = useState<'month' | 'site'>('month');
  const [sq, setSq] = useState('');
  const [sFilter, setSFilter] = useState<'all' | 'above' | 'chronic'>('above');
  const [sSort, setSSort] = useState<'excess' | 'months' | 'trend' | 'site'>('excess');
  const [sShown, setSShown] = useState(50);
  const [found, setFound] = useState<'all' | ResultKind>('all');

  const now = Date.now();
  const pkNow = new Date(now + 5 * 3600e3);
  const curKey = pkNow.toISOString().slice(0, 7);
  const months = useMemo(() => Array.from({ length: span }, (_, i) => new Date(Date.UTC(pkNow.getUTCFullYear(), pkNow.getUTCMonth() - span + i, 1)).toISOString().slice(0, 7)), [curKey, span]);

  useEffect(() => {
    let alive = true; setErr('');
    const codes = sites.map(s => s.site_code), ids = sites.map(s => String(s.id));
    (async () => {
      try {
        const h: Hist[] = [], acc: Account[] = [], lk: { site_id: string; locked_kwh: number | null }[] = [];
        for (let i = 0; i < codes.length; i += 300) {
          h.push(...await pages<Hist>((a, b) => client.from('mg_hq_billing_history').select('site_id,billing_month,billed_kwh').in('site_id', codes.slice(i, i + 300)).gte('billing_month', prevMonthOf(months[0]) + '-01').order('site_id').order('billing_month').range(a, b)));
          lk.push(...await pages<{ site_id: string; locked_kwh: number | null }>((a, b) => client.from('mg_master_hq_locked_criteria').select('site_id,locked_kwh').in('site_id', codes.slice(i, i + 300)).order('site_id').range(a, b)));
        }
        for (let i = 0; i < ids.length; i += 300) acc.push(...await pages<Account>((a, b) => client.from('meter_site_accounts').select('site_id,consumer_id,reference_no').in('site_id', ids.slice(i, i + 300)).order('site_id').range(a, b)));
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
      const ml = s.monthly_limit != null && Number(s.monthly_limit) > 0 ? Number(s.monthly_limit) : null;
      const hq = locked[s.site_code] ?? ml;
      // monthly billed kWh by DISCO bill month: the HQ history labels a bill one month earlier (its Sep = the Oct bill),
      // so it is moved forward a month; DISCO bills saved in MeterGuard take priority.
      const mm: Record<string, number> = {};
      for (const h of hBy.get(s.site_code) || []) if (h.billed_kwh != null) mm[nextMonth(h.billing_month)] = Number(h.billed_kwh);
      for (const c of cs) if (c.last_billed_kwh != null) mm[c.billing_month.slice(0, 7)] = Number(c.last_billed_kwh);
      const keys = Object.keys(mm).sort(); const lastKey = keys[keys.length - 1] ?? null;
      const billed = lastKey ? mm[lastKey] : null;
      const suspect = billed != null && !!hq && billed > hq * 10 && billed - hq > 20000;
      const inWin = months.filter(k => mm[k] != null && !(hq && mm[k] > hq * 10));
      const vs = (vBy.get(id) || []).slice().sort((a, b) => Date.parse(a.reading_at) - Date.parse(b.reading_at));
      const mf = Number(cs.find(c => c.multiplier)?.multiplier) || 1;
      const res = vs.length ? siteVisitResult({ site: s, co: m?.cluster_owner || s.cluster_owner || '—', gtl: m?.ms_gtl || '—', mf, hq }, vs, cs) : null; // HQ locked criteria, else monthly limit
      const lastVisit = vs.length ? Date.parse(vs[vs.length - 1].reading_at) : null;
      // this month's DISCO reading date: same day as the last bill's reading
      const lastRead = cs.find(c => c.reading_date)?.reading_date;
      let readAt: number | null = null;
      if (lastRead) { const d = new Date(Date.parse(lastRead) + 5 * 3600e3).getUTCDate(); const days = new Date(Date.UTC(pkNow.getUTCFullYear(), pkNow.getUTCMonth() + 1, 0)).getUTCDate(); readAt = Date.UTC(pkNow.getUTCFullYear(), pkNow.getUTCMonth(), Math.min(d, days), 7); }
      const readDone = (!!lastRead && Date.parse(lastRead) + 5 * 3600e3 >= Date.parse(curKey + '-01')) || (readAt != null && readAt < now - DAY / 2); // this month's reading already happened
      // forecast for this month's bill: recent visit rate first, otherwise the last bill
      const recent = res && res.perDay != null && lastVisit && now - lastVisit <= 35 * DAY && res.kind !== 'meter';
      const forecast = recent ? res!.perDay! * 30 : !suspect ? billed : null;
      const basis = recent ? `visit rate ${n0(res!.perDay)} kWh/day` : billed != null && !suspect ? `last bill (${mLabel(lastKey!)})` : '—';
      const fExcess = forecast != null && hq ? Math.max(0, forecast - hq) : 0;
      return {
        s, grid: s.grid || m?.grid || 'No grid', co: (m?.cluster_owner || s.cluster_owner || '').trim() || '—', sup: (s.security_supervisor || '').trim() || '-',
        hq, billed, billedMonth: lastKey, suspect, months: mm, aboveMonths: inWin.filter(k => hq && mm[k] > hq * 1.1).length, billedMonths: inWin.length,
        visits: vs.length, lastVisit, visitsThisMonth: vs.filter(v => new Date(Date.parse(v.reading_at) + 5 * 3600e3).toISOString().slice(0, 7) === curKey).length,
        res, noRef: !ref.has(id), pdfMissing: !!cs[0] && !cs[0].bill_pdf_path,
        readAt, readDone, forecast, basis, fExcess, atRisk: !!hq && forecast != null && forecast > hq * 1.1,
      } as SiteRow;
    });
  }, [sites, readings, cycles, hist, accounts, masterSites, locked, months]);

  const grids = useMemo(() => {
    const m = new Map<string, SiteRow[]>(); for (const r of rows) { const a = m.get(r.grid) || []; a.push(r); m.set(r.grid, a); }
    return [...m.entries()].map(([grid, ss]) => {
      const fx = ss.reduce((t, x) => t + x.fExcess, 0);
      const histEx = months.map(k => ss.reduce((t, x) => t + (x.months[k] != null && x.hq && !(x.months[k] > x.hq * 10) ? Math.max(0, x.months[k] - x.hq) : 0), 0));
      const act = ss.filter(x => x.res && ACTION.includes(x.res.kind)).length;
      const risk = fx + histEx.slice(-3).reduce((a, b) => a + b, 0) / 3; // forecast excess this month + recent average excess
      return { grid, ss, fx, histEx, act, risk, never: ss.filter(x => !x.visits).length, atRisk: ss.filter(x => x.atRisk).length };
    }).filter(g => g.ss.length > 1 || g.fx > 0).sort((a, b) => b.risk - a.risk);
  }, [rows, months]);

  useEffect(() => { if (!picked && grids.length) setSel(grids[0].grid); }, [grids]);
  const G = grids.find(g => g.grid === sel) || null;
  const S = G?.ss ?? [];

  // ---------- historical (one grid, or the whole region)
  const H = hScope === 'all' ? rows : S;
  const ok = (x: SiteRow, k: string) => x.months[k] != null && !!x.hq && !(x.months[k] > x.hq * 10);
  const hRows = useMemo(() => months.map((k, i) => {
    let billed = 0, hq = 0, n = 0, above = 0, double = 0, excess = 0;
    const tops: [string, number][] = [];
    for (const x of H) { if (!ok(x, k)) continue; const v = x.months[k]; billed += v; hq += x.hq!; n++; const e = Math.max(0, v - x.hq!); excess += e; if (v > x.hq! * 1.1) above++; if (v > x.hq! * 2) double++; if (e > 0) tops.push([x.s.site_code, e]); }
    tops.sort((a, b) => b[1] - a[1]);
    return { k, i, billed, hq, n, above, double, excess, top: tops.slice(0, 3) };
  }), [H, months]);
  const chronicMin = span === 12 ? 6 : 4;
  const chronic = useMemo(() => H.filter(x => x.aboveMonths >= chronicMin).sort((a, b) => b.aboveMonths - a.aboveMonths || (b.billed ?? 0) - (a.billed ?? 0)), [H, chronicMin]);
  // site-wise: one row per site with every month, totals and trend
  const siteHist = useMemo(() => H.map(x => {
    const ks = months.filter(k => ok(x, k)), half = Math.floor(months.length / 2);
    const billed = ks.reduce((t, k) => t + x.months[k], 0), hqT = ks.length * (x.hq ?? 0), excess = ks.reduce((t, k) => t + Math.max(0, x.months[k] - x.hq!), 0);
    const a1 = months.slice(0, half).filter(k => ok(x, k)), a2 = months.slice(half).filter(k => ok(x, k));
    const m1 = a1.length ? a1.reduce((t, k) => t + x.months[k], 0) / a1.length : 0, m2 = a2.length ? a2.reduce((t, k) => t + x.months[k], 0) / a2.length : 0;
    return { x, billed, hqT, excess, n: ks.length, avg: ks.length ? billed / ks.length : 0, trend: m1 ? m2 / m1 - 1 : null };
  }), [H, months]);
  const siteList = useMemo(() => {
    const q = sq.trim().toLowerCase();
    return siteHist.filter(r => (!q || `${r.x.s.site_code} ${r.x.co} ${r.x.sup} ${r.x.grid}`.toLowerCase().includes(q))
      && (sFilter === 'all' || (sFilter === 'above' ? r.x.aboveMonths > 0 : r.x.aboveMonths >= chronicMin)))
      .sort((a, b) => sSort === 'site' ? a.x.s.site_code.localeCompare(b.x.s.site_code, undefined, { numeric: true }) : sSort === 'months' ? b.x.aboveMonths - a.x.aboveMonths || b.excess - a.excess : sSort === 'trend' ? (b.trend ?? -9) - (a.trend ?? -9) : b.excess - a.excess);
  }, [siteHist, sq, sFilter, sSort, chronicMin]);
  useEffect(() => setSShown(50), [sq, sFilter, sSort, hScope, sel, span]);
  function exportHist() {
    const esc = (v: unknown) => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    const name = hScope === 'all' ? region : G?.grid;
    const lines = hView === 'month'
      ? [['Bill month', 'Sites billed', 'Billed kWh', 'HQ kWh', 'Billed vs HQ %', 'Excess kWh', `Excess PKR @${RATE}`, 'Sites above HQ', 'Sites >2x HQ', 'Billed vs previous month %', 'Top sites by excess'].join(','),
        ...hRows.map((r, i) => { const p = hRows[i - 1]; return [mLabel(r.k), r.n, Math.round(r.billed), Math.round(r.hq), r.hq ? (100 * (r.billed / r.hq - 1)).toFixed(1) : '', Math.round(r.excess), Math.round(r.excess * RATE), r.above, r.double, p && p.billed ? (100 * (r.billed / p.billed - 1)).toFixed(1) : '', r.top.map(t => `${t[0]} (${Math.round(t[1])})`).join(' ')].map(esc).join(','); })]
      : [['Site', 'Grid', 'CO', 'Supervisor', 'HQ kWh', ...months.map(mLabel), `${span}m billed kWh`, `${span}m excess kWh`, `Excess PKR @${RATE}`, 'Months above HQ', 'Avg kWh/month', 'Trend %', 'Visits', 'Result of visits'].join(','),
        ...siteList.map(r => [r.x.s.site_code, r.x.grid, r.x.co, r.x.sup, r.x.hq ?? '', ...months.map(k => r.x.months[k] ?? ''), Math.round(r.billed), Math.round(r.excess), Math.round(r.excess * RATE), r.x.aboveMonths, Math.round(r.avg), r.trend == null ? '' : (100 * r.trend).toFixed(1), r.x.visits, r.x.res ? RESULT[r.x.res.kind].label : 'Not visited'].map(esc).join(','))];
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv' }));
    a.download = `MeterGuard_History_${hView === 'month' ? 'Monthwise' : 'Sitewise'}_${name}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  const avgOf = (xs: typeof hRows) => { const b = xs.filter(x => x.n); return b.length ? b.reduce((t, x) => t + x.billed / x.n, 0) / b.length : 0; }; // avg kWh per billed site
  const last3 = avgOf(hRows.slice(-span / 2)), prev3 = avgOf(hRows.slice(0, span / 2));

  // ---------- current month
  const fixEarly = useMemo(() => S.filter(x => x.atRisk && !x.suspect).sort((a, b) => Number(a.readDone) - Number(b.readDone) || (a.readAt ?? 9e15) - (b.readAt ?? 9e15) || b.fExcess - a.fExcess), [S]);
  const notYetRead = fixEarly.filter(x => !x.readDone);

  // ---------- visited findings
  const visited = S.filter(x => x.res);
  const rc = (k: ResultKind) => visited.filter(x => x.res!.kind === k);
  const recoverOf = (x: SiteRow) => x.res && ['theft', 'disco', 'high'].includes(x.res.kind) && x.res.nextBill != null && x.res.hqMonth ? Math.max(0, x.res.nextBill - x.res.hqMonth) : 0;
  const foundList = visited.filter(x => found === 'all' || x.res!.kind === found).sort((a, b) => RESULT[a.res!.kind].order - RESULT[b.res!.kind].order || recoverOf(b) - recoverOf(a));

  // ---------- improvement plan (what to fix early)
  const plan = useMemo(() => {
    if (!G) return [];
    const codes = (xs: SiteRow[]) => xs.slice(0, 8).map(x => x.s.site_code).join(', ') + (xs.length > 8 ? ` +${xs.length - 8}` : '');
    const kw = (xs: SiteRow[], f: (x: SiteRow) => number) => xs.reduce((t, x) => t + f(x), 0);
    const p: { n: number; title: string; detail: string; kwh: number; tone: string; who: string }[] = [];
    const theft = rc('theft'); if (theft.length) p.push({ n: theft.length, title: `Remove CP theft at ${theft.length} site${theft.length > 1 ? 's' : ''}`, detail: `Theft marked on the last visit: ${codes(theft)}. Remove the connection with the security supervisor, photograph before/after and re-read in 7 days.`, kwh: kw(theft, recoverOf), tone: '#a32d2d', who: 'CO + security supervisor' });
    const before = notYetRead.filter(x => !x.visitsThisMonth);
    if (before.length) { const first = before.find(x => x.readAt)?.readAt; p.push({ n: before.length, title: `Visit ${before.length} at-risk site${before.length > 1 ? 's' : ''} before their DISCO reading`, detail: `Forecast above HQ and not visited this month${first ? ` — first reading ${dLabel(first)}` : ''}: ${codes(before)}. Check CP wiring, extra load and meter seal before the meter is read.`, kwh: kw(before, x => x.fExcess), tone: '#9a5b00', who: 'CO' }); }
    const high = rc('high'); if (high.length) p.push({ n: high.length, title: `Find the extra load at ${high.length} above-HQ site${high.length > 1 ? 's' : ''}`, detail: `Usage above HQ with no theft marked: ${codes(high)}. Check ACs, new equipment, tenant load, DG/CP changeover; if no reason, re-visit with security as suspected theft.`, kwh: kw(high, recoverOf), tone: '#9b2459', who: 'CO + MS GTL' });
    const disco = rc('disco'); if (disco.length) p.push({ n: disco.length, title: `Raise DISCO bill correction for ${disco.length} site${disco.length > 1 ? 's' : ''}`, detail: `Bill higher than the meter advanced: ${codes(disco)}. Submit our visit readings and photos for detection/estimated-unit correction.`, kwh: kw(disco, recoverOf), tone: '#185fa5', who: 'Regional billing' });
    const chronicNever = chronic.filter(x => !x.visits); if (chronicNever.length) p.push({ n: chronicNever.length, title: `Visit ${chronicNever.length} chronic site${chronicNever.length > 1 ? 's' : ''} never visited`, detail: `Above HQ in ${chronicMin}+ of the last ${span} months and no field visit yet: ${codes(chronicNever)}.`, kwh: kw(chronicNever, x => x.billed != null && x.hq ? Math.max(0, x.billed - x.hq) : 0), tone: '#5b3aa0', who: 'CO' });
    const need2 = rc('need2'); if (need2.length) p.push({ n: need2.length, title: `Second visit at ${need2.length} site${need2.length > 1 ? 's' : ''}`, detail: `Only one visit, usage cannot be measured: ${codes(need2)}. Re-read 1–7 days later.`, kwh: 0, tone: '#5b3aa0', who: 'CO' });
    const data = S.filter(x => x.noRef || x.pdfMissing || x.suspect); if (data.length) p.push({ n: data.length, title: `Fix bill data at ${data.length} site${data.length > 1 ? 's' : ''}`, detail: `${S.filter(x => x.noRef).length} without reference no., ${S.filter(x => x.pdfMissing).length} bill PDF missing, ${S.filter(x => x.suspect).length} bill >10× HQ to verify — without data the grid can't be tracked.`, kwh: 0, tone: '#55707a', who: 'Regional support' });
    return p;
  }, [G, S, notYetRead, chronic, chronicMin, span]);

  function exportCsv() {
    const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ['Grid', 'Site', 'CO', 'Supervisor', 'HQ kWh', ...months.map(mLabel), 'Months above HQ', 'Reading date (this month)', 'Read already', 'Forecast kWh', 'Forecast basis', 'Forecast above HQ kWh', 'Visits', 'Visits this month', 'Result of visits', 'Action'];
    const lines = [head.join(','), ...S.map(x => [x.grid, x.s.site_code, x.co, x.sup, x.hq ?? '', ...months.map(k => x.months[k] ?? ''), x.aboveMonths, x.readAt ? dLabel(x.readAt) : '', x.readDone ? 'Yes' : 'No', x.forecast == null ? '' : Math.round(x.forecast), x.basis, Math.round(x.fExcess), x.visits, x.visitsThisMonth, x.res ? RESULT[x.res.kind].label : 'Not visited', x.res?.action ?? ''].map(esc).join(','))];
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv' }));
    a.download = `MeterGuard_Grid_${sel}_${curKey}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  const kpi = (label: string, value: string, sub: string, c: [string, string]) => <div className="ga-k" style={{ background: c[0] }}><span style={{ color: c[1] }}>{label}</span><b>{value}</b><small>{sub}</small></div>;
  const maxH = Math.max(1, ...hRows.map(x => Math.max(x.billed, x.hq)));
  const heatMax = Math.max(0.01, ...grids.flatMap(g => g.histEx.map((e, i) => { const hq = g.ss.reduce((t, x) => t + (x.months[months[i]] != null && x.hq ? x.hq : 0), 0); return hq ? e / hq : 0; })));
  const pick = (g: string) => { setSel(g); setPicked(true); };

  return <section className="ga">
    <style>{`.ga{display:grid;gap:14px}.ga h3{margin:0;font-size:14px;color:#0f3d33;letter-spacing:.03em}.ga h2{margin:0;font-size:20px;color:#10231f}
.ga .ga-grids{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.ga .ga-g{text-align:left;font:inherit;cursor:pointer;background:#fff;border:1px solid #d8e7e2;border-radius:14px;padding:10px 12px;display:grid;gap:2px;position:relative}
.ga .ga-g.on{border:2px solid #0f3d33;background:#f2faf6}.ga .ga-g b{font-size:17px}.ga .ga-g small{font-size:11.5px;color:#40585a}.ga .ga-g em{position:absolute;top:8px;right:10px;font-style:normal;font-size:10px;font-weight:800;border-radius:10px;padding:2px 7px;color:#fff}
.ga .ga-plan{background:linear-gradient(135deg,#fff7f2,#fff);border:1px solid #f1c9b4;border-radius:16px;padding:14px 16px;display:grid;gap:10px}.ga .ga-plan ol{margin:0;padding:0;list-style:none;display:grid;gap:8px}.ga .ga-plan li{display:grid;grid-template-columns:34px 1fr 150px;gap:12px;align-items:start;background:#fff;border:1px solid #eee3dc;border-radius:12px;padding:10px 12px}
.ga .ga-plan .no{width:30px;height:30px;border-radius:50%;color:#fff;display:grid;place-items:center;font-weight:800}.ga .ga-plan li b{font-size:14px;color:#10231f}.ga .ga-plan li p{margin:3px 0 0;font-size:12.5px;color:#40585a;line-height:1.45}.ga .ga-plan .imp{text-align:right;font-size:12px;color:#40585a}.ga .ga-plan .imp b{display:block;font-size:16px}
.ga .ga-tabs{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.ga .ga-tabs button{border:2px solid #d8e7e2;background:#fff;border-radius:14px;padding:12px 16px;font:inherit;font-size:16px;font-weight:800;color:#33504a;cursor:pointer;text-align:left}.ga .ga-tabs button small{display:block;font-size:12px;font-weight:600;color:#55707a;margin-top:2px}.ga .ga-tabs button.on{background:#0f3d33;border-color:#0f3d33;color:#fff}.ga .ga-tabs button.on small{color:#cfe7dd}
.ga .span{display:flex;gap:6px;align-items:center;font-size:12.5px;font-weight:700;color:#33504a}.ga .span button{border:1px solid #d8e7e2;background:#fff;border-radius:16px;padding:4px 12px;cursor:pointer;font:inherit}.ga .span button.on{background:#0f6e56;color:#fff;border-color:#0f6e56}
.ga .ga-k{border-radius:14px;padding:11px 13px;display:grid;gap:3px}.ga .ga-k span{font-size:10.5px;font-weight:800;letter-spacing:.05em}.ga .ga-k b{font-size:23px;color:#10231f;font-variant-numeric:tabular-nums;line-height:1.15}.ga .ga-k small{font-size:11.5px;color:#40585a}
.ga .ga-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:10px}.ga .ga-card{background:#fff;border:1px solid #d8e7e2;border-radius:16px;padding:14px 16px}.ga .ga-two{display:grid;grid-template-columns:1.1fr .9fr;gap:14px}
.ga .ga-tw{overflow-x:auto;margin-top:8px}.ga table{width:100%;border-collapse:collapse;font-size:12.5px}.ga th{font-size:10.5px;color:#55707a;text-align:right;padding:7px 8px;white-space:nowrap;background:#f6faf8}.ga td{padding:7px 8px;border-top:1px solid #eef3f1;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.ga th.t,.ga td.t{text-align:left}.ga .r{color:#a32d2d;font-weight:700}.ga .g{color:#0f6e56;font-weight:700}.ga .m{color:#94a3a8}.ga .chip{display:inline-block;border-radius:12px;padding:2px 8px;font-size:11.5px;font-weight:700}
.ga .ga-bars{display:flex;align-items:end;gap:6px;height:180px;border-bottom:1px solid #d8e7e2;padding-top:18px}.ga .ga-bars>div{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:end;height:100%;position:relative}.ga .ga-bars .c{width:62%;border-radius:6px 6px 0 0}.ga .ga-bars .h{position:absolute;left:6%;right:6%;border-top:3px dashed #0f3d33}.ga .ga-bars em{font-style:normal;font-size:10px;font-weight:700;white-space:nowrap}.ga .ga-bars small{font-size:11px;color:#40585a;margin-top:3px}
.ga .heat td{text-align:center;font-weight:700;font-size:12px}.ga .rk{display:flex;gap:8px;flex-wrap:wrap}.ga .rk button{font:inherit;text-align:left;border:1px solid transparent;border-left:5px solid;border-radius:12px;padding:8px 12px;cursor:pointer;display:grid;gap:1px;min-width:130px}.ga .rk button.on{box-shadow:0 0 0 2px #10231f55}.ga .rk span{font-size:10.5px;font-weight:800}.ga .rk b{font-size:22px}
@media(max-width:1000px){.ga .ga-two{grid-template-columns:1fr}.ga .ga-plan li{grid-template-columns:34px 1fr}.ga .ga-plan .imp{grid-column:2;text-align:left}}`}</style>

    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'end', gap: 10, flexWrap: 'wrap' }}>
      <div><h3>GRID ANALYSIS · {region.toUpperCase()}</h3><small style={{ color: '#55707a' }}>Grids ranked by risk: forecast kWh above HQ this month + average excess of the last 3 months. Pick a grid.</small></div>
      {G && <button type="button" onClick={exportCsv} style={{ minHeight: 36, padding: '0 14px', borderRadius: 10, border: 0, background: '#0f6e56', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>Export grid {G.grid}</button>}
    </div>
    {err && <div className="notice">Some billing data could not be loaded: {err}</div>}
    <div className="ga-grids">{grids.map((g, i) => <button type="button" key={g.grid} className={'ga-g' + (g.grid === sel ? ' on' : '')} onClick={() => pick(g.grid)}>
      {i === 0 && <em style={{ background: '#a32d2d' }}>WORST</em>}{i === 1 && <em style={{ background: '#d97a2b' }}>#2</em>}
      <b>{g.grid}</b><small>{g.ss.length} sites · {g.atRisk} at risk</small><small><b style={{ fontSize: 13, color: '#a32d2d' }}>{n0(g.fx)}</b> kWh forecast above HQ</small><small>{g.never} never visited · {g.act} need action</small></button>)}</div>

    {G && <>
      <div className="ga-tabs">
        <button type="button" className={tab === 'hist' ? 'on' : ''} onClick={() => setTab('hist')}>1 · Historical<small>{mLabel(months[0])} – {mLabel(months[months.length - 1])} bills vs HQ</small></button>
        <button type="button" className={tab === 'now' ? 'on' : ''} onClick={() => setTab('now')}>2 · Current month<small>{mLabel(curKey)} · fix before the DISCO reading</small></button>
        <button type="button" className={tab === 'found' ? 'on' : ''} onClick={() => setTab('found')}>3 · Visited findings<small>what the field visits found</small></button>
      </div>

      {tab === 'hist' && <>
        <div className="span" style={{ flexWrap: 'wrap', gap: 14 }}>
          <span>Period: {([12, 6] as const).map(n => <button type="button" key={n} className={span === n ? 'on' : ''} onClick={() => setSpan(n)}>Last {n} months</button>)}</span>
          <span>Scope: <button type="button" className={hScope === 'grid' ? 'on' : ''} onClick={() => setHScope('grid')}>Grid {G.grid}</button><button type="button" className={hScope === 'all' ? 'on' : ''} onClick={() => setHScope('all')}>All grids ({region})</button></span>
          <span>View: <button type="button" className={hView === 'month' ? 'on' : ''} onClick={() => setHView('month')}>Month-wise</button><button type="button" className={hView === 'site' ? 'on' : ''} onClick={() => setHView('site')}>Site-wise</button></span>
          <button type="button" onClick={exportHist} style={{ marginLeft: 'auto', minHeight: 32, padding: '0 14px', borderRadius: 9, border: 0, background: '#0f6e56', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>Export {hView === 'month' ? 'month-wise' : 'site-wise'}</button>
        </div>
        <div className="ga-kpis">
          {kpi(`TOTAL EXCESS · ${span} MONTHS`, n0(hRows.reduce((t, x) => t + x.excess, 0)) + ' kWh', `PKR ${pkr(hRows.reduce((t, x) => t + x.excess, 0) * RATE)} above HQ`, ['#fff5f5', '#a32d2d'])}
          {kpi('AVG BILLED / MONTH', n0(hRows.reduce((t, x) => t + x.billed, 0) / Math.max(1, hRows.filter(x => x.n).length)) + ' kWh', `HQ ${n0(hRows.reduce((t, x) => t + x.hq, 0) / Math.max(1, hRows.filter(x => x.n).length))} kWh`, ['#e8f3fd', '#185fa5'])}
          {kpi('AVG EXCESS / MONTH', n0(hRows.reduce((t, x) => t + x.excess, 0) / Math.max(1, hRows.filter(x => x.n).length)) + ' kWh', `PKR ${pkr(hRows.reduce((t, x) => t + x.excess, 0) / Math.max(1, hRows.filter(x => x.n).length) * RATE)} per month`, ['#fdecec', '#a32d2d'])}
          {kpi('MONTHS ABOVE HQ', `${hRows.filter(x => x.n && x.excess > x.hq * 0.1).length} of ${hRows.filter(x => x.n).length}`, 'excess >10% of HQ', ['#fdf1e3', '#9a5b00'])}
          {kpi('TREND', prev3 ? `${last3 >= prev3 ? '+' : ''}${Math.round(100 * (last3 / prev3 - 1))}%` : '—', `avg bill per site, last ${span / 2} months vs ${span / 2} before`, [last3 > prev3 ? '#fdecec' : '#e7f6ef', last3 > prev3 ? '#a32d2d' : '#0f6e56'])}
          {kpi('CHRONIC SITES', n0(chronic.length), `above HQ in ${chronicMin}+ of ${span} months · ${chronic.filter(x => !x.visits).length} never visited`, ['#f3ecfb', '#5b3aa0'])}
        </div>
        {hView === 'month' ? <>
        <div className="ga-two">
          <div className="ga-card"><h3>BILLED kWh vs HQ · {hScope === 'all' ? region.toUpperCase() : 'GRID ' + G.grid} · by bill month</h3>
            <div className="ga-bars">{hRows.map(x => <div key={x.k}><em>{x.n ? (x.billed >= 1e5 ? Math.round(x.billed / 1e3) + 'k' : n0(x.billed)) : '—'}</em>
              <div className="c" style={{ height: `${x.n ? Math.max(2, 140 * x.billed / maxH) : 2}px`, background: x.n && x.excess > x.hq * 0.1 ? '#d9534f' : x.n ? '#0f6e56' : '#e3ece9' }} />
              {x.n > 0 && <i className="h" style={{ bottom: `${140 * x.hq / maxH + 17}px` }} />}<small>{mLabel(x.k)}</small></div>)}</div>
          </div>
          <div className="ga-card"><h3>ALL GRIDS · % ABOVE HQ BY MONTH</h3>
            <div className="ga-tw"><table className="heat"><thead><tr><th className="t">Grid</th>{months.map(k => <th key={k} style={{ textAlign: 'center' }}>{mLabel(k)}</th>)}</tr></thead>
              <tbody>{grids.map(g => <tr key={g.grid} style={{ cursor: 'pointer' }} onClick={() => pick(g.grid)}><td className="t"><b style={{ color: g.grid === sel ? '#0f6e56' : undefined }}>{g.grid}</b></td>{months.map((k, i) => {
                const hq = g.ss.reduce((t, x) => t + (x.months[k] != null && x.hq && !(x.months[k] > x.hq * 10) ? x.hq : 0), 0), r = hq ? g.histEx[i] / hq : 0, a = Math.min(1, r / heatMax);
                return <td key={k} style={{ background: hq ? `rgba(217,83,79,${0.08 + a * 0.8})` : '#f4f6f5', color: a > 0.55 ? '#fff' : '#10231f' }}>{hq ? Math.round(100 * r) + '%' : '—'}</td>; })}</tr>)}</tbody></table></div>
            <small style={{ color: '#55707a', fontSize: 11.5 }}>Excess above HQ (site by site) as % of HQ, by bill month. Darker = worse. Click a grid.</small>
          </div>
        </div>
        <div className="ga-card"><h3>MONTH-WISE ANALYSIS · {hScope === 'all' ? region.toUpperCase() : 'GRID ' + G.grid}</h3>
          <div className="ga-tw"><table><thead><tr><th className="t">Bill month</th><th>Sites billed</th><th>Billed kWh</th><th>HQ kWh</th><th>Net vs HQ</th><th>Excess kWh (site by site)</th><th>PKR</th><th>Sites above HQ</th><th>Sites &gt;2× HQ</th><th>vs previous month</th><th className="t">Top sites by excess (kWh)</th></tr></thead>
            <tbody>{hRows.map((r, i) => { const p = hRows[i - 1], ch = p && p.billed && r.billed ? r.billed / p.billed - 1 : null;
              return <tr key={r.k}><td className="t"><b>{mLabel(r.k)}</b></td><td>{r.n || '—'}</td><td>{r.n ? n0(r.billed) : '—'}</td><td>{r.n ? n0(r.hq) : '—'}</td>
                <td className={r.hq && r.billed > r.hq * 1.1 ? 'r' : 'g'}>{r.hq ? `${r.billed >= r.hq ? '+' : ''}${Math.round(100 * (r.billed / r.hq - 1))}%` : '—'}</td>
                <td className={r.excess ? 'r' : 'g'}>{n0(r.excess)}</td><td>{pkr(r.excess * RATE)}</td><td>{r.above} <span className="m">({pc(r.above, r.n)}%)</span></td><td className={r.double ? 'r' : 'm'}>{r.double}</td>
                <td className={ch == null ? 'm' : ch > 0.05 ? 'r' : ch < -0.05 ? 'g' : ''}>{ch == null ? '—' : `${ch > 0 ? '▲ +' : '▼ '}${Math.round(100 * ch)}%`}</td>
                <td className="t" style={{ fontSize: 12 }}>{r.top.map(t => `${t[0]} (${n0(t[1])})`).join(' · ') || '—'}</td></tr>; })}
              <tr style={{ fontWeight: 800, background: '#f6faf8' }}><td className="t">{span} months</td><td>—</td><td>{n0(hRows.reduce((t, r) => t + r.billed, 0))}</td><td>{n0(hRows.reduce((t, r) => t + r.hq, 0))}</td><td>—</td><td className="r">{n0(hRows.reduce((t, r) => t + r.excess, 0))}</td><td>{pkr(hRows.reduce((t, r) => t + r.excess, 0) * RATE)}</td><td>—</td><td>—</td><td>—</td><td className="t">—</td></tr>
            </tbody></table></div>
        </div>
        </> : <div className="ga-card">
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
            <h3>SITE-WISE ANALYSIS · {hScope === 'all' ? region.toUpperCase() : 'GRID ' + G.grid} · {n0(siteList.length)} sites</h3>
            <div className="span" style={{ flexWrap: 'wrap' }}>
              <input value={sq} onChange={e => setSq(e.target.value)} placeholder="Site, CO, supervisor, grid" style={{ minHeight: 32, borderRadius: 9, border: '1px solid #cfe0db', padding: '0 10px', font: 'inherit', fontWeight: 500 }} />
              Show: {([['above', 'Above HQ any month'], ['chronic', `Chronic (${chronicMin}+ months)`], ['all', 'All sites']] as const).map(([k, l]) => <button type="button" key={k} className={sFilter === k ? 'on' : ''} onClick={() => setSFilter(k)}>{l}</button>)}
              Sort: {([['excess', 'Excess'], ['months', 'Months above'], ['trend', 'Trend'], ['site', 'Site']] as const).map(([k, l]) => <button type="button" key={k} className={sSort === k ? 'on' : ''} onClick={() => setSSort(k)}>{l}</button>)}
            </div>
          </div>
          <div className="ga-tw" style={{ maxHeight: 640, overflowY: 'auto' }}><table><thead style={{ position: 'sticky', top: 0, zIndex: 1 }}><tr><th className="t">Site</th>{hScope === 'all' && <th className="t">Grid</th>}<th className="t">CO</th><th className="t">Supervisor</th><th>HQ</th>{months.map(k => <th key={k}>{mLabel(k)}</th>)}<th>{span}m excess</th><th>PKR</th><th>Months above</th><th>Trend</th><th className="t">Visits</th></tr></thead>
            <tbody>{siteList.slice(0, sShown).map(r => { const x = r.x; return <tr key={x.s.id}><td className="t"><b>{x.s.site_code}</b></td>{hScope === 'all' && <td className="t">{x.grid}</td>}<td className="t">{x.co}</td><td className={'t' + (x.sup === '-' ? ' m' : '')}>{x.sup}</td><td>{n0(x.hq)}</td>
              {months.map(k => { const v = x.months[k], bad = v != null && x.hq && v > x.hq * 1.1 && v <= x.hq * 10, odd = v != null && x.hq && v > x.hq * 10;
                return <td key={k} style={{ background: bad ? (v > x.hq! * 1.5 ? '#f6c9c7' : '#fde5e3') : v != null && x.hq ? '#eef8f2' : undefined, color: odd ? '#3b3f8f' : undefined }} title={odd ? 'bill >10× HQ — data to check' : undefined}>{v == null ? '—' : n0(v)}</td>; })}
              <td className={r.excess ? 'r' : 'g'}>{n0(r.excess)}</td><td>{pkr(r.excess * RATE)}</td><td><b>{x.aboveMonths}/{x.billedMonths}</b></td>
              <td className={r.trend == null ? 'm' : r.trend > 0.05 ? 'r' : r.trend < -0.05 ? 'g' : ''}>{r.trend == null ? '—' : `${r.trend > 0 ? '+' : ''}${Math.round(100 * r.trend)}%`}</td>
              <td className="t">{x.res ? <span className="chip" style={{ background: RESULT[x.res.kind].bg, color: RESULT[x.res.kind].ink }}>{x.visits} · {RESULT[x.res.kind].label.split(' — ')[0]}</span> : <span className="chip" style={{ background: '#fdecec', color: '#a32d2d' }}>Never visited</span>}</td></tr>; })}</tbody></table></div>
          {siteList.length > sShown && <button type="button" onClick={() => setSShown(n => n + 100)} style={{ marginTop: 10, minHeight: 34, padding: '0 14px', borderRadius: 9, border: '1px solid #cfe0db', background: '#fff', cursor: 'pointer', fontWeight: 700 }}>Show more ({siteList.length - sShown} left)</button>}
          <small style={{ display: 'block', marginTop: 6, color: '#55707a', fontSize: 11.5 }}>Red = bill &gt;10% above HQ (darker &gt;50%), green = within HQ, blue = bill &gt;10× HQ (data to check, left out of totals). Trend = average bill of the later half of the period vs the earlier half.</small>
        </div>}
      </>}

      {tab === 'now' && <>
        <div className="ga-plan">
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'baseline' }}>
            <h2>Grid {G.grid} · what to fix early, before the bill is read</h2>
            <span style={{ fontSize: 13, color: '#9a5b00', fontWeight: 700 }}>Forecast this month: {n0(S.reduce((t, x) => t + (x.forecast != null && x.hq ? x.forecast : 0), 0))} kWh vs HQ {n0(S.reduce((t, x) => t + (x.forecast != null && x.hq ? x.hq : 0), 0))} · {n0(G.fx)} kWh above (PKR {pkr(G.fx * RATE)})</span>
          </div>
          {!plan.length ? <p style={{ margin: 0 }}>Nothing urgent in this grid.</p> :
            <ol>{plan.map((p, i) => <li key={i}><span className="no" style={{ background: p.tone }}>{i + 1}</span><div><b>{p.title}</b><p>{p.detail}</p></div>
              <div className="imp">{p.kwh ? <><b style={{ color: p.tone }}>~{n0(p.kwh)} kWh</b>per month · PKR {pkr(p.kwh * RATE)}</> : <b style={{ fontSize: 13 }}>&nbsp;</b>}<div>Owner: {p.who}</div></div></li>)}</ol>}
        </div>

        <div className="ga-kpis">
          {kpi('FORECAST ABOVE HQ', n0(G.fx) + ' kWh', `PKR ${pkr(G.fx * RATE)} if nothing is fixed`, ['#fdecec', '#a32d2d'])}
          {kpi('SITES AT RISK', n0(fixEarly.length), 'forecast >10% above HQ', ['#fdf1e3', '#9a5b00'])}
          {kpi('STILL TIME TO FIX', n0(notYetRead.length), 'at-risk sites not read yet this month', ['#e7f6ef', '#0f6e56'])}
          {kpi('NOT VISITED THIS MONTH', n0(notYetRead.filter(x => !x.visitsThisMonth).length), 'of the at-risk sites not read yet', ['#fff5f5', '#a32d2d'])}
          {kpi('ALREADY READ', n0(fixEarly.filter(x => x.readDone).length), 'at-risk sites — fix now for next month', ['#f3ecfb', '#5b3aa0'])}
        </div>
        <div className="ga-card"><h3>FIX EARLY · AT-RISK SITES IN ORDER OF READING DATE</h3>
          {!fixEarly.length ? <p style={{ fontSize: 13 }}>No site is forecast above HQ this month.</p> : <div className="ga-tw"><table><thead><tr><th className="t">Site</th><th className="t">CO</th><th className="t">Supervisor</th><th className="t">DISCO reading</th><th>Forecast kWh</th><th>HQ kWh</th><th>Above HQ</th><th className="t">Forecast from</th><th>Visits (this month)</th><th className="t">Do before reading</th></tr></thead>
            <tbody>{fixEarly.map(x => { const days = x.readAt ? Math.round((x.readAt - now) / DAY) : null;
              return <tr key={x.s.id}><td className="t"><b>{x.s.site_code}</b></td><td className="t">{x.co}</td><td className={'t' + (x.sup === '-' ? ' m' : '')}>{x.sup}</td>
                <td className="t">{x.readDone ? <span className="chip" style={{ background: '#eef0fb', color: '#3b3f8f' }}>read ~{x.readAt ? dLabel(x.readAt) : ''} · bill pending</span> : x.readAt ? <span className="chip" style={{ background: days != null && days <= 3 ? '#fdecec' : '#fdf1e3', color: days != null && days <= 3 ? '#a32d2d' : '#9a5b00' }}>{dLabel(x.readAt)} · {days != null && days >= 0 ? `${days} d left` : 'due'}</span> : '—'}</td>
                <td>{n0(x.forecast)}</td><td>{n0(x.hq)}</td><td className="r">+{n0(x.fExcess)} ({pc(x.fExcess, x.hq!)}%)</td><td className="t" style={{ fontSize: 11.5 }}>{x.basis}</td>
                <td className={x.visitsThisMonth ? 'g' : 'r'}>{x.visits} ({x.visitsThisMonth})</td>
                <td className="t" style={{ whiteSpace: 'normal', minWidth: 260, fontSize: 12 }}>{x.res && ACTION.includes(x.res.kind) && x.res.kind !== 'need2' ? x.res.action : x.readDone ? 'Already read: check the bill when it comes; fix the site now so next month is at HQ.' : !x.visitsThisMonth ? 'Visit now: check CP wiring, extra load, meter seal; record all 3 registers.' : 'Re-visit: usage still above HQ — find the load before the reading.'}</td></tr>; })}</tbody></table></div>}
          <small style={{ color: '#55707a', fontSize: 11.5 }}>Reading date = same day as the site's last DISCO reading. Forecast = latest visit rate × 30 when visited in the last 35 days, otherwise the last bill.</small>
        </div>
      </>}

      {tab === 'found' && <>
        <div className="rk">
          <button type="button" className={found === 'all' ? 'on' : ''} style={{ background: '#f4f7f6', borderLeftColor: '#0f3d33' }} onClick={() => setFound('all')}><span style={{ color: '#0f3d33' }}>VISITED SITES</span><b>{visited.length}</b><small>{pc(visited.length, S.length)}% of {S.length} · {G.never} never</small></button>
          {(Object.keys(RESULT) as ResultKind[]).sort((a, b) => RESULT[a].order - RESULT[b].order).map(k => { const xs = rc(k), kwh = xs.reduce((t, x) => t + recoverOf(x), 0);
            return <button type="button" key={k} disabled={!xs.length} className={found === k ? 'on' : ''} style={{ background: RESULT[k].bg, borderLeftColor: RESULT[k].ink, opacity: xs.length ? 1 : .45 }} onClick={() => setFound(found === k ? 'all' : k)}>
              <span style={{ color: RESULT[k].ink }}>{RESULT[k].label.split(' — ')[0].toUpperCase()}</span><b>{xs.length}</b><small>{kwh ? `~${n0(kwh)} kWh/month` : ' '}</small></button>; })}
        </div>
        <div className="ga-card"><h3>WHAT THE VISITS FOUND · GRID {G.grid}</h3>
          <div className="ga-tw"><table><thead><tr><th className="t">Site</th><th className="t">CO</th><th className="t">Supervisor</th><th>Visits</th><th className="t">Last visit</th><th className="t">Result</th><th>Usage / HQ per day</th><th>vs HQ</th><th>kWh/month to recover</th><th className="t">Action for normal billing</th></tr></thead>
            <tbody>{foundList.map(x => { const r = x.res!; return <tr key={x.s.id}><td className="t"><b>{x.s.site_code}</b></td><td className="t">{x.co}</td><td className={'t' + (x.sup === '-' ? ' m' : '')}>{x.sup}</td><td>{x.visits}</td><td className="t">{x.lastVisit ? dLabel(x.lastVisit) : '—'}</td>
              <td className="t"><span className="chip" style={{ background: RESULT[r.kind].bg, color: RESULT[r.kind].ink }}>{RESULT[r.kind].label.split(' — ')[0]}</span></td>
              <td>{r.perDay == null ? '—' : `${n0(r.perDay)} / ${r.hqDay ? n0(r.hqDay) : '—'}`}</td><td className={r.latestPct != null && r.latestPct > 0.1 ? 'r' : 'g'}>{r.latestPct == null ? '—' : `${r.latestPct > 0 ? '+' : ''}${Math.round(100 * r.latestPct)}%`}</td>
              <td>{recoverOf(x) ? n0(recoverOf(x)) : '—'}</td><td className="t" style={{ whiteSpace: 'normal', minWidth: 280, fontSize: 12 }}>{r.action}</td></tr>; })}</tbody></table></div>
        </div>
      </>}
    </>}
  </section>;
}
