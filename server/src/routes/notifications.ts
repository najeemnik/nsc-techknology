import { Router } from 'express';
import { getDb, withTransaction } from '../db.js';
import { requireAuth, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import {
  listNotifications,
  markAllRead,
  markRead,
  removePushSubscription,
  savePushSubscription,
} from '../notifications.js';
import { AccountingError } from '../accounting.js';

export const notificationsRouter = Router();

function tenantIdOf(req: AuthedRequest): number {
  const t = req.auth?.tenantId;
  if (t == null) throw new AccountingError('tenant_required', 403);
  return t;
}

notificationsRouter.use(requireAuth, requireModule('notifications'));

notificationsRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const unreadOnly = req.query.unread === '1' || req.query.unread === 'true';
  const limit = req.query.limit ? Number(req.query.limit) : 50;
  const out = listNotifications(db, tenantIdOf(req), req.auth!.id, { unreadOnly, limit });
  res.json(out);
});

notificationsRouter.post('/:id/read', (req: AuthedRequest, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new AccountingError('invalid_id', 400);
  const ok = markRead(db, tenantIdOf(req), req.auth!.id, id);
  if (!ok) throw new AccountingError('notification_not_found', 404);
  res.json({ ok: true });
});

notificationsRouter.post('/read-all', (req: AuthedRequest, res) => {
  const db = getDb();
  const count = markAllRead(db, tenantIdOf(req), req.auth!.id);
  res.json({ ok: true, count });
});

/** VAPID public key for Web Push (null → push not configured). */
notificationsRouter.get('/vapid', (req, res) => {
  void req;
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY ?? null });
});

/* --------------------------- Push subscriptions -------------------------- */

notificationsRouter.post('/push', (req: AuthedRequest, res) => {
  const body = req.body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | undefined;
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : null;
  const p256dh = typeof body?.keys?.p256dh === 'string' ? body.keys.p256dh : null;
  const auth = typeof body?.keys?.auth === 'string' ? body.keys.auth : null;
  if (
    endpoint === null ||
    endpoint.length > 2048 ||
    !/^https?:\/\/.+/.test(endpoint) ||
    p256dh === null ||
    p256dh.length < 1 ||
    p256dh.length > 512 ||
    auth === null ||
    auth.length < 1 ||
    auth.length > 256
  ) {
    throw new AccountingError('invalid_subscription', 400);
  }
  withTransaction((c) => {
    savePushSubscription(c, tenantIdOf(req), req.auth!.id, { endpoint, keys: { p256dh, auth } });
  });
  res.json({ ok: true });
});

notificationsRouter.delete('/push', (req: AuthedRequest, res) => {
  const endpoint = String((req.body as { endpoint?: unknown } | undefined)?.endpoint ?? '');
  if (!endpoint) throw new AccountingError('invalid_endpoint', 400);
  const removed = removePushSubscription(getDb(), req.auth!.id, endpoint);
  res.json({ ok: true, removed });
});
