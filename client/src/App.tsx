import { useCallback, useEffect, useState } from 'react';
import { api, type ApiUser } from './api';
import { applyLang, getInitialLang, makeT, type Lang } from './i18n';
import { LoginPage } from './pages/LoginPage';
import { ForgotPasswordPage } from './pages/ForgotPassword';
import { OwnerPanel } from './pages/OwnerPanel';
import { Office4Panel } from './pages/Office4Panel';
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

  const t = makeT(lang);

  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    applyLang(l);
  }, []);

  const setTheme = useCallback((v: Theme) => {
    setThemeState(v);
    localStorage.setItem(THEME_KEY, v);
  }, []);

  useEffect(() => {
    applyLang(lang);
    document.documentElement.dataset.theme = theme;
  }, [lang, theme]);

  // Session bootstrap: restore a valid server-side session on load.
  useEffect(() => {
    api
      .me()
      .then((res) => setUser(res.mfaVerified ? res.user : null))
      .catch(() => setUser(null))
      .finally(() => setBooted(true));
  }, []);

  const signOut = useCallback(() => {
    api
      .logout()
      .catch(() => undefined)
      .finally(() => {
        setUser(null);
        navigate('/');
      });
  }, [navigate]);

  // 401 anywhere in a panel means the session expired or was revoked server-side.
  const onSessionExpired = useCallback(() => {
    setUser(null);
    navigate('/');
  }, [navigate]);

  const authed = user !== null;
  const isOwnerRole = user !== null && user.role !== 'platform_admin';

  // Server-side protected routes mirrored client-side for UX; the API enforces them too.
  useEffect(() => {
    if (!booted) return;
    if (path === '/owner' && !authed) navigate('/');
    if (path === '/office4' && !authed) navigate('/office4/login');
    if (path === '/office4/login' && authed) navigate(user!.role === 'platform_admin' ? '/office4' : '/owner');
    if (path === '/' && authed) navigate(isOwnerRole ? '/owner' : '/office4');
  }, [booted, path, authed, isOwnerRole, navigate, user]);

  if (!booted) {
    return (
      <div className="auth-wrap">
        <Spinner label={t('loading')} />
      </div>
    );
  }

  const shared = { t, lang, onLang: setLang, theme, onTheme: setTheme };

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
          navigate('/office4');
        }}
      />
    );
  }

  if (path === '/office4') {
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
    return (
      <Office4Panel
        user={user!}
        {...shared}
        onSignOut={signOut}
        onSessionExpired={onSessionExpired}
      />
    );
  }

  if (path === '/owner') {
    if (!authed) return null;
    if (!isOwnerRole) {
      return (
        <div className="auth-wrap">
          <div className="card auth-card">
            <h1>{t('forbidden')}</h1>
            <button className="btn btn-block" onClick={() => navigate('/office4')}>
              {t('office4Panel')}
            </button>
          </div>
        </div>
      );
    }
    return <OwnerPanel user={user!} {...shared} onSignOut={signOut} onSessionExpired={onSessionExpired} />;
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
      }}
    />
  );
}
