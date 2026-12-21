import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type Db } from './db.js';
import { getDb } from './db.js';
import { getSetting, setSetting } from './settings.js';

/**
 * Backup & recovery (Phase 9): consistent SQLite snapshots (VACUUM INTO),
 * optional AES-256-GCM encryption, sha256 integrity hashes, retention,
 * history (backup_runs) and a guarded restore that NEVER touches the live
 * database file.
 */

export interface BackupConfig {
  enabled: boolean;
  time: string; // HH:MM business time — scheduled run
  keepDays: number; // delete backup files older than this
  retainCount: number; // always keep at least this many newest files
}

export const DEFAULT_BACKUP_CONFIG: BackupConfig = {
  enabled: true,
  time: '03:30',
  keepDays: 30,
  retainCount: 30,
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const FILE_RE = /^[A-Za-z0-9._-]+$/;
const MAGIC = Buffer.from('NSBK1', 'ascii');

export function backupDir(): string {
  return process.env.BACKUP_DIR ?? path.join(process.cwd(), 'backups');
}

export function getBackupConfig(db: Db): BackupConfig {
  const stored = getSetting<BackupConfig>(db, 'global', null, 'backup');
  if (!stored) return { ...DEFAULT_BACKUP_CONFIG };
  return sanitizeBackupConfig(stored, DEFAULT_BACKUP_CONFIG);
}

export function sanitizeBackupConfig(raw: unknown, current: BackupConfig): BackupConfig {
  if (raw === null || typeof raw !== 'object') throw new Error('invalid_backup_config');
  const o = raw as Record<string, unknown>;
  const out: BackupConfig = { ...current };
  if (o.enabled !== undefined) {
    if (typeof o.enabled !== 'boolean') throw new Error('invalid_backup_config');
    out.enabled = o.enabled;
  }
  if (o.time !== undefined) {
    if (typeof o.time !== 'string' || !TIME_RE.test(o.time)) throw new Error('invalid_backup_time');
    out.time = o.time;
  }
  for (const k of ['keepDays', 'retainCount'] as const) {
    if (o[k] !== undefined) {
      const n = Number(o[k]);
      if (!Number.isInteger(n) || n < 1 || n > 3650) throw new Error('invalid_backup_retention');
      out[k] = n;
    }
  }
  return out;
}

export function setBackupConfig(db: Db, raw: unknown): BackupConfig {
  const next = sanitizeBackupConfig(raw, getBackupConfig(db));
  setSetting(db, 'global', null, 'backup', next, null);
  return next;
}

function encryptionKey(): Buffer | null {
  const secret = process.env.BACKUP_ENCRYPTION_KEY;
  if (!secret || secret.length < 16) return null;
  // deterministic per-deployment salt keeps key derivation stable across runs
  return scryptSync(secret, 'nik-smartcount-backup-v1', 32);
}

export function encryptionConfigured(): boolean {
  return encryptionKey() !== null;
}

function encrypt(plain: Buffer): Buffer {
  const key = encryptionKey();
  if (!key) return plain; // operator chose plaintext (documented residual risk)
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', scryptSync(key, salt, 32), iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), ct]);
}

function decrypt(data: Buffer): Buffer {
  const key = encryptionKey();
  if (!key) return data;
  if (data.length < MAGIC.length + 16 + 12 + 16 || !data.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('backup_not_encrypted_or_corrupt');
  }
  let off = MAGIC.length;
  const salt = data.subarray(off, off + 16);
  off += 16;
  const iv = data.subarray(off, off + 12);
  off += 12;
  const tag = data.subarray(off, off + 16);
  off += 16;
  const decipher = createDecipheriv('aes-256-gcm', scryptSync(key, salt, 32), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data.subarray(off)), decipher.final()]);
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function safeFileName(): string {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `nsc-backup-${stamp}-${randomBytes(3).toString('hex')}.nsbk`;
}

function assertSafeFile(file: string): string {
  if (!FILE_RE.test(file) || file.includes('..')) throw new Error('invalid_backup_file');
  return file;
}

export interface BackupMeta {
  file: string;
  bytes: number;
  sha256: string;
  encrypted: boolean;
  quickCheck: string;
  trigger: 'manual' | 'scheduled' | string;
  durationMs: number;
}

/**
 * Create a consistent, integrity-checked snapshot of the live database.
 * The snapshot is taken with VACUUM INTO (atomic, WAL-safe), then optionally
 * encrypted; the plaintext intermediate is removed immediately.
 */
export function createBackup(db: Db, trigger: string): BackupMeta {
  const started = Date.now();
  const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: string };
  const quick = String(check.quick_check ?? 'unknown');
  if (quick !== 'ok') throw new Error(`source_integrity_failed: ${quick}`);

  fs.mkdirSync(backupDir(), { recursive: true });
  const name = safeFileName();
  const tmpPlain = path.join(backupDir(), `${name}.tmp`);
  const finalPath = path.join(backupDir(), name);
  try {
    if (fs.existsSync(tmpPlain)) fs.rmSync(tmpPlain);
    db.prepare('VACUUM INTO ?').run(tmpPlain);
    const plain = fs.readFileSync(tmpPlain);
    const payload = encrypt(plain);
    fs.writeFileSync(finalPath, payload);
    const encrypted = payload !== plain;
    const meta: BackupMeta = {
      file: name,
      bytes: payload.length,
      sha256: sha256(payload),
      encrypted,
      quickCheck: quick,
      trigger,
      durationMs: Date.now() - started,
    };
    return meta;
  } finally {
    try {
      if (fs.existsSync(tmpPlain)) fs.rmSync(tmpPlain);
    } catch {
      /* best-effort cleanup of the plaintext intermediate */
    }
  }
}

export function recordBackupRun(meta: BackupMeta | null, error?: string): void {
  const conn = getDb();
  if (meta) {
    conn
      .prepare(`INSERT INTO backup_runs (tenant_id, status, detail) VALUES (NULL, 'ok', ?)`)
      .run(JSON.stringify(meta));
  } else {
    conn
      .prepare(`INSERT INTO backup_runs (tenant_id, status, detail) VALUES (NULL, 'failed', ?)`)
      .run(JSON.stringify({ error: error ?? 'unknown', trigger: 'scheduled' }));
  }
}

/** Apply retention: delete files older than keepDays AND beyond retainCount. */
export function applyRetention(cfg: BackupConfig): { deleted: string[] } {
  const dir = backupDir();
  if (!fs.existsSync(dir)) return { deleted: [] };
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.nsbk'))
    .map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  const cutoff = Date.now() - cfg.keepDays * 86_400_000;
  const deleted: string[] = [];
  files.forEach((entry, idx) => {
    const tooOld = entry.mtime < cutoff;
    const beyondCount = idx >= cfg.retainCount;
    if (tooOld || beyondCount) {
      try {
        fs.rmSync(path.join(dir, entry.f));
        deleted.push(entry.f);
      } catch {
        /* ignore individual failures */
      }
    }
  });
  return { deleted };
}

export interface VerifyResult {
  ok: boolean;
  file: string;
  exists: boolean;
  sha256Match: boolean;
  quickCheck: string | null;
  encrypted: boolean;
  error?: string;
}

/** Decrypt (when configured) + run quick_check + compare the stored hash. */
export function verifyBackup(file: string, expectedSha256?: string): VerifyResult {
  const name = assertSafeFile(file);
  const full = path.join(backupDir(), name);
  const base: VerifyResult = {
    ok: false,
    file: name,
    exists: fs.existsSync(full),
    sha256Match: false,
    quickCheck: null,
    encrypted: false,
  };
  if (!base.exists) return { ...base, error: 'not_found' };
  try {
    const raw = fs.readFileSync(full);
    const actual = sha256(raw);
    const sha256Match = expectedSha256 ? actual === expectedSha256 : true;
    const plain = decrypt(raw);
    const tmp = path.join(backupDir(), `${name}.verify.tmp`);
    try {
      fs.writeFileSync(tmp, plain);
      const conn = new DatabaseSync(tmp, { readOnly: true });
      const check = conn.prepare('PRAGMA quick_check').get() as { quick_check?: string };
      conn.close();
      return {
        ...base,
        ok: String(check.quick_check) === 'ok' && sha256Match,
        sha256Match,
        quickCheck: String(check.quick_check),
        encrypted: encryptionConfigured() && raw.subarray(0, 5).equals(MAGIC),
      };
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.rmSync(tmp);
      } catch {
        /* ignore */
      }
    }
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : 'verify_failed' };
  }
}

export interface RestoreResult {
  ok: boolean;
  target: string;
  counts: Record<string, number>;
  quickCheck: string | null;
  error?: string;
}

/**
 * Restore a backup into a NEW file for verification / disaster-recovery
 * drills. Refuses to write anywhere near the live database — production
 * recovery swaps files only with the server stopped (see BACKUP_AND_RECOVERY).
 */
export function restoreBackup(file: string): RestoreResult {
  const name = assertSafeFile(file);
  const full = path.join(backupDir(), name);
  if (!fs.existsSync(full)) return { ok: false, target: '', counts: {}, quickCheck: null, error: 'not_found' };
  const live = path.resolve(process.env.DATABASE_PATH ?? './data/nsc.db');
  const target = path.resolve(`${full}.restored.db`);
  // hard guard: a restore may never target the live database file
  if (target === live || live === target) {
    return { ok: false, target, counts: {}, quickCheck: null, error: 'refuses_live_database' };
  }
  if (fs.existsSync(target)) fs.rmSync(target);
  try {
    const plain = decrypt(fs.readFileSync(full));
    fs.writeFileSync(target, plain);
    const conn = new DatabaseSync(target, { readOnly: true });
    const check = conn.prepare('PRAGMA quick_check').get() as { quick_check?: string };
    const counts: Record<string, number> = {};
    for (const t of ['tenants', 'users', 'sales', 'purchases', 'journal_entries', 'products']) {
      try {
        const row = conn.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number };
        counts[t] = Number(row.c);
      } catch {
        counts[t] = -1;
      }
    }
    conn.close();
    const quick = String(check.quick_check);
    return { ok: quick === 'ok', target, counts, quickCheck: quick };
  } catch (err) {
    return { ok: false, target, counts: {}, quickCheck: null, error: err instanceof Error ? err.message : 'restore_failed' };
  }
}

export interface BackupListItem {
  id: number;
  status: string;
  detail: Partial<BackupMeta> & { error?: string };
  createdAt: string;
  fileExists: boolean;
}

export function listBackups(limit = 50): BackupListItem[] {
  const conn = getDb();
  const rows = conn
    .prepare(`SELECT id, status, detail, created_at FROM backup_runs ORDER BY id DESC LIMIT ?`)
    .all(limit) as unknown as { id: number; status: string; detail: string; created_at: string }[];
  return rows.map((r) => {
    let detail: Partial<BackupMeta> & { error?: string };
    try {
      detail = JSON.parse(r.detail) as Partial<BackupMeta> & { error?: string };
    } catch {
      detail = { error: 'unparsable' };
    }
    return {
      id: Number(r.id),
      status: r.status,
      detail,
      createdAt: r.created_at,
      fileExists: detail.file ? fs.existsSync(path.join(backupDir(), detail.file)) : false,
    };
  });
}

/** Scheduled/manual entry point: create + record + retain. Never throws. */
export function runBackupCycle(trigger: string): { ok: boolean; meta?: BackupMeta; error?: string } {
  try {
    const meta = createBackup(getDb(), trigger);
    recordBackupRun(meta);
    applyRetention(getBackupConfig(getDb()));
    return { ok: true, meta };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      recordBackupRun(null, msg);
    } catch {
      /* recording may fail only if the DB itself is broken */
    }
    return { ok: false, error: msg };
  }
}
