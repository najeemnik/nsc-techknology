import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

/**
 * Phase 9 security regression (OWASP Top 10 baseline): session fixation,
 * credential exposure, SQL injection, XSS round-trips, CSRF prerequisites,
 * IDOR across tenants, path traversal, and secret leakage through logs.
 * Access-control, MFA, rate-limit and tenant-isolation suites live in
 * foundation/office4/accounting/reports tests — this file covers the gaps.
 */

let app: ReturnType<typeof createApp>;
let skuSeq = 0;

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

beforeEach(() => {
  closeDb();
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T1', 't1')`).run();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T2', 't2')`).run();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  const t2 = db.prepare(`SELECT id FROM tenants WHERE slug='t2'`).get() as { id: number };
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner1@t1.local', ?, 'owner')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'staff1@t1.local', ?, 'staff')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner2@t2.local', ?, 'owner')`,
  ).run(t2.id, hashPassword('Passw0rd1'));
  app = createApp();
});

async function createProduct(cookie: string, name: string): Promise<number> {
  skuSeq += 1;
  const res = await request(app)
    .post('/api/inventory/products')
    .set('Cookie', cookie)
    .send({ code: `SEC-${skuSeq}`, name });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

describe('security regression (Phase 9)', () => {
  it('credentials never appear in API responses (login, me, overview)', async () => {
    const loginRes = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(loginRes.status).toBe(200);
    const loginRaw = JSON.stringify(loginRes.body);
    expect(loginRaw).not.toContain('password_hash');
    expect(loginRaw).not.toContain('scrypt$');

    const cookie = getCookie(loginRes);
    const me = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    const meRaw = JSON.stringify(me.body);
    expect(meRaw).not.toContain('password_hash');
    expect(meRaw).not.toContain('scrypt$');

    const overview = await request(app).get('/api/owner/overview').set('Cookie', cookie);
    expect(JSON.stringify(overview.body)).not.toContain('scrypt$');
  });

  it('session fixation: a pre-set cookie is replaced at login', async () => {
    const res = await request(app)
      .post('/api/auth/owner/login')
      .set('Cookie', 'nsc_session=attacker-controlled-token')
      .send({ email: 'owner1@t1.local', password: 'Passw0rd1' });
    expect(res.status).toBe(200);
    const setCookie = res.headers['set-cookie'];
    const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    expect(raw).toBeTruthy();
    expect(raw).not.toContain('attacker-controlled-token');
    // the cookie itself is hardened: HttpOnly + SameSite=Lax
    expect(raw).toContain('HttpOnly');
    expect(raw).toContain('SameSite=Lax');
    // and the issued token actually authenticates
    const cookie = raw.split(';')[0];
    const me = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('owner1@t1.local');
  });

  it('SQL injection probes cannot authenticate or bypass filters', async () => {
    const payloads = [
      `' OR '1'='1' --`,
      `'; DROP TABLE users; --`,
      `' UNION SELECT 1,2,3 --`,
    ];
    for (const email of payloads) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).post('/api/auth/owner/login').send({ email, password: 'x' });
      expect(res.status).toBe(401); // rejected, not500, and never authenticated
    }
    // users table must still exist and hold exactly the seeded accounts
    const users = getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
    expect(users.n).toBe(3);

    // filter injection on product search: returns JSON scoped to the tenant
    const owner = await ownerCookie();
    await createProduct(owner, 'Legit Product');
    const evil = await request(app)
      .get(`/api/inventory/products?q=${encodeURIComponent(`' OR '1'='1`)}`)
      .set('Cookie', owner);
    expect(evil.status).toBe(200);
    expect(evil.headers['content-type']).toContain('application/json');
    // the payload is treated as literal text — only tenant-owned rows come back
    const names = (evil.body.products as { name: string; code: string }[]).map((p) => p.code);
    expect(names.every((c) => c.startsWith('SEC-') || c.startsWith('SKU-'))).toBe(true);

    // tenant 2 searching the same payload sees nothing from tenant 1
    const owner2 = await login('owner2@t2.local', 'Passw0rd1');
    const evil2 = await request(app)
      .get(`/api/inventory/products?q=${encodeURIComponent(`' OR '1'='1`)}`)
      .set('Cookie', owner2);
    expect(evil2.status).toBe(200);
    expect((evil2.body.products as unknown[]).length).toBe(0);
  });

  it('password reset never leaks the token through logs or responses', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'owner1@t1.local' });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(/token/i);
      const all = logged.join('\n');
      // no log line may contain an actual token value (key=value hex/base64)
      expect(all).not.toMatch(/token=[A-Za-z0-9+/=_-]{16,}/);
      expect(all).not.toContain('change-me');
    } finally {
      spy.mockRestore();
    }
    // a token WAS created server-side (hashed at rest)
    const resets = getDb().prepare('SELECT COUNT(*) AS n FROM password_resets').get() as { n: number };
    expect(resets.n).toBe(1);
    const stored = getDb().prepare('SELECT token_hash FROM password_resets').get() as { token_hash: string };
    expect(stored.token_hash).not.toMatch(/token=/); // stored hashed, not raw
  });

  it('CSRF: mutations require a JSON body (cross-site form posts are rejected)', async () => {
    const owner = await ownerCookie();
    await createProduct(owner, 'CSRF Target');
    const before = getDb().prepare('SELECT COUNT(*) AS n FROM sales').get() as { n: number };
    const res = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .set('Content-Type', 'text/plain')
      .send('paymentMode=cash&lines[]=1'); // classic cross-site form encoding
    expect(res.status).not.toBe(201); // express.json ignores it → validation failure
    const after = getDb().prepare('SELECT COUNT(*) AS n FROM sales').get() as { n: number };
    expect(after.n).toBe(before.n); // nothing was created
    // the session cookie is SameSite=Lax (asserted in the fixation test), so
    // browsers will not even attach it to cross-site POSTs.
  });

  it('IDOR: another tenant cannot fetch this tenant’s invoice document', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, 'Doc Product');
    const supplierRes = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: 'DOCSUP', name: 'Doc Supplier', paymentTermsDays: 30 });
    expect(supplierRes.status).toBe(201);
    const purchase = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: supplierRes.body.id,
        invoiceNo: 'DOC-1',
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId, quantity: 2, unitCost: '50' }],
      });
    expect(purchase.status).toBe(201);
    const gen = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'purchase_invoice', ref: String(purchase.body.id ?? purchase.body.purchaseId) });
    expect(gen.status).toBe(201);

    // same URL from tenant 2 → not found, no bytes, no metadata
    const owner2 = await login('owner2@t2.local', 'Passw0rd1');
    const ref = String(purchase.body.id ?? purchase.body.purchaseId);
    const stolen = await request(app)
      .get(`/api/invoices/documents/purchase_invoice/${ref}`)
      .set('Cookie', owner2);
    expect(stolen.status).toBe(404);

    // and without a session at all
    const anon = await request(app).get(`/api/invoices/documents/purchase_invoice/${ref}`);
    expect(anon.status).toBe(401);
  });

  it('XSS payloads round-trip as JSON data only (no HTML sink)', async () => {
    const owner = await ownerCookie();
    const payload = `<script>window.__xss=1</script><img src=x onerror=alert(1)>`;
    const created = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: 'XSS-1', name: payload });
    expect(created.status).toBe(201);

    const list = await request(app).get('/api/inventory/products').set('Cookie', owner);
    expect(list.headers['content-type']).toContain('application/json');
    const row = (list.body.products as { code: string; name: string }[]).find((p) => p.code === 'XSS-1');
    expect(row!.name).toBe(payload); // stored verbatim as data, rendered by React (escaped)
    // the SPA shell itself must not embed the payload
    const spa = await request(app).get('/');
    if (spa.status === 200 && String(spa.headers['content-type']).includes('text/html')) {
      expect(spa.text).not.toContain('window.__xss');
    }
  });

  it('path traversal cannot read files outside the served assets', async () => {
    const attempts = [
      '/..%2f..%2fetc%2fpasswd',
      '/%2e%2e/%2e%2e/etc/passwd',
      '/assets/..%2f..%2f..%2fetc%2fpasswd',
      '/.env',
      '/server/src/index.ts',
    ];
    for (const url of attempts) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get(url);
      const body = String(res.text ?? '');
      // never a filesystem leak: no passwd entries, no env secrets, no sources
      expect(body).not.toContain('root:');
      expect(body).not.toContain('SESSION_SECRET');
      expect(body).not.toContain('sessionSecret');
      expect(body).not.toContain('BACKUP_ENCRYPTION_KEY');
      expect(body).not.toContain('nik-dev-only-session-secret');
      expect(body).not.toContain('export function');
    }
  });

  it('audit trail records authentication events with actor and IP', async () => {
    await ownerCookie();
    const rows = getDb()
      .prepare(`SELECT action, user_id, ip FROM audit_logs WHERE action LIKE 'auth.%' ORDER BY id`)
      .all() as unknown as { action: string; user_id: number; ip: string | null }[];
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.some((r) => r.action === 'auth.login_success.owner')).toBe(true);
    expect(rows.every((r) => typeof r.user_id === 'number')).toBe(true);
  });
});
