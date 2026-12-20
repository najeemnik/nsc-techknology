import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

let app: ReturnType<typeof createApp>;
let seq = 0;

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

async function part(
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ id: number; retailPrice?: string }> {
  seq += 1;
  const res = await request(app)
    .post('/api/inventory/products')
    .set('Cookie', cookie)
    .send({ code: `PB${seq}`, name: `Component ${seq}`, ...body });
  expect(res.status).toBe(201);
  return res.body;
}

describe('pc builder staff permissions', () => {
  it('staff sessions are refused everywhere (403)', async () => {
    const staff = await staffCookie();
    expect((await request(app).get('/api/pc-builds').set('Cookie', staff)).status).toBe(403);
    expect((await request(app).post('/api/pc-builds').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).get('/api/pc-builds/1').set('Cookie', staff)).status).toBe(403);
    expect((await request(app).post('/api/pc-builds/1/approve').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).post('/api/pc-builds/1/convert').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).post('/api/pc-builds/1/cancel').set('Cookie', staff).send({})).status).toBe(403);
  });
});

describe('pc builder quotations over existing inventory', () => {
  it('computes acquisition cost, selling price, discount, assembly cost and gross margin', async () => {
    const owner = await ownerCookie();
    const cpu = await part(owner, { purchasePrice: '400', retailPrice: '600', spec: { socket: 'AM5', tdp: 105 } });
    const ram = await part(owner, { purchasePrice: '60', retailPrice: '100' });

    const res = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({
        name: 'Gaming rig',
        discount: '150',
        items: [
          { slot: 'cpu', productId: cpu.id, quantity: 1 },
          { slot: 'ram', productId: ram.id, quantity: 2, unitPrice: '95' },
          { slot: 'service', description: 'Assembly & testing', quantity: 1, unitPrice: '80' },
        ],
      });
    expect(res.status).toBe(201);
    const b = res.body;
    expect(b).toMatchObject({
      status: 'draft',
      acquisitionCost: '520', // 400 + 2×60
      sellSubtotal: '870', // 600 + 2×95 + 80
      discount: '150',
      assemblyCost: '80',
      totalSell: '720', // 870 − 150
      grossMargin: '200', // 720 − 520
      saleId: null,
    });
    expect(b.items).toHaveLength(3);
    expect(b.items.find((i: { slot: string }) => i.slot === 'service')).toMatchObject({
      productId: null,
      description: 'Assembly & testing',
      unitPrice: '80',
    });

    // discount larger than the subtotal is refused
    const tooBig = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({
        name: 'Bad discount',
        discount: '9999',
        items: [{ slot: 'cpu', productId: cpu.id, quantity: 1 }],
      });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error).toBe('discount_exceeds_subtotal');

    // invalid slot refused
    const badSlot = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({ name: 'Bad slot', items: [{ slot: 'floppy', productId: cpu.id, quantity: 1 }] });
    expect(badSlot.status).toBe(400);
    expect(badSlot.body.error).toBe('invalid_slot');
  });

  it('verifies compatibility when specs are complete and approves cleanly', async () => {
    const owner = await ownerCookie();
    const cpu = await part(owner, { purchasePrice: '300', retailPrice: '500', spec: { socket: 'AM5', tdp: 105 } });
    const mb = await part(owner, { purchasePrice: '150', retailPrice: '250', spec: { socket: 'AM5', form_factor: 'ATX', tdp: 30 } });
    const gpu = await part(owner, { purchasePrice: '400', retailPrice: '700', spec: { tdp: 250 } });
    const pcCase = await part(owner, { purchasePrice: '70', retailPrice: '120', spec: { form_factors: ['ATX', 'mATX'] } });
    const psu = await part(owner, { purchasePrice: '90', retailPrice: '150', spec: { wattage: 750 } });

    const res = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({
        name: 'Verified build',
        items: [
          { slot: 'cpu', productId: cpu.id, quantity: 1 },
          { slot: 'motherboard', productId: mb.id, quantity: 1 },
          { slot: 'gpu', productId: gpu.id, quantity: 1 },
          { slot: 'case', productId: pcCase.id, quantity: 1 },
          { slot: 'psu', productId: psu.id, quantity: 1 },
        ],
      });
    expect(res.status).toBe(201);
    // socket match, form-factor support, PSU 750 ≥ ceil((105+30+250)×1.3)=488
    expect(res.body.compatibility).toBe('verified');
    expect(res.body.warnings).toEqual([]);

    const approve = await request(app).post(`/api/pc-builds/${res.body.id}/approve`).set('Cookie', owner).send({});
    expect(approve.status).toBe(200);
    expect(approve.body.build.status).toBe('approved');
    expect(approve.body.build.compatibility).toBe('verified');

    // approving a non-draft build is refused
    const twice = await request(app).post(`/api/pc-builds/${res.body.id}/approve`).set('Cookie', owner).send({});
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe('build_not_draft');
  });

  it('blocks approval on conflicting components (socket / form factor / PSU wattage)', async () => {
    const owner = await ownerCookie();
    const cpu = await part(owner, { purchasePrice: '300', retailPrice: '500', spec: { socket: 'AM4', tdp: 95 } });
    const mb = await part(owner, { purchasePrice: '150', retailPrice: '250', spec: { socket: 'AM5', form_factor: 'ATX', tdp: 30 } });
    const pcCase = await part(owner, { purchasePrice: '70', retailPrice: '120', spec: { form_factors: ['mATX'] } });
    const psu = await part(owner, { purchasePrice: '60', retailPrice: '100', spec: { wattage: 400 } });

    const res = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({
        name: 'Conflicting build',
        items: [
          { slot: 'cpu', productId: cpu.id, quantity: 1 },
          { slot: 'motherboard', productId: mb.id, quantity: 1 },
          { slot: 'case', productId: pcCase.id, quantity: 1 },
          { slot: 'psu', productId: psu.id, quantity: 1 },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.compatibility).toBe('unverified');
    const rules = (res.body.warnings as { rule: string }[]).map((w) => w.rule);
    expect(rules).toContain('conflict'); // machine-readable conflict marker
    const conflictDetail = (res.body.warnings as { rule: string; detail: string }[]).find(
      (w) => w.rule === 'conflict',
    )!.detail;
    expect(conflictDetail).toContain('cpu_socket'); // first conflict wins

    const approve = await request(app).post(`/api/pc-builds/${res.body.id}/approve`).set('Cookie', owner).send({});
    expect(approve.status).toBe(409);
    expect(approve.body.error).toBe('incompatible_components');
  });

  it('flags incomplete specifications as unverified but still allows approval', async () => {
    const owner = await ownerCookie();
    // specs missing → warnings, no conflict
    const cpu = await part(owner, { purchasePrice: '300', retailPrice: '500', spec: {} });
    const mb = await part(owner, { purchasePrice: '150', retailPrice: '250', spec: {} });

    const res = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({
        name: 'Unverified build',
        items: [
          { slot: 'cpu', productId: cpu.id, quantity: 1 },
          { slot: 'motherboard', productId: mb.id, quantity: 1 },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.compatibility).toBe('unverified');
    const rules = (res.body.warnings as { rule: string }[]).map((w) => w.rule);
    expect(rules).toContain('cpu_socket');

    // warn, allow, approve: no conflict → approval succeeds with unverified state kept
    const approve = await request(app).post(`/api/pc-builds/${res.body.id}/approve`).set('Cookie', owner).send({});
    expect(approve.status).toBe(200);
    expect(approve.body.build.status).toBe('approved');
    expect(approve.body.build.compatibility).toBe('unverified');
  });

  it('converts an approved quotation into a real sale', async () => {
    const owner = await ownerCookie();
    const cpu = await part(owner, { purchasePrice: '300', retailPrice: '500', spec: { socket: 'AM5', tdp: 105 } });
    const mb = await part(owner, { purchasePrice: '150', retailPrice: '250', spec: { socket: 'AM5', form_factor: 'ATX', tdp: 30 } });
    const psu = await part(owner, { purchasePrice: '90', retailPrice: '150', spec: { wattage: 650 } });
    const custRes = await request(app)
      .post('/api/customers')
      .set('Cookie', owner)
      .send({ name: `Build Cust ${Date.now()}` });
    expect(custRes.status).toBe(201);

    const res = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({
        name: 'Customer rig',
        customerId: custRes.body.id,
        discount: '50',
        items: [
          { slot: 'cpu', productId: cpu.id, quantity: 1 },
          { slot: 'motherboard', productId: mb.id, quantity: 1 },
          { slot: 'psu', productId: psu.id, quantity: 1 },
          { slot: 'service', description: 'Assembly', quantity: 1, unitPrice: '100' },
        ],
      });
    expect(res.status).toBe(201);
    const buildId = res.body.id;
    const expectedTotal = res.body.totalSell; // 500+250+150+100 − 50 = 950
    expect(expectedTotal).toBe('950');

    // stock the components so the converted sale can issue them
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: `PBS${Date.now()}`, name: 'Build Supplier', paymentTermsDays: 0 });
    const stock = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: sup.body.id,
        invoiceNo: `PB-${Date.now()}`,
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [
          { productId: cpu.id, quantity: 1, unitCost: '300' },
          { productId: mb.id, quantity: 1, unitCost: '150' },
          { productId: psu.id, quantity: 1, unitCost: '90' },
        ],
      });
    expect(stock.status).toBe(201);

    // conversion before approval is refused
    const early = await request(app).post(`/api/pc-builds/${buildId}/convert`).set('Cookie', owner).send({});
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('build_not_approved');

    const approve = await request(app).post(`/api/pc-builds/${buildId}/approve`).set('Cookie', owner).send({});
    expect(approve.status).toBe(200);

    const convert = await request(app)
      .post(`/api/pc-builds/${buildId}/convert`)
      .set('Cookie', owner)
      .send({ date: '2026-12-17', paymentMode: 'cash' });
    expect(convert.status).toBe(201);
    expect(convert.body.build).toMatchObject({ status: 'converted' });
    expect(convert.body.sale.saleId).toBeGreaterThan(0);
    expect(convert.body.sale.total).toBe('950');
    expect(convert.body.build.saleId).toBe(convert.body.sale.saleId);

    // the sale is a regular completed sale with its own journal entry
    const sales = await request(app).get('/api/sales').set('Cookie', owner);
    expect(sales.status).toBe(200);
    const sale = (sales.body.sales as Record<string, unknown>[]).find((s) => s.id === convert.body.sale.saleId);
    expect(sale).toBeTruthy();
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entries = journal.body.entries as { sourceModule: string; lines: { side: string }[] }[];
    const saleEntry = entries.find((e) => e.sourceModule === 'sales');
    expect(saleEntry).toBeTruthy();
    expect(saleEntry!.lines.length).toBeGreaterThan(0);

    // converting again is refused (status is no longer approved)
    const again = await request(app).post(`/api/pc-builds/${buildId}/convert`).set('Cookie', owner).send({});
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('build_not_approved');
  });

  it('lists and filters builds by status; cancelled drafts are terminal', async () => {
    const owner = await ownerCookie();
    const ram = await part(owner, { purchasePrice: '60', retailPrice: '100' });
    const a = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({ name: 'Draft A', items: [{ slot: 'ram', productId: ram.id, quantity: 1 }] });
    const b = await request(app)
      .post('/api/pc-builds')
      .set('Cookie', owner)
      .send({ name: 'Draft B', items: [{ slot: 'ram', productId: ram.id, quantity: 2 }] });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    const list = await request(app).get('/api/pc-builds').set('Cookie', owner);
    expect(list.body.builds).toHaveLength(2);

    const cancelled = await request(app).post(`/api/pc-builds/${a.body.id}/cancel`).set('Cookie', owner).send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.build.status).toBe('cancelled');

    const drafts = await request(app).get('/api/pc-builds?status=draft').set('Cookie', owner);
    expect(drafts.body.builds).toHaveLength(1);
    expect(drafts.body.builds[0].id).toBe(b.body.id);

    // cancelled builds refuse approval and cancellation
    const approve = await request(app).post(`/api/pc-builds/${a.body.id}/approve`).set('Cookie', owner).send({});
    expect(approve.status).toBe(409);
    expect(approve.body.error).toBe('build_not_draft');
    const cancelAgain = await request(app).post(`/api/pc-builds/${a.body.id}/cancel`).set('Cookie', owner).send({});
    expect(cancelAgain.status).toBe(409);
    expect(cancelAgain.body.error).toBe('build_not_cancellable');
  });

  it('reuses an existing build for a repeated client_ref (idempotent quotes)', async () => {
    const owner = await ownerCookie();
    const ram = await part(owner, { purchasePrice: '60', retailPrice: '100' });
    const body = {
      name: 'Idempotent',
      clientRef: 'QUOTE-77',
      items: [{ slot: 'ram', productId: ram.id, quantity: 1 }],
    };
    const first = await request(app).post('/api/pc-builds').set('Cookie', owner).send(body);
    expect(first.status).toBe(201);
    const second = await request(app).post('/api/pc-builds').set('Cookie', owner).send(body);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    const list = await request(app).get('/api/pc-builds').set('Cookie', owner);
    expect(list.body.builds).toHaveLength(1);
  });
});
