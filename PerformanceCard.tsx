import { PERF, type Perf, type Verdict } from './performance';

const LOOK: Record<Verdict, { bg: string; ink: string; head: string; edge: string }> = {
  'Improved': { bg: '#e3f4e9', ink: '#0f5c31', head: '#17733f', edge: '#bfe3cc' },
  'Partly improved': { bg: '#fff0d6', ink: '#7a4300', head: '#9a5200', edge: '#f3d29c' },
  'Not improved': { bg: '#fde3e8', ink: '#8f0f28', head: '#b0122f', edge: '#f2b8c4' },
  'No excess found': { bg: '#e3ebfc', ink: '#173f86', head: '#285ab5', edge: '#bccdf2' },
  'Cannot evaluate': { bg: '#eceeed', ink: '#33403a', head: '#57635c', edge: '#d3d9d6' },
};
const n2 = (v: number | null) => v == null ? '—' : v.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const n0 = (v: number) => Math.round(v).toLocaleString('en-PK');
const d = (iso: string) => new Date(iso + 'T12:00:00+05:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'Asia/Karachi' });

/** Shown on a site only after its 2nd visit. actionsState tells whether the action log could be read. */
export default function PerformanceCard({ perf: p, actionsState, pkrPerKwh }: { perf: Perf; actionsState: 'loading' | 'ready' | 'error'; pkrPerKwh: number }) {
  if (actionsState === 'loading') return <div className="perf-card perf-wait">Loading performance after 2nd visit…</div>;
  const t = LOOK[p.verdict];
  const cells: [string, string, string][] = [
    ['BEFORE', n2(p.before), 'kWh/h to 1st visit'],
    ['AFTER', n2(p.after), 'kWh/h to 2nd visit'],
    ['CHANGE', p.change == null ? '—' : (p.change > 0 ? '+' : '') + n2(p.change) + '%', p.change == null ? '' : p.change < 0 ? 'reduced' : p.change > 0 ? 'increased' : 'no change'],
    [p.limitBasis ? p.limitBasis + ' LIMIT' : 'LIMIT', n2(p.limit), p.limitBasis ? `kWh/h (${p.limitBasis} + ${Math.round((PERF.tolerance - 1) * 100)}%)` : 'not set'],
  ];
  return <section className="perf-card" style={{ borderColor: t.edge, background: t.bg }} aria-label="Performance after 2nd visit">
    <style>{`.perf-card{border:1px solid #d3d9d6;border-radius:12px;margin-top:10px;overflow:hidden;color:#10261b;font-size:13px;line-height:1.5}
.perf-wait{padding:12px;color:#4b5a52}
.perf-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px 12px;padding:9px 12px;color:#fff}
.perf-head span{font-size:12px;font-weight:700;letter-spacing:.04em}.perf-head b{font-size:16px}
.perf-cells{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;padding:10px 12px 0}
.perf-cells>div{background:#fff;border-radius:9px;padding:8px 10px;min-width:0}
.perf-cells span{display:block;font-size:11px;font-weight:700;color:#4b5a52}.perf-cells b{display:block;font-size:19px;line-height:1.25;font-variant-numeric:tabular-nums}.perf-cells small{font-size:11px;color:#4b5a52}
.perf-body{padding:10px 12px 12px;overflow-wrap:anywhere}.perf-body p{margin:0 0 6px}.perf-body ul{margin:0 0 6px;padding-left:18px}
@media (max-width:767px){.perf-cells{grid-template-columns:repeat(2,minmax(0,1fr))}.perf-cells b{font-size:17px}}`}</style>
    <div className="perf-head" style={{ background: t.head }}><span>PERFORMANCE AFTER 2ND VISIT</span><b>{p.verdict}{p.provisional ? ' (provisional)' : ''}</b></div>
    <div className="perf-cells">{cells.map(([k, v, s]) => <div key={k}><span>{k}</span><b>{v}</b><small>{s}</small></div>)}</div>
    <div className="perf-body">
      <p><b style={{ color: t.ink }}>{p.summary}</b></p>
      {p.reasons.length > 0 && <><b>{p.verdict === 'Improved' ? 'To confirm' : 'Why'}</b><ul>{p.reasons.map(x => <li key={x}>{x}</li>)}</ul></>}
      <p><b>Security action:</b> {actionsState === 'error' ? 'action log could not be loaded' : p.action ? `${p.action.action_type}, ${d(p.action.action_date)}${p.action.details ? ` (${p.action.details})` : ''}` : 'none logged between the two visits'}</p>
      {p.savingMonth != null && <p><b>Reduction:</b> ≈ {n0(p.savingMonth)} kWh/month · PKR ≈ {n0(p.savingMonth * pkrPerKwh)}</p>}
      <p style={{ marginBottom: 0 }}><b>Next step:</b> {p.next}</p>
    </div>
  </section>;
}
