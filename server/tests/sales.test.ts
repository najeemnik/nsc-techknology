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

/** Post a cash purchase of `qty` units at `unitCost` (with optional serials). */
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

async function registerBalance(cookie: string, name: string): Promise<string> {
  const res = await request(app).get('/api/accounting/registers').set('Cookie', cookie);
  expect(res.status).toBe(200);
  const reg = (res.body.registers as { name: string; balance: string }[]).find((r) => r.name === name);
  expect(reg).toBeTruthy();
  return reg!.balance;
}

async function journalEntry(cookie: string, sourceModule: string) {
  const res = await request(app).get('/api/accounting/journal').set('Cookie', cookie);
  expect(res.status).toBe(200);
  const entries = res.body.entries as {
    id: number;
    sourceModule: string;
    lines: { accountCode: string; side: string; amount: string; partyType?: string | null }[];
  }[];
  const match = entries.filter((e) => e.sourceModule === sourceModule);
  return match.length > 0 ? match[match.length - 1] : undefined;
}

function balanced(entry: { lines: { side: string; amount: string }[] }): boolean {
  let dr = 0;
  let cr = 0;
  for (const l of entry.lines) {
    const v = Number(l.amount);
    if (l.side === 'debit') dr += v;
    else cr += v;
  }
  return Math.abs(dr - cr) < 1e-9;
}

async function stockQty(cookie: string, productId: number, ownership = 'owned'): Promise<number> {
  const res = await request(app)
    .get(`/api/inventory/stock?productId=${productId}&ownership=${ownership}`)
    .set('Cookie', cookie);
  expect(res.status).toBe(200);
  const rows = res.body.stock as { quantity: number }[];
  return rows.reduce((a, r) => a + r.quantity, 0);
}

async function arTotal(cookie: string, customerId: number): Promise<string> {
  const res = await request(app).get(`/api/customers/${customerId}/statement`).set('Cookie', cookie);
  expect(res.status).toBe(200);
  const items = res.body.openItems as { openAmount: string }[];
  return items.reduce((a, i) => a + Number(i.openAmount), 0).toFixed(6);
}

async function createCustomer(cookie: string, name = 'Walk Buyer'): Promise<number> {
  const res = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({ name, phone: `555${Math.floor(Math.random() * 1e6)}` });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

describe('sales types: cash, credit, partial, installment', () => {
  it('cash sale moves stock, cash and the journal atomically', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '500' });
    await quickPurchase(owner, productId, 10, '300');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        lines: [{ productId, quantity: 2, unitPrice: '500' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.status).toBe('completed');
    expect(sale.body.total).toBe('1000');
    expect(sale.body.paid).toBe('1000');

    expect(await stockQty(owner, productId)).toBe(8);
    const cashAfter = await registerBalance(owner, 'Cash on Hand');
    expect(Number(cashAfter) - Number(cashBefore)).toBe(1000);

    const entry = await journalEntry(owner, 'sales');
    expect(entry).toBeTruthy();
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '4100' && l.side === 'credit' && l.amount === '1000')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '1010' && l.side === 'debit')).toBe(true);
    // COGS legs: Dr5100 600 / Cr1200 600
    expect(entry!.lines.some((l) => l.accountCode === '5100' && l.side === 'debit' && l.amount === '600')).toBe(true);
  });

  it('credit sale creates AR with no cash movement', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');
    const customerId = await createCustomer(owner, 'Credit Customer');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId, quantity: 3, unitPrice: '200' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe('600');
    expect(sale.body.paid).toBe('0');

    expect(await registerBalance(owner, 'Cash on Hand')).toBe(cashBefore);
    expect(await arTotal(owner, customerId)).toBe('600.000000');

    const entry = await journalEntry(owner, 'sales');
    expect(balanced(entry!)).toBe(true);
    const ar = entry!.lines.find((l) => l.accountCode === '1100');
    expect(ar).toMatchObject({ side: 'debit', amount: '600' });
  });

  it('partial sale records paid and due, then a customer receipt settles FIFO', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');
    const customerId = await createCustomer(owner, 'Partial Customer');

    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'partial',
        customerId,
        payments: [{ amount: '250' }],
        lines: [{ productId, quantity: 4, unitPrice: '200' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe('800');
    expect(sale.body.paid).toBe('250');
    expect(await arTotal(owner, customerId)).toBe('550.000000');

    const receipt = await request(app)
      .post(`/api/customers/${customerId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-06', amount: '550', currency: 'AFN', kind: 'payment' });
    expect(receipt.status).toBe(201);
    expect(receipt.body.appliedFunc).toBe('550');
    expect(await arTotal(owner, customerId)).toBe('0.000000');

    const entry = await journalEntry(owner, 'sales');
    expect(balanced(entry!)).toBe(true);
  });

  it('installment sales persist payment mode and due date', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 3, '100');
    const customerId = await createCustomer(owner, 'Installment Customer');

    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'installment',
        dueDate: '2026-12-20',
        customerId,
        payments: [{ amount: '300' }],
        lines: [{ productId, quantity: 3, unitPrice: '400' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.paid).toBe('300');

    const list = await request(app).get('/api/sales').set('Cookie', owner);
    const row = (list.body.sales as { saleNo: number; paymentMode: string; paid: string }[])[0];
    expect(row.paymentMode).toBe('installment');
    const db = getDb();
    const due = db.prepare('SELECT due_date, payment_mode FROM sales WHERE id = ?').get(sale.body.saleId) as {
      due_date: string;
      payment_mode: string;
    };
    expect(due.due_date).toBe('2026-12-20');
    expect(due.payment_mode).toBe('installment');
  });
});

describe('pricing, discounts, trade-ins and services', () => {
  it('POS lookup exposes retail/wholesale defaults but never cost', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '500', wholesalePrice: '400', barcode: 'BC-1' });
    await quickPurchase(owner, productId, 2, '300');

    const retail = await request(app).get('/api/sales/pos/lookup?barcode=BC-1').set('Cookie', owner);
    expect(retail.status).toBe(200);
    expect(retail.body.prices.default).toBe('500');
    expect(JSON.stringify(retail.body)).not.toContain('300'); // no purchase cost leak

    const wholesale = await request(app).get('/api/sales/pos/lookup?barcode=BC-1&channel=wholesale').set('Cookie', owner);
    expect(wholesale.body.prices.default).toBe('400');
    expect(wholesale.body.stock.quantity).toBe(2);
  });

  it('order discount is applied pro-rata across lines', async () => {
    const owner = await ownerCookie();
    const p1 = await createProduct(owner);
    const p2 = await createProduct(owner);
    await quickPurchase(owner, p1, 5, '100');
    await quickPurchase(owner, p2, 5, '100');

    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        discount: '50',
        lines: [
          { productId: p1, quantity: 2, unitPrice: '200' },
          { productId: p2, quantity: 2, unitPrice: '300' },
        ],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe('950'); // 1000 − 50 order discount
    const detail = await request(app).get(`/api/sales/${sale.body.saleId}`).set('Cookie', owner);
    // line_total keeps the line-level figure; the order discount lives on the header
    const lines = detail.body.lines as { lineTotal: string }[];
    const sum = lines.reduce((a, l) => a + Number(l.lineTotal), 0);
    expect(sum).toBe(1000);
    expect(detail.body.sale.discountTotal).toBe('50');
    // the journal recognizes revenue AFTER the discount
    const entry = await journalEntry(owner, 'sales');
    expect(entry!.lines.some((l) => l.accountCode === '4100' && l.side === 'credit' && l.amount === '950')).toBe(true);
  });

  it('trade-in reduces the receivable and brings stock back in', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const tradeProductId = await createProduct(owner);
    await quickPurchase(owner, productId, 10, '100');
    await quickPurchase(owner, tradeProductId, 1, '50');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    // 800 total = 700 cash handed + 100 trade-in allowance
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        tendered: '700',
        tradeIn: { productId: tradeProductId, value: '100' },
        lines: [{ productId, quantity: 8, unitPrice: '100' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe('800');
    expect(sale.body.paid).toBe('800'); // 700 cash + 100 trade-in
    // trade-in unit is back in stock
    expect(await stockQty(owner, tradeProductId)).toBe(2);
    const entry = await journalEntry(owner, 'sales');
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '1200' && l.side === 'debit' && l.amount === '100')).toBe(true);
    const cashAfter = await registerBalance(owner, 'Cash on Hand');
    expect(Number(cashAfter) - Number(cashBefore)).toBe(700); // cash kept, no change due
  });

  it('service sales recognize service revenue without touching stock', async () => {
    const owner = await ownerCookie();
    const cashBefore = await registerBalance(owner, 'Cash on Hand');
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        lines: [{ kind: 'service', description: 'Installation', quantity: 1, unitPrice: '250' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe('250');
    const entry = await journalEntry(owner, 'sales');
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '4200' && l.side === 'credit' && l.amount === '250')).toBe(true);
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(250);
  });
});

describe('suspended sales and quotations', () => {
  it('suspended sale changes no stock; completing posts stock and journal once', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 4, '100');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const draft = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        suspended: true,
        lines: [{ productId, quantity: 2, unitPrice: '300' }],
      });
    expect(draft.status).toBe(201);
    expect(draft.body.status).toBe('suspended');
    expect(await stockQty(owner, productId)).toBe(4); // untouched
    expect(await registerBalance(owner, 'Cash on Hand')).toBe(cashBefore);

    const done = await request(app)
      .post(`/api/sales/${draft.body.saleId}/complete`)
      .set('Cookie', owner)
      .send({ tendered: '600' });
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('completed');
    expect(await stockQty(owner, productId)).toBe(2);
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(600);
    const entry = await journalEntry(owner, 'sales');
    expect(balanced(entry!)).toBe(true);

    // completing again → 409
    const again = await request(app)
      .post(`/api/sales/${draft.body.saleId}/complete`)
      .set('Cookie', owner)
      .send({ tendered: '600' });
    expect(again.status).toBe(409);
  });

  it('suspended draft can be deleted without side effects', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 4, '100');
    const draft = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        suspended: true,
        lines: [{ productId, quantity: 2, unitPrice: '300' }],
      });
    expect(draft.status).toBe(201);
    const del = await request(app).delete(`/api/sales/${draft.body.saleId}`).set('Cookie', owner);
    expect(del.status).toBe(200);
    expect(await stockQty(owner, productId)).toBe(4);
    // deleting a completed sale is forbidden
    const completed = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({ date: '2026-12-05', paymentMode: 'cash', lines: [{ productId, quantity: 1, unitPrice: '300' }] });
    const del2 = await request(app).delete(`/api/sales/${completed.body.saleId}`).set('Cookie', owner);
    expect(del2.status).toBe(409);
  });

  it('quotation converts to a sale exactly once; cancelled quotes cannot convert', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');

    const quote = await request(app)
      .post('/api/sales/quotations')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        lines: [{ productId, quantity: 2, unitPrice: '350' }],
      });
    expect(quote.status).toBe(201);
    expect(quote.body.total).toBe('700');

    const converted = await request(app)
      .post(`/api/sales/quotations/${quote.body.quoteId}/convert`)
      .set('Cookie', owner)
      .send({ paymentMode: 'cash' });
    expect(converted.status).toBe(201);
    expect(converted.body.total).toBe('700');
    expect(await stockQty(owner, productId)).toBe(3);

    const again = await request(app)
      .post(`/api/sales/quotations/${quote.body.quoteId}/convert`)
      .set('Cookie', owner)
      .send({ paymentMode: 'cash' });
    expect(again.status).toBe(409);

    const q2 = await request(app)
      .post('/api/sales/quotations')
      .set('Cookie', owner)
      .send({ date: '2026-12-05', lines: [{ productId, quantity: 1, unitPrice: '350' }] });
    const cancel = await request(app)
      .post(`/api/sales/quotations/${q2.body.quoteId}/cancel`)
      .set('Cookie', owner);
    expect(cancel.status).toBe(200);
    const convertCancelled = await request(app)
      .post(`/api/sales/quotations/${q2.body.quoteId}/convert`)
      .set('Cookie', owner)
      .send({ paymentMode: 'cash' });
    expect(convertCancelled.status).toBe(409);
  });
});

describe('idempotency, roles and concurrency', () => {
  it('duplicate client_ref returns the original sale instead of double-posting', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');
    const payload = {
      date: '2026-12-05',
      paymentMode: 'cash',
      clientRef: 'POS-REF-1',
      lines: [{ productId, quantity: 1, unitPrice: '300' }],
    };
    const first = await request(app).post('/api/sales').set('Cookie', owner).send(payload);
    expect(first.status).toBe(201);
    const second = await request(app).post('/api/sales').set('Cookie', owner).send(payload);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect(second.body.saleId).toBe(first.body.saleId);
    expect(await stockQty(owner, productId)).toBe(4); // issued once
  });

  it('staff can sell but never sees cost or profit', async () => {
    const owner = await ownerCookie();
    const staff = await staffCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');

    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', staff)
      .send({ date: '2026-12-05', paymentMode: 'cash', lines: [{ productId, quantity: 1, unitPrice: '300' }] });
    expect(sale.status).toBe(201);
    expect(sale.body).not.toHaveProperty('totalCost');
    expect(sale.body).not.toHaveProperty('grossProfit');
    expect(sale.body).not.toHaveProperty('cogs');
    expect(sale.body).not.toHaveProperty('margin');

    const detail = await request(app).get(`/api/sales/${sale.body.saleId}`).set('Cookie', staff);
    expect(detail.status).toBe(200);
    expect(detail.body.sale).not.toHaveProperty('totalCost');
    expect(detail.body.lines[0]).not.toHaveProperty('cogs');

    const ownerDetail = await request(app).get(`/api/sales/${sale.body.saleId}`).set('Cookie', owner);
    expect(ownerDetail.body.sale).toHaveProperty('totalCost');
    expect(ownerDetail.body.lines[0]).toHaveProperty('cogs');
  });

  it('simultaneous sales of the same serial: exactly one wins', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { trackSerials: true });
    await quickPurchase(owner, productId, 1, '300', ['RACE-SN-1']);

    const payload = {
      date: '2026-12-05',
      paymentMode: 'cash',
      lines: [{ productId, quantity: 1, unitPrice: '500', serials: ['RACE-SN-1'] }],
    };
    const [a, b] = await Promise.all([
      request(app).post('/api/sales').set('Cookie', owner).send(payload),
      request(app).post('/api/sales').set('Cookie', owner).send(payload),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    expect(await stockQty(owner, productId)).toBe(0);
  });

  it('tracked products require exact serials on sale', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { trackSerials: true });
    await quickPurchase(owner, productId, 2, '300', ['SN-A', 'SN-B']);
    const missing = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({ date: '2026-12-05', paymentMode: 'cash', lines: [{ productId, quantity: 1, unitPrice: '500' }] });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('serials_required');
    const wrong = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        lines: [{ productId, quantity: 2, unitPrice: '500', serials: ['SN-A'] }],
      });
    expect(wrong.status).toBe(400);
  });
});

describe('customer advances and POS helpers', () => {
  it('advance payment credits 2150 and applies against a sale', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');
    const customerId = await createCustomer(owner, 'Advance Customer');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const adv = await request(app)
      .post(`/api/customers/${customerId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-04', amount: '500', currency: 'AFN', kind: 'advance' });
    expect(adv.status).toBe(201);
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(500);
    expect(await arTotal(owner, customerId)).toBe('0.000000'); // no AR yet

    // advance sits as a credit balance on the customer statement
    const st = await request(app).get(`/api/customers/${customerId}/statement`).set('Cookie', owner);
    expect(Number(st.body.advanceBalance)).toBe(500);

    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId, quantity: 2, unitPrice: '200' }],
      });
    expect(sale.status).toBe(201);
    expect(await arTotal(owner, customerId)).toBe('400.000000');

    const applied = await request(app)
      .post(`/api/customers/${customerId}/advances/apply`)
      .set('Cookie', owner)
      .send({ paymentId: adv.body.paymentId, saleIds: [sale.body.saleId] });
    expect(applied.status).toBe(200);
    expect(applied.body.appliedFunc).toBe('400');
    expect(await arTotal(owner, customerId)).toBe('0.000000');
    const st2 = await request(app).get(`/api/customers/${customerId}/statement`).set('Cookie', owner);
    expect(Number(st2.body.advanceBalance)).toBe(100);
  });

  it('POS recent returns fresh customers and fast-moving products', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 10, '100');
    const customerId = await createCustomer(owner, 'Recent Customer');
    await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        customerId,
        lines: [{ productId, quantity: 3, unitPrice: '200' }],
      });
    const res = await request(app).get('/api/sales/pos/recent').set('Cookie', owner);
    expect(res.status).toBe(200);
    expect((res.body.customers as { id: number }[]).some((c) => c.id === customerId)).toBe(true);
    expect((res.body.products as { id: number }[]).some((p) => p.id === productId)).toBe(true);
  });

  it('financial rollback: a failed sale leaves stock, cash and journal untouched', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { trackSerials: true });
    await quickPurchase(owner, productId, 2, '300', ['RB-1', 'RB-2']);
    const cashBefore = await registerBalance(owner, 'Cash on Hand');
    const journalCountBefore = (
      getDb().prepare(`SELECT COUNT(*) n FROM journal_entries WHERE source_module = 'sales'`).get() as { n: number }
    ).n;

    // second sale references a serial that is not in stock → whole tx must roll back
    const bad = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        lines: [
          { productId, quantity: 1, unitPrice: '500', serials: ['RB-1'] },
          { productId, quantity: 1, unitPrice: '500', serials: ['MISSING'] },
        ],
      });
    expect(bad.status).toBe(404);
    expect(await stockQty(owner, productId)).toBe(2);
    expect(await registerBalance(owner, 'Cash on Hand')).toBe(cashBefore);
    const journalCountAfter = (
      getDb().prepare(`SELECT COUNT(*) n FROM journal_entries WHERE source_module = 'sales'`).get() as { n: number }
    ).n;
    expect(journalCountAfter).toBe(journalCountBefore);
  });

  it('sales list and history expose status filters', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');
    await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({ date: '2026-12-05', paymentMode: 'cash', lines: [{ productId, quantity: 1, unitPrice: '200' }] });
    const all = await request(app).get('/api/sales').set('Cookie', owner);
    expect(all.status).toBe(200);
    expect(all.body.sales.length).toBeGreaterThanOrEqual(1);
    const completed = await request(app).get('/api/sales?status=completed').set('Cookie', owner);
    expect(
      (completed.body.sales as { status: string }[]).every((s) => s.status === 'completed'),
    ).toBe(true);
    const suspendedList = await request(app).get('/api/sales?status=suspended').set('Cookie', owner);
    expect(suspendedList.body.sales).toHaveLength(0);
  });
});

describe('multi-currency, split payments and change', () => {
  it('USD credit sale converts to functional at the FX rate', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 10, '100');
    const fx = await request(app)
      .post('/api/accounting/fx-rates')
      .set('Cookie', owner)
      .send({ currency: 'USD', date: '2026-12-07', rate: '70' });
    expect(fx.status).toBe(201);
    const customerId = await createCustomer(owner, 'USD Buyer');
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-07',
        currency: 'USD',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId, quantity: 2, unitPrice: '10' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.currency).toBe('USD');
    expect(sale.body.total).toBe('20');
    expect(sale.body.due).toBe('20');
    const entry = await journalEntry(owner, 'sales');
    expect(entry).toBeTruthy();
    expect(balanced(entry!)).toBe(true);
    // 20 USD x 70 = 1400 AFN functional on both AR and revenue
    expect(
      entry!.lines.some(
        (l) => l.accountCode === '1100' && l.side === 'debit' && l.amount === '20' && l.amountFunc === '1400' && l.currency === 'USD',
      ),
    ).toBe(true);
    expect(
      entry!.lines.some(
        (l) => l.accountCode === '4100' && l.side === 'credit' && l.amount === '20' && l.amountFunc === '1400' && l.currency === 'USD',
      ),
    ).toBe(true);
    // COGS comes from AFN cost layers (2 x 100) and stays functional
    expect(entry!.lines.some((l) => l.accountCode === '5100' && l.side === 'debit' && l.amountFunc === '200')).toBe(true);
    // functional balance across mixed currencies
    const funcDr = entry!.lines.filter((l) => l.side === 'debit').reduce((a, l) => a + Number(l.amountFunc), 0);
    const funcCr = entry!.lines.filter((l) => l.side === 'credit').reduce((a, l) => a + Number(l.amountFunc), 0);
    expect(funcDr).toBe(funcCr);
    // the customer statement open item is functional-currency exact
    expect(await arTotal(owner, customerId)).toBe('1400.000000');
  });

  it('split payments across two registers settle a cash sale exactly', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '300' });
    await quickPurchase(owner, productId, 10, '100');
    const reg2 = await request(app)
      .post('/api/accounting/registers')
      .set('Cookie', owner)
      .send({ name: 'Second Till', kind: 'cash' });
    expect(reg2.status).toBe(201);
    const regs = (
      (await request(app).get('/api/accounting/registers').set('Cookie', owner)).body.registers as {
        id: number;
        name: string;
      }[]
    );
    const mainReg = regs.find((r) => r.name === 'Cash on Hand');
    const secondReg = regs.find((r) => r.name === 'Second Till');
    expect(mainReg).toBeTruthy();
    expect(secondReg).toBeTruthy();
    const before1 = await registerBalance(owner, 'Cash on Hand');
    const before2 = await registerBalance(owner, 'Second Till');
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-07',
        paymentMode: 'cash',
        lines: [{ productId, quantity: 1, unitPrice: '300' }],
        payments: [
          { registerId: mainReg!.id, amount: '120' },
          { registerId: secondReg!.id, amount: '180' },
        ],
      });
    expect(sale.status).toBe(201);
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(before1)).toBe(120);
    expect(Number(await registerBalance(owner, 'Second Till')) - Number(before2)).toBe(180);
    const entry = await journalEntry(owner, 'sales');
    expect(entry).toBeTruthy();
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '4100' && l.side === 'credit' && l.amount === '300')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '5100' && l.side === 'debit' && l.amount === '100')).toBe(true);
  });

  it('overpayment returns change and the register only receives the total', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '300' });
    await quickPurchase(owner, productId, 10, '100');
    const before = await registerBalance(owner, 'Cash on Hand');
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-07',
        paymentMode: 'cash',
        tendered: '500',
        lines: [{ productId, quantity: 1, unitPrice: '300' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.change).toBe('200');
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(before)).toBe(300);
    const entry = await journalEntry(owner, 'sales');
    expect(entry).toBeTruthy();
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '1010' && l.side === 'debit' && l.amount === '300')).toBe(true);
  });

  it('suspended draft with a trade-in completes with stock, cash and journal tied out', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { retailPrice: '300' });
    const tradeProductId = await createProduct(owner, { retailPrice: '50' });
    await quickPurchase(owner, productId, 10, '100');
    const before = await registerBalance(owner, 'Cash on Hand');
    const draft = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-07',
        paymentMode: 'cash',
        suspended: true,
        lines: [{ productId, quantity: 1, unitPrice: '300' }],
        tradeIn: { productId: tradeProductId, condition: 'used', value: '100' },
      });
    expect(draft.status).toBe(201);
    expect(draft.body.status).toBe('suspended');
    expect(await stockQty(owner, productId)).toBe(10); // a draft issues nothing
    // completing without re-supplying the trade-in is refused
    const missing = await request(app)
      .post(`/api/sales/${draft.body.saleId}/complete`)
      .set('Cookie', owner)
      .send({});
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('trade_in_required');
    const done = await request(app)
      .post(`/api/sales/${draft.body.saleId}/complete`)
      .set('Cookie', owner)
      .send({ tradeIn: { productId: tradeProductId, condition: 'used', value: '100' } });
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('completed');
    expect(await stockQty(owner, productId)).toBe(9);
    expect(await stockQty(owner, tradeProductId)).toBe(1);
    // cash covers 300 - 100 trade-in = 200
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(before)).toBe(200);
    const entry = await journalEntry(owner, 'sales');
    expect(entry).toBeTruthy();
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '4100' && l.side === 'credit' && l.amount === '300')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '1010' && l.side === 'debit' && l.amount === '200')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '5100' && l.side === 'debit' && l.amount === '100')).toBe(true);
  });
});
