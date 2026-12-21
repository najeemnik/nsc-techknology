import { useState } from 'react';
import { api, ApiError, type ApiUser } from '../api';
import { Brand, CreatorCredit, LangSelect, ThemeToggle } from '../components/ui';
import type { Lang } from '../i18n';

type Step = 'credentials' | 'mfa';

export function LoginPage({
  portal,
  logoSrc,
  t,
  lang,
  onLang,
  theme,
  onTheme,
  onAuthenticated,
  onNavigate,
}: {
  portal: 'owner' | 'office4';
  logoSrc?: string;
  t: (k: string) => string;
  lang: Lang;
  onLang: (l: Lang) => void;
  theme: 'light' | 'dark';
  onTheme: (v: 'light' | 'dark') => void;
  onAuthenticated: (u: ApiUser) => void;
  onNavigate: (path: string) => void;
}) {
  const [step, setStep] = useState<Step>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const errorText = (e: ApiError): string => {
    switch (e.code) {
      case 'invalid_credentials': return t('invalidCredentials');
      case 'too_many_attempts': return t('tooManyAttempts');
      case 'invalid_mfa_code': return t('invalidMfa');
      case 'weak_password': return t('weakPassword');
      case 'network_error': return t('networkError');
      default: return t('invalidCredentials');
    }
  };

  async function submitCredentials(ev: React.FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const fn = portal === 'office4' ? api.office4Login : api.ownerLogin;
      const res = await fn(email, password);
      if (res.mfaRequired) {
        setStep('mfa');
      } else if (res.user) {
        onAuthenticated(res.user);
      }
    } catch (e) {
      setError(errorText(e as ApiError));
    } finally {
      setBusy(false);
    }
  }

  async function submitMfa(ev: React.FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.office4Mfa(code);
      onAuthenticated(res.user);
    } catch (e) {
      setError(errorText(e as ApiError));
    } finally {
      setBusy(false);
    }
  }

  const isOffice4 = portal === 'office4';

  return (
    <div className="auth-wrap">
      <div className="card auth-card">
        <div className="topbar" style={{ marginBottom: '0.75rem' }}>
          <LangSelect lang={lang} onChange={onLang} label={t('language')} />
          <ThemeToggle theme={theme} onChange={onTheme} lightLabel={t('light')} darkLabel={t('dark')} />
        </div>
        <Brand faName={t('appNameFa')} src={logoSrc} />
        <h1>{isOffice4 ? t('office4LoginTitle') : t('ownerLoginTitle')}</h1>
        <p className="subtitle">{isOffice4 ? t('office4LoginSubtitle') : t('ownerLoginSubtitle')}</p>

        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}

        {step === 'credentials' && (
          <form onSubmit={submitCredentials} noValidate>
            <div className="field">
              <label htmlFor="email">{t('email')}</label>
              <input
                id="email"
                className="input"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="password">{t('password')}</label>
              <input
                id="password"
                className="input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <button className="btn btn-block" type="submit" disabled={busy}>
              {busy ? t('loading') : t('signIn')}
            </button>
            {/* Password recovery lives on the Owner portal only; no Office 4 link exists here. */}
            {!isOffice4 && (
              <div className="auth-footer">
                <button type="button" className="link-btn" onClick={() => onNavigate('/forgot-password')}>
                  {t('forgotPassword')}
                </button>
              </div>
            )}
          </form>
        )}

        {step === 'mfa' && (
          <form onSubmit={submitMfa} noValidate>
            <div className="field">
              <label htmlFor="mfa-code">{t('mfaCode')}</label>
              <input
                id="mfa-code"
                className="input"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="123456"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                required
                autoFocus
              />
            </div>
            <button className="btn btn-block" type="submit" disabled={busy || code.length !== 6}>
              {busy ? t('loading') : t('verify')}
            </button>
          </form>
        )}

        <CreatorCredit text="Ahmad Najeem Nik" />
      </div>
    </div>
  );
}
