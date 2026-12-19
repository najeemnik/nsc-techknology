import { useState } from 'react';
import { api, type Business } from '../api';
import { ErrorState, Modal, Shell, Spinner } from '../components/ui';
import { formatDate, formatNumber } from '../i18n';
import { AlertBanner, Field, office4Nav, Section, useLoad, type Office4PageProps } from './office4Shared';

interface CreateForm {
  name: string;
  ownerEmail: string;
  ownerPassword: string;
  userLimit: number;
  branchLimit: number;
}

const emptyForm: CreateForm = { name: '', ownerEmail: '', ownerPassword: '', userLimit: 5, branchLimit: 1 };

export function Office4Businesses(props: Office4PageProps) {
  const { t, lang, path, onNavigate, logoSrc } = props;
  const [q, setQ] = useState('');
  const { data, error, reload } = useLoad<{ businesses: Business[] }>(() => api.listBusinesses(q), [q]);
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<Business | null>(null);
  const [form, setForm] = useState<CreateForm>(emptyForm);
  const [editForm, setEditForm] = useState({ name: '', status: 'active', userLimit: 5, branchLimit: 1 });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [createdPw, setCreatedPw] = useState<{ business: string; pw: string } | null>(null);

  async function createBusiness(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.createBusiness({
        name: form.name,
        ownerEmail: form.ownerEmail,
        ...(form.ownerPassword ? { ownerPassword: form.ownerPassword } : {}),
        userLimit: form.userLimit,
        branchLimit: form.branchLimit,
      });
      setCreateOpen(false);
      setForm(emptyForm);
      if (res.oneTimePassword) setCreatedPw({ business: res.business.name, pw: res.oneTimePassword });
      else setMsg({ kind: 'success', text: t('businessCreated') });
      reload();
    } catch (err) {
      const code = (err as { code?: string }).code;
      setMsg({
        kind: 'error',
        text:
          code === 'email_taken' || code === 'slug_taken'
            ? `${t('unexpectedError')} (${code})`
            : code === 'weak_password'
              ? t('weakPassword')
              : t('unexpectedError'),
      });
    } finally {
      setBusy(false);
    }
  }

  function openEdit(b: Business) {
    setEditTarget(b);
    setEditForm({ name: b.name, status: b.status, userLimit: b.userLimit, branchLimit: b.branchLimit });
    setMsg(null);
  }

  async function saveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editTarget) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.updateBusiness(editTarget.id, editForm);
      setEditTarget(null);
      reload();
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    } finally {
      setBusy(false);
    }
  }

  async function toggleStatus(b: Business) {
    try {
      await api.updateBusiness(b.id, { status: b.status === 'active' ? 'suspended' : 'active' });
      reload();
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    }
  }

  const nav = office4Nav(path, onNavigate, t);

  return (
    <Shell title={t('navBusinesses')} nav={nav} {...props}>
      {error && <ErrorState message={t('unexpectedError')} onRetry={reload} />}
      <Section
        title={t('navBusinesses')}
        action={
          <button className="btn" onClick={() => { setCreateOpen(true); setMsg(null); }}>
            + {t('createBusiness')}
          </button>
        }
      >
        {msg && !createOpen && !editTarget && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
        <div style={{ display: 'flex', gap: '0.75rem', marginBottom: '0.9rem', flexWrap: 'wrap' }}>
          <input
            className="input"
            style={{ maxWidth: 320 }}
            placeholder={t('searchBusinesses')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        {!data && <Spinner label={t('loading')} />}
        {data && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('businessName')}</th>
                  <th>{t('status')}</th>
                  <th>{t('ownersL')}</th>
                  <th>{t('usersL')}</th>
                  <th>{t('branchLimitL')}</th>
                  <th>{t('createdAt')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {data.businesses.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.name}</strong>
                      <br />
                      <small style={{ color: 'var(--text-muted)' }}>{b.slug}</small>
                    </td>
                    <td>
                      <span className={`badge ${b.status === 'active' ? 'badge-ok' : ''}`}>
                        {b.status === 'active' ? t('statActive') : t('statSuspended')}
                      </span>
                    </td>
                    <td>{formatNumber(lang, b.ownerCount ?? 0)}</td>
                    <td>
                      {formatNumber(lang, b.userCount ?? 0)} / {formatNumber(lang, b.userLimit)}
                    </td>
                    <td>{formatNumber(lang, b.branchLimit)}</td>
                    <td>{formatDate(lang, b.createdAt)}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        <button className="btn btn-ghost" style={{ padding: '0.35rem 0.8rem' }} onClick={() => openEdit(b)}>
                          {t('editL')}
                        </button>
                        <button
                          className="btn btn-ghost"
                          style={{ padding: '0.35rem 0.8rem' }}
                          onClick={() => toggleStatus(b)}
                        >
                          {b.status === 'active' ? t('suspendAction') : t('activateAction')}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {data.businesses.length === 0 && (
                  <tr>
                    <td colSpan={7} style={{ color: 'var(--text-muted)', textAlign: 'center' }}>
                      {t('noBusinesses')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Modal title={t('createBusiness')} open={createOpen} onClose={() => setCreateOpen(false)}>
        {msg && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
        <form onSubmit={createBusiness}>
          <Field label={t('businessName')}>
            <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required maxLength={120} />
          </Field>
          <Field label={t('ownerEmailL')}>
            <input className="input" type="email" value={form.ownerEmail} onChange={(e) => setForm({ ...form, ownerEmail: e.target.value })} required />
          </Field>
          <Field label={`${t('password')} (${t('never')} — ${t('create')})`}>
            <input
              className="input"
              value={form.ownerPassword}
              onChange={(e) => setForm({ ...form, ownerPassword: e.target.value })}
              placeholder="••••••••"
              autoComplete="new-password"
            />
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <Field label={t('userLimitL')}>
              <input className="input" type="number" min={1} max={10000} value={form.userLimit} onChange={(e) => setForm({ ...form, userLimit: Number(e.target.value) })} required />
            </Field>
            <Field label={t('branchLimitL')}>
              <input className="input" type="number" min={0} max={1000} value={form.branchLimit} onChange={(e) => setForm({ ...form, branchLimit: Number(e.target.value) })} required />
            </Field>
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-ghost" onClick={() => setCreateOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn" disabled={busy}>
              {busy ? t('loading') : t('create')}
            </button>
          </div>
        </form>
      </Modal>

      <Modal title={t('editBusiness')} open={editTarget !== null} onClose={() => setEditTarget(null)}>
        {msg && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
        <form onSubmit={saveEdit}>
          <Field label={t('businessName')}>
            <input className="input" value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} required maxLength={120} />
          </Field>
          <Field label={t('status')}>
            <select className="select" value={editForm.status} onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}>
              <option value="active">{t('statActive')}</option>
              <option value="suspended">{t('statSuspended')}</option>
            </select>
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <Field label={t('userLimitL')}>
              <input className="input" type="number" min={1} max={10000} value={editForm.userLimit} onChange={(e) => setEditForm({ ...editForm, userLimit: Number(e.target.value) })} required />
            </Field>
            <Field label={t('branchLimitL')}>
              <input className="input" type="number" min={0} max={1000} value={editForm.branchLimit} onChange={(e) => setEditForm({ ...editForm, branchLimit: Number(e.target.value) })} required />
            </Field>
          </div>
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

      <Modal title={t('oneTimePwNote')} open={createdPw !== null} onClose={() => setCreatedPw(null)}>
        <p style={{ marginTop: 0 }}>
          <strong>{createdPw?.business}</strong>
        </p>
        <div
          style={{
            background: 'var(--surface-2)',
            borderRadius: 12,
            padding: '0.9rem 1rem',
            fontFamily: 'monospace',
            fontSize: '1.3rem',
            fontWeight: 700,
            letterSpacing: '0.05em',
            textAlign: 'center',
            wordBreak: 'break-all',
          }}
        >
          {createdPw?.pw}
        </div>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.88rem' }}>{t('oneTimePwNote')}</p>
        <button
          className="btn btn-block"
          onClick={() => {
            if (createdPw) navigator.clipboard?.writeText(createdPw.pw).catch(() => undefined);
          }}
        >
          {t('save')}
        </button>
      </Modal>
    </Shell>
  );
}
