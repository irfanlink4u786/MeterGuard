import { useMemo, useState } from 'react';
import type { ReconCycle, ReconReading, ReconSite } from './SiteRecon';

// Never visited — sites in scope with no field visit recorded (or none in the chosen month), so the teams know
// where to go next. Highest bill against HQ comes first. CO is the first owner; the security supervisor comes
// from the guarded-site list (C1 and C6) and shows '-' where the site has none.

export type NeverRow = { site: ReconSite; co: string; gtl: string; hq: number | null; lastBilled: number | null; cycle: ReconCycle | null };

const H = 3600e3;
const n0 = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString('en-US');
const monthKey = (iso: string) => new Date(Date.parse(iso) + 5 * H).toISOString().slice(0, 7); // PKT month
const monthLabel = (k: string) => new Date(k + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Karachi' });
const sup = (r: NeverRow) => (r.site.security_supervisor || '').trim() || '-';

export default function NeverVisited({ rows, readings, onEvidence, regionName }: {
  rows: NeverRow[]; readings: ReconReading[]; onEvidence: (siteId: string) => void; regionName: string;
}) {
  const [month, setMonth] = useState('never');
  const [co, setCo] = useState('All');
  const [supervisor, setSupervisor] = useState('All');
  const [shown, setShown] = useState(60);

  const visits = useMemo(() => {
    const m = new Map<string, { last: number; months: Set<string> }>();
    for (const v of readings) {
      if (String(v.id).startsWith('bill-')) continue;
      const id = String(v.site_id), t = Date.parse(v.reading_at), e = m.get(id) || { last: 0, months: new Set<string>() };
      e.last = Math.max(e.last, t); e.months.add(monthKey(v.reading_at)); m.set(id, e);
    }
    return m;
  }, [readings]);

  const months = useMemo(() => {
    const s = new Set<string>([monthKey(new Date().toISOString())]);
    for (const e of visits.values()) for (const k of e.months) s.add(k);
    return [...s].sort().reverse();
  }, [visits]);

  // Not visited: never at all, or not in the chosen month.
  const notVisited = useMemo(() => rows.filter(r => {
    const e = visits.get(String(r.site.id));
    return month === 'never' ? !e : !e || !e.months.has(month);
  }), [rows, visits, month]);

  const ratio = (r: NeverRow) => r.lastBilled != null && r.hq ? r.lastBilled / r.hq - 1 : null;
  const list = useMemo(() => notVisited
    .filter(r => (co === 'All' || r.co === co) && (supervisor === 'All' || sup(r) === supervisor))
    .sort((a, b) => (ratio(b) ?? -9) - (ratio(a) ?? -9) || (b.lastBilled ?? -1) - (a.lastBilled ?? -1) || a.site.site_code.localeCompare(b.site.site_code, undefined, { numeric: true })),
  [notVisited, co, supervisor]);

  const byCo = useMemo(() => {
    const m = new Map<string, number>(); for (const r of notVisited) m.set(r.co, (m.get(r.co) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [notVisited]);
  const sups = useMemo(() => [...new Set(notVisited.map(sup))].sort((a, b) => a === '-' ? 1 : b === '-' ? -1 : a.localeCompare(b)), [notVisited]);

  const withBill = list.filter(r => r.lastBilled != null).length;
  const aboveHq = list.filter(r => (ratio(r) ?? 0) > 0.1).length;
  const noSup = list.filter(r => sup(r) === '-').length;
  const label = month === 'never' ? 'NEVER VISITED' : `NOT VISITED IN ${monthLabel(month).toUpperCase()}`;
  const kpis = [
    { label, value: n0(list.length), sub: `of ${n0(rows.length)} sites (${rows.length ? Math.round(100 * list.length / rows.length) : 0}%)`, c: ['#fdecec', '#a32d2d'] },
    { label: 'HAVE A BILL', value: n0(withBill), sub: 'last billed kWh known', c: ['#e8f3fd', '#185fa5'] },
    { label: 'BILL > HQ +10%', value: n0(aboveHq), sub: 'visit these first', c: ['#fdf1e3', '#9a5b00'] },
    { label: 'COs', value: n0(new Set(list.map(r => r.co)).size), sub: 'with sites to visit', c: ['#e7f6ef', '#0f6e56'] },
    { label: 'NO SUPERVISOR', value: n0(noSup), sub: "shown as '-'", c: ['#f3ecfb', '#5b3aa0'] },
  ];

  function exportCsv() {
    const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ['Site', 'Sub-region', 'Grid', 'CO', 'Supervisor', 'Guard', 'MS GTL', 'Last bill month', 'Bill read on', 'Last billed kWh', 'HQ kWh', 'Bill vs HQ %', 'Last visit'];
    const lines = [head.join(',')];
    for (const r of list) {
      const e = visits.get(String(r.site.id)), q = ratio(r);
      lines.push([r.site.site_code, r.site.sub_region, r.site.grid, r.co, sup(r), r.site.guard_name || '-', r.gtl,
        r.cycle?.billing_month?.slice(0, 7) || '', r.cycle?.reading_date ? day(r.cycle.reading_date) : '', r.lastBilled ?? '', r.hq ?? '',
        q == null ? '' : (100 * q).toFixed(1), e ? day(new Date(e.last).toISOString()) : 'Never'].map(esc).join(','));
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv' }));
    a.download = `MeterGuard_Not_Visited_${regionName}_${month}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  return <div className="nv">
    <style>{`.nv{display:grid;gap:12px}.nv .nv-tools{display:flex;gap:10px;flex-wrap:wrap;align-items:end}.nv .nv-tools label{display:grid;gap:4px;font-size:11px;font-weight:700;color:#33504a}
.nv .nv-tools select{min-height:38px;padding:6px 10px;border-radius:9px;border:1px solid #cfe0db;max-width:240px}
.nv .nv-kpis{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}.nv .nv-kpis>div{border-radius:14px;padding:12px 14px;display:grid;gap:3px}.nv .nv-kpis span{font-size:11px;font-weight:800;letter-spacing:.04em}.nv .nv-kpis b{font-size:26px;color:#10231f;font-variant-numeric:tabular-nums}.nv .nv-kpis small{font-size:12px;color:#40585a}
.nv .nv-co{display:flex;gap:6px;flex-wrap:wrap}.nv .nv-co button{border:1px solid #d8e7e2;background:#fff;border-radius:18px;padding:5px 11px;font-size:12.5px;cursor:pointer}.nv .nv-co button.on{background:#0f3d33;color:#fff;border-color:#0f3d33}.nv .nv-co b{margin-left:4px}
.nv .nv-wrap{overflow-x:auto;border:1px solid #d8e7e2;border-radius:14px;background:#fff}.nv table{width:100%;border-collapse:collapse;font-size:12.5px}.nv th{background:#f5faf8;text-align:left;font-size:11px;color:#55707a;padding:8px 10px;white-space:nowrap;position:sticky;top:0}
.nv td{padding:8px 10px;border-top:1px solid #eef3f1;white-space:nowrap;font-variant-numeric:tabular-nums}.nv td.site{font-weight:800}.nv .up{color:#a32d2d;font-weight:700}.nv .ok{color:#0f6e56;font-weight:700}.nv .dash{color:#94a3a8}
@media(max-width:900px){.nv .nv-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}`}</style>
    <div className="nv-tools">
      <label>NOT VISITED<select value={month} onChange={e => { setMonth(e.target.value); setShown(60); }}><option value="never">Never (no visit at all)</option>{months.map(m => <option key={m} value={m}>In {monthLabel(m)}</option>)}</select></label>
      <label>CO<select value={co} onChange={e => setCo(e.target.value)}><option value="All">All COs</option>{byCo.map(([c, n]) => <option key={c} value={c}>{c} ({n})</option>)}</select></label>
      <label>SUPERVISOR<select value={supervisor} onChange={e => setSupervisor(e.target.value)}><option value="All">All supervisors</option>{sups.map(s => <option key={s} value={s}>{s === '-' ? '- (none)' : s}</option>)}</select></label>
      <button type="button" className="recon-export" onClick={exportCsv}>Export list</button>
    </div>
    <div className="nv-kpis">{kpis.map(k => <div key={k.label} style={{ background: k.c[0] }}><span style={{ color: k.c[1] }}>{k.label}</span><b>{k.value}</b><small>{k.sub}</small></div>)}</div>
    {byCo.length > 1 && <div className="nv-co">{byCo.slice(0, 24).map(([c, n]) => <button type="button" key={c} className={co === c ? 'on' : ''} onClick={() => setCo(co === c ? 'All' : c)}>{c}<b>{n}</b></button>)}</div>}
    {!list.length ? <p>Every site in this selection has been visited{month === 'never' ? '' : ' in ' + monthLabel(month)}.</p> :
    <div className="nv-wrap"><table>
      <thead><tr><th>#</th><th>Site</th><th>Grid</th><th>CO</th><th>Supervisor</th><th>MS GTL</th><th>Last bill</th><th>Billed kWh</th><th>HQ kWh</th><th>Bill vs HQ</th>{month !== 'never' && <th>Last visit</th>}<th></th></tr></thead>
      <tbody>{list.slice(0, shown).map((r, i) => {
        const q = ratio(r), e = visits.get(String(r.site.id));
        return <tr key={r.site.id}>
          <td>{i + 1}</td><td className="site">{r.site.site_code}</td><td>{r.site.grid || '—'}</td>
          <td><b>{r.co}</b></td><td className={sup(r) === '-' ? 'dash' : ''}>{sup(r)}</td><td>{r.gtl}</td>
          <td>{r.cycle?.billing_month ? `${monthLabel(r.cycle.billing_month.slice(0, 7))}${r.cycle.reading_date ? ' · read ' + day(r.cycle.reading_date) : ''}` : <span className="dash">no bill</span>}</td>
          <td>{n0(r.lastBilled)}</td><td>{n0(r.hq)}</td>
          <td>{q == null ? '—' : <span className={q > 0.1 ? 'up' : 'ok'}>{q > 0 ? '+' : ''}{(100 * q).toFixed(0)}%</span>}</td>
          {month !== 'never' && <td>{e ? day(new Date(e.last).toISOString()) : 'Never'}</td>}
          <td><button type="button" className="recon-evidence" onClick={() => onEvidence(String(r.site.id))}>View</button></td>
        </tr>;
      })}</tbody>
    </table></div>}
    {list.length > shown && <button type="button" className="recon-export" onClick={() => setShown(n => n + 60)}>Show more ({list.length - shown} left)</button>}
  </div>;
}
