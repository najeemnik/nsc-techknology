import { useState } from 'react';
import { api, type Office4Dashboard } from '../api';
import { ErrorState, Modal, Shell, Spinner } from '../components/ui';
import { BarRowChart, HBarList, LineChart, shortDate } from '../components/charts';
import { formatDate, formatNumber } from '../i18n';
import { AlertBanner, Field, office4Nav, Section, Stat, useLoad, type Office4PageProps } from './office4Shared';

export function Office4Dashboard(props: Office4PageProps) {
  const { t, lang, path, onNavigate, logoSrc } = props;
  const { data, error, reload } = useLoad<Office4Dashboard>(() => api.office4Dashboard(), []);
  const [pwOpen, setPwOpen] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);

  async function submitPw(e: React.FormEvent) {
    e.preventDefault();
    setPwBusy(true);
    setPwMsg(null);
    try {
      await api.changeAdminPassword(currentPw, newPw);
      setPwMsg({ kind: 'success', text: t('passwordChanged') });
      setCurrentPw('');
      setNewPw('');
    } catch (err) {
      const code = (err as { code?: string }).code;
      setPwMsg({
        kind: 'error',
        text: code === 'invalid_credentials' ? t('invalidCredentials') : code === 'weak_password' ? t('weakPassword') : t('unexpectedError'),
      });
    } finally {
      setPwBusy(false);
    }
  }

  const nav = office4Nav(path, onNavigate, t);

  return (
    <Shell title={t('navDashboard')} nav={nav} {...props}>
      {error && <ErrorState message={t('unexpectedError')} onRetry={reload} />}
      {!error && !data && <Spinner label={t('loading')} />}
      {data && (
        <>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '1rem' }}>
            <button className="btn btn-ghost" onClick={() => setPwOpen(true)}>
              {t('changeAdminPassword')}
            </button>
          </div>

          <div className="stats-grid">
            <Stat value={formatNumber(lang, data.businesses.total)} label={t('navBusinesses')} />
            <Stat value={formatNumber(lang, data.businesses.active)} label={t('statActive')} />
            <Stat value={formatNumber(lang, data.businesses.suspended)} label={t('statSuspended')} />
            <Stat value={formatNumber(lang, data.users.owners)} label={t('statOwners')} />
            <Stat value={formatNumber(lang, data.users.active)} label={t('statActiveUsers')} />
            <Stat value={formatNumber(lang, data.users.disabled)} label={t('statDisabledUsers')} />
            <Stat value={formatNumber(lang, data.modules.total)} label={t('modTotal')} />
            <Stat value={formatNumber(lang, data.modules.unavailable)} label={t('modUnavailable')} />
            <Stat value={formatNumber(lang, data.modules.grantsEnabled)} label={t('modGrantsOn')} />
            <Stat value={formatNumber(lang, data.modules.grantsDisabled)} label={t('modGrantsOff')} />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1.1rem', marginBottom: '1.1rem' }}>
            <Section title={t('chartRegs')}>
              <BarRowChart
                ariaLabel={t('chartRegs')}
                data={data.charts.registrations14d.map((d) => ({ label: shortDate(lang, d.date), value: d.count }))}
                color="var(--primary)"
              />
            </Section>
            <Section title={t('chartLogins')}>
              <LineChart
                ariaLabel={t('chartLogins')}
                points={data.charts.logins14d.map((d) => d.success + d.failed)}
              />
              <div style={{ display: 'flex', gap: '1rem', fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 6 }}>
                <span>
                  ✓ {data.charts.logins14d.reduce((s, d) => s + d.success, 0)} {t('successLabel')}
                </span>
                <span>
                  ✗ {data.charts.logins14d.reduce((s, d) => s + d.failed, 0)} {t('failedLabel')}
                </span>
              </div>
            </Section>
            <Section title={t('chartRoles')}>
              <HBarList
                ariaLabel={t('chartRoles')}
                items={data.charts.usersByRole.map((r) => ({ label: r.role, value: r.count }))}
              />
            </Section>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1.1rem', marginBottom: '1.1rem' }}>
            <Section title={t('recentActivities')}>
              <div style={{ display: 'grid', gap: 8, maxHeight: 280, overflow: 'auto' }}>
                {data.recentActivities.map((a) => (
                  <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: '0.85rem', borderBottom: '1px solid var(--border)', paddingBottom: 6 }}>
                    <span style={{ fontWeight: 600 }}>{a.action}</span>
                    <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                      {a.actor} · {shortDate(lang, a.createdAt)}
                    </span>
                  </div>
                ))}
                {data.recentActivities.length === 0 && <span style={{ color: 'var(--text-muted)' }}>—</span>}
              </div>
            </Section>
            <Section title={t('recentFailed')}>
              <div style={{ display: 'grid', gap: 8, maxHeight: 280, overflow: 'auto' }}>
                <div style={{ fontWeight: 700 }}>
                  {t('failed24')}: {formatNumber(lang, data.failedLogins24h)}
                </div>
                {data.recentFailedLogins.map((f, i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: '0.85rem', borderBottom: '1px solid var(--border)', paddingBottom: 6 }}>
                    <span>{f.email}</span>
                    <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{shortDate(lang, f.createdAt)}</span>
                  </div>
                ))}
                {data.recentFailedLogins.length === 0 && <span style={{ color: 'var(--text-muted)' }}>—</span>}
              </div>
            </Section>
            <Section title={t('securityAlerts')}>
              <div style={{ display: 'grid', gap: 8, maxHeight: 280, overflow: 'auto' }}>
                {data.securityAlerts.map((a, i) => (
                  <div
                    key={i}
                    style={{
                      padding: '0.55rem 0.75rem',
                      borderRadius: 10,
                      fontSize: '0.85rem',
                      fontWeight: 600,
                      background: a.severity === 'high' ? 'var(--danger-soft)' : a.severity === 'medium' ? 'var(--primary-soft)' : 'var(--surface-2)',
                      color: a.severity === 'high' ? 'var(--danger)' : a.severity === 'medium' ? 'var(--primary)' : 'var(--text-muted)',
                    }}
                  >
                    {a.message} {a.count > 1 ? `(${a.count})` : ''}
                  </div>
                ))}
                {data.securityAlerts.length === 0 && <span style={{ color: 'var(--text-muted)' }}>{t('noAlerts')}</span>}
              </div>
            </Section>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1.1rem' }}>
            <Section title={t('systemHealth')}>
              <table>
                <tbody>
                  <tr><th>{t('uptime')}</th><td>{Math.floor(data.systemHealth.uptimeSeconds / 60)}m {data.systemHealth.uptimeSeconds % 60}s</td></tr>
                  <tr><th>{t('nodeVersion')}</th><td>{data.systemHealth.nodeVersion}</td></tr>
                  <tr><th>{t('environment')}</th><td>{data.systemHealth.environment}</td></tr>
                  <tr><th>{t('memory')}</th><td>{data.systemHealth.rssMb} MB</td></tr>
                </tbody>
              </table>
            </Section>
            <Section title={t('databaseHealth')}>
              <table>
                <tbody>
                  <tr>
                    <th>{t('dbIntegrity')}</th>
                    <td>
                      <span className={`badge ${data.databaseHealth.integrity === 'ok' ? 'badge-ok' : ''}`}>
                        {data.databaseHealth.integrity}
                      </span>
                    </td>
                  </tr>
                  <tr><th>{t('dbSize')}</th><td>{data.databaseHealth.sizeBytes !== null ? `${(data.databaseHealth.sizeBytes / 1024).toFixed(1)} KB` : '—'}</td></tr>
                  <tr><th>{t('migrationsApplied')}</th><td>{formatNumber(lang, data.databaseHealth.migrationsApplied)}</td></tr>
                  <tr><th>{t('tablesCount')}</th><td>{formatNumber(lang, data.databaseHealth.tables)}</td></tr>
                </tbody>
              </table>
            </Section>
          </div>

          <Modal title={t('changeAdminPassword')} open={pwOpen} onClose={() => setPwOpen(false)}>
            {pwMsg && <AlertBanner kind={pwMsg.kind}>{pwMsg.text}</AlertBanner>}
            <form onSubmit={submitPw}>
              <Field label={t('currentPassword')}>
                <input className="input" type="password" autoComplete="current-password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} required />
              </Field>
              <Field label={t('newPassword')}>
                <input className="input" type="password" autoComplete="new-password" value={newPw} onChange={(e) => setNewPw(e.target.value)} required />
              </Field>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-ghost" onClick={() => setPwOpen(false)}>
                  {t('cancel')}
                </button>
                <button type="submit" className="btn" disabled={pwBusy}>
                  {pwBusy ? t('loading') : t('save')}
                </button>
              </div>
            </form>
          </Modal>
        </>
      )}
    </Shell>
  );
}
