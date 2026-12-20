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

async function quickPurchase(
  cookie: string,
  productId: number,
  qty: number,
  unitCost: string,
  serials?: string[],
): Promise<void> {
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
      lines: [{ productId, quantity: qty, unitCost, ...(serials ? { serials } : {}) }],
    });
  expect(res.status).toBe(201);
}

async function registerBalance(cookie: string, name: string): Promise<string> {
  const res = await request(app).get('/api/accounting/registers').set('Cookie', cookie);
  const reg = (res.body.registers as { name: string; balance: string }[]).find((r) => r.name === name);
  expect(reg).toBeTruthy();
  return reg!.balance;
}

async function createCustomer(cookie: string, name: string): Promise<number> {
  const res = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({ name, phone: `555${Math.floor(Math.random() * 1e6)}` });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function stockAt(cookie: string, productId: number, condition?: string): Promise<number> {
  const url = `/api/inventory/stock?productId=${productId}${condition ? `&condition=${condition}` : ''}`;
  const res = await request(app).get(url).set('Cookie', cookie);
  expect(res.status).toBe(200);
  return (res.body.stock as { quantity: number }[]).reduce((a, r) => a + r.quantity, 0);
}

async function arTotal(cookie: string, customerId: number): Promise<string> {
  const res = await request(app).get(`/api/customers/${customerId}/statement`).set('Cookie', cookie);
  expect(res.status).toBe(200);
  const items = res.body.openItems as { openAmount: string }[];
  return items.reduce((a, i) => a + Number(i.openAmount), 0).toFixed(6);
}

/** Make a credit sale of `qty` units at `price` and return saleId + saleLineId. */
async function creditSale(
  cookie: string,
  productId: number,
  qty: number,
  price: string,
  customerId: number,
): Promise<{ saleId: number; saleLineId: number }> {
  const sale = await request(app)
    .post('/api/sales')
    .set('Cookie', cookie)
    .send({
      date: '2026-12-05',
      paymentMode: 'credit',
      customerId,
      lines: [{ productId, quantity: qty, unitPrice: price }],
    });
  expect(sale.status).toBe(201);
  const detail = await request(app).get(`/api/sales/${sale.body.saleId}`).set('Cookie', cookie);
  return { saleId: sale.body.saleId as number, saleLineId: detail.body.lines[0].id as number };
}

describe('sales returns: credit notes, refunds, caps', () => {
  it('full credit-note return restores sellable stock and reduces AR', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');
    const customerId = await createCustomer(owner, 'Returner One');
    const { saleId, saleLineId } = await creditSale(owner, productId, 3, '200', customerId);
    expect(await arTotal(owner, customerId)).toBe('600.000000');
    expect(await stockAt(owner, productId)).toBe(2);

    const ret = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: '2026-12-07',
        reason: 'customer changed mind',
        settlement: 'credit_note',
        lines: [{ saleLineId, quantity: 3, disposition: 'sellable' }],
      });
    expect(ret.status).toBe(201);
    expect(ret.body.total).toBe('600');
    expect(await stockAt(owner, productId)).toBe(5);
    expect(await stockAt(owner, productId, 'new')).toBe(5);
    expect(await arTotal(owner, customerId)).toBe('0.000000');

    // journal: Dr4100 / Cr1100 + Dr1200 / Cr5100 (COGS reversal)
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]).find(
      (e) => e.sourceModule === 'returns',
    )!;
    expect(entry.lines.some((l) => l.accountCode === '4100' && l.side === 'debit' && l.amount === '600')).toBe(true);
    expect(entry.lines.some((l) => l.accountCode === '1100' && l.side === 'credit' && l.amount === '600')).toBe(true);
    expect(entry.lines.some((l) => l.accountCode === '5100' && l.side === 'credit' && l.amount === '300')).toBe(true);
  });

  it('cash refund pays from the register and leaves AR alone', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');
    const customerId = await createCustomer(owner, 'Refund Me');
    // cash sale: the refund returns money the customer actually paid
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'cash',
        customerId,
        lines: [{ productId, quantity: 2, unitPrice: '200' }],
      });
    expect(sale.status).toBe(201);
    const detail = await request(app).get(`/api/sales/${sale.body.saleId}`).set('Cookie', owner);
    const saleId = sale.body.saleId as number;
    const saleLineId = detail.body.lines[0].id as number;
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const ret = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: '2026-12-07',
        reason: 'defective on arrival',
        settlement: 'cash_refund',
        lines: [{ saleLineId, quantity: 1, disposition: 'sellable' }],
      });
    expect(ret.status).toBe(201);
    expect(ret.body.total).toBe('200');
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(-200);
    // cash sale: nothing was ever owed on AR
    expect(await arTotal(owner, customerId)).toBe('0.000000');
  });

  it('return quantities are capped: cumulative returns cannot exceed the sale', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100');
    const customerId = await createCustomer(owner, 'Over Returner');
    const { saleId, saleLineId } = await creditSale(owner, productId, 2, '200', customerId);

    const first = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: '2026-12-07',
        reason: 'partial',
        settlement: 'credit_note',
        lines: [{ saleLineId, quantity: 2, disposition: 'sellable' }],
      });
    expect(first.status).toBe(201);

    // second attempt on the same line → 409, nothing restocked twice
    const second = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: '2026-12-08',
        reason: 'again',
        settlement: 'credit_note',
        lines: [{ saleLineId, quantity: 1, disposition: 'sellable' }],
      });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('return_exceeds_sold');
    expect(await stockAt(owner, productId)).toBe(5);
  });

  it('defective disposition never re-enters sellable stock', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 3, '100');
    const customerId = await createCustomer(owner, 'Defect Finder');
    const { saleId, saleLineId } = await creditSale(owner, productId, 2, '200', customerId);

    const ret = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: '2026-12-07',
        reason: 'broken screen',
        settlement: 'credit_note',
        lines: [{ saleLineId, quantity: 1, disposition: 'defective' }],
      });
    expect(ret.status).toBe(201);
    expect(await stockAt(owner, productId)).toBe(2); // 1 sold remains out, 1 came back
    expect(await stockAt(owner, productId, 'new')).toBe(1); // only the unsold unit is new
    expect(await stockAt(owner, productId, 'defective')).toBe(1); // returned unit quarantined
    expect(await stockAt(owner, productId, 'used')).toBe(0);
  });

  it('duplicate client_ref posts the return only once', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 3, '100');
    const customerId = await createCustomer(owner, 'Idem Returner');
    const { saleId, saleLineId } = await creditSale(owner, productId, 2, '200', customerId);
    const payload = {
      saleId,
      date: '2026-12-07',
      reason: 'dup guard',
      settlement: 'credit_note',
      clientRef: 'RET-REF-1',
      lines: [{ saleLineId, quantity: 1, disposition: 'sellable' }],
    };
    const a = await request(app).post('/api/returns/sales').set('Cookie', owner).send(payload);
    expect(a.status).toBe(201);
    const b = await request(app).post('/api/returns/sales').set('Cookie', owner).send(payload);
    expect(b.status).toBe(200);
    expect(b.body.duplicate).toBe(true);
    expect(b.body.returnId).toBe(a.body.returnId);
    expect(await stockAt(owner, productId)).toBe(2); // 3 − 2 sold + 1 returned once
  });

  it('returnable lines report remaining quantities', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 3, '100');
    const customerId = await createCustomer(owner, 'Line Checker');
    const { saleId, saleLineId } = await creditSale(owner, productId, 2, '200', customerId);
    await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: '2026-12-07',
        reason: 'one back',
        settlement: 'credit_note',
        lines: [{ saleLineId, quantity: 1, disposition: 'sellable' }],
      });
    const res = await request(app).get(`/api/returns/sales/${saleId}/lines`).set('Cookie', owner);
    expect(res.status).toBe(200);
    const line = (res.body.lines as { saleLineId: number; sold: number; returned: number; returnable: number }[]).find(
      (l) => l.saleLineId === saleLineId,
    )!;
    expect(line).toMatchObject({ sold: 2, returned: 1, returnable: 1 });
  });
});

describe('exchanges and warranty returns', () => {
  it('exchange returns the old unit and posts the replacement in one transaction', async () => {
    const owner = await ownerCookie();
    const oldProduct = await createProduct(owner);
    const newProduct = await createProduct(owner);
    await quickPurchase(owner, oldProduct, 3, '100');
    await quickPurchase(owner, newProduct, 3, '150');
    const customerId = await createCustomer(owner, 'Exchanger');
    const { saleId, saleLineId } = await creditSale(owner, oldProduct, 2, '200', customerId);
    expect(await arTotal(owner, customerId)).toBe('400.000000');

    const ex = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId,
        date: '2026-12-07',
        reason: 'upgrade',
        settlement: 'exchange',
        lines: [{ saleLineId, quantity: 2, disposition: 'sellable' }],
        exchange: { lines: [{ productId: newProduct, quantity: 1, unitPrice: '350' }] },
      });
    expect(ex.status).toBe(201);
    expect(ex.body.exchangeSaleId).toBeTruthy();
    // old units back, new unit out
    expect(await stockAt(owner, oldProduct)).toBe(3);
    expect(await stockAt(owner, newProduct)).toBe(2);
    // AR: 400 − 400 returned + 350 replacement = 350
    expect(await arTotal(owner, customerId)).toBe('350.000000');
  });

  it('warranty return with serial reactivates it for resale', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { trackSerials: true });
    await quickPurchase(owner, productId, 2, '100', ['WR-1', 'WR-2']);
    const customerId = await createCustomer(owner, 'Warranty Buyer');
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-05',
        paymentMode: 'credit',
        customerId,
        lines: [{ productId, quantity: 1, unitPrice: '500', serials: ['WR-1'] }],
      });
    expect(sale.status).toBe(201);
    const detail = await request(app).get(`/api/sales/${sale.body.saleId}`).set('Cookie', owner);
    const saleLineId = detail.body.lines[0].id as number;

    const ret = await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId: sale.body.saleId,
        date: '2026-12-10',
        reason: 'warranty repair swap',
        kind: 'warranty',
        settlement: 'credit_note',
        lines: [{ saleLineId, quantity: 1, disposition: 'sellable', serials: ['WR-1'] }],
      });
    expect(ret.status).toBe(201);

    // serial is live again and sellable
    const serials = await request(app).get('/api/inventory/serials?q=WR-1').set('Cookie', owner);
    expect((serials.body.serials as { status: string }[])[0]).toMatchObject({ status: 'in_stock' });

    // reselling the same serial works
    const resale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-11',
        paymentMode: 'cash',
        lines: [{ productId, quantity: 1, unitPrice: '500', serials: ['WR-1'] }],
      });
    expect(resale.status).toBe(201);
  });
});

describe('purchase returns (supplier debit notes)', () => {
  it('AP purchase return debits the supplier account and removes stock', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const creditProduct = await createProduct(owner);
    await quickPurchase(owner, productId, 5, '100'); // cash purchase: AP untouched
    const supId = (
      await request(app).get('/api/suppliers').set('Cookie', owner)
    ).body.suppliers[0].id as number;

    // buy 3 on credit to have an AP balance to debit (own product keeps FIFO cost exact)
    const creditBuy = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId: supId,
        invoiceNo: 'INV-CR-1',
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId: creditProduct, quantity: 3, unitCost: '120' }],
      });
    expect(creditBuy.status).toBe(201);
    expect(await stockAt(owner, creditProduct)).toBe(3);

    const ret = await request(app)
      .post('/api/returns/purchase')
      .set('Cookie', owner)
      .send({
        supplierId: supId,
        purchaseId: creditBuy.body.purchaseId,
        date: '2026-12-08',
        reason: 'supplier recall',
        settlement: 'ap',
        lines: [{ productId: creditProduct, quantity: 2, condition: 'new' }],
      });
    expect(ret.status).toBe(201);
    expect(await stockAt(owner, creditProduct)).toBe(1);
    expect(await stockAt(owner, productId)).toBe(5);

    // AP reduced by carrying value 2 × 120 = 240
    const st = await request(app).get(`/api/suppliers/${supId}/statement`).set('Cookie', owner);
    expect(st.body.accountsPayable.total).toBe('120'); // 360 − 240
  });

  it('cash purchase return refunds the register', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    await quickPurchase(owner, productId, 4, '100'); // 400 cash out
    const supId = (
      await request(app).get('/api/suppliers').set('Cookie', owner)
    ).body.suppliers[0].id as number;
    const cashBefore = await registerBalance(owner, 'Cash on Hand');

    const ret = await request(app)
      .post('/api/returns/purchase')
      .set('Cookie', owner)
      .send({
        supplierId: supId,
        date: '2026-12-08',
        reason: 'wrong item',
        settlement: 'cash',
        lines: [{ productId, quantity: 1, condition: 'new' }],
      });
    expect(ret.status).toBe(201);
    expect(ret.body.total).toBe('100');
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(cashBefore)).toBe(100);
    expect(await stockAt(owner, productId)).toBe(3);
  });

  it('purchase return quantities are capped per purchase line', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner);
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: 'SCAP', name: 'Cap Supplier' });
    const buy = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: sup.body.id,
        invoiceNo: 'INV-CAP',
        currency: 'AFN',
        payment: { mode: 'credit' },
        lines: [{ productId, quantity: 2, unitCost: '100' }],
      });
    expect(buy.status).toBe(201);

    const first = await request(app)
      .post('/api/returns/purchase')
      .set('Cookie', owner)
      .send({
        supplierId: sup.body.id,
        purchaseId: buy.body.purchaseId,
        date: '2026-12-05',
        reason: 'partial return',
        settlement: 'ap',
        lines: [{ productId, quantity: 2, condition: 'new' }],
      });
    expect(first.status).toBe(201);
    const second = await request(app)
      .post('/api/returns/purchase')
      .set('Cookie', owner)
      .send({
        supplierId: sup.body.id,
        purchaseId: buy.body.purchaseId,
        date: '2026-12-06',
        reason: 'too many',
        settlement: 'ap',
        lines: [{ productId, quantity: 1, condition: 'new' }],
      });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('return_exceeds_purchased');
  });

  it('returning a serialled purchase unit retires the serial', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { trackSerials: true });
    await quickPurchase(owner, productId, 2, '100', ['PR-1', 'PR-2']);
    const supId = (
      await request(app).get('/api/suppliers').set('Cookie', owner)
    ).body.suppliers[0].id as number;

    const ret = await request(app)
      .post('/api/returns/purchase')
      .set('Cookie', owner)
      .send({
        supplierId: supId,
        date: '2026-12-08',
        reason: 'bad batch',
        settlement: 'ap',
        lines: [{ productId, quantity: 1, condition: 'new', serials: ['PR-1'] }],
      });
    expect(ret.status).toBe(201);

    const serials = await request(app).get('/api/inventory/serials?q=PR-1').set('Cookie', owner);
    expect((serials.body.serials as { status: string }[])[0]).toMatchObject({ status: 'retired' });
    // remaining live serial is still sellable
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({
        date: '2026-12-09',
        paymentMode: 'cash',
        lines: [{ productId, quantity: 1, unitPrice: '300', serials: ['PR-2'] }],
      });
    expect(sale.status).toBe(201);
  });
});

describe('returns reconciliation', () => {
  it('journal balances and AR agree after a mixed sequence', async () => {
    const owner = await ownerCookie();
    const p1 = await createProduct(owner);
    const p2 = await createProduct(owner);
    await quickPurchase(owner, p1, 5, '100');
    await quickPurchase(owner, p2, 4, '150');
    const customerId = await createCustomer(owner, 'Reconciler');
    const s1 = await creditSale(owner, p1, 3, '200', customerId);
    const s2 = await creditSale(owner, p2, 2, '300', customerId);
    expect(await arTotal(owner, customerId)).toBe('1200.000000');

    // return 1×p1 (credit) and 1×p2 (cash refund)
    await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId: s1.saleId,
        date: '2026-12-09',
        reason: 'r1',
        settlement: 'credit_note',
        lines: [{ saleLineId: s1.saleLineId, quantity: 1, disposition: 'sellable' }],
      });
    await request(app)
      .post('/api/returns/sales')
      .set('Cookie', owner)
      .send({
        saleId: s2.saleId,
        date: '2026-12-09',
        reason: 'r2',
        settlement: 'cash_refund',
        lines: [{ saleLineId: s2.saleLineId, quantity: 1, disposition: 'open_box' }],
      });

    // AR = 1200 − 200 (credit) = 1000 (cash refund never touches AR)
    expect(await arTotal(owner, customerId)).toBe('1000.000000');

    // every posted journal entry balances
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    for (const e of journal.body.entries as { id: number; lines: { side: string; amount: string }[] }[]) {
      const dr = e.lines.filter((l) => l.side === 'debit').reduce((a, l) => a + Number(l.amount), 0);
      const cr = e.lines.filter((l) => l.side === 'credit').reduce((a, l) => a + Number(l.amount), 0);
      expect(Math.abs(dr - cr)).toBeLessThan(1e-9);
    }

    // stock: p1 5−3+1=3, p2 4−2+1=3 (open_box lands as used)
    expect(await stockAt(owner, p1)).toBe(3);
    expect(await stockAt(owner, p2)).toBe(3);
    expect(await stockAt(owner, p2, 'used')).toBe(1);
  });
});
