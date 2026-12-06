import { useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { FileSpreadsheet, UploadCloud } from 'lucide-react';
import { strFromU8, unzipSync } from 'fflate';
import type { BillCycle, BillSite } from './BillUpload';
import { useReadingDays } from './readingDates';

// DISCO corporate billing file (e.g. LESCO "ZONG_CORPORATE_BILLING_052026.xlsx"): one row per connection with the
// site ID, customer ID, reference no., previous / present kWh registers, units and issue date. One upload sets the
// bill reading of every site in it, so each becomes a noted reading for the forecast.

type Raw = Record<string, string>;
type Row = {
  code: string; site?: BillSite; consumer: string; ref: string; total: number; prev: number; units: number; mf: number;
  verified: boolean; issue: string | null; reading: string | null; readingHow: string; month: string | null; skip?: string;
};

const DAY = 864e5, MF_LIST = [1, 2, 2.5, 4, 5, 8, 10, 12, 15, 16, 20, 24, 25, 30, 40, 50, 60, 80, 100, 120, 150, 160, 200, 240, 300, 400, 500, 600, 800, 1000];
const num = (s: string | undefined) => { const v = Number(String(s ?? '').replace(/,/g, '').trim()); return Number.isFinite(v) ? v : 0; };
const iso = (t: number) => new Date(t + 5 * 3600e3).toISOString().slice(0, 10);
const nf = (v: number) => Math.round(v).toLocaleString('en-PK');

/** Reads the first sheet of an .xlsx (a zip of XML) or a .csv into rows keyed by the header row. */
export async function readTable(file: File): Promise<Raw[]> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let grid: string[][];
  if (/\.csv$/i.test(file.name)) {
    grid = strFromU8(buf).split(/\r?\n/).filter(l => l.trim()).map(l => (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) ?? []).slice(0, -1).map(c => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')));
  } else {
    const z = unzipSync(buf, { filter: f => /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/.test(f.name) });
    const xml = (n: string) => z[n] ? new DOMParser().parseFromString(strFromU8(z[n]), 'application/xml') : null;
    const shared = [...(xml('xl/sharedStrings.xml')?.getElementsByTagName('si') ?? [])].map(si => [...si.getElementsByTagName('t')].map(t => t.textContent ?? '').join(''));
    const sheetName = Object.keys(z).filter(n => n.includes('worksheets/')).sort()[0];
    const sheet = sheetName ? xml(sheetName) : null;
    if (!sheet) throw Error('No worksheet found in this file.');
    const col = (ref: string) => { let n = 0; for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
    grid = [...sheet.getElementsByTagName('row')].map(r => {
      const out: string[] = [];
      for (const c of r.getElementsByTagName('c')) {
        const t = c.getAttribute('t'), v = c.getElementsByTagName('v')[0]?.textContent ?? '';
        out[col(c.getAttribute('r') ?? 'A')] = t === 's' ? shared[Number(v)] ?? '' : t === 'inlineStr' ? [...c.getElementsByTagName('t')].map(x => x.textContent).join('') : v;
      }
      return Array.from(out, x => x ?? '');
    });
  }
  const head = (grid[0] ?? []).map(h => h.trim().toUpperCase().replace(/\s+/g, ' '));
  return grid.slice(1).filter(r => r.some(c => String(c).trim())).map(r => Object.fromEntries(head.map((h, i) => [h, String(r[i] ?? '').trim()])));
}

/** Excel stores dates as day numbers; text dates ("2026-05-14 00:00:00.0") are read as they are. */
export function dateOf(s: string): number | null {
  if (!s) return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) return Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * DAY - 5 * 3600e3;
  const m = s.match(/(\d{4})-(\d{2})-(\d{2})/) ?? null;
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) - 5 * 3600e3 : null;
}

export default function CorporateImport({ client, region, sites, cycles, onSaved }: { client: SupabaseClient; region: string; sites: BillSite[]; cycles: BillCycle[]; onSaved: () => void }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err' | 'info' | 'warn'; text: string } | null>(null);
  const readingDay = useReadingDays(client, region, cycles);
  const byCode = useMemo(() => new Map(sites.map(s => [s.site_code, s])), [sites]);

  async function choose(f: File | null) {
    setMsg(null); setRows(null);
    if (!f) return;
    setName(f.name);
    try {
      const raw = await readTable(f);
      const pick = (r: Raw, ...keys: string[]) => { for (const k of keys) if (r[k] != null && r[k] !== '') return r[k]; return ''; };
      if (!raw.length || !('KWH_PRS_READ1' in raw[0])) throw Error('This is not a DISCO corporate billing file: no KWH_PRS_READ1 column was found.');
      const pdfMonths = new Set(cycles.filter(c => c.bill_pdf_path).map(c => c.site_id + '|' + c.billing_month.slice(0, 7)));
      const out = raw.map((r): Row => {
        const code = pick(r, 'SITE ID', 'SITE_ID', 'SITEID', 'SITE').replace(/\.0$/, '');
        const site = byCode.get(code);
        const total = [1, 2, 3].reduce((a, i) => a + num(r['KWH_PRS_READ' + i]), 0), prev = [1, 2, 3].reduce((a, i) => a + num(r['KWH_PRV_READ' + i]), 0);
        const units = [1, 2, 3].reduce((a, i) => a + num(r['CONSUMPTION' + i]), 0), d = total - prev;
        const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, b * 0.002);
        const mf = d > 0 && units > 0 ? MF_LIST.find(f => close(d * f, units)) ?? 1 : 1;
        const verified = d >= 0 && close(d * mf, units);
        const issueT = dateOf(pick(r, 'ISSUE_DATE', 'ISSUE DATE'));
        // Reading date: from the file if it has one, else the site's DISCO reading day just before the issue date.
        let readT = dateOf(pick(r, 'READING_DATE', 'READING DATE', 'RDG_DATE')), how = 'from the file';
        if (readT == null && issueT != null) {
          const rd = site ? readingDay(site.id) : null;
          if (rd) { const t = new Date(issueT + 5 * 3600e3); let c = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), rd.day) - 5 * 3600e3; if (c >= issueT) { const p = new Date(c + 5 * 3600e3); c = Date.UTC(p.getUTCFullYear(), p.getUTCMonth() - 1, rd.day) - 5 * 3600e3; } readT = c; how = 'estimated: ' + rd.how; }
          else { readT = issueT - 17 * DAY; how = 'estimated: 17 days before the issue date'; }
        }
        const reading = readT != null ? iso(readT) : null, month = reading ? reading.slice(0, 7) : null;
        const row: Row = { code, site, consumer: pick(r, 'CUSTOMER ID', 'CUSTOMER_ID', 'CONSUMER ID').replace(/\.0$/, ''), ref: pick(r, 'REFNO', 'REF NO', 'REFERENCE NO').replace(/\D/g, '').padStart(14, '0'), total, prev, units, mf, verified, issue: issueT != null ? iso(issueT) : null, reading, readingHow: how, month };
        if (!site) row.skip = byCode.size && code ? `not a ${region} site` : 'no site ID';
        else if (!total) row.skip = 'no present reading';
        else if (!reading) row.skip = 'no issue or reading date';
        else if (pdfMonths.has(site.id + '|' + month)) row.skip = 'bill PDF already saved for this month';
        return row;
      });
      setRows(out);
    } catch (e) { setMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) }); }
  }

  const ok = rows?.filter(r => !r.skip) ?? [];
  const months = [...new Set(ok.map(r => r.month))].sort();
  const estimated = ok.filter(r => r.readingHow.startsWith('estimated')).length;

  async function save() {
    if (!ok.length) return;
    setBusy(true); setMsg({ kind: 'info', text: 'Saving…' });
    try {
      for (let i = 0; i < ok.length; i += 200) {
        const part = ok.slice(i, i + 200);
        const res = await client.from('meter_billing_cycles').upsert(part.map(r => ({
          site_id: r.site!.id, billing_month: r.month + '-01', reading_date: new Date(r.reading + 'T12:00:00+05:00').toISOString(), issuance_date: r.issue,
          baseline_total: r.total, multiplier: r.mf, last_billed_kwh: r.units, consumer_id: r.ref.length === 14 && r.ref !== '00000000000000' ? r.ref : null,
        })), { onConflict: 'site_id,billing_month' });
        if (res.error) throw Error(res.error.message);
        const acc = part.filter(r => r.consumer || r.ref).map(r => ({ site_id: r.site!.id, consumer_id: r.consumer || null, reference_no: r.ref.length === 14 && r.ref !== '00000000000000' ? r.ref : null, source: 'list', updated_at: new Date().toISOString() }));
        if (acc.length) await client.from('meter_site_accounts').upsert(acc, { onConflict: 'site_id' });
        setMsg({ kind: 'info', text: `Saving… ${Math.min(i + 200, ok.length)} of ${ok.length}` });
      }
      setMsg({ kind: 'ok', text: `Saved ${ok.length} bill readings (${months.join(', ')}). Each is now a noted reading: the recon page forecasts from it.` });
      setRows(null); onSaved();
    } catch (e) { setMsg({ kind: 'err', text: 'Not saved: ' + (e instanceof Error ? e.message : String(e)) }); }
    finally { setBusy(false); }
  }

  const skipped = rows ? Object.entries(rows.filter(r => r.skip).reduce<Record<string, number>>((a, r) => { a[r.skip!] = (a[r.skip!] ?? 0) + 1; return a; }, {})) : [];
  return <section className="mg-reading-panel">
    <div className="mg-section-title"><FileSpreadsheet size={20} /> DISCO corporate billing file — all bill readings at once</div>
    <p>Upload the DISCO's corporate billing file (.xlsx or .csv, e.g. LESCO's <i>ZONG_CORPORATE_BILLING</i>). Every {region} site in it gets its bill reading: present kWh register, units, MF (checked as present − previous × MF = units) and the meter reading date. If the file has no reading date, it is taken as the site's DISCO reading day just before the issue date.</p>
    <label className={'btn mg-bill-bulk-btn' + (busy ? ' disabled' : '')}><UploadCloud size={16} /> {name && rows ? name : 'Choose corporate billing file'}
      <input type="file" accept=".xlsx,.csv" hidden disabled={busy} onChange={e => { choose(e.target.files?.[0] ?? null); e.target.value = ''; }} /></label>
    {msg && <div className={'mg-bill-note ' + msg.kind}>{msg.text}</div>}
    {rows && <>
      <div className="mg-bill-bulk-stats"><span><b>{rows.length}</b> rows</span><span className="ok"><b>{ok.length}</b> to save</span><span><b>{ok.filter(r => r.verified).length}</b> checked against units</span><span className="warn"><b>{estimated}</b> reading date estimated</span><span><b>{rows.length - ok.length}</b> skipped</span></div>
      {skipped.length > 0 && <small className="mg-bill-hint">Skipped: {skipped.map(([k, n]) => `${n} ${k}`).join(' · ')}</small>}
      <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>Site</th><th>Bill month</th><th>Reading date</th><th>Present total</th><th>Units</th><th>MF</th><th>Check</th></tr></thead>
        <tbody>{ok.slice(0, 15).map(r => <tr key={r.code}><td><b>{r.code}</b><small>{r.consumer}</small></td><td>{r.month}</td><td>{r.reading}<small>{r.readingHow}</small></td><td>{nf(r.total)}</td><td>{nf(r.units)}</td><td>{r.mf}</td><td>{r.verified ? '✓' : '—'}</td></tr>)}</tbody></table></div>
      {ok.length > 15 && <small className="mg-bill-hint">…and {ok.length - 15} more.</small>}
      <button type="button" className="primary full" disabled={busy || !ok.length} onClick={save}>{busy ? 'Saving…' : `Save ${ok.length} bill readings`}</button>
    </>}
  </section>;
}
