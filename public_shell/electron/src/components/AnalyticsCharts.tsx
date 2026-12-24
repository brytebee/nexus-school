import React from 'react';

export interface SparkPoint {
  label: string;
  value: number;
}

interface MiniSparklineProps {
  data: SparkPoint[];
  color?: string;
  height?: number;
  width?: number;
  max?: number;
  suffix?: string;
  id?: string;
}

export function MiniSparkline({
  data,
  color = '#10b981',
  height = 48,
  width = 220,
  max,
  suffix = '%',
  id = 'spark',
}: MiniSparklineProps) {
  if (!data || data.length === 0) {
    return (
      <div
        style={{
          height,
          display: 'flex',
          alignItems: 'center',
          fontSize: 11,
          color: 'rgba(148,163,184,0.65)',
        }}
      >
        No term data yet
      </div>
    );
  }

  const padX = 6;
  const padY = 6;
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);
  const vals = data.map((d) => Number(d.value) || 0);
  const hi = max !== undefined ? max : Math.max(1, ...vals, 100);
  const lo = 0;
  const span = Math.max(1, hi - lo);

  const pts = data.map((d, i) => {
    const x =
      data.length === 1
        ? width / 2
        : padX + (i / (data.length - 1)) * innerW;
    const clamped = Math.max(lo, Math.min(hi, Number(d.value) || 0));
    const y = padY + innerH - ((clamped - lo) / span) * innerH;
    return { x, y, label: d.label, value: Number(d.value) || 0 };
  });

  const polyline = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const area =
    pts.length > 1
      ? `M ${pts[0].x.toFixed(1)} ${(padY + innerH).toFixed(1)} ` +
        pts.map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ') +
        ` L ${pts[pts.length - 1].x.toFixed(1)} ${(padY + innerH).toFixed(1)} Z`
      : '';

  const gradId = `sg-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      style={{ width: '100%', height, display: 'block', overflow: 'visible' }}
      role="img"
      aria-label={`Trend chart with ${data.length} points`}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.32" />
          <stop offset="100%" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      {area && <path d={area} fill={`url(#${gradId})`} />}
      {pts.length > 1 && (
        <polyline
          fill="none"
          stroke={color}
          strokeWidth={2.2}
          strokeLinecap="round"
          strokeLinejoin="round"
          points={polyline}
        />
      )}
      {pts.map((p, idx) => (
        <circle
          key={idx}
          cx={p.x}
          cy={p.y}
          r={idx === pts.length - 1 ? 3.8 : 2.6}
          fill={color}
          stroke="#0a0e2e"
          strokeWidth={1.2}
        >
          <title>{`${p.label}: ${p.value.toFixed(1)}${suffix}`}</title>
        </circle>
      ))}
    </svg>
  );
}

interface TrendBarChartProps {
  data: SparkPoint[];
  color?: string;
  height?: number;
  max?: number;
  suffix?: string;
}

export function TrendBarChart({
  data,
  color = '#38bdf8',
  height = 140,
  max = 100,
  suffix = '%',
}: TrendBarChartProps) {
  if (!data || data.length === 0) {
    return (
      <div style={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'rgba(148,163,184,0.7)' }}>
        No historical terms yet
      </div>
    );
  }
  const hi = Math.max(1, max, ...data.map((d) => Number(d.value) || 0));
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, height, paddingTop: 22 }}>
      {data.map((d, idx) => {
        const val = Math.max(0, Number(d.value) || 0);
        const pct = Math.max(4, Math.min(100, (val / hi) * 100));
        return (
          <div
            key={idx}
            style={{
              flex: 1,
              minWidth: 0,
              height: '100%',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 6,
            }}
            title={`${d.label}: ${val.toFixed(1)}${suffix}`}
          >
            <span style={{ fontSize: 10, fontWeight: 700, color: '#e2e8f0', whiteSpace: 'nowrap' }}>
              {val.toFixed(0)}{suffix}
            </span>
            <div
              style={{
                width: '100%',
                maxWidth: 44,
                height: `${pct}%`,
                background: `linear-gradient(180deg, ${color}, ${color}66)`,
                borderRadius: '6px 6px 2px 2px',
                border: `1px solid ${color}99`,
                transition: 'height 0.25s ease',
              }}
            />
            <span
              style={{
                fontSize: 9,
                color: 'rgba(148,163,184,0.85)',
                maxWidth: '100%',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {d.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

interface DualComparisonPoint {
  label: string;
  studentScore: number | null;
  classMean: number | null;
}

export function DualLineComparisonChart({
  data,
  height = 170,
  width = 480,
}: {
  data: DualComparisonPoint[];
  height?: number;
  width?: number;
}) {
  if (!data || data.length === 0) {
    return (
      <div style={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'rgba(148,163,184,0.7)' }}>
        No progression data for this subject
      </div>
    );
  }
  const padL = 32;
  const padR = 16;
  const padT = 14;
  const padB = 28;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;
  const toX = (i: number) => (data.length === 1 ? padL + innerW / 2 : padL + (i / (data.length - 1)) * innerW);
  const toY = (v: number) => padT + innerH - (Math.max(0, Math.min(100, v)) / 100) * innerH;

  const studentPts = data
    .map((d, i) => (d.studentScore !== null ? { x: toX(i), y: toY(d.studentScore), v: d.studentScore, label: d.label } : null))
    .filter(Boolean) as Array<{ x: number; y: number; v: number; label: string }>;
  const meanPts = data
    .map((d, i) => (d.classMean !== null ? { x: toX(i), y: toY(d.classMean), v: d.classMean, label: d.label } : null))
    .filter(Boolean) as Array<{ x: number; y: number; v: number; label: string }>;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height, display: 'block' }} role="img" aria-label="Student score versus class mean chart">
      {[0, 25, 50, 75, 100].map((tick) => {
        const y = toY(tick);
        return (
          <g key={tick}>
            <line x1={padL} x2={width - padR} y1={y} y2={y} stroke="rgba(148,163,184,0.14)" strokeDasharray={tick === 50 ? '4 4' : undefined} />
            <text x={padL - 6} y={y + 3} textAnchor="end" fontSize="9" fill="rgba(148,163,184,0.7)">{tick}</text>
          </g>
        );
      })}
      {meanPts.length > 1 && (
        <polyline
          fill="none"
          stroke="#94a3b8"
          strokeWidth={2}
          strokeDasharray="5 4"
          points={meanPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
        />
      )}
      {studentPts.length > 1 && (
        <polyline
          fill="none"
          stroke="#38bdf8"
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          points={studentPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
        />
      )}
      {meanPts.map((p, i) => (
        <circle key={`m-${i}`} cx={p.x} cy={p.y} r={3} fill="#94a3b8">
          <title>{`${p.label} Class Mean: ${p.v}`}</title>
        </circle>
      ))}
      {studentPts.map((p, i) => (
        <circle key={`s-${i}`} cx={p.x} cy={p.y} r={4} fill="#38bdf8" stroke="#0a0e2e" strokeWidth={1.5}>
          <title>{`${p.label} Score: ${p.v}`}</title>
        </circle>
      ))}
      {data.map((d, i) => (
        <text key={`l-${i}`} x={toX(i)} y={height - 8} textAnchor="middle" fontSize="9" fill="rgba(148,163,184,0.85)">
          {d.label}
        </text>
      ))}
    </svg>
  );
}
