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

async function createProduct(cookie: string, overrides: Record<string, unknown> = {}): Promise<number> {
  skuSeq += 1;
  const res = await request(app)
    .post('/api/inventory/products')
    .set('Cookie', cookie)
    .send({ code: `SKU-${skuSeq}`, name: `Product ${skuSeq}`, ...overrides });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function createSupplier(cookie: string, name: string, terms = 30): Promise<number> {
  const res = await request(app)
    .post('/api/suppliers')
    .set('Cookie', cookie)
    .send({ code: `S${Math.floor(Math.random() * 1e8)}`, name, paymentTermsDays: terms });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

/** AP balance for a supplier straight from the accounting engine's open items. */
async function apTotal(cookie: string, supplierId: number): Promise<string> {
  const res = await request(app).get(`/api/suppliers/${supplierId}/statement`).set('Cookie', cookie);
  expect(res.status).toBe(200);
  return res.body.accountsPayable.total as string;
}

describe('cash, credit and partial purchases', () => {
  it('cash purchase updates inventory, cash and the ledger atomically (AP stays zero)', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Cash Supplier');

    const res = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId,
        invoiceNo: 'INV-100',
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId, quantity: 5, unitCost: '200' }],
      });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('paid');
    expect(res.body.total).toBe('1000');
    expect(res.body.paidFunc).toBe('1000');

    // stock arrived
    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    expect((stock.body.stock as { quantity: number; ownership: string }[])[0]).toMatchObject({
      quantity: 5,
      ownership: 'owned',
    });

    // cash register decreased by1000
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cash = (registers.body.registers as { name: string; balance: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!;
    expect(cash.balance).toBe('-1000');

    // journal: Dr1200 / Cr1010 — no AP line
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]).find(
      (e) => e.sourceModule === 'purchase',
    )!;
    expect(entry.lines.find((l) => l.accountCode === '1200' && l.side === 'debit')!.amount).toBe('1000');
    expect(entry.lines.find((l) => l.accountCode === '1010' && l.side === 'credit')!.amount).toBe('1000');
    expect(entry.lines.some((l) => l.accountCode === '2100')).toBe(false);

    // supplier owes nothing
    expect(await apTotal(owner, supplierId)).toBe('0');

    // trial balance still balanced after inventory + cash movement
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.status).toBe(200);
    expect(recon.body.trialBalance.balanced).toBe(true);
  });

  it('credit purchase creates AP with due date; supplier payment settles it', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Credit Supplier', 30);

    const res = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-01-10',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 2, unitCost: '500' }],
      });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('unpaid');
    expect(res.body.total).toBe('1000');

    // due date = invoice date + supplier terms(30)
    const detail = await request(app).get(`/api/purchases/${res.body.purchaseId as number}`).set('Cookie', owner);
    expect(detail.body.purchase.dueDate).toBe('2026-02-09');

    // AP open balance equals the invoice (functional)
    expect(await apTotal(owner, supplierId)).toBe('1000');
    const statement = await request(app).get(`/api/suppliers/${supplierId}/statement`).set('Cookie', owner);
    const due = (statement.body.dueItems as { balance: string; overdue: boolean }[])[0]!;
    expect(due.balance).toBe('1000');
    expect(due.overdue).toBe(true); // long past due "today"

    // supplier statement shows the AP item with the supplier name
    expect((statement.body.accountsPayable.items as { partyName: string }[])[0]!.partyName).toBe('Credit Supplier');

    // pay it fully → AP zero, status paid, cash down
    const pay = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-05', amount: '1000', currency: 'AFN', kind: 'payment' });
    expect(pay.status).toBe(201);
    expect(pay.body.appliedFunc).toBe('1000');
    expect(await apTotal(owner, supplierId)).toBe('0');

    const after = await request(app).get(`/api/purchases/${res.body.purchaseId as number}`).set('Cookie', owner);
    expect(after.body.purchase.status).toBe('paid');
    expect(after.body.purchase.paidFunc).toBe('1000');

    // cash register: −1000 at purchase… wait, credit put nothing out; payment did
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cash = (registers.body.registers as { name: string; balance: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!;
    expect(cash.balance).toBe('-1000');
  });

  it('partial purchase splits cash and AP, then a supplier payment closes the balance', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Partial Supplier');

    const res = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'partial', amount: '400' },
        lines: [{ productId, quantity: 10, unitCost: '100' }],
      });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('partial');
    expect(res.body.total).toBe('1000');
    expect(res.body.paidFunc).toBe('400');

    // AP =600 now
    expect(await apTotal(owner, supplierId)).toBe('600');

    // partial without an amount →400
    const bad = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'partial' },
        lines: [{ productId, quantity: 1, unitCost: '10' }],
      });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_paid_now');

    // partial ≥ total →422/400 from engine semantics (invalid_paid_now)
    const over = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'partial', amount: '1000' },
        lines: [{ productId, quantity: 1, unitCost: '10' }],
      });
    expect(over.status).toBe(400);
    expect(over.body.error).toBe('invalid_paid_now');

    // settle the remaining600
    const pay = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-10', amount: '600', currency: 'AFN', kind: 'payment' });
    expect(pay.status).toBe(201);
    expect(await apTotal(owner, supplierId)).toBe('0');
    const after = await request(app).get(`/api/purchases/${res.body.purchaseId as number}`).set('Cookie', owner);
    expect(after.body.purchase.status).toBe('paid');

    // cash out total =400 +600 =1000
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cash = (registers.body.registers as { name: string; balance: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!;
    expect(cash.balance).toBe('-1000');
  });

  it('computes landed cost exactly:20,000 goods +500 transport +200 other =20,700 inventory', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { valuationMethod: 'fifo' });
    const supplierId = await createSupplier(owner, 'Landed Supplier');

    const res = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-03',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 1, unitCost: '20000' }],
        expenses: [
          { kind: 'freight', description: 'Kabul transport', amount: '500', eligible: true },
          { kind: 'loading', description: 'Loading', amount: '200', eligible: true },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.total).toBe('20700');
    expect(res.body.landedTotal).toBe('700');

    // inventory value includes the landed cost
    const val = await request(app).get(`/api/inventory/valuation?productId=${productId}`).set('Cookie', owner);
    expect(val.body.totalValue).toBe('20700');
    const detail = await request(app).get(`/api/purchases/${res.body.purchaseId as number}`).set('Cookie', owner);
    expect(detail.body.purchase.lines[0].landedShare).toBe('700');
    expect(detail.body.purchase.expenses).toHaveLength(2);

    // journal: Dr1200 =20700, Cr AP =20700
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]).find(
      (e) => e.sourceModule === 'purchase',
    )!;
    expect(entry.lines.find((l) => l.accountCode === '1200' && l.side === 'debit')!.amount).toBe('20700');
    expect(entry.lines.find((l) => l.accountCode === '2100' && l.side === 'credit')!.amount).toBe('20700');
    expect(await apTotal(owner, supplierId)).toBe('20700');

    // multi-line allocation is exact (remainder to the last line)
    const productId2 = await createProduct(owner);
    const supplierId2 = await createSupplier(owner, 'Landed2');
    const two = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-03',
        supplierId: supplierId2,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [
          { productId, quantity: 10, unitCost: '1000' },
          { productId: productId2, quantity: 5, unitCost: '2000' },
        ],
        expenses: [{ kind: 'freight', amount: '700', eligible: true }],
      });
    expect(two.status).toBe(201);
    expect(two.body.total).toBe('20700');
    const twoDetail = await request(app)
      .get(`/api/purchases/${two.body.purchaseId as number}`)
      .set('Cookie', owner);
    const shares = (twoDetail.body.purchase.lines as { landedShare: string }[]).map((l) => l.landedShare);
    expect(shares).toEqual(['350', '350']); //700 ×10000/20000, remainder exact
    const val2 = await request(app).get(`/api/inventory/valuation`).set('Cookie', owner);
    const ownedTotal = (val2.body.rows as { productId: number; value: string; ownership: string }[])
      .filter((r) => r.ownership === 'owned' && (r.productId === productId || r.productId === productId2))
      .reduce((acc, r) => acc + Number(r.value), 0);
    expect(ownedTotal).toBe(20700 + 20700);
  });

  it('capitalizes eligible acquisition costs and expenses ineligible ones to the P&L', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Ineligible Supplier');

    const res = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-04',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 1, unitCost: '1000' }],
        expenses: [
          { kind: 'freight', amount: '100', eligible: true },
          { kind: 'insurance', amount: '50', eligible: false },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.landedTotal).toBe('100');
    expect(res.body.total).toBe('1150');

    // inventory only carries the eligible part
    const val = await request(app).get(`/api/inventory/valuation?productId=${productId}`).set('Cookie', owner);
    expect(val.body.totalValue).toBe('1100');

    // the ineligible50 hit transportation/other expense via6500/6900
    const income = await request(app).get('/api/accounting/statements/income').set('Cookie', owner);
    const expenseTotal = Number(income.body.totalExpenses);
    expect(expenseTotal).toBe(50);
  });
});

describe('supplier balances, advances and statements', () => {
  it('tracks supplier balances across multiple invoices and FIFO payments', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Multi Invoice');

    const a = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 1, unitCost: '600' }],
      });
    const b = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 1, unitCost: '400' }],
      });
    expect(await apTotal(owner, supplierId)).toBe('1000');

    // partial payment of700 → FIFO clears invoice A(600) and part of B(100)
    const pay = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-05', amount: '700', currency: 'AFN', kind: 'payment' });
    expect(pay.status).toBe(201);
    expect(await apTotal(owner, supplierId)).toBe('300');

    const pa = await request(app).get(`/api/purchases/${a.body.purchaseId as number}`).set('Cookie', owner);
    const pb = await request(app).get(`/api/purchases/${b.body.purchaseId as number}`).set('Cookie', owner);
    expect(pa.body.purchase.status).toBe('paid');
    expect(pa.body.purchase.paidFunc).toBe('600');
    expect(pb.body.purchase.status).toBe('partial');
    expect(pb.body.purchase.paidFunc).toBe('100');

    // payment history is recorded
    const history = await request(app).get(`/api/suppliers/${supplierId}/history`).set('Cookie', owner);
    expect((history.body.payments as { kind: string }[])[0]!.kind).toBe('payment');
    expect(history.body.purchases).toHaveLength(2);

    // overpaying beyond AP is capped (only open balance is allocated)
    const overpay = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-06', amount: '500', currency: 'AFN', kind: 'payment' });
    expect(overpay.status).toBe(201);
    expect(overpay.body.appliedFunc).toBe('300'); // capped at the open balance
    expect(await apTotal(owner, supplierId)).toBe('0');
  });

  it('records advance payments as an asset and applies them to purchases', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Advance Supplier');

    const adv = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-01', amount: '2000', currency: 'AFN', kind: 'advance' });
    expect(adv.status).toBe(201);

    // advance is NOT in AP; it sits in1150 Supplier Advances
    expect(await apTotal(owner, supplierId)).toBe('0');
    const balance = await request(app)
      .get(`/api/suppliers/${supplierId}/statement`)
      .set('Cookie', owner);
    expect(balance.body.advances.total).toBe('2000');
    expect(balance.body.advances.balance).toBe('2000');

    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cash = (registers.body.registers as { name: string; balance: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!;
    expect(cash.balance).toBe('-2000');

    // a credit purchase, then apply the advance against it
    const purchase = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 1, unitCost: '1500' }],
      });
    expect(purchase.status).toBe(201);
    expect(await apTotal(owner, supplierId)).toBe('1500');

    const apply = await request(app)
      .post(`/api/suppliers/${supplierId}/advances/${adv.body.paymentId as number}/apply`)
      .set('Cookie', owner)
      .send({});
    expect(apply.status).toBe(201);
    expect(apply.body.appliedFunc).toBe('1500');

    expect(await apTotal(owner, supplierId)).toBe('0');
    const after = await request(app)
      .get(`/api/purchases/${purchase.body.purchaseId as number}`)
      .set('Cookie', owner);
    expect(after.body.purchase.status).toBe('paid');

    const stmt2 = await request(app).get(`/api/suppliers/${supplierId}/statement`).set('Cookie', owner);
    expect(stmt2.body.advances.balance).toBe('500'); //2000 −1500

    // applying again beyond the advance →409 no_open_purchases (AP already settled)
    const again = await request(app)
      .post(`/api/suppliers/${supplierId}/advances/${adv.body.paymentId as number}/apply`)
      .set('Cookie', owner)
      .send({});
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('no_open_purchases');
  });

  it('converts foreign-currency advances to functional in the statement (never negative)', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'FX Advance Supplier');

    // a USD register + the rate in effect on the payment date
    const reg = await request(app)
      .post('/api/accounting/registers')
      .set('Cookie', owner)
      .send({ kind: 'cash', name: 'USD Cash FX-Adv', currency: 'USD' });
    expect(reg.status).toBe(201);
    const rate = await request(app)
      .post('/api/accounting/fx-rates')
      .set('Cookie', owner)
      .send({ currency: 'USD', date: '2026-11-01', rate: '70' });
    expect(rate.status).toBe(201);

    //100 USD advance =7000 AFN functional at the payment-date rate
    const adv = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        amount: '100',
        currency: 'USD',
        kind: 'advance',
        registerId: reg.body.id as number,
      });
    expect(adv.status).toBe(201);

    const stmt = await request(app).get(`/api/suppliers/${supplierId}/statement`).set('Cookie', owner);
    expect(stmt.body.advances.total).toBe('7000'); // converted, not dropped
    expect(stmt.body.advances.applied).toBe('0');
    expect(stmt.body.advances.balance).toBe('7000');

    // a credit purchase, then apply part of the advance against it
    const purchase = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 1, unitCost: '1500' }],
      });
    expect(purchase.status).toBe(201);

    const apply = await request(app)
      .post(`/api/suppliers/${supplierId}/advances/${adv.body.paymentId as number}/apply`)
      .set('Cookie', owner)
      .send({});
    expect(apply.status).toBe(201);
    expect(apply.body.appliedFunc).toBe('1500');

    const after = await request(app).get(`/api/suppliers/${supplierId}/statement`).set('Cookie', owner);
    expect(after.body.advances.total).toBe('7000');
    expect(after.body.advances.applied).toBe('1500');
    expect(after.body.advances.balance).toBe('5500'); // converted total − applied, never negative
    expect(after.body.accountsPayable.total).toBe('0');
  });

  it('does not apply supplier PATCH fields when a later field is invalid', async () => {
    const owner = await ownerCookie();
    const created = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: 'SUP-ATOMIC', name: 'Atomic Supplier' });
    expect(created.status).toBe(201);

    const bad = await request(app)
      .patch(`/api/suppliers/${created.body.id as number}`)
      .set('Cookie', owner)
      .send({ name: 'Renamed Supplier', paymentTermsDays: -1 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_terms');

    const list = await request(app).get('/api/suppliers').set('Cookie', owner);
    const found = (list.body.suppliers as { id: number; name: string }[]).find(
      (s) => s.id === created.body.id,
    );
    expect(found?.name).toBe('Atomic Supplier'); // rejected payload changed nothing
  });

  it('keeps supplier price history for purchased products', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Price Supplier');

    await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId, quantity: 3, unitCost: '111.5' }],
      });
    await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId, quantity: 3, unitCost: '119.99' }],
      });

    const prices = await request(app).get(`/api/suppliers/${supplierId}/prices`).set('Cookie', owner);
    expect(prices.status).toBe(200);
    const rows = prices.body.prices as { productId: number; unitCost: string; date: string }[];
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.unitCost)).toEqual(expect.arrayContaining(['111.5', '119.99']));

    // last cost feeds the product's purchase price (functional)
    const product = await request(app).get(`/api/inventory/products/${productId}`).set('Cookie', owner);
    expect(product.body.product.purchasePrice).toBe('119.99');
  });
});

describe('purchase orders & goods received', () => {
  it('creates a PO, receives goods and posts the invoice atomically', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'PO Supplier');

    const po = await request(app)
      .post('/api/purchases/orders')
      .set('Cookie', owner)
      .send({
        supplierId,
        orderDate: '2026-12-01',
        expectedDate: '2026-12-10',
        lines: [
          { productId, quantity: 4, unitCost: '250', warrantyMonths: 12 },
          { productId, quantity: 6, unitCost: '250' },
        ],
        notes: 'restock',
      });
    expect(po.status).toBe(201);
    expect(po.body.poNo).toBe(1);

    const sent = await request(app)
      .post(`/api/purchases/orders/${po.body.id as number}/status`)
      .set('Cookie', owner)
      .send({ status: 'sent' });
    expect(sent.status).toBe(200);

    // receive everything with a credit invoice
    const received = await request(app)
      .post(`/api/purchases/orders/${po.body.id as number}/receive`)
      .set('Cookie', owner)
      .send({ date: '2026-12-08', payment: { mode: 'credit' } });
    expect(received.status).toBe(201);
    expect(received.body.total).toBe('2500'); //10 ×250
    expect(received.body.status).toBe('unpaid');

    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    expect((stock.body.stock as { quantity: number }[])[0]!.quantity).toBe(10);

    const orders = await request(app).get('/api/purchases/orders').set('Cookie', owner);
    const order = orders.body.orders as { id: number; status: string; lines: { receivedQty: number }[] }[];
    expect(order[0]!.status).toBe('received');
    expect(order[0]!.lines.reduce((a, l) => a + l.receivedQty, 0)).toBe(10);

    // goods receipt history exists
    const receipts = await request(app).get('/api/purchases/receipts').set('Cookie', owner);
    expect(receipts.body.receipts).toHaveLength(1);
    expect((receipts.body.receipts as { supplierName: string }[])[0]!.supplierName).toBe('PO Supplier');

    // warranty flows onto serials when provided
    const serialPurchase = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-09',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 1, unitCost: '300', warrantyMonths: 6, serials: ['PO-SN-1'] }],
      });
    expect(serialPurchase.status).toBe(201);
    const serials = await request(app).get('/api/inventory/serials?q=PO-SN-1').set('Cookie', owner);
    const sn = (serials.body.serials as { warrantyUntil: string }[])[0]!;
    expect(sn.warrantyUntil).toBe('2027-06-09');

    // receiving a closed PO →409
    const again = await request(app)
      .post(`/api/purchases/orders/${po.body.id as number}/receive`)
      .set('Cookie', owner)
      .send({ date: '2026-12-09', payment: { mode: 'credit' } });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('po_not_open');
  });
});

describe('accounting integration, concurrency & rollback', () => {
  it('keeps the whole ledger consistent through purchase → payment (integration)', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Integration Supplier');

    // mixed activity: credit purchase with eligible + ineligible costs, then partial payment
    const purchase = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'partial', amount: '500' },
        lines: [{ productId, quantity: 4, unitCost: '500' }],
        expenses: [
          { kind: 'freight', amount: '100', eligible: true },
          { kind: 'insurance', amount: '60', eligible: false },
        ],
      });
    expect(purchase.status).toBe(201);
    // total =2000 goods +160 expenses =2160; paid500 → AP1660
    expect(purchase.body.total).toBe('2160');
    expect(await apTotal(owner, supplierId)).toBe('1660');

    // journal decomposition: inventory2100(2000+100), expense60, cash500, AP1660
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]).find(
      (e) => e.sourceModule === 'purchase',
    )!;
    expect(entry.lines.find((l) => l.accountCode === '1200')!.amount).toBe('2100');
    expect(entry.lines.find((l) => l.side === 'debit' && l.accountCode !== '1200' && l.accountCode !== '6500' && l.accountCode !== '6900')).toBeUndefined();
    const expLine = entry.lines.find((l) => (l.accountCode === '6500' || l.accountCode === '6900') && l.side === 'debit')!;
    expect(expLine.amount).toBe('60');

    // settlement
    const pay = await request(app)
      .post(`/api/suppliers/${supplierId}/payments`)
      .set('Cookie', owner)
      .send({ date: '2026-12-06', amount: '1660', currency: 'AFN', kind: 'payment' });
    expect(pay.status).toBe(201);
    expect(await apTotal(owner, supplierId)).toBe('0');

    // three-way check: TB balanced, BS identity, inventory value on books = stock value
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.balanceSheet.balanced).toBe(true);

    const val = await request(app).get(`/api/inventory/valuation?productId=${productId}`).set('Cookie', owner);
    const stockValue = val.body.totalValue as string;
    const accounts = await request(app).get('/api/accounting/accounts').set('Cookie', owner);
    const invId = (accounts.body.accounts as { code: string; id: number }[]).find((a) => a.code === '1200')!.id;
    const bal = await request(app).get(`/api/accounting/accounts/${invId}/balance`).set('Cookie', owner);
    expect(bal.body.balance).toBe(stockValue); // GL inventory = physical valuation
    expect(stockValue).toBe('2100'); //4×500 +100 landed; ineligible60 excluded
  });

  it('handles concurrent operations: sequential numbering, one winner per serial and per stock', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Concurrent Supplier');

    // two purchases in flight → both succeed with distinct purchase numbers and correct stock
    const [p1, p2] = await Promise.all([
      request(app)
        .post('/api/purchases')
        .set('Cookie', owner)
        .send({
          date: '2026-12-01',
          supplierId,
          currency: 'AFN',
          payment: { mode: 'credit' },
          lines: [{ productId, quantity: 3, unitCost: '100' }],
        }),
      request(app)
        .post('/api/purchases')
        .set('Cookie', owner)
        .send({
          date: '2026-12-01',
          supplierId,
          currency: 'AFN',
          payment: { mode: 'credit' },
          lines: [{ productId, quantity: 4, unitCost: '100' }],
        }),
    ]);
    expect(p1.status).toBe(201);
    expect(p2.status).toBe(201);
    const nos = [p1.body.purchaseNo, p2.body.purchaseNo].sort();
    expect(nos).toEqual([1, 2]);
    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    expect((stock.body.stock as { quantity: number }[])[0]!.quantity).toBe(7);

    // duplicate serial across concurrent purchases → exactly one wins
    const serialId = await createProduct(owner, { trackSerials: true });
    const [s1, s2] = await Promise.all([
      request(app)
        .post('/api/purchases')
        .set('Cookie', owner)
        .send({
          date: '2026-12-02',
          supplierId,
          currency: 'AFN',
          payment: { mode: 'cash', amount: '100' },
          lines: [{ productId: serialId, quantity: 1, unitCost: '100', serials: ['RACE-SN'] }],
        }),
      request(app)
        .post('/api/purchases')
        .set('Cookie', owner)
        .send({
          date: '2026-12-02',
          supplierId,
          currency: 'AFN',
          payment: { mode: 'cash', amount: '100' },
          lines: [{ productId: serialId, quantity: 1, unitCost: '100', serials: ['RACE-SN'] }],
        }),
    ]);
    const statuses = [s1.status, s2.status].sort();
    expect(statuses).toEqual([201, 409]);
    const serialStock = await request(app)
      .get(`/api/inventory/stock?productId=${serialId}`)
      .set('Cookie', owner);
    expect((serialStock.body.stock as { quantity: number }[])[0]!.quantity).toBe(1); // only the winner landed

    // concurrent over-adjustments → exactly one succeeds, stock never goes negative
    const [a1, a2] = await Promise.all([
      request(app)
        .post('/api/inventory/adjustments')
        .set('Cookie', owner)
        .send({
          warehouseId: 1,
          date: '2026-12-03',
          reason: 'writeoff',
          lines: [{ productId, qtyDelta: -6 }],
        }),
      request(app)
        .post('/api/inventory/adjustments')
        .set('Cookie', owner)
        .send({
          warehouseId: 1,
          date: '2026-12-03',
          reason: 'writeoff',
          lines: [{ productId, qtyDelta: -6 }],
        }),
    ]);
    const adjStatuses = [a1.status, a2.status].sort();
    expect(adjStatuses).toEqual([201, 409]);
    const stockAfter = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    expect((stockAfter.body.stock as { quantity: number }[])[0]!.quantity).toBeGreaterThanOrEqual(0);

    // books still reconcile after all the races
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
  });

  it('rolls back the entire purchase when the accounting leg fails (closed period)', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const supplierId = await createSupplier(owner, 'Rollback Supplier');

    // baseline counts
    const beforePurchases = countRows('purchases');
    const beforeMovements = countRows('stock_movements');
    const beforeJournal = countRows('journal_entries');
    const beforePrices = countRows('supplier_price_history');

    // close every period of FY2026 so the purchase date falls in a closed period
    for (let m = 1; m <= 12; m++) {
      const code = `2026-${String(m).padStart(2, '0')}`;
      const close = await request(app)
        .post(`/api/accounting/periods/${code}/close`)
        .set('Cookie', owner);
      expect(close.status).toBe(200);
    }

    const res = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 2, unitCost: '100' }],
        expenses: [{ kind: 'freight', amount: '20', eligible: true }],
      });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('period_closed');

    // nothing was left behind: no purchase, no stock, no journal, no price history
    expect(countRows('purchases')).toBe(beforePurchases);
    expect(countRows('stock_movements')).toBe(beforeMovements);
    expect(countRows('journal_entries')).toBe(beforeJournal);
    expect(countRows('supplier_price_history')).toBe(beforePrices);
    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    expect((stock.body.stock as unknown[]).length).toBe(0);
    expect(await apTotal(owner, supplierId)).toBe('0');
  });
});

function countRows(table: string): number {
  const db = getDb();
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}
