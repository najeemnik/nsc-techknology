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
const TODAY = new Date().toISOString().slice(0, 10);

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

async function quickPurchase(
  cookie: string,
  productId: number,
  qty: number,
  unitCost: string,
  date = '2026-12-01',
): Promise<number> {
  const sup = await request(app)
    .post('/api/suppliers')
    .set('Cookie', cookie)
    .send({ code: `S${Math.floor(Math.random() * 1e8)}`, name: `Sup ${Math.floor(Math.random() * 1e6)}` });
  const res = await request(app)
    .post('/api/purchases')
    .set('Cookie', cookie)
    .send({
      date,
      supplierId: sup.body.id,
      invoiceNo: `INV-${Math.floor(Math.random() * 1e8)}`,
      currency: 'AFN',
      payment: { mode: 'credit' },
      lines: [{ productId, quantity: qty, unitCost }],
    });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function createCustomer(cookie: string, name = 'Cust A'): Promise<number> {
  const res = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({ name, phone: `555${Math.floor(Math.random() * 1e6)}` });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

/** Controlled ledger scenario: one product, credit purchase, cash + credit sales. */
async function seedScenario(cookie: string): Promise<{ productId: number; customerId: number }> {
  const productId = await createProduct(cookie, { retailPrice: '800', minStock: 5 });
  await quickPurchase(cookie, productId, 10, '500', TODAY);
  // cash sale today: revenue 1600, COGS 1000
  const cashSale = await request(app)
    .post('/api/sales')
    .set('Cookie', cookie)
    .send({ date: TODAY, paymentMode: 'cash', lines: [{ productId, quantity: 2, unitPrice: '800' }] });
  expect(cashSale.status).toBe(201);
  // credit sale yesterday: AR 800, COGS 500 (overdue with 0-day terms)
  const customerId = await createCustomer(cookie);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const creditSale = await request(app)
    .post('/api/sales')
    .set('Cookie', cookie)
    .send({ date: yesterday, paymentMode: 'credit', customerId, lines: [{ productId, quantity: 1, unitPrice: '800' }] });
  expect(creditSale.status).toBe(201);
  return { productId, customerId };
}

describe('owner dashboard (real records)', () => {
  it('totals come from actual sales, purchases, COGS and the ledger', async () => {
    const owner = await ownerCookie();
    const { productId, customerId } = await seedScenario(owner);

    const res = await request(app).get('/api/dashboard').set('Cookie', owner);
    expect(res.status).toBe(200);
    const b = res.body;
    expect(b.currency).toBe('AFN');
    // today: cash sale 1600 + purchase 5000; credit sale happened yesterday
    expect(b.today.sales).toBe('1600');
    expect(b.today.salesCount).toBe(1);
    expect(b.today.purchases).toBe('5000');
    expect(b.today.purchaseCount).toBe(1);
    // gross profit = revenue 1600 − COGS 1000
    expect(b.today.grossProfit).toBe('600');
    // credit purchase → payables 5000; cash sale → cash 1600
    expect(b.balances.payables).toBe('5000');
    expect(b.balances.cashBank).toBe('1600');
    // receivables = open AR (800 credit sale)
    expect(b.balances.receivables).toBe('800');
    // overdue = same sale (0-day terms, dated yesterday)
    expect(b.overdue.receivables).toBe('800');
    // inventory: 10 − 2 − 1 = 7 owned @ 500
    expect(b.balances.inventoryValue).toBe('3500');
    // low stock: on hand 7? (7 ≥ 5 → not low) — add a second product below min
    const low = await createProduct(owner, { minStock: 5 });
    await quickPurchase(owner, low, 2, '100', TODAY);
    const res2 = await request(app).get('/api/dashboard').set('Cookie', owner);
    expect(res2.body.lowStock.some((p: { productId: number }) => p.productId === low)).toBe(true);
    // pending repairs = 0 until one is opened
    expect(res2.body.pending.repairs).toBe(0);
    const cust = await createCustomer(owner, 'Repair Cust');
    const job = await request(app)
      .post('/api/repairs')
      .set('Cookie', owner)
      .send({ customerId: cust, deviceName: 'Laptop', problem: 'No boot', serviceType: 'diagnostics' });
    expect(job.status).toBe(201);
    const res3 = await request(app).get('/api/dashboard').set('Cookie', owner);
    expect(res3.body.pending.repairs).toBe(1);
    // upcoming salaries (none yet) + upcoming rent (future-dated expense)
    expect(res3.body.upcoming.salaries.count).toBe(0);
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const rent = (cats.body.categories as { id: number; code: string }[]).find((c) => c.code === 'rent');
    expect(rent).toBeTruthy();
    const future = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const exp = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({ date: future, categoryId: rent!.id, amount: '1200', currency: 'AFN', description: 'Next month rent' });
    expect(exp.status).toBe(201);
    const res4 = await request(app).get('/api/dashboard').set('Cookie', owner);
    expect(res4.body.upcoming.rent.count).toBe(1);
    expect(res4.body.upcoming.rent.total).toBe('1200');
    void customerId;
    void productId;
  });

  it('ledger-derived balances reconcile with trial balance and open items', async () => {
    const owner = await ownerCookie();
    await seedScenario(owner);
    const dash = (await request(app).get('/api/dashboard').set('Cookie', owner)).body;
    const tb = (
      await request(app)
        .get('/api/reports')
        .query({ report: 'trial-balance' })
        .set('Cookie', owner)
    ).body;
    expect(tb.meta.balanced).toBe(true);
    expect(tb.totals.totalDebit).toBe(tb.totals.totalCredit);
    // AR open items = dashboard receivables = ledger 1100 net
    const ar = tb.rows.find((i: { code: string }) => i.code === '1100');
    expect(dash.balances.receivables).toBe(String(Number(ar.debit) - Number(ar.credit)));
    const ap = tb.rows.find((i: { code: string }) => i.code === '2100');
    expect(dash.balances.payables).toBe(String(Number(ap.credit) - Number(ap.debit)));
    // inventory: valuation report == dashboard == ledger 1200
    const inv = (
      await request(app)
        .get('/api/reports')
        .query({ report: 'inventory-valuation' })
        .set('Cookie', owner)
    ).body;
    expect(inv.totals.ownedValue).toBe(dash.balances.inventoryValue);
    const stock = tb.rows.find((i: { code: string }) => i.code === '1200');
    expect(dash.balances.inventoryValue).toBe(String(Number(stock.debit) - Number(stock.credit)));
  });

  it('chart series buckets daily sales/expenses exactly over a custom range', async () => {
    const owner = await ownerCookie();
    await seedScenario(owner);
    const res = await request(app)
      .get('/api/dashboard/series')
      .query({ granularity: 'daily', from: '2026-01-01', to: TODAY })
      .set('Cookie', owner);
    expect(res.status).toBe(200);
    const points = res.body.points as { bucket: string; sales: string; grossProfit: string; purchases: string }[];
    expect(points.length).toBeGreaterThan(100);
    const todayPoint = points.find((p) => p.bucket === TODAY)!;
    expect(todayPoint.sales).toBe('1600');
    expect(todayPoint.grossProfit).toBe('600');
    expect(todayPoint.purchases).toBe('5000');
    // weekly/monthly variants return bucketed points
    const monthly = await request(app)
      .get('/api/dashboard/series')
      .query({ granularity: 'monthly', from: '2026-01-01', to: TODAY })
      .set('Cookie', owner);
    expect(monthly.body.points.some((p: { bucket: string }) => p.bucket === TODAY.slice(0, 7))).toBe(true);
  });

  it('permissions: staff cannot read the dashboard; tenants are isolated', async () => {
    const owner = await ownerCookie();
    await seedScenario(owner);
    const staff = await login('staff1@t1.local', 'Passw0rd1');
    const denied = await request(app).get('/api/dashboard').set('Cookie', staff);
    expect(denied.status).toBe(403);

    // second tenant sees only its own (empty) numbers
    const db = getDb();
    db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T2', 't2')`).run();
    const t2 = db.prepare(`SELECT id FROM tenants WHERE slug='t2'`).get() as { id: number };
    db.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner2@t2.local', ?, 'owner')`,
    ).run(t2.id, hashPassword('Passw0rd1'));
    const owner2 = await login('owner2@t2.local', 'Passw0rd1');
    const other = await request(app).get('/api/dashboard').set('Cookie', owner2);
    expect(other.status).toBe(200);
    expect(other.body.today.sales).toBe('0');
    expect(other.body.balances.receivables).toBe('0');
    expect(other.body.balances.payables).toBe('0');
  });
});

describe('reports engine (ledger-reconciled)', () => {
  it('trial balance, income statement and balance sheet agree with each other', async () => {
    const owner = await ownerCookie();
    await seedScenario(owner);

    const tb = (await request(app).get('/api/reports').query({ report: 'trial-balance' }).set('Cookie', owner)).body;
    expect(tb.meta.balanced).toBe(true);
    expect(tb.totals.totalDebit).toBe(tb.totals.totalCredit);

    const is = (await request(app).get('/api/reports').query({ report: 'income-statement' }).set('Cookie', owner)).body;
    // sales report totalFunc = 4100 revenue (1600 + 800)
    const sales = (await request(app).get('/api/reports').query({ report: 'sales' }).set('Cookie', owner)).body;
    expect(sales.totals.totalFunc).toBe('2400');
    const revenue4100 = tb.rows.find((i: { code: string }) => i.code === '4100');
    expect(is.totals.totalRevenue).toBe(String(revenue4100.credit - revenue4100.debit));
    // net income = revenue − expenses; balance sheet current result matches
    const expectedNet = Number(is.totals.totalRevenue) - Number(is.totals.totalExpenses);
    expect(Number(is.totals.netIncome)).toBe(expectedNet);
    const bs = (await request(app).get('/api/reports').query({ report: 'balance-sheet' }).set('Cookie', owner)).body;
    const currentResultRow = bs.rows.find((r: { name: string }) => r.name === 'Current period result');
    expect(currentResultRow.amount).toBe(is.totals.netIncome);
    expect(bs.totals.totalAssets).toBe(bs.totals.totalLiabEquity);
  });

  it('general ledger closing balance equals the trial-balance net for the account', async () => {
    const owner = await ownerCookie();
    await seedScenario(owner);
    const gl = (
      await request(app)
        .get('/api/reports')
        .query({ report: 'general-ledger', accountCode: '1100' })
        .set('Cookie', owner)
    ).body;
    expect(gl.rows.length).toBeGreaterThan(0);
    expect(gl.meta.closingBalance).toBe(gl.meta.trialBalanceNet);
    expect(gl.meta.closingBalance).toBe('800');

    // without an account filter there is no single running balance (mixed accounts)
    const glAll = (await request(app).get('/api/reports').query({ report: 'general-ledger' }).set('Cookie', owner)).body;
    expect(glAll.rows.length).toBeGreaterThan(0);
    expect(glAll.rows.every((r: { balance: string }) => r.balance === '')).toBe(true);
  });

  it('warehouse and product filters narrow inventory reports', async () => {
    const owner = await ownerCookie();
    const { productId } = await seedScenario(owner);
    const slow = await createProduct(owner, { retailPrice: '300' });
    await quickPurchase(owner, slow, 4, '120', '2026-01-01');

    const whs = await request(app).get('/api/inventory/warehouses').set('Cookie', owner);
    const defaultWh = (whs.body.warehouses as { id: number; isDefault: boolean }[]).find((w) => w.isDefault);
    expect(defaultWh).toBeTruthy();

    // stock aging: default warehouse keeps the value, an unknown one empties it
    const agingOk = (
      await request(app)
        .get('/api/reports')
        .query({ report: 'stock-aging', warehouseId: defaultWh!.id })
        .set('Cookie', owner)
    ).body;
    expect(Number(agingOk.totals.totalValue)).toBe(3980);
    const agingNone = (
      await request(app)
        .get('/api/reports')
        .query({ report: 'stock-aging', warehouseId: 999999 })
        .set('Cookie', owner)
    ).body;
    expect(agingNone.rows).toHaveLength(0);

    // slow-moving: product filter isolates the idle product
    const slowOnly = (
      await request(app)
        .get('/api/reports')
        .query({ report: 'slow-moving', productId: slow })
        .set('Cookie', owner)
    ).body;
    expect(slowOnly.rows).toHaveLength(1);
    const otherOnly = (
      await request(app)
        .get('/api/reports')
        .query({ report: 'slow-moving', productId })
        .set('Cookie', owner)
    ).body;
    expect(otherOnly.rows).toHaveLength(0); // the seeded product sold recently
  });

  it('receivable aging totals equal open AR and dashboard receivables', async () => {
    const owner = await ownerCookie();
    await seedScenario(owner);
    const aging = (await request(app).get('/api/reports').query({ report: 'ar-aging' }).set('Cookie', owner)).body;
    expect(aging.totals.total).toBe('800');
    const dash = (await request(app).get('/api/dashboard').set('Cookie', owner)).body;
    expect(aging.totals.total).toBe(dash.balances.receivables);
    // bucket: overdue with 0-day terms → 1-30
    expect(aging.totals['1-30']).toBe('800');
    const apAging = (await request(app).get('/api/reports').query({ report: 'ap-aging' }).set('Cookie', owner)).body;
    expect(apAging.totals.total).toBe('5000');
  });

  it('sales, purchases, returns, expenses and profit reports use real documents', async () => {
    const owner = await ownerCookie();
    const { productId, customerId } = await seedScenario(owner);

    const purchases = (await request(app).get('/api/reports').query({ report: 'purchases' }).set('Cookie', owner)).body;
    expect(purchases.totals.totalFunc).toBe('5000');

    // return one unit of the cash sale (credit note)
    const cashSaleId = (
      await request(app)
        .get('/api/sales')
        .query({ from: TODAY, to: TODAY })
        .set('Cookie', owner)
    ).body.sales[0].id as number;
    const returnable = await request(app)
      .get(`/api/returns/sales/${cashSaleId}/lines`)
      .set('Cookie', owner);
    expect(returnable.status).toBe(200);
    const line = (returnable.body.lines as { saleLineId: number; productId: number; unitPrice: string; returnable: number }[])[0];
    const ret = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId: cashSaleId,
        date: TODAY,
        lines: [{ saleLineId: line.saleLineId, productId: line.productId, quantity: 1, unitPrice: line.unitPrice }],
        reason: 'damaged',
        settlement: 'credit_note',
      });
    expect(ret.status).toBe(201);
    const returns = (await request(app).get('/api/reports').query({ report: 'returns' }).set('Cookie', owner)).body;
    expect(returns.totals.salesReturns).toBe('800');
    expect(returns.rows).toHaveLength(1);

    // expenses: approve posts to the ledger
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const office = (cats.body.categories as { id: number }[])[0];
    const exp = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({ date: TODAY, categoryId: office.id, amount: '200', currency: 'AFN', description: 'Office supplies' });
    expect(exp.status).toBe(201);
    const approve = await request(app)
      .post(`/api/accounting/expenses/${exp.body.id}/approve`)
      .set('Cookie', owner);
    expect(approve.status).toBe(201);
    const expReport = (await request(app).get('/api/reports').query({ report: 'expenses' }).set('Cookie', owner)).body;
    expect(expReport.totals.functionalTotal).toBe('200');

    // gross/net profit report reconciles with the income statement
    const profit = (await request(app).get('/api/reports').query({ report: 'profit' }).set('Cookie', owner)).body;
    // revenue 4100 = 2400 − 800 returned = 1600; COGS = 1500 − 500 returned = 1000
    expect(profit.totals.grossProfit).toBe('600');
    const is = (await request(app).get('/api/reports').query({ report: 'income-statement' }).set('Cookie', owner)).body;
    expect(profit.totals.netProfit).toBe(is.totals.netIncome);
    void customerId;
  });

  it('inventory, best-selling, slow-moving and profit-by-product reports', async () => {
    const owner = await ownerCookie();
    const { productId } = await seedScenario(owner);
    // slow-moving product: bought long ago, never sold
    const slow = await createProduct(owner, { retailPrice: '300' });
    await quickPurchase(owner, slow, 4, '120', '2026-01-01');

    const valuation = (
      await request(app).get('/api/reports').query({ report: 'inventory-valuation' }).set('Cookie', owner)
    ).body;
    expect(valuation.totals.ownedValue).toBe('3980'); // 7×500 + 4×120

    const movement = (
      await request(app).get('/api/reports').query({ report: 'inventory-movement' }).set('Cookie', owner)
    ).body;
    expect(movement.rows.length).toBeGreaterThan(0);
    expect(movement.totals.movements).toBe(String(movement.rows.length));

    const aging = (await request(app).get('/api/reports').query({ report: 'stock-aging' }).set('Cookie', owner)).body;
    expect(Number(aging.totals.totalValue)).toBe(3980);

    const best = (await request(app).get('/api/reports').query({ report: 'best-selling' }).set('Cookie', owner)).body;
    expect(best.rows[0].qty).toBe(3); // 2 cash + 1 credit (fresh seed, no returns here)
    expect(best.totals.totalQty).toBe('3');

    const slowReport = (await request(app).get('/api/reports').query({ report: 'slow-moving' }).set('Cookie', owner)).body;
    const slowRow = slowReport.rows.find((r: { onHand: number }) => r.onHand === 4);
    expect(slowRow).toBeTruthy();
    expect(slowRow.idleDays).toBeGreaterThanOrEqual(90);

    const byProduct = (
      await request(app)
        .get('/api/reports')
        .query({ report: 'profit-by-product', productId })
        .set('Cookie', owner)
    ).body;
    expect(byProduct.totals.revenue).toBe('2400');
    expect(byProduct.totals.cogs).toBe('1500');
    expect(byProduct.totals.grossProfit).toBe('900');
  });

  it('capital, employee, trading, warranty and fx reports respond with real rows', async () => {
    const owner = await ownerCookie();
    const { productId } = await seedScenario(owner);
    // capital contribution via journal: use capital API if present, else journal directly
    const partner = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'Partner One', ownershipPercent: '40', openingCapital: '10000', date: TODAY });
    expect(partner.status).toBe(201);
    const report = (
      await request(app).get('/api/reports').query({ report: 'capital-drawings' }).set('Cookie', owner)
    ).body;
    expect(report.totals.contributions).toBe('10000');
    const partnerReport = (
      await request(app).get('/api/reports').query({ report: 'partner-statement' }).set('Cookie', owner)
    ).body;
    expect(partnerReport.rows).toHaveLength(1);
    expect(partnerReport.rows[0].balance).toBe('10000');

    const emp = (await request(app).get('/api/reports').query({ report: 'employee-sales' }).set('Cookie', owner)).body;
    expect(emp.rows.length).toBeGreaterThanOrEqual(1);
    expect(emp.totals.revenue).toBe('2400');

    const trading = (await request(app).get('/api/reports').query({ report: 'trading' }).set('Cookie', owner)).body;
    expect(trading.rows).toHaveLength(0);
    expect(trading.totals.receivable).toBe('0');

    const warranty = (await request(app).get('/api/reports').query({ report: 'warranty' }).set('Cookie', owner)).body;
    expect(Array.isArray(warranty.rows)).toBe(true);

    const fx = (await request(app).get('/api/reports').query({ report: 'fx' }).set('Cookie', owner)).body;
    expect(fx.rows).toHaveLength(0);
    void productId;
  });

  it('exports: xlsx, csv and pdf streams contain the report', async () => {
    const owner = await ownerCookie();
    await seedScenario(owner);

    const xlsx = await request(app)
      .get('/api/reports')
      .query({ report: 'sales', format: 'xlsx' })
      .set('Cookie', owner);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect(Number(xlsx.headers['content-length'])).toBeGreaterThan(500);

    const csv = await request(app)
      .get('/api/reports')
      .query({ report: 'sales', format: 'csv' })
      .set('Cookie', owner);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('Sales report');
    expect(csv.text).toContain('1600');

    const pdf = await request(app)
      .get('/api/reports')
      .query({ report: 'trial-balance', format: 'pdf' })
      .set('Cookie', owner)
      .buffer(true);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('pdf');
    expect(Buffer.isBuffer(pdf.body)).toBe(true);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('permissions and validation: staff 403, unknown report 404, bad format 400', async () => {
    const owner = await ownerCookie();
    await seedScenario(owner);
    const staff = await login('staff1@t1.local', 'Passw0rd1');
    expect((await request(app).get('/api/reports').query({ report: 'sales' }).set('Cookie', staff)).status).toBe(403);

    const missing = await request(app).get('/api/reports').query({ report: 'nope' }).set('Cookie', owner);
    expect(missing.status).toBe(404);
    const badFormat = await request(app)
      .get('/api/reports')
      .query({ report: 'sales', format: 'docx' })
      .set('Cookie', owner);
    expect(badFormat.status).toBe(400);

    const names = await request(app).get('/api/reports/names').set('Cookie', owner);
    expect(names.status).toBe(200);
    expect(names.body.reports).toContain('balance-sheet');
    expect(names.body.reports).toContain('cash-flow');
    expect(names.body.reports.length).toBeGreaterThanOrEqual(24);
  });
});
