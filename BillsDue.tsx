import { useMemo, useState } from 'react';
import { CalendarClock, ClipboardCopy, ExternalLink } from 'lucide-react';
import type { BillCycle, BillSite } from './BillUpload';
import { dayIn } from './readingDates';

export type SiteAccount = { site_id: string; consumer_id: string | null; reference_no: string | null; ru?: string | null; disco?: string | null };
type Status = 'overdue' | 'due' | 'none' | 'ok';

const DAY = 864e5;
// A DISCO bill is issued about 5 days after the meter is read, and meters are read every ~30 days.
const ISSUE_LAG = 5, CYCLE = 30, GRACE = 10;
const PITC: Record<string, string> = { FESCO: 'https://bill.pitc.com.pk/fescobill', MEPCO: 'https://bill.pitc.com.pk/mepcobill', GEPCO: 'https://bill.pitc.com.pk/gepcobill' };
const LESCO_MENU = 'https://bill.lesco.gov.pk:36269/Modules/CustomerBillN/CustomerMenu.asp';
const REGION_DISCO: Record<string, string> = { '1': 'LESCO', '6': 'LESCO', '2': 'FESCO', '3': 'MEPCO', '5': 'GEPCO' };

const fmt = (t: number | null) => t == null ? '—' : new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'Asia/Karachi' });
const monthLabel = (m: string) => new Date(m.slice(0, 7) + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const spacedRef = (r: string) => r.length === 14 ? `${r.slice(0, 2)} ${r.slice(2, 7)} ${r.slice(7)}` : r;

/** Opens LESCO's customer menu for this consumer in a new tab: only the 4-digit CAPTCHA is left to type there. */
function openLesco(consumer: string | null, ref: string | null, ru: string) {
  const f = document.createElement('form');
  f.method = 'POST'; f.action = LESCO_MENU; f.target = '_blank'; f.rel = 'noopener';
  const fields: [string, string][] = consumer
    ? [['txtCustID', consumer], ['btnViewMenu', 'Customer Menu']]
    : [['txtBatchNo', ref!.slice(0, 2)], ['txtSubDiv', ref!.slice(2, 7)], ['txtRefNo', ref!.slice(7)], ['cmbRU', ru], ['btnViewMenu', 'Customer Menu']];
  for (const [k, v] of fields) { const i = document.createElement('input'); i.type = 'hidden'; i.name = k; i.value = v; f.appendChild(i); }
  document.body.appendChild(f); f.submit(); f.remove();
}

export default function BillsDue({ region, sites, cycles, accounts, siteDisco }: { region: string; sites: BillSite[]; cycles: BillCycle[]; accounts: SiteAccount[]; siteDisco: Map<string, string | null> }) {
  const [filter, setFilter] = useState<Status | 'all'>('overdue');
  const [disco, setDisco] = useState('all');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const [toast, setToast] = useState('');
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const regionDisco = REGION_DISCO[region.match(/\d/)?.[0] ?? ''] ?? null;

  const rows = useMemo(() => {
    const now = Date.now();
    const acc = new Map(accounts.map(a => [a.site_id, a]));
    const last = new Map<string, BillCycle>();
    for (const c of cycles) {
      if (!c.reading_date) continue;
      const p = last.get(c.site_id);
      if (!p || Date.parse(c.reading_date) > Date.parse(p.reading_date!)) last.set(c.site_id, c);
    }
    return sites.map(s => {
      const a = acc.get(s.id), c = last.get(s.id);
      const d = (a?.disco || siteDisco.get(s.id) || regionDisco || '').toUpperCase() || null;
      const read = c?.reading_date ? Date.parse(c.reading_date) : null;
      const issued = c?.issuance_date ? Date.parse(c.issuance_date) : read != null ? read + ISSUE_LAG * DAY : null;
      // The latest bill that should be out by today: the meter is read on the same day every month, and the bill is
      // issued about ISSUE_LAG days later. Count every monthly reading after the last bill that should already be billed.
      let latestRead: number | null = null, missing = 0;
      if (read != null) {
        const d = new Date(read + 5 * 3600e3), day = d.getUTCDate();
        for (let k = 1; k <= 36; k++) {
          const t = dayIn(d.getUTCFullYear(), d.getUTCMonth() + k, day);
          if (t + ISSUE_LAG * DAY > now) break;
          latestRead = t; missing++;
        }
      }
      const expected = latestRead != null ? latestRead + ISSUE_LAG * DAY : issued != null ? issued + CYCLE * DAY : null;
      const status: Status = read == null ? 'none' : missing === 0 ? 'ok' : missing >= 2 || now >= expected! + GRACE * DAY ? 'overdue' : 'due';
      const dueMonth = latestRead != null ? new Date(latestRead + 5 * 3600e3).toISOString().slice(0, 7) : null;
      const firstMissing = read != null && missing ? new Date(dayIn(new Date(read + 5 * 3600e3).getUTCFullYear(), new Date(read + 5 * 3600e3).getUTCMonth() + 1, 1) + 5 * 3600e3).toISOString().slice(0, 7) : null;
      const ref = a?.reference_no && a.reference_no.length === 14 ? a.reference_no : null;
      return { site: s, disco: d, consumer: a?.consumer_id ?? null, ref, ru: a?.ru || 'U', last: c, read, expected, status, missing, dueMonth, firstMissing };
    }).sort((x, y) => y.missing - x.missing || x.site.site_code.localeCompare(y.site.site_code, undefined, { numeric: true }));
  }, [sites, cycles, accounts, siteDisco, regionDisco]);

  const discos = useMemo(() => [...new Set(rows.map(r => r.disco ?? 'Unknown'))].sort(), [rows]);
  const count = (st: Status) => rows.filter(r => r.status === st).length;
  const shown = rows.filter(r => (filter === 'all' || r.status === filter) && (disco === 'all' || (r.disco ?? 'Unknown') === disco) && (!query.trim() || r.site.site_code.includes(query.trim()) || (r.consumer ?? '').includes(query.trim())));

  async function open(r: (typeof rows)[number]) {
    setOpened(s => new Set(s).add(r.site.id));
    if (r.disco === 'LESCO') {
      openLesco(r.consumer, r.ref, r.ru);
      setToast(`Site ${r.site.site_code}: LESCO opened in a new tab. Type the 4-digit CAPTCHA → View/Print Bill → Ctrl+P → Save as PDF, then drop the PDF in “DISCO Bill Upload — Bulk” below.`);
      return;
    }
    const url = r.disco ? PITC[r.disco] : undefined;
    const id = r.ref ?? r.consumer;
    if (!url || !id) return;
    try { await navigator.clipboard.writeText(id); } catch { /* clipboard blocked: the number is shown in the message */ }
    window.open(url, '_blank', 'noopener');
    setToast(`Site ${r.site.site_code}: ${r.ref ? 'reference ' + spacedRef(r.ref) : 'customer ID ' + r.consumer} copied. On the ${r.disco} page ${r.ref ? '' : 'choose "Customer ID", '}paste it (Ctrl+V), type the CAPTCHA, Search → save the bill as PDF, then drop it in “DISCO Bill Upload — Bulk” below.`);
  }

  const canOpen = (r: (typeof rows)[number]) => r.disco === 'LESCO' ? !!(r.consumer || r.ref) : !!(r.disco && PITC[r.disco] && (r.ref || r.consumer));
  const label: Record<Status, string> = { overdue: 'Overdue', due: 'Due now', none: 'No bill yet', ok: 'Up to date' };

  return <section className="mg-reading-panel mg-due">
    <div className="mg-section-title"><CalendarClock size={20} /> Bill Due Tracker — {region}</div>
    <p>A site's meter is read on the same day every month and the bill is issued about {ISSUE_LAG} days later. This list shows, as of today, the latest bill each site should already have, and how many monthly bills are missing since the last one uploaded. Press <b>Open bill</b>: the DISCO page opens with the site's number filled in (LESCO) or copied (FESCO / MEPCO / GEPCO). Type the CAPTCHA, save the bill as PDF and drop it in <b>DISCO Bill Upload — Bulk</b> — the app reads the 1st total reading and matches the site by itself.</p>
    <div className="mg-due-chips">
      {(['overdue', 'due', 'none', 'ok'] as Status[]).map(st => <button key={st} type="button" className={'mg-due-chip ' + st + (filter === st ? ' on' : '')} onClick={() => { setFilter(st); setLimit(50); }}><b>{count(st)}</b>{label[st]}</button>)}
      <button type="button" className={'mg-due-chip all' + (filter === 'all' ? ' on' : '')} onClick={() => setFilter('all')}><b>{rows.length}</b>All sites</button>
    </div>
    <div className="mg-due-tools">
      <select value={disco} onChange={e => setDisco(e.target.value)}><option value="all">All DISCOs</option>{discos.map(d => <option key={d}>{d}</option>)}</select>
      <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Site ID or consumer ID" />
    </div>
    {toast && <div className="mg-bill-note info">{toast}<button type="button" onClick={() => setToast('')} aria-label="Dismiss">×</button></div>}
    <div className="table-wrap"><table className="mg-bill-table mg-due-table"><thead><tr><th>Site</th><th>DISCO</th><th>Consumer ID / Ref</th><th>Last bill</th><th>Latest bill due</th><th>Status</th><th /></tr></thead>
      <tbody>{shown.slice(0, limit).map(r => <tr key={r.site.id}>
        <td><b>{r.site.site_code}</b><small>{r.site.grid ?? ''}</small></td>
        <td>{r.disco ?? '—'}</td>
        <td>{r.consumer ?? '—'}<small>{r.ref ? spacedRef(r.ref) + (r.ru ? ' ' + r.ru : '') : 'Reference not known'}</small></td>
        <td>{r.last ? monthLabel(r.last.billing_month) : '—'}<small>{r.read ? 'read ' + fmt(r.read) : 'No bill uploaded'}</small></td>
        <td>{r.dueMonth ? monthLabel(r.dueMonth) + ' bill' : r.expected ? 'Next: ' + fmt(r.expected) : '—'}<small>{r.dueMonth ? 'issued ~' + fmt(r.expected) : r.expected ? 'not issued yet' : ''}</small></td>
        <td><span className={'mg-due-tag ' + r.status}>{label[r.status]}</span>{r.missing > 0 && <small>{r.missing === 1 ? '1 bill missing' : `${r.missing} bills missing (${monthLabel(r.firstMissing!).slice(0, 3)}–${monthLabel(r.dueMonth!).slice(0, 3)})`}</small>}</td>
        <td>{canOpen(r)
          ? <button type="button" className={'photo-btn' + (opened.has(r.site.id) ? ' done' : '')} onClick={() => open(r)}>{r.disco === 'LESCO' ? <ExternalLink size={14} /> : <ClipboardCopy size={14} />} {opened.has(r.site.id) ? 'Opened' : 'Open bill'}</button>
          : <small>{!r.disco ? 'DISCO not known' : 'Consumer ID / ref not known'}</small>}</td>
      </tr>)}
        {!shown.length && <tr><td colSpan={7} className="mg-bill-empty-row">No sites in this list.</td></tr>}</tbody></table></div>
    {shown.length > limit && <button type="button" className="btn mg-due-more" onClick={() => setLimit(l => l + 100)}>Show more ({shown.length - limit} left)</button>}
  </section>;
}
