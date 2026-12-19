import { useMemo, useState } from 'react';
import type { ReconCycle, ReconReading, ReconSite } from './SiteRecon';

// All Visits — every field visit kept and analysed, whether the site's bill is old, new or missing.
// Sites with the most visits come first. Each visit is compared with the visit before it (kWh used × MF,
// kWh per day against HQ) and placed against the DISCO bill it follows, so no visit is wasted.

export type VisitRow = { site: ReconSite; co: string; gtl: string; mf: number; hq: number | null };
type Visit = ReconReading & { cp_theft_observed?: boolean | null; connection_status?: string | null; notes?: string | null; submission_source?: string | null };

const H = 3600e3;
const n0 = (v: number | null | undefined) => v == null || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString('en-US');
const n2 = (v: number | null | undefined) => v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
const monthKey = (iso: string) => new Date(Date.parse(iso) + 5 * H).toISOString().slice(0, 7); // PKT month
const monthLabel = (k: string) => new Date(k + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const stamp = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Karachi' });
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'Asia/Karachi' });

type SiteVisits = {
  r: VisitRow; visits: { v: Visit; used: number | null; hours: number | null; perDay: number | null; vsHq: number | null; bill: ReconCycle | null; afterBillDays: number | null }[];
  all: number; months: [string, number][]; last: number; bill: ReconCycle | null; beforeBill: number; afterBill: number;
};

export default function AllVisits({ rows, readings, cycles, onEvidence, regionName }: {
  rows: VisitRow[]; readings: ReconReading[]; cycles: ReconCycle[]; onEvidence: (siteId: string) => void; regionName: string;
}) {
  const [month, setMonth] = useState('all');
  const [repeatOnly, setRepeatOnly] = useState(false);
  const [shown, setShown] = useState(40);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  // Every real field visit (synthetic bill rows excluded), oldest first per site.
  const bySite = useMemo(() => {
    const m = new Map<string, Visit[]>();
    for (const r of readings) { if (String(r.id).startsWith('bill-')) continue; const a = m.get(String(r.site_id)) || []; a.push(r as Visit); m.set(String(r.site_id), a); }
    for (const a of m.values()) a.sort((x, y) => Date.parse(x.reading_at) - Date.parse(y.reading_at));
    return m;
  }, [readings]);
  const billsBySite = useMemo(() => {
    const m = new Map<string, ReconCycle[]>();
    for (const c of cycles) { if (!c.reading_date) continue; const a = m.get(String(c.site_id)) || []; a.push(c); m.set(String(c.site_id), a); }
    for (const a of m.values()) a.sort((x, y) => Date.parse(x.reading_date!) - Date.parse(y.reading_date!));
    return m;
  }, [cycles]);

  const months = useMemo(() => {
    const ids = new Set(rows.map(r => String(r.site.id))), s = new Set<string>();
    for (const [id, vs] of bySite) if (ids.has(id)) for (const v of vs) s.add(monthKey(v.reading_at));
    return [...s].sort().reverse();
  }, [rows, bySite]);

  const list: SiteVisits[] = useMemo(() => {
    const out: SiteVisits[] = [];
    for (const r of rows) {
      const allV = bySite.get(String(r.site.id)) || [];
      if (!allV.length) continue;
      const bills = billsBySite.get(String(r.site.id)) || [];
      const analysed = allV.map((v, i) => {
        const prev = i > 0 ? allV[i - 1] : null;
        const hours = prev ? (Date.parse(v.reading_at) - Date.parse(prev.reading_at)) / H : null;
        const used = prev && v.total_register != null && prev.total_register != null ? (Number(v.total_register) - Number(prev.total_register)) * r.mf : null;
        const perDay = used != null && hours && hours > 0 ? used / hours * 24 : null;
        const vsHq = perDay != null && r.hq ? perDay / (r.hq / 30) - 1 : null;
        const bill = [...bills].reverse().find(b => Date.parse(b.reading_date!) <= Date.parse(v.reading_at)) || null;
        const afterBillDays = bill ? (Date.parse(v.reading_at) - Date.parse(bill.reading_date!)) / (24 * H) : null;
        return { v, used, hours, perDay, vsHq, bill, afterBillDays };
      });
      const inWindow = month === 'all' ? analysed : analysed.filter(x => monthKey(x.v.reading_at) === month);
      if (!inWindow.length) continue;
      const mc = new Map<string, number>(); for (const v of allV) { const k = monthKey(v.reading_at); mc.set(k, (mc.get(k) || 0) + 1); }
      const bill = [...bills].reverse().find(b => b.baseline_total != null) || bills[bills.length - 1] || null;
      const billAt = bill ? Date.parse(bill.reading_date!) : null;
      out.push({
        r, visits: inWindow, all: allV.length, months: [...mc.entries()].sort((a, b) => a[0].localeCompare(b[0])),
        last: Date.parse(allV[allV.length - 1].reading_at), bill,
        beforeBill: billAt == null ? 0 : allV.filter(v => Date.parse(v.reading_at) < billAt).length,
        afterBill: billAt == null ? allV.length : allV.filter(v => Date.parse(v.reading_at) >= billAt).length,
      });
    }
    return out.filter(s => !repeatOnly || s.visits.length > 1)
      .sort((a, b) => b.visits.length - a.visits.length || b.all - a.all || b.last - a.last);
  }, [rows, bySite, billsBySite, month, repeatOnly]);

  const nowKey = monthKey(new Date().toISOString());
  const prevKey = (() => { const d = new Date(nowKey + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); })();
  const totalVisits = list.reduce((s, x) => s + x.visits.length, 0);
  const repeat = list.filter(x => x.visits.length > 1).length;
  const bothMonths = list.filter(x => x.months.some(m => m[0] === nowKey) && x.months.some(m => m[0] === prevKey)).length;
  const noNewBill = list.filter(x => !x.bill || x.afterBill === 0 || (x.bill && Date.parse(x.bill.reading_date!) < x.last - 35 * 24 * H)).length;
  const kpis = [
    { label: 'VISITS RECORDED', value: n0(totalVisits), sub: month === 'all' ? 'all months' : monthLabel(month), c: ['#e8f3fd', '#185fa5'] },
    { label: 'SITES VISITED', value: n0(list.length), sub: `of ${n0(rows.length)} sites`, c: ['#e7f6ef', '#0f6e56'] },
    { label: 'VISITED 2+ TIMES', value: n0(repeat), sub: list.length ? `${Math.round(100 * repeat / list.length)}% of visited sites` : '—', c: ['#f3ecfb', '#5b3aa0'] },
    { label: `${monthLabel(prevKey).toUpperCase()} & ${monthLabel(nowKey).toUpperCase()}`, value: n0(bothMonths), sub: 'sites visited in both months', c: ['#fdf1e3', '#9a5b00'] },
    { label: 'BILL OLD OR MISSING', value: n0(noNewBill), sub: 'visits still counted — rate from visit to visit', c: ['#fdecec', '#a32d2d'] },
  ];

  function exportCsv() {
    const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ['Site', 'Sub-region', 'Grid', 'CO', 'Supervisor', 'Visits (all)', 'Visit no.', 'Visit date & time (PKT)', 'Visited by', 'Mobile', 'Total register', 'Peak', 'Off-peak', 'MF', 'kWh since previous visit', 'Hours since previous visit', 'kWh per day', 'HQ kWh per day', 'vs HQ %', 'Follows bill month', 'Bill read on', 'Days after bill', 'CP theft', 'Source'];
    const lines = [head.join(',')];
    for (const s of list) s.visits.forEach((x, i) => lines.push([
      s.r.site.site_code, s.r.site.sub_region, s.r.site.grid, s.r.co, s.r.site.security_supervisor || '-', s.all, i + 1, stamp(x.v.reading_at), x.v.submitter_name, x.v.submitter_mobile,
      x.v.total_register, x.v.peak, x.v.off_peak, s.r.mf, x.used == null ? '' : Math.round(x.used), x.hours == null ? '' : x.hours.toFixed(1),
      x.perDay == null ? '' : x.perDay.toFixed(1), s.r.hq ? (s.r.hq / 30).toFixed(1) : '', x.vsHq == null ? '' : (100 * x.vsHq).toFixed(1),
      x.bill ? x.bill.billing_month.slice(0, 7) : 'before first bill', x.bill ? stamp(x.bill.reading_date!) : '', x.afterBillDays == null ? '' : x.afterBillDays.toFixed(1),
      x.v.cp_theft_observed == null ? '' : x.v.cp_theft_observed ? 'Yes' : 'No', x.v.submission_source || '',
    ].map(esc).join(',')));
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv' }));
    a.download = `MeterGuard_All_Visits_${regionName}_${month}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  return <div className="av">
    <style>{`.av{display:grid;gap:12px}.av .av-tools{display:flex;gap:10px;flex-wrap:wrap;align-items:end}.av .av-tools label{display:grid;gap:4px;font-size:11px;font-weight:700;color:#33504a}
.av .av-tools select{min-height:38px;padding:6px 10px;border-radius:9px;border:1px solid #cfe0db}.av .av-tools .chk{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;min-height:38px}
.av .av-kpis{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}.av .av-kpis>div{border-radius:14px;padding:12px 14px;display:grid;gap:3px}.av .av-kpis span{font-size:11px;font-weight:800;letter-spacing:.04em}.av .av-kpis b{font-size:26px;color:#10231f;font-variant-numeric:tabular-nums}.av .av-kpis small{font-size:12px;color:#40585a}
.av .av-card{border:1px solid #d8e7e2;border-radius:14px;background:#fff;overflow:hidden}.av .av-card header{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:12px 14px;background:#f5faf8;cursor:pointer}
.av .av-card header b.site{font-size:18px}.av .av-badge{background:#0f6e56;color:#fff;border-radius:20px;padding:3px 10px;font-size:12px;font-weight:800}.av .av-badge.many{background:#5b3aa0}
.av .av-chip{background:#eef3f2;border-radius:16px;padding:3px 9px;font-size:12px;color:#33504a}.av .av-chip.bill{background:#e8f3fd;color:#185fa5}.av .av-chip.old{background:#fdecec;color:#a32d2d}
.av .av-card header .grow{flex:1}.av .av-card table{width:100%;border-collapse:collapse;font-size:12.5px}.av .av-card th{background:#fafcfb;text-align:left;font-size:11px;color:#55707a;padding:7px 9px;border-top:1px solid #e3ece9;white-space:nowrap}
.av .av-card td{padding:7px 9px;border-top:1px solid #eef3f1;font-variant-numeric:tabular-nums;white-space:nowrap}.av .up{color:#a32d2d;font-weight:700}.av .ok{color:#0f6e56;font-weight:700}
.av .av-wrap{overflow-x:auto}@media(max-width:900px){.av .av-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}`}</style>
    <div className="av-tools">
      <label>MONTH<select value={month} onChange={e => { setMonth(e.target.value); setShown(40); }}><option value="all">All months</option>{months.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}</select></label>
      <label className="chk"><input type="checkbox" checked={repeatOnly} onChange={e => setRepeatOnly(e.target.checked)} /> Visited 2+ times only</label>
      <button type="button" className="recon-export" onClick={exportCsv}>Export all visits</button>
    </div>
    <div className="av-kpis">{kpis.map(k => <div key={k.label} style={{ background: k.c[0] }}><span style={{ color: k.c[1] }}>{k.label}</span><b>{k.value}</b><small>{k.sub}</small></div>)}</div>
    {!list.length && <p>No field visits recorded{month === 'all' ? '' : ' in ' + monthLabel(month)} for this selection.</p>}
    {list.slice(0, shown).map(s => {
      const id = String(s.r.site.id), isOpen = open[id] ?? s === list[0];
      const billOld = s.bill && s.bill.reading_date && Date.parse(s.bill.reading_date) < s.last - 35 * 24 * H;
      return <article key={id} className="av-card">
        <header onClick={() => setOpen(o => ({ ...o, [id]: !isOpen }))}>
          <b className="site">Site {s.r.site.site_code}</b>
          <span className={'av-badge' + (s.visits.length > 2 ? ' many' : '')}>{s.visits.length} visit{s.visits.length === 1 ? '' : 's'}{month !== 'all' && s.all !== s.visits.length ? ` (${s.all} in all)` : ''}</span>
          <span>{s.r.site.grid || '—'} · <b>CO</b> {s.r.co} · <b>Supervisor</b> {s.r.site.security_supervisor || '-'}</span>
          {s.months.map(([m, n]) => <span key={m} className="av-chip">{monthLabel(m)} ×{n}</span>)}
          <span className={'av-chip ' + (s.bill ? (billOld ? 'old' : 'bill') : 'old')}>{s.bill ? `Bill ${monthLabel(s.bill.billing_month.slice(0, 7))} read ${day(s.bill.reading_date!)}${billOld ? ' — old' : ''} · ${s.afterBill} visit${s.afterBill === 1 ? '' : 's'} after${s.beforeBill ? `, ${s.beforeBill} before` : ''}` : 'No bill in MeterGuard — visits compared with each other'}</span>
          <span className="grow" />
          <span style={{ fontSize: 12, color: '#55707a' }}>Last visit {day(new Date(s.last).toISOString())}</span>
          <button type="button" className="recon-evidence" onClick={e => { e.stopPropagation(); onEvidence(id); }}>View evidence</button>
        </header>
        {isOpen && <div className="av-wrap"><table>
          <thead><tr><th>#</th><th>Visit (PKT)</th><th>Visited by</th><th>Total</th><th>Peak</th><th>Off-peak</th><th>kWh since prev. (×{n2(s.r.mf)})</th><th>Hours</th><th>kWh/day</th><th>vs HQ/day</th><th>Follows bill</th><th>CP theft</th></tr></thead>
          <tbody>{s.visits.map((x, i) => <tr key={x.v.id}>
            <td>{s.all === s.visits.length ? i + 1 : '·'}</td>
            <td>{stamp(x.v.reading_at)}</td>
            <td>{x.v.submitter_name || '—'}{x.v.submission_source === 'office' ? ' (office)' : ''}</td>
            <td><b>{n2(x.v.total_register)}</b></td><td>{n2(x.v.peak)}</td><td>{n2(x.v.off_peak)}</td>
            <td>{x.used == null ? (x === s.visits[0] && s.all === s.visits.length ? 'first visit' : '—') : x.used < 0 ? <span className="up">{n0(x.used)} (register lower)</span> : n0(x.used)}</td>
            <td>{x.hours == null ? '—' : x.hours >= 48 ? (x.hours / 24).toFixed(1) + ' d' : x.hours.toFixed(1) + ' h'}</td>
            <td>{x.perDay == null || x.perDay < 0 ? '—' : n0(x.perDay)}</td>
            <td>{x.vsHq == null || x.perDay! < 0 ? '—' : <span className={x.vsHq > 0.1 ? 'up' : 'ok'}>{x.vsHq > 0 ? '+' : ''}{(100 * x.vsHq).toFixed(0)}%</span>}</td>
            <td>{x.bill ? `${monthLabel(x.bill.billing_month.slice(0, 7))} (+${x.afterBillDays!.toFixed(0)} d)` : 'before first bill'}</td>
            <td>{x.v.cp_theft_observed == null ? '—' : x.v.cp_theft_observed ? <span className="up">Yes</span> : 'No'}</td>
          </tr>)}</tbody>
        </table></div>}
      </article>;
    })}
    {list.length > shown && <button type="button" className="recon-export" onClick={() => setShown(n => n + 40)}>Show more sites ({list.length - shown} left)</button>}
  </div>;
}
