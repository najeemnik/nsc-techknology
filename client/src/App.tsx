import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type ApiUser, type DesignConfig } from './api';
import { applyLang, getInitialLang, makeT, type Lang } from './i18n';
import { applyDesignCss, resolveLogo } from './design';
import { LoginPage } from './pages/LoginPage';
import { ForgotPasswordPage } from './pages/ForgotPassword';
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

  const signOut = useCallback(() => {
    api
      .logout()
      .catch(() => undefined)
      .finally(() => {
        setUser(null);
        setOwnerDesign(null);
        navigate('/');
      });
  }, [navigate]);

  const onSessionExpired = useCallback(() => {
    setUser(null);
    setOwnerDesign(null);
    navigate('/');
  }, [navigate]);

  const authed = user !== null;
  const isOwnerRole = user !== null && user.role !== 'platform_admin';

  // Server-side protected routes mirrored client-side for UX; the API enforces them too.
  useEffect(() => {
    if (!booted) return;
    if (path === '/owner' && !authed) navigate('/');
    if (path.startsWith('/office4') && path !== '/office4/login' && !authed) navigate('/office4/login');
    if (path === '/office4/login' && authed)
      navigate(user!.role === 'platform_admin' ? '/office4/dashboard' : '/owner');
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

  if (path === '/forgot-password') {
    return <ForgotPasswordPage {...shared} onNavigate={navigate} />;
  }

  if (path === '/office4/login') {
    return (
      <LoginPage
        {...shared}
        portal="office4"
        onNavigate={navigate}
        onAuthenticated={(u) => {
          setUser(u);
          setOwnerDesign(null);
          navigate('/office4/dashboard');
        }}
      />
    );
  }

  if (path.startsWith('/office4')) {
    if (!authed) return null;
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
    if (!authed) return null;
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

  // Default public route: Business Owner Login. Deliberately contains no Office 4 link.
  return (
    <LoginPage
      {...shared}
      portal="owner"
      onNavigate={navigate}
      onAuthenticated={(u) => {
        setUser(u);
        navigate('/owner');
        loadOwnerDesign();
      }}
    />
  );
}
