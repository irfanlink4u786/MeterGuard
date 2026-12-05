import { nf } from '../lib/util';

/** Smooth line chart with value labels and an optional horizontal reference line (e.g. HQ criteria). */
export function LineChart({ points, refValue, refLabel, height = 230, unit = 'kWh', color = '#11744a' }:
  { points: { label: string; value: number | null }[]; refValue?: number | null; refLabel?: string; height?: number; unit?: string; color?: string }) {
  const W = 760, H = height, padL = 46, padR = 34, padT = 26, padB = 32;
  const vals = points.map(p => p.value).filter((v): v is number => v !== null);
  if (!vals.length) return <div className="empty">No data for the chart</div>;
  const max = Math.max(...vals, refValue ?? 0) * 1.15 || 1;
  const x = (i: number) => padL + (points.length === 1 ? (W - padL - padR) / 2 : i * (W - padL - padR) / (points.length - 1));
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / max);
  const pts = points.map((p, i) => p.value === null ? null : [x(i), y(p.value)] as const);
  let d = '';
  const valid = pts.filter((p): p is readonly [number, number] => p !== null);
  valid.forEach((p, i) => {
    if (i === 0) { d += `M${p[0]},${p[1]}`; return; }
    const q = valid[i - 1], cx = (q[0] + p[0]) / 2;
    d += ` C${cx},${q[1]} ${cx},${p[1]} ${p[0]},${p[1]}`;
  });
  const ticks = [0, .25, .5, .75, 1].map(f => max * f);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="trend chart">
      {ticks.map(t => <g key={t}><line x1={padL} x2={W - padR} y1={y(t)} y2={y(t)} stroke="#e6ede9" /><text x={padL - 6} y={y(t) + 4} fontSize="10" textAnchor="end" fill="#6b7d73">{t >= 1000 ? nf(t / 1000, 1) + 'k' : nf(t)}</text></g>)}
      {refValue ? <g><line x1={padL} x2={W - padR} y1={y(refValue)} y2={y(refValue)} stroke="#c62828" strokeDasharray="6 5" strokeWidth="1.5" />
        <text x={padL + 6} y={y(refValue) + 14} fontSize="11" textAnchor="start" fill="#c62828" fontWeight="700">{refLabel ?? 'Reference'} {nf(refValue)} {unit}</text></g> : null}
      <path d={`${d} L${valid[valid.length - 1][0]},${H - padB} L${valid[0][0]},${H - padB} Z`} fill={color} opacity=".08" />
      <path d={d} fill="none" stroke={color} strokeWidth="2.6" />
      {points.map((p, i) => p.value === null ? null : (
        <g key={i}>
          <circle cx={x(i)} cy={y(p.value)} r="4" fill="#fff" stroke={color} strokeWidth="2.2" />
          <text x={x(i)} y={y(p.value) - 10} fontSize="10.5" textAnchor="middle" fill="#1f3a2c" fontWeight="700">{p.value >= 10000 ? nf(p.value / 1000, 1) + 'k' : nf(p.value)}</text>
        </g>))}
      {points.map((p, i) => <text key={i} x={x(i)} y={H - 10} fontSize={points.length > 10 ? 9.5 : 10.5} textAnchor="middle" fill="#5d6f65">{p.label}</text>)}
    </svg>
  );
}

/** Horizontal bars with counts, used for verdict / band distributions. */
export function BarList({ items, onPick }: { items: { label: string; value: number; color: string; key?: string }[]; onPick?: (key: string) => void }) {
  const max = Math.max(1, ...items.map(i => i.value));
  return (
    <div className="grid" style={{ gap: 8 }}>
      {items.map(i => (
        <div key={i.label} className="row" style={{ gap: 10, cursor: onPick ? 'pointer' : undefined }} onClick={() => onPick?.(i.key ?? i.label)}>
          <div style={{ width: 170 }} className="small">{i.label}</div>
          <div className="bar" style={{ flex: 1, height: 16 }}><span style={{ width: `${(i.value / max) * 100}%`, background: i.color }} /></div>
          <div style={{ width: 52 }} className="right"><b>{nf(i.value)}</b></div>
        </div>))}
    </div>
  );
}
