import { useState } from 'react';
import { api, type AdminUser, type Business, type LoginAttempt, type LoginSession } from '../api';
import { ErrorState, Modal, Shell, Spinner } from '../components/ui';
import { formatDate, formatNumber } from '../i18n';
import { AlertBanner, Field, office4Nav, roleLabel, Section, useLoad, type Office4PageProps } from './office4Shared';

type HistoryData = { attempts: LoginAttempt[]; sessions: LoginSession[] };

export function Office4Users(props: Office4PageProps) {
  const { t, lang, path, onNavigate, logoSrc } = props;
  const [q, setQ] = useState('');
  const [tenantFilter, setTenantFilter] = useState('');
  const { data: businesses } = useLoad<{ businesses: Business[] }>(() => api.listBusinesses(), []);
  const { data, error, reload } = useLoad<{ users: AdminUser[] }>(
    () => api.listUsers({ q, tenantId: tenantFilter ? Number(tenantFilter) : undefined }),
    [q, tenantFilter],
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<AdminUser | null>(null);
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [historyTarget, setHistoryTarget] = useState<AdminUser | null>(null);
  const [history, setHistory] = useState<HistoryData | null>(null);
  const [oneTime, setOneTime] = useState<{ email: string; pw: string } | null>(null);
  const [msg, setMsg] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [createForm, setCreateForm] = useState({
    tenantId: '',
    email: '',
    role: 'staff',
    password: '',
    expiresAt: '',
  });
  const [editForm, setEditForm] = useState({ role: 'staff', status: 'active', expiresAt: '' });

  async function createUser(e: React.FormEvent) {
    e.preventDefault();
    if (!createForm.tenantId) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.createBusinessUser(Number(createForm.tenantId), {
        email: createForm.email,
        role: createForm.role,
        ...(createForm.password ? { password: createForm.password } : {}),
        ...(createForm.expiresAt ? { expiresAt: new Date(createForm.expiresAt).toISOString() } : {}),
      });
      setCreateOpen(false);
      setCreateForm({ tenantId: '', email: '', role: 'staff', password: '', expiresAt: '' });
      if (res.oneTimePassword) setOneTime({ email: res.user.email, pw: res.oneTimePassword });
      else setMsg({ kind: 'success', text: t('userCreated') });
      reload();
    } catch (err) {
      const code = (err as { code?: string }).code;
      setMsg({
        kind: 'error',
        text:
          code === 'email_taken'
            ? `${t('unexpectedError')} (${code})`
            : code === 'user_limit_reached'
              ? `${t('unexpectedError')} (${code})`
              : code === 'weak_password'
                ? t('weakPassword')
                : t('unexpectedError'),
      });
    } finally {
      setBusy(false);
    }
  }

  function openEdit(u: AdminUser) {
    setEditTarget(u);
    setEditForm({
      role: u.role,
      status: u.status,
      expiresAt: u.expiresAt ? u.expiresAt.slice(0, 10) : '',
    });
    setMsg(null);
  }

  async function saveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editTarget) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.updateUser(editTarget.id, {
        role: editForm.role,
        status: editForm.status,
        expiresAt: editForm.expiresAt ? new Date(editForm.expiresAt).toISOString() : null,
      });
      setEditTarget(null);
      reload();
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    } finally {
      setBusy(false);
    }
  }

  async function doReset() {
    if (!resetTarget) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.resetUserPassword(resetTarget.id);
      setResetTarget(null);
      setOneTime({ email: resetTarget.email, pw: res.oneTimePassword });
      reload();
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    } finally {
      setBusy(false);
    }
  }

  async function doRevoke(u: AdminUser) {
    try {
      await api.revokeUserSessions(u.id);
      setMsg({ kind: 'success', text: t('sessionsRevoked') });
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    }
  }

  async function openHistory(u: AdminUser) {
    setHistoryTarget(u);
    setHistory(null);
    try {
      setHistory(await api.userLoginHistory(u.id));
    } catch {
      setHistory({ attempts: [], sessions: [] });
    }
  }

  const nav = office4Nav(path, onNavigate, t);

  return (
    <Shell title={t('navUsers')} nav={nav} {...props}>
      {error && <ErrorState message={t('unexpectedError')} onRetry={reload} />}
      <Section
        title={t('navUsers')}
        action={
          <button className="btn" onClick={() => { setCreateOpen(true); setMsg(null); }}>
            + {t('createUser')}
          </button>
        }
      >
        {msg && !createOpen && !editTarget && !resetTarget && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
        <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '0.9rem', flexWrap: 'wrap' }}>
          <input
            className="input"
            style={{ maxWidth: 280 }}
            placeholder={t('searchUsers')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <select className="select" value={tenantFilter} onChange={(e) => setTenantFilter(e.target.value)}>
            <option value="">{t('allBusinesses')}</option>
            {businesses?.businesses.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </div>
        {!data && <Spinner label={t('loading')} />}
        {data && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('email')}</th>
                  <th>{t('tenantName')}</th>
                  <th>{t('roleL')}</th>
                  <th>{t('status')}</th>
                  <th>{t('expiresL')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {data.users.map((u) => (
                  <tr key={u.id}>
                    <td>{u.email}</td>
                    <td>{u.tenantName ?? '—'}</td>
                    <td>{roleLabel(t, u.role)}</td>
                    <td>
                      <span className={`badge ${u.status === 'active' ? 'badge-ok' : ''}`}>
                        {u.status === 'active' ? t('statActive') : t('statDisabledUsers')}
                      </span>
                    </td>
                    <td>{u.expiresAt ? formatDate(lang, u.expiresAt) : t('never')}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        <button className="btn btn-ghost" style={{ padding: '0.35rem 0.7rem' }} onClick={() => openEdit(u)}>
                          {t('editL')}
                        </button>
                        <button className="btn btn-ghost" style={{ padding: '0.35rem 0.7rem' }} onClick={() => { setResetTarget(u); setMsg(null); }}>
                          {t('resetPw')}
                        </button>
                        <button className="btn btn-ghost" style={{ padding: '0.35rem 0.7rem' }} onClick={() => doRevoke(u)}>
                          {t('revokeSessions')}
                        </button>
                        <button className="btn btn-ghost" style={{ padding: '0.35rem 0.7rem' }} onClick={() => openHistory(u)}>
                          {t('loginHistory')}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {data.users.length === 0 && (
                  <tr>
                    <td colSpan={6} style={{ color: 'var(--text-muted)', textAlign: 'center' }}>
                      {t('noUsers')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Modal title={t('createUser')} open={createOpen} onClose={() => setCreateOpen(false)}>
        {msg && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
        <form onSubmit={createUser}>
          <Field label={t('tenantName')}>
            <select className="select" value={createForm.tenantId} onChange={(e) => setCreateForm({ ...createForm, tenantId: e.target.value })} required>
              <option value="">{t('pickBusiness')}</option>
              {businesses?.businesses.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('email')}>
            <input className="input" type="email" value={createForm.email} onChange={(e) => setCreateForm({ ...createForm, email: e.target.value })} required />
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <Field label={t('roleL')}>
              <select className="select" value={createForm.role} onChange={(e) => setCreateForm({ ...createForm, role: e.target.value })}>
                <option value="owner">{t('roleOwner')}</option>
                <option value="manager">{t('roleManager')}</option>
                <option value="staff">{t('roleStaff')}</option>
              </select>
            </Field>
            <Field label={t('expiresL')}>
              <input className="input" type="date" value={createForm.expiresAt} onChange={(e) => setCreateForm({ ...createForm, expiresAt: e.target.value })} />
            </Field>
          </div>
          <Field label={`${t('password')} (${t('never')})`}>
            <input className="input" value={createForm.password} onChange={(e) => setCreateForm({ ...createForm, password: e.target.value })} placeholder="••••••••" autoComplete="new-password" />
          </Field>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-ghost" onClick={() => setCreateOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn" disabled={busy || !createForm.tenantId}>
              {busy ? t('loading') : t('create')}
            </button>
          </div>
        </form>
      </Modal>

      <Modal title={t('editL')} open={editTarget !== null} onClose={() => setEditTarget(null)}>
        {msg && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
        <form onSubmit={saveEdit}>
          <p style={{ marginTop: 0, fontWeight: 700 }}>{editTarget?.email}</p>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <Field label={t('roleL')}>
              <select className="select" value={editForm.role} onChange={(e) => setEditForm({ ...editForm, role: e.target.value })}>
                <option value="owner">{t('roleOwner')}</option>
                <option value="manager">{t('roleManager')}</option>
                <option value="staff">{t('roleStaff')}</option>
              </select>
            </Field>
            <Field label={t('status')}>
              <select className="select" value={editForm.status} onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}>
                <option value="active">{t('statActive')}</option>
                <option value="disabled">{t('statDisabledUsers')}</option>
              </select>
            </Field>
          </div>
          <Field label={t('expiresL')}>
            <input className="input" type="date" value={editForm.expiresAt} onChange={(e) => setEditForm({ ...editForm, expiresAt: e.target.value })} />
          </Field>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-ghost" onClick={() => setEditTarget(null)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn" disabled={busy}>
              {busy ? t('loading') : t('save')}
            </button>
          </div>
        </form>
      </Modal>

      <Modal title={t('resetPw')} open={resetTarget !== null} onClose={() => setResetTarget(null)}>
        <p style={{ marginTop: 0 }}>{t('resetPwNote')}</p>
        <p style={{ fontWeight: 700 }}>{resetTarget?.email}</p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" onClick={() => setResetTarget(null)}>
            {t('cancel')}
          </button>
          <button className="btn btn-danger" onClick={doReset} disabled={busy}>
            {busy ? t('loading') : t('resetPw')}
          </button>
        </div>
      </Modal>

      <Modal title={t('loginHistory')} open={historyTarget !== null} onClose={() => setHistoryTarget(null)}>
        <p style={{ marginTop: 0, fontWeight: 700 }}>{historyTarget?.email}</p>
        {!history && <Spinner label={t('loading')} />}
        {history && (
          <>
            <h3 style={{ fontSize: '0.95rem' }}>{t('attemptsL')}</h3>
            <div className="table-wrap" style={{ maxHeight: 200, overflow: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>{t('timeL')}</th>
                    <th>{t('ipL')}</th>
                    <th>{t('status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {history.attempts.slice(0, 30).map((a, i) => (
                    <tr key={i}>
                      <td>{formatDate(lang, a.created_at)}</td>
                      <td>{a.ip ?? '—'}</td>
                      <td>
                        <span className={`badge ${a.success ? 'badge-ok' : ''}`}>
                          {a.success ? t('successLabel') : t('failedLabel')}
                        </span>
                      </td>
                    </tr>
                  ))}
                  {history.attempts.length === 0 && (
                    <tr>
                      <td colSpan={3} style={{ color: 'var(--text-muted)' }}>—</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <h3 style={{ fontSize: '0.95rem' }}>{t('sessionsL')}</h3>
            <div className="table-wrap" style={{ maxHeight: 160, overflow: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>{t('timeL')}</th>
                    <th>{t('ipL')}</th>
                    <th>{t('status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {history.sessions.map((s, i) => (
                    <tr key={i}>
                      <td>{formatDate(lang, s.created_at)}</td>
                      <td>{s.ip ?? '—'}</td>
                      <td>
                        <span className={`badge ${s.revoked_at ? '' : 'badge-ok'}`}>
                          {s.revoked_at ? t('sessionsRevoked') : t('activeSessions')}
                        </span>
                      </td>
                    </tr>
                  ))}
                  {history.sessions.length === 0 && (
                    <tr>
                      <td colSpan={3} style={{ color: 'var(--text-muted)' }}>—</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Modal>

      <Modal title={t('oneTimePwNote')} open={oneTime !== null} onClose={() => setOneTime(null)}>
        <p style={{ marginTop: 0 }}>
          <strong>{oneTime?.email}</strong>
        </p>
        <div
          style={{
            background: 'var(--surface-2)',
            borderRadius: 12,
            padding: '0.9rem 1rem',
            fontFamily: 'monospace',
            fontSize: '1.3rem',
            fontWeight: 700,
            textAlign: 'center',
            wordBreak: 'break-all',
          }}
        >
          {oneTime?.pw}
        </div>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.88rem' }}>{t('oneTimePwNote')}</p>
        <button
          className="btn btn-block"
          onClick={() => {
            if (oneTime) navigator.clipboard?.writeText(oneTime.pw).catch(() => undefined);
          }}
        >
          {t('copy')}
        </button>
      </Modal>
    </Shell>
  );
}
