import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';
import { audit } from '../src/audit.js';

// In-memory DB for fast, isolated, repeatable tests.
process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

let app: ReturnType<typeof createApp>;

beforeEach(() => {
  closeDb();
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T1', 't1')`).run();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  db.prepare(`INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner1@t1.local', ?, 'owner')`).run(
    t1.id,
    hashPassword('Passw0rd1'),
  );
  app = createApp();
});

afterEach(() => {
  delete process.env.AUTH_DISABLED;
});

describe('AUTH_DISABLED=1 (temporary preview mode)', () => {
  it('admits session-less requests to /me, owner and Office 4 routes', async () => {
    process.env.AUTH_DISABLED = '1';

    const me = await request(app).get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('owner1@t1.local');
    expect(me.body.mfaVerified).toBe(true);

    const overview = await request(app).get('/api/owner/overview');
    expect(overview.status).toBe(200);

    const office4 = await request(app).get('/api/office4/dashboard');
    expect(office4.status).toBe(200);
  });

  it('takes the login services offline (404 auth_disabled)', async () => {
    process.env.AUTH_DISABLED = '1';

    const owner = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(owner.status).toBe(404);
    expect(owner.body.error).toBe('auth_disabled');

    const office4 = await request(app)
      .post('/api/auth/office4/login')
      .send({ email: 'admin@office4.local', password: 'AdminPass1' });
    expect(office4.status).toBe(404);

    const mfa = await request(app).post('/api/auth/office4/mfa').send({ code: '123456' });
    expect(mfa.status).toBe(404);

    const forgot = await request(app).post('/api/auth/forgot-password').send({ email: 'owner1@t1.local' });
    expect(forgot.status).toBe(404);

    const reset = await request(app).post('/api/auth/reset-password').send({ token: 't', password: 'Passw0rd1' });
    expect(reset.status).toBe(404);
  });

  it('honors the preview portal role hint (x-preview-role)', async () => {
    process.env.AUTH_DISABLED = '1';

    const office4 = await request(app).get('/api/auth/me').set('x-preview-role', 'platform_admin');
    expect(office4.status).toBe(200);
    expect(office4.body.user.role).toBe('platform_admin');

    const owner = await request(app).get('/api/auth/me').set('x-preview-role', 'owner');
    expect(owner.body.user.role).toBe('owner');

    // No hint → safe default (owner), and the hint is ignored when auth is on.
    const plain = await request(app).get('/api/auth/me');
    expect(plain.body.user.role).toBe('owner');
    delete process.env.AUTH_DISABLED;
    const guarded = await request(app).get('/api/auth/me').set('x-preview-role', 'platform_admin');
    expect(guarded.status).toBe(401);
  });

  it('skips audit writes while offline (and logout still succeeds)', async () => {
    const db = getDb();
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get() as { n: number }).n;

    audit(db, { action: 'test.before', userId: 1 });
    expect(count()).toBe(1);

    process.env.AUTH_DISABLED = '1';
    audit(db, { action: 'test.after', userId: 1 });
    expect(count()).toBe(1);

    const out = await request(app).post('/api/auth/logout');
    expect(out.status).toBe(200);
    expect(out.body.ok).toBe(true);
  });
});

describe('default (flag unset) — authentication still enforced', () => {
  it('rejects session-less requests with 401 and keeps login working', async () => {
    const overview = await request(app).get('/api/owner/overview');
    expect(overview.status).toBe(401);

    const office4 = await request(app).get('/api/office4/dashboard');
    expect(office4.status).toBe(401);

    const login = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(login.status).toBe(200);
    expect(login.body.user.email).toBe('owner1@t1.local');
  });
});
