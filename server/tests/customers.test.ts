import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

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
const staffCookie = () => login('staff1@t1.local', 'Passw0rd1');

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
});

async function createProduct(cookie: string, overrides: Record<string, unknown> = {}): Promise<number> {
  skuSeq += 1;
  const res = await request(app)
    .post('/api/inventory/products')
    .set('Cookie', cookie)
    .send({ code: `SKU-${skuSeq}`, name: `Product ${skuSeq}`, ...overrides });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function createSupplier(cookie: string, name: string): Promise<number> {
  const res = await request(app)
    .post('/api/suppliers')
    .set('Cookie', cookie)
    .send({ code: `S${Math.floor(Math.random() * 1e8)}`, name, paymentTermsDays: 30 });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function quickPurchase(
  cookie: string,
  productId: number,
  qty: number,
  unitCost: string,
  serials?: string[],
): Promise<void> {
  const supplierId = await createSupplier(cookie, `Supplier ${Math.floor(Math.random() * 1e6)}`);
  const res = await request(app)
    .post('/api/purchases')
    .set('Cookie', cookie)
    .send({
      date: '2026-12-01',
      supplierId,
      invoiceNo: `INV-${Math.floor(Math.random() * 1e8)}`,
      currency: 'AFN',
      payment: { mode: 'cash' },
      lines: [{ productId, quantity: qty, unitCost, ...(serials ? { serials } : {}) }],
    });
  expect(res.status).toBe(201);
}

async function createCustomer(cookie: string, body: Record<string, unknown> = {}): Promise<number> {
  const res = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({ name: `Cust ${Math.floor(Math.random() * 1e8)}`, ...body });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function arTotal(cookie: string, customerId: number): Promise<string> {
  const res = await request(app).get(`/api/customers/${customerId}/statement`).set('Cookie', cookie);
  expect(res.status).toBe(200);
  const items = res.body.openItems as { openAmount: string }[];
  return items.reduce((a, i) => a + Number(i.openAmount), 0).toFixed(6);
}

describe('customer records: contact, categories, history endpoints', () => {
  it('creates and filters customers with contact info and categories', async () => {
    const owner = await ownerCookie();
    const id = await createCustomer(owner, {
      phone: '5551234',
      email: 'buyer@shop.test',
      address: 'Kabul Rd 1',
      category: 'Retail',
      paymentTermsDays: 15,
      creditLimit: '5000',
    });
    const detail = await request(app).get(`/api/customers/${id}`).set('Cookie', owner);
    expect(detail.status).toBe(200);
    expect(detail.body.customer).toMatchObject({
      phone: '5551234',
      email: 'buyer@shop.test',
      category: 'Retail',
      paymentTermsDays: 15,
      creditLimit: '5000',
    });

    const list = await request(app).get('/api/customers?category=Retail').set('Cookie', owner);
    expect(list.status).toBe(200);
    expect((list.body.customers as { id: number }[]).map((c) => c.id)).toContain(id);

    const other = await createCustomer(owner, { category: 'Wholesale' });
    const filtered = await request(app).get('/api/customers?category=Retail').set('Cookie', owner);
    expect((filtered.body.customers as { id: number }[]).map((c) => c.id)).toContain(id);
    expect((filtered.body.customers as { id: number }[]).map((c) => c.id)).not.toContain(other);

    const patched = await request(app)
      .patch(`/api/customers/${id}`)
      .set('Cookie', owner)
      .send({ category: 'VIP', email: 'vip@shop.test' });
    expect(patched.status).toBe(200);
    const after = await request(app).get(`/api/customers/${id}`).set('Cookie', owner);
    expect(after.body.customer.category).toBe('VIP');
    expect(after.body.customer.email).toBe('vip@shop.test');
  });

  it('exposes purchase history, payment history and outstanding balances', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '500' });
    await quickPurchase(owner, productId, 10, '300');
    const customerId = await createCustomer(owner);

    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId, quantity: 2, unitPrice: '500' }],
      });
    expect(sale.status).toBe(201);

    const history = await request(app).get(`/api/customers/${customerId}/sales`).set('Cookie', owner);
    expect(history.status).toBe(200);
    expect(history.body.sales).toHaveLength(1);
    expect(history.body.sales[0].total).toBe('1000');
    expect(history.body.sales[0].outstandingFunc).toBe('1000');

    // outstanding balance = statement open items
    expect(await arTotal(owner, customerId)).toBe('1000.000000');

    // settle half via a customer receipt → payment history records it
    const receipt = await request(app)
      .post(`/api/customers/${customerId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-11', amount: '400', currency: 'AFN', kind: 'payment' });
    expect(receipt.status).toBe(201);
    const payments = await request(app).get(`/api/customers/${customerId}/payments`).set('Cookie', owner);
    expect(payments.status).toBe(200);
    expect(payments.body.payments).toHaveLength(1);
    expect(payments.body.payments[0].amount).toBe('400');
    expect(await arTotal(owner, customerId)).toBe('600.000000');
  });

  it('lists installment schedules with due dates and overdue flags', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '100' });
    await quickPurchase(owner, productId, 10, '50');
    const customerId = await createCustomer(owner);
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        paymentMode: 'installment',
        customerId,
        lines: [{ productId, quantity: 3, unitPrice: '100' }],
      });
    expect(sale.status).toBe(201);
    const sched = await request(app).get(`/api/customers/${customerId}/installments`).set('Cookie', owner);
    expect(sched.status).toBe(200);
    expect(sched.body.installments).toHaveLength(1);
    const row = sched.body.installments[0];
    expect(row.total).toBe('300');
    expect(row.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(row.outstandingFunc).toBe('300');
    expect(row.overdue).toBe(false); // due in the future
  });

  it('aggregates warranty and return history for the customer', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '400', trackSerials: true, warrantyMonths: 6 });
    await quickPurchase(owner, productId, 1, '200', ['HIST-SN-1']);
    const customerId = await createCustomer(owner);
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        paymentMode: 'cash',
        customerId,
        lines: [{ productId, quantity: 1, unitPrice: '400', serials: ['HIST-SN-1'] }],
      });
    expect(sale.status).toBe(201);
    const lines = await request(app)
      .get(`/api/returns/sales/${sale.body.saleId}/lines`)
      .set('Cookie', owner);
    expect(lines.status).toBe(200);
    const saleLineId = lines.body.lines[0].saleLineId as number;
    const ret = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId: sale.body.saleId,
        date: '2026-12-12',
        reason: 'customer changed mind',
        settlement: 'credit_note',
        lines: [{ saleLineId, quantity: 1, serials: ['HIST-SN-1'] }],
      });
    expect(ret.status).toBe(201);

    const history = await request(app).get(`/api/customers/${customerId}/history`).set('Cookie', owner);
    expect(history.status).toBe(200);
    expect(history.body.returns).toHaveLength(1);
    expect(history.body.warranties).toHaveLength(1);
    expect(history.body.warranties[0].type).toBe('store');
    expect(history.body.warranties[0].serial).toBe('HIST-SN-1');
  });
});

describe('customer-specific prices and credit limits', () => {
  it('applies a customer-specific price over the channel default', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '500', wholesalePrice: '400' });
    await quickPurchase(owner, productId, 10, '200');
    const customerId = await createCustomer(owner);

    const set = await request(app)
      .post(`/api/customers/${customerId}/prices`)
      .set('Cookie', owner)
      .send({ productId, price: '450' });
    expect(set.status).toBe(201);

    // sale without an explicit unitPrice picks up the customer price
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        paymentMode: 'cash',
        customerId,
        lines: [{ productId, quantity: 2 }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe('900'); // 2 × 450, not 2 × 500

    const prices = await request(app).get(`/api/customers/${customerId}/prices`).set('Cookie', owner);
    expect(prices.status).toBe(200);
    expect(prices.body.prices[0]).toMatchObject({ productId, price: '450' });
  });

  it('enforces the credit limit across outstanding balances', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '100' });
    await quickPurchase(owner, productId, 50, '50');
    const customerId = await createCustomer(owner, { creditLimit: '1000' });

    const first = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId, quantity: 7, unitPrice: '100' }],
      });
    expect(first.status).toBe(201); // 700 ≤ 1000

    const second = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId, quantity: 4, unitPrice: '100' }],
      });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('credit_limit_exceeded');

    // pay the balance down → the next sale fits again
    const receipt = await request(app)
      .post(`/api/customers/${customerId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-11', amount: '700', currency: 'AFN', kind: 'payment' });
    expect(receipt.status).toBe(201);
    const third = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-11',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId, quantity: 4, unitPrice: '100' }],
      });
    expect(third.status).toBe(201); // 400 ≤ 1000
    expect(await arTotal(owner, customerId)).toBe('400.000000');
  });
});

describe('supplier account management', () => {
  it('compares supplier prices and reports the payment schedule', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '500' });
    const supA = await createSupplier(owner, 'Cheap Vendor');
    const supB = await createSupplier(owner, 'Proud Vendor');

    for (const [supplierId, cost] of [
      [supA, '180'],
      [supB, '220'],
    ] as const) {
      const res = await request(app)
        .post('/api/purchases')
        .set('Cookie', owner)
        .send({
          date: '2026-12-01',
          supplierId,
          invoiceNo: `CMP-${supplierId}-${Math.floor(Math.random() * 1e6)}`,
          currency: 'AFN',
          payment: { mode: 'cash' },
          lines: [{ productId, quantity: 5, unitCost: cost }],
        });
      expect(res.status).toBe(201);
    }

    const cmp = await request(app)
      .get(`/api/suppliers/price-compare?productId=${productId}`)
      .set('Cookie', owner);
    expect(cmp.status).toBe(200);
    expect(cmp.body.quotes).toHaveLength(2);
    expect(cmp.body.quotes[0].costFunc).toBe('180'); // cheapest first
    expect(cmp.body.best.supplierId).toBe(supA);

    // payment schedule: open credit purchase shows on the supplier statement
    const supC = await createSupplier(owner, 'Credit Vendor');
    const creditBuy = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId: supC,
        invoiceNo: `CR-${Math.floor(Math.random() * 1e6)}`,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 3, unitCost: '200' }],
      });
    expect(creditBuy.status).toBe(201);
    const stmt = await request(app).get(`/api/suppliers/${supC}/statement`).set('Cookie', owner);
    expect(stmt.status).toBe(200);
    expect(stmt.body.dueItems.length).toBeGreaterThan(0);
    expect(stmt.body.dueItems[0]).toHaveProperty('dueDate');
    expect(stmt.body.dueItems[0].balance).toBe('600');
  });
});
