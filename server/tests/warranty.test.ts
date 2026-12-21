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

async function createCustomer(cookie: string): Promise<number> {
  const res = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({ name: `Warr Cust ${Math.floor(Math.random() * 1e6)}` });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function quickPurchase(
  cookie: string,
  productId: number,
  serials: string[],
  unitCost: string,
  warrantyMonths = 0,
): Promise<void> {
  const sup = await request(app)
    .post('/api/suppliers')
    .set('Cookie', cookie)
    .send({ code: `WS${Math.floor(Math.random() * 1e6)}`, name: `WSup ${Math.floor(Math.random() * 1e6)}`, paymentTermsDays: 0 });
  const res = await request(app)
    .post('/api/purchases')
    .set('Cookie', cookie)
    .send({
      date: '2026-12-01',
      supplierId: sup.body.id,
      invoiceNo: `WI-${Math.floor(Math.random() * 1e8)}`,
      currency: 'AFN',
      payment: { mode: 'cash' },
      lines: [{ productId, quantity: serials.length, unitCost, serials, warrantyMonths }],
    });
  expect(res.status).toBe(201);
}

async function serialSale(
  cookie: string,
  customerId: number,
  productId: number,
  serials: string[],
  unitPrice: string,
  date = '2026-12-10',
): Promise<request.Response> {
  const res = await request(app)
    .post('/api/sales')
    .set('Cookie', cookie)
    .send({
      date,
      paymentMode: 'cash',
      customerId,
      lines: [{ productId, quantity: serials.length, unitPrice, serials }],
    });
  expect(res.status).toBe(201);
  return res;
}

describe('warranty staff permissions', () => {
  it('staff sessions are refused everywhere (403)', async () => {
    const staff = await staffCookie();
    expect((await request(app).get('/api/warranties').set('Cookie', staff)).status).toBe(403);
    expect((await request(app).post('/api/warranties').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).post('/api/warranties/1/claims').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).get('/api/warranties/suppliers/1/claims').set('Cookie', staff)).status).toBe(403);
  });
});

describe('warranty registration and history', () => {
  it('auto-registers store warranties after completed sales when the product has warranty months', async () => {
    const owner = await ownerCookie();
    skuSeq += 1;
    const pRes = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `WA${skuSeq}`, name: 'Warranty Product', retailPrice: '500', trackSerials: true, warrantyMonths: 12 });
    expect(pRes.status).toBe(201);
    const customerId = await createCustomer(owner);
    await quickPurchase(owner, pRes.body.id, ['WA-S1', 'WA-S2'], '250');

    const sale1 = await serialSale(owner, customerId, pRes.body.id, ['WA-S1'], '500', '2026-12-10');
    const w1 = await request(app).get('/api/warranties?type=store').set('Cookie', owner);
    expect(w1.status).toBe(200);
    const card = (w1.body.warranties as Record<string, unknown>[]).find((w) => w.saleId === sale1.body.saleId);
    expect(card).toBeTruthy();
    expect(card).toMatchObject({
      type: 'store',
      status: 'active',
      serial: 'WA-S1',
      productId: pRes.body.id,
      productName: 'Warranty Product',
      startDate: '2026-12-10',
      expiryDate: '2027-12-10',
      claimCount: 0,
    });
    expect(typeof card!.warrantyNo).toBe('number');
    expect(String(card!.notes)).toContain('12-month store warranty');

    // second serial → second card
    const sale2 = await serialSale(owner, customerId, pRes.body.id, ['WA-S2'], '500', '2026-12-11');
    const w2 = await request(app).get('/api/warranties?type=store').set('Cookie', owner);
    const card2 = (w2.body.warranties as Record<string, unknown>[]).find((w) => w.saleId === sale2.body.saleId);
    expect(card2).toBeTruthy();
    expect(card2!.serial).toBe('WA-S2');

    // no card when the product carries no warranty terms
    skuSeq += 1;
    const bare = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `NB${skuSeq}`, name: 'No Warranty', retailPrice: '100' });
    await quickPurchase(owner, bare.body.id, ['NB-S1'], '50');
    await serialSale(owner, customerId, bare.body.id, ['NB-S1'], '100', '2026-12-11');
    const wAll = await request(app).get('/api/warranties').set('Cookie', owner);
    const bareCards = (wAll.body.warranties as { productId: number }[]).filter((w) => w.productId === bare.body.id);
    expect(bareCards).toHaveLength(0);
  });

  it('tracks manufacturer warranty from purchase receipt and supplier warranty coverage', async () => {
    const owner = await ownerCookie();
    skuSeq += 1;
    const pRes = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `MF${skuSeq}`, name: 'Mfr Product', retailPrice: '700', trackSerials: true, warrantyMonths: 6 });
    expect(pRes.status).toBe(201);
    await quickPurchase(owner, pRes.body.id, ['MF-1', 'MF-2'], '300', 6);

    // manufacturer card auto-created on receipt (purchase-line terms)
    const mf = await request(app).get('/api/warranties?type=manufacturer').set('Cookie', owner);
    expect(mf.status).toBe(200);
    const mfrCard = (mf.body.warranties as Record<string, unknown>[]).find(
      (w) => w.productId === pRes.body.id && w.serial === 'MF-1',
    );
    expect(mfrCard).toMatchObject({
      type: 'manufacturer',
      status: 'active',
      serial: 'MF-1',
      startDate: '2026-12-01',
      expiryDate: '2027-06-01',
    });
    expect(String(mfrCard!.notes)).toContain('6-month manufacturer warranty');
    expect((mf.body.warranties as { productId: number }[]).filter((w) => w.productId === pRes.body.id)).toHaveLength(2);

    // supplier warranty registered manually against a serial
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: `SW${skuSeq}`, name: 'Warr Supplier', paymentTermsDays: 30 });
    expect(sup.status).toBe(201);
    const post1 = await request(app)
      .post('/api/warranties')
      .set('Cookie', owner)
      .send({
        serial: 'MF-1',
        productId: pRes.body.id,
        supplierId: sup.body.id,
        startDate: '2026-12-01',
        months: 6,
        notes: 'factory cover',
      });
    expect(post1.status).toBe(201);
    expect(post1.body).toHaveProperty('warrantyId');
    const post2 = await request(app)
      .post('/api/warranties')
      .set('Cookie', owner)
      .send({
        serial: 'MF-2',
        productId: pRes.body.id,
        supplierId: sup.body.id,
        startDate: '2026-12-01',
        months: 6,
      });
    expect(post2.status).toBe(201);

    const supCards = await request(app).get(
      `/api/warranties?type=supplier&supplierId=${sup.body.id}&productId=${pRes.body.id}`,
    ).set('Cookie', owner);
    expect(supCards.body.warranties).toHaveLength(2);
    const bySerial = (supCards.body.warranties as Record<string, unknown>[]).map((w) => w.serial).sort();
    expect(bySerial).toEqual(['MF-1', 'MF-2']);
    expect(supCards.body.warranties[0]).toMatchObject({ type: 'supplier', status: 'active', supplierName: 'Warr Supplier' });

    // supplier warranty for an already-covered serial → duplicate refused
    const dup = await request(app)
      .post('/api/warranties')
      .set('Cookie', owner)
      .send({ serial: 'MF-1', productId: pRes.body.id, supplierId: sup.body.id, startDate: '2026-12-01', months: 6 });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe('warranty_exists');

    // a claim filed against this supplier's coverage card is surfaced by the supplier view
    const supCard = (supCards.body.warranties as Record<string, unknown>[]).find(
      (w) => w.serial === 'MF-1',
    )!;
    const claim = await request(app)
      .post(`/api/warranties/${supCard.id}/claims`)
      .set('Cookie', owner)
      .send({ date: '2026-12-05', issue: 'DOA on arrival', resolution: 'repair' });
    expect(claim.status).toBe(201);

    // supplier view endpoint returns coverage AND the claims themselves
    const supClaims = await request(app)
      .get(`/api/warranties/suppliers/${sup.body.id}/claims`)
      .set('Cookie', owner);
    expect(supClaims.status).toBe(200);
    expect(supClaims.body.warranties).toHaveLength(2);
    expect(supClaims.body.claims).toHaveLength(1);
    expect(supClaims.body.claims[0]).toMatchObject({
      serial: 'MF-1',
      productName: 'Mfr Product',
      issue: 'DOA on arrival',
      resolution: 'repair',
      supplierClaimed: true,
      status: 'closed',
    });
    expect(supClaims.body.claims[0]).toHaveProperty('claimNo');
  });

  it('files a claim against a warranty card and bumps the claim count', async () => {
    const owner = await ownerCookie();
    skuSeq += 1;
    const pRes = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `CL${skuSeq}`, name: 'Claim Product', retailPrice: '400', trackSerials: true, warrantyMonths: 12 });
    const customerId = await createCustomer(owner);
    await quickPurchase(owner, pRes.body.id, ['CL-1'], '200', 12);
    await serialSale(owner, customerId, pRes.body.id, ['CL-1'], '400', '2026-12-05');
    const list = await request(app).get('/api/warranties?type=store').set('Cookie', owner);
    const card = (list.body.warranties as Record<string, unknown>[]).find((w) => w.productId === pRes.body.id)!;

    const claim = await request(app)
      .post(`/api/warranties/${card.id}/claims`)
      .set('Cookie', owner)
      .send({ date: '2026-12-12', issue: 'screen flickers', resolution: 'repair', notes: 'panel loose' });
    expect(claim.status).toBe(201);
    expect(claim.body).toHaveProperty('claimId');
    expect(claim.body).toHaveProperty('claimNo');

    const detail = await request(app).get(`/api/warranties/${card.id}`).set('Cookie', owner);
    expect(detail.status).toBe(200);
    expect(detail.body.warranty).toMatchObject({ id: card.id, claimCount: 1, status: 'active' });
    expect(detail.body.claims).toHaveLength(1);
    expect(detail.body.claims[0]).toMatchObject({ issue: 'screen flickers', resolution: 'repair' });

    // claim outside the warranty window is refused
    skuSeq += 1;
    const shortP = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `SH${skuSeq}`, name: 'Short Product', retailPrice: '100', trackSerials: true, warrantyMonths: 1 });
    await quickPurchase(owner, shortP.body.id, ['SH-1'], '50', 1);
    await serialSale(owner, customerId, shortP.body.id, ['SH-1'], '100', '2026-01-05');
    const shortList = await request(app).get('/api/warranties?type=store').set('Cookie', owner);
    const shortCard = (shortList.body.warranties as Record<string, unknown>[]).find(
      (w) => w.productId === shortP.body.id,
    )!;
    const late = await request(app)
      .post(`/api/warranties/${shortCard.id}/claims`)
      .set('Cookie', owner)
      .send({ date: '2026-12-12', issue: 'dead on arrival', resolution: 'replace', replacement: { serial: 'SH-1' } });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('warranty_not_active');
  });

  it('replaces under warranty: replacement serial issued, original replaced, continuation keeps original expiry', async () => {
    const owner = await ownerCookie();
    skuSeq += 1;
    const pRes = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `RP${skuSeq}`, name: 'Replace Product', retailPrice: '600', trackSerials: true, warrantyMonths: 12 });
    const customerId = await createCustomer(owner);
    await quickPurchase(owner, pRes.body.id, ['RP-1'], '300', 12);
    await serialSale(owner, customerId, pRes.body.id, ['RP-1'], '600', '2026-06-15');
    // spare stock for the replacement unit
    await quickPurchase(owner, pRes.body.id, ['RP-2'], '300', 12);

    const list = await request(app).get('/api/warranties?type=store').set('Cookie', owner);
    const storeCard = (list.body.warranties as Record<string, unknown>[]).find(
      (w) => w.productId === pRes.body.id && w.serial === 'RP-1',
    )!;

    const res = await request(app)
      .post(`/api/warranties/${storeCard.id}/claims`)
      .set('Cookie', owner)
      .send({
        date: '2026-12-12',
        issue: 'unrepairable defect',
        resolution: 'replace',
        replacement: { serial: 'RP-2', productId: pRes.body.id },
      });
    expect(res.status).toBe(201);
    expect(res.body.replacementWarrantyId).toBeGreaterThan(0);
    expect(res.body.entryId).toBeGreaterThan(0);

    // original card is replaced with the claim recorded
    const updated = await request(app).get(`/api/warranties/${storeCard.id}`).set('Cookie', owner);
    expect(updated.body.warranty).toMatchObject({ status: 'replaced', claimCount: 1 });
    expect(updated.body.claims).toHaveLength(1);
    expect(updated.body.claims[0]).toMatchObject({
      resolution: 'replace',
      replacementSerial: 'RP-2',
    });

    // continuation card: same type/customer, ORIGINAL expiry carried over
    const contList = await request(app).get('/api/warranties?serial=RP-2&type=store').set('Cookie', owner);
    expect(contList.body.warranties).toHaveLength(1);
    const cont = contList.body.warranties[0];
    expect(cont).toMatchObject({
      type: 'store',
      status: 'active',
      productId: pRes.body.id,
      customerId,
      saleId: storeCard.saleId,
      startDate: '2026-12-12',
      expiryDate: '2027-06-15', // original expiry preserved
    });

    // replacement serial consumed from stock (sold) and warranty expense journaled
    const db = getDb();
    const sold = db
      .prepare(`SELECT COUNT(*) AS n FROM serial_numbers WHERE serial = 'RP-2' AND status = 'sold'`)
      .get() as { n: number };
    expect(sold.n).toBe(1);
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entries = journal.body.entries as {
      sourceModule: string;
      lines: { accountCode: string; side: string; amount: string }[];
    }[];
    const replEntry = entries.find((e) => e.sourceModule === 'warranty_repair');
    expect(replEntry).toBeTruthy();
    expect(replEntry!.lines.some((l) => l.accountCode === '6700' && l.side === 'debit')).toBe(true);
    expect(replEntry!.lines.some((l) => l.accountCode === '1200' && l.side === 'credit')).toBe(true);

    // a replaced card cannot be claimed again
    const again = await request(app)
      .post(`/api/warranties/${storeCard.id}/claims`)
      .set('Cookie', owner)
      .send({ date: '2026-12-13', issue: 'second try', resolution: 'repair' });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('warranty_not_active');

    // replace without a replacement serial → 400
    skuSeq += 1;
    const p2 = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `RQ${skuSeq}`, name: 'Req Product', retailPrice: '100', trackSerials: true, warrantyMonths: 1 });
    await quickPurchase(owner, p2.body.id, ['RQ-1'], '50', 1);
    await serialSale(owner, customerId, p2.body.id, ['RQ-1'], '100', '2026-12-01');
    const l2 = await request(app).get('/api/warranties?type=store').set('Cookie', owner);
    const c2 = (l2.body.warranties as Record<string, unknown>[]).find((w) => w.productId === p2.body.id)!;
    const noSerial = await request(app)
      .post(`/api/warranties/${c2.id}/claims`)
      .set('Cookie', owner)
      .send({ date: '2026-12-12', issue: 'needs swap', resolution: 'replace' });
    expect(noSerial.status).toBe(400);
    expect(noSerial.body.error).toBe('replacement_serial_required');
  });

  it('filters warranty list by status and serial, and surfaces cards in customer history', async () => {
    const owner = await ownerCookie();
    skuSeq += 1;
    const pRes = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `FL${skuSeq}`, name: 'Filter Product', retailPrice: '250', trackSerials: true, warrantyMonths: 3 });
    const customerId = await createCustomer(owner);
    await quickPurchase(owner, pRes.body.id, ['FL-1'], '120', 3);
    const sale = await serialSale(owner, customerId, pRes.body.id, ['FL-1'], '250', '2026-12-10');

    // store card + manufacturer card both cover FL-1; the store card carries the sale
    const bySerial = await request(app).get('/api/warranties?serial=FL-1').set('Cookie', owner);
    expect(bySerial.body.warranties).toHaveLength(2);
    const storeCard = (bySerial.body.warranties as Record<string, unknown>[]).find((w) => w.type === 'store');
    expect(storeCard!.saleId).toBe(sale.body.saleId);

    const active = await request(app).get('/api/warranties?status=active&type=store').set('Cookie', owner);
    expect((active.body.warranties as { serial: string }[]).some((w) => w.serial === 'FL-1')).toBe(true);

    const replaced = await request(app).get('/api/warranties?status=replaced').set('Cookie', owner);
    expect((replaced.body.warranties as unknown[]).length).toBe(0);

    const history = await request(app).get(`/api/customers/${customerId}/history`).set('Cookie', owner);
    expect(history.status).toBe(200);
    expect(history.body.warranties).toHaveLength(1);
    expect(history.body.warranties[0]).toHaveProperty('warrantyNo');
  });
});
