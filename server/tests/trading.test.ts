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

async function quickPurchase(cookie: string, productId: number, qty: number, unitCost: string): Promise<void> {
  const sup = await request(app)
    .post('/api/suppliers')
    .set('Cookie', cookie)
    .send({ code: `S${Math.floor(Math.random() * 1e8)}`, name: `Sup ${Math.floor(Math.random() * 1e6)}` });
  const res = await request(app)
    .post('/api/purchases')
    .set('Cookie', cookie)
    .send({
      date: '2026-12-01',
      supplierId: sup.body.id,
      invoiceNo: `INV-${Math.floor(Math.random() * 1e8)}`,
      currency: 'AFN',
      payment: { mode: 'cash' },
      lines: [{ productId, quantity: qty, unitCost }],
    });
  expect(res.status).toBe(201);
}

async function createShop(cookie: string, code: string, name: string): Promise<number> {
  const res = await request(app)
    .post('/api/trading/shops')
    .set('Cookie', cookie)
    .send({ code, name, phone: '555000' });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function registerBalance(cookie: string, name: string): Promise<string> {
  const res = await request(app).get('/api/accounting/registers').set('Cookie', cookie);
  const reg = (res.body.registers as { name: string; balance: string }[]).find((r) => r.name === name);
  expect(reg).toBeTruthy();
  return reg!.balance;
}

async function stockQty(cookie: string, productId: number, ownership = 'owned'): Promise<number> {
  const res = await request(app)
    .get(`/api/inventory/stock?productId=${productId}&ownership=${ownership}`)
    .set('Cookie', cookie);
  return (res.body.stock as { quantity: number }[]).reduce((a, r) => a + r.quantity, 0);
}

async function accountBalance(cookie: string, code: string): Promise<number> {
  const res = await request(app).get(`/api/accounting/accounts/${code}/balance`).set('Cookie', cookie);
  if (res.status !== 200) {
    // fall back: sum posted journal lines for the account
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', cookie);
    let bal = 0;
    for (const e of journal.body.entries as { lines: { accountCode: string; side: string; amount: string }[] }[]) {
      for (const l of e.lines) {
        if (l.accountCode === code) bal += l.side === 'debit' ? Number(l.amount) : -Number(l.amount);
      }
    }
    return bal;
  }
  return Number(res.body.balance ?? res.body.total ?? 0);
}

function balanced(entry: { lines: { side: string; amount: string }[] }): boolean {
  const dr = entry.lines.filter((l) => l.side === 'debit').reduce((a, l) => a + Number(l.amount), 0);
  const cr = entry.lines.filter((l) => l.side === 'credit').reduce((a, l) => a + Number(l.amount), 0);
  return Math.abs(dr - cr) < 1e-9;
}

describe('quick trading — Accounting Example A', () => {
  it('buy 20,000 → sell 22,500 cash: GP 2,500, payable 20,000, stock zero', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-A', 'Shop A');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const trade = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'buy_resell',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 10,
        unitCost: '2000',
        unitPrice: '2250',
        amountReceived: '22500',
        amountPaid: '0',
      });
    expect(trade.status).toBe(201);
    expect(trade.body.revenue).toBe('22500');
    expect(trade.body.cogs).toBe('20000');
    expect(trade.body.grossMargin).toBe('2500');
    expect(trade.body.receivable).toBe('0');
    expect(trade.body.payable).toBe('20000');
    expect(trade.body.settlementStatus).toBe('partial');

    // physical inventory: bought 10, sold 10 → zero
    expect(await stockQty(owner, productId)).toBe(0);
    // cash in
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(22500);
    // shop owes 20,000 (never netted against the cash)
    const st = await request(app)
      .get(`/api/trading/shops/${shopId}/statement?from=2026-12-01&to=2026-12-31`)
      .set('Cookie', owner);
    expect(st.status).toBe(200);
    expect(st.body.closing.payable).toBe('20000');
    expect(st.body.closing.receivable).toBe('0');
    expect(st.body.tradingMargins).toBe('2500');

    // the journal: Dr1200 acq + Dr5100 cogs / Cr4100 rev + Cr1010 cash + Cr2170 payable
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (
      journal.body.entries as {
        sourceModule: string;
        lines: { accountCode: string; side: string; amount: string; partyType?: string | null }[];
      }[]
    ).find((e) => e.sourceModule === 'trading')!;
    expect(balanced(entry)).toBe(true);
    expect(entry.lines.some((l) => l.accountCode === '2170' && l.side === 'credit' && l.amount === '20000')).toBe(true);
    expect(entry.lines.some((l) => l.accountCode === '4100' && l.side === 'credit' && l.amount === '22500')).toBe(true);
    expect(entry.lines.some((l) => l.accountCode === '5100' && l.side === 'debit' && l.amount === '20000')).toBe(true);
    expect(entry.lines.some((l) => l.accountCode === '1010' && l.side === 'debit' && l.amount === '22500')).toBe(true);
    // no AP (2100) — the source is a shop, not a registered supplier
    expect(entry.lines.some((l) => l.accountCode === '2100')).toBe(false);
  });

  it('with 300 direct expenses the contribution is 2,200 (not net profit)', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-A2', 'Shop A2');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const trade = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'buy_resell',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 10,
        unitCost: '2000',
        unitPrice: '2250',
        amountReceived: '22500',
        directExpenses: '300',
      });
    expect(trade.status).toBe(201);
    expect(trade.body.contribution).toBe('2200'); // 2500 − 300

    // expenses left the register as cash, posted to 6900
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(22200);
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (
      journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]
    ).find((e) => e.sourceModule === 'trading')!;
    expect(entry.lines.some((l) => l.accountCode === '6900' && l.side === 'debit' && l.amount === '300')).toBe(true);
    expect(balanced(entry)).toBe(true);

    // contribution is NOT an account: the summary reports it separately
    const summary = await request(app).get('/api/trading/summary?from=2026-12-01&to=2026-12-31').set('Cookie', owner);
    expect(summary.body.contribution).toBe('2200');
    expect(summary.body.note).toContain('not net profit');
    const accounts = await request(app).get('/api/accounting/accounts').set('Cookie', owner);
    const codes = (accounts.body.accounts as { code: string }[]).map((a) => a.code);
    expect(codes).not.toContain('2200');
  });
});

describe('quick trading — Accounting Example B (custody)', () => {
  it('custody borrow + return of unsold goods is history only', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-B', 'Shop B');
    const ownedBefore = await stockQty(owner, productId);
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const borrow = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'custody_in',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 5,
      });
    expect(borrow.status).toBe(201);
    expect(borrow.body.entryId).toBeNull(); // no fictitious journal
    expect(borrow.body.revenue).toBe('0');
    expect(borrow.body.payable).toBe('0');

    // custody stock exists separately; owned stock untouched; no cash moved
    expect(await stockQty(owner, productId, 'custody')).toBe(5);
    expect(await stockQty(owner, productId, 'owned')).toBe(ownedBefore);
    expect(await registerBalance(owner, 'Cash on Hand')).toBe(cashBefore);

    const giveBack = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'custody_return',
        shopId,
        tradeDate: '2026-12-12',
        productId,
        quantity: 3,
      });
    expect(giveBack.status).toBe(201);
    expect(giveBack.body.entryId).toBeNull();
    expect(await stockQty(owner, productId, 'custody')).toBe(2);

    // returning more than borrowed → 409, nothing moves
    const over = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'custody_return',
        shopId,
        tradeDate: '2026-12-13',
        productId,
        quantity: 3,
      });
    expect(over.status).toBe(409);
    expect(over.body.error).toBe('custody_exceeded');
    expect(await stockQty(owner, productId, 'custody')).toBe(2);

    // no revenue, no payable anywhere
    const summary = await request(app).get('/api/trading/summary').set('Cookie', owner);
    expect(summary.body.revenue).toBe('0');
    expect(summary.body.contribution).toBe('0');
    const st = await request(app).get(`/api/trading/shops/${shopId}/statement`).set('Cookie', owner);
    expect(st.body.closing.payable).toBe('0');
    expect(st.body.closing.receivable).toBe('0');
    expect(st.body.pendingCustody).toHaveLength(1);
    expect(st.body.pendingCustody[0].quantity).toBe(2);
  });
});

describe('quick trading — Accounting Example C (agent / commission)', () => {
  it('commission sale recognizes only the commission, not full revenue', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-C', 'Shop C');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    // owner consigns 10 units at their price of 2,000 each
    const consign = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'consignment_in',
        shopId,
        tradeDate: '2026-12-09',
        productId,
        quantity: 10,
      });
    expect(consign.status).toBe(201);
    expect(consign.body.entryId).toBeNull(); // consignment receipt: no payable yet

    // store sells all 10 at 2,250 → 22,500 cash; owner is owed 20,000
    const sale = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'commission_sale',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 10,
        unitCost: '2000',
        unitPrice: '2250',
        amountReceived: '22500',
      });
    expect(sale.status).toBe(201);
    expect(sale.body.grossMargin).toBe('2500'); // commission
    expect(sale.body.payable).toBe('20000'); // owner's money
    expect(sale.body.receivable).toBe('0');
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(22500);

    // selling beyond the consigned quantity → 409
    const over = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'commission_sale',
        shopId,
        tradeDate: '2026-12-11',
        productId,
        quantity: 1,
        unitCost: '2000',
        unitPrice: '2250',
      });
    expect(over.status).toBe(409);
    expect(over.body.error).toBe('consignment_exceeded');

    // principal-vs-agent: the journal credits commission income (4900), never 4100
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (
      journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]
    ).find((e) => e.sourceModule === 'trading')!;
    expect(entry.lines.some((l) => l.accountCode === '4900' && l.side === 'credit' && l.amount === '2500')).toBe(true);
    expect(entry.lines.some((l) => l.accountCode === '4100')).toBe(false);
    expect(balanced(entry)).toBe(true);

    // statement reports commission income
    const st = await request(app).get(`/api/trading/shops/${shopId}/statement`).set('Cookie', owner);
    expect(st.body.commissionIncome).toBe('2500');
    expect(st.body.closing.payable).toBe('20000');

    // partial settlement: pay the owner 12,000 of the 20,000
    const settle = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'settlement',
        shopId,
        tradeDate: '2026-12-12',
        amountPaid: '12000',
      });
    expect(settle.status).toBe(201);
    const st2 = await request(app).get(`/api/trading/shops/${shopId}/statement`).set('Cookie', owner);
    expect(st2.body.closing.payable).toBe('8000');

    // summary excludes the sale size from revenue but reports commission
    const summary = await request(app).get('/api/trading/summary').set('Cookie', owner);
    expect(summary.body.commissionIncome).toBe('2500');
    expect(summary.body.revenue).toBe('0');
  });

  it('below owner price is rejected', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-C2', 'Shop C2');
    await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({ tradeType: 'consignment_in', shopId, tradeDate: '2026-12-09', productId, quantity: 2 });
    const bad = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'commission_sale',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 2,
        unitCost: '2000',
        unitPrice: '1500', // below owner price
      });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('below_owner_price');
  });
});

describe('quick trading — credit purchase, supply, direct delivery, exchange', () => {
  it('credit purchase + immediate resale records partial settlement', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-D', 'Shop D');

    const trade = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'credit_buy_resell',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 4,
        unitCost: '500',
        unitPrice: '750',
        amountReceived: '1500', // customer paid half
        amountPaid: '500', // paid the source 500 of 2,000
      });
    expect(trade.status).toBe(201);
    expect(trade.body.revenue).toBe('3000');
    expect(trade.body.cogs).toBe('2000');
    expect(trade.body.receivable).toBe('1500');
    expect(trade.body.payable).toBe('1500');
    expect(trade.body.settlementStatus).toBe('partial');

    const st = await request(app).get(`/api/trading/shops/${shopId}/statement`).set('Cookie', owner);
    // the receivable is customer AR (1100) — the shop statement only shows shop books
    expect(st.body.closing.receivable).toBe('0');
    expect(st.body.closing.payable).toBe('1500');

    // settlement of the full remaining payable
    const settle = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({ tradeType: 'settlement', shopId, tradeDate: '2026-12-11', amountPaid: '1500' });
    expect(settle.status).toBe(201);
    const st2 = await request(app).get(`/api/trading/shops/${shopId}/statement`).set('Cookie', owner);
    expect(st2.body.closing.payable).toBe('0');
    expect(st2.body.settlements).toHaveLength(1);
  });

  it('supply out then return of unsold goods reverses the receivable at sale price', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-E', 'Shop E');
    await quickPurchase(owner, productId, 10, '300'); // our cost basis

    const supply = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'supply_out',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 5,
        unitPrice: '500',
        amountReceived: '0',
      });
    expect(supply.status).toBe(201);
    expect(supply.body.revenue).toBe('2500');
    expect(supply.body.cogs).toBe('1500'); // FIFO from our purchase
    expect(supply.body.receivable).toBe('2500');
    expect(await stockQty(owner, productId)).toBe(5);

    // shop returns 2 unsold units
    const back = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'supply_return',
        shopId,
        tradeDate: '2026-12-12',
        productId,
        quantity: 2,
        unitCost: '300',
      });
    expect(back.status).toBe(201);
    expect(await stockQty(owner, productId)).toBe(7);
    const st = await request(app).get(`/api/trading/shops/${shopId}/statement`).set('Cookie', owner);
    expect(st.body.closing.receivable).toBe('1500'); // 2500 − 2×500

    // returning more than supplied → 409
    const over = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'supply_return',
        shopId,
        tradeDate: '2026-12-13',
        productId,
        quantity: 4,
        unitCost: '300',
      });
    expect(over.status).toBe(409);
    expect(over.body.error).toBe('return_exceeds_supplied');
  });

  it('direct delivery posts principal and agent variants correctly', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-F', 'Shop F');

    // principal: full revenue + supplier payable
    const principal = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'direct_delivery',
        shopId,
        tradeDate: '2026-12-10',
        productId,
        quantity: 2,
        unitCost: '1000',
        unitPrice: '1500',
        amountReceived: '3000',
      });
    expect(principal.status).toBe(201);
    expect(principal.body.grossMargin).toBe('1000');
    expect(principal.body.payable).toBe('2000');

    // agent: commission only
    const agent = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'direct_delivery',
        shopId,
        tradeDate: '2026-12-11',
        productId,
        quantity: 2,
        unitCost: '1000',
        unitPrice: '1500',
        amountReceived: '3000',
        agent: true,
      });
    expect(agent.status).toBe(201);
    expect(agent.body.grossMargin).toBe('1000');
    const summary = await request(app).get('/api/trading/summary').set('Cookie', owner);
    expect(summary.body.commissionIncome).toBe('1000');
    expect(summary.body.revenue).toBe('3000'); // principal only
  });

  it('inter-store exchange swaps goods and records both sides', async () => {
    const owner = await ownerCookie();
    const inProduct = await createProduct(owner);
    const outProduct = await createProduct(owner);
    await quickPurchase(owner, outProduct, 5, '400');
    const shopId = await createShop(owner, 'SHOP-G', 'Shop G');

    const ex = await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'inter_store_exchange',
        shopId,
        tradeDate: '2026-12-10',
        productId: inProduct,
        quantity: 3,
        unitCost: '100', // what we pay for what we receive
        outProductId: outProduct,
        outQuantity: 2,
        outUnitPrice: '700', // what we get for what we hand over
        amountPaid: '100',
        amountReceived: '1400',
      });
    expect(ex.status).toBe(201);
    expect(ex.body.revenue).toBe('1400');
    expect(ex.body.payable).toBe('200'); // 300 acquisition − 100 paid
    expect(ex.body.receivable).toBe('0');
    expect(await stockQty(owner, inProduct)).toBe(3);
    expect(await stockQty(owner, outProduct)).toBe(3); // 5 − 2
    const st = await request(app).get(`/api/trading/shops/${shopId}/statement`).set('Cookie', owner);
    expect(st.body.closing.payable).toBe('200');
    expect(st.body.productsReceived).toBe(3);
    expect(st.body.productsSupplied).toBe(2);
  });
});

describe('quick trading — idempotency and workload', () => {
  it('duplicate client_ref posts the trade only once', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shopId = await createShop(owner, 'SHOP-H', 'Shop H');
    const payload = {
      tradeType: 'buy_resell',
      shopId,
      tradeDate: '2026-12-10',
      productId,
      quantity: 1,
      unitCost: '100',
      unitPrice: '150',
      amountReceived: '150',
      clientRef: 'QT-REF-1',
    };
    const a = await request(app).post('/api/trading').set('Cookie', owner).send(payload);
    expect(a.status).toBe(201);
    const b = await request(app).post('/api/trading').set('Cookie', owner).send(payload);
    expect(b.status).toBe(200);
    expect(b.body.duplicate).toBe(true);
    expect(b.body.tradeId).toBe(a.body.tradeId);
    const summary = await request(app).get('/api/trading/summary').set('Cookie', owner);
    expect(summary.body.trades).toBe(1);
  });

  it('simulated workload: >100 inter-store transactions in one day', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shop1 = await createShop(owner, 'WL-1', 'Workload Shop 1');
    const shop2 = await createShop(owner, 'WL-2', 'Workload Shop 2');
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    let posted = 0;
    // 120 rapid buy+sell trades alternating between two shops
    for (let i = 0; i < 120; i++) {
      const res = await request(app)
        .post('/api/trading')
        .set('Cookie', owner)
        .send({
          tradeType: 'buy_resell',
          shopId: i % 2 === 0 ? shop1 : shop2,
          tradeDate: '2026-12-15',
          productId,
          quantity: 1,
          unitCost: '100',
          unitPrice: '150',
          amountReceived: '150',
          clientRef: `WL-${i}`,
        });
      if (res.status === 201) posted++;
      else expect(res.status).toBe(200); // idempotent replays also acceptable
    }
    expect(posted).toBe(120);

    // stock never drifts: each trade buys and sells one unit
    expect(await stockQty(owner, productId)).toBe(0);

    // cash: +150 × 120
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(18000);

    const summary = await request(app).get('/api/trading/summary?from=2026-12-15&to=2026-12-15').set('Cookie', owner);
    expect(summary.body.trades).toBe(120);
    expect(summary.body.revenue).toBe('18000');
    expect(summary.body.cogs).toBe('12000');
    expect(summary.body.contribution).toBe('6000');

    // both shop statements agree with the journal
    const st1 = await request(app)
      .get(`/api/trading/shops/${shop1}/statement?from=2026-12-15&to=2026-12-15`)
      .set('Cookie', owner);
    const st2 = await request(app)
      .get(`/api/trading/shops/${shop2}/statement?from=2026-12-15&to=2026-12-15`)
      .set('Cookie', owner);
    expect(st1.body.productsReceived).toBe(60);
    expect(st2.body.productsReceived).toBe(60);

    // every trading journal entry balances
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const tradingEntries = (
      journal.body.entries as { sourceModule: string; lines: { side: string; amount: string }[] }[]
    ).filter((e) => e.sourceModule === 'trading');
    expect(tradingEntries.length).toBeGreaterThanOrEqual(120);
    for (const e of tradingEntries) expect(balanced(e)).toBe(true);
  }, 60000);

  it('lists trades with shop and type filters', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const shop1 = await createShop(owner, 'L-1', 'List Shop 1');
    const shop2 = await createShop(owner, 'L-2', 'List Shop 2');
    await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({ tradeType: 'custody_in', shopId: shop1, tradeDate: '2026-12-10', productId, quantity: 1 });
    await request(app)
      .post('/api/trading')
      .set('Cookie', owner)
      .send({
        tradeType: 'buy_resell',
        shopId: shop2,
        tradeDate: '2026-12-11',
        productId,
        quantity: 1,
        unitCost: '10',
        unitPrice: '20',
        amountReceived: '20',
      });

    const all = await request(app).get('/api/trading').set('Cookie', owner);
    expect(all.body.total).toBe(2);
    const byShop = await request(app).get(`/api/trading?shopId=${shop1}`).set('Cookie', owner);
    expect(byShop.body.total).toBe(1);
    const byType = await request(app).get('/api/trading?type=buy_resell').set('Cookie', owner);
    expect(byType.body.total).toBe(1);
    const detail = await request(app).get(`/api/trading/${byType.body.items[0].id}`).set('Cookie', owner);
    expect(detail.status).toBe(200);
    expect(detail.body.trade.tradeType).toBe('buy_resell');
  });
});
