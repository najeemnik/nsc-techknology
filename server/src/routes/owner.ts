import { Router } from 'express';
import { getDb } from '../db.js';
import { getDesign, getGeneral } from '../settings.js';
import { effectiveModules } from '../modules.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';

export const ownerRouter = Router();

// Business panel: any authenticated business role, strictly scoped to their own tenant.
ownerRouter.use(requireAuth, requireRole('owner', 'manager', 'staff'));

ownerRouter.get('/overview', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = req.auth!.tenantId;
  const tenant = db
    .prepare('SELECT id, name, slug, status, created_at FROM tenants WHERE id = ?')
    .get(tenantId) as Record<string, unknown> | undefined;
  const userCount = db.prepare('SELECT COUNT(*) AS n FROM users WHERE tenant_id = ?').get(tenantId) as {
    n: number;
  };
  const mySessions = db
    .prepare(
      `SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE u.tenant_id = ? AND s.revoked_at IS NULL AND s.expires_at > datetime('now')`,
    )
    .get(tenantId) as { n: number };
  res.json({
    tenant,
    stats: { users: userCount.n, activeSessions: mySessions.n },
  });
});

/** Design (global + this tenant's business logo) and general settings for the panel. */
ownerRouter.get('/design', (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({
    design: getDesign(db, req.auth!.tenantId),
    general: getGeneral(db),
  });
});

/** Effective module access for the current user — backend-enforced state. */
ownerRouter.get('/modules', (req: AuthedRequest, res) => {
  const db = getDb();
  const auth = req.auth!;
  res.json({ modules: effectiveModules(db, auth.tenantId!, auth.role, auth.id) });
});
