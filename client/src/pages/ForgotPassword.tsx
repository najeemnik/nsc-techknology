import { useState } from 'react';
import { api, ApiError } from '../api';
import { Brand, CreatorCredit, LangSelect, ThemeToggle } from '../components/ui';
import type { Lang } from '../i18n';

export function ForgotPasswordPage({
  logoSrc,
  t,
  lang,
  onLang,
  theme,
  onTheme,
  onNavigate,
}: {
  logoSrc?: string;
  t: (k: string) => string;
  lang: Lang;
  onLang: (l: Lang) => void;
  theme: 'light' | 'dark';
  onTheme: (v: 'light' | 'dark') => void;
  onNavigate: (p: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<'request' | 'reset'>('request');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      if (mode === 'request') {
        await api.forgotPassword(email);
        setMessage(t('resetSent'));
      } else {
        await api.resetPassword(token, password);
        setMessage(t('resetDone'));
        setTimeout(() => onNavigate('/'), 1200);
      }
    } catch (e) {
      const code = (e as ApiError).code;
      setError(
        code === 'weak_password'
          ? t('weakPassword')
          : code === 'invalid_or_expired_token'
            ? t('invalidToken')
            : code === 'network_error'
              ? t('networkError')
              : t('invalidCredentials'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap">
      <div className="card auth-card">
        <div className="topbar" style={{ marginBottom: '0.75rem' }}>
          <LangSelect lang={lang} onChange={onLang} label={t('language')} />
          <ThemeToggle theme={theme} onChange={onTheme} lightLabel={t('light')} darkLabel={t('dark')} />
        </div>
        <Brand faName={t('appNameFa')} src={logoSrc} />
        <h1>{t('resetPassword')}</h1>
        <p className="subtitle">{mode === 'request' ? t('forgotPassword') : t('newPassword')}</p>

        {error && <div className="alert alert-error" role="alert">{error}</div>}
        {message && <div className="alert alert-success" role="status">{message}</div>}

        <form onSubmit={submit} noValidate>
          {mode === 'request' && (
            <div className="field">
              <label htmlFor="email">{t('email')}</label>
              <input id="email" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </div>
          )}
          {mode === 'reset' && (
            <>
              <div className="field">
                <label htmlFor="token">{t('resetToken')}</label>
                <input id="token" className="input" value={token} onChange={(e) => setToken(e.target.value)} required />
              </div>
              <div className="field">
                <label htmlFor="new-password">{t('newPassword')}</label>
                <input id="new-password" className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
              </div>
            </>
          )}
          <button className="btn btn-block" type="submit" disabled={busy}>
            {busy ? t('loading') : mode === 'request' ? t('sendReset') : t('resetPassword')}
          </button>
          <div className="auth-footer">
            <button type="button" className="link-btn" onClick={() => setMode(mode === 'request' ? 'reset' : 'request')}>
              {mode === 'request' ? t('resetToken') : t('sendReset')}
            </button>
          </div>
        </form>
        <div className="auth-footer">
          <button type="button" className="link-btn" onClick={() => onNavigate('/')}>
            {t('backToLogin')}
          </button>
        </div>
        <CreatorCredit text="Ahmad Najeem Nik" />
      </div>
    </div>
  );
}
