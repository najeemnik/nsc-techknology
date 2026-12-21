import { createHash } from 'node:crypto';
import { type Db } from './db.js';
import { getAutomation, type AutomationConfig } from './automation.js';

/**
 * Notification engine: persistent in-app feed with strict duplicate
 * prevention (unique dedupe_key), optional Web Push (when VAPID is
 * configured) and optional authorized HTTP delivery channels (email/SMS/
 * WhatsApp) that only fire with a valid configuration.
 */

export type NotificationSeverity = 'info' | 'warning' | 'critical';

export interface CreateNotificationInput {
  tenantId: number | null;
  userId?: number | null; // null = tenant broadcast
  category: string;
  severity?: NotificationSeverity;
  title: string;
  body?: string;
  data?: Record<string, unknown>;
  dedupeKey: string;
}

export interface NotificationRow {
  id: number;
  tenantId: number | null;
  userId: number | null;
  category: string;
  severity: NotificationSeverity;
  title: string;
  body: string;
  data: Record<string, unknown>;
  read: boolean;
  createdAt: string;
}

export interface DeliveryStatus {
  inApp: 'sent' | 'duplicate';
  push: 'sent' | 'skipped' | 'failed';
  email: 'sent' | 'skipped' | 'failed';
  sms: 'sent' | 'skipped' | 'failed';
  whatsapp: 'sent' | 'skipped' | 'failed';
}

/**
 * Persist a notification. Duplicate prevention: INSERT OR IGNORE on the
 * globally-unique dedupe_key — repeated scheduler runs are no-ops.
 * Returns `created` (false when the dedupe key already exists).
 */
export function createNotification(db: Db, input: CreateNotificationInput): { created: boolean; id: number | null } {
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO notifications
         (tenant_id, user_id, category, severity, title, body, data, dedupe_key)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(
      input.tenantId,
      input.userId ?? null,
      input.category,
      input.severity ?? 'info',
      input.title,
      input.body ?? '',
      JSON.stringify(input.data ?? {}),
      input.dedupeKey,
    );
  if (Number(info.changes) === 0) return { created: false, id: null };
  return { created: true, id: Number(info.lastInsertRowid) };
}

function rowToNotification(r: Record<string, unknown>): NotificationRow {
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(String(r.data ?? '{}')) as Record<string, unknown>;
  } catch {
    data = {};
  }
  return {
    id: Number(r.id),
    tenantId: (r.tenant_id as number | null) ?? null,
    userId: (r.user_id as number | null) ?? null,
    category: String(r.category),
    severity: r.severity as NotificationSeverity,
    title: String(r.title),
    body: String(r.body),
    data,
    read: r.read_at != null,
    createdAt: String(r.created_at),
  };
}

/** Tenant + user scoped feed (privacy: never cross-tenant, never cross-user for private rows). */
export function listNotifications(
  db: Db,
  tenantId: number,
  userId: number,
  opts: { unreadOnly?: boolean; limit?: number } = {},
): { notifications: NotificationRow[]; unread: number } {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const rows = db
    .prepare(
      `SELECT * FROM notifications
        WHERE (tenant_id = ? OR tenant_id IS NULL)
          AND (user_id IS NULL OR user_id = ?)
          ${opts.unreadOnly ? 'AND read_at IS NULL' : ''}
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
    )
    .all(tenantId, userId, limit) as unknown as Record<string, unknown>[];
  const unread = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM notifications
          WHERE (tenant_id = ? OR tenant_id IS NULL)
            AND (user_id IS NULL OR user_id = ?)
            AND read_at IS NULL`,
      )
      .get(tenantId, userId) as { n: number }
  ).n;
  return { notifications: rows.map(rowToNotification), unread };
}

export function markRead(db: Db, tenantId: number, userId: number, id: number): boolean {
  const info = db
    .prepare(
      `UPDATE notifications SET read_at = datetime('now')
        WHERE id = ? AND (tenant_id = ? OR tenant_id IS NULL)
          AND (user_id IS NULL OR user_id = ?) AND read_at IS NULL`,
    )
    .run(id, tenantId, userId);
  return info.changes > 0;
}

export function markAllRead(db: Db, tenantId: number, userId: number): number {
  const info = db
    .prepare(
      `UPDATE notifications SET read_at = datetime('now')
        WHERE (tenant_id = ? OR tenant_id IS NULL)
          AND (user_id IS NULL OR user_id = ?) AND read_at IS NULL`,
    )
    .run(tenantId, userId);
  return Number(info.changes);
}

/* --------------------------- Push subscriptions -------------------------- */

export function savePushSubscription(
  db: Db,
  tenantId: number,
  userId: number,
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
): void {
  db.prepare(
    `INSERT INTO push_subscriptions (tenant_id, user_id, endpoint, p256dh, auth)
     VALUES (?,?,?,?,?)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, user_id = excluded.user_id`,
  ).run(tenantId, userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth);
}

export function removePushSubscription(db: Db, userId: number, endpoint: string): boolean {
  const info = db
    .prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?')
    .run(userId, endpoint);
  return info.changes > 0;
}

/* -------------------------------- Channels ------------------------------ */

async function pushToSubscriptions(
  db: Db,
  tenantId: number | null,
  userId: number | null,
  payload: { title: string; body: string; url?: string },
): Promise<'sent' | 'skipped' | 'failed'> {
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return 'skipped'; // push "where supported" — needs VAPID config
  if (!tenantId) return 'skipped';
  const subs = db
    .prepare(
      userId != null
        ? 'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE tenant_id = ? AND user_id = ?'
        : 'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE tenant_id = ?',
    )
    .all(...(userId != null ? [tenantId, userId] : [tenantId])) as unknown as {
    endpoint: string;
    p256dh: string;
    auth: string;
  }[];
  if (subs.length === 0) return 'skipped';
  try {
    const webpush = (await import('web-push')).default;
    webpush.setVapidDetails('mailto:admin@niksmartcount.local', pub, priv);
    const results = await Promise.allSettled(
      subs.map((s) =>
        webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
        ),
      ),
    );
    return results.some((r) => r.status === 'fulfilled') ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}

async function httpChannel(
  cfg: { enabled: boolean; providerUrl: string; apiKey: string; from: string },
  payload: { title: string; body: string; to?: string },
): Promise<'sent' | 'skipped' | 'failed'> {
  if (!cfg.enabled) return 'skipped';
  if (!cfg.providerUrl || !cfg.apiKey || !cfg.from) return 'failed';
  try {
    const res = await fetch(cfg.providerUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({ from: cfg.from, subject: payload.title, message: payload.body, ...payload }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}

/**
 * Deliver a notification: always persists in-app first, then best-effort
 * push + configured authorized channels. Channel statuses are returned for
 * tests/observability; channel failures never fail the in-app record.
 */
export async function notify(
  db: Db,
  input: CreateNotificationInput,
  cfg?: AutomationConfig,
): Promise<{ created: boolean; id: number | null; delivery: DeliveryStatus }> {
  const { created, id } = createNotification(db, input);
  const delivery: DeliveryStatus = {
    inApp: created ? 'sent' : 'duplicate',
    push: 'skipped',
    email: 'skipped',
    sms: 'skipped',
    whatsapp: 'skipped',
  };
  if (!created) return { created, id, delivery }; // duplicate → no re-delivery
  const automation = cfg ?? getAutomation(db, input.tenantId ?? 0);
  const payload = { title: input.title, body: input.body ?? '' };
  if (input.tenantId != null) {
    delivery.push = await pushToSubscriptions(db, input.tenantId, input.userId ?? null, payload);
    delivery.email = await httpChannel(automation.channels.email, payload);
    delivery.sms = await httpChannel(automation.channels.sms, payload);
    delivery.whatsapp = await httpChannel(automation.channels.whatsapp, payload);
  }
  return { created, id, delivery };
}

/** Hash used for sync conflict detection (sha256 of canonical payload). */
export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex');
}
