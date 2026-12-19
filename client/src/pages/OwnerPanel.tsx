import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type ApiUser } from '../api';
import { ErrorState, IconOverview, Shell, Spinner } from '../components/ui';
import { formatDate, formatNumber, type Lang } from '../i18n';

interface OwnerOverview {
  tenant: { id: number; name: string; slug: string; status: string; created_at: string } | null;
  stats: { users: number; activeSessions: number };
}

export function OwnerPanel({
  user,
  t,
  lang,
  onLang,
  theme,
  onTheme,
  onSignOut,
  onSessionExpired,
  logoSrc,
}: {
  user: ApiUser;
  t: (k: string) => string;
  lang: Lang;
  onLang: (l: Lang) => void;
  theme: 'light' | 'dark';
  onTheme: (v: 'light' | 'dark') => void;
  onSignOut: () => void;
  onSessionExpired: () => void;
  logoSrc: string;
}) {
  const [data, setData] = useState<OwnerOverview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .ownerOverview()
      .then((d) => setData(d as unknown as OwnerOverview))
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
    <Shell
      title={t('businessPanel')}
      nav={[
        { id: 'overview', label: t('overview'), icon: <IconOverview />, active: true, onClick: () => undefined },
      ]}
      logoSrc={logoSrc}
      lang={lang}
      onLang={onLang}
      theme={theme}
      onTheme={onTheme}
      t={t}
      onSignOut={onSignOut}
    >
      {error && <ErrorState message={error} onRetry={load} />}
      {!error && !data && <Spinner label={t('loading')} />}
      {data && (
        <>
          <div className="stats-grid">
            <div className="card stat-card">
              <div className="stat-value">{data.tenant ? data.tenant.name : '—'}</div>
              <div className="stat-label">{t('tenantName')} · {data.tenant?.slug}</div>
            </div>
            <div className="card stat-card">
              <div className="stat-value">{formatNumber(lang, data.stats.users)}</div>
              <div className="stat-label">{t('users')}</div>
            </div>
            <div className="card stat-card">
              <div className="stat-value">{formatNumber(lang, data.stats.activeSessions)}</div>
              <div className="stat-label">{t('activeSessions')}</div>
            </div>
            <div className="card stat-card">
              <div className="stat-value">
                <span className={`badge ${data.tenant?.status === 'active' ? 'badge-ok' : ''}`}>
                  {data.tenant?.status === 'active' ? t('status') + ': OK' : data.tenant?.status ?? '—'}
                </span>
              </div>
              <div className="stat-label">{user.email}</div>
            </div>
          </div>
          <div className="card">
            <h2 style={{ marginTop: 0, fontSize: '1.05rem' }}>{t('overview')}</h2>
            <div className="table-wrap">
              <table>
                <tbody>
                  <tr>
                    <th>{t('tenantName')}</th>
                    <td>{data.tenant?.name}</td>
                  </tr>
                  <tr>
                    <th>{t('createdAt')}</th>
                    <td>{data.tenant?.created_at ? formatDate(lang, data.tenant.created_at) : '—'}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </Shell>
  );
}
