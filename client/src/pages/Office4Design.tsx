import { useEffect, useState } from 'react';
import { api, type Business, type DesignConfig } from '../api';
import { Shell } from '../components/ui';
import { AlertBanner, Field, office4Nav, Section, useLoad, type Office4PageProps } from './office4Shared';

const defaults: DesignConfig = {
  appLogo: null,
  businessLogo: null,
  loginBackground: null,
  primaryColor: '#2e9e7f',
  secondaryColor: '#f4d14f',
  fontFamily: 'system-ui',
  themeDefault: 'light',
  sidebarStyle: 'primary',
  borderRadius: 20,
  animation: 'full',
  defaultLanguage: 'en',
};

export function Office4Design(props: Office4PageProps) {
  const { t, path, onNavigate, logoSrc } = props;
  const [form, setForm] = useState<DesignConfig>(defaults);
  const [logoTenant, setLogoTenant] = useState('');
  const [msg, setMsg] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const { data: businesses } = useLoad<{ businesses: Business[] }>(() => api.listBusinesses(), []);
  const { data: settings, reload } = useLoad(() => api.office4Settings(), []);
  const { data: tenantSettings, reload: reloadTenant } = useLoad(
    () => (logoTenant ? api.office4Settings(Number(logoTenant)) : Promise.resolve(null)),
    [logoTenant],
  );

  useEffect(() => {
    if (settings) setForm({ ...defaults, ...settings.design });
  }, [settings]);

  function onLogoFile(e: React.ChangeEvent<HTMLInputElement>, key: 'appLogo' | 'businessLogo') {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setMsg({ kind: 'error', text: t('uploadLogo') });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setForm((f) => ({ ...f, [key]: String(reader.result) }));
    reader.readAsDataURL(file);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      // Global design (including app logo); business logo is saved per tenant below.
      const { businessLogo: _omit, ...globalDesign } = form;
      await api.saveOffice4Settings({ design: globalDesign });
      if (logoTenant) {
        await api.saveOffice4Settings({ tenantId: Number(logoTenant), design: { businessLogo: form.businessLogo } });
        reloadTenant();
      }
      reload();
      setMsg({ kind: 'success', text: t('designSaved') });
    } catch (err) {
      const e2 = err as { code?: string; details?: { fields?: Record<string, string> } };
      const fields = e2.details?.fields;
      setMsg({ kind: 'error', text: fields ? Object.keys(fields).join(', ') : t('unexpectedError') });
    } finally {
      setBusy(false);
    }
  }

  const nav = office4Nav(path, onNavigate, t);
  const previewLogo = form.businessLogo || form.appLogo || '/logo-app.png';

  return (
    <Shell title={t('navDesign')} nav={nav} {...props}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '1.1rem' }}>
        <Section title={t('designSettings')}>
          {msg && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}
          <form onSubmit={save}>
            <Field label={t('appLogoL')}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <img src={form.appLogo || '/logo-app.png'} alt="" style={{ width: 44, height: 44, borderRadius: 10, objectFit: 'contain', background: 'var(--surface-2)', padding: 4 }} />
                <label className="btn btn-ghost" style={{ cursor: 'pointer' }}>
                  {t('uploadLogo')}
                  <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => onLogoFile(e, 'appLogo')} />
                </label>
                {form.appLogo && (
                  <button type="button" className="link-btn" onClick={() => setForm({ ...form, appLogo: null })}>
                    {t('removeLogo')}
                  </button>
                )}
              </div>
            </Field>

            <Field label={t('businessLogoFor')}>
              <select className="select" value={logoTenant} onChange={(e) => setLogoTenant(e.target.value)}>
                <option value="">{t('pickBusiness')}</option>
                {businesses?.businesses.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </Field>
            {logoTenant && (
              <Field label={t('businessLogoL')}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <img
                    src={(tenantSettings?.tenantDesign?.businessLogo as string) || form.businessLogo || '/logo-app.png'}
                    alt=""
                    style={{ width: 44, height: 44, borderRadius: 10, objectFit: 'contain', background: 'var(--surface-2)', padding: 4 }}
                  />
                  <label className="btn btn-ghost" style={{ cursor: 'pointer' }}>
                    {t('uploadLogo')}
                    <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => onLogoFile(e, 'businessLogo')} />
                  </label>
                  {form.businessLogo && (
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        setForm({ ...form, businessLogo: null });
                        void api.saveOffice4Settings({ tenantId: Number(logoTenant), design: { businessLogo: null } }).then(reloadTenant);
                      }}
                    >
                      {t('removeLogo')}
                    </button>
                  )}
                </div>
              </Field>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
              <Field label={t('primaryL')}>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input type="color" value={form.primaryColor} onChange={(e) => setForm({ ...form, primaryColor: e.target.value })} style={{ width: 46, height: 42, border: 'none', background: 'none', cursor: 'pointer' }} aria-label={t('primaryL')} />
                  <input className="input" value={form.primaryColor} onChange={(e) => setForm({ ...form, primaryColor: e.target.value })} pattern="#[0-9a-fA-F]{6}" />
                </div>
              </Field>
              <Field label={t('secondaryL')}>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input type="color" value={form.secondaryColor} onChange={(e) => setForm({ ...form, secondaryColor: e.target.value })} style={{ width: 46, height: 42, border: 'none', background: 'none', cursor: 'pointer' }} aria-label={t('secondaryL')} />
                  <input className="input" value={form.secondaryColor} onChange={(e) => setForm({ ...form, secondaryColor: e.target.value })} pattern="#[0-9a-fA-F]{6}" />
                </div>
              </Field>
            </div>

            <Field label={t('loginBgL')}>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="color"
                  value={form.loginBackground ?? '#e7f3ec'}
                  onChange={(e) => setForm({ ...form, loginBackground: e.target.value })}
                  style={{ width: 46, height: 42, border: 'none', background: 'none', cursor: 'pointer' }}
                  aria-label={t('loginBgL')}
                />
                <input className="input" value={form.loginBackground ?? ''} placeholder="#e7f3ec" onChange={(e) => setForm({ ...form, loginBackground: e.target.value || null })} />
              </div>
            </Field>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
              <Field label={t('fontL')}>
                <select className="select" value={form.fontFamily} onChange={(e) => setForm({ ...form, fontFamily: e.target.value })}>
                  <option value="system-ui">System UI</option>
                  <option value="Tahoma">Tahoma</option>
                  <option value="Segoe UI">Segoe UI</option>
                  <option value="Georgia">Georgia</option>
                </select>
              </Field>
              <Field label={t('themeDefaultL')}>
                <select className="select" value={form.themeDefault} onChange={(e) => setForm({ ...form, themeDefault: e.target.value as DesignConfig['themeDefault'] })}>
                  <option value="light">{t('light')}</option>
                  <option value="dark">{t('dark')}</option>
                  <option value="system">{t('themeSystem')}</option>
                </select>
              </Field>
              <Field label={t('sidebarL')}>
                <select className="select" value={form.sidebarStyle} onChange={(e) => setForm({ ...form, sidebarStyle: e.target.value as DesignConfig['sidebarStyle'] })}>
                  <option value="primary">{t('sidebarPrimary')}</option>
                  <option value="dark">{t('sidebarDark')}</option>
                  <option value="light">{t('sidebarLight')}</option>
                </select>
              </Field>
              <Field label={t('motionL')}>
                <select className="select" value={form.animation} onChange={(e) => setForm({ ...form, animation: e.target.value as DesignConfig['animation'] })}>
                  <option value="full">{t('motionFull')}</option>
                  <option value="reduced">{t('motionReduced')}</option>
                </select>
              </Field>
              <Field label={t('langDefaultL')}>
                <select className="select" value={form.defaultLanguage} onChange={(e) => setForm({ ...form, defaultLanguage: e.target.value as DesignConfig['defaultLanguage'] })}>
                  <option value="en">English</option>
                  <option value="fa">دری / فارسی</option>
                  <option value="ps">پښتو</option>
                </select>
              </Field>
              <Field label={`${t('radiusL')}: ${form.borderRadius}px`}>
                <input type="range" min={0} max={28} value={form.borderRadius} onChange={(e) => setForm({ ...form, borderRadius: Number(e.target.value) })} style={{ width: '100%', accentColor: 'var(--primary)' }} />
              </Field>
            </div>

            <button type="submit" className="btn" disabled={busy} style={{ width: '100%' }}>
              {busy ? t('loading') : t('saveDesign')}
            </button>
          </form>
        </Section>

        <Section title={t('livePreview')}>
          <div
            style={{
              background: form.loginBackground || 'var(--bg)',
              borderRadius: 16,
              padding: '1.5rem 1rem',
              display: 'grid',
              placeItems: 'center',
              minHeight: 300,
              fontFamily: form.fontFamily === 'Georgia' ? 'Georgia, serif' : form.fontFamily === 'Tahoma' ? 'Tahoma, sans-serif' : undefined,
            }}
          >
            <div
              style={{
                background: 'var(--surface)',
                borderRadius: form.borderRadius,
                boxShadow: 'var(--shadow)',
                padding: '1.35rem',
                width: '100%',
                maxWidth: 340,
              }}
            >
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12 }}>
                <img src={previewLogo} alt="" style={{ width: 48, height: 48, borderRadius: Math.max(8, form.borderRadius * 0.55), objectFit: 'contain', background: 'var(--surface-2)', padding: 4 }} />
                <div>
                  <div style={{ fontWeight: 800 }}>NiK Smart Count</div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('appNameFa')}</div>
                </div>
              </div>
              <h3 style={{ margin: '0 0 4px', fontSize: '1.15rem' }}>{t('ownerLoginTitle')}</h3>
              <p style={{ margin: '0 0 14px', color: 'var(--text-muted)', fontSize: '0.88rem' }}>{t('previewLoginSubtitle')}</p>
              <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 999, padding: '0.6rem 1rem', color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: 10 }}>
                {t('email')}
              </div>
              <div
                style={{
                  background: form.primaryColor,
                  color: '#fff',
                  borderRadius: 999,
                  padding: '0.65rem 1rem',
                  textAlign: 'center',
                  fontWeight: 700,
                  fontSize: '0.95rem',
                }}
              >
                {t('signIn')}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
                <div style={{ flex: 1, background: form.primaryColor, opacity: 0.15, borderRadius: form.borderRadius * 0.6, height: 54 }} />
                <div style={{ flex: 1, background: form.secondaryColor, opacity: 0.5, borderRadius: form.borderRadius * 0.6, height: 54 }} />
              </div>
              <div style={{ marginTop: 12, fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('previewCardT')}</div>
            </div>
          </div>
        </Section>
      </div>
    </Shell>
  );
}
