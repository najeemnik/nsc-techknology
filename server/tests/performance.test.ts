import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb, withTransaction } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

/**
 * Phase 9 performance smoke: large catalogs, high-frequency POS, and report
 * generation over non-trivial data must complete well inside the test
 * timeout. Thresholds are deliberately generous (they guard against
 * accidental O(n²) regressions, not micro-benchmarks).
 */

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

const ownerCookie = () => login('owner1@t1.local', 'Passw0rd1');

beforeEach(() => {
  closeDb();
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T1', 't1')`).run();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner1@t1.local', ?, 'owner')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  app = createApp();
});

/** Bulk-insert a catalog directly (bypassing the API for speed). */
function seedCatalog(count: number): number {
  const db = getDb();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  const ins = db.prepare(
    `INSERT INTO products (tenant_id, code, name, retail_price, purchase_price) VALUES (?, ?, ?, ?, ?)`,
  );
  withTransaction(() => {
    for (let i = 1; i <= count; i++) {
      ins.run(t1.id, `PERF-${i}`, i % 100 === 0 ? `Rare Widget ${i}` : `Product ${i}`, '100', '60');
    }
  });
  return t1.id;
}

describe('performance smoke (Phase 9)', () => {
  it('large catalog: product listing and search stay fast with 1000 products', async () => {
    seedCatalog(1000);
    const owner = await ownerCookie();

    const t0 = Date.now();
    const all = await request(app).get('/api/inventory/products').set('Cookie', owner);
    const listMs = Date.now() - t0;
    expect(all.status).toBe(200);
    expect(all.body.products.length).toBeGreaterThan(0);
    expect(listMs).toBeLessThan(3000);

    const t1 = Date.now();
    const search = await request(app).get('/api/inventory/products?q=Rare').set('Cookie', owner);
    const searchMs = Date.now() - t1;
    expect(search.status).toBe(200);
    expect((search.body.products as unknown[]).length).toBe(10); // every 100th
    expect(searchMs).toBeLessThan(3000);

    // injection-shaped query must stay a fast literal search, not a table scan explosion
    const t2 = Date.now();
    const evil = await request(app)
      .get(`/api/inventory/products?q=${encodeURIComponent(`' OR '1'='1`)}`)
      .set('Cookie', owner);
    expect(evil.status).toBe(200);
    expect(Date.now() - t2).toBeLessThan(3000);

    // dashboard still answers with the catalog loaded
    const t3 = Date.now();
    const dash = await request(app).get('/api/dashboard').set('Cookie', owner);
    expect(dash.status).toBe(200);
    expect(Date.now() - t3).toBeLessThan(5000);
  }, 30000);

  it('high-frequency POS: 50 cash sales post with stock and ledger intact', async () => {
    const owner = await ownerCookie();
    // product + stock via API (keeps journal/stock wiring identical to production)
    const prod = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: 'POS-1', name: 'POS Item', purchasePrice: '60', retailPrice: '100' });
    expect(prod.status).toBe(201);
    const productId = prod.body.id as number;
    const supplier = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: 'POSSUP', name: 'POS Supplier', paymentTermsDays: 30 });
    const purchase = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: supplier.body.id,
        invoiceNo: 'POS-BULK',
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId, quantity: 200, unitCost: '60' }],
      });
    expect(purchase.status).toBe(201);

    const started = Date.now();
    for (let i = 0; i < 50; i++) {
      // eslint-disable-next-line no-await-in-loop
      const sale = await request(app)
        .post('/api/sales')
        .set('Cookie', owner)
        .send({
          date: '2026-12-02',
          paymentMode: 'cash',
          clientRef: `POS-${i}`,
          lines: [{ productId, quantity: 1, unitPrice: '100' }],
        });
      expect(sale.status).toBe(201);
    }
    const elapsed = Date.now() - started;
    // 50 full double-entry sales: generous ceiling, still catches O(n²)
    expect(elapsed).toBeLessThan(15000);

    // ledger + stock invariants after the burst
    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    const qty = (stock.body.stock as { quantity: number }[]).reduce((a, r) => a + r.quantity, 0);
    expect(qty).toBe(150); // 200 − 50

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.balanceSheet.balanced).toBe(true);

    const sales = getDb().prepare('SELECT COUNT(*) AS n FROM sales').get() as { n: number };
    expect(sales.n).toBe(50);
    const entries = getDb().prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number };
    expect(entries.n).toBeGreaterThanOrEqual(50); // purchase + 50 sales (+ opening? none)
  }, 40000);

  it('concurrent employees: 10 simultaneous cash sales keep stock and ledger exact', async () => {
    const owner = await ownerCookie();
    const prod = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: 'CONC-1', name: 'Concurrent Item', purchasePrice: '50', retailPrice: '80' });
    const productId = prod.body.id as number;
    const supplier = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: 'CONCSUP', name: 'Concurrent Supplier', paymentTermsDays: 30 });
    await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: supplier.body.id,
        invoiceNo: 'CONC-BULK',
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId, quantity: 100, unitCost: '50' }],
      });

    // ten "employees" submit sales at the same instant
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        request(app)
          .post('/api/sales')
          .set('Cookie', owner)
          .send({
            date: '2026-12-02',
            paymentMode: 'cash',
            clientRef: `CONC-${i}`,
            lines: [{ productId, quantity: 1, unitPrice: '80' }],
          }),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true); // no 5xx, no lost writes

    // stock must equal exactly what was actually posted (no phantom units)
    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    const qty = (stock.body.stock as { quantity: number }[]).reduce((a, r) => a + r.quantity, 0);
    const sales = getDb().prepare('SELECT COUNT(*) AS n FROM sales').get() as { n: number };
    expect(qty).toBe(100 - sales.n);

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.balanceSheet.balanced).toBe(true);
  }, 30000);

  it('large reports: sales, profit and inventory valuation over 200 documents', async () => {
    const owner = await ownerCookie();
    const prod = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: 'REP-1', name: 'Report Item', purchasePrice: '60', retailPrice: '100' });
    const productId = prod.body.id as number;
    const supplier = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: 'REPSUP', name: 'Report Supplier', paymentTermsDays: 30 });
    await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: supplier.body.id,
        invoiceNo: 'REP-BULK',
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId, quantity: 400, unitCost: '60' }],
      });

    // 200 sales to give the reports real volume
    for (let i = 0; i < 200; i++) {
      // eslint-disable-next-line no-await-in-loop
      const sale = await request(app)
        .post('/api/sales')
        .set('Cookie', owner)
        .send({
          date: '2026-12-02',
          paymentMode: 'cash',
          clientRef: `REP-${i}`,
          lines: [{ productId, quantity: 1, unitPrice: '100' }],
        });
      expect(sale.status).toBe(201);
    }

    for (const report of ['sales', 'profit', 'inventory-valuation', 'trial-balance']) {
      const t0 = Date.now();
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app)
        .get(`/api/reports/?report=${report}&format=json`)
        .set('Cookie', owner);
      expect(res.status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(5000);
    }

    // CSV export of the biggest report also completes quickly
    const t0 = Date.now();
    const csv = await request(app)
      .get('/api/reports/?report=sales&format=csv')
      .set('Cookie', owner);
    expect(csv.status).toBe(200);
    expect(String(csv.headers['content-type'])).toContain('csv');
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 60000);
});
