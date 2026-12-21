import { Router } from 'express';
import { getDb } from '../db.js';
import { getDesign, getGeneral } from '../settings.js';
import { effectiveModules } from '../modules.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { AccountingError } from '../accounting.js';
import { audit } from '../audit.js';
import {
  applyRetention,
  backupDir,
  createBackup,
  encryptionConfigured,
  getBackupConfig,
  listBackups,
  recordBackupRun,
  restoreBackup,
  setBackupConfig,
  verifyBackup,
} from '../backup.js';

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


/* --------------------------- Backup & recovery --------------------------- */
// Owner-only: backups expose the whole database, so they sit above the
// panel's shared owner/manager/staff gate.

const ownerOnly = requireRole('owner');

function mapBackupError(err: unknown): never {
  const msg = err instanceof Error ? err.message : 'backup_failed';
  if (msg.startsWith('invalid_backup')) throw new AccountingError('invalid_backup_request', 400);
  if (msg.startsWith('source_integrity')) throw new AccountingError('source_integrity_failed', 500);
  throw new AccountingError('backup_failed', 500);
}

/** Backup history + configuration (owner only). */
ownerRouter.get('/backups', ownerOnly, (req: AuthedRequest, res) => {
  void req;
  const db = getDb();
  res.json({
    config: getBackupConfig(db),
    dir: backupDir(),
    encryptionConfigured: encryptionConfigured(),
    items: listBackups(),
  });
});

/** Authorized manual backup — runs immediately and records history. */
ownerRouter.post('/backups', ownerOnly, (req: AuthedRequest, res) => {
  const db = getDb();
  try {
    const meta = createBackup(db, 'manual');
    recordBackupRun(meta);
    applyRetention(getBackupConfig(db));
    audit(db, {
      tenantId: req.auth!.tenantId,
      userId: req.auth!.id,
      action: 'backup.created',
      entity: 'backup',
      entityId: null,
      ip: req.ip ?? null,
      details: { file: meta.file, bytes: meta.bytes, encrypted: meta.encrypted },
    });
    res.status(201).json({ ok: true, meta });
  } catch (err) {
    mapBackupError(err);
  }
});

/** Integrity verification: decrypt + quick_check + sha256 comparison. */
ownerRouter.post('/backups/verify', ownerOnly, (req: AuthedRequest, res) => {
  const file = String((req.body as { file?: unknown })?.file ?? '');
  const expected = (req.body as { sha256?: unknown })?.sha256;
  let result;
  try {
    result = verifyBackup(file, typeof expected === 'string' ? expected : undefined);
  } catch (err) {
    mapBackupError(err);
  }
  if (!result.exists) throw new AccountingError('backup_not_found', 404);
  res.json({ result });
});

/**
 * Restore drill: writes `<file>.restored.db` next to the backup and reports
 * integrity + row counts. NEVER touches the live database (guarded in
 * restoreBackup); real recovery is a documented stop-the-server procedure.
 */
ownerRouter.post('/backups/restore', ownerOnly, (req: AuthedRequest, res) => {
  const file = String((req.body as { file?: unknown })?.file ?? '');
  let result;
  try {
    result = restoreBackup(file);
  } catch (err) {
    mapBackupError(err);
  }
  if (!result.ok && result.error === 'not_found') throw new AccountingError('backup_not_found', 404);
  if (!result.ok && result.error === 'refuses_live_database') {
    throw new AccountingError('refuses_live_database', 400);
  }
  audit(getDb(), {
    tenantId: req.auth!.tenantId,
    userId: req.auth!.id,
    action: 'backup.restore_drill',
    entity: 'backup',
    entityId: null,
    ip: req.ip ?? null,
    details: { file, ok: result.ok },
  });
  res.json({ result });
});

/** Update backup schedule/retention (owner only). */
ownerRouter.put('/backups/config', ownerOnly, (req: AuthedRequest, res) => {
  const db = getDb();
  try {
    const config = setBackupConfig(db, req.body);
    audit(db, {
      tenantId: req.auth!.tenantId,
      userId: req.auth!.id,
      action: 'backup.config_updated',
      entity: 'backup',
      entityId: null,
      ip: req.ip ?? null,
      details: config as unknown as Record<string, unknown>,
    });
    res.json({ config });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.startsWith('invalid_backup')) throw new AccountingError('invalid_backup_request', 400);
    throw err;
  }
});
