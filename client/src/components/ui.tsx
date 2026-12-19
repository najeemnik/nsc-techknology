import type { ReactNode } from 'react';
import { LANGS, type Lang } from '../i18n';

export function Spinner({ label }: { label: string }) {
  return (
    <div className="center-state" role="status" aria-label={label}>
      <div className="spinner" />
      <span>{label}</span>
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="center-state" role="alert">
      <strong>{message}</strong>
      {onRetry && (
        <button className="btn btn-ghost" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Brand({ faName }: { faName: string }) {
  return (
    <div className="brand">
      <div className="brand-mark" aria-hidden="true">
        N
      </div>
      <div>
        <div className="brand-name">NiK Smart Count</div>
        <div className="brand-sub">{faName}</div>
      </div>
    </div>
  );
}

export function LangSelect({
  lang,
  onChange,
  label,
}: {
  lang: Lang;
  onChange: (l: Lang) => void;
  label: string;
}) {
  return (
    <select
      className="select"
      aria-label={label}
      value={lang}
      onChange={(e) => onChange(e.target.value as Lang)}
    >
      {LANGS.map((l) => (
        <option key={l.code} value={l.code}>
          {l.label}
        </option>
      ))}
    </select>
  );
}

export function ThemeToggle({
  theme,
  onChange,
  lightLabel,
  darkLabel,
}: {
  theme: 'light' | 'dark';
  onChange: (t: 'light' | 'dark') => void;
  lightLabel: string;
  darkLabel: string;
}) {
  return (
    <button className="btn btn-ghost" onClick={() => onChange(theme === 'light' ? 'dark' : 'light')}>
      {theme === 'light' ? darkLabel : lightLabel}
    </button>
  );
}

export function Shell({
  title,
  faName,
  lang,
  onLang,
  theme,
  onTheme,
  t,
  onSignOut,
  children,
}: {
  title: string;
  faName: string;
  lang: Lang;
  onLang: (l: Lang) => void;
  theme: 'light' | 'dark';
  onTheme: (t: 'light' | 'dark') => void;
  t: (k: string) => string;
  onSignOut: () => void;
  children: ReactNode;
}) {
  return (
    <div className="shell">
      <aside className="sidebar" id="sidebar">
        <Brand faName={faName} />
        <span className="nav-item active">{t('overview')}</span>
        <div className="sidebar-footer">
          <button className="btn btn-ghost btn-block" onClick={onSignOut}>
            {t('signOut')}
          </button>
        </div>
      </aside>
      <main className="main">
        <div className="topbar">
          <h1>{title}</h1>
          <div className="topbar-actions">
            <LangSelect lang={lang} onChange={onLang} label={t('language')} />
            <ThemeToggle theme={theme} onChange={onTheme} lightLabel={t('light')} darkLabel={t('dark')} />
          </div>
        </div>
        {children}
        <p style={{ color: 'var(--text-muted)', marginTop: '2rem' }}>{t('foundationNote')}</p>
      </main>
    </div>
  );
}
