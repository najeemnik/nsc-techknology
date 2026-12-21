import { Router } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import {
  getDesign,
  getGeneral,
  setSetting,
  SettingsError,
  validateDesign,
  validateGeneral,
} from '../settings.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { notify } from '../notifications.js';

export const office4SettingsRouter = Router();

/**
 * Complete announcement delivery: publish a platform announcement to every
 * eligible active user across tenants as a persistent notification. The
 * unique dedupe key guarantees at-most-once delivery per user, including on
 * re-activation (INSERT OR IGNORE skips users already notified).
 */
async function fanOutAnnouncement(
  ann: { id: number; title: string; body: string; audience: string },
): Promise<number> {
  const db = getDb();
  const users = db.prepare(`SELECT id, role FROM users WHERE status = 'active'`).all() as unknown as {
    id: number;
    role: string;
  }[];
  const eligible = users.filter((u) =>
    ann.audience === 'all' ? true : ann.audience === 'owners' ? u.role === 'owner' : u.role !== 'owner',
  );
  let sent = 0;
  for (const u of eligible) {
    const r = await notify(db, {
      tenantId: null, // platform announcement (no tenant scope)
      userId: u.id,
      category: 'announcement',
      severity: 'info',
      title: ann.title,
      body: ann.body,
      data: { announcementId: ann.id, audience: ann.audience },
      dedupeKey: `announcement:${ann.id}:u${u.id}`,
    });
    if (r.created) sent += 1;
  }
  return sent;
}
office4SettingsRouter.use(requireAuth, requireRole('platform_admin'));

/** Read global design + general settings (optionally merged with a tenant's design). */
office4SettingsRouter.get('/settings', (req, res) => {
  const db = getDb();
  const tenantId = req.query.tenantId ? Number(req.query.tenantId) : null;
  if (tenantId !== null && !db.prepare('SELECT id FROM tenants WHERE id = ?').get(tenantId)) {
    res.status(400).json({ error: 'invalid_tenant' });
    return;
  }
  res.json({
    design: getDesign(db),
    general: getGeneral(db),
    ...(tenantId !== null ? { tenantDesign: getDesign(db, tenantId) } : {}),
  });
});

/** Save design (global, or tenant businessLogo when tenantId is provided) and/or general settings. */
office4SettingsRouter.put('/settings', (req: AuthedRequest, res) => {
  const db = getDb();
  const { design, general, tenantId } = req.body ?? {};
  if (design === undefined && general === undefined) {
    res.status(400).json({ error: 'no_changes' });
    return;
  }
  if (tenantId !== undefined && tenantId !== null) {
    if (!Number.isInteger(tenantId) || !db.prepare('SELECT id FROM tenants WHERE id = ?').get(tenantId)) {
      res.status(400).json({ error: 'invalid_tenant' });
      return;
    }
    if (general !== undefined) {
      res.status(400).json({ error: 'tenant_general_not_allowed' });
      return;
    }
  }
  try {
    withTransaction((c) => {
      if (design !== undefined) {
        if (tenantId !== undefined && tenantId !== null) {
          // Tenant scope only customizes the business logo.
          const full = validateDesign(design);
          setSetting(c, 'tenant', tenantId, 'design', { businessLogo: full.businessLogo }, req.auth!.id);
        } else {
          const full = validateDesign(design);
          setSetting(c, 'global', null, 'design', full, req.auth!.id);
        }
      }
      if (general !== undefined) {
        const full = validateGeneral(general);
        setSetting(c, 'global', null, 'general', full, req.auth!.id);
      }
      audit(c, {
        tenantId: tenantId ?? null,
        userId: req.auth!.id,
        action: tenantId ? 'office4.design_updated' : 'office4.settings_updated',
        ip: clientIp(req),
        details: { keys: Object.keys(req.body ?? {}) },
      });
    });
  } catch (e) {
    if (e instanceof SettingsError) {
      res.status(400).json({ error: 'validation_failed', fields: e.fields });
      return;
    }
    throw e;
  }
  res.json({
    design: getDesign(db),
    general: getGeneral(db),
    ...(tenantId !== undefined && tenantId !== null ? { tenantDesign: getDesign(db, tenantId) } : {}),
  });
});

/** ---- Announcements (records + management; delivery arrives in Phase 8) ---- */

function validateAnnouncementInput(body: Record<string, unknown>, partial = false): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  if (!partial || body.title !== undefined) {
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 200) return null;
    out.title = body.title.trim();
  }
  if (!partial || body.body !== undefined) {
    if (typeof body.body !== 'string' || !body.body.trim() || body.body.length > 5000) return null;
    out.body = body.body.trim();
  }
  if (body.audience !== undefined) {
    if (!['all', 'owners', 'staff'].includes(body.audience as string)) return null;
    out.audience = body.audience;
  }
  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') return null;
    out.active = body.active ? 1 : 0;
  }
  for (const key of ['startsAt', 'endsAt'] as const) {
    if (body[key] !== undefined) {
      if (body[key] !== null && Number.isNaN(Date.parse(String(body[key])))) return null;
      out[key] = body[key];
    }
  }
  return out;
}

office4SettingsRouter.get('/announcements', (_req, res) => {
  const rows = getDb()
    .prepare(
      `SELECT a.*, u.email AS creator FROM announcements a LEFT JOIN users u ON u.id = a.created_by
       ORDER BY a.created_at DESC LIMIT 200`,
    )
    .all() as Record<string, unknown>[];
  res.json({
    announcements: rows.map((a) => ({
      id: a.id,
      title: a.title,
      body: a.body,
      audience: a.audience,
      active: a.active === 1,
      startsAt: a.starts_at,
      endsAt: a.ends_at,
      createdAt: a.created_at,
      updatedAt: a.updated_at,
      creator: a.creator,
    })),
  });
});

office4SettingsRouter.post('/announcements', async (req: AuthedRequest, res) => {
  const clean = validateAnnouncementInput(req.body ?? {});
  if (!clean) {
    res.status(400).json({ error: 'invalid_announcement' });
    return;
  }
  const id = withTransaction((c) => {
    const info = c
      .prepare(
        `INSERT INTO announcements (title, body, audience, active, starts_at, ends_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        clean.title as string,
        clean.body as string,
        (clean.audience as string) ?? 'all',
        clean.active === undefined ? 1 : (clean.active as number),
        (clean.startsAt as string | null) ?? null,
        (clean.endsAt as string | null) ?? null,
        req.auth!.id,
      );
    const rowId = Number(info.lastInsertRowid);
    audit(c, {
      userId: req.auth!.id,
      action: 'office4.announcement_created',
      entity: 'announcement',
      entityId: rowId,
      ip: clientIp(req),
      details: { title: clean.title },
    });
    return rowId;
  });
  if ((clean.active ?? 1) === 1) {
    await fanOutAnnouncement({
      id,
      title: clean.title as string,
      body: (clean.body as string) ?? '',
      audience: (clean.audience as string) ?? 'all',
    });
  }
  res.status(201).json({ id });
});

office4SettingsRouter.patch('/announcements/:id', async (req: AuthedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT id FROM announcements WHERE id = ?').get(id);
  if (!existing) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  const clean = validateAnnouncementInput(req.body ?? {}, true);
  if (!clean || Object.keys(clean).length === 0) {
    res.status(400).json({ error: 'invalid_announcement' });
    return;
  }
  const columns: Record<string, string> = {
    title: 'title',
    body: 'body',
    audience: 'audience',
    active: 'active',
    startsAt: 'starts_at',
    endsAt: 'ends_at',
  };
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const [k, col] of Object.entries(columns)) {
    if (clean[k] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(clean[k] as string | number | null);
    }
  }
  sets.push(`updated_at = datetime('now')`);
  withTransaction((c) => {
    c.prepare(`UPDATE announcements SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    audit(c, {
      userId: req.auth!.id,
      action: 'office4.announcement_updated',
      entity: 'announcement',
      entityId: id,
      ip: clientIp(req),
      details: req.body,
    });
  });
  const after = db
    .prepare('SELECT title, body, audience, active FROM announcements WHERE id = ?')
    .get(id) as { title: string; body: string; audience: string; active: number } | undefined;
  if (after && after.active === 1) {
    // delivery on create and on re-activation — dedupe key prevents duplicates
    await fanOutAnnouncement({ id, title: after.title, body: after.body, audience: after.audience });
  }
  res.json({ ok: true });
});

office4SettingsRouter.delete('/announcements/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM announcements WHERE id = ?').get(id)) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  withTransaction((c) => {
    c.prepare('DELETE FROM announcements WHERE id = ?').run(id);
    audit(c, {
      userId: req.auth!.id,
      action: 'office4.announcement_deleted',
      entity: 'announcement',
      entityId: id,
      ip: clientIp(req),
    });
  });
  res.json({ ok: true });
});
