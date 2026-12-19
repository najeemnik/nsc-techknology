import { Router } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import { ensureAccountingDefaults } from '../accounting.js';
import { ensureInventoryDefaults } from '../inventory.js';
import { hashPassword, generateTempPassword, validatePasswordStrength, verifyPassword } from '../password.js';
import { revokeAllUserSessions, revokeTenantSessions, type Role } from '../auth.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';

export const office4BusinessesRouter = Router();
office4BusinessesRouter.use(requireAuth, requireRole('platform_admin'));

const BUSINESS_ROLES: Role[] = ['owner', 'manager', 'staff'];

function publicUser(u: Record<string, unknown>) {
  return {
    id: u.id,
    tenantId: u.tenant_id,
    email: u.email,
    role: u.role,
    status: u.status,
    expiresAt: u.expires_at ?? null,
    createdAt: u.created_at,
  };
}

function publicBusiness(t: Record<string, unknown>) {
  return {
    id: t.id,
    name: t.name,
    slug: t.slug,
    status: t.status,
    userLimit: t.user_limit,
    branchLimit: t.branch_limit,
    createdAt: t.created_at,
  };
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function generateSlug(base: string): string {
  const db = getDb();
  let candidate = base || 'business';
  let n = 1;
  while (db.prepare('SELECT id FROM tenants WHERE slug = ?').get(candidate)) {
    candidate = `${base}-${n++}`;
  }
  return candidate;
}

/** ---- List businesses ---- */
office4BusinessesRouter.get('/businesses', (req: AuthedRequest, res) => {
  const db = getDb();
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const rows = db
    .prepare(
      `SELECT t.*,
              (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id AND u.role = 'owner') AS owner_count,
              (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id) AS user_count
       FROM tenants t
       WHERE (? = '' OR t.name LIKE ? OR t.slug LIKE ?)
       ORDER BY t.created_at DESC
       LIMIT 200`,
    )
    .all(q, `%${q}%`, `%${q}%`) as Record<string, unknown>[];
  res.json({
    businesses: rows.map((t) => ({
      ...publicBusiness(t),
      ownerCount: t.owner_count,
      userCount: t.user_count,
    })),
  });
});

/** ---- Create business + owner account (one transaction) ---- */
office4BusinessesRouter.post('/businesses', (req: AuthedRequest, res) => {
  const { name, slug, ownerEmail, ownerPassword, userLimit, branchLimit } = req.body ?? {};
  if (typeof name !== 'string' || !name.trim() || name.length > 120) {
    res.status(400).json({ error: 'invalid_name' });
    return;
  }
  if (typeof ownerEmail !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ownerEmail)) {
    res.status(400).json({ error: 'invalid_email' });
    return;
  }
  const email = ownerEmail.trim().toLowerCase();
  if (slug !== undefined && (typeof slug !== 'string' || !/^[a-z0-9-]{2,40}$/.test(slug))) {
    res.status(400).json({ error: 'invalid_slug' });
    return;
  }
  if (userLimit !== undefined && (!Number.isInteger(userLimit) || userLimit < 1 || userLimit > 10_000)) {
    res.status(400).json({ error: 'invalid_user_limit' });
    return;
  }
  if (branchLimit !== undefined && (!Number.isInteger(branchLimit) || branchLimit < 0 || branchLimit > 1_000)) {
    res.status(400).json({ error: 'invalid_branch_limit' });
    return;
  }
  let password: string | null = null;
  if (ownerPassword !== undefined && ownerPassword !== null) {
    if (typeof ownerPassword !== 'string') {
      res.status(400).json({ error: 'invalid_password' });
      return;
    }
    const weak = validatePasswordStrength(ownerPassword);
    if (weak) {
      res.status(400).json({ error: 'weak_password', message: weak });
      return;
    }
  } else {
    password = generateTempPassword();
  }
  const db = getDb();
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    res.status(409).json({ error: 'email_taken' });
    return;
  }
  const finalSlug = slug ? (db.prepare('SELECT id FROM tenants WHERE slug = ?').get(slug) ? null : slug) : generateSlug(slugify(name));
  if (!finalSlug) {
    res.status(409).json({ error: 'slug_taken' });
    return;
  }

  const result = withTransaction((c) => {
    const info = c
      .prepare(
        `INSERT INTO tenants (name, slug, user_limit, branch_limit) VALUES (?, ?, ?, ?)`,
      )
      .run(name.trim(), finalSlug, userLimit ?? 5, branchLimit ?? 1);
    const tenantId = Number(info.lastInsertRowid);
    const finalPassword = password ?? ownerPassword;
    c.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, ?, ?, 'owner')`,
    ).run(tenantId, email, hashPassword(finalPassword!));
    audit(c, {
      tenantId,
      userId: req.auth!.id,
      action: 'office4.business_created',
      entity: 'tenant',
      entityId: tenantId,
      ip: clientIp(req),
      details: { name: name.trim(), slug: finalSlug, ownerEmail: email },
    });
    // Phase 3: every new business gets its accounting defaults (chart, register, periods)
    ensureAccountingDefaults(c, tenantId);
    // Phase 4: catalog templates + default warehouse
    ensureInventoryDefaults(c, tenantId);
    const tenant = c.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId) as Record<string, unknown>;
    const owner = c.prepare(`SELECT * FROM users WHERE tenant_id = ? AND role = 'owner'`).get(tenantId) as Record<
      string,
      unknown
    >;
    return { tenant, owner };
  });

  res.status(201).json({
    business: publicBusiness(result.tenant),
    owner: publicUser(result.owner),
    // Shown exactly once — only when generated by the server. Never stored or repeated.
    ...(password ? { oneTimePassword: password } : {}),
  });
});

/** ---- Business detail ---- */
office4BusinessesRouter.get('/businesses/:id', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!tenant) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  const users = db
    .prepare(
      `SELECT id, tenant_id, email, role, status, expires_at, created_at FROM users
       WHERE tenant_id = ? ORDER BY created_at`,
    )
    .all(id) as Record<string, unknown>[];
  res.json({ business: publicBusiness(tenant), users: users.map(publicUser) });
});

/** ---- Update business (name, status, limits) ---- */
office4BusinessesRouter.patch('/businesses/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!tenant) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  const { name, status, userLimit, branchLimit } = req.body ?? {};
  const updates: string[] = [];
  const params: (string | number)[] = [];
  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    updates.push('name = ?');
    params.push(name.trim());
  }
  if (status !== undefined) {
    if (!['active', 'suspended'].includes(status)) {
      res.status(400).json({ error: 'invalid_status' });
      return;
    }
    updates.push('status = ?');
    params.push(status);
  }
  if (userLimit !== undefined) {
    if (!Number.isInteger(userLimit) || userLimit < 1 || userLimit > 10_000) {
      res.status(400).json({ error: 'invalid_user_limit' });
      return;
    }
    updates.push('user_limit = ?');
    params.push(userLimit);
  }
  if (branchLimit !== undefined) {
    if (!Number.isInteger(branchLimit) || branchLimit < 0 || branchLimit > 1_000) {
      res.status(400).json({ error: 'invalid_branch_limit' });
      return;
    }
    updates.push('branch_limit = ?');
    params.push(branchLimit);
  }
  if (!updates.length) {
    res.status(400).json({ error: 'no_changes' });
    return;
  }
  updates.push(`updated_at = datetime('now')`);

  withTransaction((c) => {
    c.prepare(`UPDATE tenants SET ${updates.join(', ')} WHERE id = ?`).run(...params, id);
    if (status === 'suspended') revokeTenantSessions(c, id);
    audit(c, {
      tenantId: id,
      userId: req.auth!.id,
      action: 'office4.business_updated',
      entity: 'tenant',
      entityId: id,
      ip: clientIp(req),
      details: req.body,
    });
  });
  const updated = db.prepare('SELECT * FROM tenants WHERE id = ?').get(id) as Record<string, unknown>;
  res.json({ business: publicBusiness(updated) });
});

/** ---- Add user to business (respects user limit) ---- */
office4BusinessesRouter.post('/businesses/:id/users', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = Number(req.params.id);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId) as Record<string, unknown> | undefined;
  if (!tenant) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  if (tenant.status !== 'active') {
    res.status(403).json({ error: 'tenant_suspended' });
    return;
  }
  const { email, role, password, expiresAt } = req.body ?? {};
  if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    res.status(400).json({ error: 'invalid_email' });
    return;
  }
  const normalized = email.trim().toLowerCase();
  if (typeof role !== 'string' || !BUSINESS_ROLES.includes(role as Role)) {
    res.status(400).json({ error: 'invalid_role' });
    return;
  }
  if (expiresAt !== undefined && expiresAt !== null && Number.isNaN(Date.parse(String(expiresAt)))) {
    res.status(400).json({ error: 'invalid_expiration' });
    return;
  }
  let generated: string | null = null;
  let finalPassword: string;
  if (password !== undefined && password !== null) {
    if (typeof password !== 'string') {
      res.status(400).json({ error: 'invalid_password' });
      return;
    }
    const weak = validatePasswordStrength(password);
    if (weak) {
      res.status(400).json({ error: 'weak_password', message: weak });
      return;
    }
    finalPassword = password;
  } else {
    generated = generateTempPassword();
    finalPassword = generated;
  }
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(normalized)) {
    res.status(409).json({ error: 'email_taken' });
    return;
  }
  const count = db.prepare('SELECT COUNT(*) AS n FROM users WHERE tenant_id = ?').get(tenantId) as { n: number };
  if (count.n >= Number(tenant.user_limit)) {
    res.status(409).json({ error: 'user_limit_reached', limit: tenant.user_limit });
    return;
  }

  const user = withTransaction((c) => {
    c.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role, expires_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(tenantId, normalized, hashPassword(finalPassword), role, expiresAt ?? null);
    const id = Number(
      (c.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id,
    );
    audit(c, {
      tenantId,
      userId: req.auth!.id,
      action: 'office4.user_created',
      entity: 'user',
      entityId: id,
      ip: clientIp(req),
      details: { email: normalized, role },
    });
    return c.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown>;
  });

  res.status(201).json({
    user: publicUser(user),
    ...(generated ? { oneTimePassword: generated } : {}),
  });
});

/** ---- Global user list (admin) — never includes password hashes ---- */
office4BusinessesRouter.get('/users', (req, res) => {
  const db = getDb();
  const tenantId = req.query.tenantId ? Number(req.query.tenantId) : null;
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const rows = db
    .prepare(
      `SELECT u.id, u.tenant_id, u.email, u.role, u.status, u.expires_at, u.created_at, t.name AS tenant_name
       FROM users u LEFT JOIN tenants t ON t.id = u.tenant_id
       WHERE u.role != 'platform_admin'
         AND (? IS NULL OR u.tenant_id = ?)
         AND (? = '' OR u.email LIKE ?)
       ORDER BY u.created_at DESC
       LIMIT 300`,
    )
    .all(tenantId, tenantId, q, `%${q}%`) as Record<string, unknown>[];
  res.json({ users: rows.map((u) => ({ ...publicUser(u), tenantName: u.tenant_name })) });
});

/** ---- Update user (role, status, expiration) ---- */
office4BusinessesRouter.patch('/users/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!user) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  if (user.role === 'platform_admin') {
    res.status(400).json({ error: 'not_allowed' });
    return;
  }
  const { role, status, expiresAt } = req.body ?? {};
  const updates: string[] = [];
  const params: (string | number | null)[] = [];
  if (role !== undefined) {
    if (typeof role !== 'string' || !BUSINESS_ROLES.includes(role as Role)) {
      res.status(400).json({ error: 'invalid_role' });
      return;
    }
    updates.push('role = ?');
    params.push(role);
  }
  if (status !== undefined) {
    if (!['active', 'disabled'].includes(status)) {
      res.status(400).json({ error: 'invalid_status' });
      return;
    }
    updates.push('status = ?');
    params.push(status);
  }
  if (expiresAt !== undefined) {
    if (expiresAt !== null && Number.isNaN(Date.parse(String(expiresAt)))) {
      res.status(400).json({ error: 'invalid_expiration' });
      return;
    }
    updates.push('expires_at = ?');
    params.push(expiresAt);
  }
  if (!updates.length) {
    res.status(400).json({ error: 'no_changes' });
    return;
  }
  updates.push(`updated_at = datetime('now')`);

  withTransaction((c) => {
    c.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params, id);
    const nowDisabled = status === 'disabled';
    const nowExpired =
      expiresAt !== undefined && expiresAt !== null && new Date(String(expiresAt)).getTime() <= Date.now();
    if (nowDisabled || nowExpired) revokeAllUserSessions(c, id);
    audit(c, {
      tenantId: (user.tenant_id as number | null) ?? null,
      userId: req.auth!.id,
      action: 'office4.user_updated',
      entity: 'user',
      entityId: id,
      ip: clientIp(req),
      details: req.body,
    });
  });
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown>;
  res.json({ user: publicUser(updated) });
});

/** ---- Secure password reset: new password generated server-side, shown once ---- */
office4BusinessesRouter.post('/users/:id/reset-password', (req: AuthedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!user) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  if (user.role === 'platform_admin') {
    res.status(400).json({ error: 'not_allowed' });
    return;
  }
  const oneTimePassword = generateTempPassword();
  withTransaction((c) => {
    c.prepare(`UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`).run(
      hashPassword(oneTimePassword),
      id,
    );
    revokeAllUserSessions(c, id);
    audit(c, {
      tenantId: (user.tenant_id as number | null) ?? null,
      userId: req.auth!.id,
      action: 'office4.password_reset',
      entity: 'user',
      entityId: id,
      ip: clientIp(req),
    });
  });
  res.json({
    ok: true,
    oneTimePassword, // shown once; never persisted in plaintext, never returned again
  });
});

/** ---- Revoke all sessions of a user ---- */
office4BusinessesRouter.post('/users/:id/revoke-sessions', (req: AuthedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const user = db.prepare('SELECT id, tenant_id, role FROM users WHERE id = ?').get(id) as
    | { id: number; tenant_id: number | null; role: string }
    | undefined;
  if (!user) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  withTransaction((c) => {
    revokeAllUserSessions(c, id);
    audit(c, {
      tenantId: user.tenant_id,
      userId: req.auth!.id,
      action: 'office4.sessions_revoked',
      entity: 'user',
      entityId: id,
      ip: clientIp(req),
    });
  });
  res.json({ ok: true });
});

/** ---- Login history (attempts + sessions) ---- */
office4BusinessesRouter.get('/users/:id/login-history', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(id) as
    | { id: number; email: string }
    | undefined;
  if (!user) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  const attempts = db
    .prepare(
      `SELECT email, ip, success, created_at FROM login_attempts
       WHERE email = ? ORDER BY created_at DESC LIMIT 100`,
    )
    .all(user.email) as Record<string, unknown>[];
  const sessions = db
    .prepare(
      `SELECT ip, user_agent, created_at, expires_at, revoked_at FROM sessions
       WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`,
    )
    .all(id) as Record<string, unknown>[];
  res.json({ attempts, sessions });
});

/** ---- Office 4 admin changes own password ---- */
office4BusinessesRouter.post('/me/password', (req: AuthedRequest, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    res.status(400).json({ error: 'invalid_request' });
    return;
  }
  const weak = validatePasswordStrength(newPassword);
  if (weak) {
    res.status(400).json({ error: 'weak_password', message: weak });
    return;
  }
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.auth!.id) as
    | { id: number; password_hash: string }
    | undefined;
  if (!user || !verifyPassword(currentPassword, user.password_hash)) {
    res.status(401).json({ error: 'invalid_credentials' });
    return;
  }
  withTransaction((c) => {
    c.prepare(`UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`).run(
      hashPassword(newPassword),
      user.id,
    );
    // Revoke every other session; keep the current one alive.
    c.prepare(
      `UPDATE sessions SET revoked_at = datetime('now')
       WHERE user_id = ? AND id != ? AND revoked_at IS NULL`,
    ).run(user.id, req.auth!.sessionId);
    audit(c, {
      tenantId: null,
      userId: user.id,
      action: 'office4.admin_password_changed',
      ip: clientIp(req),
    });
  });
  res.json({ ok: true });
});
