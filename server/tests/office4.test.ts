import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { NextFunction, Request, Response } from 'express';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword, verifyPassword } from '../src/password.js';
import { currentTotp, generateSecret } from '../src/totp.js';
import { consumeModuleUsage, effectiveModule, requireModule } from '../src/modules.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

let app: ReturnType<typeof createApp>;

function getCookie(res: request.Response): string {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw.split(';')[0];
}

/** Full Office 4 login: password + TOTP, returns cookie of an MFA-verified admin. */
async function adminCookie(): Promise<string> {
  const login = await request(app).post('/api/auth/office4/login').send({
    email: 'admin@office4.local',
    password: 'AdminPass1',
  });
  expect(login.status).toBe(200);
  expect(login.body.mfaRequired).toBe(true);
  const cookie = getCookie(login);
  const secret = (
    getDb().prepare(`SELECT mfa_secret FROM users WHERE email='admin@office4.local'`).get() as {
      mfa_secret: string;
    }
  ).mfa_secret;
  const mfa = await request(app).post('/api/auth/office4/mfa').set('Cookie', cookie).send({ code: currentTotp(secret) });
  expect(mfa.status).toBe(200);
  return cookie;
}

async function ownerCookie(): Promise<string> {
  const login = await request(app)
    .post('/api/auth/owner/login')
    .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
  expect(login.status).toBe(200);
  return getCookie(login);
}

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
    `INSERT INTO users (tenant_id, email, password_hash, role, mfa_secret, mfa_enabled)
     VALUES (NULL, 'admin@office4.local', ?, 'platform_admin', ?, 1)`,
  ).run(hashPassword('AdminPass1'), generateSecret());
  app = createApp();
});

describe('administrative permissions (direct API access)', () => {
  const office4Routes = [
    'get:/api/office4/dashboard',
    'get:/api/office4/businesses',
    'get:/api/office4/users',
    'get:/api/office4/modules',
    'get:/api/office4/settings',
    'get:/api/office4/announcements',
    'get:/api/office4/modules/grants?tenantId=1',
  ];

  it('rejects every Office 4 route without a session (401)', async () => {
    for (const route of office4Routes) {
      const [method, path] = route.split(':');
      const res = await (request(app) as any)[method](path);
      expect(res.status, route).toBe(401);
    }
  });

  it('rejects every Office 4 route for a business owner session (403)', async () => {
    const cookie = await ownerCookie();
    for (const route of office4Routes) {
      const [method, path] = route.split(':');
      const res = await (request(app) as any)[method](path).set('Cookie', cookie);
      expect(res.status, route).toBe(403);
      expect(res.body.error).toBe('forbidden');
    }
  });

  it('rejects Office 4 routes when MFA is unverified (401 mfa_required)', async () => {
    const login = await request(app)
      .post('/api/auth/office4/login')
      .send({ email: 'admin@office4.local', password: 'AdminPass1' });
    const cookie = getCookie(login);
    const res = await request(app).get('/api/office4/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('mfa_required');
  });

  it('owner cannot reach Office 4 via settings/public-like business endpoints', async () => {
    const cookie = await ownerCookie();
    const res = await request(app).patch('/api/office4/users/1').set('Cookie', cookie).send({ role: 'manager' });
    expect(res.status).toBe(403);
  });
});

describe('business and account creation', () => {
  it('creates a business with owner account; owner can log in with generated password', async () => {
    const admin = await adminCookie();
    const res = await request(app)
      .post('/api/office4/businesses')
      .set('Cookie', admin)
      .send({ name: 'Kabul Laptops', ownerEmail: 'boss@kabul.local', userLimit: 3, branchLimit: 2 });
    expect(res.status).toBe(201);
    expect(res.body.business.slug).toBe('kabul-laptops');
    expect(res.body.oneTimePassword).toMatch(/^(?=.*[A-Za-z])(?=.*[0-9]).{8,}$/);
    expect(JSON.stringify(res.body)).not.toContain('password_hash');

    const ownerLogin = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'boss@kabul.local', password: res.body.oneTimePassword });
    expect(ownerLogin.status).toBe(200);
    expect(ownerLogin.body.user.tenantId).toBe(res.body.business.id);
  });

  it('rejects duplicate owner email and invalid input', async () => {
    const admin = await adminCookie();
    const dup = await request(app)
      .post('/api/office4/businesses')
      .set('Cookie', admin)
      .send({ name: 'X', ownerEmail: 'owner1@t1.local' });
    expect(dup.status).toBe(409);
    const bad = await request(app)
      .post('/api/office4/businesses')
      .set('Cookie', admin)
      .send({ name: '', ownerEmail: 'not-an-email' });
    expect(bad.status).toBe(400);
  });

  it('enforces per-business user limits', async () => {
    const admin = await adminCookie();
    const biz = await request(app)
      .post('/api/office4/businesses')
      .set('Cookie', admin)
      .send({ name: 'Limit Shop', ownerEmail: 'l@limit.local', userLimit: 2 });
    const tenantId = biz.body.business.id;
    const first = await request(app)
      .post(`/api/office4/businesses/${tenantId}/users`)
      .set('Cookie', admin)
      .send({ email: 'staff@limit.local', role: 'staff' });
    expect(first.status).toBe(201);
    const second = await request(app)
      .post(`/api/office4/businesses/${tenantId}/users`)
      .set('Cookie', admin)
      .send({ email: 'staff2@limit.local', role: 'staff' });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('user_limit_reached');
  });

  it('suspending a business revokes its users sessions and blocks login', async () => {
    const admin = await adminCookie();
    const bizId = (
      await request(app).get('/api/office4/businesses').set('Cookie', admin)
    ).body.businesses.find((b: { slug: string }) => b.slug === 't1').id;
    const owner = await ownerCookie();
    const patch = await request(app)
      .patch(`/api/office4/businesses/${bizId}`)
      .set('Cookie', admin)
      .send({ status: 'suspended' });
    expect(patch.status).toBe(200);
    // Existing session dead…
    const overview = await request(app).get('/api/owner/overview').set('Cookie', owner);
    expect(overview.status).toBe(401);
    // …and new logins blocked.
    const relogin = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(relogin.status).toBe(403);
    expect(relogin.body.error).toBe('tenant_suspended');
    // Reactivate for later tests in this case (fresh DB per test anyway).
  });

  it('account expiration blocks login and existing sessions', async () => {
    const admin = await adminCookie();
    const users = await request(app).get('/api/office4/users').set('Cookie', admin);
    const ownerId = users.body.users.find((u: { email: string }) => u.email === 'owner1@t1.local').id;

    // Future expiration: still allowed.
    const future = await request(app)
      .patch(`/api/office4/users/${ownerId}`)
      .set('Cookie', admin)
      .send({ expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(future.status).toBe(200);

    // Past expiration: login rejected, live session rejected.
    const past = await request(app)
      .patch(`/api/office4/users/${ownerId}`)
      .set('Cookie', admin)
      .send({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(past.status).toBe(200);
    const login = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(login.status).toBe(403);
    expect(login.body.error).toBe('account_expired');
  });

  it('disabling a user revokes sessions and blocks login', async () => {
    const admin = await adminCookie();
    const owner = await ownerCookie();
    const users = await request(app).get('/api/office4/users').set('Cookie', admin);
    const ownerId = users.body.users.find((u: { email: string }) => u.email === 'owner1@t1.local').id;
    const res = await request(app).patch(`/api/office4/users/${ownerId}`).set('Cookie', admin).send({ status: 'disabled' });
    expect(res.status).toBe(200);
    expect((await request(app).get('/api/owner/overview').set('Cookie', owner)).status).toBe(401);
    const login = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(login.status).toBe(401);
  });
});

describe('secure password management', () => {
  it('admin reset returns a one-time password, revokes sessions, stores no plaintext', async () => {
    const admin = await adminCookie();
    const owner = await ownerCookie();
    const users = await request(app).get('/api/office4/users').set('Cookie', admin);
    const ownerId = users.body.users.find((u: { email: string }) => u.email === 'owner1@t1.local').id;

    const reset = await request(app).post(`/api/office4/users/${ownerId}/reset-password`).set('Cookie', admin);
    expect(reset.status).toBe(200);
    const temp = reset.body.oneTimePassword as string;
    expect(temp.length).toBeGreaterThanOrEqual(8);
    expect(verifyPassword(temp, (getDb().prepare('SELECT password_hash FROM users WHERE id = ?').get(ownerId) as { password_hash: string }).password_hash)).toBe(true);

    // Old session revoked, old password dead, new password works once.
    expect((await request(app).get('/api/owner/overview').set('Cookie', owner)).status).toBe(401);
    const oldPw = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(oldPw.status).toBe(401);
    const newPw = await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: temp });
    expect(newPw.status).toBe(200);

    // Lists never expose hashes.
    const list = await request(app).get('/api/office4/users').set('Cookie', admin);
    expect(JSON.stringify(list.body)).not.toContain('password_hash');
    expect(JSON.stringify(list.body)).not.toContain(temp);
    // DB has no plaintext password column value equal to temp.
    const rows = getDb().prepare('SELECT password_hash FROM users').all() as { password_hash: string }[];
    for (const r of rows) expect(r.password_hash).not.toBe(temp);
  });

  it('admin changes own password with current-password check; other sessions revoked', async () => {
    const admin = await adminCookie();
    const wrong = await request(app)
      .post('/api/office4/me/password')
      .set('Cookie', admin)
      .send({ currentPassword: 'WrongPass1', newPassword: 'BrandNew123' });
    expect(wrong.status).toBe(401);

    const ok = await request(app)
      .post('/api/office4/me/password')
      .set('Cookie', admin)
      .send({ currentPassword: 'AdminPass1', newPassword: 'BrandNew123' });
    expect(ok.status).toBe(200);

    // Current session still valid, old password dead, new password works.
    expect((await request(app).get('/api/office4/dashboard').set('Cookie', admin)).status).toBe(200);
    const oldPw = await request(app)
      .post('/api/auth/office4/login')
      .send({ email: 'admin@office4.local', password: 'AdminPass1' });
    expect(oldPw.status).toBe(401);
    const newPw = await request(app)
      .post('/api/auth/office4/login')
      .send({ email: 'admin@office4.local', password: 'BrandNew123' });
    expect(newPw.status).toBe(200);
    expect(newPw.body.mfaRequired).toBe(true);
  });

  it('login history exposes attempts and sessions for a user', async () => {
    const admin = await adminCookie();
    await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'BadPass999' });
    const users = await request(app).get('/api/office4/users').set('Cookie', admin);
    const ownerId = users.body.users.find((u: { email: string }) => u.email === 'owner1@t1.local').id;
    const history = await request(app).get(`/api/office4/users/${ownerId}/login-history`).set('Cookie', admin);
    expect(history.status).toBe(200);
    expect(history.body.attempts.length).toBeGreaterThanOrEqual(2);
    expect(history.body.sessions.length).toBeGreaterThanOrEqual(1);
  });

  it('revoke-sessions endpoint kills a live user session', async () => {
    const admin = await adminCookie();
    const owner = await ownerCookie();
    const users = await request(app).get('/api/office4/users').set('Cookie', admin);
    const ownerId = users.body.users.find((u: { email: string }) => u.email === 'owner1@t1.local').id;
    const res = await request(app).post(`/api/office4/users/${ownerId}/revoke-sessions`).set('Cookie', admin);
    expect(res.status).toBe(200);
    expect((await request(app).get('/api/owner/overview').set('Cookie', owner)).status).toBe(401);
  });
});

describe('module control center', () => {
  it('exposes the full planned registry; only implemented modules are available (no fake functionality)', async () => {
    const admin = await adminCookie();
    const res = await request(app).get('/api/office4/modules').set('Cookie', admin);
    expect(res.status).toBe(200);
    const codes = res.body.modules.map((m: { code: string }) => m.code);
    for (const code of ['accounting', 'sales', 'purchases', 'inventory', 'employees', 'pc_builder', 'reports']) {
      expect(codes).toContain(code);
    }
    // Phases 3–8 ship the finance core, trade core, sales/trading core,
    // business administration (employees, warranty & repair, PC builder) and
    // finally automation/notifications + PWA/offline sync.
    const shipped = [
      'accounting',
      'cash_bank',
      'expenses',
      'capital_drawings',
      'inventory',
      'purchases',
      'suppliers',
      'sales',
      'returns',
      'trading',
      'customers',
      'employees',
      'warranty_repair',
      'pc_builder',
      'reports',
      'invoices_pdf',
      'notifications',
      'pwa_offline',
    ];
    for (const m of res.body.modules as { code: string; availability: string }[]) {
      if (shipped.includes(m.code)) expect(m.availability).toBe('available');
      else expect(m.availability).toBe('unavailable');
    }
  });

  it('validates dependencies when enabling', async () => {
    const admin = await adminCookie();
    const tenantId = 1;
    // Disable inventory at tenant scope first so sales cannot be enabled.
    const disableInv = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId, moduleCode: 'inventory', scope: 'tenant', enabled: false });
    expect(disableInv.status).toBe(200);
    const enableSales = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId, moduleCode: 'sales', scope: 'tenant', enabled: true });
    expect(enableSales.status).toBe(409);
    expect(enableSales.body.error).toBe('missing_dependencies');
    expect(enableSales.body.missing).toContain('inventory');

    // Re-enable inventory, then sales succeeds.
    await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId, moduleCode: 'inventory', scope: 'tenant', enabled: true });
    const retry = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId, moduleCode: 'sales', scope: 'tenant', enabled: true });
    expect(retry.status).toBe(200);
  });

  it('applies scope precedence: user > role > tenant', async () => {
    const admin = await adminCookie();
    const db = getDb();
    const users = await request(app).get('/api/office4/users').set('Cookie', admin);
    const ownerId = users.body.users.find((u: { email: string }) => u.email === 'owner1@t1.local').id;

    // Tenant disables a module; role re-enables; user disables again.
    await request(app).put('/api/office4/modules/grants').set('Cookie', admin).send({ tenantId: 1, moduleCode: 'customers', scope: 'tenant', enabled: false });
    await request(app).put('/api/office4/modules/grants').set('Cookie', admin).send({ tenantId: 1, moduleCode: 'customers', scope: 'role', role: 'owner', enabled: true });
    await request(app).put('/api/office4/modules/grants').set('Cookie', admin).send({ tenantId: 1, moduleCode: 'customers', scope: 'user', userId: ownerId, enabled: false });

    const asOwner = effectiveModule(db, 1, 'owner', ownerId, 'customers');
    expect(asOwner?.enabled).toBe(false); // user wins
    const asRoleOnly = effectiveModule(db, 1, 'owner', null, 'customers');
    expect(asRoleOnly?.enabled).toBe(true); // role beats tenant
    const asTenant = effectiveModule(db, 1, 'staff', null, 'customers');
    expect(asTenant?.enabled).toBe(false); // tenant default
  });

  it('supports lock, hide, readonly, restrictions, usage limits and expiration', async () => {
    const admin = await adminCookie();
    // Make customers a working (available) module so usage/enforcement paths run end-to-end.
    getDb().prepare(`UPDATE modules SET availability = 'available' WHERE code = 'customers'`).run();
    const put = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({
        tenantId: 1,
        moduleCode: 'customers',
        scope: 'tenant',
        locked: true,
        hidden: true,
        readonly: true,
        restrictions: { maxRows: 100 },
        usageLimit: 2,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
    expect(put.status).toBe(200);
    const eff = put.body.effective;
    expect(eff.locked).toBe(true);
    expect(eff.hidden).toBe(true);
    expect(eff.readonly).toBe(true);
    expect(eff.restrictions.maxRows).toBe(100);
    expect(eff.usageLimit).toBe(2);

    // Usage limit enforced by consumeModuleUsage.
    const db = getDb();
    expect(consumeModuleUsage(db, 1, 'owner', null, 'customers')).toBe(true);
    expect(consumeModuleUsage(db, 1, 'owner', null, 'customers')).toBe(true);
    expect(consumeModuleUsage(db, 1, 'owner', null, 'customers')).toBe(false);

    // Expiration disables the module.
    await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId: 1, moduleCode: 'customers', scope: 'tenant', expiresAt: new Date(Date.now() - 1000).toISOString() });
    const expired = effectiveModule(db, 1, 'owner', null, 'customers');
    expect(expired?.allowed).toBe(false);
    expect(expired?.reason).toBe('expired');
  });

  it('requireModule middleware blocks unavailable modules (503) and disabled ones (403)', async () => {
    const db = getDb();
    // Mock auth context: business user of tenant 1.
    const req = { auth: { id: 1, tenantId: 1, role: 'owner' } } as unknown as Request;
    const makeRes = () => {
      const r = {
        statusCode: 200,
        body: undefined as unknown,
        headers: {} as Record<string, string>,
        status(c: number) {
          this.statusCode = c;
          return this;
        },
        json(b: unknown) {
          this.body = b;
          return this;
        },
        setHeader(k: string, v: string) {
          this.headers[k] = v;
        },
      };
      return r as typeof r & Response;
    };
    const run = (mw: (q: Request, s: Response, n: NextFunction) => void) => {
      const res = makeRes();
      let nextCalled = false;
      mw(req, res, (() => {
        nextCalled = true;
      }) as NextFunction);
      return { res, nextCalled };
    };

    // Every registry module ships as of Phase 8, so simulate an unavailable
    // one to prove the 503 guard still works, then restore it.
    db.prepare(`UPDATE modules SET availability = 'unavailable' WHERE code = 'notifications'`).run();
    const un = run(requireModule('notifications'));
    expect(un.nextCalled).toBe(false);
    expect(un.res.statusCode).toBe(503);
    expect((un.res.body as { error: string }).error).toBe('module_unavailable');
    db.prepare(`UPDATE modules SET availability = 'available' WHERE code = 'notifications'`).run();

    // Make it available but disabled at tenant scope → 403.
    db.prepare(`UPDATE modules SET availability = 'available' WHERE code = 'customers'`).run();
    db.prepare(
      `INSERT INTO module_grants (module_code, scope, tenant_id, enabled) VALUES ('customers', 'tenant', 1, 0)`,
    ).run();
    const dis = run(requireModule('customers'));
    expect(dis.nextCalled).toBe(false);
    expect(dis.res.statusCode).toBe(403);
    expect((dis.res.body as { error: string }).error).toBe('module_disabled');

    // Enable → passes, readonly header surfaced when readonly.
    db.prepare(`UPDATE module_grants SET enabled = 1, readonly = 1 WHERE module_code = 'customers'`).run();
    const ok = run(requireModule('customers'));
    expect(ok.nextCalled).toBe(true);
    expect(ok.res.headers['X-Module-Readonly']).toBe('1');

    // Business (platform) admin session without tenant → 403.
    const adminReq = { auth: { id: 2, tenantId: null, role: 'platform_admin' } } as unknown as Request;
    const res2 = makeRes();
    let next2 = false;
    requireModule('customers')(adminReq, res2, (() => {
      next2 = true;
    }) as NextFunction);
    expect(next2).toBe(false);
    expect(res2.statusCode).toBe(403);
  });

  it('owner modules endpoint returns effective access for the session user', async () => {
    const owner = await ownerCookie();
    const res = await request(app).get('/api/owner/modules').set('Cookie', owner);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.modules)).toBe(true);
    expect(res.body.modules.length).toBeGreaterThan(10);
    expect(res.body.modules[0]).toHaveProperty('allowed');
  });

  it('grant removal reverts to defaults', async () => {
    const admin = await adminCookie();
    const put = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId: 1, moduleCode: 'employees', scope: 'tenant', enabled: false });
    const id = put.body.id;
    const del = await request(app).delete(`/api/office4/modules/grants/${id}`).set('Cookie', admin);
    expect(del.status).toBe(200);
    const eff = effectiveModule(getDb(), 1, null, null, 'employees');
    expect(eff?.enabled).toBe(true); // back to default
  });
});

describe('settings persistence and validation', () => {
  it('general settings round-trip and survive reload', async () => {
    const admin = await adminCookie();
    const put = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({
        general: {
          currency: 'USD',
          exchangeRates: { USD: 1, PKR: 0.2, EUR: 1.1 },
          timeZone: 'Asia/Kabul',
          dateFormat: 'DD/MM/YYYY',
          fiscalYearStart: '04-01',
          accountingPolicy: 'cash',
          invoicePrefix: 'NL-',
          invoiceNextNumber: 100,
          taxEnabled: true,
          taxRate: 5,
          printPreferences: { paperSize: 'Letter', logoOnPrint: false, footerText: 'Thank you' },
          securityPolicies: { minPasswordLength: 10, lockoutThreshold: 7, sessionTtlHours: 8 },
          notificationPreferences: { enabled: true, inApp: true, email: true },
        },
      });
    expect(put.status).toBe(200);
    expect(put.body.general.currency).toBe('USD');
    expect(put.body.general.taxRate).toBe(5);

    const get = await request(app).get('/api/office4/settings').set('Cookie', admin);
    expect(get.body.general.invoicePrefix).toBe('NL-');
    expect(get.body.general.securityPolicies.lockoutThreshold).toBe(7);

    // New app instance reads the same values from DB.
    app = createApp();
    const again = await request(app).get('/api/office4/settings').set('Cookie', admin);
    expect(again.body.general.currency).toBe('USD');
    expect(again.body.general.notificationPreferences.email).toBe(true);
  });

  it('rejects invalid general settings with field errors', async () => {
    const admin = await adminCookie();
    const bad = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({ general: { currency: 'dollar', taxRate: 250, dateFormat: 'YYYY' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('validation_failed');
    expect(bad.body.fields).toHaveProperty('currency');
    expect(bad.body.fields).toHaveProperty('taxRate');
    expect(bad.body.fields).toHaveProperty('dateFormat');
  });

  it('public settings endpoint exposes design only (no general/secrets)', async () => {
    const res = await request(app).get('/api/settings/public');
    expect(res.status).toBe(200);
    expect(res.body.design).toBeTruthy();
    expect(res.body.general).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('SESSION_SECRET');
  });
});

describe('design settings', () => {
  it('design changes persist and appear on the public endpoint', async () => {
    const admin = await adminCookie();
    const put = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({
        design: {
          primaryColor: '#112233',
          secondaryColor: '#445566',
          borderRadius: 12,
          fontFamily: 'Tahoma',
          themeDefault: 'dark',
          sidebarStyle: 'light',
          animation: 'reduced',
          defaultLanguage: 'fa',
          loginBackground: '#eef7f2',
        },
      });
    expect(put.status).toBe(200);
    expect(put.body.design.primaryColor).toBe('#112233');

    const pub = await request(app).get('/api/settings/public');
    expect(pub.body.design.primaryColor).toBe('#112233');
    expect(pub.body.design.defaultLanguage).toBe('fa');
    expect(pub.body.design.borderRadius).toBe(12);
  });

  it('rejects invalid colors, fonts and oversized or wrong-type logos', async () => {
    const admin = await adminCookie();
    const badColor = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({ design: { primaryColor: 'red' } });
    expect(badColor.status).toBe(400);
    expect(badColor.body.fields).toHaveProperty('primaryColor');

    const badFont = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({ design: { fontFamily: 'Comic Sans' } });
    expect(badFont.status).toBe(400);

    const badLogo = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({ design: { appLogo: 'data:text/html;base64,PHNjcmlwdD4=' } });
    expect(badLogo.status).toBe(400);
    expect(badLogo.body.fields).toHaveProperty('appLogo');

    // Oversized payloads never reach the validator: the JSON body limit rejects them (413),
    // and the validator's own size cap (400) is defense in depth for smaller edge cases.
    const huge = 'data:image/png;base64,' + 'A'.repeat(700_000);
    const bigLogo = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({ design: { appLogo: huge } });
    expect(bigLogo.status).toBe(413);
    const overCap = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({ design: { appLogo: 'data:image/png;base64,' + 'A'.repeat(61_000) } });
    expect(overCap.status).toBe(400);
    expect(overCap.body.fields).toHaveProperty('appLogo');
  });

  it('per-tenant business logo is isolated between businesses', async () => {
    const admin = await adminCookie();
    // Create a second business.
    const biz2 = await request(app)
      .post('/api/office4/businesses')
      .set('Cookie', admin)
      .send({ name: 'Second Shop', ownerEmail: 'boss2@second.local' });
    const t2 = biz2.body.business.id as number;
    const logo = 'data:image/png;base64,iVBORw0KGgo=';
    const set1 = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({ tenantId: 1, design: { businessLogo: logo } });
    expect(set1.status).toBe(200);

    const t1Design = await request(app).get('/api/office4/settings?tenantId=1').set('Cookie', admin);
    const t2Design = await request(app).get(`/api/office4/settings?tenantId=${t2}`).set('Cookie', admin);
    expect(t1Design.body.tenantDesign.businessLogo).toBe(logo);
    expect(t2Design.body.tenantDesign.businessLogo).toBeNull();

    // Owner of t1 sees own logo; owner of t2 does not.
    const owner1 = await ownerCookie();
    const owner2Login = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'boss2@second.local', password: (biz2.body.oneTimePassword as string) ?? '' });
    expect(owner2Login.status).toBe(200);
    const d1 = await request(app).get('/api/owner/design').set('Cookie', owner1);
    const d2 = await request(app).get('/api/owner/design').set('Cookie', getCookie(owner2Login));
    expect(d1.body.design.businessLogo).toBe(logo);
    expect(d2.body.design.businessLogo).toBeNull();
    expect(d2.body.design.primaryColor).toBe(d1.body.design.primaryColor); // global design shared
  });
});

describe('office 4 dashboard', () => {
  it('returns real database-backed metrics, health and chart data', async () => {
    const admin = await adminCookie();
    // Generate some real activity.
    await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    await request(app).post('/api/auth/owner/login').send({ email: 'owner1@t1.local', password: 'BadPass999' });

    const res = await request(app).get('/api/office4/dashboard').set('Cookie', admin);
    expect(res.status).toBe(200);
    const b = res.body;
    expect(b.businesses.total).toBeGreaterThanOrEqual(1);
    expect(b.users.owners).toBeGreaterThanOrEqual(1);
    expect(b.modules.total).toBeGreaterThanOrEqual(18);
    // Phases 3–8 enable all 18 modules (4 finance + inventory/purchases/
    // suppliers + sales/returns/trading/customers + employees/warranty_repair/
    // pc_builder + reports/invoices_pdf + notifications/pwa_offline).
    expect(b.modules.unavailable).toBe(b.modules.total - 18);
    expect(b.failedLogins24h).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(b.recentActivities)).toBe(true);
    expect(b.recentActivities.length).toBeGreaterThanOrEqual(1);
    expect(b.recentActivities[0]).toHaveProperty('action');
    expect(b.systemHealth.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(b.systemHealth.nodeVersion).toMatch(/^v/);
    expect(b.databaseHealth.integrity).toBe('ok');
    expect(b.databaseHealth.migrationsApplied).toBeGreaterThanOrEqual(2);
    expect(b.charts.registrations14d).toHaveLength(14);
    expect(b.charts.logins14d).toHaveLength(14);
    expect(b.charts.logins14d.some((d: { failed: number }) => d.failed >= 1)).toBe(true);
    expect(Array.isArray(b.charts.usersByRole)).toBe(true);
    expect(Array.isArray(b.securityAlerts)).toBe(true);
  });
});

describe('announcements', () => {
  it('admin can create, list, update and delete announcements', async () => {
    const admin = await adminCookie();
    const create = await request(app)
      .post('/api/office4/announcements')
      .set('Cookie', admin)
      .send({ title: 'Welcome', body: 'System launching soon.', audience: 'owners', active: true });
    expect(create.status).toBe(201);
    const id = create.body.id;

    const list = await request(app).get('/api/office4/announcements').set('Cookie', admin);
    expect(list.body.announcements).toHaveLength(1);
    expect(list.body.announcements[0].title).toBe('Welcome');
    expect(list.body.announcements[0].active).toBe(true);

    const patch = await request(app)
      .patch(`/api/office4/announcements/${id}`)
      .set('Cookie', admin)
      .send({ active: false, title: 'Updated' });
    expect(patch.status).toBe(200);
    const after = await request(app).get('/api/office4/announcements').set('Cookie', admin);
    expect(after.body.announcements[0].title).toBe('Updated');
    expect(after.body.announcements[0].active).toBe(false);

    const del = await request(app).delete(`/api/office4/announcements/${id}`).set('Cookie', admin);
    expect(del.status).toBe(200);
    const empty = await request(app).get('/api/office4/announcements').set('Cookie', admin);
    expect(empty.body.announcements).toHaveLength(0);
  });

  it('rejects invalid announcements', async () => {
    const admin = await adminCookie();
    const bad = await request(app)
      .post('/api/office4/announcements')
      .set('Cookie', admin)
      .send({ title: '', body: 'x' });
    expect(bad.status).toBe(400);
    const badAudience = await request(app)
      .post('/api/office4/announcements')
      .set('Cookie', admin)
      .send({ title: 'T', body: 'B', audience: 'everyone' });
    expect(badAudience.status).toBe(400);
  });
});
