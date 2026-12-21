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

async function registerBalance(cookie: string, name: string): Promise<string> {
  const res = await request(app).get('/api/accounting/registers').set('Cookie', cookie);
  expect(res.status).toBe(200);
  const reg = (res.body.registers as { name: string; balance: string }[]).find((r) => r.name === name);
  expect(reg).toBeTruthy();
  return reg!.balance;
}

async function journalEntry(cookie: string, sourceModule: string) {
  const res = await request(app).get('/api/accounting/journal').set('Cookie', cookie);
  expect(res.status).toBe(200);
  const entries = res.body.entries as {
    id: number;
    sourceModule: string;
    lines: { accountCode: string; side: string; amount: string }[];
  }[];
  // journal GET returns newest first
  const match = entries.filter((e) => e.sourceModule === sourceModule);
  return match.length > 0 ? match[0] : undefined;
}

function balanced(entry: { lines: { side: string; amount: string }[] }): boolean {
  let dr = 0;
  let cr = 0;
  for (const l of entry.lines) {
    const v = Number(l.amount);
    if (l.side === 'debit') dr += v;
    else cr += v;
  }
  return Math.abs(dr - cr) < 1e-9;
}

async function createEmployee(cookie: string, overrides: Record<string, unknown> = {}): Promise<number> {
  const res = await request(app)
    .post('/api/employees')
    .set('Cookie', cookie)
    .send({
      code: `E${Math.floor(Math.random() * 1e8)}`,
      name: `Emp ${Math.floor(Math.random() * 1e8)}`,
      ...overrides,
    });
  expect(res.status).toBe(201);
  return res.body.employeeId as number;
}

describe('employees, roles and permissions', () => {
  it('creates employee profiles with role and permission grants', async () => {
    const owner = await ownerCookie();
    const id = await createEmployee(owner, {
      jobTitle: 'Salesman',
      role: 'sales',
      permissions: ['pos', 'customers'],
      baseSalary: '4000',
      commissionRate: '0.05',
      phone: '555999',
      email: 'emp@shop.test',
    });
    const list = await request(app).get('/api/employees').set('Cookie', owner);
    expect(list.status).toBe(200);
    const emp = (list.body.employees as Record<string, unknown>[]).find((e) => e.id === id);
    expect(emp).toMatchObject({
      role: 'sales',
      permissions: ['pos', 'customers'],
      baseSalary: '4000',
      commissionRate: '0.05',
      jobTitle: 'Salesman',
      phone: '555999',
      email: 'emp@shop.test',
      active: true,
    });
    // duplicate name rejected
    const dup = await request(app)
      .post('/api/employees')
      .set('Cookie', owner)
      .send({ code: 'OTHER1', name: emp!.name as string });
    expect(dup.status).toBe(409);
  });

  it('staff sessions cannot reach payroll at all (403)', async () => {
    const staff = await staffCookie();
    expect((await request(app).get('/api/employees').set('Cookie', staff)).status).toBe(403);
    expect((await request(app).post('/api/employees').set('Cookie', staff).send({ code: 'X', name: 'X' })).status).toBe(403);
    expect((await request(app).get('/api/employees/salary').set('Cookie', staff)).status).toBe(403);
    expect((await request(app).post('/api/employees/salary').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).get('/api/employees/advances').set('Cookie', staff)).status).toBe(403);
    expect((await request(app).post('/api/employees/advances').set('Cookie', staff).send({})).status).toBe(403);
    expect((await request(app).patch('/api/employees/1').set('Cookie', staff).send({})).status).toBe(403);
  });

  it('updates an employee profile: role, permissions, compensation and active flag', async () => {
    const owner = await ownerCookie();
    const id = await createEmployee(owner, {
      jobTitle: 'Technician',
      role: 'technician',
      baseSalary: '2000',
      commissionRate: '0.05',
      phone: '555111',
    });

    const patch = await request(app)
      .patch(`/api/employees/${id}`)
      .set('Cookie', owner)
      .send({
        role: 'senior_technician',
        permissions: ['repairs', 'inventory'],
        baseSalary: '2600',
        commissionRate: '0.08',
        phone: '555222',
        jobTitle: 'Senior Technician',
      });
    expect(patch.status).toBe(200);
    expect(patch.body.employee).toMatchObject({
      id,
      role: 'senior_technician',
      permissions: ['repairs', 'inventory'],
      baseSalary: '2600',
      commissionRate: '0.08',
      phone: '555222',
      jobTitle: 'Senior Technician',
      active: true,
    });

    // deactivate and reactivate
    const off = await request(app)
      .patch(`/api/employees/${id}`)
      .set('Cookie', owner)
      .send({ active: false });
    expect(off.body.employee.active).toBe(false);
    const on = await request(app)
      .patch(`/api/employees/${id}`)
      .set('Cookie', owner)
      .send({ active: true });
    expect(on.body.employee.active).toBe(true);

    // duplicate name on update is refused
    const other = await createEmployee(owner, {});
    const list = await request(app).get('/api/employees').set('Cookie', owner);
    const first = (list.body.employees as { id: number; name: string }[]).find((e) => e.id === id)!;
    const dup = await request(app)
      .patch(`/api/employees/${other}`)
      .set('Cookie', owner)
      .send({ name: first.name });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe('employee_exists');

    // validation: commission rate above 100% and unknown employee
    const badRate = await request(app)
      .patch(`/api/employees/${id}`)
      .set('Cookie', owner)
      .send({ commissionRate: '2' });
    expect(badRate.status).toBe(400);
    expect(badRate.body.error).toBe('invalid_rate');
    const missing = await request(app)
      .patch('/api/employees/999999')
      .set('Cookie', owner)
      .send({ role: 'x' });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('employee_not_found');
  });
});

describe('salary payments integrate with the accounting engine', () => {
  it('pays a salary now: Dr6200 / Cr1010 and the register moves', async () => {
    const owner = await ownerCookie();
    const employeeId = await createEmployee(owner, { baseSalary: '5000' });
    const before = await registerBalance(owner, 'Cash on Hand');
    const res = await request(app)
      .post('/api/employees/salary')
      .set('Cookie', owner)
      .send({ employeeId, period: '2026-12', dueDate: '2026-12-15', payNow: true });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('paid');
    expect(res.body.gross).toBe('5000');
    expect(res.body.net).toBe('5000');
    // cash out reduces the register balance
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(before)).toBe(-5000);

    const entry = await journalEntry(owner, 'employees');
    expect(entry).toBeTruthy();
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '6200' && l.side === 'debit' && l.amount === '5000')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '1010' && l.side === 'credit' && l.amount === '5000')).toBe(true);

    const history = await request(app).get('/api/employees/salary').set('Cookie', owner);
    expect(history.body.payments).toHaveLength(1);
    expect(history.body.payments[0]).toMatchObject({ period: '2026-12', status: 'paid' });
  });

  it('accrues a due salary (Dr6200 / Cr2180) then settles it (Dr2180 / Cr1010)', async () => {
    const owner = await ownerCookie();
    const employeeId = await createEmployee(owner, { baseSalary: '3000' });
    const rec = await request(app)
      .post('/api/employees/salary')
      .set('Cookie', owner)
      .send({ employeeId, period: '2026-11', dueDate: '2026-11-30', payNow: false });
    expect(rec.status).toBe(201);
    expect(rec.body.status).toBe('due');

    let entry = await journalEntry(owner, 'employees');
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '6200' && l.side === 'debit' && l.amount === '3000')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '2180' && l.side === 'credit' && l.amount === '3000')).toBe(true);

    const outstanding = await request(app).get('/api/employees/outstanding').set('Cookie', owner);
    expect(outstanding.status).toBe(200);
    expect(outstanding.body.dueSalaries).toBe('3000');
    expect(outstanding.body.dueCount).toBe(1);

    const before = await registerBalance(owner, 'Cash on Hand');
    const pay = await request(app)
      .post(`/api/employees/salary/${rec.body.paymentId}/pay`)
      .set('Cookie', owner)
      .send({ date: '2026-12-01' });
    expect(pay.status).toBe(200);
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(before)).toBe(-3000);

    entry = await journalEntry(owner, 'employees'); // newest = settlement
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '2180' && l.side === 'debit' && l.amount === '3000')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '1010' && l.side === 'credit' && l.amount === '3000')).toBe(true);

    const after = await request(app).get('/api/employees/outstanding').set('Cookie', owner);
    expect(after.body.dueSalaries).toBe('0');
    expect(after.body.dueCount).toBe(0);

    // paying twice is refused
    const again = await request(app)
      .post(`/api/employees/salary/${rec.body.paymentId}/pay`)
      .set('Cookie', owner)
      .send({});
    expect(again.status).toBe(409);
  });

  it('handles bonuses, commissions, authorized deductions and advance recovery', async () => {
    const owner = await ownerCookie();
    const employeeId = await createEmployee(owner, { baseSalary: '4000' });
    const before0 = await registerBalance(owner, 'Cash on Hand');
    const adv = await request(app)
      .post('/api/employees/advances')
      .set('Cookie', owner)
      .send({ employeeId, date: '2026-12-01', amount: '1000', notes: 'rent help' });
    expect(adv.status).toBe(201);
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(before0)).toBe(-1000);
    const advEntry = await journalEntry(owner, 'employees');
    expect(advEntry!.lines.some((l) => l.accountCode === '1510' && l.side === 'debit' && l.amount === '1000')).toBe(true);

    const before1 = await registerBalance(owner, 'Cash on Hand');
    const sal = await request(app)
      .post('/api/employees/salary')
      .set('Cookie', owner)
      .send({
        employeeId,
        period: '2026-12',
        dueDate: '2026-12-18',
        bonus: '500',
        commission: '300',
        deductions: [{ code: 'absence', label: 'Unexcused absence', amount: '100' }],
        advanceId: adv.body.advanceId,
        payNow: true,
      });
    expect(sal.status).toBe(201);
    // gross 4000+500+300 = 4800; recovery 1000; withholding 100; net 3700
    expect(sal.body.gross).toBe('4800');
    expect(sal.body.net).toBe('3700');
    expect(Number(await registerBalance(owner, 'Cash on Hand')) - Number(before1)).toBe(-3700);

    const entry = await journalEntry(owner, 'employees');
    expect(balanced(entry!)).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '6200' && l.side === 'debit' && l.amount === '4800')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '1510' && l.side === 'credit' && l.amount === '1000')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '2190' && l.side === 'credit' && l.amount === '100')).toBe(true);
    expect(entry!.lines.some((l) => l.accountCode === '1010' && l.side === 'credit' && l.amount === '3700')).toBe(true);

    // advance fully settled
    const advances = await request(app)
      .get(`/api/employees/advances?employeeId=${employeeId}`)
      .set('Cookie', owner);
    expect(advances.body.advances[0]).toMatchObject({ status: 'settled', remaining: '0' });
    const outstanding = await request(app).get('/api/employees/outstanding').set('Cookie', owner);
    expect(outstanding.body.activeAdvances).toBe('0');

    // deduction details persisted for the payment history
    const history = await request(app).get('/api/employees/salary').set('Cookie', owner);
    expect(history.body.payments[0].deductionDetails).toEqual([
      { code: 'absence', label: 'Unexcused absence', amount: '100' },
    ]);
  });

  it('rejects duplicate salary submissions by client_ref', async () => {
    const owner = await ownerCookie();
    const employeeId = await createEmployee(owner, { baseSalary: '1000' });
    const body = {
      employeeId,
      period: '2026-10',
      dueDate: '2026-10-31',
      payNow: true,
      clientRef: 'SAL-REF-1',
    };
    const first = await request(app).post('/api/employees/salary').set('Cookie', owner).send(body);
    expect(first.status).toBe(201);
    const second = await request(app).post('/api/employees/salary').set('Cookie', owner).send(body);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    expect(second.body.paymentId).toBe(first.body.paymentId);

    const history = await request(app).get('/api/employees/salary').set('Cookie', owner);
    expect(history.body.payments).toHaveLength(1); // single journal too
    const entries = await journalEntry(owner, 'employees');
    expect(entries).toBeTruthy();
  });

  it('computes employee performance from attributed sales', async () => {
    const owner = await ownerCookie();
    // link the employee to the owner user (who will create the sale)
    const db = getDb();
    const ownerUser = db.prepare(`SELECT id FROM users WHERE email = 'owner1@t1.local'`).get() as { id: number };
    const employeeId = await createEmployee(owner, {
      userId: ownerUser.id,
      commissionRate: '0.1',
      baseSalary: '1000',
    });

    const pRes = await request(app)
      .post('/api/inventory/products')
      .set('Cookie', owner)
      .send({ code: `PERF-${Date.now()}`, name: 'Perf Product', retailPrice: '200' });
    expect(pRes.status).toBe(201);
    const sup = await request(app)
      .post('/api/suppliers')
      .set('Cookie', owner)
      .send({ code: `PS${Date.now()}`, name: 'Perf Supplier', paymentTermsDays: 0 });
    const pur = await request(app)
      .post('/api/purchases')
      .set('Cookie', owner)
      .send({
        date: '2026-12-01',
        supplierId: sup.body.id,
        invoiceNo: `PERF-${Date.now()}`,
        currency: 'AFN',
        payment: { mode: 'cash' },
        lines: [{ productId: pRes.body.id, quantity: 5, unitCost: '100' }],
      });
    expect(pur.status).toBe(201);
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', owner)
      .send({ date: '2026-12-05', paymentMode: 'cash', lines: [{ productId: pRes.body.id, quantity: 3, unitPrice: '200' }] });
    expect(sale.status).toBe(201);

    const perf = await request(app).get(`/api/employees/${employeeId}/performance`).set('Cookie', owner);
    expect(perf.status).toBe(200);
    expect(perf.body.attributedSales).toBe(1);
    expect(perf.body.revenueFunc).toBe('600');
    expect(perf.body.commissionEarned).toBe('60'); // 10% of 600
    expect(perf.body.dueSalary).toBe('0');
  });
});
