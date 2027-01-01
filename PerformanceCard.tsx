import { ANSWER, unitsChange, type Perf, type Verdict } from './performance';

const LOOK: Record<Verdict, { bg: string; ink: string; edge: string }> = {
  'Improved': { bg: '#e3f4e9', ink: '#0f5c31', edge: '#bfe3cc' },
  'Partly improved': { bg: '#fff0d6', ink: '#7a4300', edge: '#f3d29c' },
  'Not improved': { bg: '#fde3e8', ink: '#8f0f28', edge: '#f2b8c4' },
  'No excess found': { bg: '#e3ebfc', ink: '#173f86', edge: '#bccdf2' },
  'Cannot evaluate': { bg: '#eceeed', ink: '#33403a', edge: '#d3d9d6' },
};
const n2 = (v: number | null) => v == null ? '—' : v.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Small result card, shown on a site only after its 2nd visit. Hover shows the full logic. */
export default function PerformanceCard({ perf: p, loading }: { perf: Perf; loading: boolean }) {
  const t = LOOK[p.verdict], u = unitsChange(p), units = u == null ? null : Math.round(u);
  return <div title={loading ? undefined : [p.summary, ...p.reasons, p.next].join('\n')} style={{ border: `1px solid ${t.edge}`, borderRadius: 10, padding: 12, minWidth: 0, background: t.bg, overflowWrap: 'anywhere' }}>
    <strong style={{ fontSize: 12, color: t.ink }}>IMPROVED? (1ST → 2ND VISIT)</strong>
    {loading ? <div style={{ fontSize: 13, marginTop: 5 }}>Loading…</div> : <div style={{ fontSize: 13, lineHeight: 1.5, marginTop: 5 }}>
      <b style={{ fontSize: 20, color: t.ink }}>{ANSWER[p.verdict]}{p.provisional ? ' (provisional)' : ''}</b><br />
      {units != null && <><b style={{ fontSize: 15, color: units > 0 ? '#8f0f28' : units < 0 ? '#0f5c31' : '#33403a' }}>{units > 0 ? '▲ Extra units: +' : units < 0 ? '▼ Less units: −' : 'Same units: '}{Math.abs(units).toLocaleString('en-PK')} kWh/month</b>{p.baselineDoubt && ' (not confirmed)'}<br /></>}
      <b>{n2(p.before)} → {n2(p.after)} kWh/h</b>{p.change != null && <span> ({p.change > 0 ? '+' : ''}{n2(p.change)}%)</span>}<br />
      <span>{p.short}</span>{p.baselineDoubt && <><br /><span style={{ color: '#8a4b00', fontWeight: 700 }}>{p.baselineDoubt}</span></>}
    </div>}
  </div>;
}
