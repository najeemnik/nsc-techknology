import { useState } from 'react';
import { api, type Business, type EffectiveModule, type ModuleGrant, type RegistryModule } from '../api';
import { ErrorState, Shell, Spinner } from '../components/ui';
import { formatDate } from '../i18n';
import { AlertBanner, Field, office4Nav, Section, Toggle, useLoad, type Office4PageProps } from './office4Shared';

type Scope = 'tenant' | 'role' | 'user';

export function Office4Modules(props: Office4PageProps) {
  const { t, lang, path, onNavigate, logoSrc } = props;
  const [tenantId, setTenantId] = useState('');
  const [scope, setScope] = useState<Scope>('tenant');
  const [role, setRole] = useState('owner');
  const [userId, setUserId] = useState('');
  const [msg, setMsg] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);

  const { data: businesses } = useLoad<{ businesses: Business[] }>(() => api.listBusinesses(), []);
  const { data: registry } = useLoad<{ modules: RegistryModule[] }>(() => api.listModules(), []);
  const { data: tenantUsers } = useLoad(
    () => (tenantId ? api.listUsers({ tenantId: Number(tenantId) }) : Promise.resolve({ users: [] })),
    [tenantId],
  );
  const { data: grants, reload: reloadGrants } = useLoad<{ grants: ModuleGrant[] }>(
    () => (tenantId ? api.listGrants(Number(tenantId)) : Promise.resolve({ grants: [] })),
    [tenantId],
  );
  const { data: effective, reload: reloadEffective, error: effError } = useLoad<EffectiveModule[]>(() =>
    tenantId
      ? api
          .moduleEffective(
            Number(tenantId),
            scope === 'role' ? role : undefined,
            scope === 'user' && userId ? Number(userId) : undefined,
          )
          .then((r) => r.modules)
      : Promise.resolve([]),
  [tenantId, scope, role, userId],
  );

  // Grant editor
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<ModuleGrant | null>(null);
  const [gForm, setGForm] = useState({
    moduleCode: '',
    enabled: true,
    locked: false,
    hidden: false,
    readonly: false,
    restrictions: '',
    usageLimit: '',
    expiresAt: '',
  });

  function openEditor(grant: ModuleGrant | null, moduleCode?: string) {
    setEditing(grant);
    setGForm({
      moduleCode: grant?.moduleCode ?? moduleCode ?? '',
      enabled: grant?.enabled ?? true,
      locked: grant?.locked ?? false,
      hidden: grant?.hidden ?? false,
      readonly: grant?.readonly ?? false,
      restrictions: grant?.restrictions ? JSON.stringify(grant.restrictions) : '',
      usageLimit: grant?.usageLimit != null ? String(grant.usageLimit) : '',
      expiresAt: grant?.expiresAt ? grant.expiresAt.slice(0, 10) : '',
    });
    setMsg(null);
    setEditorOpen(true);
  }

  async function saveGrant(e: React.FormEvent) {
    e.preventDefault();
    if (!tenantId || !gForm.moduleCode) return;
    let restrictions: Record<string, unknown> | null = null;
    if (gForm.restrictions.trim()) {
      try {
        const parsed = JSON.parse(gForm.restrictions);
        if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad');
        restrictions = parsed;
      } catch {
        setMsg({ kind: 'error', text: t('restrictionsL') });
        return;
      }
    }
    setMsg(null);
    try {
      await api.saveGrant({
        tenantId: Number(tenantId),
        moduleCode: gForm.moduleCode,
        scope,
        ...(scope === 'role' ? { role } : {}),
        ...(scope === 'user' && userId ? { userId: Number(userId) } : {}),
        enabled: gForm.enabled,
        locked: gForm.locked,
        hidden: gForm.hidden,
        readonly: gForm.readonly,
        restrictions,
        usageLimit: gForm.usageLimit ? Number(gForm.usageLimit) : null,
        expiresAt: gForm.expiresAt ? new Date(gForm.expiresAt).toISOString() : null,
      });
      setEditorOpen(false);
      setMsg({ kind: 'success', text: t('grantSaved') });
      reloadGrants();
      reloadEffective();
    } catch (err) {
      const e = err as { code?: string; details?: { missing?: string[] } };
      if (e.code === 'missing_dependencies') {
        setMsg({ kind: 'error', text: `${t('depsL')}: ${(e.details?.missing ?? []).join(', ')}` });
      } else {
        setMsg({ kind: 'error', text: t('unexpectedError') });
      }
    }
  }

  async function removeGrant(id: number) {
    try {
      await api.deleteGrant(id);
      setMsg({ kind: 'success', text: t('grantRemoved') });
      reloadGrants();
      reloadEffective();
    } catch {
      setMsg({ kind: 'error', text: t('unexpectedError') });
    }
  }

  const nav = office4Nav(path, onNavigate, t);
  const targetUsers = tenantUsers?.users ?? [];

  return (
    <Shell title={t('navModules')} nav={nav} {...props}>
      <Section title={t('moduleCenter')}>
        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
          <select className="select" value={tenantId} onChange={(e) => setTenantId(e.target.value)}>
            <option value="">{t('pickBusiness')}</option>
            {businesses?.businesses.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <select className="select" value={scope} onChange={(e) => setScope(e.target.value as Scope)} disabled={!tenantId}>
            <option value="tenant">{t('scopeTenant')}</option>
            <option value="role">{t('scopeRole')}</option>
            <option value="user">{t('scopeUser')}</option>
          </select>
          {scope === 'role' && (
            <select className="select" value={role} onChange={(e) => setRole(e.target.value)} disabled={!tenantId}>
              <option value="owner">{t('roleOwner')}</option>
              <option value="manager">{t('roleManager')}</option>
              <option value="staff">{t('roleStaff')}</option>
            </select>
          )}
          {scope === 'user' && (
            <select className="select" value={userId} onChange={(e) => setUserId(e.target.value)} disabled={!tenantId}>
              <option value="">{t('targetL')}</option>
              {targetUsers.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.email}
                </option>
              ))}
            </select>
          )}
          <button
            className="btn"
            disabled={!tenantId || (scope === 'user' && !userId)}
            onClick={() => openEditor(null)}
          >
            + {t('saveGrant')}
          </button>
        </div>
        {msg && <AlertBanner kind={msg.kind}>{msg.text}</AlertBanner>}

        {!tenantId && <p style={{ color: 'var(--text-muted)' }}>{t('pickBusiness')}</p>}
        {tenantId && effError && <ErrorState message={t('unexpectedError')} onRetry={reloadEffective} />}
        {tenantId && !effective && !effError && <Spinner label={t('loading')} />}

        {tenantId && effective && (
          <>
            <h3 style={{ fontSize: '0.95rem', marginTop: 0 }}>{t('effectiveState')}</h3>
            <div className="table-wrap" style={{ marginBottom: '1.25rem' }}>
              <table>
                <thead>
                  <tr>
                    <th>{t('registry')}</th>
                    <th>{t('status')}</th>
                    <th>{t('enabledL')}</th>
                    <th>{t('lockedL')}</th>
                    <th>{t('hiddenL')}</th>
                    <th>{t('readonlyL')}</th>
                    <th>{t('expiresL')}</th>
                  </tr>
                </thead>
                <tbody>
                  {effective.map((m) => (
                    <tr key={m.code}>
                      <td>
                        <strong>{m.name}</strong>
                        <br />
                        <small style={{ color: 'var(--text-muted)' }}>{m.category}</small>
                      </td>
                      <td>
                        <span className={`badge ${m.available ? 'badge-ok' : ''}`}>
                          {m.available ? t('availableBadge') : t('unavailable')}
                        </span>
                      </td>
                      <td>
                        <span className={`badge ${m.enabled && m.available ? 'badge-ok' : ''}`}>
                          {m.enabled ? t('enabledL') : m.reason === 'expired' ? t('expiresL') : t('disabledL')}
                        </span>
                      </td>
                      <td>{m.locked ? '🔒' : '—'}</td>
                      <td>{m.hidden ? '👁' : '—'}</td>
                      <td>{m.readonly ? '✏️' : '—'}</td>
                      <td>{m.expiresAt ? formatDate(lang, m.expiresAt) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h3 style={{ fontSize: '0.95rem' }}>{t('grantsL')}</h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t('registry')}</th>
                    <th>{t('scopeL')}</th>
                    <th>{t('targetL')}</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {(grants?.grants ?? []).map((g) => (
                    <tr key={g.id}>
                      <td>{g.moduleCode}</td>
                      <td>
                        {g.scope === 'tenant' ? t('scopeTenant') : g.scope === 'role' ? t('scopeRole') : t('scopeUser')}
                      </td>
                      <td>{g.scope === 'role' ? g.role : g.scope === 'user' ? g.userEmail ?? String(g.userId) : '—'}</td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                          <button className="btn btn-ghost" style={{ padding: '0.3rem 0.7rem' }} onClick={() => openEditor(g)}>
                            {t('editL')}
                          </button>
                          <button className="btn btn-ghost" style={{ padding: '0.3rem 0.7rem' }} onClick={() => removeGrant(g.id)}>
                            {t('removeGrant')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {(grants?.grants ?? []).length === 0 && (
                    <tr>
                      <td colSpan={4} style={{ color: 'var(--text-muted)', textAlign: 'center' }}>
                        {t('noGrants')}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Section>

      <Section title={t('registry')}>
        {!registry && <Spinner label={t('loading')} />}
        {registry && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('registry')}</th>
                  <th>{t('status')}</th>
                  <th>{t('depsL')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {registry.modules.map((m) => (
                  <tr key={m.code}>
                    <td>
                      <strong>{m.name}</strong>
                      <br />
                      <small style={{ color: 'var(--text-muted)' }}>{m.description}</small>
                    </td>
                    <td>
                      <span className={`badge ${m.availability === 'available' ? 'badge-ok' : ''}`}>
                        {m.availability === 'available' ? t('availableBadge') : t('unavailable')}
                      </span>
                    </td>
                    <td>{m.dependencies.length ? m.dependencies.join(', ') : '—'}</td>
                    <td style={{ textAlign: 'end' }}>
                      <button
                        className="btn btn-ghost"
                        style={{ padding: '0.3rem 0.7rem' }}
                        disabled={!tenantId}
                        onClick={() => openEditor(null, m.code)}
                      >
                        {t('saveGrant')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {editorOpen && (
        <div className="modal-overlay" onClick={() => setEditorOpen(false)}>
          <div className="modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>{t('saveGrant')}</h2>
              <button className="icon-btn" aria-label="Close" onClick={() => setEditorOpen(false)}>
                ×
              </button>
            </div>
            <div className="modal-body">
              <form onSubmit={saveGrant}>
                <Field label={t('registry')}>
                  <select
                    className="select"
                    value={gForm.moduleCode}
                    onChange={(e) => setGForm({ ...gForm, moduleCode: e.target.value })}
                    required
                    disabled={editing !== null}
                  >
                    <option value="">—</option>
                    {registry?.modules.map((m) => (
                      <option key={m.code} value={m.code}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '0.75rem' }}>
                  <Toggle label={t('enabledL')} checked={gForm.enabled} onChange={(v) => setGForm({ ...gForm, enabled: v })} />
                  <Toggle label={t('lockedL')} checked={gForm.locked} onChange={(v) => setGForm({ ...gForm, locked: v })} />
                  <Toggle label={t('hiddenL')} checked={gForm.hidden} onChange={(v) => setGForm({ ...gForm, hidden: v })} />
                  <Toggle label={t('readonlyL')} checked={gForm.readonly} onChange={(v) => setGForm({ ...gForm, readonly: v })} />
                </div>
                <Field label={t('restrictionsL')}>
                  <input
                    className="input"
                    placeholder={t('restrictionsPlaceholder')}
                    value={gForm.restrictions}
                    onChange={(e) => setGForm({ ...gForm, restrictions: e.target.value })}
                  />
                </Field>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  <Field label={t('usageLimitL')}>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      value={gForm.usageLimit}
                      onChange={(e) => setGForm({ ...gForm, usageLimit: e.target.value })}
                      placeholder="∞"
                    />
                  </Field>
                  <Field label={t('expiresL')}>
                    <input
                      className="input"
                      type="date"
                      value={gForm.expiresAt}
                      onChange={(e) => setGForm({ ...gForm, expiresAt: e.target.value })}
                    />
                  </Field>
                </div>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button type="button" className="btn btn-ghost" onClick={() => setEditorOpen(false)}>
                    {t('cancel')}
                  </button>
                  <button type="submit" className="btn">
                    {t('saveGrant')}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}
