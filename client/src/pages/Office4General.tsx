import { useEffect, useState } from 'react';
import { api, type Announcement, type GeneralSettings } from '../api';
import { ErrorState, Modal, Shell, Spinner } from '../components/ui';
import { AlertBanner, Field, office4Nav, Section, Toggle, useLoad, type Office4PageProps } from './office4Shared';

const emptyGeneral: GeneralSettings = {
  currency: 'AFN',
  exchangeRates: { USD: 70, PKR: 0.25, EUR: 76 },
  timeZone: 'Asia/Kabul',
  dateFormat: 'YYYY-MM-DD',
  fiscalYearStart: '01-01',
  accountingPolicy: 'accrual',
  invoicePrefix: 'INV-',
  invoiceNextNumber: 1,
  taxEnabled: false,
  taxRate: 0,
  printPreferences: { paperSize: 'A4', logoOnPrint: true, footerText: '' },
  securityPolicies: { minPasswordLength: 8, lockoutThreshold: 5, sessionTtlHours: 12 },
  notificationPreferences: { enabled: true, inApp: true, email: false },
};

export function Office4General(props: Office4PageProps) {
  const { t, path, onNavigate, logoSrc } = props;
  const { data, error, reload } = useLoad(() => api.office4Settings(), []);
  const { data: announcements, reload: reloadAnn } = useLoad(() => api.listAnnouncements(), []);
  const [form, setForm] = useState<GeneralSettings>(emptyGeneral);
  const [msg, setMsg] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [annOpen, setAnnOpen] = useState(false);
  const [editingAnn, setEditingAnn] = useState<Announcement | null>(null);
  const [annForm, setAnnForm] = useState({ title: '', body: '', audience: 'all', active: true, startsAt: '', endsAt: '' });

  useEffect(() => {
    if (data) setForm({ ...emptyGeneral, ...data.general });
  }, [data]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api.saveOffice4Settings({ general: form });
      reload();
      setMsg({ kind: 'success', text: t('settingsSaved') });
    } catch (err) {
      const e2 = err as { details?: { fields?: Record<string, string> } };
      const fields = e2.details?.fields;
      setMsg({ kind: 'error', text: fields ? Object.keys(fields).join(', ') : t('unexpectedError') });
    } finally {
      setBusy(false);
    }
  }

  function openAnn(a: Announcement | null) {
    setEditingAnn(a);
    setAnnForm(
      a
        ? {
            title: a.title,
            body: a.body,
            audience: a.audience,
            active: a.active,
            startsAt: a.startsAt ? a.startsAt.slice(0, 10) : '',
            endsAt: a.endsAt ? a.endsAt.slice(0, 10) : '',
          }
        : { title: '', body: '', audience: 'all', active: true, startsAt: '', endsAt: '' },
    );
    setAnnOpen(true);
  }

  async function saveAnn(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const body = {
        title: annForm.title,
        body: annForm.body,
        audience: annForm.audience,
        active: annForm.active,
        startsAt: annForm.startsAt ? new Date(annForm.startsAt).toISOString() : null,
        endsAt: annForm.endsAt ? new Date(annForm.endsAt).toISOString() : null,
      };
      if (editingAnn) await api.updateAnnouncement(editingAnn.id, body);
      else await api.createAnnouncement(body);
      setAnnOpen(false);
      reloadAnn();
      setMsg({ kind: 'success', text: t('announceSaved') });
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    } finally {
      setBusy(false);
    }
  }

  async function toggleAnn(a: Announcement) {
    try {
      await api.updateAnnouncement(a.id, { active: !a.active });
      reloadAnn();
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    }
  }

  async function deleteAnn(a: Announcement) {
    try {
      await api.deleteAnnouncement(a.id);
      reloadAnn();
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    }
  }

  const nav = office4Nav(path, onNavigate, t);
  const rates = Object.entries(form.exchangeRates);

  return (
    <Shell title={t('navGeneral')} nav={nav} {...props}>
      {error && <ErrorState message={t('unexpectedError')} onRetry={reload} />}
      {!data && !error && <Spinner label={t('loading')} />}
      {data && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '1.1rem' }}>
          <Section title={t('generalSettings')}>
            {msg && !annOpen && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
            <form onSubmit={save}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <Field label={t('currencyL')}>
                  <input className="input" value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase().slice(0, 3) })} pattern="[A-Z]{3}" required />
                </Field>
                <Field label={t('tzL')}>
                  <input className="input" value={form.timeZone} onChange={(e) => setForm({ ...form, timeZone: e.target.value })} required />
                </Field>
                <Field label={t('dateFormatL')}>
                  <select className="select" value={form.dateFormat} onChange={(e) => setForm({ ...form, dateFormat: e.target.value })}>
                    <option value="YYYY-MM-DD">YYYY-MM-DD</option>
                    <option value="DD/MM/YYYY">DD/MM/YYYY</option>
                    <option value="MM/DD/YYYY">MM/DD/YYYY</option>
                    <option value="YYYY/MM/DD">YYYY/MM/DD</option>
                  </select>
                </Field>
                <Field label={t('fiscalL')}>
                  <input className="input" type="text" placeholder="01-01" value={form.fiscalYearStart} onChange={(e) => setForm({ ...form, fiscalYearStart: e.target.value })} pattern="(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])" required />
                </Field>
                <Field label={t('policyL')}>
                  <select className="select" value={form.accountingPolicy} onChange={(e) => setForm({ ...form, accountingPolicy: e.target.value })}>
                    <option value="accrual">{t('accrual')}</option>
                    <option value="cash">{t('cash')}</option>
                  </select>
                </Field>
                <Field label={t('taxRateL')}>
                  <input className="input" type="number" min={0} max={100} step={0.1} value={form.taxRate} onChange={(e) => setForm({ ...form, taxRate: Number(e.target.value) })} disabled={!form.taxEnabled} />
                </Field>
                <Field label={t('invPrefixL')}>
                  <input className="input" value={form.invoicePrefix} onChange={(e) => setForm({ ...form, invoicePrefix: e.target.value })} maxLength={16} />
                </Field>
                <Field label={t('invNextL')}>
                  <input className="input" type="number" min={1} value={form.invoiceNextNumber} onChange={(e) => setForm({ ...form, invoiceNextNumber: Number(e.target.value) })} />
                </Field>
              </div>
              <div style={{ marginBottom: '0.9rem', display: 'grid', gap: 8 }}>
                <Toggle label={t('taxEnabledL')} checked={form.taxEnabled} onChange={(v) => setForm({ ...form, taxEnabled: v })} />
              </div>

              <Field label={t('ratesL')}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8 }}>
                  {rates.map(([code, val]) => (
                    <label key={code} style={{ fontSize: '0.8rem', fontWeight: 700 }}>
                      {code}
                      <input
                        className="input"
                        type="number"
                        min={0}
                        step={0.0001}
                        value={val}
                        onChange={(e) =>
                          setForm({ ...form, exchangeRates: { ...form.exchangeRates, [code]: Number(e.target.value) } })
                        }
                      />
                    </label>
                  ))}
                </div>
              </Field>

              <Field label={t('printL')}>
                <div style={{ display: 'grid', gap: 8 }}>
                  <select className="select" value={form.printPreferences.paperSize} onChange={(e) => setForm({ ...form, printPreferences: { ...form.printPreferences, paperSize: e.target.value } })}>
                    <option value="A4">A4</option>
                    <option value="Letter">Letter</option>
                  </select>
                  <Toggle label={t('logoPrintL')} checked={form.printPreferences.logoOnPrint} onChange={(v) => setForm({ ...form, printPreferences: { ...form.printPreferences, logoOnPrint: v } })} />
                  <input className="input" placeholder={t('footerL')} value={form.printPreferences.footerText} onChange={(e) => setForm({ ...form, printPreferences: { ...form.printPreferences, footerText: e.target.value } })} maxLength={300} />
                </div>
              </Field>

              <Field label={t('securityL')}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>
                    {t('minPwL')}
                    <input className="input" type="number" min={8} max={64} value={form.securityPolicies.minPasswordLength} onChange={(e) => setForm({ ...form, securityPolicies: { ...form.securityPolicies, minPasswordLength: Number(e.target.value) } })} />
                  </label>
                  <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>
                    {t('lockoutL')}
                    <input className="input" type="number" min={3} max={20} value={form.securityPolicies.lockoutThreshold} onChange={(e) => setForm({ ...form, securityPolicies: { ...form.securityPolicies, lockoutThreshold: Number(e.target.value) } })} />
                  </label>
                  <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>
                    {t('sessionTtlL')}
                    <input className="input" type="number" min={1} max={168} value={form.securityPolicies.sessionTtlHours} onChange={(e) => setForm({ ...form, securityPolicies: { ...form.securityPolicies, sessionTtlHours: Number(e.target.value) } })} />
                  </label>
                </div>
              </Field>

              <Field label={t('notifL')}>
                <div style={{ display: 'flex', gap: '1.25rem', flexWrap: 'wrap' }}>
                  <Toggle label={t('notifEnabledL')} checked={form.notificationPreferences.enabled} onChange={(v) => setForm({ ...form, notificationPreferences: { ...form.notificationPreferences, enabled: v } })} />
                  <Toggle label={t('notifInAppL')} checked={form.notificationPreferences.inApp} onChange={(v) => setForm({ ...form, notificationPreferences: { ...form.notificationPreferences, inApp: v } })} />
                  <Toggle label={t('notifEmailL')} checked={form.notificationPreferences.email} onChange={(v) => setForm({ ...form, notificationPreferences: { ...form.notificationPreferences, email: v } })} />
                </div>
              </Field>

              <button type="submit" className="btn" disabled={busy} style={{ width: '100%' }}>
                {busy ? t('loading') : t('saveGeneral')}
              </button>
            </form>
          </Section>

          <Section
            title={t('announcements')}
            action={
              <button className="btn" onClick={() => openAnn(null)}>
                + {t('newAnnouncement')}
              </button>
            }
          >
            {msg && annOpen === false && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
            {!announcements && <Spinner label={t('loading')} />}
            {announcements && (
              <div style={{ display: 'grid', gap: '0.75rem' }}>
                {announcements.announcements.map((a) => (
                  <div key={a.id} style={{ border: '1px solid var(--border)', borderRadius: 12, padding: '0.8rem 1rem', background: a.active ? 'var(--surface-2)' : 'transparent' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                      <div>
                        <strong>{a.title}</strong>
                        <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>{a.body}</div>
                        <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>
                          {a.audience === 'all' ? t('audAll') : a.audience === 'owners' ? t('audOwners') : t('audStaff')} ·{' '}
                          <span className={`badge ${a.active ? 'badge-ok' : ''}`}>{a.active ? t('activeL') : t('disabledL')}</span>
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        <button className="btn btn-ghost" style={{ padding: '0.3rem 0.7rem' }} onClick={() => openAnn(a)}>
                          {t('editL')}
                        </button>
                        <button className="btn btn-ghost" style={{ padding: '0.3rem 0.7rem' }} onClick={() => toggleAnn(a)}>
                          {a.active ? t('statSuspended') : t('activeL')}
                        </button>
                        <button className="btn btn-ghost" style={{ padding: '0.3rem 0.7rem' }} onClick={() => deleteAnn(a)}>
                          {t('deleteL')}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
                {announcements.announcements.length === 0 && (
                  <p style={{ color: 'var(--text-muted)' }}>{t('noAnnouncements')}</p>
                )}
              </div>
            )}
          </Section>
        </div>
      )}

      <Modal title={editingAnn ? t('editL') : t('newAnnouncement')} open={annOpen} onClose={() => setAnnOpen(false)}>
        <form onSubmit={saveAnn}>
          <Field label={t('annTitle')}>
            <input className="input" value={annForm.title} onChange={(e) => setAnnForm({ ...annForm, title: e.target.value })} required maxLength={200} />
          </Field>
          <Field label={t('annBody')}>
            <textarea className="input" rows={4} value={annForm.body} onChange={(e) => setAnnForm({ ...annForm, body: e.target.value })} required maxLength={5000} style={{ borderRadius: 14, resize: 'vertical' }} />
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <Field label={t('audienceL')}>
              <select className="select" value={annForm.audience} onChange={(e) => setAnnForm({ ...annForm, audience: e.target.value })}>
                <option value="all">{t('audAll')}</option>
                <option value="owners">{t('audOwners')}</option>
                <option value="staff">{t('audStaff')}</option>
              </select>
            </Field>
            <Field label={t('activeL')}>
              <div style={{ paddingTop: 10 }}>
                <Toggle label={t('activeL')} checked={annForm.active} onChange={(v) => setAnnForm({ ...annForm, active: v })} />
              </div>
            </Field>
            <Field label={t('startsL')}>
              <input className="input" type="date" value={annForm.startsAt} onChange={(e) => setAnnForm({ ...annForm, startsAt: e.target.value })} />
            </Field>
            <Field label={t('endsL')}>
              <input className="input" type="date" value={annForm.endsAt} onChange={(e) => setAnnForm({ ...annForm, endsAt: e.target.value })} />
            </Field>
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-ghost" onClick={() => setAnnOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn" disabled={busy}>
              {busy ? t('loading') : t('save')}
            </button>
          </div>
        </form>
      </Modal>
    </Shell>
  );
}
