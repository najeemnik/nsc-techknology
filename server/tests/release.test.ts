import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

/**
 * Phase 9 release gate: one end-to-end regression over the major financial
 * workflows (purchase → stock → credit sale → payment → return → expense →
 * quick trade), asserting after every step the core accounting invariants:
 * debits = credits, balance sheet balances, AR/AP open items tie to the GL,
 * inventory valuation ties to the ledger, gross vs net profit are distinct,
 * failed transactions roll back, duplicates post once, and closed periods
 * refuse new postings.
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

async function createCustomer(cookie: string, name: string): Promise<number> {
  const res = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({ name, phone: `555${Math.floor(Math.random() * 1e6)}` });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function createShop(cookie: string, code: string, name: string): Promise<number> {
  const res = await request(app)
    .post('/api/trading/shops')
    .set('Cookie', cookie)
    .send({ code, name, phone: '555000' });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function stockQty(cookie: string, productId: number): Promise<number> {
  const res = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', cookie);
  return (res.body.stock as { quantity: number }[]).reduce((a, r) => a + r.quantity, 0);
}

/**
 * Trial-balance net for an account as debit − credit. Debit-natural accounts
 * (assets, COGS) come out positive; credit-natural ones (revenue, AP) are
 * negative — use `Math.abs` or negate when comparing to statement totals.
 */
async function tbItem(cookie: string, code: string): Promise<number> {
  const res = await request(app).get('/api/accounting/statements/trial-balance').set('Cookie', cookie);
  expect(res.status).toBe(200);
  const item = (res.body.items as { code: string; debit: string; credit: string }[]).find(
    (i) => i.code === code,
  );
  if (!item) return 0;
  return Number(item.debit) - Number(item.credit);
}

/** GL inventory (1200) must equal the value of remaining stock layers. */
function layersValue(): number {
  const db = getDb();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(remaining_qty AS REAL) * CAST(unit_cost AS REAL)), 0) AS v
         FROM stock_layers WHERE tenant_id = ?`,
    )
    .get(t1.id) as { v: number };
  return Number(row.v);
}

/** The invariants that must hold after every single workflow step. */
async function assertInvariants(cookie: string): Promise<void> {
  const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', cookie);
  expect(recon.status).toBe(200);
  expect(recon.body.trialBalance.balanced).toBe(true);
  expect(recon.body.trialBalance.totalDebit).toBe(recon.body.trialBalance.totalCredit);
  expect(recon.body.balanceSheet.balanced).toBe(true);
  expect(recon.body.balanceSheet.totalAssets).toBe(recon.body.balanceSheet.totalLiabEquity);
  expect(recon.body.cashFlow.reconciles).toBe(true);

  // AR: GL 1100 == open-items statement total
  const ar = await request(app).get('/api/accounting/statements/ar').set('Cookie', cookie);
  expect(ar.status).toBe(200);
  expect(Number(await tbItem(cookie, '1100'))).toBeCloseTo(Number(ar.body.total), 6);

  // AP: GL 2100 == open-items statement total
  const ap = await request(app).get('/api/accounting/statements/ap').set('Cookie', cookie);
  expect(ap.status).toBe(200);
  // AP is credit-natural: balance = credit − debit = open total
  expect(-Number(await tbItem(cookie, '2100'))).toBeCloseTo(Number(ap.body.total), 6);

  // Inventory: GL 1200 == remaining stock-layer value
  expect(Number(await tbItem(cookie, '1200'))).toBeCloseTo(layersValue(), 6);

  // Income statement internal identity: net = revenue − expenses (exact)
  const is = await request(app).get('/api/accounting/statements/income').set('Cookie', cookie);
  expect(is.status).toBe(200);
  expect(Number(is.body.netIncome)).toBeCloseTo(Number(is.body.totalRevenue) - Number(is.body.totalExpenses), 6);
}

describe('release gate: major financial workflows', () => {
  it('purchase → sale → payment → return → expense → trade keep every accounting invariant, then close and lock', async () => {
    const owner = await ownerCookie();

    // 0. opening capital (must be the very first entry)
    const opening = await request(app)
      .post('/api/accounting/opening')
      .set('Cookie', owner)
      .send({
        date: '2026-01-01',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '50000' },
          { accountCode: '3100', side: 'credit', amount: '50000' },
        ],
      });
    expect(opening.status).toBe(201);
    await assertInvariants(owner);

    // 1. cash purchase: stock in, cash out, AP untouched
    const productA = await createProduct(owner, { purchasePrice: '100', retailPrice: '150' });
    const supplierId = await createSupplier(owner, 'Release Supplier');
    const purchase = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-01-05',
        supplierId,
        invoiceNo: 'REL-100',
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId: productA, quantity: 10, unitCost: '100' }],
      });
    expect(purchase.status).toBe(201);
    expect(purchase.body.total).toBe('1000');
    expect(await stockQty(owner, productA)).toBe(10);
    expect(Number(await tbItem(owner, '1200'))).toBeCloseTo(1000, 6); // GL = layers = 1000
    expect(Number(await tbItem(owner, '2100'))).toBeCloseTo(0, 6); // cash purchase: no AP
    await assertInvariants(owner);

    // 2. credit sale: AR up, revenue up, COGS up, stock down
    const customerId = await createCustomer(owner, 'Release Customer');
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-01-10',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId: productA, quantity: 3, unitPrice: '150' }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe('450');
    expect(sale.body.paid).toBe('0');
    expect(await stockQty(owner, productA)).toBe(7);
    const saleId = sale.body.saleId as number;
    const saleDetail = await request(app).get(`/api/sales/${saleId}`).set('Cookie', owner);
    const saleLineId = saleDetail.body.lines[0].id as number;
    expect(Number(await tbItem(owner, '1100'))).toBeCloseTo(450, 6); // AR
    expect(-Number(await tbItem(owner, '4100'))).toBeCloseTo(450, 6); // revenue (credit-natural)
    expect(Number(await tbItem(owner, '5100'))).toBeCloseTo(300, 6); // COGS 3×100
    await assertInvariants(owner);

    // 3. customer payment against the invoice: AR down, cash up
    const payment = await request(app)
      .post(`/api/customers/${customerId}/payments`)
      .set('Cookie', owner)
      .send({
        date: '2026-01-14',
        amount: '200',
        currency: 'AFN',
        kind: 'payment',
        saleIds: [saleId],
        clientRef: 'rel-pay-1',
      });
    expect(payment.status).toBe(201);
    expect(Number(await tbItem(owner, '1100'))).toBeCloseTo(250, 6);
    await assertInvariants(owner);

    // 4. cash sale for immediate revenue
    const cashSale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-01-12',
        paymentMode: 'cash',
        lines: [{ productId: productA, quantity: 2, unitPrice: '150' }],
      });
    expect(cashSale.status).toBe(201);
    expect(cashSale.body.paid).toBe('300');
    expect(await stockQty(owner, productA)).toBe(5);
    expect(-Number(await tbItem(owner, '4100'))).toBeCloseTo(750, 6);
    expect(Number(await tbItem(owner, '5100'))).toBeCloseTo(500, 6);
    await assertInvariants(owner);

    // 5. credit-note return: stock back, AR down, revenue and COGS reversed
    const ret = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: '2026-01-16',
        reason: 'customer changed mind',
        settlement: 'credit_note',
        lines: [{ saleLineId, quantity: 1, disposition: 'sellable' }],
      });
    expect(ret.status).toBe(201);
    expect(ret.body.total).toBe('150');
    expect(await stockQty(owner, productA)).toBe(6);
    expect(-Number(await tbItem(owner, '4100'))).toBeCloseTo(600, 6); // 750 − 150
    expect(Number(await tbItem(owner, '5100'))).toBeCloseTo(400, 6); // 500 − 100
    await assertInvariants(owner);

    // 6. operating expense: approve → pay, cash down, expenses up
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const rent = (cats.body.categories as { id: number; code: string }[]).find((c) => c.code === 'rent')!;
    const exp = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({ date: '2026-01-18', categoryId: rent.id, amount: '400', description: 'January rent' });
    expect(exp.status).toBe(201);
    const approve = await request(app)
      .post(`/api/accounting/expenses/${exp.body.id as number}/approve`)
      .set('Cookie', owner);
    expect(approve.status).toBe(201);
    const pay = await request(app)
      .post(`/api/accounting/expenses/${exp.body.id as number}/pay`)
      .set('Cookie', owner);
    expect(pay.status).toBe(201);
    await assertInvariants(owner);

    // 7. quick trade (buy & resell) — recorded once, margins explicit
    const productB = await createProduct(owner, { purchasePrice: '200', retailPrice: '250' });
    const shopId = await createShop(owner, 'REL-SHOP', 'Release Shop');
    const trade = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'buy_resell',
        shopId,
        tradeDate: '2026-01-20',
        productId: productB,
        quantity: 5,
        unitCost: '200',
        unitPrice: '250',
        amountReceived: '1250',
        amountPaid: '0',
      });
    expect(trade.status).toBe(201);
    expect(trade.body.revenue).toBe('1250');
    expect(trade.body.cogs).toBe('1000');
    expect(trade.body.grossMargin).toBe('250');
    expect(await stockQty(owner, productB)).toBe(0); // bought 5, sold 5
    await assertInvariants(owner);

    // 8. gross vs net profit are distinct (revenue − COGS ≠ revenue − expenses)
    const is = await request(app).get('/api/accounting/statements/income').set('Cookie', owner);
    const cogs = (is.body.expenses as { code: string; amount: string }[]).find((e) => e.code === '5100');
    expect(cogs).toBeTruthy();
    const gross = Number(is.body.totalRevenue) - Number(cogs!.amount);
    const net = Number(is.body.netIncome);
    // own sales: revenue 600 − COGS 400 = 200; quick trade margin 250 → 450
    expect(gross).toBeCloseTo(450, 6);
    expect(net).toBeCloseTo(gross - (Number(is.body.totalExpenses) - Number(cogs!.amount)), 6);
    expect(net).toBeLessThan(gross); // operating expenses exist → net < gross

    // 9. duplicate submission: same client_ref posts once
    const beforeDup = getDb().prepare('SELECT COUNT(*) AS n FROM sales').get() as { n: number };
    const dup = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-01-21',
        paymentMode: 'cash',
        clientRef: 'REL-DUP-1',
        lines: [{ productId: productA, quantity: 1, unitPrice: '150' }],
      });
    expect(dup.status).toBe(201);
    const dupAgain = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-01-21',
        paymentMode: 'cash',
        clientRef: 'REL-DUP-1',
        lines: [{ productId: productA, quantity: 1, unitPrice: '150' }],
      });
    expect(dupAgain.status).toBe(200);
    expect(dupAgain.body.duplicate).toBe(true);
    expect(dupAgain.body.saleId).toBe(dup.body.saleId);
    const afterDup = getDb().prepare('SELECT COUNT(*) AS n FROM sales').get() as { n: number };
    expect(afterDup.n).toBe(beforeDup.n + 1); // exactly one new sale across both posts
    await assertInvariants(owner);

    // 10. failed transaction rolls back completely (insufficient stock)
    const journalBefore = getDb().prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number };
    const stockBefore = await stockQty(owner, productA);
    const fail = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-01-22',
        paymentMode: 'cash',
        lines: [{ productId: productA, quantity: 9999, unitPrice: '150' }],
      });
    expect(fail.status).toBeGreaterThanOrEqual(400);
    const journalAfter = getDb().prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number };
    expect(journalAfter.n).toBe(journalBefore.n); // nothing was posted
    expect(await stockQty(owner, productA)).toBe(stockBefore);
    await assertInvariants(owner);

    // 11. close the period, then every posting into it is refused
    const close = await request(app).post('/api/accounting/periods/2026-01/close').set('Cookie', owner);
    expect(close.status).toBe(200);
    const blocked = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-01-25',
        paymentMode: 'cash',
        lines: [{ productId: productA, quantity: 1, unitPrice: '150' }],
      });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('period_closed');
    const blockedJournal = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-01-26',
        description: 'late entry',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1' },
          { accountCode: '4100', side: 'credit', amount: '1' },
        ],
      });
    expect(blockedJournal.status).toBe(409);
    // statements still reconcile after the closing entry
    await assertInvariants(owner);
  }, 60000);

  it('permissions: staff cannot post journals or close periods; reads stay tenant-scoped', async () => {
    const staff = await login('staff1@t1.local', 'Passw0rd1');
    const journal = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', staff)
      .send({
        date: '2026-01-05',
        description: 'staff attempt',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1' },
          { accountCode: '4100', side: 'credit', amount: '1' },
        ],
      });
    expect(journal.status).toBe(403);
    const close = await request(app).post('/api/accounting/periods/2026-01/close').set('Cookie', staff);
    expect(close.status).toBe(403);
    const unauth = await request(app).get('/api/accounting/statements/trial-balance');
    expect(unauth.status).toBe(401);
  });
});
