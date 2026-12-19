import { useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Keyboard, Pause, Play, RefreshCw, RotateCcw, SkipForward, ExternalLink } from 'lucide-react';
import type { BillSite } from './BillUpload';

// CAPTCHA Desk — the operator only types CAPTCHA codes; everything else runs by itself.
// The add-on keeps the next bills loading in background tabs and sends each CAPTCHA picture here.
// The typed code goes back to that tab, the bill opens, is printed to PDF and saved like any fetched bill.
// Several operators can work at once: each site is claimed in mg_fetch_claims so no bill is fetched twice.

export type DeskRow = { site: BillSite; disco: string; ref: string | null; consumer: string | null; ru: string };
type SlotStatus = 'loading' | 'captcha' | 'solving' | 'saving';
type Slot = { row: DeskRow; status: SlotStatus; image?: string | null; attempt?: number; note?: string | null; diag?: string; since: number };
type Outcome = { saved: boolean; text: string };

const MAX_ATTEMPTS = 4, LOAD_LIMIT = 75e3, SOLVE_LIMIT = 75e3;
// Each DISCO website keeps ONE valid CAPTCHA per browser session. Add-on 1.2.0+ gives every bill tab its own
// session, so up to 6 CAPTCHAs are shown at once. With an older add-on only one site per website (LESCO / PITC)
// is at the CAPTCHA stage at a time and the next loads when the previous bill is on screen.
const website = (r: DeskRow) => r.disco === 'LESCO' ? 'LESCO' : 'PITC';
const atCaptchaStage = (s: Slot) => s.status === 'loading' || s.status === 'captcha' || s.status === 'solving';
const b64File = (b64: string, name: string) => { const bin = atob(b64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new File([u], name, { type: 'application/pdf' }); };
const post = (type: string, extra: Record<string, unknown>) => window.postMessage({ source: 'mg-app', type, ...extra }, location.origin);
const newer = (v: string | null, min: string) => { if (!v) return false; const a = v.split('.').map(Number), b = min.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); } return true; };

export default function CaptchaDesk({ client, region, month, queue, all, isSaved, ext, operatorName, process, autoStart, inline, onBusy, onExit }: {
  client: SupabaseClient; region: string; month: string;
  queue: DeskRow[];                 // sites still to fetch for this month (already in priority order)
  all: DeskRow[];                   // every site in scope, for progress
  isSaved: (id: string) => boolean; // this month's PDF is in MeterGuard
  ext: string | null; operatorName: string;
  process: (row: DeskRow, file: File) => Promise<Outcome>;
  autoStart?: boolean;
  inline?: boolean;                 // shown at the top of the Fetch Bills list: CAPTCHA cards only
  onBusy?: (ids: string[]) => void; // sites the desk is working on (their Fetch buttons are disabled)
  onExit: () => void;
}) {
  const operator = useMemo(() => { let o = sessionStorage.getItem('mg_desk_op'); if (!o) { o = crypto.randomUUID(); sessionStorage.setItem('mg_desk_op', o); } return o; }, []);
  const failKey = `mg_desk_failed:${region}:${month}`;
  const [failed, setFailed] = useState<Record<string, string>>(() => { try { return JSON.parse(localStorage.getItem(failKey) || '{}'); } catch { return {}; } });
  useEffect(() => { try { setFailed(JSON.parse(localStorage.getItem(failKey) || '{}')); } catch { setFailed({}); } }, [failKey]);
  useEffect(() => { try { localStorage.setItem(failKey, JSON.stringify(failed)); } catch { /* storage full or blocked */ } }, [failKey, failed]);

  const [grid, setGrid] = useState('');
  const [active, setActive] = useState(false);
  const [slots, setSlots] = useState<Slot[]>([]);
  const [session, setSession] = useState({ saved: 0, failed: 0, started: 0 });
  const [recent, setRecent] = useState<{ code: string; ok: boolean; text: string }[]>([]);
  const [view, setView] = useState<'pending' | 'failed' | 'saved'>('pending');
  const slotsRef = useRef<Slot[]>([]), activeRef = useRef(false), filling = useRef(false), taken = useRef(new Set<string>());
  const queueRef = useRef(queue), failedRef = useRef(failed), gridRef = useRef(grid);
  const processRef = useRef(process);
  queueRef.current = queue; failedRef.current = failed; gridRef.current = grid; processRef.current = process;
  const put = (next: Slot[]) => { slotsRef.current = next; setSlots(next); };
  const patch = (id: string, p: Partial<Slot>) => put(slotsRef.current.map(s => s.row.site.id === id ? { ...s, ...p } : s));
  const ready = newer(ext, '1.1.1'), isolated = newer(ext, '1.2.2');
  const ahead = isolated ? 6 : 3, aheadRef = useRef(ahead), isolatedRef = useRef(isolated);
  aheadRef.current = ahead; isolatedRef.current = isolated;

  const inScope = (r: DeskRow) => !grid || r.site.grid === grid;
  const pending = queue.filter(r => inScope(r) && !failed[r.site.id]);
  const failedRows = all.filter(r => failed[r.site.id] && !isSaved(r.site.id) && inScope(r));
  const savedRows = all.filter(r => isSaved(r.site.id) && inScope(r));
  const grids = useMemo(() => [...new Set(all.map(r => r.site.grid).filter(Boolean) as string[])].sort(), [all]);

  const release = (id: string) => { void client.rpc('mg_release_fetch', { p_site: id, p_operator: operator }); };
  function finish(id: string, ok: boolean, text: string, closeTab: boolean) {
    const s = slotsRef.current.find(x => x.row.site.id === id); if (!s) return;
    if (closeTab) post('desk-close', { site: s.row.site.site_code });
    put(slotsRef.current.filter(x => x.row.site.id !== id));
    release(id);
    if (ok) setFailed(f => { const n = { ...f }; delete n[id]; return n; });
    else setFailed(f => ({ ...f, [id]: text }));
    setSession(v => ({ ...v, saved: v.saved + (ok ? 1 : 0), failed: v.failed + (ok ? 0 : 1) }));
    setRecent(r => [{ code: s.row.site.site_code, ok, text }, ...r].slice(0, 8));
    void fill();
  }

  /** Keeps AHEAD bill pages loading: claims the next free site and asks the add-on to open it in the background. */
  async function fill() {
    if (filling.current) return; filling.current = true;
    try {
      while (activeRef.current && slotsRef.current.filter(atCaptchaStage).length < aheadRef.current && slotsRef.current.length < aheadRef.current + 4) {
        const busy = new Set(isolatedRef.current ? [] : slotsRef.current.filter(atCaptchaStage).map(s => website(s.row)));
        const r = queueRef.current.find(x => !busy.has(website(x)) && (!gridRef.current || x.site.grid === gridRef.current) && !failedRef.current[x.site.id] && !taken.current.has(x.site.id) && !slotsRef.current.some(s => s.row.site.id === x.site.id));
        if (!r) break;
        taken.current.add(r.site.id);
        const { data, error } = await client.rpc('mg_claim_fetch', { p_site: r.site.id, p_month: month + '-01', p_operator: operator, p_name: operatorName || null });
        if (error) { setRecent(x => [{ code: r.site.site_code, ok: false, text: 'Claim failed: ' + error.message }, ...x].slice(0, 8)); continue; }
        if (!data) continue; // another operator is fetching this site
        put([...slotsRef.current, { row: r, status: 'loading', since: Date.now() }]);
        post('desk-open', { job: { site: r.site.site_code, siteId: r.site.id, disco: r.disco, ref: r.ref, consumer: r.consumer, ru: r.ru } });
      }
      if (activeRef.current && !slotsRef.current.length) { activeRef.current = false; setActive(false); }
    } finally { filling.current = false; }
  }

  // Messages from the add-on about desk tabs.
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== window || e.data?.source !== 'mg-ext' || !e.data.site) return;
      const m = e.data, s = slotsRef.current.find(x => x.row.site.site_code === m.site);
      if (!s) return;
      const id = s.row.site.id;
      if (m.type === 'mg-captcha') {
        if ((m.attempt || 1) > MAX_ATTEMPTS) { finish(id, false, `CAPTCHA not accepted after ${MAX_ATTEMPTS} tries${m.note ? ' — ' + m.note : ''}`, true); return; }
        patch(id, { status: 'captcha', image: typeof m.image === 'string' && m.image.startsWith('data:image/png;base64,') ? m.image : null, attempt: m.attempt || 1, note: m.note || null, diag: typeof m.diag === 'string' ? m.diag.slice(0, 300) : undefined, since: Date.now() });
      } else if (m.type === 'mg-bill-status') {
        if (m.status === 'closed') finish(id, false, 'Bill tab was closed', false);
        else if (m.status === 'badref') finish(id, false, m.text || 'DISCO: invalid reference number or customer ID', true);
        else if (m.status === 'retry') patch(id, { note: m.text });
        else if (m.status === 'accepted') { patch(id, { status: 'saving', since: Date.now() }); void fill(); }
      } else if (m.type === 'mg-bill-error') finish(id, false, m.error || 'Could not save the bill', true);
      else if (m.type === 'mg-bill') {
        patch(id, { status: 'saving', since: Date.now() });
        void processRef.current(s.row, b64File(m.pdf, `Bill_${m.site}.pdf`))
          .then(o => finish(id, o.saved, o.text, false))
          .catch(err => finish(id, false, err instanceof Error ? err.message : String(err), false));
      }
    };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Watchdog: a page that never loads, or no bill after the code, goes to the Failed list.
  useEffect(() => {
    const t = setInterval(() => {
      const now = Date.now();
      for (const s of slotsRef.current) {
        if (s.status === 'loading' && now - s.since > LOAD_LIMIT) finish(s.row.site.id, false, 'Bill page did not load', true);
        else if (s.status === 'solving' && now - s.since > SOLVE_LIMIT) finish(s.row.site.id, false, 'No bill shown after the code (DISCO page error)', true);
        else if (s.status === 'saving' && now - s.since > 180e3) finish(s.row.site.id, false, 'Bill shown but not saved within 3 minutes', true);
      }
    }, 5000);
    return () => clearInterval(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Leaving the desk closes its tabs and frees its claims.
  useEffect(() => () => { for (const s of slotsRef.current) { post('desk-close', { site: s.row.site.site_code }); void client.rpc('mg_release_fetch', { p_site: s.row.site.id, p_operator: operator }); } }, [client, operator]);

  const [codes, setCodes] = useState<Record<string, string>>({});
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  const start = () => { taken.current = new Set(); activeRef.current = true; setActive(true); setSession(v => ({ ...v, started: v.started || Date.now() })); void fill(); };
  const pause = () => { activeRef.current = false; setActive(false); for (const s of slotsRef.current) { post('desk-close', { site: s.row.site.site_code }); release(s.row.site.id); } put([]); };
  // Opened by default (Fetch Bills list) or from the Start button: begin straight away.
  const autoDone = useRef(false);
  useEffect(() => { if (autoStart && !autoDone.current && ready && pending.length) { autoDone.current = true; start(); } });
  useEffect(() => { onBusy?.(slots.map(s => s.row.site.id)); }, [slots, onBusy]);

  const waiting = slots.filter(s => s.status === 'captcha');
  const focusNext = (after?: string) => {
    const order = slotsRef.current.filter(s => s.status === 'captcha' && s.row.site.id !== after);
    const id = order[0]?.row.site.id; if (id) setTimeout(() => inputs.current[id]?.focus(), 30);
  };
  // A new CAPTCHA takes the cursor only when the operator is not typing in another one.
  useEffect(() => {
    const a = document.activeElement as HTMLElement | null;
    if (!a || !a.classList.contains('dk-in')) focusNext();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting.map(s => s.row.site.id + ':' + s.attempt).join(',')]);
  const submit = (s: Slot) => {
    const code = (codes[s.row.site.id] || '').trim(); if (!code || s.status !== 'captcha' || !s.image) return;
    post('desk-solve', { site: s.row.site.site_code, code });
    patch(s.row.site.id, { status: 'solving', since: Date.now() });
    setCodes(c => ({ ...c, [s.row.site.id]: '' }));
    focusNext(s.row.site.id);
  };
  const skip = (s: Slot) => { finish(s.row.site.id, false, 'Skipped by operator', true); focusNext(s.row.site.id); };
  const newImage = (s: Slot) => { post('desk-reload', { site: s.row.site.site_code }); patch(s.row.site.id, { image: undefined }); };
  const onKey = (e: React.KeyboardEvent, s: Slot) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(s); }
    else if (e.key === 'Escape') { e.preventDefault(); skip(s); }
    else if (e.key === 'F2') { e.preventDefault(); newImage(s); }
  };

  const mins = session.started ? (Date.now() - session.started) / 60000 : 0;
  const rate = mins > 0.5 ? session.saved / mins : 0;
  const eta = rate > 0 ? Math.round(pending.length / rate) : null;
  const gridStats = grids.filter(g => !grid || g === grid).map(g => {
    const rs = all.filter(r => r.site.grid === g), sv = rs.filter(r => isSaved(r.site.id)).length, fl = rs.filter(r => failed[r.site.id] && !isSaved(r.site.id)).length;
    return { g, total: rs.length, saved: sv, failed: fl, pending: rs.length - sv - fl };
  });
  const totalScope = all.filter(inScope).length;
  const pct = totalScope ? 100 * savedRows.length / totalScope : 0;
  const retryAll = () => { setFailed(f => { const n = { ...f }; for (const r of failedRows) delete n[r.site.id]; return n; }); taken.current = new Set(); setTimeout(() => void fill(), 50); };
  const retryOne = (id: string) => { setFailed(f => { const n = { ...f }; delete n[id]; return n; }); taken.current.delete(id); setTimeout(() => void fill(), 50); };
  const label: Record<SlotStatus, string> = { loading: 'Loading CAPTCHA…', captcha: '', solving: 'Checking code…', saving: 'Saving bill & PDF…' };

  const cards = <div className="dk-cards">{slots.map(s => {
    const id = s.row.site.id;
    return <div key={id} className={'dk-c ' + s.status}>
      <div className="dk-c-h"><b>{s.row.site.site_code}</b><span>{s.row.disco} · {s.row.ref ?? 'Cust ' + s.row.consumer}{(s.attempt ?? 1) > 1 ? ` · try ${s.attempt}/${MAX_ATTEMPTS}` : ''}</span></div>
      <div className="dk-c-img">{s.status === 'captcha' && s.image ? <img src={s.image} alt={'CAPTCHA ' + s.row.site.site_code} onError={() => patch(id, { image: null, note: 'CAPTCHA image could not render. Open the bill tab to enter it there.' })} />
        : s.status === 'captcha' && s.image === null ? <button type="button" className="photo-btn" onClick={() => post('desk-show', { site: s.row.site.site_code })}><ExternalLink size={13} /> Picture not copied — type it in the bill tab</button>
        : <span>{s.status === 'captcha' ? 'Loading new picture…' : label[s.status]}</span>}</div>
      {s.note && s.status === 'captcha' && <div className="dk-c-note">{s.note}</div>}
      {s.diag && s.status === 'captcha' && <div style={{ fontSize: 10.5, opacity: .75, wordBreak: 'break-all' }}>{s.diag}</div>}
      <div className="dk-c-row">
        <input ref={el => { inputs.current[id] = el; }} className="dk-in" value={codes[id] || ''} disabled={s.status !== 'captcha' || !s.image} onChange={e => setCodes(c => ({ ...c, [id]: e.target.value }))} onKeyDown={e => onKey(e, s)} placeholder={s.status === 'captcha' ? 'Code + Enter' : ''} autoComplete="off" autoCapitalize="off" spellCheck={false} aria-label={'CAPTCHA for site ' + s.row.site.site_code} />
        <button type="button" className="icon-btn" title="Open original bill tab to view CAPTCHA" disabled={s.status !== 'captcha'} onClick={() => post('desk-show', { site: s.row.site.site_code })}><ExternalLink size={14} /></button>
        <button type="button" className="icon-btn" title="New picture (F2)" disabled={s.status !== 'captcha'} onClick={() => newImage(s)}><RefreshCw size={14} /></button>
        <button type="button" className="icon-btn" title="Skip this site (Esc)" onClick={() => skip(s)}><SkipForward size={14} /></button>
      </div>
    </div>;
  })}</div>;

  const css = `.mg-desk{display:grid;gap:12px}.mg-desk .dk-top{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.mg-desk .dk-top select{height:38px}
.mg-desk .dk-kpis{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}.mg-desk .dk-kpis button,.mg-desk .dk-kpis div{border:0;border-radius:12px;padding:12px 14px;color:#fff;text-align:left;display:flex;flex-direction:column;gap:2px}.mg-desk .dk-kpis button{cursor:pointer}.mg-desk .dk-kpis b{font-size:26px;font-variant-numeric:tabular-nums}.mg-desk .dk-kpis .p{background:linear-gradient(120deg,#164a9e,#2879df)}.mg-desk .dk-kpis .s{background:linear-gradient(120deg,#087443,#16a568)}.mg-desk .dk-kpis .f{background:linear-gradient(120deg,#b51e35,#e44b50)}.mg-desk .dk-kpis .r{background:linear-gradient(120deg,#5631a0,#8551ca)}.mg-desk .dk-kpis .e{background:linear-gradient(120deg,#925700,#c28a19)}.mg-desk .dk-kpis .on{outline:3px solid #e6b94e;outline-offset:-3px}
.mg-desk .dk-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:10px}
.mg-desk .dk-c{background:#0f2f28;color:#fff;border-radius:14px;padding:10px 12px;display:grid;gap:8px;border:2px solid transparent}.mg-desk .dk-c.captcha{border-color:#39b37f}.mg-desk .dk-c:focus-within{border-color:#e6b94e;box-shadow:0 0 0 3px #e6b94e55}
.mg-desk .dk-c-h{display:flex;gap:8px;align-items:baseline;font-size:12px;opacity:.95;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.mg-desk .dk-c-h b{font-size:17px}
.mg-desk .dk-c-img{background:#fff;color:#55707a;border-radius:9px;height:70px;display:flex;align-items:center;justify-content:center;font-size:13px;overflow:hidden}.mg-desk .dk-c-img img{max-height:66px;max-width:100%}
.mg-desk .dk-c.solving .dk-c-img,.mg-desk .dk-c.saving .dk-c-img{background:#fff7dd}
.mg-desk .dk-c-note{color:#ffd27a;font-size:11.5px}.mg-desk .dk-c-row{display:flex;gap:6px}.mg-desk .dk-c-row .icon-btn{background:#ffffff1f;color:#fff;border:0;border-radius:8px;width:34px}
.mg-desk .dk-in{flex:1;min-width:0;font-size:22px;letter-spacing:3px;padding:6px 8px;border-radius:8px;border:2px solid #39b37f;text-align:center;font-family:ui-monospace,monospace}.mg-desk .dk-in:disabled{background:#e9efed;border-color:#c9d6d2}
.mg-desk .dk-bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:13px;color:#33504a}.mg-desk .dk-bar b{color:#0f2f28}
.mg-desk .dk-progress{background:linear-gradient(110deg,#5631a0,#8551ca);color:#fff;border-radius:10px;padding:12px 16px}.mg-desk .dk-track{height:9px;border-radius:8px;background:#ffffff45;overflow:hidden;margin-top:8px}.mg-desk .dk-track>div{height:100%;background:#fff}
.mg-desk .dk-recent{display:flex;gap:6px;flex-wrap:wrap;font-size:12px}.mg-desk .dk-recent span{border-radius:6px;padding:3px 8px}.mg-desk .dk-recent .ok{background:#d9f5e3;color:#146534}.mg-desk .dk-recent .bad{background:#fee2e2;color:#a61b2b}
@media(max-width:900px){.mg-desk .dk-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}`;

  const recentBox = recent.length > 0 && <div className="dk-recent">{recent.map((r, i) => <span key={i} className={r.ok ? 'ok' : 'bad'} title={r.text}>{r.ok ? '✓' : '✗'} {r.code}{r.ok ? '' : ' — ' + r.text.slice(0, 50)}</span>)}</div>;
  const updateNote = !isolated && <div className="mg-bill-note warn">To see several CAPTCHAs at once, update the MeterGuard Bill Fetch add-on to <b>1.2.2</b>{ext ? <> (installed: {ext})</> : ''}: <a href="/meterguard-bill-fetch.zip" download>download it</a>, unzip over the old folder, press reload ↻ on the add-on in <code>edge://extensions</code> and reload this page. Until then one CAPTCHA per DISCO website is shown at a time.</div>;

  if (inline) return <div className="mg-desk">
    <style>{css}</style>
    {!ready ? <div className="mg-bill-note warn">Update the MeterGuard Bill Fetch add-on (<a href="/meterguard-bill-fetch.zip" download>download</a>) to see the CAPTCHAs here.</div> : <>
      {updateNote}
      <div className="dk-bar">
        {active ? <button type="button" className="photo-btn" onClick={pause}><Pause size={14} /> Pause CAPTCHAs</button>
          : <button type="button" className="photo-btn" disabled={!pending.length} onClick={start}><Play size={14} /> Show CAPTCHAs</button>}
        <span><b>{waiting.length}</b> waiting for code · <b>{slots.filter(s => s.status === 'saving' || s.status === 'solving').length}</b> saving · <b>{session.saved}</b> saved now{rate ? ` (${rate.toFixed(1)}/min)` : ''} · <b>{pending.length}</b> pending</span>
        {failedRows.length > 0 && <><span style={{ color: '#a61b2b' }}><b>{failedRows.length}</b> failed</span><button type="button" className="photo-btn" onClick={retryAll}><RotateCcw size={14} /> Retry failed</button></>}
        <span style={{ marginLeft: 'auto', fontSize: 12 }}><Keyboard size={13} style={{ verticalAlign: -2 }} /> Type code + <b>Enter</b> → next CAPTCHA · <b>F2</b> new picture · <b>Esc</b> skip</span>
      </div>
      {slots.length > 0 ? cards : active && <div className="dk-bar">No more sites to fetch in this list.</div>}
      {recentBox}
    </>}
  </div>;

  return <div className="mg-desk">
    <style>{css}</style>
    {!ready && <div className="mg-bill-note warn">The CAPTCHA Desk needs MeterGuard Bill Fetch add-on <b>1.1.1</b> or later{ext ? <> (installed: {ext})</> : ''}. <a href="/meterguard-bill-fetch.zip" download>Download the new add-on</a>, unzip it over the old folder, then press the reload ↻ button on the add-on in <code>edge://extensions</code> and reload this page.</div>}
    {ready && updateNote}
    <div className="dk-top">
      {active ? <button type="button" className="primary" onClick={pause}><Pause size={16} /> Pause</button>
        : <button type="button" className="primary" disabled={!ready || !pending.length} onClick={start}><Play size={16} /> Start CAPTCHA Desk</button>}
      <select value={grid} onChange={e => setGrid(e.target.value)} disabled={active} aria-label="Grid"><option value="">All grids</option>{grids.map(g => <option key={g}>{g}</option>)}</select>
      <span style={{ fontSize: 12, color: '#55707a' }}><Keyboard size={14} style={{ verticalAlign: -2 }} /> Operators can split work by grid; a site being fetched by one operator is never given to another.</span>
      <button type="button" className="photo-btn" onClick={onExit} disabled={active}>Back to list</button>
    </div>
    <div className="dk-kpis">
      <button type="button" className={'p' + (view === 'pending' ? ' on' : '')} onClick={() => setView('pending')}><b>{pending.length}</b>Pending</button>
      <button type="button" className={'s' + (view === 'saved' ? ' on' : '')} onClick={() => setView('saved')}><b>{savedRows.length}</b>Saved</button>
      <button type="button" className={'f' + (view === 'failed' ? ' on' : '')} onClick={() => setView('failed')}><b>{failedRows.length}</b>Failed</button>
      <div className="r"><b>{session.saved}</b>Saved this session{rate ? ` · ${rate.toFixed(1)}/min` : ''}</div>
      <div className="e"><b>{eta == null ? '—' : eta >= 60 ? `${Math.floor(eta / 60)}h ${eta % 60}m` : `${eta} min`}</b>Time left at this pace</div>
    </div>
    {slots.length > 0 ? cards : active && <div className="dk-bar">No sites left in this scope.</div>}
    {recentBox}
    <div className="dk-progress"><b>{month} bill PDFs — {grid || region}</b> · {savedRows.length} / {totalScope} saved ({pct.toFixed(1)}%)<div className="dk-track"><div style={{ width: pct + '%' }} /></div></div>
    <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>Grid</th><th>Sites</th><th>Saved</th><th>Pending</th><th>Failed</th><th>Progress</th></tr></thead>
      <tbody>{gridStats.map(x => <tr key={x.g}><td><b>{x.g}</b></td><td>{x.total}</td><td>{x.saved}</td><td>{x.pending}</td><td>{x.failed}</td><td>{x.total ? (100 * x.saved / x.total).toFixed(0) : 0}%</td></tr>)}</tbody></table></div>
    {view === 'failed' && <>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}><b>Failed — {failedRows.length}</b><button type="button" className="photo-btn" disabled={!failedRows.length} onClick={retryAll}><RotateCcw size={14} /> Retry all failed</button></div>
      <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>Site</th><th>Grid</th><th>DISCO</th><th>Reason</th><th /></tr></thead>
        <tbody>{failedRows.map(r => <tr key={r.site.id}><td><b>{r.site.site_code}</b></td><td>{r.site.grid}</td><td>{r.disco}</td><td>{failed[r.site.id]}</td><td><button type="button" className="photo-btn" onClick={() => retryOne(r.site.id)}>Retry</button></td></tr>)}
          {!failedRows.length && <tr><td colSpan={5}>No failed sites.</td></tr>}</tbody></table></div></>}
    {view === 'pending' && <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>Site</th><th>Grid</th><th>DISCO</th><th>Reference / Consumer ID</th></tr></thead>
      <tbody>{pending.slice(0, 200).map(r => <tr key={r.site.id}><td><b>{r.site.site_code}</b></td><td>{r.site.grid}</td><td>{r.disco}</td><td>{r.ref ?? 'Cust ' + r.consumer}</td></tr>)}
        {pending.length > 200 && <tr><td colSpan={4}>…and {pending.length - 200} more</td></tr>}
        {!pending.length && <tr><td colSpan={4}>Nothing pending in this scope.</td></tr>}</tbody></table></div>}
    {view === 'saved' && <div className="table-wrap"><table className="mg-bill-table"><thead><tr><th>Site</th><th>Grid</th><th>DISCO</th></tr></thead>
      <tbody>{savedRows.slice(0, 300).map(r => <tr key={r.site.id}><td><b>{r.site.site_code}</b></td><td>{r.site.grid}</td><td>{r.disco}</td></tr>)}
        {!savedRows.length && <tr><td colSpan={3}>No bills saved for this month yet.</td></tr>}</tbody></table></div>}
  </div>;
}
