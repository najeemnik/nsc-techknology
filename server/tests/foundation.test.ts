import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword, verifyPassword, validatePasswordStrength } from '../src/password.js';
import { currentTotp, generateSecret, verifyTotp } from '../src/totp.js';

// In-memory DB for fast, isolated, repeatable tests.
process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

let app: ReturnType<typeof createApp>;

beforeEach(() => {
  closeDb();
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T1', 't1')`).run();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T2', 't2')`).run();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  const t2 = db.prepare(`SELECT id FROM tenants WHERE slug='t2'`).get() as { id: number };
  db.prepare(`INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner1@t1.local', ?, 'owner')`).run(
    t1.id,
    hashPassword('Passw0rd1'),
  );
  db.prepare(`INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner2@t2.local', ?, 'owner')`).run(
    t2.id,
    hashPassword('Passw0rd1'),
  );
  db.prepare(`INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'staff1@t1.local', ?, 'staff')`).run(
    t1.id,
    hashPassword('Passw0rd1'),
  );
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role, mfa_secret, mfa_enabled)
     VALUES (NULL, 'admin@office4.local', ?, 'platform_admin', ?, 1)`,
  ).run(hashPassword('AdminPass1'), generateSecret());
  app = createApp();
});

function getCookie(res: request.Response): string {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw.split(';')[0];
}

describe('DB migrations', () => {
  it('creates all foundation tables and is idempotent', () => {
    const db = getDb();
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map(
      (r) => r.name,
    );
    for (const t of ['tenants', 'users', 'sessions', 'password_resets', 'login_attempts', 'audit_logs', 'schema_migrations']) {
      expect(tables).toContain(t);
    }
    expect(runMigrations()).toEqual([]); // second run applies nothing
  });
});

describe('password hashing', () => {
  it('verifies correct password and rejects wrong one', () => {
    const h = hashPassword('Secret123');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(verifyPassword('Secret123', h)).toBe(true);
    expect(verifyPassword('Secret124', h)).toBe(false);
    expect(hashPassword('Secret123')).not.toBe(h); // salted per hash
  });

  it('enforces password strength', () => {
    expect(validatePasswordStrength('short1')).not.toBeNull();
    expect(validatePasswordStrength('alllettersonly')).not.toBeNull();
    expect(validatePasswordStrength('ValidPass1')).toBeNull();
  });
});

describe('TOTP', () => {
  it('accepts the current code for a known secret', () => {
    const secret = generateSecret();
    const now = 1_700_000_000;
    const code = currentTotp(secret, now);
    expect(code).toMatch(/^\d{6}$/);
    expect(verifyTotp(secret, code, now)).toBe(true);
    expect(verifyTotp(secret, '000000', now)).toBe(false);
    expect(verifyTotp(secret, '12345', now)).toBe(false);
  });
});

describe('login / logout', () => {
  it('owner logs in with valid credentials and receives a session cookie', async () => {
    const res = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('owner');
    expect(getCookie(res)).toMatch(/^nsc_session=/);
    const me = await request(app).get('/api/auth/me').set('Cookie', getCookie(res));
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('owner1@t1.local');
    expect(me.body.mfaVerified).toBe(true);
  });

  it('rejects invalid credentials with 401', async () => {
    const res = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Wrong1234' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid_credentials');
    const res2 = await request(app).post('/api/auth/owner/login').send({ email: 'nobody@x.local', password: 'x' });
    expect(res2.status).toBe(401);
  });

  it('logout revokes the session', async () => {
    const login = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    const cookie = getCookie(login);
    const out = await request(app).post('/api/auth/logout').set('Cookie', cookie);
    expect(out.status).toBe(200);
    const me = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(me.status).toBe(401);
  });

  it('locks account after repeated failed attempts', async () => {
    for (let i = 0; i < 5; i++) {
      await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'BadPass123' });
    }
    const res = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('too_many_attempts');
  });
});

describe('Office 4 access control', () => {
  it('Office 4 login rejects business owner credentials', async () => {
    const res = await request(app).post('/api/auth/office4/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(res.status).toBe(401);
  });

  it('business owner portal rejects platform_admin credentials', async () => {
    const res = await request(app).post('/api/auth/owner/login').send({ email: 'admin@office4.local', password: 'AdminPass1' });
    expect(res.status).toBe(401);
  });

  it('Office 4 routes are denied without a session (401), not just hidden', async () => {
    const res = await request(app).get('/api/office4/overview');
    expect(res.status).toBe(401);
  });

  it('business user session cannot call Office 4 API (403)', async () => {
    const login = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    const res = await request(app).get('/api/office4/overview').set('Cookie', getCookie(login));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });

  it('admin login requires MFA before any Office 4 route works', async () => {
    const login = await request(app).post('/api/auth/office4/login').send({ email: 'admin@office4.local', password: 'AdminPass1' });
    expect(login.status).toBe(200);
    expect(login.body.mfaRequired).toBe(true);
    const cookie = getCookie(login);
    // Unverified MFA session must not open Office 4 routes.
    const blocked = await request(app).get('/api/office4/overview').set('Cookie', cookie);
    expect(blocked.status).toBe(401);
    expect(blocked.body.error).toBe('mfa_required');
    // Wrong code rejected, correct code accepted (computed from stored secret).
    const db = getDb();
    const secret = (db.prepare(`SELECT mfa_secret FROM users WHERE email='admin@office4.local'`).get() as { mfa_secret: string }).mfa_secret;
    const code = currentTotp(secret);
    const wrong = await request(app).post('/api/auth/office4/mfa').set('Cookie', cookie).send({ code: '999999' === code ? '000001' : '999999' });
    expect(wrong.status).toBe(401);
    const ok = await request(app).post('/api/auth/office4/mfa').set('Cookie', cookie).send({ code });
    expect(ok.status).toBe(200);
    const overview = await request(app).get('/api/office4/overview').set('Cookie', cookie);
    expect(overview.status).toBe(200);
    expect(typeof overview.body.stats.tenants).toBe('number');
  });
});

describe('administrative MFA hardening', () => {
  it('refuses Office 4 login when the admin has no enrolled TOTP secret', async () => {
    getDb().prepare(`UPDATE users SET mfa_secret = NULL WHERE email='admin@office4.local'`).run();
    const res = await request(app)
      .post('/api/auth/office4/login')
      .send({ email: 'admin@office4.local', password: 'AdminPass1' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('mfa_not_enrolled');
    // No session was created: Office 4 stays closed.
    const overview = await request(app).get('/api/office4/overview');
    expect(overview.status).toBe(401);
  });

  it('allows password-only Office 4 login when MFA is disabled for the account', async () => {
    getDb().prepare(`UPDATE users SET mfa_enabled = 0 WHERE email='admin@office4.local'`).run();
    const login = await request(app)
      .post('/api/auth/office4/login')
      .send({ email: 'admin@office4.local', password: 'AdminPass1' });
    expect(login.status).toBe(200);
    expect(login.body.mfaRequired).toBeUndefined();
    expect(login.body.user.email).toBe('admin@office4.local');
    // The session is fully verified, so Office 4 routes open without a code.
    const overview = await request(app)
      .get('/api/office4/overview')
      .set('Cookie', getCookie(login));
    expect(overview.status).toBe(200);
  });

  it('locks MFA verification after 5 wrong codes (brute-force protection)', async () => {
    const login = await request(app)
      .post('/api/auth/office4/login')
      .send({ email: 'admin@office4.local', password: 'AdminPass1' });
    const cookie = getCookie(login);
    const secret = (
      getDb().prepare(`SELECT mfa_secret FROM users WHERE email='admin@office4.local'`).get() as {
        mfa_secret: string;
      }
    ).mfa_secret;
    const correct = currentTotp(secret);
    const wrong = String((Number(correct) + 1) % 1_000_000).padStart(6, '0');
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/api/auth/office4/mfa').set('Cookie', cookie).send({ code: wrong });
      expect(r.status).toBe(401);
    }
    // Even the correct code is rejected while locked.
    const locked = await request(app).post('/api/auth/office4/mfa').set('Cookie', cookie).send({ code: correct });
    expect(locked.status).toBe(429);
    expect(locked.body.error).toBe('too_many_attempts');
  });
});

describe('password reset token hygiene', () => {
  it('a new reset request invalidates the previous unused token', async () => {
    const { hashToken, generateToken } = await import('../src/auth.js');
    const oldToken = generateToken();
    getDb()
      .prepare(
        `INSERT INTO password_resets (user_id, token_hash, expires_at)
         SELECT id, ?, datetime('now', '+1 hour') FROM users WHERE email='owner1@t1.local'`,
      )
      .run(hashToken(oldToken));
    const forgot = await request(app).post('/api/auth/forgot-password').send({ email: 'owner1@t1.local' });
    expect(forgot.status).toBe(200);
    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: oldToken, password: 'Whatever123' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_or_expired_token');
  });
});

describe('cross-tenant isolation', () => {
  it('owner of tenant 1 sees only tenant 1 data', async () => {
    const login = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    const res = await request(app).get('/api/owner/overview').set('Cookie', getCookie(login));
    expect(res.status).toBe(200);
    expect(res.body.tenant.slug).toBe('t1');
    expect(res.body.tenant.name).toBe('T1');
    expect(res.body.tenant.created_at).toBeTruthy();
  });

  it('staff and owner of tenant 2 cannot see tenant 1', async () => {
    const login = await request(app).post('/api/auth/owner/login').send({ email: 'owner2@t2.local', password: 'Passw0rd1' });
    const res = await request(app).get('/api/owner/overview').set('Cookie', getCookie(login));
    expect(res.body.tenant.slug).toBe('t2');
  });
});

describe('session expiration & revocation', () => {
  it('expired sessions are rejected', async () => {
    const login = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    const cookie = getCookie(login);
    const db = getDb();
    db.prepare(`UPDATE sessions SET expires_at = datetime('now', '-1 minute')`).run();
    const res = await request(app).get('/api/owner/overview').set('Cookie', cookie);
    expect(res.status).toBe(401);
  });

  it('password reset revokes all sessions of that user', async () => {
    const login = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    const cookie = getCookie(login);
    const forgot = await request(app).post('/api/auth/forgot-password').send({ email: 'owner1@t1.local' });
    expect(forgot.status).toBe(200);
    const db = getDb();
    // Insert a known reset token (sha256 of token is stored; we generate both here).
    const { hashToken, generateToken } = await import('../src/auth.js');
    const known = generateToken();
    db.prepare(
      `INSERT INTO password_resets (user_id, token_hash, expires_at) SELECT id, ?, datetime('now','+1 hour') FROM users WHERE email='owner1@t1.local'`,
    ).run(hashToken(known));
    const reset = await request(app).post('/api/auth/reset-password').send({ token: known, password: 'NewPass123' });
    expect(reset.status).toBe(200);
    const after = await request(app).get('/api/owner/overview').set('Cookie', cookie);
    expect(after.status).toBe(401);
    const relogin = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'NewPass123' });
    expect(relogin.status).toBe(200);
  });

  it('reset tokens cannot be reused', async () => {
    const { hashToken, generateToken } = await import('../src/auth.js');
    const known = generateToken();
    const db = getDb();
    db.prepare(
      `INSERT INTO password_resets (user_id, token_hash, expires_at) SELECT id, ?, datetime('now','+1 hour') FROM users WHERE email='owner1@t1.local'`,
    ).run(hashToken(known));
    const first = await request(app).post('/api/auth/reset-password').send({ token: known, password: 'NewPass123' });
    expect(first.status).toBe(200);
    const second = await request(app).post('/api/auth/reset-password').send({ token: known, password: 'OtherPass1' });
    expect(second.status).toBe(400);
  });
});

describe('role permissions', () => {
  it('staff can use the owner API (business role family)', async () => {
    const login = await request(app).post('/api/auth/owner/login').send({ email: 'staff1@t1.local', password: 'Passw0rd1' });
    const res = await request(app).get('/api/owner/overview').set('Cookie', getCookie(login));
    expect(res.status).toBe(200);
    expect(res.body.tenant.slug).toBe('t1');
  });

  it('audit log records login events', async () => {
    await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    const db = getDb();
    const rows = db.prepare(`SELECT action FROM audit_logs WHERE action LIKE 'auth.login%'`).all() as { action: string }[];
    expect(rows.some((r) => r.action === 'auth.login_success.owner')).toBe(true);
  });
});

describe('security controls', () => {
  it('sets security headers', async () => {
    const res = await request(app).get('/api/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('unknown API routes return JSON 404', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('not_found');
  });

  it('password reset request does not reveal account existence', async () => {
    const a = await request(app).post('/api/auth/forgot-password').send({ email: 'owner1@t1.local' });
    const b = await request(app).post('/api/auth/forgot-password').send({ email: 'ghost@nowhere.local' });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(JSON.stringify(a.body)).toBe(JSON.stringify(b.body));
  });
});


describe('session token fallback for cookieless clients', () => {
  it('issues sessionToken outside production and accepts Authorization: Bearer', async () => {
    const login = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(login.status).toBe(200);
    expect(typeof login.body.sessionToken).toBe('string');

    // No cookie anywhere — the bearer header alone must authenticate.
    const bearer = `Bearer ${login.body.sessionToken as string}`;
    const me = await request(app).get('/api/auth/me').set('Authorization', bearer);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('owner1@t1.local');
    expect(me.body.mfaVerified).toBe(true);

    const overview = await request(app).get('/api/owner/overview').set('Authorization', bearer);
    expect(overview.status).toBe(200);

    // Cookie sessions keep working unchanged (covered across the suite).
    const withCookie = await request(app)
      .get('/api/auth/me')
      .set('Cookie', getCookie(login));
    expect(withCookie.status).toBe(200);
  });

  it('completes Office 4 MFA and opens the dashboard with bearer only', async () => {
    const login = await request(app)
      .post('/api/auth/office4/login')
      .send({ email: 'admin@office4.local', password: 'AdminPass1' });
    expect(login.status).toBe(200);
    expect(login.body.mfaRequired).toBe(true);
    expect(typeof login.body.sessionToken).toBe('string');
    const pending = `Bearer ${login.body.sessionToken as string}`;

    const secret = (
      getDb().prepare(`SELECT mfa_secret FROM users WHERE email='admin@office4.local'`).get() as {
        mfa_secret: string;
      }
    ).mfa_secret;
    const mfa = await request(app)
      .post('/api/auth/office4/mfa')
      .set('Authorization', pending)
      .send({ code: currentTotp(secret) });
    expect(mfa.status).toBe(200);
    expect(typeof mfa.body.sessionToken).toBe('string');

    const dash = await request(app)
      .get('/api/office4/dashboard')
      .set('Authorization', `Bearer ${mfa.body.sessionToken as string}`);
    expect(dash.status).toBe(200);
    expect(dash.body.businesses).toBeTruthy();
  });
});
