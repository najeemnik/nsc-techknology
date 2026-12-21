import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

/**
 * Phase 9 backup & recovery: encrypted snapshots, integrity verification,
 * retention, history, owner-only access, the scheduled automation job, the
 * failed-backup alert, and a real restore drill into a separate file — the
 * live database is never touched.
 */

let app: ReturnType<typeof createApp>;
let backupDir = '';
let createdFiles: string[] = [];

function getCookie(res: request.Response): string {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw.split(';')[0];
}

async function login(email: string, password: string): Promise<string> {
  const res = await request(app).post('/api/auth/owner/login').send({ email, password });
  expect(res.status).toBe(200);
  return getCookie(res);
}

const ownerCookie = () => login('owner1@t1.local', 'Passw0rd1');
const staffCookie = () => login('staff1@t1.local', 'Passw0rd1');

beforeAll(() => {
  backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsc-backup-test-'));
  process.env.BACKUP_DIR = backupDir;
  process.env.BACKUP_ENCRYPTION_KEY = 'test-backup-passphrase-1234';
});

afterAll(() => {
  delete process.env.BACKUP_DIR;
  delete process.env.BACKUP_ENCRYPTION_KEY;
  try {
    fs.rmSync(backupDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

beforeEach(() => {
  closeDb();
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T1', 't1')`).run();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner1@t1.local', ?, 'owner')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'staff1@t1.local', ?, 'staff')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  app = createApp();
  createdFiles = [];
});

afterEach(() => {
  for (const f of createdFiles) {
    try {
      fs.rmSync(path.join(backupDir, f), { force: true });
    } catch {
      /* ignore */
    }
  }
});

function track(file: string): void {
  createdFiles.push(file);
}

describe('backup, verification and restore', () => {
  it('owner creates an encrypted backup with integrity metadata and history', async () => {
    const owner = await ownerCookie();
    const res = await request(app).post('/api/owner/backups').set('Cookie', owner).send({});
    expect(res.status).toBe(201);
    const meta = res.body.meta as { file: string; bytes: number; sha256: string; encrypted: boolean; quickCheck: string };
    track(meta.file);
    expect(meta.encrypted).toBe(true);
    expect(meta.quickCheck).toBe('ok');
    expect(meta.bytes).toBeGreaterThan(0);
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(path.join(backupDir, meta.file))).toBe(true);

    const list = await request(app).get('/api/owner/backups').set('Cookie', owner);
    expect(list.status).toBe(200);
    expect(list.body.encryptionConfigured).toBe(true);
    const item = (list.body.items as { status: string; detail: { file: string }; fileExists: boolean }[])[0];
    expect(item.status).toBe('ok');
    expect(item.detail.file).toBe(meta.file);
    expect(item.fileExists).toBe(true);

    // audit trail for the manual run
    const auditRow = getDb()
      .prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'backup.created'`)
      .get() as { n: number };
    expect(auditRow.n).toBe(1);
  });

  it('staff cannot read or create backups (owner only)', async () => {
    const staff = await staffCookie();
    const list = await request(app).get('/api/owner/backups').set('Cookie', staff);
    expect(list.status).toBe(403);
    const create = await request(app).post('/api/owner/backups').set('Cookie', staff).send({});
    expect(create.status).toBe(403);
    const unauth = await request(app).get('/api/owner/backups');
    expect(unauth.status).toBe(401);
  });

  it('verification passes for a clean file and fails for a tampered one', async () => {
    const owner = await ownerCookie();
    const res = await request(app).post('/api/owner/backups').set('Cookie', owner).send({});
    expect(res.status).toBe(201);
    const meta = res.body.meta as { file: string; sha256: string };
    track(meta.file);

    const ok = await request(app)
      .post('/api/owner/backups/verify')
      .set('Cookie', owner)
      .send({ file: meta.file, sha256: meta.sha256 });
    expect(ok.status).toBe(200);
    expect(ok.body.result.ok).toBe(true);
    expect(ok.body.result.quickCheck).toBe('ok');
    expect(ok.body.result.sha256Match).toBe(true);

    // tamper: flip one byte at the end of the ciphertext
    const full = path.join(backupDir, meta.file);
    const buf = fs.readFileSync(full);
    buf[buf.length - 1] ^= 0xff;
    fs.writeFileSync(full, buf);

    const bad = await request(app)
      .post('/api/owner/backups/verify')
      .set('Cookie', owner)
      .send({ file: meta.file, sha256: meta.sha256 });
    expect(bad.status).toBe(200);
    expect(bad.body.result.ok).toBe(false);
    expect(bad.body.result.sha256Match).toBe(false);

    // path traversal in the file parameter is rejected outright
    const evil = await request(app)
      .post('/api/owner/backups/verify')
      .set('Cookie', owner)
      .send({ file: '../.env' });
    expect(evil.status).toBe(400);
  });

  it('restore drill rebuilds a separate database and never touches the live one', async () => {
    const owner = await ownerCookie();
    // data present BEFORE the snapshot
    const first = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: 'BK-1', name: 'Before Backup' });
    expect(first.status).toBe(201);

    const res = await request(app).post('/api/owner/backups').set('Cookie', owner).send({});
    expect(res.status).toBe(201);
    const meta = res.body.meta as { file: string };
    track(meta.file);
    track(`${meta.file}.restored.db`);

    // more data AFTER the snapshot
    const second = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: 'BK-2', name: 'After Backup' });
    expect(second.status).toBe(201);

    const restore = await request(app)
      .post('/api/owner/backups/restore')
      .set('Cookie', owner)
      .send({ file: meta.file });
    expect(restore.status).toBe(200);
    const result = restore.body.result as {
      ok: boolean;
      target: string;
      counts: Record<string, number>;
      quickCheck: string | null;
    };
    expect(result.ok).toBe(true);
    expect(result.quickCheck).toBe('ok');
    // the restored snapshot contains only the product that existed at backup time
    expect(result.counts.products).toBe(1);
    expect(fs.existsSync(result.target)).toBe(true);

    // live database is untouched: both products still there
    const live = await request(app)
      .get('/api/inventory/products')
      .set('Cookie', owner);
    expect((live.body.products as { code: string }[]).map((p) => p.code).sort()).toEqual(['BK-1', 'BK-2']);

    const auditRow = getDb()
      .prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'backup.restore_drill'`)
      .get() as { n: number };
    expect(auditRow.n).toBe(1);
  });

  it('retention deletes older files beyond retainCount', async () => {
    const owner = await ownerCookie();
    const cfg = await request(app)
      .put('/api/owner/backups/config')
      .set('Cookie', owner)
      .send({ keepDays: 30, retainCount: 2 });
    expect(cfg.status).toBe(200);
    expect(cfg.body.config.retainCount).toBe(2);

    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 15)); // distinct mtimes
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).post('/api/owner/backups').set('Cookie', owner).send({});
      expect(res.status).toBe(201);
      files.push((res.body.meta as { file: string }).file);
    }
    createdFiles = files;
    const remaining = files.filter((f) => fs.existsSync(path.join(backupDir, f)));
    expect(remaining.length).toBeLessThanOrEqual(2);
    // newest file survives
    expect(fs.existsSync(path.join(backupDir, files[2]))).toBe(true);
  });

  it('config validation rejects malformed settings', async () => {
    const owner = await ownerCookie();
    const badTime = await request(app)
      .put('/api/owner/backups/config')
      .set('Cookie', owner)
      .send({ time: '25:00' });
    expect(badTime.status).toBe(400);
    const badKeep = await request(app)
      .put('/api/owner/backups/config')
      .set('Cookie', owner)
      .send({ retainCount: -3 });
    expect(badKeep.status).toBe(400);
  });

  it('the scheduled backup automation job runs and records history', async () => {
    const owner = await ownerCookie();
    const run = await request(app)
      .post('/api/automation/run')
      .set('Cookie', owner)
      .send({ job: 'backup', at: '2026-12-19T04:00:00.000Z' });
    expect(run.status).toBe(200);
    const results = run.body.results as { job: string; status: string; error?: string }[];
    const backupResult = results.find((r) => r.job === 'backup');
    expect(backupResult).toBeTruthy();
    expect(backupResult!.status).toBe('ok');

    const row = getDb()
      .prepare(`SELECT status, detail FROM backup_runs ORDER BY id DESC LIMIT 1`)
      .get() as { status: string; detail: string };
    expect(row.status).toBe('ok');
    const detail = JSON.parse(row.detail) as { trigger: string; file: string; encrypted: boolean };
    expect(detail.trigger).toBe('scheduled');
    expect(detail.encrypted).toBe(true);
    track(detail.file);

    const state = getDb()
      .prepare(`SELECT last_status, runs FROM scheduler_state WHERE job LIKE 'backup#%'`)
      .get() as { last_status: string; runs: number } | undefined;
    expect(state?.last_status).toBe('ok');
    expect(state?.runs).toBeGreaterThanOrEqual(1);
  });

  it('a failed backup is recorded and surfaces a critical notification', async () => {
    const owner = await ownerCookie();
    // simulate a recorded failure (as runBackupCycle does when the snapshot fails)
    getDb()
      .prepare(
        `INSERT INTO backup_runs (tenant_id, status, detail, created_at)
         VALUES (NULL, 'failed', ?, '2026-12-15 12:00:00')`,
      )
      .run(JSON.stringify({ error: 'disk full', trigger: 'scheduled' }));

    // Fixed instant: the UTC-stored created_at and the Asia/Kabul business
    // date of `at` must land on the same calendar day whenever the suite runs.
    const run = await request(app)
      .post('/api/automation/run')
      .set('Cookie', owner)
      .send({ job: 'alerts', at: '2026-12-15T12:00:00.000Z' });
    expect(run.status).toBe(200);

    const note = getDb()
      .prepare(`SELECT title, severity FROM notifications WHERE category = 'backup_failed' ORDER BY id DESC LIMIT 1`)
      .get() as { title: string; severity: string } | undefined;
    expect(note).toBeTruthy();
    expect(note!.severity).toBe('critical');
    expect(note!.title).toContain('Backup failed');
  });
});
