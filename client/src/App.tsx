import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type ApiUser, type DesignConfig } from './api';
import { applyLang, getInitialLang, makeT, type Lang } from './i18n';
import { applyDesignCss, resolveLogo } from './design';
import { OwnerPanel } from './pages/OwnerPanel';
import { Office4Dashboard } from './pages/Office4Panel';
import { Office4Businesses } from './pages/Office4Businesses';
import { Office4Users } from './pages/Office4Users';
import { Office4Modules } from './pages/Office4Modules';
import { Office4Design } from './pages/Office4Design';
import { Office4General } from './pages/Office4General';
import { Spinner } from './components/ui';

type Theme = 'light' | 'dark';

const THEME_KEY = 'nsc_theme';

function getInitialTheme(): Theme {
  return localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
}

function useRoute(): [string, (p: string) => void] {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = useCallback((p: string) => {
    if (p !== window.location.pathname) window.history.pushState({}, '', p);
    setPath(p);
  }, []);
  return [path, navigate];
}

export default function App() {
  const [path, navigate] = useRoute();
  const [lang, setLangState] = useState<Lang>(getInitialLang);
  const [theme, setThemeState] = useState<Theme>(getInitialTheme);
  const [user, setUser] = useState<ApiUser | null>(null);
  const [booted, setBooted] = useState(false);
  const [publicDesign, setPublicDesign] = useState<DesignConfig | null>(null);
  const [ownerDesign, setOwnerDesign] = useState<DesignConfig | null>(null);

  const t = useMemo(() => makeT(lang), [lang]);
  const design = ownerDesign ?? publicDesign;
  const logoSrc = resolveLogo(design);

  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    applyLang(l);
  }, []);

  const setTheme = useCallback((v: Theme) => {
    setThemeState(v);
    localStorage.setItem(THEME_KEY, v);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Apply design tokens whenever the effective design changes (colors, radius, font,
  // sidebar, motion, login background) and sync saved preference states.
  useEffect(() => {
    if (!design) return;
    applyDesignCss(design);
    setThemeState(getInitialTheme());
    setLangState(getInitialLang());
  }, [design]);

  // Boot: restore session + fetch public (login page) design.
  useEffect(() => {
    Promise.all([
      api.me().catch(() => null),
      api.publicSettings().catch(() => null),
    ])
      .then(([me, ps]) => {
        const u = me && me.mfaVerified ? me.user : null;
        setUser(u);
        if (ps) setPublicDesign(ps.design);
        // Restored business session: apply tenant design (business logo) immediately.
        if (u && u.role !== 'platform_admin') loadOwnerDesign();
      })
      .finally(() => setBooted(true));
  }, []);

  const loadOwnerDesign = useCallback(() => {
    api
      .ownerDesign()
      .then((d) => setOwnerDesign(d.design))
      .catch(() => setOwnerDesign(null));
  }, []);

  // No login screens exist: after sign-out or session expiry, reload the page.
  // The preview portal signs the user back in automatically and lands on the
  // dashboards; a bare load without any session shows the neutral notice below.
  const signOut = useCallback(() => {
    api
      .logout()
      .catch(() => undefined)
      .finally(() => {
        setUser(null);
        setOwnerDesign(null);
        window.location.reload();
      });
  }, []);

  const onSessionExpired = useCallback(() => {
    setUser(null);
    setOwnerDesign(null);
    window.location.reload();
  }, []);

  const authed = user !== null;
  const isOwnerRole = user !== null && user.role !== 'platform_admin';

  // Server-side protected routes mirrored client-side for UX; the API enforces
  // them too. Login pages no longer exist: stale login URLs land on the
  // dashboards, and unauthenticated loads show the neutral notice instead of
  // a sign-in form.
  useEffect(() => {
    if (!booted) return;
    if (path === '/forgot-password' || path === '/office4/login') {
      navigate(!authed ? '/' : isOwnerRole ? '/owner' : '/office4/dashboard');
      return;
    }
    if (path === '/office4' && authed) navigate('/office4/dashboard');
    if (path === '/' && authed) navigate(isOwnerRole ? '/owner' : '/office4/dashboard');
  }, [booted, path, authed, isOwnerRole, navigate, user]);

  if (!booted) {
    return (
      <div className="auth-wrap">
        <Spinner label={t('loading')} />
      </div>
    );
  }

  const shared = { t, lang, onLang: setLang, theme, onTheme: setTheme, logoSrc };

  if (path.startsWith('/office4')) {
    if (!authed) return <NoSession t={t} />;
    if (user!.role !== 'platform_admin') {
      return (
        <div className="auth-wrap">
          <div className="card auth-card">
            <h1>{t('forbidden')}</h1>
            <button className="btn btn-block" onClick={() => navigate('/owner')}>
              {t('businessPanel')}
            </button>
          </div>
        </div>
      );
    }
    const pageProps = {
      t,
      lang,
      onLang: setLang,
      theme,
      onTheme: setTheme,
      onSignOut: signOut,
      onNavigate: navigate,
      path,
      logoSrc,
    };
    const page = path.split('/')[2] ?? 'dashboard';
    switch (page) {
      case 'businesses':
        return <Office4Businesses {...pageProps} />;
      case 'users':
        return <Office4Users {...pageProps} />;
      case 'modules':
        return <Office4Modules {...pageProps} />;
      case 'design':
        return <Office4Design {...pageProps} />;
      case 'general':
        return <Office4General {...pageProps} />;
      case 'dashboard':
        return <Office4Dashboard {...pageProps} />;
      default:
        return <Office4Dashboard {...pageProps} />;
    }
  }

  if (path === '/owner') {
    if (!authed) return <NoSession t={t} />;
    if (!isOwnerRole) {
      return (
        <div className="auth-wrap">
          <div className="card auth-card">
            <h1>{t('forbidden')}</h1>
            <button className="btn btn-block" onClick={() => navigate('/office4/dashboard')}>
              {t('office4Panel')}
            </button>
          </div>
        </div>
      );
    }
    return (
      <OwnerPanel
        user={user!}
        {...shared}
        onSignOut={signOut}
        onSessionExpired={onSessionExpired}
      />
    );
  }

  // Default entry route ('/'): the Owner dashboard. Login screens no longer
  // exist — previews always arrive with a session (portal silent sign-in);
  // a session-less load shows a neutral notice instead of a sign-in form.
  if (!authed) return <NoSession t={t} />;
  if (!isOwnerRole) {
    // Platform admin at '/': the effect above routes to the Office 4 dashboard.
    return (
      <div className="auth-wrap">
        <Spinner label={t('loading')} />
      </div>
    );
  }
  return (
    <OwnerPanel
      user={user!}
      {...shared}
      onSignOut={signOut}
      onSessionExpired={onSessionExpired}
    />
  );
}

/** Shown when the app loads without any session (only possible when it is
 * opened directly, outside the preview portal). Not a login form — the API
 * still requires a session for every piece of data. */
function NoSession({ t }: { t: (k: string) => string }) {
  return (
    <div className="auth-wrap">
      <div className="card auth-card">
        <h1>{t('appName')}</h1>
        <p className="subtitle">{t('sessionNotice')}</p>
      </div>
    </div>
  );
}
