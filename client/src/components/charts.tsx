import type { Lang } from '../i18n';

/** Lightweight SVG/div charts fed by real aggregates (no chart library). */

export function LineChart({
  points,
  height = 120,
  color = 'var(--primary)',
  ariaLabel,
}: {
  points: number[];
  height?: number;
  color?: string;
  ariaLabel: string;
}) {
  const w = 320;
  const h = height;
  const max = Math.max(1, ...points);
  const step = points.length > 1 ? w / (points.length - 1) : w;
  const coords = points.map((p, i) => [i * step, h - 8 - (p / max) * (h - 20)] as const);
  const path = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${path} L${w},${h} L0,${h} Z`;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} role="img" aria-label={ariaLabel} preserveAspectRatio="none">
      <path d={area} fill={color} opacity="0.12" />
      <path d={path} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function BarRowChart({
  data,
  ariaLabel,
  color = 'var(--accent)',
  height = 120,
}: {
  data: { label: string; value: number }[];
  ariaLabel: string;
  color?: string;
  height?: number;
}) {
  const max = Math.max(1, ...data.map((d) => d.value));
  return (
    <div
      role="img"
      aria-label={ariaLabel}
      style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height, paddingTop: 8 }}
    >
      {data.map((d) => (
        <div key={d.label} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, minWidth: 0 }}>
          <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 700 }}>{d.value || ''}</span>
          <div
            title={`${d.label}: ${d.value}`}
            style={{
              width: '100%',
              height: `${Math.max(4, (d.value / max) * (height - 34))}px`,
              background: color,
              borderRadius: '6px 6px 3px 3px',
              opacity: d.value ? 1 : 0.25,
            }}
          />
          <span
            style={{
              fontSize: '0.62rem',
              color: 'var(--text-muted)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              maxWidth: '100%',
            }}
          >
            {d.label}
          </span>
        </div>
      ))}
    </div>
  );
}

export function HBarList({
  items,
  ariaLabel,
  format,
}: {
  items: { label: string; value: number }[];
  ariaLabel: string;
  format?: (n: number) => string;
}) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <div role="img" aria-label={ariaLabel} style={{ display: 'grid', gap: 10 }}>
      {items.map((i) => (
        <div key={i.label} style={{ display: 'grid', gap: 4 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', fontWeight: 600 }}>
            <span>{i.label}</span>
            <span style={{ color: 'var(--text-muted)' }}>{format ? format(i.value) : i.value}</span>
          </div>
          <div style={{ background: 'var(--surface-2)', borderRadius: 999, height: 8, overflow: 'hidden' }}>
            <div
              style={{
                width: `${(i.value / max) * 100}%`,
                height: '100%',
                background: 'var(--primary)',
                borderRadius: 999,
              }}
            />
          </div>
        </div>
      ))}
      {items.length === 0 && <span style={{ color: 'var(--text-muted)' }}>—</span>}
    </div>
  );
}

export function shortDate(lang: Lang, iso: string): string {
  const d = new Date(iso.includes('T') || iso.endsWith('Z') ? iso : iso.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : lang === 'fa' ? 'fa-IR' : 'ps-AF', {
    month: 'short',
    day: 'numeric',
  }).format(d);
}
