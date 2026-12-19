import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type ApiUser } from '../api';
import { ErrorState, Shell, Spinner } from '../components/ui';
import { formatDate, formatNumber, type Lang } from '../i18n';

interface Office4Overview {
  stats: { tenants: number; activeTenants: number; users: number; activeSessions: number };
  tenants: { id: number; name: string; slug: string; status: string; created_at: string; user_count: number }[];
}

export function Office4Panel({
  user,
  t,
  lang,
  onLang,
  theme,
  onTheme,
  onSignOut,
  onSessionExpired,
}: {
  user: ApiUser;
  t: (k: string) => string;
  lang: Lang;
  onLang: (l: Lang) => void;
  theme: 'light' | 'dark';
  onTheme: (v: 'light' | 'dark') => void;
  onSignOut: () => void;
  onSessionExpired: () => void;
}) {
  const [data, setData] = useState<Office4Overview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .office4Overview()
      .then((d) => setData(d as unknown as Office4Overview))
      .catch((e) => {
        const err = e as ApiError;
        if (err.status === 401) {
          onSessionExpired();
          return;
        }
        setError(err.code === 'forbidden' ? t('forbidden') : t('unauthenticated'));
      });
  }, [t, onSessionExpired]);

  useEffect(load, [load]);

  return (
    <Shell title={t('office4Panel')} faName={t('appNameFa')} lang={lang} onLang={onLang} theme={theme} onTheme={onTheme} t={t} onSignOut={onSignOut}>
      {error && <ErrorState message={error} onRetry={load} />}
      {!error && !data && <Spinner label={t('loading')} />}
      {data && (
        <>
          <div className="stats-grid">
            <div className="card stat-card">
              <div className="stat-value">{formatNumber(lang, data.stats.tenants)}</div>
              <div className="stat-label">{t('tenants')}</div>
            </div>
            <div className="card stat-card">
              <div className="stat-value">{formatNumber(lang, data.stats.activeTenants)}</div>
              <div className="stat-label">{t('activeTenants')}</div>
            </div>
            <div className="card stat-card">
              <div className="stat-value">{formatNumber(lang, data.stats.users)}</div>
              <div className="stat-label">{t('users')}</div>
            </div>
            <div className="card stat-card">
              <div className="stat-value">{formatNumber(lang, data.stats.activeSessions)}</div>
              <div className="stat-label">{t('activeSessions')}</div>
            </div>
          </div>
          <div className="card">
            <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>{t('tenants')}</h2>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t('tenantName')}</th>
                    <th>{t('status')}</th>
                    <th>{t('users')}</th>
                    <th>{t('createdAt')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.tenants.map((tn) => (
                    <tr key={tn.id}>
                      <td>
                        {tn.name}
                        <br />
                        <small style={{ color: 'var(--text-muted)' }}>{tn.slug}</small>
                      </td>
                      <td>
                        <span className={`badge ${tn.status === 'active' ? 'badge-ok' : ''}`}>{tn.status}</span>
                      </td>
                      <td>{formatNumber(lang, tn.user_count)}</td>
                      <td>{formatDate(lang, tn.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>{user.email}</p>
        </>
      )}
    </Shell>
  );
}
