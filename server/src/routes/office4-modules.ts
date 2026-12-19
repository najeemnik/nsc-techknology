import { Router } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import {
  effectiveModule,
  effectiveModules,
  listModules,
  validateEnableDependencies,
  type ModuleScope,
} from '../modules.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';

export const office4ModulesRouter = Router();
office4ModulesRouter.use(requireAuth, requireRole('platform_admin'));

const SCOPES: ModuleScope[] = ['tenant', 'role', 'user'];
const ROLES = ['owner', 'manager', 'staff'];

/** Full registry (planned modules included, marked unavailable — no fake functionality). */
office4ModulesRouter.get('/modules', (_req, res) => {
  const rows = listModules(getDb());
  res.json({
    modules: rows.map((m) => ({
      code: m.code,
      name: m.name,
      category: m.category,
      availability: m.availability,
      dependencies: JSON.parse(m.dependencies) as string[],
      description: m.description,
      sortOrder: m.sort_order,
    })),
  });
});

/** Effective access for a tenant (optionally as a role/user) — what the backend enforces. */
office4ModulesRouter.get('/modules/effective', (req, res) => {
  const db = getDb();
  const tenantId = Number(req.query.tenantId);
  if (!Number.isInteger(tenantId) || !db.prepare('SELECT id FROM tenants WHERE id = ?').get(tenantId)) {
    res.status(400).json({ error: 'invalid_tenant' });
    return;
  }
  const role = typeof req.query.role === 'string' && ROLES.includes(req.query.role) ? req.query.role : null;
  const userId = req.query.userId ? Number(req.query.userId) : null;
  if (userId !== null) {
    const u = db.prepare('SELECT tenant_id FROM users WHERE id = ?').get(userId) as
      | { tenant_id: number | null }
      | undefined;
    if (!u || u.tenant_id !== tenantId) {
      res.status(400).json({ error: 'invalid_user' });
      return;
    }
  }
  res.json({ modules: effectiveModules(db, tenantId, role, userId) });
});

/** List grants for a tenant (all scopes). */
office4ModulesRouter.get('/modules/grants', (req, res) => {
  const db = getDb();
  const tenantId = Number(req.query.tenantId);
  if (!Number.isInteger(tenantId)) {
    res.status(400).json({ error: 'invalid_tenant' });
    return;
  }
  const rows = db
    .prepare(
      `SELECT g.*, u.email AS user_email FROM module_grants g
       LEFT JOIN users u ON u.id = g.user_id
       WHERE g.tenant_id = ? ORDER BY g.module_code, g.scope`,
    )
    .all(tenantId) as Record<string, unknown>[];
  res.json({
    grants: rows.map((g) => ({
      id: g.id,
      moduleCode: g.module_code,
      scope: g.scope,
      role: g.role,
      userId: g.user_id,
      userEmail: g.user_email,
      enabled: g.enabled === null ? null : g.enabled === 1,
      locked: g.locked === null ? null : g.locked === 1,
      hidden: g.hidden === null ? null : g.hidden === 1,
      readonly: g.readonly === null ? null : g.readonly === 1,
      restrictions: g.restrictions ? (JSON.parse(g.restrictions as string) as Record<string, unknown>) : null,
      usageLimit: g.usage_limit,
      expiresAt: g.expires_at,
      updatedAt: g.updated_at,
    })),
  });
});

/** Create/update a grant. Partial flags merge onto the existing record (or defaults). */
office4ModulesRouter.put('/modules/grants', (req: AuthedRequest, res) => {
  const db = getDb();
  const {
    tenantId,
    moduleCode,
    scope,
    role,
    userId,
    enabled,
    locked,
    hidden,
    readonly,
    restrictions,
    usageLimit,
    expiresAt,
  } = req.body ?? {};

  if (!Number.isInteger(tenantId) || !db.prepare('SELECT id FROM tenants WHERE id = ?').get(tenantId)) {
    res.status(400).json({ error: 'invalid_tenant' });
    return;
  }
  if (typeof moduleCode !== 'string' || !db.prepare('SELECT code FROM modules WHERE code = ?').get(moduleCode)) {
    res.status(404).json({ error: 'module_not_found' });
    return;
  }
  if (typeof scope !== 'string' || !SCOPES.includes(scope as ModuleScope)) {
    res.status(400).json({ error: 'invalid_scope' });
    return;
  }
  if (scope === 'role' && (typeof role !== 'string' || !ROLES.includes(role))) {
    res.status(400).json({ error: 'invalid_role' });
    return;
  }
  if (scope === 'user') {
    const u = userId !== undefined && userId !== null ? (db.prepare('SELECT tenant_id FROM users WHERE id = ?').get(userId) as { tenant_id: number | null } | undefined) : undefined;
    if (!u || u.tenant_id !== tenantId) {
      res.status(400).json({ error: 'invalid_user' });
      return;
    }
  }
  for (const [k, v] of Object.entries({ enabled, locked, hidden, readonly })) {
    if (v !== undefined && v !== null && typeof v !== 'boolean') {
      res.status(400).json({ error: `invalid_${k}` });
      return;
    }
  }
  if (restrictions !== undefined && restrictions !== null) {
    if (typeof restrictions !== 'object' || Array.isArray(restrictions)) {
      res.status(400).json({ error: 'invalid_restrictions' });
      return;
    }
  }
  if (usageLimit !== undefined && usageLimit !== null && (!Number.isInteger(usageLimit) || usageLimit < 1)) {
    res.status(400).json({ error: 'invalid_usage_limit' });
    return;
  }
  if (expiresAt !== undefined && expiresAt !== null && Number.isNaN(Date.parse(String(expiresAt)))) {
    res.status(400).json({ error: 'invalid_expiration' });
    return;
  }

  // Dependency validation: enabling requires every dependency enabled for this tenant.
  if (enabled === true) {
    const check = validateEnableDependencies(db, tenantId, moduleCode, true);
    if (!check.ok) {
      res.status(409).json({ error: 'missing_dependencies', missing: check.missing });
      return;
    }
  }

  const existing = db
    .prepare(
      `SELECT * FROM module_grants
       WHERE module_code = ? AND scope = ? AND tenant_id = ? AND COALESCE(role, '') = COALESCE(?, '')
         AND COALESCE(user_id, 0) = COALESCE(?, 0)`,
    )
    .get(moduleCode, scope, tenantId, scope === 'role' ? role : null, scope === 'user' ? userId : null) as
    | Record<string, unknown>
    | undefined;

  const merged = {
    enabled: (enabled === undefined ? (existing?.enabled ?? null) : enabled === null ? null : enabled ? 1 : 0) as number | null,
    locked: (locked === undefined ? (existing?.locked ?? null) : locked === null ? null : locked ? 1 : 0) as number | null,
    hidden: (hidden === undefined ? (existing?.hidden ?? null) : hidden === null ? null : hidden ? 1 : 0) as number | null,
    readonly: (readonly === undefined ? (existing?.readonly ?? null) : readonly === null ? null : readonly ? 1 : 0) as number | null,
    restrictions: (
      restrictions === undefined
        ? (existing?.restrictions ?? null)
        : restrictions === null
          ? null
          : JSON.stringify(restrictions)
    ) as string | null,
    usageLimit: (usageLimit === undefined ? (existing?.usage_limit ?? null) : usageLimit) as number | null,
    expiresAt: (expiresAt === undefined ? (existing?.expires_at ?? null) : expiresAt) as string | null,
  };

  const savedId = withTransaction((c) => {
    let id: number;
    if (existing) {
      c.prepare(
        `UPDATE module_grants SET enabled = ?, locked = ?, hidden = ?, readonly = ?, restrictions = ?,
                usage_limit = ?, expires_at = ?, updated_at = datetime('now'), updated_by = ?
         WHERE id = ?`,
      ).run(
        merged.enabled,
        merged.locked,
        merged.hidden,
        merged.readonly,
        merged.restrictions,
        merged.usageLimit,
        merged.expiresAt,
        req.auth!.id,
        Number(existing.id),
      );
      id = Number(existing.id);
    } else {
      const info = c
        .prepare(
          `INSERT INTO module_grants (module_code, scope, tenant_id, role, user_id, enabled, locked, hidden, readonly, restrictions, usage_limit, expires_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          moduleCode,
          scope,
          tenantId,
          scope === 'role' ? role : null,
          scope === 'user' ? userId : null,
          merged.enabled,
          merged.locked,
          merged.hidden,
          merged.readonly,
          merged.restrictions,
          merged.usageLimit,
          merged.expiresAt,
          req.auth!.id,
        );
      id = Number(info.lastInsertRowid);
    }
    audit(c, {
      tenantId,
      userId: req.auth!.id,
      action: 'office4.module_grant_updated',
      entity: 'module_grant',
      entityId: id,
      ip: clientIp(req),
      details: { moduleCode, scope, role, userId, enabled, locked, hidden, readonly },
    });
    return id;
  });

  const effective = effectiveModule(db, tenantId, scope === 'role' ? role : null, scope === 'user' ? userId : null, moduleCode);
  res.json({ id: savedId, effective });
});

/** Remove a grant (revert to defaults). */
office4ModulesRouter.delete('/modules/grants/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM module_grants WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  withTransaction((c) => {
    c.prepare('DELETE FROM module_grants WHERE id = ?').run(id);
    audit(c, {
      tenantId: row.tenant_id as number,
      userId: req.auth!.id,
      action: 'office4.module_grant_removed',
      entity: 'module_grant',
      entityId: id,
      ip: clientIp(req),
      details: { moduleCode: row.module_code, scope: row.scope },
    });
  });
  res.json({ ok: true });
});

/** Monthly usage counters (for usage-limited modules). */
office4ModulesRouter.get('/modules/usage', (req, res) => {
  const db = getDb();
  const tenantId = Number(req.query.tenantId);
  if (!Number.isInteger(tenantId)) {
    res.status(400).json({ error: 'invalid_tenant' });
    return;
  }
  const rows = db
    .prepare(`SELECT module_code, period, count FROM module_usage WHERE tenant_id = ? ORDER BY period DESC LIMIT 200`)
    .all(tenantId) as Record<string, unknown>[];
  res.json({ usage: rows.map((r) => ({ moduleCode: r.module_code, period: r.period, count: r.count })) });
});
