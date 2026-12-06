import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

// DISCO meter reading day of each site. A DISCO reads a meter on about the same day every month, set by its batch
// (first two digits of the 14-digit reference number). Shared by the recon page and the field visit plan.

const DAY = 864e5, PKT = 5 * 3600e3;
const REGION_DISCO: Record<string, string> = { '1': 'LESCO', '6': 'LESCO', '2': 'FESCO', '3': 'MEPCO', '5': 'GEPCO' };
const pk = (t: number) => new Date(t + PKT);

/** Midnight PKT of `day` in month `m` of year `y`, clamped to the month's last day (31 -> 30 Nov). */
export function dayIn(y: number, m: number, day: number) {
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(day, last)) - PKT;
}
/** First reading date on `day` of the month at or after `after` (less `graceDays`). */
export function nextOnDay(day: number, after: number, graceDays = 0) {
  const d = pk(after);
  for (let k = -1; k <= 2; k++) { const t = dayIn(d.getUTCFullYear(), d.getUTCMonth() + k, day); if (t + graceDays * DAY >= after) return t; }
  return null;
}
/** The reading date one month before `t`. */
export function monthBefore(t: number) { const d = pk(t); return dayIn(d.getUTCFullYear(), d.getUTCMonth() - 1, d.getUTCDate()); }

type Acc = { site_id: string; reference_no: string | null; disco: string | null };
type Sched = { disco: string; batch: string; reading_day: number };
export type ReadingDay = { day: number; how: string };

/**
 * Reading day per site id: the day of its last bill reading, else its DISCO batch's day (schedule table, or the most
 * common day among saved bills of the same batch).
 */
export function useReadingDays(client: SupabaseClient | null, region: string, cycles: { site_id: string; reading_date: string | null }[]) {
  const [acc, setAcc] = useState<Acc[]>([]);
  const [sched, setSched] = useState<Sched[]>([]);
  const [master, setMaster] = useState<Map<string, number>>(() => new Map());
  useEffect(() => {
    if (!client) return;
    let live = true;
    (async () => {
      const all: Acc[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client.from('meter_site_accounts').select('site_id,reference_no,disco').range(from, from + 999);
        if (error || !data) break;
        all.push(...data); if (data.length < 1000) break;
      }
      const { data: s } = await client.from('meter_reading_schedule').select('disco,batch,reading_day');
      // Reading date master: each site's latest DISCO reading day, kept up to date by the database on every saved bill.
      const m = new Map<string, number>();
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client.from('mg_site_reading_dates').select('site_id,last_reading_date').range(from, from + 999);
        if (error || !data) break;
        for (const r of data) if (r.last_reading_date) m.set(r.site_id as string, Date.parse(r.last_reading_date + 'T12:00:00+05:00'));
        if (data.length < 1000) break;
      }
      if (live) { setAcc(all); setSched(s ?? []); setMaster(m); }
    })();
    return () => { live = false; };
  }, [client]);

  return useMemo(() => {
  const regionDisco = REGION_DISCO[region.match(/\d/)?.[0] ?? ''] ?? '';
  const byId = new Map(acc.map(a => [a.site_id, a]));
  const key = (a?: Acc) => a?.reference_no?.length === 14 ? `${(a.disco || regionDisco).toUpperCase()}|${a.reference_no.slice(0, 2)}` : null;
  const lastRead = new Map<string, number>();
  for (const [id, t] of master) lastRead.set(id, t);
  for (const c of cycles) if (c.reading_date) { const t = Date.parse(c.reading_date); if (t > (lastRead.get(c.site_id) ?? 0)) lastRead.set(c.site_id, t); }
  const batch = new Map<string, ReadingDay>();
  for (const s of sched) batch.set(`${s.disco.toUpperCase()}|${s.batch}`, { day: s.reading_day, how: `${s.disco} batch ${s.batch} read around day ${s.reading_day}` });
  const tally = new Map<string, Map<number, number>>();
  for (const [id, t] of lastRead) { const k = key(byId.get(id)); if (!k || batch.has(k)) continue; const m = tally.get(k) ?? new Map(); const d = pk(t).getUTCDate(); m.set(d, (m.get(d) ?? 0) + 1); tally.set(k, m); }
  for (const [k, m] of tally) { const [d] = [...m].sort((a, b) => b[1] - a[1])[0]; batch.set(k, { day: d, how: `${k.replace('|', ' batch ')} read around day ${d}` }); }

  return (siteId: string): ReadingDay | null => {
    const t = lastRead.get(siteId);
    if (t != null) return { day: pk(t).getUTCDate(), how: 'same day as its last bill' };
    const k = key(byId.get(siteId));
    return k ? batch.get(k) ?? null : null;
  };
  }, [acc, sched, cycles, region, master]);
}
