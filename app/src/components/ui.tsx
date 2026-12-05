import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { VERDICT_INFO, type Verdict } from '../../../shared/verdict';
import { signedUrl } from '../lib/api';

export function VerdictBadge({ v }: { v: Verdict }) {
  const i = VERDICT_INFO[v];
  return <span className={`badge t-${i.tone}`}>{i.label}</span>;
}
export const Tone = ({ tone, children }: { tone: 'ok' | 'bad' | 'warn' | 'info' | 'muted'; children: ReactNode }) => <span className={`badge t-${tone}`}>{children}</span>;

export function Kpi({ label, value, sub, color, onClick }: { label: string; value: ReactNode; sub?: ReactNode; color: string; onClick?: () => void }) {
  return (
    <div className={`kpi k-${color}`} role={onClick ? 'button' : undefined} onClick={onClick}>
      <div className="l">{label}</div>
      <div className="v">{value}</div>
      {sub !== undefined && <div className="s">{sub}</div>}
    </div>
  );
}
export const Stat = ({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) =>
  <div className="stat"><div className="l">{label}</div><div className="v">{value}</div>{sub !== undefined && <div className="s">{sub}</div>}</div>;

export const Loading = ({ text = 'Loading…' }: { text?: string }) => <div className="loading">{text}</div>;
export const ErrorBox = ({ error, retry }: { error: string; retry?: () => void }) =>
  <div className="err row"><span>{error}</span><span className="spacer" />{retry && <button className="btn sm" onClick={retry}>Retry</button>}</div>;

// ---------- toast ----------
const ToastCtx = createContext<(msg: string, bad?: boolean) => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [t, setT] = useState<{ msg: string; bad: boolean } | null>(null);
  const show = useMemo(() => (msg: string, bad = false) => { setT({ msg, bad }); setTimeout(() => setT(null), bad ? 6000 : 3500); }, []);
  return <ToastCtx.Provider value={show}>{children}{t && <div className={`toast ${t.bad ? 'bad' : ''}`}>{t.msg}</div>}</ToastCtx.Provider>;
}
export const useToast = () => useContext(ToastCtx);

export function Drawer({ title, onClose, children, wide = false }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="drawer-back" onClick={onClose}>
      <div className="drawer" style={wide ? { width: 'min(820px, 100%)' } : undefined} onClick={e => e.stopPropagation()}>
        <div className="row"><h2>{title}</h2><span className="spacer" /><button className="btn ghost" onClick={onClose}>Close</button></div>
        {children}
      </div>
    </div>
  );
}

/** Opens a stored photo or PDF through a short-lived signed link. */
export function FileLink({ bucket, path, label }: { bucket: string; path: string | null | undefined; label: string }) {
  const [busy, setBusy] = useState(false);
  if (!path) return <span className="muted small">—</span>;
  return (
    <button className="btn sm" disabled={busy} onClick={async () => {
      setBusy(true);
      const w = window.open('', '_blank');
      try { const url = await signedUrl(bucket, path); if (w) w.location.href = url; else location.href = url; }
      catch (e) { w?.close(); alert(e instanceof Error ? e.message : String(e)); }
      finally { setBusy(false); }
    }}>{label}</button>
  );
}

// ---------- sortable table ----------
export interface Col<T> { key: string; label: string; num?: boolean; value?: (r: T) => unknown; render?: (r: T) => ReactNode; hideSm?: boolean }
export function DataTable<T>({ rows, cols, onRow, initialSort, empty = 'No records', max = 600 }:
  { rows: T[]; cols: Col<T>[]; onRow?: (r: T) => void; initialSort?: [string, 'asc' | 'desc']; empty?: string; max?: number }) {
  const [sort, setSort] = useState<[string, 'asc' | 'desc'] | null>(initialSort ?? null);
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const c = cols.find(x => x.key === sort[0]); if (!c) return rows;
    const val = (r: T) => c.value ? c.value(r) : (r as Record<string, unknown>)[c.key];
    return [...rows].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x === y) return 0; if (x === null || x === undefined) return 1; if (y === null || y === undefined) return -1;
      const d = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return sort[1] === 'asc' ? d : -d;
    });
  }, [rows, cols, sort]);
  if (!rows.length) return <div className="empty">{empty}</div>;
  return (
    <div className="tbl-wrap">
      <table>
        <thead><tr>{cols.map(c => (
          <th key={c.key} className={`sort ${c.num ? 'num' : ''} ${c.hideSm ? 'hide-sm' : ''}`}
            onClick={() => setSort(s => s && s[0] === c.key ? [c.key, s[1] === 'asc' ? 'desc' : 'asc'] : [c.key, c.num ? 'desc' : 'asc'])}>
            {c.label}{sort?.[0] === c.key ? (sort[1] === 'asc' ? ' ▲' : ' ▼') : ''}
          </th>))}</tr></thead>
        <tbody>
          {sorted.slice(0, max).map((r, i) => (
            <tr key={i} className={onRow ? 'click' : ''} onClick={() => onRow?.(r)}>
              {cols.map(c => <td key={c.key} className={`${c.num ? 'num' : ''} ${c.hideSm ? 'hide-sm' : ''}`}>{c.render ? c.render(r) : String((c.value ? c.value(r) : (r as Record<string, unknown>)[c.key]) ?? '—')}</td>)}
            </tr>))}
        </tbody>
      </table>
      {sorted.length > max && <div className="empty small">Showing first {max} of {sorted.length}. Use filters or export for the full list.</div>}
    </div>
  );
}
