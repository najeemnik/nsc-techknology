import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';

export const office4Router = Router();

// Every Office 4 route: valid session + platform_admin role. Business users get 403.
office4Router.use(requireAuth, requireRole('platform_admin'));

office4Router.get('/overview', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenants = db.prepare('SELECT COUNT(*) AS n FROM tenants').get() as { n: number };
  const activeTenants = db
    .prepare(`SELECT COUNT(*) AS n FROM tenants WHERE status = 'active'`)
    .get() as { n: number };
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
  const activeSessions = db
    .prepare(
      `SELECT COUNT(*) AS n FROM sessions
       WHERE revoked_at IS NULL AND expires_at > datetime('now')`,
    )
    .get() as { n: number };
  const tenantList = db
    .prepare(
      `SELECT t.id, t.name, t.slug, t.status, t.created_at,
              COUNT(u.id) AS user_count
       FROM tenants t LEFT JOIN users u ON u.tenant_id = t.id
       GROUP BY t.id ORDER BY t.created_at DESC LIMIT 50`,
    )
    .all() as Record<string, unknown>[];
  res.json({
    stats: {
      tenants: tenants.n,
      activeTenants: activeTenants.n,
      users: users.n,
      activeSessions: activeSessions.n,
    },
    tenants: tenantList,
  });
});
