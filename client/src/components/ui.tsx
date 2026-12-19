import { useState, type ReactNode } from 'react';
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
      <img className="brand-logo" src="/logo-app.png" alt="NiK Smart Count" width={56} height={56} />
      <div>
        <div className="brand-name">NiK Smart Count</div>
        <div className="brand-sub">{faName}</div>
      </div>
    </div>
  );
}

export function CreatorCredit({ text }: { text: string }) {
  return (
    <div className="creator-credit">
      <img src="/logo-creator.png" alt="Ahmad Najeem Nik" />
      <span>{text}</span>
    </div>
  );
}

const IconOverview = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M4 4h7v7H4V4Zm9 0h7v7h-7V4ZM4 13h7v7H4v-7Zm9 0h7v7h-7v-7Z" />
  </svg>
);

const IconSignOut = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
  </svg>
);

/** Design-system modal: overlay closes on backdrop click, content does not bubble. */
export function Modal({
  title,
  open,
  onClose,
  children,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  if (!open) return null;
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

const IconMenu = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <path d="M4 7h16M4 12h16M4 17h16" />
  </svg>
);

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
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = () => setMenuOpen(false);
  return (
    <div className="shell">
      {menuOpen && <div className="scrim" onClick={closeMenu} />}
      <aside className={`sidebar${menuOpen ? ' open' : ''}`} id="sidebar" aria-label={title}>
        <img className="rail-logo" src="/logo-app.png" alt="NiK Smart Count" width={52} height={52} />
        <button
          className="nav-item active"
          title={t('overview')}
          aria-label={t('overview')}
          aria-current="page"
          onClick={closeMenu}
        >
          <IconOverview />
        </button>
        <div className="sidebar-footer">
          <button className="icon-btn" onClick={onSignOut} title={t('signOut')} aria-label={t('signOut')}>
            <IconSignOut />
          </button>
        </div>
      </aside>
      <main className="main">
        <div className="topbar">
          <button
            className="icon-btn menu-btn"
            aria-label={title}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <IconMenu />
          </button>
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
