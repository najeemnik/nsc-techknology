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

export function Brand({ faName, src }: { faName: string; src?: string }) {
  return (
    <div className="brand">
      <img className="brand-logo" src={src ?? '/logo-app.png'} alt="NiK Smart Count" width={56} height={56} />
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

export const IconOverview = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M4 4h7v7H4V4Zm9 0h7v7h-7V4ZM4 13h7v7H4v-7Zm9 0h7v7h-7v-7Z" />
  </svg>
);

export const IconBusiness = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 9l1.5-5h15L21 9M3 9v11h18V9M3 9h18M9 20v-6h6v6" />
  </svg>
);

export const IconUsers = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="9" cy="8" r="3.5" />
    <path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5M16 5.5a3 3 0 0 1 0 5.6M17.5 15.2c2.1.6 3.6 2.1 4 4.8" />
  </svg>
);

export const IconModules = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="7.5" height="7.5" rx="2" />
    <rect x="13.5" y="3" width="7.5" height="7.5" rx="2" />
    <rect x="3" y="13.5" width="7.5" height="7.5" rx="2" />
    <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2" />
  </svg>
);

export const IconDesign = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3a9 9 0 1 0 0 18c1.7 0 2.5-1.3 1.8-2.6-.6-1.2.2-2.4 1.5-2.4H17a4 4 0 0 0 4-4c0-5-4-9-9-9Z" />
    <circle cx="7.5" cy="11.5" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="10.5" cy="7.5" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="15.5" cy="7.8" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);

export const IconSettings = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3.2" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z" />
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

export interface NavItemDef {
  id: string;
  label: string;
  icon: ReactNode;
  active: boolean;
  onClick: () => void;
}

export function Shell({
  title,
  nav,
  logoSrc,
  lang,
  onLang,
  theme,
  onTheme,
  t,
  onSignOut,
  children,
}: {
  title: string;
  nav: NavItemDef[];
  logoSrc?: string;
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
        <img className="rail-logo" src={logoSrc ?? '/logo-app.png'} alt="NiK Smart Count" width={52} height={52} />
        {nav.map((item) => (
          <button
            key={item.id}
            className={`nav-item${item.active ? ' active' : ''}`}
            title={item.label}
            aria-label={item.label}
            aria-current={item.active ? 'page' : undefined}
            onClick={() => {
              item.onClick();
              closeMenu();
            }}
          >
            {item.icon}
          </button>
        ))}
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
          <div className="topbar-titles">
            <h1>{title}</h1>
            <p className="page-sub">{t('pageLede')}</p>
          </div>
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
