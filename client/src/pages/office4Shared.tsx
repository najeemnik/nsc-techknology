import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  IconBusiness,
  IconDesign,
  IconModules,
  IconOverview,
  IconSettings,
  IconUsers,
  type NavItemDef,
} from '../components/ui';
import type { Lang } from '../i18n';

export interface Office4PageProps {
  t: (k: string) => string;
  lang: Lang;
  onLang: (l: Lang) => void;
  theme: 'light' | 'dark';
  onTheme: (v: 'light' | 'dark') => void;
  onSignOut: () => void;
  onNavigate: (p: string) => void;
  path: string;
  logoSrc: string;
}

const NAV_DEFS = [
  { id: 'dashboard', key: 'navDashboard', Icon: IconOverview },
  { id: 'businesses', key: 'navBusinesses', Icon: IconBusiness },
  { id: 'users', key: 'navUsers', Icon: IconUsers },
  { id: 'modules', key: 'navModules', Icon: IconModules },
  { id: 'design', key: 'navDesign', Icon: IconDesign },
  { id: 'general', key: 'navGeneral', Icon: IconSettings },
] as const;

export function office4Nav(path: string, onNavigate: (p: string) => void, t: (k: string) => string): NavItemDef[] {
  return NAV_DEFS.map((d) => ({
    id: d.id,
    label: t(d.key),
    icon: <d.Icon />,
    active: path === `/office4/${d.id}`,
    onClick: () => onNavigate(`/office4/${d.id}`),
  }));
}

/** Minimal data-loading hook: load → data | error, with manual reload. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]): {
  data: T | null;
  error: string | null;
  reload: () => void;
} {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((v) => v + 1), []);
  useEffect(() => {
    let alive = true;
    setError(null);
    fn()
      .then((d) => alive && setData(d))
      .catch(() => alive && setError('error'));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, error, reload };
}

export function Section({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="card" style={{ marginBottom: '1.1rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', marginBottom: '0.9rem' }}>
        <h2 style={{ margin: 0, fontSize: '1.02rem', letterSpacing: '-0.01em' }}>{title}</h2>
        {action}
      </div>
      {children}
    </div>
  );
}

export function Stat({ value, label }: { value: ReactNode; label: string }) {
  return (
    <div className="card stat-card">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

export function Toggle({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: '0.9rem', cursor: disabled ? 'not-allowed' : 'pointer' }}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        style={{ width: 18, height: 18, accentColor: 'var(--primary)' }}
      />
      {label}
    </label>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="field">
      <label style={{ display: 'block', marginBottom: 6, fontWeight: 700, fontSize: '0.88rem' }}>{label}</label>
      {children}
    </div>
  );
}

export function AlertBanner({ kind, children }: { kind: 'error' | 'success'; children: ReactNode }) {
  return <div className={`alert alert-${kind}`}>{children}</div>;
}

export function roleLabel(t: (k: string) => string, role: string): string {
  if (role === 'owner') return t('roleOwner');
  if (role === 'manager') return t('roleManager');
  if (role === 'staff') return t('roleStaff');
  return role;
}
