import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';

process.env.DATABASE_PATH = ':memory:';
process.env.COOKIE_SECURE = 'false';

let app: ReturnType<typeof createApp>;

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
    .send({ name: `Repair Cust ${Math.floor(Math.random() * 1e6)}` });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

async function createJob(
  cookie: string,
  customerId: number,
  overrides: Record<string, unknown> = {},
): Promise<request.Response> {
  const res = await request(app)
    .post('/api/repairs')
    .set('Cookie', cookie)
    .send({
      customerId,
      deviceName: 'Dell Latitude 5420',
      deviceSpecs: { cpu: 'i7-1165G7', ram: '16GB' },
      serial: 'SN-SENSITIVE-1',
      physicalCondition: 'scratched lid',
      problem: 'will not boot, blue screen',
      serviceType: 'windows_install',
      technician: 'Ali',
      ...overrides,
    });
  expect(res.status).toBe(201);
  return res;
}

async function status(
  cookie: string,
  jobId: number,
  body: Record<string, unknown>,
): Promise<request.Response> {
  return request(app).post(`/api/repairs/${jobId}/status`).set('Cookie', cookie).send(body);
}

async function stockOnHand(productId: number): Promise<number> {
  const db = getDb();
  const row = db
    .prepare(`SELECT COALESCE(SUM(qty_delta), 0) AS n FROM stock_movements WHERE product_id = ?`)
    .get(productId) as { n: number };
  return Number(row.n);
}

describe('repair staff permissions and sensitive device data', () => {
  it('staff sessions are refused everywhere (403)', async () => {
    const staff = await staffCookie();
    expect((await request(app).get('/api/repairs').set('Cookie', staff)).status).toBe(403);
    expect((await request(app).post('/api/repairs').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).get('/api/repairs/1').set('Cookie', staff)).status).toBe(403);
    expect((await request(app).post('/api/repairs/1/parts').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).post('/api/repairs/1/status').set('Cookie', staff).send({})).status).toBe(403);
  });

  it('redacts serial, problem, specs and condition from LIST; detail returns them', async () => {
    const owner = await ownerCookie();
    const customerId = await createCustomer(owner);
    const job = await createJob(owner, customerId);

    const list = await request(app).get('/api/repairs').set('Cookie', owner);
    expect(list.status).toBe(200);
    expect(list.body.jobs).toHaveLength(1);
    const row = list.body.jobs[0] as Record<string, unknown>;
    // sensitive payload never leaves the list endpoint
    expect(row).not.toHaveProperty('serial');
    expect(row).not.toHaveProperty('problem');
    expect(row).not.toHaveProperty('deviceSpecs');
    expect(row).not.toHaveProperty('physicalCondition');
    expect(row).not.toHaveProperty('diagnosis');
    expect(row.hasSensitiveDetails).toBe(true);
    expect(row).toMatchObject({ status: 'received', customerName: expect.stringContaining('Repair Cust') });

    const detail = await request(app).get(`/api/repairs/${job.body.jobId}`).set('Cookie', owner);
    expect(detail.status).toBe(200);
    expect(detail.body.job).toMatchObject({
      serial: 'SN-SENSITIVE-1',
      problem: 'will not boot, blue screen',
      physicalCondition: 'scratched lid',
      deviceSpecs: { cpu: 'i7-1165G7', ram: '16GB' },
    });
  });
});

describe('repair workflow drives inventory and accounting', () => {
  it('walks received → diagnosed → estimate → approved → repairing → testing → paid → delivered', async () => {
    const owner = await ownerCookie();
    const customerId = await createCustomer(owner);
    const job = await createJob(owner, customerId);
    const jobId = job.body.jobId as number;

    // out-of-order transitions are refused
    expect((await status(owner, jobId, { status: 'paid' })).status).toBe(409);
    expect((await status(owner, jobId, { status: 'paid' })).body.error).toBe('invalid_transition');

    expect((await status(owner, jobId, { status: 'diagnosed', diagnosis: 'dead HDD' })).status).toBe(200);
    expect((await status(owner, jobId, { status: 'estimate' })).body.error).toBe('estimate_amount_required');
    expect((await status(owner, jobId, { status: 'estimate', estimateAmount: '250' })).status).toBe(200);
    // approval without explicit cost inherits the estimate
    expect((await status(owner, jobId, { status: 'approved' })).status).toBe(200);
    expect((await status(owner, jobId, { status: 'repairing' })).status).toBe(200);
    expect((await status(owner, jobId, { status: 'testing' })).status).toBe(200);
    expect((await status(owner, jobId, { status: 'paid', settlement: 'cash' })).status).toBe(200);

    const detail = await request(app).get(`/api/repairs/${jobId}`).set('Cookie', owner);
    expect(detail.body.job).toMatchObject({
      status: 'paid',
      estimateAmount: '250',
      serviceCost: '250',
      settlement: 'cash',
      diagnosis: 'dead HDD',
    });
    expect(detail.body.job.entryId).toBeGreaterThan(0);

    expect((await status(owner, jobId, { status: 'delivered' })).status).toBe(200);
    const final = await request(app).get(`/api/repairs/${jobId}`).set('Cookie', owner);
    expect(final.body.job.status).toBe('delivered');
    // terminal states refuse further movement
    expect((await status(owner, jobId, { status: 'repairing' })).status).toBe(409);

    // cancelled jobs are terminal too
    const other = await createJob(owner, customerId);
    expect((await status(owner, other.body.jobId, { status: 'cancelled' })).status).toBe(200);
    expect((await status(owner, other.body.jobId, { status: 'diagnosed' })).status).toBe(409);

    // status filter on the list
    const paidList = await request(app).get('/api/repairs?status=delivered').set('Cookie', owner);
    expect(paidList.body.jobs).toHaveLength(1);
    const custList = await request(app).get(`/api/repairs?customerId=${customerId}`).set('Cookie', owner);
    expect(custList.body.jobs).toHaveLength(2);
  });

  it('consumes parts from stock at payment and books service + parts revenue with COGS', async () => {
    const owner = await ownerCookie();
    const customerId = await createCustomer(owner);

    // stock the part
    const p = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `PART-${Date.now()}`, name: 'SSD 512GB', retailPrice: '80' });
    expect(p.status).toBe(201);
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: `PS${Date.now()}`, name: 'Parts Supplier', paymentTermsDays: 0 });
    const pur = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: sup.body.id,
        invoiceNo: `PP-${Date.now()}`,
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId: p.body.id, quantity: 2, unitCost: '50' }],
      });
    expect(pur.status).toBe(201);
    expect(await stockOnHand(p.body.id)).toBe(2);

    const job = await createJob(owner, customerId, { serviceType: 'hardware_replacement' });
    const jobId = job.body.jobId as number;
    // walk to paid
    await status(owner, jobId, { status: 'diagnosed', diagnosis: 'failed drive' });
    await status(owner, jobId, { status: 'estimate', estimateAmount: '100' });
    await status(owner, jobId, { status: 'approved' });
    await status(owner, jobId, { status: 'repairing' });
    await status(owner, jobId, { status: 'testing' });

    // add the consumed part (unit price defaults to retail 80; qty2 line accumulation)
    const part = await request(app)
      .post(`/api/repairs/${jobId}/parts`)
      .set('Cookie', owner)
      .send({ productId: p.body.id, quantity: 1 });
    expect(part.status).toBe(201);
    expect(part.body.unitPrice).toBe('80');
    const partAgain = await request(app)
      .post(`/api/repairs/${jobId}/parts`)
      .set('Cookie', owner)
      .send({ productId: p.body.id, quantity: 1, unitPrice: '80' });
    expect(partAgain.status).toBe(201);
    expect(partAgain.body.partId).toBe(part.body.partId); // duplicate accumulates

    // stock untouched until the paid transition
    expect(await stockOnHand(p.body.id)).toBe(2);

    const before = Number(
      ((await request(app).get('/api/accounting/registers').set('Cookie', owner)).body.registers as {
        name: string;
        balance: string;
      }[]).find((r) => r.name === 'Cash on Hand')!.balance,
    );
    const paid = await status(owner, jobId, { status: 'paid', settlement: 'cash', date: '2026-12-15' });
    expect(paid.status).toBe(200);
    // service 100 + parts (2 × 80) = 260
    expect(paid.body.totalDue).toBe('260');
    expect(paid.body.entryId).toBeGreaterThan(0);

    // automatic inventory deduction: 2 consumed, FIFO cost 50 each → COGS 100
    expect(await stockOnHand(p.body.id)).toBe(0);
    const db = getDb();
    const moves = db
      .prepare(`SELECT kind, qty_delta FROM stock_movements WHERE product_id = ? AND kind = 'repair'`)
      .all(p.body.id) as unknown as { kind: string; qty_delta: number }[];
    expect(moves).toHaveLength(1);
    expect(moves[0].qty_delta).toBe(-2);

    // ONE balanced journal: Dr1010 260 / Cr4200 100 / Cr4100 160 / Dr5100 100 / Cr1200 100
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entries = journal.body.entries as {
      sourceModule: string;
      sourceRef: string;
      lines: { accountCode: string; side: string; amount: string }[];
    }[];
    const entry = entries.find((e) => e.sourceModule === 'warranty_repair' && e.sourceRef === `repair:${jobId}`);
    expect(entry).toBeTruthy();
    const has = (code: string, side: string, amt: string) =>
      entry!.lines.some((l) => l.accountCode === code && l.side === side && l.amount === amt);
    expect(has('1010', 'debit', '260')).toBe(true);
    expect(has('4200', 'credit', '100')).toBe(true);
    expect(has('4100', 'credit', '160')).toBe(true);
    expect(has('5100', 'debit', '100')).toBe(true);
    expect(has('1200', 'credit', '100')).toBe(true);
    const dr = entry!.lines.filter((l) => l.side === 'debit').reduce((s, l) => s + Number(l.amount), 0);
    const cr = entry!.lines.filter((l) => l.side === 'credit').reduce((s, l) => s + Number(l.amount), 0);
    expect(dr).toBe(cr);

    const after = Number(
      ((await request(app).get('/api/accounting/registers').set('Cookie', owner)).body.registers as {
        name: string;
        balance: string;
      }[]).find((r) => r.name === 'Cash on Hand')!.balance,
    );
    expect(after - before).toBe(260);

    // parts can no longer be edited once paid
    const latePart = await request(app)
      .post(`/api/repairs/${jobId}/parts`)
      .set('Cookie', owner)
      .send({ productId: p.body.id, quantity: 1 });
    expect(latePart.status).toBe(409);
    expect(latePart.body.error).toBe('job_not_editable');
  });

  it('settles on credit against accounts receivable for the customer', async () => {
    const owner = await ownerCookie();
    const customerId = await createCustomer(owner);
    const job = await createJob(owner, customerId, { serviceType: 'diagnostics' });
    const jobId = job.body.jobId as number;
    await status(owner, jobId, { status: 'diagnosed', diagnosis: 'board check' });
    await status(owner, jobId, { status: 'estimate', estimateAmount: '150' });
    await status(owner, jobId, { status: 'approved' });
    await status(owner, jobId, { status: 'repairing' });
    await status(owner, jobId, { status: 'testing' });
    const paid = await status(owner, jobId, { status: 'paid', settlement: 'credit', date: '2026-12-16' });
    expect(paid.status).toBe(200);
    expect(paid.body.totalDue).toBe('150');

    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entries = journal.body.entries as {
      sourceModule: string;
      sourceRef: string;
      lines: { accountCode: string; side: string; amount: string; partyType?: string; partyId?: number }[];
    }[];
    const entry = entries.find((e) => e.sourceRef === `repair:${jobId}`)!;
    const arLine = entry.lines.find((l) => l.accountCode === '1100');
    expect(arLine).toMatchObject({ side: 'debit', amount: '150', partyType: 'customer', partyId: customerId });
    expect(entry.lines.some((l) => l.accountCode === '4200' && l.side === 'credit' && l.amount === '150')).toBe(true);
    // no cash movement on a credit settlement
    expect(entry.lines.some((l) => l.accountCode === '1010')).toBe(false);
  });

  it('rejects unknown service types and missing customers', async () => {
    const owner = await ownerCookie();
    const customerId = await createCustomer(owner);
    const badType = await request(app)
      .post('/api/repairs')
      .set('Cookie', owner)
      .send({ customerId, deviceName: 'PC', problem: 'x', serviceType: 'mind_control' });
    expect(badType.status).toBe(400);
    expect(badType.body.error).toBe('invalid_service_type');

    const badCustomer = await request(app)
      .post('/api/repairs')
      .set('Cookie', owner)
      .send({ customerId: 999999, deviceName: 'PC', problem: 'x', serviceType: 'cleaning' });
    expect(badCustomer.status).toBe(404);
    expect(badCustomer.body.error).toBe('customer_not_found');
  });
});
