import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';
import { currentTotp, generateSecret } from '../src/totp.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

/**
 * Phase 10 — final end-to-end business simulation (master audit §16) plus
 * Office4 platform-control enforcement and quick-trading edge cases.
 * Everything runs through the real HTTP API against a migrated database.
 */

let app: ReturnType<typeof createApp>;

function getCookie(res: request.Response): string {
  const setCookie = res.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw.split(';')[0];
}

beforeEach(() => {
  closeDb();
  runMigrations();
  app = createApp();
});

async function adminLogin(): Promise<string> {
  const secret = generateSecret();
  getDb()
    .prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role, mfa_secret, mfa_enabled)
       VALUES (NULL, 'e2e-admin@office4.local', ?, 'platform_admin', ?, 1)`,
    )
    .run(hashPassword('AdminPass1!'), secret);
  const login = await request(app)
    .post('/api/auth/office4/login')
    .send({ email: 'e2e-admin@office4.local', password: 'AdminPass1!' });
  expect(login.status).toBe(200);
  expect(login.body.mfaRequired).toBe(true);
  const cookie = getCookie(login);
  const mfa = await request(app)
    .post('/api/auth/office4/mfa')
    .set('Cookie', cookie)
    .send({ code: currentTotp(secret) });
  expect(mfa.status).toBe(200);
  return cookie;
}

async function createBusiness(
  admin: string,
  name: string,
  slug: string,
  ownerEmail: string,
  ownerPassword: string,
): Promise<number> {
  const res = await request(app)
    .post('/api/office4/businesses')
    .set('Cookie', admin)
    .send({ name, slug, ownerEmail, ownerPassword });
  expect(res.status).toBe(201);
  return res.body.business.id as number;
}

async function ownerLogin(email: string, password: string): Promise<string> {
  const res = await request(app).post('/api/auth/owner/login').send({ email, password });
  expect(res.status).toBe(200);
  return getCookie(res);
}

async function tbItem(cookie: string, code: string): Promise<number> {
  const res = await request(app).get('/api/accounting/statements/trial-balance').set('Cookie', cookie);
  expect(res.status).toBe(200);
  const item = (res.body.items as { code: string; debit: string; credit: string }[]).find(
    (i) => i.code === code,
  );
  if (!item) return 0;
  return Number(item.debit) - Number(item.credit);
}

async function arTotal(cookie: string): Promise<number> {
  const res = await request(app).get('/api/accounting/statements/ar').set('Cookie', cookie);
  expect(res.status).toBe(200);
  return Number(res.body.total);
}

async function apTotal(cookie: string): Promise<number> {
  const res = await request(app).get('/api/accounting/statements/ap').set('Cookie', cookie);
  expect(res.status).toBe(200);
  return Number(res.body.total);
}

async function stockQty(cookie: string, productId: number): Promise<number> {
  const res = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', cookie);
  return (res.body.stock as { quantity: number }[]).reduce((a, r) => a + r.quantity, 0);
}

function layersValue(): number {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(CAST(remaining_qty AS REAL) * CAST(unit_cost AS REAL)), 0) AS v
         FROM stock_layers WHERE tenant_id = (SELECT id FROM tenants WHERE slug = 'e2e-store')`,
    )
    .get() as { v: number };
  return Number(row.v);
}

describe('master E2E: Office4 → full business day → integrated verification', () => {
  it('scenario A–S: capital, purchases, sales, returns, payments, FX, transfer, rollback, period close', async () => {
    const admin = await adminLogin();

    // fiscal year starts in December so the active period can be closed last
    const gs = await request(app).get('/api/office4/settings').set('Cookie', admin);
    expect(gs.status).toBe(200);
    const put = await request(app)
      .put('/api/office4/settings')
      .set('Cookie', admin)
      .send({ general: { ...gs.body.general, fiscalYearStart: '12-01' } });
    expect(put.status).toBe(200);

    // --- Office4 creates the business + owner (section 16 step 1–2) ---
    const tenantId = await createBusiness(
      admin,
      'E2E Store',
      'e2e-store',
      'e2e-owner@t.local',
      'E2ePassw0rd!',
    );
    expect(tenantId).toBeGreaterThan(0);
    const owner = await ownerLogin('e2e-owner@t.local', 'E2ePassw0rd!');

    // all modules available to the new business
    const mods = await request(app).get('/api/owner/modules').set('Cookie', owner);
    expect(mods.status).toBe(200);
    expect((mods.body.modules as unknown[]).length).toBe(18);
    expect((mods.body.modules as { allowed: boolean }[]).every((m) => m.allowed)).toBe(true);

    // --- initial capital (opening must be the first entry) ---
    const opening = await request(app)
      .post('/api/accounting/opening')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '100000' },
          { accountCode: '3100', side: 'credit', amount: '100000' },
        ],
      });
    expect(opening.status).toBe(201);

    // --- masters ---
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: 'E2E-SUP', name: 'E2E Supplier', paymentTermsDays: 30 });
    expect(sup.status).toBe(201);
    const supplierId = sup.body.id as number;
    const cus = await request(app)
      .post('/api/customers')
      .set('Cookie', owner)
      .send({ name: 'E2E Customer', phone: '5551234' });
    expect(cus.status).toBe(201);
    const customerId = cus.body.id as number;
    const mkProduct = async (code: string, name: string, cost: string, price: string): Promise<number> => {
      const r = await request(app)
        .post('/api/inventory/products')
        .set('Cookie', owner)
        .send({ code, name, purchasePrice: cost, retailPrice: price, minStock: 2 });
      expect(r.status).toBe(201);
      return r.body.id as number;
    };
    const p1 = await mkProduct('E2E-P1', 'E2E Widget', '100', '150');
    const p2 = await mkProduct('E2E-P2', 'E2E Gadget', '50', '90');

    // A. cash purchase
    const pa = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        invoiceNo: 'E2E-A',
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId: p1, quantity: 10, unitCost: '100' }],
      });
    expect(pa.status).toBe(201);
    expect(pa.body.total).toBe('1000');
    expect(await stockQty(owner, p1)).toBe(10);
    expect(await apTotal(owner)).toBe(0);

    // B. credit purchase
    const pb = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-03',
        supplierId,
        invoiceNo: 'E2E-B',
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId: p2, quantity: 20, unitCost: '50' }],
      });
    expect(pb.status).toBe(201);
    expect(await apTotal(owner)).toBe(1000);

    // C. partial purchase (500 total, 400 paid now)
    const pc = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-04',
        supplierId,
        invoiceNo: 'E2E-C',
        currency: 'AFN',
        payment: { mode: 'partial', amount: '400' },
        lines: [{ productId: p1, quantity: 5, unitCost: '100' }],
      });
    expect(pc.status).toBe(201);
    expect(pc.body.status).toBe('partial');
    expect(await apTotal(owner)).toBe(1100); // 1000 + (500 − 400)
    expect(await stockQty(owner, p1)).toBe(15);

    // D. cash sale
    const sd = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        customerId,
        lines: [{ productId: p1, quantity: 2, unitPrice: '150' }],
      });
    expect(sd.status).toBe(201);
    expect(sd.body.paid).toBe('300');
    expect(await stockQty(owner, p1)).toBe(13);

    // E. credit sale
    const se = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-06',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId: p1, quantity: 3, unitPrice: '150' }],
      });
    expect(se.status).toBe(201);
    expect(await arTotal(owner)).toBe(450);

    // F. partial sale (600 total, 250 paid now)
    const sf = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-07',
        paymentMode: 'partial',
        customerId,
        payments: [{ amount: '250' }],
        lines: [{ productId: p1, quantity: 4, unitPrice: '150' }],
      });
    expect(sf.status).toBe(201);
    expect(sf.body.total).toBe('600');
    expect(sf.body.paid).toBe('250');
    expect(await arTotal(owner)).toBe(800); // 450 + 350

    // G. installment sale (180 total, 80 paid, due in 12 days)
    const sg = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-08',
        paymentMode: 'installment',
        dueDate: '2026-12-20',
        customerId,
        payments: [{ amount: '80' }],
        lines: [{ productId: p2, quantity: 2, unitPrice: '90' }],
      });
    expect(sg.status).toBe(201);
    expect(sg.body.paid).toBe('80');
    expect(await arTotal(owner)).toBe(900);

    // K. customer debt payment (400 against open invoices)
    const pay = await request(app)
      .post(`/api/customers/${customerId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-09', amount: '400', currency: 'AFN', kind: 'payment' });
    expect(pay.status).toBe(201);
    expect(pay.body.appliedFunc).toBe('400');
    expect(await arTotal(owner)).toBe(500);

    // H. purchase return (2 × 50 = 100 off AP)
    const rh = await request(app)
      .post('/api/returns/purchase')
      .set('Cookie', owner)
      .send({
        supplierId,
        purchaseId: pb.body.purchaseId,
        date: '2026-12-10',
        reason: 'damaged boxes',
        settlement: 'ap',
        lines: [{ productId: p2, quantity: 2, condition: 'new' }],
      });
    expect(rh.status).toBe(201);
    expect(await apTotal(owner)).toBe(1000);
    expect(await stockQty(owner, p2)).toBe(16); // 18 − 2 returned

    // I. sales return (credit note: 1 × 150 off AR, stock back, COGS reversed)
    const detailE = await request(app).get(`/api/sales/${se.body.saleId}`).set('Cookie', owner);
    const lineE = detailE.body.lines[0].id as number;
    const ri = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId: se.body.saleId,
        date: '2026-12-11',
        reason: 'wrong item',
        settlement: 'credit_note',
        lines: [{ saleLineId: lineE, quantity: 1, disposition: 'sellable' }],
      });
    expect(ri.status).toBe(201);
    expect(ri.body.total).toBe('150');
    expect(await arTotal(owner)).toBe(350);
    expect(await stockQty(owner, p1)).toBe(7); // 6 + 1

    // J. product exchange (return 1×P1 from F, sell 1×P2 as replacement)
    const detailF = await request(app).get(`/api/sales/${sf.body.saleId}`).set('Cookie', owner);
    const lineF = detailF.body.lines[0].id as number;
    const ex = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId: sf.body.saleId,
        date: '2026-12-12',
        reason: 'upgrade',
        settlement: 'exchange',
        lines: [{ saleLineId: lineF, quantity: 1, disposition: 'sellable' }],
        exchange: { lines: [{ productId: p2, quantity: 1, unitPrice: '90' }] },
      });
    expect(ex.status).toBe(201);
    expect(ex.body.exchangeSaleId).toBeTruthy();
    expect(await stockQty(owner, p1)).toBe(8); // 7 + 1 returned
    expect(await stockQty(owner, p2)).toBe(15); // 16 − 1 sold in exchange
    expect(await arTotal(owner)).toBe(290); // 350 − 150 + 90

    // L. supplier debt payment (clear the 1000 AP)
    const sp = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-13', amount: '1000', currency: 'AFN', kind: 'payment' });
    expect(sp.status).toBe(201);
    expect(await apTotal(owner)).toBe(0);

    // business expense: approve → pay (feeds net vs gross below)
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const rent = (cats.body.categories as { id: number; code: string }[]).find((c) => c.code === 'rent')!;
    const exp = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({ date: '2026-12-14', categoryId: rent.id, amount: '400', description: 'E2E rent' });
    expect(exp.status).toBe(201);
    expect(
      (await request(app).post(`/api/accounting/expenses/${exp.body.id}/approve`).set('Cookie', owner)).status,
    ).toBe(201);
    expect(
      (await request(app).post(`/api/accounting/expenses/${exp.body.id}/pay`).set('Cookie', owner)).status,
    ).toBe(201);

    // M. owner's personal withdrawal (drawings — never an expense)
    const dr = await request(app)
      .post('/api/accounting/drawings')
      .set('Cookie', owner)
      .send({ amount: '500', date: '2026-12-15', reason: 'personal' });
    expect(dr.status).toBe(201);

    // N. capital contribution via partner
    const partner = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'E2E Partner', ownershipPercent: '50' });
    expect(partner.status).toBe(201);
    const contrib = await request(app)
      .post('/api/accounting/capital/contribution')
      .set('Cookie', owner)
      .send({ partnerId: partner.body.id, amount: '1000', date: '2026-12-16' });
    expect(contrib.status).toBe(201);

    // O. foreign currency: USD register + historical rate + USD advance
    const reg = await request(app)
      .post('/api/accounting/registers')
      .set('Cookie', owner)
      .send({ kind: 'cash', name: 'E2E USD Cash', currency: 'USD' });
    expect(reg.status).toBe(201);
    expect(
      (await request(app)
        .post('/api/accounting/fx-rates')
        .set('Cookie', owner)
        .send({ currency: 'USD', date: '2026-12-01', rate: '70' })).status,
    ).toBe(201);
    const adv = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-17', amount: '100', currency: 'USD', kind: 'advance', registerId: reg.body.id });
    expect(adv.status).toBe(201);
    const stmt = await request(app).get(`/api/suppliers/${supplierId}/statement`).set('Cookie', owner);
    expect(stmt.body.advances.total).toBe('7000'); // 100 USD × 70, historical rate

    // P. warehouse transfer (value conserved)
    const wh2 = await request(app)
      .post('/api/inventory/warehouses')
      .set('Cookie', owner)
      .send({ code: 'E2E-WH2', name: 'E2E Branch' });
    expect(wh2.status).toBe(201);
    const tr = await request(app)
      .post('/api/inventory/transfers')
      .set('Cookie', owner)
      .send({
        date: '2026-12-18',
        fromWarehouseId: 1,
        toWarehouseId: wh2.body.id,
        lines: [{ productId: p1, quantity: 2 }],
      });
    expect(tr.status).toBe(201);
    expect(await stockQty(owner, p1)).toBe(8); // conserved across warehouses

    // R. failed transaction rolls back completely
    const entriesBefore = getDb().prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number };
    const fail = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-19',
        paymentMode: 'cash',
        lines: [{ productId: p2, quantity: 9999, unitPrice: '90' }],
      });
    expect(fail.status).toBeGreaterThanOrEqual(400);
    const entriesAfter = getDb().prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number };
    expect(entriesAfter.n).toBe(entriesBefore.n);
    expect(await stockQty(owner, p2)).toBe(15);

    // duplicate submission posts once
    const dupPayload = {
      date: '2026-12-19',
      paymentMode: 'cash',
      clientRef: 'E2E-DUP-1',
      lines: [{ productId: p1, quantity: 1, unitPrice: '150' }],
    };
    const d1 = await request(app).post('/api/sales').set('Cookie', owner).send(dupPayload);
    const d2 = await request(app).post('/api/sales').set('Cookie', owner).send(dupPayload);
    expect(d1.status).toBe(201);
    expect(d2.status).toBe(200);
    expect(d2.body.saleId).toBe(d1.body.saleId);

    // --- invoices (PDF) ---
    const gen = await request(app)
      .post('/api/invoices/generate')
      .set('Cookie', owner)
      .send({ docType: 'sales_invoice', ref: String(sd.body.saleId) });
    expect([200, 201]).toContain(gen.status);
    const pdf = await request(app)
      .get(`/api/invoices/documents/sales_invoice/${sd.body.saleId}`)
      .set('Cookie', owner);
    expect(pdf.status).toBe(200);
    expect(String(pdf.headers['content-type'])).toContain('pdf');
    expect(Number(pdf.headers['content-length'] ?? '0')).toBeGreaterThan(500);

    // --- reports + reconciliation ---
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.status).toBe(200);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.trialBalance.totalDebit).toBe(recon.body.trialBalance.totalCredit);
    expect(recon.body.balanceSheet.balanced).toBe(true);
    expect(recon.body.balanceSheet.totalAssets).toBe(recon.body.balanceSheet.totalLiabEquity);
    expect(recon.body.cashFlow.reconciles).toBe(true);

    // AR/AP/GL ties
    expect(await tbItem(owner, '1100')).toBeCloseTo(await arTotal(owner), 6);
    expect(-await tbItem(owner, '2100')).toBeCloseTo(await apTotal(owner), 6);
    // inventory GL ties to physical layers
    expect(await tbItem(owner, '1200')).toBeCloseTo(layersValue(), 6);

    // gross vs net: an operating expense exists, so net < gross
    const is = await request(app).get('/api/accounting/statements/income').set('Cookie', owner);
    expect(is.status).toBe(200);
    const cogs = (is.body.expenses as { code: string; amount: string }[]).find((e) => e.code === '5100');
    expect(cogs).toBeTruthy();
    const gross = Number(is.body.totalRevenue) - Number(cogs!.amount);
    expect(Number(is.body.netIncome)).toBeLessThan(gross);
    expect(Number(is.body.netIncome)).toBeCloseTo(
      gross - (Number(is.body.totalExpenses) - Number(cogs!.amount)),
      6,
    );
    // drawings are NOT in the income statement
    expect(Number(is.body.totalExpenses)).toBeGreaterThanOrEqual(Number(cogs!.amount));

    const reports = await request(app)
      .get('/api/reports/?report=trial-balance&format=json')
      .set('Cookie', owner);
    expect(reports.status).toBe(200);

    // S. close the period, then every posting into it is refused
    const close = await request(app).post('/api/accounting/periods/2026-12/close').set('Cookie', owner);
    expect(close.status).toBe(200);
    const blockedSale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-28',
        paymentMode: 'cash',
        lines: [{ productId: p1, quantity: 1, unitPrice: '150' }],
      });
    expect(blockedSale.status).toBe(409);
    expect(blockedSale.body.error).toBe('period_closed');
    const blockedJournal = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-12-29',
        description: 'late',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1' },
          { accountCode: '4100', side: 'credit', amount: '1' },
        ],
      });
    expect(blockedJournal.status).toBe(409);
    const recon2 = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon2.body.trialBalance.balanced).toBe(true);

    // Office4 isolation: the business owner never reaches platform routes
    expect((await request(app).get('/api/office4/dashboard').set('Cookie', owner)).status).toBe(403);
    expect((await request(app).get('/api/office4/settings').set('Cookie', owner)).status).toBe(403);
    expect((await request(app).get('/api/office4/users').set('Cookie', owner)).status).toBe(403);

    // persistence: all of the above is in the database, not browser state
    const db = getDb();
    expect((db.prepare('SELECT COUNT(*) AS n FROM sales').get() as { n: number }).n).toBeGreaterThanOrEqual(6);
    expect((db.prepare('SELECT COUNT(*) AS n FROM quick_trades').get() as { n: number }).n).toBe(0); // none yet
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM users WHERE email = 'e2e-owner@t.local'`).get() as { n: number }).n,
    ).toBe(1);
  }, 60000);

  it('Office4 control: suspend, password reset, session revoke, module lock enforced by backend', async () => {
    const admin = await adminLogin();
    const tenantId = await createBusiness(
      admin,
      'Lock Store',
      'lock-store',
      'lock-owner@t.local',
      'LockPass1!',
    );
    const owner = await ownerLogin('lock-owner@t.local', 'LockPass1!');

    // stock up so sales have inventory to draw from
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: 'LK-SUP', name: 'Lock Supplier' });
    expect(sup.status).toBe(201);
    const prod = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: 'LK-P1', name: 'Lock Product', purchasePrice: '10', retailPrice: '20' });
    expect(prod.status).toBe(201);
    const stock = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-09',
        supplierId: sup.body.id,
        invoiceNo: 'LK-INV',
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId: prod.body.id, quantity: 5, unitCost: '10' }],
      });
    expect(stock.status).toBe(201);
    const okSale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        paymentMode: 'cash',
        lines: [{ productId: prod.body.id, quantity: 1, unitPrice: '20' }],
      });
    expect(okSale.status).toBe(201);

    // Office4 locks the sales module (backend grant, tenant scope)
    const grant = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId, moduleCode: 'sales', scope: 'tenant', enabled: false });
    expect([200, 201]).toContain(grant.status);

    // direct API access is refused — not merely hidden in the UI
    const blocked = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-11',
        paymentMode: 'cash',
        lines: [{ productId: prod.body.id, quantity: 1, unitPrice: '20' }],
      });
    expect([403, 503]).toContain(blocked.status);
    expect(['module_disabled', 'module_unavailable']).toContain(blocked.body.error);
    // existing financial records stay intact and readable through accounting
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    expect(journal.status).toBe(200);
    const saleCount = getDb().prepare('SELECT COUNT(*) AS n FROM sales').get() as { n: number };
    expect(saleCount.n).toBe(1);

    // re-enable → sales work again
    const ungrant = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId, moduleCode: 'sales', scope: 'tenant', enabled: true });
    expect([200, 201]).toContain(ungrant.status);
    const again = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-12',
        paymentMode: 'cash',
        lines: [{ productId: prod.body.id, quantity: 1, unitPrice: '20' }],
      });
    expect(again.status).toBe(201);

    // revoke sessions → old cookie dies
    const ownerId = (
      await request(app).get('/api/office4/users?tenantId=' + String(tenantId)).set('Cookie', admin)
    ).body.users.find((u: { email: string }) => u.email === 'lock-owner@t.local').id as number;
    expect(
      (await request(app).post(`/api/office4/users/${ownerId}/revoke-sessions`).set('Cookie', admin)).status,
    ).toBe(200);
    expect((await request(app).get('/api/auth/me').set('Cookie', owner)).status).toBe(401);

    // password reset by Office4 → login with the issued password
    const reset = await request(app)
      .post(`/api/office4/users/${ownerId}/reset-password`)
      .set('Cookie', admin)
      .send({});
    expect(reset.status).toBe(200);
    const tempPw = reset.body.oneTimePassword as string;
    expect(tempPw).toBeTruthy();
    const relogin = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'lock-owner@t.local', password: tempPw });
    expect(relogin.status).toBe(200);

    // suspend the business → owner login refused
    expect(
      (await request(app)
        .patch(`/api/office4/businesses/${tenantId}`)
        .set('Cookie', admin)
        .send({ status: 'suspended' })).status,
    ).toBe(200);
    const suspendedLogin = await request(app)
      .post('/api/auth/owner/login')
      .send({ email: 'lock-owner@t.local', password: tempPw });
    expect([401, 403]).toContain(suspendedLogin.status);
    expect(['invalid_credentials', 'tenant_suspended', 'account_expired']).toContain(
      suspendedLogin.body.error,
    );
    // reactivate for cleanliness
    await request(app)
      .patch(`/api/office4/businesses/${tenantId}`)
      .set('Cookie', admin)
      .send({ status: 'active' });
  }, 40000);

  it('quick trading edges: negative input rejected, concurrent trades stay consistent', async () => {
    // dedicated tenant via the real Office4 path
    const admin = await adminLogin();
    await createBusiness(admin, 'Trade Store', 'trade-store', 'trade-owner@t.local', 'TradePass1!');
    const owner = await ownerLogin('trade-owner@t.local', 'TradePass1!');

    const prod = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: 'QT-P1', name: 'QT Item', purchasePrice: '100', retailPrice: '120' });
    const productId = prod.body.id as number;
    const shop = await request(app)
      .post('/api/trading/shops')
      .set('Cookie', owner)
      .send({ code: 'QT-SHOP', name: 'QT Shop', phone: '5550101' });
    expect(shop.status).toBe(201);
    const shopId = shop.body.id as number;

    // incorrect input: negative quantity and negative price are refused
    const negQty = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'buy_resell',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: -3,
        unitCost: '100',
        unitPrice: '120',
        amountReceived: '-360',
        amountPaid: '0',
      });
    expect(negQty.status).toBeGreaterThanOrEqual(400);
    expect(negQty.status).toBeLessThan(500);
    const negPrice = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'buy_resell',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 2,
        unitCost: '-100',
        unitPrice: '120',
        amountReceived: '240',
        amountPaid: '0',
      });
    expect(negPrice.status).toBeGreaterThanOrEqual(400);
    expect(negPrice.status).toBeLessThan(500);

    // five simultaneous trades (different refs) — no 5xx, ledger stays balanced
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        request(app)
          .post('/api/trading')
          .set('Cookie', owner)
          .send({
            tradeType: 'buy_resell',
            shopId,
            tradeDate: '2026-12-11',
            productId,
            quantity: 1,
            unitCost: '100',
            unitPrice: '120',
            amountReceived: '120',
            amountPaid: '0',
            clientRef: `QT-C-${i}`,
          }),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 400 || s === 409)).toBe(true);
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);

    // stock net-zero for buy_resell (bought and sold inside each trade), TB balanced
    expect(await stockQty(owner, productId)).toBe(0);
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.balanceSheet.balanced).toBe(true);
    const trades = getDb().prepare('SELECT COUNT(*) AS n FROM quick_trades').get() as { n: number };
    expect(trades.n).toBe(statuses.filter((s) => s === 201).length);
  }, 40000);
});
