import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CalendarCheck, Copy, Download } from 'lucide-react';
import type { BillCycle, BillSite } from './BillUpload';
import type { SiteAccount } from './BillsDue';

type Watch = { site_code: string; criteria_source: string | null; criteria_kwh: number | null; units_m1: number | null; units_m2: number | null; units_m3: number | null; months: string; months_over: number | null; peak_ratio: number | null };
type Schedule = { disco: string; batch: string; reading_day: number; source: string | null };
type Phase = 'now' | 'week' | 'later' | 'unknown';

const DAY = 864e5, WINDOW = 2, HORIZON = 7;
const REGION_DISCO: Record<string, string> = { '1': 'LESCO', '6': 'LESCO', '2': 'FESCO', '3': 'MEPCO', '5': 'GEPCO' };
const pk = (t: number) => new Date(t + 5 * 3600e3);                       // Pakistan time as a UTC date
const fmt = (t: number) => pk(t).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' });
const short = (t: number) => pk(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' });
const nf = (v: number | null | undefined) => v == null ? '—' : Math.round(v).toLocaleString('en-PK');
/** Midnight (PKT) of `day` in the month `y-m`, clamped to the month's last day (e.g. 31 → 30 Nov). */
function dayIn(y: number, m: number, day: number) {
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(day, last)) - 5 * 3600e3;
}
/** Next reading on `day` of the month whose ±window has not yet passed. */
function nextOnDay(day: number, now: number) {
  const d = pk(now);
  for (let k = -1; k <= 2; k++) { const t = dayIn(d.getUTCFullYear(), d.getUTCMonth() + k, day); if (t + (WINDOW + 1) * DAY > now) return t; }
  return null;
}

export default function VisitPlan({ client, region, sites, cycles, accounts }: { client: SupabaseClient; region: string; sites: BillSite[]; cycles: BillCycle[]; accounts: SiteAccount[] }) {
  const [watch, setWatch] = useState<Watch[]>([]);
  const [schedule, setSchedule] = useState<Schedule[]>([]);
  const [phase, setPhase] = useState<Phase | 'all'>('week');
  const [copied, setCopied] = useState('');

  useEffect(() => {
    let live = true;
    (async () => {
      const all: Watch[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client.from('meter_high_billing_watch').select('site_code,criteria_source,criteria_kwh,units_m1,units_m2,units_m3,months,months_over,peak_ratio').range(from, from + 999);
        if (error || !data) break;
        all.push(...data); if (data.length < 1000) break;
      }
      const { data: s } = await client.from('meter_reading_schedule').select('disco,batch,reading_day,source');
      if (live) { setWatch(all); setSchedule(s ?? []); }
    })();
    return () => { live = false; };
  }, [client]);

  const rows = useMemo(() => {
    const now = Date.now();
    const regionDisco = REGION_DISCO[region.match(/\d/)?.[0] ?? ''] ?? '';
    const acc = new Map(accounts.map(a => [a.site_id, a]));
    const batchOf = (a?: SiteAccount) => a?.reference_no && a.reference_no.length === 14 ? a.reference_no.slice(0, 2) : null;
    const lastRead = new Map<string, number>();
    for (const c of cycles) if (c.reading_date) { const t = Date.parse(c.reading_date); if (t > (lastRead.get(c.site_id) ?? 0)) lastRead.set(c.site_id, t); }
    // Reading day of each DISCO batch: from the schedule table, then learned from every saved bill (most common day).
    const learned = new Map<string, Map<number, number>>();
    for (const [siteId, t] of lastRead) {
      const a = acc.get(siteId), b = batchOf(a); if (!b) continue;
      const key = `${(a!.disco || regionDisco).toUpperCase()}|${b}`, day = pk(t).getUTCDate();
      const m = learned.get(key) ?? new Map(); m.set(day, (m.get(day) ?? 0) + 1); learned.set(key, m);
    }
    const batchDay = new Map<string, { day: number; how: string }>();
    for (const s of schedule) batchDay.set(`${s.disco.toUpperCase()}|${s.batch}`, { day: s.reading_day, how: s.source ?? '' });
    for (const [key, m] of learned) if (!batchDay.has(key)) { const [day, n] = [...m].sort((a, b) => b[1] - a[1])[0]; batchDay.set(key, { day, how: `${n} saved bill(s)` }); }

    const byCode = new Map(sites.map(s => [s.site_code, s]));
    return watch.filter(w => byCode.has(w.site_code)).map(w => {
      const site = byCode.get(w.site_code)!, a = acc.get(site.id), batch = batchOf(a), disco = (a?.disco || regionDisco).toUpperCase() || null;
      let date: number | null = null, basis = 'No bill or batch known yet — upload one bill for this site';
      const last = lastRead.get(site.id);
      if (last != null) { date = nextOnDay(pk(last).getUTCDate(), now); basis = `Last bill read ${short(last)}`; }
      else if (batch && batchDay.has(`${disco}|${batch}`)) { const b = batchDay.get(`${disco}|${batch}`)!; date = nextOnDay(b.day, now); basis = `${disco} batch ${batch} is read around the ${b.day}${b.day === 1 || b.day === 31 ? 'st' : b.day === 2 ? 'nd' : b.day === 3 ? 'rd' : 'th'}`; }
      const from = date != null ? date - WINDOW * DAY : null, to = date != null ? date + WINDOW * DAY : null;
      const ph: Phase = date == null ? 'unknown' : now >= from! && now < to! + DAY ? 'now' : from! - now <= HORIZON * DAY ? 'week' : 'later';
      return { site, w, disco, batch, date, from, to, basis, phase: ph };
    }).sort((x, y) => (x.date ?? Infinity) - (y.date ?? Infinity) || (y.w.peak_ratio ?? 0) - (x.w.peak_ratio ?? 0));
  }, [watch, schedule, sites, cycles, accounts, region]);

  const count = (p: Phase) => rows.filter(r => r.phase === p).length;
  const shown = rows.filter(r => phase === 'all' || r.phase === phase || (phase === 'week' && r.phase === 'now'));
  const months = rows[0]?.w.months ?? 'last 3 months';

  /** Visit list as text, grouped by reading date, ready to paste in WhatsApp. */
  function asText() {
    const groups = new Map<string, typeof shown>();
    for (const r of shown.filter(r => r.date != null)) { const k = `📅 DISCO reading ${fmt(r.date!)} — visit ${short(r.from!)} to ${short(r.to!)}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
    const lines = [`*${region} — high-billing sites: visit within ±${WINDOW} days of the DISCO reading date*`, `Take peak, off-peak and total register photos in MeterGuard.`];
    for (const [k, rs] of groups) { lines.push('', k); for (const r of rs) lines.push(`• ${r.site.site_code} · ${r.site.grid ?? ''} · ${r.site.cluster_owner ?? 'CO —'} · billed ${nf(r.w.units_m3)} vs ${nf(r.w.criteria_kwh)} kWh`); }
    return lines.join('\n');
  }
  async function copy() {
    try { await navigator.clipboard.writeText(asText()); setCopied('Visit list copied — paste it in WhatsApp.'); } catch { setCopied('Copy was blocked by the browser; use Download instead.'); }
  }
  function download() {
    const head = ['Site', 'Grid', 'Cluster owner', 'DISCO', 'Batch', 'DISCO reading date', 'Visit from', 'Visit to', 'Basis', 'Criteria (kWh)', 'Criteria source', ...months.split(',').map(m => 'Billed ' + m.trim()), 'Highest × criteria'];
    const body = shown.map(r => [r.site.site_code, r.site.grid ?? '', r.site.cluster_owner ?? '', r.disco ?? '', r.batch ?? '', r.date ? short(r.date) : '', r.from ? short(r.from) : '', r.to ? short(r.to) : '', r.basis, r.w.criteria_kwh ?? '', r.w.criteria_source ?? '', r.w.units_m1 ?? '', r.w.units_m2 ?? '', r.w.units_m3 ?? '', r.w.peak_ratio ?? '']);
    const csv = [head, ...body].map(l => l.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' })); a.download = `${region} high-billing visit plan.csv`; a.click(); URL.revokeObjectURL(a.href);
  }

  const label: Record<Phase, string> = { now: 'Visit now', week: `Next ${HORIZON} days`, later: 'Later', unknown: 'Date unknown' };
  return <section className="mg-reading-panel mg-due mg-visit">
    <div className="mg-section-title"><CalendarCheck size={20} /> Field visit plan — high-billing sites · {region}</div>
    <p>Sites billed more than 10% above their criteria in 2 of {months}. Each is listed against its predicted <b>DISCO meter reading date</b> (same day as its last bill, or its DISCO batch's reading day). Field staff should record the meter within <b>±{WINDOW} days</b> of that date, so the reading lines up with the next bill — no need to wait for the bill or the corporate report.</p>
    <div className="mg-due-chips">
      {(['now', 'week', 'later', 'unknown'] as Phase[]).map(p => <button key={p} type="button" className={'mg-due-chip ' + ({ now: 'overdue', week: 'due', later: 'ok', unknown: 'none' } as const)[p] + (phase === p ? ' on' : '')} onClick={() => setPhase(p)}><b>{p === 'week' ? count('now') + count('week') : count(p)}</b>{label[p]}</button>)}
      <button type="button" className={'mg-due-chip all' + (phase === 'all' ? ' on' : '')} onClick={() => setPhase('all')}><b>{rows.length}</b>All high-billing</button>
    </div>
    <div className="mg-due-tools">
      <button type="button" className="btn" onClick={copy} disabled={!shown.some(r => r.date != null)}><Copy size={15} /> Copy list for WhatsApp</button>
      <button type="button" className="btn" onClick={download} disabled={!shown.length}><Download size={15} /> Download CSV</button>
    </div>
    {copied && <div className="mg-bill-note info">{copied}<button type="button" onClick={() => setCopied('')} aria-label="Dismiss">×</button></div>}
    <div className="table-wrap"><table className="mg-bill-table mg-due-table"><thead><tr><th>Site</th><th>DISCO reading</th><th>Visit window</th><th>Billed vs criteria</th><th>Basis</th></tr></thead>
      <tbody>{shown.slice(0, 300).map(r => <tr key={r.site.id} className={r.phase === 'now' ? 'mg-visit-now' : ''}>
        <td><b>{r.site.site_code}</b><small>{r.site.grid ?? ''} · {r.site.cluster_owner ?? 'CO —'}</small></td>
        <td>{r.date ? <b>{fmt(r.date)}</b> : '—'}<small>{r.disco ?? ''}{r.batch ? ' · batch ' + r.batch : ''}</small></td>
        <td>{r.from ? `${short(r.from)} – ${short(r.to!)}` : '—'}{r.phase === 'now' && <small className="mg-visit-flag">Visit now</small>}</td>
        <td><b>{nf(r.w.units_m3)}</b> / {nf(r.w.criteria_kwh)} kWh<small>{r.w.peak_ratio ? `up to ${r.w.peak_ratio}× ${r.w.criteria_source ?? ''} criteria` : ''}</small></td>
        <td><small>{r.basis}</small></td>
      </tr>)}
        {!shown.length && <tr><td colSpan={5} className="mg-bill-empty-row">{watch.length ? 'No sites in this list.' : 'Loading high-billing sites…'}</td></tr>}</tbody></table></div>
  </section>;
}
