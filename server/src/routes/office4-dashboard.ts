import { Router } from 'express';
import { statSync } from 'node:fs';
import { getDb } from '../db.js';
import { listModules } from '../modules.js';
import { LOGIN_WINDOW_MINUTES } from '../ratelimit.js';
import { requireAuth, requireRole } from '../middleware.js';

export const office4DashboardRouter = Router();
office4DashboardRouter.use(requireAuth, requireRole('platform_admin'));

type SqlParam = string | number | null;

function last14Days(): string[] {
  const days: string[] = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000);
    days.push(d.toISOString().slice(0, 10));
  }
  return days;
}

function zeroFill(days: string[], rows: Record<string, unknown>[], dateKey: string, valueKeys: string[]) {
  const map = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const day = String(r[dateKey]).slice(0, 10);
    const entry: Record<string, number> = map.get(day) ?? Object.fromEntries(valueKeys.map((k) => [k, 0]));
    for (const k of valueKeys) entry[k] = Number(r[k] ?? 0);
    map.set(day, entry);
  }
  return days.map((day) => ({ date: day, ...(map.get(day) ?? Object.fromEntries(valueKeys.map((k) => [k, 0]))) }));
}

office4DashboardRouter.get('/dashboard', (_req, res) => {
  const db = getDb();
  const one = <T>(sql: string, ...params: SqlParam[]): T => db.prepare(sql).get(...params) as T;
  const all = <T>(sql: string, ...params: SqlParam[]): T[] => db.prepare(sql).all(...params) as unknown as T[];

  const businesses = one<{ total: number; active: number; suspended: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) AS suspended
     FROM tenants`,
  );
  const users = one<{ owners: number; active: number; disabled: number; total: number }>(
    `SELECT SUM(CASE WHEN role = 'owner' THEN 1 ELSE 0 END) AS owners,
            SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END) AS disabled,
            COUNT(*) AS total
     FROM users WHERE tenant_id IS NOT NULL`,
  );
  const modules = listModules(db);
  const grantStats = one<{ enabled: number; disabled: number }>(
    `SELECT SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled,
            SUM(CASE WHEN enabled = 0 THEN 1 ELSE 0 END) AS disabled
     FROM module_grants`,
  );

  const recentActivities = all<Record<string, unknown>>(
    `SELECT a.id, a.action, a.entity, a.entity_id, a.ip, a.created_at, u.email AS actor
     FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
     ORDER BY a.created_at DESC, a.id DESC LIMIT 25`,
  );

  const failed24h = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM login_attempts
     WHERE success = 0 AND created_at >= datetime('now', '-1 day')`,
  );
  const recentFailed = all<Record<string, unknown>>(
    `SELECT email, ip, created_at FROM login_attempts
     WHERE success = 0 ORDER BY created_at DESC, id DESC LIMIT 20`,
  );

  // Security alerts derived from real signals.
  const alerts: { severity: 'high' | 'medium' | 'info'; type: string; message: string; count: number }[] = [];
  const locked = all<{ email: string; n: number }>(
    `SELECT email, COUNT(*) AS n FROM login_attempts
     WHERE success = 0 AND created_at >= datetime('now', ?)
     GROUP BY email HAVING n >= 5`,
    `-${LOGIN_WINDOW_MINUTES} minutes`,
  );
  for (const l of locked) {
    alerts.push({ severity: 'high', type: 'account_locked', message: `Lockout active for ${l.email}`, count: l.n });
  }
  const mfaFailures = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.mfa_failed' AND created_at >= datetime('now', '-1 day')`,
  );
  if (mfaFailures.n > 0) {
    alerts.push({ severity: 'medium', type: 'mfa_failures', message: 'MFA verification failures in last 24h', count: mfaFailures.n });
  }
  const office4Fails = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.login_failed.office4' AND created_at >= datetime('now', '-1 day')`,
  );
  if (office4Fails.n > 0) {
    alerts.push({ severity: 'high', type: 'office4_failures', message: 'Office 4 login failures in last 24h', count: office4Fails.n });
  }
  const suspended = all<{ name: string }>(`SELECT name FROM tenants WHERE status = 'suspended'`);
  for (const t of suspended) {
    alerts.push({ severity: 'info', type: 'tenant_suspended', message: `Business suspended: ${t.name}`, count: 1 });
  }
  const expiredAccounts = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM users WHERE expires_at IS NOT NULL AND expires_at <= datetime('now') AND status = 'active'`,
  );
  if (expiredAccounts.n > 0) {
    alerts.push({ severity: 'medium', type: 'expired_accounts', message: 'Accounts past expiration date still marked active', count: expiredAccounts.n });
  }

  // System health (real process metrics).
  const mem = process.memoryUsage();
  const systemHealth = {
    uptimeSeconds: Math.round(process.uptime()),
    nodeVersion: process.version,
    environment: process.env.NODE_ENV ?? 'development',
    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    checkedAt: new Date().toISOString(),
  };

  // Database health (integrity check + storage info).
  const integrity = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
  const journalMode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
  const pageCount = (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
  const pageSize = (db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
  const migrations = (db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n;
  const tableCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).get() as {
      n: number;
    }
  ).n;
  let sizeBytes: number | null = pageCount * pageSize;
  try {
    const path = process.env.DATABASE_PATH ?? './data/nsc.db';
    if (path === ':memory:') sizeBytes = null;
    else sizeBytes = statSync(path).size;
  } catch {
    sizeBytes = null;
  }
  const databaseHealth = {
    integrity,
    journalMode,
    sizeBytes,
    migrationsApplied: migrations,
    tables: tableCount,
    checkedAt: new Date().toISOString(),
  };

  // Charts from real data.
  const days = last14Days();
  const regRows = all<Record<string, unknown>>(
    `SELECT date(created_at) AS d, COUNT(*) AS count FROM tenants GROUP BY d`,
  );
  const loginRows = all<Record<string, unknown>>(
    `SELECT date(created_at) AS d,
            SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS success,
            SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed
     FROM login_attempts GROUP BY d`,
  );
  const roleRows = all<Record<string, unknown>>(
    `SELECT role, COUNT(*) AS n FROM users WHERE tenant_id IS NOT NULL GROUP BY role`,
  );

  res.json({
    businesses: {
      total: businesses.total ?? 0,
      active: businesses.active ?? 0,
      suspended: businesses.suspended ?? 0,
    },
    users: {
      owners: users.owners ?? 0,
      active: users.active ?? 0,
      disabled: users.disabled ?? 0,
      total: users.total ?? 0,
    },
    modules: {
      total: modules.length,
      available: modules.filter((m) => m.availability === 'available').length,
      unavailable: modules.filter((m) => m.availability === 'unavailable').length,
      grantsEnabled: grantStats.enabled ?? 0,
      grantsDisabled: grantStats.disabled ?? 0,
    },
    recentActivities: recentActivities.map((a) => ({
      id: a.id,
      action: a.action,
      entity: a.entity,
      entityId: a.entity_id,
      ip: a.ip,
      createdAt: a.created_at,
      actor: a.actor ?? 'system',
    })),
    failedLogins24h: failed24h.n,
    recentFailedLogins: recentFailed.map((f) => ({ email: f.email, ip: f.ip, createdAt: f.created_at })),
    securityAlerts: alerts,
    systemHealth,
    databaseHealth,
    charts: {
      registrations14d: zeroFill(days, regRows, 'd', ['count']),
      logins14d: zeroFill(days, loginRows, 'd', ['success', 'failed']),
      usersByRole: roleRows.map((r) => ({ role: r.role, count: Number(r.n) })),
    },
  });
});
