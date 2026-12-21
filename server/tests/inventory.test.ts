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

/** Create a product (dynamic spec optional) and return its id. */
async function createProduct(
  cookie: string,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  skuSeq += 1;
  const res = await request(app)
    .post('/api/inventory/products')
    .set('Cookie', cookie)
    .send({
      code: `SKU-${skuSeq}`,
      name: `Product ${skuSeq}`,
      ...overrides,
    });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function createSupplier(cookie: string, name = 'Test Supplier'): Promise<number> {
  const res = await request(app)
    .post('/api/suppliers')
    .set('Cookie', cookie)
    .send({ code: `S${Date.now() % 100000}${Math.floor(Math.random() * 90 + 10)}`, name, paymentTermsDays: 30 });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

/** Post a simple cash purchase of `qty` units at `unitCost` and return the result. */
async function quickPurchase(
  cookie: string,
  productId: number,
  qty: number,
  unitCost: string,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const supplierId = await createSupplier(cookie, `Sup-${skuSeq}-${Math.floor(Math.random() * 1e6)}`);
  const res = await request(app)
    .post('/api/purchases')
    .set('Cookie', cookie)
    .send({
      date: '2026-12-01',
      supplierId,
      currency: 'AFN',
      payment: { mode: 'cash', amount: String(qty * Number(unitCost)) },
      lines: [{ productId, quantity: qty, unitCost }],
      ...extra,
    });
  expect(res.status).toBe(201);
  return { ...res.body, supplierId } as Record<string, unknown>;
}

describe('product catalog & dynamic category forms', () => {
  it('seeds category schemas and validates product specs against them', async () => {
    const owner = await ownerCookie();
    const cats = await request(app).get('/api/inventory/categories').set('Cookie', owner);
    expect(cats.status).toBe(200);
    const laptop = (cats.body.categories as { code: string; specSchema: { key: string }[] }[]).find(
      (c) => c.code === 'laptop',
    )!;
    expect(laptop).toBeTruthy();
    const keys = laptop.specSchema.map((f) => f.key);
    for (const k of ['cpu', 'generation', 'ram', 'storage', 'gpu', 'display', 'battery_health', 'serial_number', 'condition']) {
      expect(keys).toContain(k);
    }
    const codes = (cats.body.categories as { code: string }[]).map((c) => c.code);
    for (const c of ['gpu', 'ram', 'storage', 'cpu', 'accessories']) expect(codes).toContain(c);

    // missing required fields →400 with per-field errors
    skuSeq += 1;
    const missing = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `SKU-${skuSeq}`, name: 'Broken Laptop', categoryId: laptopCategoryId(cats), spec: { ram: '16GB' } });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('invalid_spec');
    expect(missing.body.fields.cpu).toBe('required');
    expect(missing.body.fields.generation).toBe('required');

    // unknown field rejected
    skuSeq += 1;
    const unknown = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({
        code: `SKU-${skuSeq}`,
        name: 'Laptop X',
        categoryId: laptopCategoryId(cats),
        spec: {
          cpu: 'i7',
          generation: '12th',
          ram: '16GB',
          storage: '512GB',
          condition: 'new',
          color: 'red',
        },
      });
    expect(unknown.status).toBe(400);
    expect(unknown.body.fields.color).toBe('unknown_field');

    // invalid select option
    skuSeq += 1;
    const badOption = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({
        code: `SKU-${skuSeq}`,
        name: 'Laptop Y',
        categoryId: laptopCategoryId(cats),
        spec: {
          cpu: 'i7',
          generation: '12th',
          ram: '16GB',
          storage: '512GB',
          condition: 'refurbished',
        },
      });
    expect(badOption.status).toBe(400);
    expect(badOption.body.fields.condition).toBe('invalid_option');

    // valid spec passes and round-trips with the schema
    skuSeq += 1;
    const ok = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({
        code: `SKU-${skuSeq}`,
        name: 'Dell Latitude',
        categoryId: laptopCategoryId(cats),
        barcode: 'BAR-LAP-1',
        qrCode: 'QR-LAP-1',
        wholesalePrice: '70000',
        retailPrice: '75000',
        condition: 'used',
        minStock: 2,
        spec: {
          cpu: 'i7-1255U',
          generation: '12th',
          ram: '16GB',
          storage: '512GB NVMe',
          gpu: 'Iris Xe',
          display: '14" FHD',
          battery_health: '85',
          serial_number: 'DL-001',
          condition: 'used',
        },
      });
    expect(ok.status).toBe(201);
    const detail = await request(app).get(`/api/inventory/products/${ok.body.id as number}`).set('Cookie', owner);
    expect(detail.status).toBe(200);
    expect((detail.body.product.spec as Record<string, string>).cpu).toBe('i7-1255U');
    expect(detail.body.product.retailPrice).toBe('75000');
    expect(detail.body.product.condition).toBe('used');
    expect(detail.body.product.minStock).toBe(2);
    expect((detail.body.product.specSchema as unknown[]).length).toBeGreaterThan(5);

    // custom fields: owner extends the category schema, then products may use them
    const patched = await request(app)
      .patch(`/api/inventory/categories/${laptopCategoryId(cats)}`)
      .set('Cookie', owner)
      .send({
        specSchema: [
          ...laptop.specSchema,
          { key: 'color', label: 'Color', type: 'text', required: true },
        ],
      });
    expect(patched.status).toBe(200);
    skuSeq += 1;
    const withCustom = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({
        code: `SKU-${skuSeq}`,
        name: 'Custom Laptop',
        categoryId: laptopCategoryId(cats),
        spec: { cpu: 'i5', generation: '11th', ram: '8GB', storage: '256GB', condition: 'new', color: 'Silver' },
      });
    expect(withCustom.status).toBe(201);
  });

  function laptopCategoryId(cats: { body: { categories: { id: number; code: string }[] } }): number {
    return cats.body.categories.find((c) => c.code === 'laptop')!.id;
  }

  it('manages brands, models, variants, barcodes and QR codes', async () => {
    const owner = await ownerCookie();
    const brand = await request(app).post('/api/inventory/brands').set('Cookie', owner).send({ name: 'Lenovo' });
    expect(brand.status).toBe(201);
    const dupBrand = await request(app).post('/api/inventory/brands').set('Cookie', owner).send({ name: 'Lenovo' });
    expect(dupBrand.status).toBe(409);

    const model = await request(app)
      .post('/api/inventory/models')
      .set('Cookie', owner)
      .send({ name: 'ThinkPad X1', brandId: brand.body.id as number });
    expect(model.status).toBe(201);

    const productId = await createProduct(owner, {
      brandId: brand.body.id,
      modelId: model.body.id,
      barcode: 'UNIQUE-BAR-1',
      qrCode: 'https://nik.local/p/1',
      wholesalePrice: '100',
      retailPrice: '120',
      purchasePrice: '90',
      condition: 'new',
      valuationMethod: 'fifo',
    });

    // duplicate barcode →409
    skuSeq += 1;
    const dupBar = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `SKU-${skuSeq}`, name: 'Dup barcode', barcode: 'UNIQUE-BAR-1' });
    expect(dupBar.status).toBe(409);
    expect(dupBar.body.error).toBe('barcode_taken');

    // variant with its own barcode; barcode clash with parent product rejected
    const variant = await request(app)
      .post(`/api/inventory/products/${productId}/variants`)
      .set('Cookie', owner)
      .send({ sku: 'SKU-1-V1', name: '16GB / 512GB', barcode: 'VAR-BAR-1', wholesalePrice: '105', retailPrice: '125' });
    expect(variant.status).toBe(201);

    skuSeq += 1;
    const clash = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `SKU-${skuSeq}`, name: 'Barcode clash', barcode: 'VAR-BAR-1' });
    expect(clash.status).toBe(409);

    // deactivating a stocked product is refused; unused toggles fine
    const emptyId = await createProduct(owner, {});
    const toggleEmpty = await request(app)
      .post(`/api/inventory/products/${emptyId}/toggle`)
      .set('Cookie', owner);
    expect(toggleEmpty.status).toBe(200);

    await quickPurchase(owner, productId, 1, '90');
    const toggleStocked = await request(app)
      .post(`/api/inventory/products/${productId}/toggle`)
      .set('Cookie', owner);
    expect(toggleStocked.status).toBe(409);
    expect(toggleStocked.body.error).toBe('product_in_stock');
  });

  it('stores product images with size and count caps', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, {});
    const tiny = `data:image/png;base64,${'A'.repeat(100)}`;
    const add = await request(app)
      .post(`/api/inventory/products/${productId}/images`)
      .set('Cookie', owner)
      .send({ dataUrl: tiny });
    expect(add.status).toBe(201);

    const bad = await request(app)
      .post(`/api/inventory/products/${productId}/images`)
      .set('Cookie', owner)
      .send({ dataUrl: 'https://example.com/x.png' });
    expect(bad.status).toBe(400);

    const big = await request(app)
      .post(`/api/inventory/products/${productId}/images`)
      .set('Cookie', owner)
      .send({ dataUrl: `data:image/png;base64,${'A'.repeat(61_000)}` });
    expect(big.status).toBe(400);

    const del = await request(app)
      .delete(`/api/inventory/products/${productId}/images/${add.body.id as number}`)
      .set('Cookie', owner);
    expect(del.status).toBe(200);
  });
});

describe('inventory movements, valuation & controls', () => {
  it('supports FIFO, weighted average and specific identification valuation', async () => {
    const owner = await ownerCookie();

    // FIFO: two layers, issue from the oldest
    const fifoId = await createProduct(owner, { valuationMethod: 'fifo' });
    await quickPurchase(owner, fifoId, 10, '100');
    await quickPurchase(owner, fifoId, 10, '120');
    const fifoAdj = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-05',
        reason: 'writeoff',
        lines: [{ productId: fifoId, qtyDelta: -6 }],
      });
    expect(fifoAdj.status).toBe(201);
    const fifoVal = await request(app)
      .get(`/api/inventory/valuation?productId=${fifoId}`)
      .set('Cookie', owner);
    expect(fifoVal.status).toBe(200);
    const fifoRow = (fifoVal.body.rows as { quantity: number; value: string }[])[0]!;
    expect(fifoRow.quantity).toBe(14);
    expect(fifoRow.value).toBe('1600'); // 4×100 + 10×120
    const fifoMoves = await request(app)
      .get(`/api/inventory/movements?productId=${fifoId}`)
      .set('Cookie', owner);
    const writeoff = (fifoMoves.body.movements as { qtyDelta: number; valueDelta: string }[]).find(
      (m) => m.qtyDelta === -6,
    )!;
    expect(writeoff.valueDelta).toBe('-600'); // oldest layer first

    // Weighted average
    const wavgId = await createProduct(owner, { valuationMethod: 'wavg' });
    await quickPurchase(owner, wavgId, 10, '100');
    await quickPurchase(owner, wavgId, 10, '120');
    const wavgAdj = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-05',
        reason: 'writeoff',
        lines: [{ productId: wavgId, qtyDelta: -5 }],
      });
    expect(wavgAdj.status).toBe(201);
    const wavgMoves = await request(app)
      .get(`/api/inventory/movements?productId=${wavgId}`)
      .set('Cookie', owner);
    const wavgOut = (wavgMoves.body.movements as { qtyDelta: number; valueDelta: string }[]).find(
      (m) => m.qtyDelta === -5,
    )!;
    expect(wavgOut.valueDelta).toBe('-550'); // 5 × 110 average
    const wavgVal = await request(app)
      .get(`/api/inventory/valuation?productId=${wavgId}`)
      .set('Cookie', owner);
    const wavgRow = (wavgVal.body.rows as { quantity: number; value: string; unitCost: string }[])[0]!;
    expect(wavgRow.quantity).toBe(15);
    expect(wavgRow.value).toBe('1650');
    expect(wavgRow.unitCost).toBe('110');

    // Specific identification via serial numbers
    const specId = await createProduct(owner, { valuationMethod: 'specific', trackSerials: true });
    const supplierId = await createSupplier(owner, 'Serial Supplier');
    const p1 = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash', amount: '100' },
        lines: [{ productId: specId, quantity: 1, unitCost: '100', serials: ['SN-A'] }],
      });
    expect(p1.status).toBe(201);
    const p2 = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash', amount: '150' },
        lines: [{ productId: specId, quantity: 1, unitCost: '150', serials: ['SN-B'] }],
      });
    expect(p2.status).toBe(201);

    const specAdj = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-06',
        reason: 'damage',
        lines: [{ productId: specId, qtyDelta: -1, serials: ['SN-A'] }],
      });
    expect(specAdj.status).toBe(201);
    const specMoves = await request(app)
      .get(`/api/inventory/movements?productId=${specId}`)
      .set('Cookie', owner);
    const specOut = (specMoves.body.movements as { qtyDelta: number; valueDelta: string }[]).find(
      (m) => m.qtyDelta === -1,
    )!;
    expect(specOut.valueDelta).toBe('-100'); // SN-A's recorded cost, not FIFO average
    const specVal = await request(app)
      .get(`/api/inventory/valuation?productId=${specId}`)
      .set('Cookie', owner);
    const specRow = (specVal.body.rows as { quantity: number; value: string }[])[0]!;
    expect(specRow.quantity).toBe(1);
    expect(specRow.value).toBe('150'); // SN-B remains
  });

  it('transfers stock between warehouses, conserving value and preventing over-transfer', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { valuationMethod: 'fifo' });
    await quickPurchase(owner, productId, 10, '100');

    const wh2 = await request(app)
      .post('/api/inventory/warehouses')
      .set('Cookie', owner)
      .send({ code: 'WH2', name: 'Branch Store' });
    expect(wh2.status).toBe(201);

    const transfer = await request(app)
      .post('/api/inventory/transfers')
      .set('Cookie', owner)
      .send({
        date: '2026-12-03',
        fromWarehouseId: 1,
        toWarehouseId: wh2.body.id as number,
        lines: [{ productId, quantity: 4 }],
      });
    expect(transfer.status).toBe(201);

    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    const byWh = new Map(
      (stock.body.stock as { warehouseId: number; quantity: number }[]).map((s) => [s.warehouseId, s.quantity]),
    );
    expect(byWh.get(1)).toBe(6);
    expect(byWh.get(wh2.body.id as number)).toBe(4);

    // value conserved across the transfer
    const val = await request(app).get(`/api/inventory/valuation?productId=${productId}`).set('Cookie', owner);
    expect(val.body.totalValue).toBe('1000');

    // insufficient stock →409
    const over = await request(app)
      .post('/api/inventory/transfers')
      .set('Cookie', owner)
      .send({
        date: '2026-12-03',
        fromWarehouseId: 1,
        toWarehouseId: wh2.body.id as number,
        lines: [{ productId, quantity: 99 }],
      });
    expect(over.status).toBe(409);
    expect(over.body.error).toBe('insufficient_stock');

    // same warehouse →400
    const same = await request(app)
      .post('/api/inventory/transfers')
      .set('Cookie', owner)
      .send({
        date: '2026-12-03',
        fromWarehouseId: 1,
        toWarehouseId: 1,
        lines: [{ productId, quantity: 1 }],
      });
    expect(same.status).toBe(400);
    expect(same.body.error).toBe('same_warehouse');

    // movement history shows both legs
    const moves = await request(app).get(`/api/inventory/movements?productId=${productId}`).set('Cookie', owner);
    const kinds = (moves.body.movements as { kind: string }[]).map((m) => m.kind);
    expect(kinds).toContain('transfer_out');
    expect(kinds).toContain('transfer_in');
    expect(kinds).toContain('purchase');
  });

  it('prevents duplicate active serial numbers', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { trackSerials: true });
    const supplierId = await createSupplier(owner, 'Serial Sup');

    const first = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash', amount: '300' },
        lines: [{ productId, quantity: 2, unitCost: '150', serials: ['DUP-SN-1', 'DUP-SN-2'] }],
      });
    expect(first.status).toBe(201);

    const serials = await request(app).get('/api/inventory/serials').set('Cookie', owner);
    expect(serials.status).toBe(200);
    expect((serials.body.serials as { serial: string; status: string }[]).map((s) => s.serial)).toEqual(
      expect.arrayContaining(['DUP-SN-1', 'DUP-SN-2']),
    );

    // the same serial in a second purchase →409
    const second = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-02',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash', amount: '150' },
        lines: [{ productId, quantity: 1, unitCost: '150', serials: ['DUP-SN-1'] }],
      });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('serial_duplicate');

    // DB-level backstop: direct insert of an active duplicate is rejected
    const db = getDb();
    expect(() =>
      db
        .prepare(
          `INSERT INTO serial_numbers (tenant_id, serial, product_id, warehouse_id, status, ownership, condition, cost)
           VALUES (1, 'DUP-SN-1', ?, 1, 'in_stock', 'owned', 'new', '10')`,
        )
        .run(productId),
    ).toThrow();

    // serials follow a transfer to the new warehouse
    const wh2 = await request(app)
      .post('/api/inventory/warehouses')
      .set('Cookie', owner)
      .send({ code: 'WH2T', name: 'Transfer Target' });
    await request(app)
      .post('/api/inventory/transfers')
      .set('Cookie', owner)
      .send({
        date: '2026-12-03',
        fromWarehouseId: 1,
        toWarehouseId: wh2.body.id as number,
        lines: [{ productId, quantity: 1, serials: ['DUP-SN-1'] }],
      });
    const moved = await request(app)
      .get('/api/inventory/serials?q=DUP-SN-1')
      .set('Cookie', owner);
    expect((moved.body.serials as { warehouseId: number }[])[0]!.warehouseId).toBe(wh2.body.id as number);
  });

  it('requires and validates serials on serialized stock movements (no orphaned serials)', async () => {
    const owner = await ownerCookie();
    const trackedId = await createProduct(owner, { trackSerials: true });
    const supplierId = await createSupplier(owner, 'Tracked Sup');

    // purchases of serialized products must name every unit
    const noSerials = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash', amount: '200' },
        lines: [{ productId: trackedId, quantity: 2, unitCost: '100' }],
      });
    expect(noSerials.status).toBe(400);
    expect(noSerials.body.error).toBe('serials_required');

    const wrongCount = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash', amount: '200' },
        lines: [{ productId: trackedId, quantity: 2, unitCost: '100', serials: ['TSN-1'] }],
      });
    expect(wrongCount.status).toBe(400);
    expect(wrongCount.body.error).toBe('serial_qty_mismatch');

    const bought = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-10',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash', amount: '200' },
        lines: [{ productId: trackedId, quantity: 2, unitCost: '100', serials: ['TSN-1', 'TSN-2'] }],
      });
    expect(bought.status).toBe(201);

    // write-off without serials → rejected (this was the orphaned-serial defect:
    // quantity dropped to zero while the serial stayed in_stock forever)
    const adjNo = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-11',
        reason: 'writeoff',
        lines: [{ productId: trackedId, qtyDelta: -1 }],
      });
    expect(adjNo.status).toBe(400);
    expect(adjNo.body.error).toBe('serials_required');

    // a serial living at another warehouse cannot be written off here
    const wh2 = await request(app)
      .post('/api/inventory/warehouses')
      .set('Cookie', owner)
      .send({ code: 'WHSN', name: 'Serial WH' });
    expect(wh2.status).toBe(201);
    const wrongWh = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: wh2.body.id as number,
        date: '2026-12-11',
        reason: 'writeoff',
        lines: [{ productId: trackedId, qtyDelta: -1, serials: ['TSN-1'] }],
      });
    expect(wrongWh.status).toBe(409);
    expect(wrongWh.body.error).toBe('serial_wrong_warehouse');

    // proper write-off names the units → serials retire, quantity drops to zero
    const adjOk = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-11',
        reason: 'writeoff',
        lines: [{ productId: trackedId, qtyDelta: -2, serials: ['TSN-1', 'TSN-2'] }],
      });
    expect(adjOk.status).toBe(201);

    const stock = await request(app).get(`/api/inventory/stock?productId=${trackedId}`).set('Cookie', owner);
    expect((stock.body.stock as { quantity: number }[])[0]!.quantity).toBe(0);

    const afterWriteoff = await request(app).get('/api/inventory/serials?q=TSN-').set('Cookie', owner);
    const tsn = afterWriteoff.body.serials as { serial: string; status: string }[];
    expect(tsn.filter((s) => s.status === 'retired')).toHaveLength(2);
    expect(tsn.filter((s) => s.status === 'in_stock')).toHaveLength(0);

    // written-off serials are inactive history — the same units may legitimately re-enter
    const rebuy = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-12',
        supplierId,
        currency: 'AFN',
        payment: { mode: 'cash', amount: '200' },
        lines: [{ productId: trackedId, quantity: 2, unitCost: '100', serials: ['TSN-1', 'TSN-2'] }],
      });
    expect(rebuy.status).toBe(201);

    // positive adjustment with a new serial inserts the row (was a silent no-op)
    const found = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-12',
        reason: 'found',
        lines: [{ productId: trackedId, qtyDelta: 1, serials: ['TSN-3'] }],
      });
    expect(found.status).toBe(201);
    const sn3 = await request(app).get('/api/inventory/serials?q=TSN-3').set('Cookie', owner);
    expect((sn3.body.serials as { status: string }[])[0]!.status).toBe('in_stock');

    // receiving the same live serial twice → duplicate
    const dupAdj = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-12',
        reason: 'found',
        lines: [{ productId: trackedId, qtyDelta: 1, serials: ['TSN-3'] }],
      });
    expect(dupAdj.status).toBe(409);
    expect(dupAdj.body.error).toBe('serial_duplicate');

    // count variance on a serialized product must go through adjustments
    const badCount = await request(app)
      .post('/api/inventory/counts')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-12',
        lines: [{ productId: trackedId, countedQty: 1 }],
      });
    expect(badCount.status).toBe(400);
    expect(badCount.body.error).toBe('serial_count_requires_adjustment');

    // an exact (zero-variance) confirmation count of serialized stock is fine
    const okCount = await request(app)
      .post('/api/inventory/counts')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-12',
        lines: [{ productId: trackedId, countedQty: 3 }],
      });
    expect(okCount.status).toBe(201);

    // transfers of serialized stock must name the units; serials follow the stock
    const trNo = await request(app)
      .post('/api/inventory/transfers')
      .set('Cookie', owner)
      .send({
        date: '2026-12-12',
        fromWarehouseId: 1,
        toWarehouseId: wh2.body.id as number,
        lines: [{ productId: trackedId, quantity: 1 }],
      });
    expect(trNo.status).toBe(400);
    expect(trNo.body.error).toBe('serials_required');

    const trOk = await request(app)
      .post('/api/inventory/transfers')
      .set('Cookie', owner)
      .send({
        date: '2026-12-12',
        fromWarehouseId: 1,
        toWarehouseId: wh2.body.id as number,
        lines: [{ productId: trackedId, quantity: 1, serials: ['TSN-1'] }],
      });
    expect(trOk.status).toBe(201);
    const movedSns = await request(app).get('/api/inventory/serials?q=TSN-1').set('Cookie', owner);
    const live = (movedSns.body.serials as { serial: string; status: string; warehouseId: number }[]).filter(
      (s) => s.serial === 'TSN-1' && s.status === 'in_stock',
    );
    expect(live).toHaveLength(1);
    expect(live[0]!.warehouseId).toBe(wh2.body.id as number);
  });

  it('posts authorized stock adjustments with GL entries and blocks negative stock', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { valuationMethod: 'fifo' });
    await quickPurchase(owner, productId, 10, '100');

    // write-off3 units → Dr6900 / Cr1200
    const adj = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-04',
        reason: 'damage',
        notes: 'broken screen',
        lines: [{ productId, qtyDelta: -3 }],
      });
    expect(adj.status).toBe(201);
    expect(adj.body.entryNo).toBeGreaterThan(0);

    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (journal.body.entries as { entryNo: number; lines: { accountCode: string; side: string; amount: string }[] }[]).find(
      (e) => e.lines.some((l) => l.accountCode === '6900'),
    )!;
    expect(entry).toBeTruthy();
    const dr6900 = entry.lines.find((l) => l.accountCode === '6900' && l.side === 'debit')!;
    expect(dr6900.amount).toBe('300');
    const cr1200 = entry.lines.find((l) => l.accountCode === '1200' && l.side === 'credit')!;
    expect(cr1200.amount).toBe('300');

    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    expect((stock.body.stock as { quantity: number }[])[0]!.quantity).toBe(7);

    // over-adjustment →409, nothing changes
    const over = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-04',
        reason: 'writeoff',
        lines: [{ productId, qtyDelta: -99 }],
      });
    expect(over.status).toBe(409);
    expect(over.body.error).toBe('insufficient_stock');
    const stock2 = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    expect((stock2.body.stock as { quantity: number }[])[0]!.quantity).toBe(7);

    // zero-delta →400
    const zero = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-04',
        reason: 'correction',
        lines: [{ productId, qtyDelta: 0 }],
      });
    expect(zero.status).toBe(400);
    expect(zero.body.error).toBe('invalid_quantity');
  });

  it('tracks custody stock separately: receive, return and transfer with zero GL value', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { name: 'Custody Cable' });

    const wh2 = await request(app)
      .post('/api/inventory/warehouses')
      .set('Cookie', owner)
      .send({ code: 'WH-C', name: 'Custody Branch' });
    expect(wh2.status).toBe(201);

    // receive5 units into custody — no GL entry (non-owned carries no value)
    const inn = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-06',
        reason: 'found',
        lines: [{ productId, qtyDelta: 5, ownership: 'custody' }],
      });
    expect(inn.status).toBe(201);
    expect(inn.body.entryId).toBeNull();

    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    const cust = (stock.body.stock as { ownership: string; quantity: number }[]).find(
      (s) => s.ownership === 'custody',
    );
    expect(cust?.quantity).toBe(5);

    // valuation never counts custody toward owned value
    const val = await request(app).get(`/api/inventory/valuation?productId=${productId}`).set('Cookie', owner);
    expect(val.body.ownedValue).toBe('0');

    // return2 units to the owner — previously409 insufficient_stock (non-owned
    // stock has no cost layers, so it must not route through consumeLayers)
    const back = await request(app)
      .post('/api/inventory/adjustments')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-06',
        reason: 'other',
        lines: [{ productId, qtyDelta: -2, ownership: 'custody' }],
      });
    expect(back.status).toBe(201);
    expect(back.body.entryId).toBeNull();

    // transfer the remaining3 custody units to the branch — also value-free
    const move = await request(app)
      .post('/api/inventory/transfers')
      .set('Cookie', owner)
      .send({
        date: '2026-12-06',
        fromWarehouseId: 1,
        toWarehouseId: wh2.body.id as number,
        lines: [{ productId, quantity: 3, ownership: 'custody' }],
      });
    expect(move.status).toBe(201);

    const stock2 = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    const rows2 = stock2.body.stock as { warehouseId: number; ownership: string; quantity: number }[];
    expect(rows2.find((s) => s.warehouseId === 1 && s.ownership === 'custody')?.quantity ?? 0).toBe(0);
    expect(
      rows2.find((s) => s.warehouseId === (wh2.body.id as number) && s.ownership === 'custody')?.quantity,
    ).toBe(3);

    // still nothing owned → owned value stays0
    const val2 = await request(app).get(`/api/inventory/valuation?productId=${productId}`).set('Cookie', owner);
    expect(val2.body.ownedValue).toBe('0');
  });

  it('does not apply PATCH fields when a later field in the same payload is invalid', async () => {
    const owner = await ownerCookie();

    const cat = await request(app)
      .post('/api/inventory/categories')
      .set('Cookie', owner)
      .send({ code: 'patched-cat', name: 'Original Cat' });
    expect(cat.status).toBe(201);

    const badCat = await request(app)
      .patch(`/api/inventory/categories/${cat.body.id as number}`)
      .set('Cookie', owner)
      .send({ name: 'Renamed Cat', active: 'nope' });
    expect(badCat.status).toBe(400);
    expect(badCat.body.error).toBe('invalid_active');

    const cats = await request(app).get('/api/inventory/categories').set('Cookie', owner);
    const found = (cats.body.categories as { id: number; name: string }[]).find((c) => c.id === cat.body.id);
    expect(found?.name).toBe('Original Cat'); // rejected payload changed nothing

    const badWh = await request(app)
      .patch('/api/inventory/warehouses/1')
      .set('Cookie', owner)
      .send({ name: 'Renamed WH', active: 'nope' });
    expect(badWh.status).toBe(400);
    expect(badWh.body.error).toBe('invalid_active');
    const whs = await request(app).get('/api/inventory/warehouses').set('Cookie', owner);
    const wh1 = (whs.body.warehouses as { id: number; name: string }[]).find((w) => w.id === 1);
    expect(wh1?.name).toBe('Main Warehouse');
  });

  it('runs physical stock counts: snapshot, variance posting, lock', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, {});
    await quickPurchase(owner, productId, 10, '50');

    const count = await request(app)
      .post('/api/inventory/counts')
      .set('Cookie', owner)
      .send({
        warehouseId: 1,
        date: '2026-12-07',
        notes: 'monthly count',
        lines: [{ productId, countedQty: 8 }],
      });
    expect(count.status).toBe(201);
    expect(count.body.lines[0]).toMatchObject({ systemQty: 10, countedQty: 8, variance: -2 });

    const post = await request(app)
      .post(`/api/inventory/counts/${count.body.countId as number}/post`)
      .set('Cookie', owner);
    expect(post.status).toBe(200);
    expect(post.body.applied).toBe(1);

    const stock = await request(app).get(`/api/inventory/stock?productId=${productId}`).set('Cookie', owner);
    expect((stock.body.stock as { quantity: number }[])[0]!.quantity).toBe(8);

    // double-post →409
    const again = await request(app)
      .post(`/api/inventory/counts/${count.body.countId as number}/post`)
      .set('Cookie', owner);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('count_not_open');

    // movements record the variance
    const moves = await request(app).get(`/api/inventory/movements?productId=${productId}`).set('Cookie', owner);
    expect((moves.body.movements as { kind: string }[]).map((m) => m.kind)).toContain('count_variance');
  });

  it('respects reservations, minimum thresholds and slow-moving stock', async () => {
    const owner = await ownerCookie();
    const productId = await createProduct(owner, { minStock: 5 });
    await quickPurchase(owner, productId, 4, '30');

    // reserve up to available, then over-reserve →409
    const r1 = await request(app)
      .post('/api/inventory/reservations')
      .set('Cookie', owner)
      .send({ productId, quantity: 3, ref: 'SO-1' });
    expect(r1.status).toBe(201);
    const r2 = await request(app)
      .post('/api/inventory/reservations')
      .set('Cookie', owner)
      .send({ productId, quantity: 2 });
    expect(r2.status).toBe(409);
    expect(r2.body.error).toBe('insufficient_available');

    const release = await request(app)
      .post(`/api/inventory/reservations/${r1.body.id as number}/release`)
      .set('Cookie', owner);
    expect(release.status).toBe(200);
    const r3 = await request(app)
      .post('/api/inventory/reservations')
      .set('Cookie', owner)
      .send({ productId, quantity: 2 });
    expect(r3.status).toBe(201);

    // low stock: on-hand4 ≤ min5
    const low = await request(app).get('/api/inventory/stock/low').set('Cookie', owner);
    expect(low.status).toBe(200);
    const lowEntry = (low.body.low as { productId: number; onHand: number; minStock: number }[]).find(
      (l) => l.productId === productId,
    )!;
    expect(lowEntry).toBeTruthy();
    expect(lowEntry.onHand).toBe(4);
    expect(lowEntry.minStock).toBe(5);

    // slow-moving: an old purchase with no recent movement shows up; a fresh one does not
    const oldId = await createProduct(owner, {});
    await quickPurchase(owner, oldId, 2, '10', { date: '2026-01-05' });
    const freshId = await createProduct(owner, {});
    await quickPurchase(owner, freshId, 2, '10', { date: '2026-12-15' });
    const slow = await request(app).get('/api/inventory/stock/slow-moving?days=90').set('Cookie', owner);
    expect(slow.status).toBe(200);
    const slowIds = (slow.body.slow as { productId: number }[]).map((s) => s.productId);
    expect(slowIds).toContain(oldId);
    expect(slowIds).not.toContain(freshId);
  });

  it('isolates tenants and enforces roles/module gating on inventory routes', async () => {
    const owner = await ownerCookie();
    const staff = await staffCookie();

    const anon = await request(app).get('/api/inventory/products');
    expect(anon.status).toBe(401);
    const asStaff = await request(app).get('/api/inventory/products').set('Cookie', staff);
    expect(asStaff.status).toBe(403);

    // module unavailable →503
    const db = getDb();
    db.prepare(`UPDATE modules SET availability = 'unavailable' WHERE code = 'inventory'`).run();
    const un = await request(app).get('/api/inventory/products').set('Cookie', owner);
    expect(un.status).toBe(503);
    expect(un.body.error).toBe('module_unavailable');
    db.prepare(`UPDATE modules SET availability = 'available' WHERE code = 'inventory'`).run();

    // cross-tenant: another tenant's product is invisible
    db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T2', 't2')`).run();
    const t2 = db.prepare(`SELECT id FROM tenants WHERE slug='t2'`).get() as { id: number };
    db.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner2@t2.local', ?, 'owner')`,
    ).run(t2.id, hashPassword('Passw0rd1'));
    db.prepare(
      `INSERT INTO products (tenant_id, code, name) VALUES (?, 'T2-SECRET', 'Secret product')`,
    ).run(t2.id);
    const owner2 = await login('owner2@t2.local', 'Passw0rd1');
    const list = await request(app).get('/api/inventory/products').set('Cookie', owner);
    const codes = (list.body.products as { code: string }[]).map((p) => p.code);
    expect(codes).not.toContain('T2-SECRET');
    const owner2List = await request(app).get('/api/inventory/products').set('Cookie', owner2);
    const codes2 = (owner2List.body.products as { code: string }[]).map((p) => p.code);
    expect(codes2).toContain('T2-SECRET');
  });
});
