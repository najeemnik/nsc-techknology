import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

let app: ReturnType<typeof createApp>;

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

const owner = () => login('owner1@t1.local', 'Passw0rd1');

/** Read a PNG's real dimensions from its IHDR header. */
function pngSize(file: string): { width: number; height: number } {
  const buf = fs.readFileSync(file);
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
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
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'staff1@t1.local', ?, 'staff')`,
  ).run(t1.id, hashPassword('Passw0rd1!'));
  app = createApp();
});

describe('PWA installability (manifest + icons + page metadata)', () => {
  it('ships a standalone manifest whose icon sizes match the real PNGs', () => {
    const manifestPath = path.join(process.cwd(), 'client/public/manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      theme_color: string;
      icons: { src: string; sizes: string; type: string }[];
    };
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.name.length).toBeGreaterThan(0);
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.icons.length).toBeGreaterThanOrEqual(1);
    let largest = 0;
    for (const icon of manifest.icons) {
      const file = path.join(process.cwd(), 'client/public', icon.src);
      expect(fs.existsSync(file), `missing icon ${icon.src}`).toBe(true);
      const { width, height } = pngSize(file);
      // declared sizes must be truthful (no invented dimensions)
      expect(icon.sizes).toBe(`${width}x${height}`);
      expect(icon.type).toBe('image/png');
      expect(Math.max(width, height)).toBeGreaterThanOrEqual(64);
      largest = Math.max(largest, width, height);
    }
    // Chrome/Edge installability needs at least one icon ≥144px
    expect(largest).toBeGreaterThanOrEqual(144);
  });

  it('index.html links the manifest and carries mobile/installability metadata', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'client/index.html'), 'utf8');
    expect(html).toContain('<link rel="manifest" href="/manifest.json" />');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('width=device-width');
    expect(html).toContain('name="theme-color"');
    expect(html).toContain('apple-mobile-web-app-capable');
    expect(fs.existsSync(path.join(process.cwd(), 'client/public/logo-app.png'))).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), 'client/public/logo-creator.png'))).toBe(true);
  });

  it('developer logo used by the About page exists and is a valid PNG', () => {
    const aboutPath = path.join(process.cwd(), 'client/public/logo-creator.png');
    const { width, height } = pngSize(aboutPath);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
  });
});

describe('service worker safety rules', () => {
  const sw = fs.readFileSync(path.join(process.cwd(), 'client/public/sw.js'), 'utf8');

  it('never caches /api responses (no sensitive data in caches)', () => {
    expect(sw).toContain("url.pathname.startsWith('/api/')");
    // the API branch returns before any cache interaction
    const apiGuard = sw.indexOf("url.pathname.startsWith('/api/')");
    const networkOnly = sw.indexOf('return;', apiGuard);
    const firstCachePut = sw.indexOf('cache.put');
    expect(networkOnly).toBeGreaterThan(-1);
    if (firstCachePut > -1) expect(networkOnly).toBeLessThan(firstCachePut);
    // no cache.addAll / match on api paths anywhere
    expect(sw).not.toMatch(/caches\.(open|match)\(\s*['"`]\/api/);
    expect(sw).not.toMatch(/cache\.put\(\s*['"`]\/api/);
  });

  it('precaches the app shell and implements update, push, click and sync handlers', () => {
    expect(sw).toContain("'/index.html'");
    expect(sw).toContain("'/manifest.json'");
    expect(sw).toContain('SKIP_WAITING');
    expect(sw).toContain("addEventListener('push'");
    expect(sw).toContain("addEventListener('notificationclick'");
    expect(sw).toContain("addEventListener('sync'");
    expect(sw).toContain('flush-queue');
    expect(sw).toContain('showNotification');
  });
});

describe('controlled synchronization queue API', () => {
  async function productAndPayload(cookie: string): Promise<Record<string, unknown>> {
    const p = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', cookie)
      .send({ code: `SYNC-${Math.floor(Math.random() * 1e8)}`, name: 'Sync product' });
    expect(p.status).toBe(201);
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', cookie)
      .send({ code: `SS${Math.floor(Math.random() * 1e8)}`, name: 'Sync supplier' });
    expect(sup.status).toBe(201);
    const pu = await request(app)
      .post('/api/purchases')
      .set('Cookie', cookie)
      .send({
        date: '2026-12-01',
        supplierId: sup.body.id,
        invoiceNo: `SYNCINV-${Math.floor(Math.random() * 1e8)}`,
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId: p.body.id, quantity: 5, unitCost: '10' }],
      });
    expect(pu.status).toBe(201);
    return {
      date: new Date().toISOString().slice(0, 10),
      paymentMode: 'cash',
      lines: [{ productId: p.body.id, quantity: 1, unitPrice: '25' }],
    };
  }

  it('applies an offline sale once and replays the same idempotency key', async () => {
    const c = await owner();
    const payload = await productAndPayload(c);
    const key = 'test-idem-key-0001';

    const first = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: key, opType: 'sale', clientId: 'web-offline-queue', payload });
    expect(first.status).toBe(200);
    expect(first.body.replayed).toBe(false);
    expect(first.body.status).toBe('applied');
    expect(first.body.result).toHaveProperty('saleId');

    const salesBefore = (
      getDb().prepare(`SELECT COUNT(*) AS n FROM sales WHERE tenant_id = 1`).get() as { n: number }
    ).n;

    // identical retry → replayed, NOT applied again (no double booking)
    const replay = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: key, opType: 'sale', clientId: 'web-offline-queue', payload });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.result).toEqual(first.body.result);

    const salesAfter = (
      getDb().prepare(`SELECT COUNT(*) AS n FROM sales WHERE tenant_id = 1`).get() as { n: number }
    ).n;
    expect(salesAfter).toBe(salesBefore);
  });

  it('detects payload conflicts on a reused idempotency key (409, nothing applied)', async () => {
    const c = await owner();
    const payload = await productAndPayload(c);
    const key = 'test-idem-key-conflict';
    const first = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: key, opType: 'sale', clientId: 'web', payload });
    expect(first.status).toBe(200);

    const salesAfterFirst = (
      getDb().prepare(`SELECT COUNT(*) AS n FROM sales`).get() as { n: number }
    ).n;

    const conflicting = { ...payload, paymentMode: 'credit' };
    const conflict = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: key, opType: 'sale', clientId: 'web', payload: conflicting });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe('sync_conflict');

    const salesAfterConflict = (
      getDb().prepare(`SELECT COUNT(*) AS n FROM sales`).get() as { n: number }
    ).n;
    expect(salesAfterConflict).toBe(salesAfterFirst); // conflict applied nothing
  });

  it('records failed operations and replays them instead of re-applying', async () => {
    const c = await owner();
    const key = 'test-idem-key-failed1';
    const badPayload = { date: 'not-a-date', paymentMode: 'cash', lines: [] };
    const fail = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: key, opType: 'sale', clientId: 'web', payload: badPayload });
    expect(fail.status).toBe(400);
    expect(fail.body.status).toBe('failed');

    // same key + same payload → replay of the failure (retry-safe, single record)
    const again = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: key, opType: 'sale', clientId: 'web', payload: badPayload });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.status).toBe('failed');
    const ops = (
      getDb().prepare(`SELECT COUNT(*) AS n FROM sync_operations WHERE idempotency_key = ?`).get(key) as {
        n: number;
      }
    ).n;
    expect(ops).toBe(1);
  });

  it('rejects malformed operations (short keys, unknown types)', async () => {
    const c = await owner();
    const shortKey = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: 'short', opType: 'sale', clientId: 'x', payload: {} });
    expect(shortKey.status).toBe(400);
    const badType = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: 'long-enough-key', opType: 'transfer', clientId: 'x', payload: {} });
    expect(badType.status).toBe(400);
  });

  it('enforces roles: staff may sync sales but never expenses', async () => {
    const c = await owner();
    const staff = await login('staff1@t1.local', 'Passw0rd1!');
    const payload = await productAndPayload(c);

    const sale = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', staff)
      .send({ idempotencyKey: 'staff-sale-key-01', opType: 'sale', clientId: 'web', payload });
    expect(sale.status).toBe(200);

    const expense = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', staff)
      .send({
        idempotencyKey: 'staff-exp-key-001',
        opType: 'expense',
        clientId: 'web',
        payload: { date: '2026-12-19', categoryId: 1, amount: '5', description: 'nope' },
      });
    expect(expense.status).toBe(403);
  });

  it('keeps the operation log private to its owner user', async () => {
    const c = await owner();
    const payload = await productAndPayload(c);
    await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: 'privacy-key-0001', opType: 'sale', clientId: 'web', payload });

    const mine = await request(app).get('/api/sync/operations').set('Cookie', c);
    expect(mine.status).toBe(200);
    expect(mine.body.operations.length).toBeGreaterThanOrEqual(1);

    const staff = await login('staff1@t1.local', 'Passw0rd1!');
    const theirs = await request(app).get('/api/sync/operations').set('Cookie', staff);
    expect(theirs.status).toBe(200);
    expect(theirs.body.operations.length).toBe(0); // owner's rows are not visible
  });

  it('gates sync behind the pwa_offline module (503 when unavailable)', async () => {
    const c = await owner();
    const db = getDb();
    db.prepare(`UPDATE modules SET availability = 'unavailable' WHERE code = 'pwa_offline'`).run();
    const blocked = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: 'module-gate-key1', opType: 'sale', clientId: 'web', payload: {} });
    expect(blocked.status).toBe(503);
    db.prepare(`UPDATE modules SET availability = 'available' WHERE code = 'pwa_offline'`).run();
    const allowed = await request(app)
      .post('/api/sync/operations')
      .set('Cookie', c)
      .send({ idempotencyKey: 'module-gate-key2', opType: 'sale', clientId: 'web', payload: {} });
    expect([200, 400]).toContain(allowed.status); // gate passed (payload itself may be invalid)
  });
});

describe('About the Developer page data', () => {
  it('serves app info, the fixed developer block and a configurable LinkedIn URL', async () => {
    const c = await owner();
    const res = await request(app).get('/api/about').set('Cookie', c);
    expect(res.status).toBe(200);
    expect(res.body.app.name).toBe('Nik SmartCount');
    expect(res.body.app.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(res.body.app.mission.length).toBeGreaterThan(10);
    expect(res.body.developer.name).toBe('Ahmad Najeem Nik');
    expect(res.body.developer.nameFa).toBe('احمد نجیم نیک');
    expect(res.body.developer.roles).toEqual([
      'Business Software Developer',
      'Integrated Financial Systems Developer',
      'Business Management Automation Specialist',
    ]);
    expect(res.body.developer.descriptionFa).toContain('توسعه‌دهنده');
    expect(res.body.developer.logoUrl).toBe('/logo-creator.png');
    expect(res.body.developer.linkedinUrl).toBe(''); // not invented until configured
    expect(res.body.copyright).toContain('Nik SmartCount');
  });

  it('validates the LinkedIn URL and persists only linkedin.com profiles', async () => {
    const c = await owner();
    const bad = await request(app)
      .put('/api/about/linkedin')
      .set('Cookie', c)
      .send({ linkedinUrl: 'https://evil.example.com/x' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_linkedin_url');

    const good = await request(app)
      .put('/api/about/linkedin')
      .set('Cookie', c)
      .send({ linkedinUrl: 'https://www.linkedin.com/in/ahmad-najeem-nik' });
    expect(good.status).toBe(200);
    expect(good.body.linkedinUrl).toBe('https://www.linkedin.com/in/ahmad-najeem-nik');

    const reread = await request(app).get('/api/about').set('Cookie', c);
    expect(reread.body.developer.linkedinUrl).toBe('https://www.linkedin.com/in/ahmad-najeem-nik');
  });
});
