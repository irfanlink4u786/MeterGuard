import { useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Download, Globe, Pause, PlugZap, Layers, FileCheck, FileClock } from 'lucide-react';
import type { BillCycle, BillSite } from './BillUpload';
import { readBillPdf, accountKey } from './billPdf';
import { dayIn } from './readingDates';
import CaptchaDesk from './CaptchaDesk';

type Account = { site_id: string; consumer_id: string | null; reference_no: string | null; ru?: string | null; disco?: string | null };
type Status = 'pending' | 'opened' | 'captcha' | 'reading' | 'saved' | 'same' | 'review' | 'error' | 'skipped';
type Row = { site: BillSite; disco: string; ref: string | null; consumer: string | null; ru: string; lastMonth: string | null; pendingPdf?: BillCycle; latestPdf?: BillCycle; dueMonth: string | null; missing: number };
type State = { status: Status; text: string; file?: File; month?: string };

const DAY = 864e5, ISSUE_LAG = 5;
const WEB_DISCOS = new Set(['LESCO', 'FESCO', 'MEPCO', 'GEPCO', 'IESCO', 'PESCO', 'HESCO', 'SEPCO', 'QESCO', 'TESCO']);
const REGION_DISCO: Record<string, string> = { '1': 'LESCO', '6': 'LESCO', '2': 'FESCO', '3': 'MEPCO', '5': 'GEPCO' };
const EXT_ZIP = '/meterguard-bill-fetch.zip';
const monthLabel = (m: string | null) => m ? new Date(m.slice(0, 7) + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—';
const nf = (v: number | null | undefined, d = 0) => v == null ? '—' : Number(v).toLocaleString('en-PK', { maximumFractionDigits: d });
const b64File = (b64: string, name: string) => { const bin = atob(b64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new File([u], name, { type: 'application/pdf' }); };
const label: Record<Status, string> = { pending: 'Waiting', opened: 'Page opened', captcha: 'Type CAPTCHA', reading: 'Reading bill', saved: 'Saved', same: 'No new bill yet', review: 'Check', error: 'Not fetched', skipped: 'Skipped' };

export default function BillFetch({ client, region, sites, cycles, onSaved }: { client: SupabaseClient; region: string; sites: BillSite[]; cycles: BillCycle[]; onSaved: () => void }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [siteDisco, setSiteDisco] = useState<Map<string, string>>(() => new Map());
  const [ext, setExt] = useState<string | null>(null);
  // The add-on answers a ping; keep asking until it does (the page can load before the add-on is ready).
  useEffect(() => {
    if (ext) return;
    const ping = () => window.postMessage({ source: 'mg-app', type: 'ping' }, location.origin);
    ping(); const t = setInterval(ping, 1500);
    const onVis = () => { if (document.visibilityState === 'visible') ping(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [ext]);
  const [state, setState] = useState<Record<string, State>>({});
  const [running, setRunning] = useState(false);
  const [view,setView]=useState<'coverage'|'fetch'>('fetch');const [deskBusy,setDeskBusy]=useState<string[]>([]);
  const [coverageMonth,setCoverageMonth]=useState(()=>{const d=new Date(Date.now()+5*3600e3);return new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-1,1)).toISOString().slice(0,7)});
  const [coverageFilter,setCoverageFilter]=useState('all');
  const [coverageGrid,setCoverageGrid]=useState('');
  const [coverageSearch,setCoverageSearch]=useState('');
  const [coveragePage,setCoveragePage]=useState(1);
  const [coverageError,setCoverageError]=useState('');
  const [fetchTab,setFetchTab]=useState<'pending'|'saved'|'missing'>('pending');
  const [disco, setDisco] = useState('all');
  const [listPage,setListPage]=useState(1),[siteSearch,setSiteSearch]=useState('');
  const [current, setCurrent] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'err' | 'info'; text: string } | null>(null);
  const runningRef = useRef(false), currentRef = useRef<string | null>(null), queueRef = useRef<Row[]>([]);
  const regionDisco = REGION_DISCO[region.match(/\d/)?.[0] ?? ''] ?? null;

  useEffect(() => {
    let live = true;
    (async () => {
      const all: Account[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client.from('meter_site_accounts').select('site_id,consumer_id,reference_no,ru,disco').range(from, from + 999);
        if (error || !data) break;
        all.push(...data); if (data.length < 1000) break;
      }
      if (live) setAccounts(all);
      const { data: d } = await client.from('meter_sites').select('id,disco').not('disco', 'is', null);
      if (live && d) setSiteDisco(new Map(d.map(r => [r.id as string, String(r.disco)])));
    })();
    return () => { live = false; };
  }, [client]);

  // Bills saved since the page loaded (Bulk Upload, Fetch, Save-this-bill) count straight away.
  const [fresh, setFresh] = useState<BillCycle[]>([]);
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent).detail as BillCycle; if (d?.site_id && d.bill_pdf_path) setFresh(x => [...x, d]); };
    window.addEventListener('mg-bill-saved', on);
    return () => window.removeEventListener('mg-bill-saved', on);
  }, []);
  // Every site with its DISCO account and the latest bill that should be out by today.
  const rows = useMemo(() => {
    const now = Date.now(), acc = new Map(accounts.map(a => [a.site_id, a]));
    const last = new Map<string, BillCycle>(); const latestPdf = new Map<string,BillCycle>(); for(const c of [...cycles,...fresh]){if(!c.bill_pdf_path)continue;const p=latestPdf.get(c.site_id);if(!p||c.billing_month>=p.billing_month)latestPdf.set(c.site_id,c);}
    for (const c of [...cycles.filter(c => c.bill_pdf_path), ...fresh]) { if (!c.reading_date) continue; const p = last.get(c.site_id); if (!p || Date.parse(c.reading_date) > Date.parse(p.reading_date!)) last.set(c.site_id, c); }
    return sites.map(s => {
      const a = acc.get(s.id), c = last.get(s.id);
      const d = (a?.disco || siteDisco.get(s.id) || regionDisco || '').toUpperCase();
      let missing = 0, dueMonth: string | null = null;
      if (c?.reading_date) {
        const r = new Date(Date.parse(c.reading_date) + 5 * 3600e3), day = r.getUTCDate();
        for (let k = 1; k <= 36; k++) {
          const t = dayIn(r.getUTCFullYear(), r.getUTCMonth() + k, day);
          if (t + ISSUE_LAG * DAY > now) break;
          missing++; dueMonth = new Date(t + 5 * 3600e3).toISOString().slice(0, 7);
        }
      }
      const ref = a?.reference_no && a.reference_no.length === 14 ? a.reference_no : null;
      return { site: s, disco: d, ref, consumer: a?.consumer_id ?? null, ru: (a?.ru || 'U').toUpperCase(), lastMonth: c?.billing_month ?? null, latestPdf:latestPdf.get(s.id), pendingPdf:latestPdf.get(s.id)?.reading_date?undefined:latestPdf.get(s.id), dueMonth, missing: c ? missing : 1 } as Row;
    }).sort((x, y) => y.missing - x.missing || x.site.site_code.localeCompare(y.site.site_code, undefined, { numeric: true }));
  }, [sites, cycles, fresh, accounts, siteDisco, regionDisco]);

  const fetchable = (r: Row) => WEB_DISCOS.has(r.disco) && (r.disco === 'LESCO' ? !!(r.consumer || r.ref) : !!r.ref);
  const discos = useMemo(() => [...new Set(rows.filter(fetchable).map(r => r.disco))].sort(), [rows]);
  const targetMonth=coverageMonth;
  const savedIds=new Set([...cycles,...fresh].filter(c=>!!c.bill_pdf_path&&c.billing_month.slice(0,7)===targetMonth).map(c=>c.site_id));
  const hasSaved=(r:Row)=>savedIds.has(r.site.id);
  const scoped=rows.filter(r=>disco==='all'||r.disco===disco);
  const savedRows=scoped.filter(hasSaved);
  const missingRows=scoped.filter(r=>!hasSaved(r)&&!fetchable(r));
  const queue=scoped.filter(r=>!hasSaved(r)&&fetchable(r));
  const noAccount=missingRows.length;
  const visibleRows=(fetchTab==='saved'?savedRows:fetchTab==='missing'?missingRows:queue).filter(r=>!siteSearch.trim()||r.site.site_code.toLowerCase().includes(siteSearch.trim().toLowerCase()));
  const pageCount=Math.max(1,Math.ceil(visibleRows.length/100)),page=Math.min(listPage,pageCount);
  useEffect(()=>setListPage(1),[fetchTab,disco,coverageMonth,siteSearch]);
  useEffect(() => { queueRef.current = queue; }, [queue]);
  const [acctInput, setAcctInput] = useState<Record<string, string>>({});
  const [acctMsg, setAcctMsg] = useState<Record<string, string>>({});
  const [acctDisco, setAcctDisco] = useState<Record<string, string>>({});
  /** Saves a site's 14-digit reference or LESCO consumer ID so its bill can be fetched. */
  async function saveAccount(r: Row) {
    const raw = (acctInput[r.site.id] ?? '').replace(/[^\dA-Za-z]/g, '').toUpperCase();
    const ref = raw.match(/^(\d{14})([UR])?$/), cons = raw.match(/^\d{7,10}$/);
    if (!ref && !cons) { setAcctMsg(m => ({ ...m, [r.site.id]: 'Enter the 14-digit reference no. (e.g. 27111661135205) or the consumer ID' })); return; }
    const row = { site_id: r.site.id, reference_no: ref ? ref[1] : null, ru: ref?.[2] ?? 'U', consumer_id: cons ? raw : null, disco: WEB_DISCOS.has(r.disco) ? r.disco : (acctDisco[r.site.id] || regionDisco || null) };
    if (!row.disco) { setAcctMsg(m => ({ ...m, [r.site.id]: 'Choose the DISCO' })); return; }
    const { error } = await client.from('meter_site_accounts').upsert(row, { onConflict: 'site_id' });
    if (error) { setAcctMsg(m => ({ ...m, [r.site.id]: 'Not saved: ' + error.message })); return; }
    setAccounts(a => [...a.filter(x => x.site_id !== r.site.id), row as unknown as Account]);
    setAcctMsg(m => ({ ...m, [r.site.id]: '' }));
  }
  // The latest state of each row, readable straight after an await (the CAPTCHA Desk needs each bill's outcome).
  const outcome = useRef<Record<string, State>>({});
  const setRow = (id: string, s: Partial<State>) => { outcome.current[id] = { ...(outcome.current[id] ?? { status: 'pending', text: '' }), ...s } as State; setState(m => ({ ...m, [id]: { ...(m[id] ?? { status: 'pending', text: '' }), ...s } as State })); };
  const stateRef = useRef(state); useEffect(() => { stateRef.current = state; }, [state]);

  function open(r: Row) {
    currentRef.current = r.site.id; setCurrent(r.site.id);
    setRow(r.site.id, { status: 'opened', text: 'Opening the ' + r.disco + ' bill page…' });
    window.postMessage({ source: 'mg-app', type: 'fetch', job: { site: r.site.site_code, siteId: r.site.id, disco: r.disco, ref: r.ref, consumer: r.consumer, ru: r.ru } }, location.origin);
  }
  function next() {
    if (!runningRef.current) return;
    const done = new Set(['saved', 'same', 'review', 'error', 'skipped']);
    const r = queueRef.current.find(x => !x.pendingPdf && fetchable(x) && !done.has(stateRef.current[x.site.id]?.status ?? '') && x.site.id !== currentRef.current);
    if (r) setTimeout(() => open(r), 600); else { runningRef.current = false; setRunning(false); currentRef.current = null; setCurrent(null); }
  }

  /** Saves a fetched bill against its site when it checks out; otherwise keeps it for review. */
  async function handle(r: Row, file: File, read?: Awaited<ReturnType<typeof readBillPdf>>, retained?: BillCycle) {
    setRow(r.site.id, { status: 'reading', text: 'Reading the bill…', file });
    let bill: Awaited<ReturnType<typeof readBillPdf>>;
    try { bill = read ?? await readBillPdf(file, t => setRow(r.site.id, { text: t })); }
    catch (e) { setRow(r.site.id, { status: 'review', text: 'Could not read the bill (' + (e instanceof Error ? e.message : String(e)) + '). Download it and use Bulk Bill Upload.' }); return; }
    const month = bill.billMonth ?? (bill.readingDate ? bill.readingDate.slice(0, 7) : null);
    const ids = [accountKey(bill.reference).slice(0, 14), accountKey(bill.consumerId)].filter(Boolean);
    const known = [accountKey(r.ref), accountKey(r.consumer)].filter(Boolean);
    if (ids.length && known.length && !ids.some(i => known.includes(i))) {
      setRow(r.site.id, { status: 'review', month: month ?? undefined, text: `This bill is for ${bill.reference ? 'ref ' + bill.reference : 'consumer ' + bill.consumerId}, not site ${r.site.site_code}'s account. Not saved.` }); return;
    }
    if (!retained && month && r.lastMonth && month <= r.lastMonth.slice(0, 7)) {
      setRow(r.site.id, { status: 'same', month, text: `The DISCO still shows the ${monthLabel(month)} bill — already in MeterGuard. Try again after the new bill is issued.` }); return;
    }
    if(retained && (month!==retained.billing_month.slice(0,7)||!ids.some(i=>known.includes(i)))){setRow(r.site.id,{status:'review',text:'Saved PDF: account or billing month could not be confirmed.'});return;}
    // Same rule as Bulk Bill Upload: the reading date read from the bill (or its meter photo stamp) plus the
    // units check. printedReadingDate is only filled when the photo stamp shows a different day, so it must not be
    // required — requiring it left most fetched bills saved as PDF only, without a reading.
    const officialDate = bill.readingDate ?? null;
    const ok = bill.verified && !bill.estimated && !bill.note && officialDate && bill.total != null && Number.isFinite(Number(bill.total)) && month;
    if (!ok) {
      const reason=bill.note || [!bill.verified?'Units validation failed':'',bill.estimated?'Estimated readings':'',!bill.readingDate?'Reading date missing':'',bill.total==null?'Register missing':''].filter(Boolean).join('; ') || 'Validation incomplete';
      if(retained){setRow(r.site.id,{status:'saved',text:'PDF saved — baseline unavailable'});return;}
      if (!month || !/^\d{4}-\d{2}$/.test(month)) {setRow(r.site.id,{status:'review',text:'Billing month could not be identified; confirm month before saving.'});return;}
      try {
        const existing=await client.from('meter_billing_cycles').select('bill_pdf_path').eq('site_id',r.site.id).eq('billing_month',month+'-01').maybeSingle();
        if(existing.error)throw Error(existing.error.message);
        if(existing.data?.bill_pdf_path){setRow(r.site.id,{status:'same',month,text:'PDF already retained.'});return;}
        const path=r.site.id+'/'+month+'-pending-'+crypto.randomUUID()+'.pdf';
        const up=await client.storage.from('meter-bills').upload(path,file,{contentType:'application/pdf'});
        if(up.error)throw Error(up.error.message);
        const res=await client.from('meter_billing_cycles').upsert({site_id:r.site.id,billing_month:month+'-01',bill_pdf_path:path,bill_pdf_page:1},{onConflict:'site_id,billing_month'});
        if(res.error){await client.storage.from('meter-bills').remove([path]);throw Error(res.error.message);}
        setFresh(x=>[...x,{site_id:r.site.id,billing_month:month+'-01',bill_pdf_path:path,reading_date:null} as BillCycle]);setRow(r.site.id,{status:'saved',month,text:'PDF saved — baseline unavailable: '+reason});onSaved();
      } catch(e){setRow(r.site.id,{status:'error',text:e instanceof Error?e.message:String(e)});}
      return;
    }
    try {
      const path = retained?.bill_pdf_path || `${r.site.id}/${month}-${crypto.randomUUID().slice(0, 8)}.pdf`;
      if(!retained){const up = await client.storage.from('meter-bills').upload(path, file, { contentType: 'application/pdf', upsert: false });if(up.error)throw Error('PDF upload failed: '+up.error.message);}
      const readingAt = new Date(`${officialDate}T${bill.readingTime || '12:00'}:00+05:00`).toISOString();
      const res = await client.from('meter_billing_cycles').upsert({
        site_id: r.site.id, billing_month: month + '-01', reading_date: readingAt, issuance_date: bill.issueDate || null,
        baseline_total: bill.total, baseline_peak: bill.peak, baseline_offpeak: bill.offPeak, multiplier: bill.mf ?? 1, last_billed_kwh: bill.units,
        consumer_id: bill.reference?.trim() || r.ref, bill_pdf_path: path, bill_pdf_page: 1,
      }, { onConflict: 'site_id,billing_month' });
      if (res.error) { if(!retained)await client.storage.from('meter-bills').remove([path]); throw Error(res.error.message); }
      window.dispatchEvent(new CustomEvent('mg-bill-saved', { detail: { site_id: r.site.id, billing_month: month + '-01', reading_date: readingAt, bill_pdf_path: path } }));
      if (bill.history?.length) await client.from('meter_bill_history_lines').upsert(bill.history.map(h => ({ site_id: r.site.id, month: h.month + '-01', kwh: h.kwh, mdi: h.mdi, bill_amount: h.bill, payment: h.payment, from_bill_month: month + '-01', updated_at: new Date().toISOString() })), { onConflict: 'site_id,month' });
      setRow(r.site.id, { status: 'saved', month, text: `${monthLabel(month)} bill saved: read ${officialDate}, total register ${nf(bill.total, 2)}, ${nf(bill.units)} units${bill.history?.length ? `, ${bill.history.length}-month history` : ''}. Reading date master updated (next reading ~${officialDate!.slice(8)} of next month).` });
      onSaved();
    } catch (e) { setRow(r.site.id, { status: 'error', text: e instanceof Error ? e.message : String(e) }); }
  }

  async function retrySaved(r:Row){const b=r.pendingPdf;if(!b?.bill_pdf_path)return;setRow(r.site.id,{status:'reading',text:'Reprocessing saved PDF…'});try{const {data,error}=await client.storage.from('meter-bills').download(b.bill_pdf_path);if(error||!data)throw Error(error?.message||'PDF unavailable');await handle(r,new File([data],'Bill_'+r.site.site_code+'.pdf',{type:'application/pdf'}),undefined,b);}catch(e){setRow(r.site.id,{status:'review',text:String(e)});}}
  /** A bill saved with the "Save this bill to MeterGuard" button: the site is found from the bill's own account numbers. */
  async function manual(file: File) {
    setNotice({ kind: 'info', text: 'Bill received from the DISCO page — reading it…' });
    try {
      const bill = await readBillPdf(file);
      const ids = [accountKey(bill.reference).slice(0, 14), accountKey(bill.consumerId)].filter(Boolean);
      const r = rows.find(x => ids.includes(accountKey(x.ref)) || ids.includes(accountKey(x.consumer)));
      if (!r) {
        const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = `Bill_${ids[0] || 'web'}.pdf`; a.click();
        setNotice({ kind: 'warn', text: `This bill (${bill.reference ? 'ref ' + bill.reference : bill.consumerId ? 'consumer ' + bill.consumerId : 'account not read'}) is not linked to a ${region} site yet. The PDF was downloaded — save it once through Bulk Bill Upload and pick the site; its next bills will then save here automatically.` });
        return;
      }
      await handle(r, file, bill);
      setNotice({ kind: 'ok', text: `Bill for site ${r.site.site_code} received — see its row below for the result.` });
    } catch (e) { setNotice({ kind: 'err', text: 'Could not read the bill: ' + (e instanceof Error ? e.message : String(e)) }); }
  }

  // Messages from the add-on.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source !== window || e.data?.source !== 'mg-ext') return;
      const m = e.data;
      if (m.type === 'ready') { setExt(m.version || '1'); return; }
      if (m.type === 'mg-bill' && !m.site) { void manual(b64File(m.pdf, 'Bill_web.pdf')); return; }
      const id = currentRef.current, r = id ? queueRef.current.find(x => x.site.id === id) ?? rows.find(x => x.site.id === id) : undefined;
      if (!r || (m.site && m.site !== r.site.site_code)) return;
      if (m.type === 'mg-bill-status') {
        if (m.status === 'closed') { setRow(r.site.id, { status: 'skipped', text: 'Bill tab closed — skipped.' }); currentRef.current = null; next(); }
        else setRow(r.site.id, { status: m.status === 'captcha' || m.status === 'retry' ? 'captcha' : 'opened', text: m.text });
      } else if (m.type === 'mg-bill-error') { setRow(r.site.id, { status: 'error', text: m.error }); currentRef.current = null; next(); }
      else if (m.type === 'mg-bill') {
        const file = b64File(m.pdf, `Bill_${r.site.site_code}.pdf`);
        currentRef.current = null;
        handle(r, file).finally(next);
      }
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ source: 'mg-app', type: 'ping' }, location.origin);
    return () => window.removeEventListener('message', onMsg);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);

  /** Every fetched bill is also downloaded to the computer (browser Downloads folder) as Bill_<site>_<month>.pdf. */
  function saveCopy(code: string, file: File, month?: string) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(file);
    a.download = `Bill_${code}_${month ?? 'latest'}.pdf`; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  /** CAPTCHA Desk: save one fetched bill and report whether it counts as saved for this month. */
  const rowsRef = useRef(rows); rowsRef.current = rows;
  async function deskProcess(d: { site: BillSite }, file: File) {
    const r = rowsRef.current.find(x => x.site.id === d.site.id);
    if (!r) return { saved: false, text: 'Site no longer in scope' };
    outcome.current[r.site.id] = { status: 'pending', text: '' };
    await handle(r, file);
    const o = outcome.current[r.site.id];
    saveCopy(r.site.site_code, file, o.month);
    if (o.status === 'saved') return { saved: true, text: o.text };
    if (o.status === 'same') return { saved: false, text: 'DISCO still shows the previous bill — new bill not issued yet' };
    return { saved: false, text: o.text || 'Bill not saved' };
  }
  // Fetch one site: its CAPTCHA picture pops up here in front; the typed code goes to the bill page in a
  // background tab and the bill PDF is saved by itself. Needs add-on 1.1.1 (older add-ons open the page in front).
  type Quick = { row: Row; status: 'loading' | 'captcha' | 'solving' | 'saving'; image?: string | null; attempt?: number; note?: string | null; since: number };
  const [quick, setQuick] = useState<Quick | null>(null);
  const [quickCode, setQuickCode] = useState('');
  const quickRef = useRef<Quick | null>(null); quickRef.current = quick;
  const quickInput = useRef<HTMLInputElement | null>(null);
  const deskReady = !!ext && ext.split('.').map(Number).reduce((v, n, i) => v + n * [1e6, 1e3, 1][i], 0) >= 1001001;
  const quickPost = (type: string, extra: Record<string, unknown>) => window.postMessage({ source: 'mg-app', type, ...extra }, location.origin);
  function quickFetch(r: Row) {
    if (!deskReady) { open(r); return; }
    if (quickRef.current) quickPost('desk-close', { site: quickRef.current.row.site.site_code });
    setQuickCode('');
    setQuick({ row: r, status: 'loading', since: Date.now() });
    setRow(r.site.id, { status: 'opened', text: 'Loading the CAPTCHA…' });
    quickPost('desk-open', { job: { site: r.site.site_code, siteId: r.site.id, disco: r.disco, ref: r.ref, consumer: r.consumer, ru: r.ru } });
  }
  const quickEnd = (closeTab: boolean) => { const q = quickRef.current; if (q && closeTab) quickPost('desk-close', { site: q.row.site.site_code }); setQuick(null); setQuickCode(''); };
  const quickSubmit = () => {
    const q = quickRef.current; if (!q || q.status !== 'captcha' || !quickCode.trim()) return;
    quickPost('desk-solve', { site: q.row.site.site_code, code: quickCode.trim() });
    setQuick({ ...q, status: 'solving', since: Date.now() }); setQuickCode('');
    setRow(q.row.site.id, { status: 'captcha', text: 'Code sent — opening the bill…' });
  };
  const quickNew = () => { const q = quickRef.current; if (q) { quickPost('desk-reload', { site: q.row.site.site_code }); setQuick({ ...q, image: undefined }); } };
  useEffect(() => {
    const on = (e: MessageEvent) => {
      const q = quickRef.current;
      if (e.source !== window || e.data?.source !== 'mg-ext' || !q || e.data.site !== q.row.site.site_code) return;
      const m = e.data, r = q.row;
      if (m.type === 'mg-captcha') {
        if ((m.attempt || 1) > 4) { setRow(r.site.id, { status: 'error', text: 'CAPTCHA not accepted after 4 tries' + (m.note ? ' — ' + m.note : '') }); quickEnd(true); return; }
        setQuick({ ...q, status: 'captcha', image: m.image ?? null, attempt: m.attempt || 1, note: m.note || null, since: Date.now() });
        setRow(r.site.id, { status: 'captcha', text: 'Type the CAPTCHA in the pop-up' });
      } else if (m.type === 'mg-bill-status') {
        if (m.status === 'closed') { setRow(r.site.id, { status: 'skipped', text: 'Bill tab closed — not fetched.' }); quickEnd(false); }
        else if (m.status === 'badref') { setRow(r.site.id, { status: 'error', text: m.text || 'DISCO: invalid reference number or customer ID' }); quickEnd(true); }
        else if (m.status === 'accepted') { setQuick({ ...q, status: 'saving', since: Date.now() }); setRow(r.site.id, { status: 'reading', text: 'Code accepted — saving the bill…' }); }
      } else if (m.type === 'mg-bill-error') { setRow(r.site.id, { status: 'error', text: m.error || 'Could not save the bill' }); quickEnd(true); }
      else if (m.type === 'mg-bill') {
        quickEnd(false);
        const f = b64File(m.pdf, `Bill_${r.site.site_code}.pdf`);
        void handle(r, f).finally(() => saveCopy(r.site.site_code, f, outcome.current[r.site.id]?.month));
      }
    };
    window.addEventListener('message', on);
    const t = setInterval(() => { const q = quickRef.current; if (q && (q.status === 'loading' || q.status === 'solving') && Date.now() - q.since > 75e3) { setRow(q.row.site.id, { status: 'error', text: q.status === 'loading' ? 'Bill page did not load' : 'No bill shown after the code' }); quickEnd(true); } }, 5000);
    return () => { window.removeEventListener('message', on); clearInterval(t); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { if (quick?.status === 'captcha') quickInput.current?.focus(); }, [quick?.status, quick?.attempt]);

  const stop = () => { runningRef.current = false; setRunning(false); };
  const download = (r: Row) => { const f = state[r.site.id]?.file; if (!f) return; const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = `Bill_${r.site.site_code}_${state[r.site.id]?.month ?? 'latest'}.pdf`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };

  const shiftMonth=(m:string,n:number)=>{const [y,mo]=m.split('-').map(Number);return new Date(Date.UTC(y,mo-1+n,1)).toISOString().slice(0,7)};
  const months=Array.from({length:6},(_,i)=>shiftMonth(coverageMonth,i-5));
  const pdfs=new Map<string,BillCycle>();
  const history=new Map<string,BillCycle[]>();
  for(const b of [...cycles,...fresh])if(b.bill_pdf_path&&b.billing_month){const id=String(b.site_id);pdfs.set(id+'|'+b.billing_month.slice(0,7),b);history.set(id,[...(history.get(id)||[]),b]);}
  const statusFor=(r:Row,m:string)=>{
    const id=String(r.site.id),list=history.get(id)||[],pdf=pdfs.get(id+'|'+m);
    if(pdf)return {kind:'saved',label:'Saved',due:null};
    const prior=list.filter(b=>b.reading_date&&b.billing_month.slice(0,7)<m).sort((a,b)=>b.billing_month.localeCompare(a.billing_month))[0];
    if(!prior)return {kind:'missing',label:list.length?'No earlier PDF':'No PDF history',due:null};
    const d=new Date(Date.parse(prior.reading_date!)+5*3600e3);
    const [y,mo]=m.split('-').map(Number),[py,pm]=prior.billing_month.slice(0,7).split('-').map(Number);
    const reading=dayIn(d.getUTCFullYear(),d.getUTCMonth()+(y-py)*12+mo-pm,d.getUTCDate());
    const issuanceMonth=shiftMonth(m,1);const due=Math.max(reading+ISSUE_LAG*DAY,Date.parse(issuanceMonth+'-01T00:00:00+05:00'));
    return {kind:Date.now()<due?'waiting':'overdue',label:Date.now()<due?'Awaiting new bill':'Overdue',due};
  };
  const coverage=rows.filter(r=>(!coverageGrid||r.site.grid===coverageGrid)&&(!coverageSearch||r.site.site_code.toLowerCase().includes(coverageSearch.toLowerCase().trim())));
  const totals=(kind:string)=>coverage.filter(r=>statusFor(r,coverageMonth).kind===kind).length;
  const saved=totals('saved');
  const historicalSaved=coverage.filter(r=>(history.get(String(r.site.id))||[]).length>0).length;
  const filtered=coverage.filter(r=>coverageFilter==='all'||(coverageFilter==='history'?(history.get(String(r.site.id))||[]).length>0:statusFor(r,coverageMonth).kind===coverageFilter));
  const dateLabel=(t:number|null)=>t==null?'—':new Date(t).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'Asia/Karachi'});
  const exportCoverage=()=>{const q=(v:unknown)=>'"'+String(v??'').replace(/"/g,'""')+'"';const csv=[['Site','Grid','DISCO',...months,'Selected month status','Latest PDF','Estimated availability'],...filtered.map(r=>[r.site.site_code,r.site.grid,r.disco,...months.map(m=>statusFor(r,m).label),statusFor(r,coverageMonth).label,r.latestPdf?.billing_month??null,dateLabel(statusFor(r,coverageMonth).due)])].map(a=>a.map(q).join(',')).join('\r\n');const u=URL.createObjectURL(new Blob(['\uFEFF'+csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=u;a.download='MeterGuard_PDF_Coverage_'+region+'_'+coverageMonth+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);};
  const openCoveragePdf=async(b:BillCycle)=>{setCoverageError('');const {data,error}=await client.storage.from('meter-bills').createSignedUrl(b.bill_pdf_path!,300);if(error||!data?.signedUrl){setCoverageError(error?.message||'PDF unavailable');setNotice({kind:'err',text:error?.message||'PDF unavailable'});return;}window.open(data.signedUrl,'_blank','noopener,noreferrer');};
  return <section className="mg-reading-panel mg-fetch"><style>{`.mg-fetch .coverage-tools{display:grid;grid-template-columns:minmax(150px,1fr) minmax(140px,1fr) minmax(140px,1fr) auto auto;gap:10px;align-items:center;margin:14px 0}.mg-fetch .coverage-tools input,.mg-fetch .coverage-tools select{width:100%;min-width:0;margin:0;height:40px;box-sizing:border-box}.mg-fetch .coverage-tools button{white-space:nowrap;height:40px}.mg-fetch .coverage-kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:12px 0}.mg-fetch .coverage-kpis button{width:100%;min-width:0;text-align:left;display:flex;flex-direction:column;align-items:flex-start;padding:16px 20px;border-radius:12px;background:#f1f7f5;border:1px solid #d4e4df;gap:4px}.mg-fetch .coverage-kpis button.ok{background:#e8f7ed;color:#13753e}.mg-fetch .coverage-kpis button.overdue{background:#fff0ee;color:#b52c2c}.mg-fetch .coverage-kpis button.on{outline:2px solid currentColor;outline-offset:-2px}.mg-fetch .coverage-kpis b{font-size:30px;line-height:1.1;font-variant-numeric:tabular-nums}.mg-fetch .coverage-progress{background:#f2f7f5;border:1px solid #dbe8e2;border-radius:10px;padding:12px 16px;margin:12px 0 16px}.mg-fetch .coverage-progress-head{display:flex;justify-content:space-between;align-items:center;font-size:13px;margin-bottom:8px}.mg-fetch .coverage-track{height:9px;border-radius:8px;background:#e8d9d7;overflow:hidden}.mg-fetch .coverage-track>div{height:100%;background:#16845e;border-radius:8px}.mg-fetch .coverage-table tbody tr:nth-child(even){background:#f7faf9}.mg-fetch .coverage-table td{padding:9px 12px}.mg-fetch .coverage-table th{padding:10px 12px;white-space:nowrap}.mg-fetch .coverage-table tbody tr:hover{background:#eaf5ef}@media(max-width:900px){.mg-fetch .coverage-tools{grid-template-columns:repeat(2,minmax(0,1fr))}.mg-fetch .coverage-kpis button{padding:10px; font-size:11px}.mg-fetch .coverage-kpis b{font-size:22px}.mg-fetch .coverage-kpis{gap:6px}}.mg-fetch .coverage-kpis button{background:linear-gradient(120deg,#164a9e,#2879df);color:white;border:0;box-shadow:0 4px 12px #163b7520}.mg-fetch .coverage-kpis button.ok{background:linear-gradient(120deg,#087443,#16a568);color:white}.mg-fetch .coverage-kpis button.overdue{background:linear-gradient(120deg,#b51e35,#e44b50);color:white}.mg-fetch .coverage-kpis button b{color:white}.mg-fetch .coverage-kpis button.on{outline:3px solid #e6b94e;outline-offset:-3px}.mg-fetch .coverage-progress{background:linear-gradient(110deg,#5631a0,#8551ca);color:white;border:0}.mg-fetch .coverage-progress-head,.mg-fetch .coverage-progress-head strong,.mg-fetch .coverage-progress-head b{color:white}.mg-fetch .coverage-track{background:#ffffff45}.mg-fetch .coverage-track>div{background:#fff}.mg-fetch .coverage-kpis button svg{color:white;margin-bottom:4px}.mg-fetch .coverage-kpis{grid-template-columns:repeat(6,minmax(0,1fr))}.mg-fetch .coverage-kpis button.waiting{background:linear-gradient(120deg,#925700,#c28a19);color:white}.mg-fetch .coverage-kpis button.missing{background:linear-gradient(120deg,#475569,#64748b);color:white}.mg-fetch .coverage-cell{display:inline-block;white-space:nowrap;padding:5px 8px;border:0;border-radius:6px;font-size:11px;font-weight:600}.mg-fetch .coverage-cell.saved{background:#d9f5e3;color:#146534;cursor:pointer}.mg-fetch .coverage-cell.waiting{background:#fff0c7;color:#865500}.mg-fetch .coverage-cell.overdue{background:#fee2e2;color:#a61b2b}.mg-fetch .coverage-cell.missing{background:#edf0f3;color:#596575}@media(max-width:900px){.mg-fetch .coverage-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}`}</style>
    <div style={{display:'flex',gap:8,flexWrap:'wrap',marginBottom:12}}><button type="button" className={view==='coverage'?'primary':'photo-btn'} onClick={()=>setView('coverage')}>Monthly PDF Coverage</button><button type="button" className={view==='fetch'?'primary':'photo-btn'} onClick={()=>setView('fetch')}>Fetch Bills</button></div>
    {view==='coverage'?<>
      <div className="mg-section-title">Monthly Bill PDF Coverage — {region}</div>
      <p>Sites with any PDF counts all historical uploads. Selected month PDFs saved counts only the chosen billing month. Expected availability is estimated from the previous reading cycle plus five days.</p>
      <p style={{fontWeight:600}}>Billing month: {monthLabel(coverageMonth)} · Expected issuance month: {monthLabel(shiftMonth(coverageMonth,1))}. Bills are monitored one month in arrears.</p>
      <div className="coverage-tools"><input aria-label="Billing month" type="month" value={coverageMonth} onChange={e=>{if(e.target.value)setCoverageMonth(e.target.value);setCoveragePage(1)}}/><select aria-label="Grid" value={coverageGrid} onChange={e=>{setCoverageGrid(e.target.value);setCoveragePage(1)}}><option value="">All grids</option>{[...new Set(rows.map(r=>r.site.grid).filter(Boolean))].sort().map(g=><option key={g} value={g!}>{g}</option>)}</select><input aria-label="Search site" placeholder="Site ID" value={coverageSearch} onChange={e=>{setCoverageSearch(e.target.value);setCoveragePage(1)}}/><button type="button" className="photo-btn" onClick={exportCoverage}>Export CSV</button><button type="button" className="photo-btn" onClick={onSaved}>Refresh</button></div>
      <div className="coverage-kpis">{[{k:'all',t:'Total sites',n:coverage.length,c:'all'},{k:'history',t:'Sites with any PDF',n:historicalSaved,c:'ok'},{k:'saved',t:monthLabel(coverageMonth)+' PDFs saved',n:saved,c:'ok'},{k:'waiting',t:'Awaiting new bill',n:totals('waiting'),c:'waiting'},{k:'overdue',t:'Overdue',n:totals('overdue'),c:'overdue'},{k:'missing',t:'No earlier PDF',n:totals('missing'),c:'missing'}].map(k=><button type="button" key={k.k} className={'mg-due-chip '+k.c+(coverageFilter===k.k?' on':'')} onClick={()=>{setCoverageFilter(k.k);setCoveragePage(1)}}>{k.k==='all'?<Layers size={22}/>:(k.k==='saved'||k.k==='history')?<FileCheck size={22}/>:<FileClock size={22}/>}<b>{k.n}</b>{k.t}</button>)}</div>
      <div className="coverage-progress"><div className="coverage-progress-head"><b>Selected month PDF coverage</b><strong>{coverage.length?(100*saved/coverage.length).toFixed(1):'0'}% · {saved} / {coverage.length}</strong></div><div className="coverage-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={coverage.length?100*saved/coverage.length:0}><div style={{width:(coverage.length?100*saved/coverage.length:0)+'%'}}/></div></div>
      {coverageError&&<p role="alert">{coverageError}</p>}
      <p style={{fontSize:12}}>🟢 Saved (click to view PDF) · 🟡 Awaiting estimated availability · 🔴 Overdue · ⚪ No earlier PDF / date unknown</p>
      <div className="table-wrap"><table className="mg-bill-table coverage-table"><thead><tr>{['Site','Grid',...months.map(monthLabel),'Latest PDF','Expected availability','Selected month status'].map((t,i)=><th key={i}>{t}</th>)}</tr></thead><tbody>{filtered.slice((coveragePage-1)*100,coveragePage*100).map(r=>{const st=statusFor(r,coverageMonth);return <tr key={r.site.id}><td><b>{r.site.site_code}</b></td><td>{r.site.grid||'—'}</td>{months.map(m=>{const b=pdfs.get(String(r.site.id)+'|'+m),v=statusFor(r,m);return <td key={m}>{b?<button type="button" className="coverage-cell saved" title={monthLabel(m)+' PDF'} onClick={()=>void openCoveragePdf(b)}>✓ Saved</button>:<span className={'coverage-cell '+v.kind} title={v.label+' · '+dateLabel(v.due)}>{v.kind==='waiting'?'Awaiting':v.kind==='overdue'?'Overdue':'—'}</span>}</td>})}<td>{monthLabel(r.latestPdf?.billing_month ?? r.lastMonth)}</td><td>{dateLabel(st.due)}</td><td><span className={'coverage-cell '+st.kind}>{st.label}</span></td></tr>})}</tbody></table></div>
      <div style={{display:'flex',gap:8,alignItems:'center',marginTop:10}}><button type="button" disabled={coveragePage<=1} onClick={()=>setCoveragePage(p=>p-1)}>Previous</button><span>{filtered.length} sites · Page {coveragePage} / {Math.max(1,Math.ceil(filtered.length/100))}</span><button type="button" disabled={coveragePage*100>=filtered.length} onClick={()=>setCoveragePage(p=>p+1)}>Next</button></div>
    </>:<>
    <div className="mg-section-title"><Globe size={20} /> Fetch Latest Bills from the DISCO website — {region}</div>
    <p>Click <b>Show CAPTCHAs</b> to start batch fetching (one per DISCO website: LESCO allows one valid CAPTCHA at a time). Type the code and press <b>Enter</b>; the next CAPTCHA appears as soon as the code is accepted, while that bill is saved to MeterGuard by itself (reading, units and 12-month history) and a copy of the PDF downloads to your computer. <b>Fetch</b> on a row opens one site's CAPTCHA in a pop-up. Saved PDFs move to Saved Bills automatically; reading extraction does not block PDF coverage. If a bill page is open but nothing happens, press the green <b>⚡ Save this bill to MeterGuard</b> button at the bottom-right of the bill — keep this page open in another tab.</p>
    {!ext && <div className="mg-bill-note warn mg-fetch-install"><PlugZap size={18} /><div><b>Install the MeterGuard Bill Fetch add-on once (Chrome or Edge).</b>
      <ol><li><a href={EXT_ZIP} download>Download the add-on</a> and unzip it (Extract All) to a folder you keep. The folder you pick in step 3 must contain <code>manifest.json</code>.</li>
        <li>Open <code>chrome://extensions</code> (Edge: <code>edge://extensions</code>) and turn on <b>Developer mode</b>.</li>
        <li>Click <b>Load unpacked</b> and choose the unzipped folder, then reload this page.</li></ol>
      <small>While a bill is saved, the browser shows "MeterGuard Bill Fetch started debugging this browser" for a second — that is how it prints the bill to PDF.</small></div></div>}
    {notice && <div className={'mg-bill-note ' + notice.kind}>{notice.text}<button type="button" onClick={() => setNotice(null)} aria-label="Dismiss">×</button></div>}
    <div className="mg-due-chips">{([{id:'pending',label:'Pending Fetch',n:queue.length},{id:'saved',label:'Saved Bills',n:savedRows.length},{id:'missing',label:'Missing Reference',n:noAccount}] as const).map(t=><button type="button" key={t.id} className={'mg-due-chip '+(fetchTab===t.id?'on ':'')+(t.id==='saved'?'ok':t.id==='missing'?'none':'all')} onClick={()=>setFetchTab(t.id)}><b>{t.n}</b>{t.label}</button>)}</div>
    <div className="mg-due-tools"><label>Billing month <input type="month" value={coverageMonth} onChange={e=>{if(e.target.value)setCoverageMonth(e.target.value)}} disabled={running}/></label>
      {running && <button type="button" className="primary" onClick={stop}><Pause size={16} /> Pause after this bill</button>}
      <select value={disco} onChange={e => setDisco(e.target.value)}><option value="all">All DISCOs</option>{discos.map(d => <option key={d}>{d}</option>)}</select>

    </div>
    <div className="mg-due-tools"><input aria-label="Filter site" placeholder="Search Site ID" value={siteSearch} onChange={e=>setSiteSearch(e.target.value)}/></div>
    {fetchTab==='pending' && ext && !running && <CaptchaDesk inline client={client} region={region} month={coverageMonth} queue={queue.filter(r=>!r.pendingPdf && r.site.id!==quick?.row.site.id)} all={scoped} isSaved={id=>savedIds.has(id)} ext={ext} operatorName={localStorage.getItem('mg_name')||''} process={deskProcess} onBusy={setDeskBusy} onExit={()=>{}}/>}
    <div className="table-wrap"><table className="mg-bill-table mg-due-table"><thead><tr><th>Site</th><th>DISCO</th><th>Reference / Consumer ID</th><th>Last bill in MeterGuard</th><th>Bill due</th><th>Fetch status</th><th /></tr></thead>
      <tbody>{visibleRows.slice((page-1)*100,page*100).map(r => {
        const s = state[r.site.id];
        return <tr key={r.site.id} className={current === r.site.id ? 'mg-fetch-current' : ''}>
          <td><b>{r.site.site_code}</b><small>{r.site.grid ?? ''}</small></td>
          <td>{r.disco}</td>
          <td>{fetchable(r) ? <>{r.ref ?? '—'}<small>{r.consumer ? 'Cust ' + r.consumer : ''}{r.ref ? ' · ' + r.ru : ''}</small></>
            : <div className="mg-acct-in"><input placeholder="14-digit reference no." value={acctInput[r.site.id] ?? ''} onChange={e => setAcctInput(m => ({ ...m, [r.site.id]: e.target.value }))} onKeyDown={e => { if (e.key === 'Enter') void saveAccount(r); }} />
                <button type="button" className="photo-btn" onClick={() => void saveAccount(r)}>Save</button>
                {!WEB_DISCOS.has(r.disco) && <select value={acctDisco[r.site.id] ?? regionDisco ?? ''} onChange={e => setAcctDisco(m => ({ ...m, [r.site.id]: e.target.value }))}><option value="">DISCO…</option>{[...WEB_DISCOS].map(d => <option key={d}>{d}</option>)}</select>}
                {acctMsg[r.site.id] && <small className="bad">{acctMsg[r.site.id]}</small>}</div>}</td>
          <td>{r.latestPdf ? <button type="button" className="photo-btn" onClick={()=>void openCoveragePdf(r.latestPdf!)}>{monthLabel(r.latestPdf.billing_month)} · View PDF</button> : '— no PDF'}</td>
          <td>{r.dueMonth ? monthLabel(r.dueMonth) : r.pendingPdf ? 'PDF saved' : r.lastMonth ? 'Not yet' : 'No bill PDF yet'}{r.missing > 1 && <small>{r.missing} bills behind</small>}</td>
          <td><span className={'mg-due-tag ' + ({ saved: 'ok', same: 'due', review: 'overdue', error: 'overdue' } as Record<string, string>)[s?.status ?? ''] }>{fetchTab==='saved'?'Saved':fetchTab==='missing'?'Missing reference':label[s?.status ?? 'pending']}</span>{s?.text && <small>{s.text}</small>}</td>
          <td>{r.pendingPdf && fetchTab!=='missing' ? <button type="button" className="photo-btn" disabled={s?.status==='reading'||running||!!quick||deskBusy.includes(r.site.id)} onClick={()=>void retrySaved(r)}>{s?.status==='reading'?'Reading…':'Read saved PDF'}</button> : fetchTab==='saved' ? <span>Saved</span> : fetchTab==='missing' ? <span>Account required</span> : s?.file && s.status !== 'saved' ? <button type="button" className="photo-btn" onClick={() => download(r)}><Download size={14} /> PDF</button>
            : <button type="button" className="photo-btn" disabled={!ext || running || !!quick || !fetchable(r) || deskBusy.includes(r.site.id)} title={deskBusy.includes(r.site.id) ? 'Its CAPTCHA is shown above' : fetchable(r) ? '' : 'Enter the reference no. first'} onClick={() => quickFetch(r)}><Globe size={14} /> Fetch</button>}</td>
        </tr>;
      })}
        {!visibleRows.length && <tr><td colSpan={7} className="mg-bill-empty-row">No sites in this tab.</td></tr>}</tbody></table></div>
    <div className="mg-due-tools"><button type="button" className="photo-btn" disabled={page<=1} onClick={()=>setListPage(page-1)}>Previous</button><span>{visibleRows.length} sites · Page {page} / {pageCount}</span><button type="button" className="photo-btn" disabled={page>=pageCount} onClick={()=>setListPage(page+1)}>Next</button></div>
    
    </>}
      {quick && <div className="overlay" style={{zIndex:60}} onMouseDown={e=>{if(e.target===e.currentTarget){setRow(quick.row.site.id,{status:'skipped',text:'Cancelled'});quickEnd(true);}}}>
      <div className="dialog" style={{maxWidth:560}}>
        <div className="dialog-header"><div><h2>Site {quick.row.site.site_code} · {quick.row.disco}</h2><p>{quick.row.ref ?? 'Cust ' + quick.row.consumer}{(quick.attempt??1)>1?` · try ${quick.attempt} of 4`:''}</p></div>
          <button type="button" className="icon-btn" aria-label="Cancel" onClick={()=>{setRow(quick.row.site.id,{status:'skipped',text:'Cancelled'});quickEnd(true);}}>×</button></div>
        <div style={{padding:'4px 22px 22px',display:'grid',gap:12}}>
          <div style={{background:'#fff',border:'1px solid #d4e4df',borderRadius:12,minHeight:100,display:'flex',alignItems:'center',justifyContent:'center',padding:10}}>
            {quick.status==='captcha'&&quick.image?<img src={quick.image} alt="CAPTCHA" style={{width:'100%',maxWidth:380}}/>
            :quick.status==='captcha'&&quick.image===null?<span style={{textAlign:'center'}}>The CAPTCHA picture could not be copied. <button type="button" className="photo-btn" onClick={()=>quickPost('desk-show',{site:quick.row.site.site_code})}>Show the bill tab</button> and type it there.</span>
            :<span style={{color:'#55707a'}}>{quick.status==='loading'?'Loading the CAPTCHA…':quick.status==='solving'?'Checking the code…':quick.status==='saving'?'Code accepted — saving the bill PDF…':'Loading new picture…'}</span>}
          </div>
          {quick.note&&<div style={{color:'#b45309',fontSize:13}}>DISCO page: {quick.note}</div>}
          <input ref={quickInput} value={quickCode} onChange={e=>setQuickCode(e.target.value)} disabled={quick.status!=='captcha'} placeholder="Type the code and press Enter" autoComplete="off" spellCheck={false}
            onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();quickSubmit();}else if(e.key==='Escape'){e.preventDefault();setRow(quick.row.site.id,{status:'skipped',text:'Cancelled'});quickEnd(true);}else if(e.key==='F2'){e.preventDefault();quickNew();}}}
            style={{fontSize:26,letterSpacing:3,textAlign:'center',padding:'10px 12px',borderRadius:10,border:'2px solid #16845e',fontFamily:'ui-monospace,monospace'}}/>
          <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap',fontSize:12,color:'#55707a'}}>
            <button type="button" className="primary" disabled={quick.status!=='captcha'||!quickCode.trim()} onClick={quickSubmit}>Submit</button>
            <button type="button" className="photo-btn" disabled={quick.status!=='captcha'} onClick={quickNew}>New picture</button>
            <span>Enter submit · F2 new picture · Esc cancel</span>
          </div>
        </div>
      </div>
    </div>}
  </section>;
}
