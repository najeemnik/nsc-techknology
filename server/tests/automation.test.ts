import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';
import { currentTotp, generateSecret } from '../src/totp.js';
import { createNotification, listNotifications, notify } from '../src/notifications.js';
import { setAutomation } from '../src/automation.js';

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

const owner = () => login('owner1@t1.local', 'Passw0rd1');

/** Full Office 4 admin login (password + TOTP) for platform announcements. */
async function adminCookie(): Promise<string> {
  const loginRes = await request(app)
    .post('/api/auth/office4/login')
    .send({ email: 'admin@office4.local', password: 'AdminPass1' });
  expect(loginRes.status).toBe(200);
  expect(loginRes.body.mfaRequired).toBe(true);
  const cookie = getCookie(loginRes);
  const secret = (
    getDb().prepare(`SELECT mfa_secret FROM users WHERE email='admin@office4.local'`).get() as {
      mfa_secret: string;
    }
  ).mfa_secret;
  const mfa = await request(app)
    .post('/api/auth/office4/mfa')
    .set('Cookie', cookie)
    .send({ code: currentTotp(secret) });
  expect(mfa.status).toBe(200);
  return cookie;
}

function countNotifications(category: string): number {
  return (
    getDb()
      .prepare(`SELECT COUNT(*) AS n FROM notifications WHERE category = ?`)
      .get(category) as { n: number }
  ).n;
}

/** Run one scheduler job at a specific instant (time travel for tests). */
async function runJob(job: string, at: string, cookie?: string): Promise<request.Response> {
  return request(app)
    .post('/api/automation/run')
    .set('Cookie', cookie ?? (await owner()))
    .send({ job, at });
}

beforeEach(() => {
  closeDb();
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T1', 't1')`).run();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner1@t1.local', ?, 'owner')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  // platform admin for Office 4 announcements (MFA enabled)
  const secret = generateSecret();
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role, mfa_secret, mfa_enabled)
     VALUES (NULL, 'admin@office4.local', ?, 'platform_admin', ?, 1)`,
  ).run(hashPassword('AdminPass1'), secret);
  app = createApp();
});

afterEach(() => {
  closeDb();
});

async function createProduct(cookie: string, overrides: Record<string, unknown> = {}): Promise<number> {
  const res = await request(app)
    .post('/api/inventory/products')
    .set('Cookie', cookie)
    .send({ code: `SKU-AT-${Math.floor(Math.random() * 1e8)}`, name: `Product ${Math.floor(Math.random() * 1e6)}`, ...overrides });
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

async function creditSale(cookie: string, productId: number, price = '100'): Promise<number> {
  const cust = await request(app)
    .post('/api/customers')
    .set('Cookie', cookie)
    .send({ code: `C${Math.floor(Math.random() * 1e8)}`, name: `Cust ${Math.floor(Math.random() * 1e6)}` });
  expect(cust.status).toBe(201);
  const res = await request(app)
    .post('/api/sales')
    .set('Cookie', cookie)
    .send({
      date: '2026-12-01',
      customerId: cust.body.id,
      paymentMode: 'credit',
      lines: [{ productId, quantity: 1, unitPrice: price }],
    });
  expect(res.status).toBe(201);
  return res.body.saleId as number;
}

describe('automation configuration', () => {
  it('rejects invalid schedules and channel configurations', async () => {
    const c = await owner();
    const badTime = await request(app)
      .put('/api/automation/config')
      .set('Cookie', c)
      .send({ debt: { time: '25:99' } });
    expect(badTime.status).toBe(400);
    expect(badTime.body.error).toBe('invalid_time');

    const badDays = await request(app)
      .put('/api/automation/config')
      .set('Cookie', c)
      .send({ debt: { reminderDays: [999] } });
    expect(badDays.status).toBe(400);
    expect(badDays.body.error).toBe('invalid_reminder_days');

    const badFreq = await request(app)
      .put('/api/automation/config')
      .set('Cookie', c)
      .send({ debt: { frequency: 'hourly' } });
    expect(badFreq.status).toBe(400);

    // enabled channel without url/key/from → refused
    const incomplete = await request(app)
      .put('/api/automation/config')
      .set('Cookie', c)
      .send({ channels: { email: { enabled: true, providerUrl: '', apiKey: '', from: '' } } });
    expect(incomplete.status).toBe(400);
    expect(incomplete.body.error).toBe('incomplete_email_config');

    // enabled channel over plain http (non-local) → refused (authorized services only)
    const insecure = await request(app)
      .put('/api/automation/config')
      .set('Cookie', c)
      .send({
        channels: { sms: { enabled: true, providerUrl: 'http://sms.example.com/send', apiKey: 'k', from: 'x' } },
      });
    expect(insecure.status).toBe(400);
    expect(insecure.body.error).toBe('insecure_sms_config');
  });

  it('persists a valid configuration and returns it with the business time zone', async () => {
    const c = await owner();
    const put = await request(app)
      .put('/api/automation/config')
      .set('Cookie', c)
      .send({ rent: { dueDay: 15, morning: '08:00', evening: '17:00', lookbackDays: 7 } });
    expect(put.status).toBe(200);
    expect(put.body.config.rent.dueDay).toBe(15);
    const get = await request(app).get('/api/automation/config').set('Cookie', c);
    expect(get.status).toBe(200);
    expect(get.body.config.rent.dueDay).toBe(15);
    expect(typeof get.body.timeZone).toBe('string');
    expect(get.body.timeZone.length).toBeGreaterThan(0);
  });

  it('staff cannot run the scheduler (owner only)', async () => {
    const db = getDb();
    const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
    db.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'staff1@t1.local', ?, 'staff')`,
    ).run(t1.id, hashPassword('Passw0rd1!'));
    const staff = await login('staff1@t1.local', 'Passw0rd1!');
    const res = await request(app).post('/api/automation/run').set('Cookie', staff).send({ job: 'low_stock' });
    expect(res.status).toBe(403);
  });
});

describe('notification schedules and duplicate prevention', () => {
  it('Thursday debt summary runs on Thursday and never duplicates', async () => {
    const c = await owner();
    const pid = await createProduct(c);
    await quickPurchase(c, pid, 10, '50');
    await creditSale(c, pid, '100');

    // Thursday 2026-12-17 09:00 Kabul = 04:30 UTC
    const thursday = '2026-12-17T04:30:00.000Z';
    const first = await runJob('debt_summary_thursday', thursday, c);
    expect(first.status).toBe(200);
    expect(countNotifications('debt_summary')).toBe(1);

    // rerun at the same instant → dedupe_key blocks a second delivery
    const second = await runJob('debt_summary_thursday', thursday, c);
    expect(second.status).toBe(200);
    expect(countNotifications('debt_summary')).toBe(1);

    // a different Thursday delivers exactly one new summary
    const nextThursday = '2026-12-24T04:30:00.000Z';
    await runJob('debt_summary_thursday', nextThursday, c);
    expect(countNotifications('debt_summary')).toBe(2);

    const feed = await request(app).get('/api/notifications').set('Cookie', c);
    expect(feed.status).toBe(200);
    const summary = feed.body.notifications.find((n: { category: string }) => n.category === 'debt_summary');
    expect(summary).toBeTruthy();
    expect(Number(summary.data.outstanding)).toBeGreaterThan(0);
    expect(summary.data).toHaveProperty('overdue');
    expect(summary.data).toHaveProperty('expected');
  });

  it('per-customer debt reminders respect the configured minimum amount', async () => {
    const c = await owner();
    const pid = await createProduct(c);
    await quickPurchase(c, pid, 10, '50');
    await creditSale(c, pid, '100');

    // minimum above the open balance → no reminder
    await request(app)
      .put('/api/automation/config')
      .set('Cookie', c)
      .send({ debt: { minOutstanding: '1000000' } });
    await runJob('customer_debts', '2026-12-14T04:00:00.000Z', c);
    expect(countNotifications('debt_reminder')).toBe(0);

    // minimum1 → the same run style now delivers (overdue invoice)
    await request(app).put('/api/automation/config').set('Cookie', c).send({ debt: { minOutstanding: '1' } });
    await runJob('customer_debts', '2026-12-15T04:00:00.000Z', c);
    expect(countNotifications('debt_reminder')).toBe(1);

    // next day: new date → one more reminder (per-day dedupe, not a duplicate)
    await runJob('customer_debts', '2026-12-16T04:00:00.000Z', c);
    expect(countNotifications('debt_reminder')).toBe(2);
  });

  it('low-stock job notifies once per product per day', async () => {
    const c = await owner();
    const pid = await createProduct(c, { minStock: 5 });
    await quickPurchase(c, pid, 3, '10'); // on_hand 3 ≤ min 5
    await runJob('low_stock', '2026-12-14T03:40:00.000Z', c);
    expect(countNotifications('low_stock')).toBe(1);
    await runJob('low_stock', '2026-12-14T03:40:00.000Z', c); // same day again
    expect(countNotifications('low_stock')).toBe(1);
    await runJob('low_stock', '2026-12-15T03:40:00.000Z', c); // next day
    expect(countNotifications('low_stock')).toBe(2);
  });
});

describe('rent and salary reminders', () => {
  async function rentSetup(cookie: string): Promise<{ categoryId: number }> {
    // source a real expense account from the tenant chart of accounts
    const accounts = await request(app).get('/api/accounting/accounts').set('Cookie', cookie);
    expect(accounts.status).toBe(200);
    const expense = (accounts.body.accounts as { code: string; type: string }[]).find((a) => a.type === 'expense');
    expect(expense).toBeTruthy();
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', cookie);
    expect(cats.status).toBe(200);
    const rent = (cats.body.categories as { id: number; name: string }[]).find((c) =>
      c.name.toLowerCase().includes('rent'),
    );
    if (rent) return { categoryId: rent.id };
    const created = await request(app)
      .post('/api/accounting/expense-categories')
      .set('Cookie', cookie)
      .send({ code: 'rent', name: 'Rent expense', accountCode: expense!.code });
    expect(created.status).toBe(201);
    return { categoryId: created.body.id as number };
  }

  async function paidRentExpense(cookie: string, categoryId: number, date: string): Promise<void> {
    const exp = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', cookie)
      .send({ date, categoryId, amount: '5000', currency: 'AFN', description: 'Monthly shop rent' });
    expect(exp.status).toBe(201);
    const approve = await request(app)
      .post(`/api/accounting/expenses/${exp.body.id}/approve`)
      .set('Cookie', cookie)
      .send({});
    expect([200, 201]).toContain(approve.status);
    const pay = await request(app).post(`/api/accounting/expenses/${exp.body.id}/pay`).set('Cookie', cookie).send({});
    expect([200, 201]).toContain(pay.status);
  }

  it('starts7 days before the rent deadline, twice daily, and stops after payment', async () => {
    const c = await owner();
    await request(app).put('/api/automation/config').set('Cookie', c).send({ rent: { dueDay: 15 } });

    // before the window (due15 −7 =8 → Dec7 is outside)
    await runJob('rent_morning', '2026-12-07T03:30:00.000Z', c);
    expect(countNotifications('rent_reminder')).toBe(0);

    // inside the window: morning + evening are separate deliveries (twice daily)
    await runJob('rent_morning', '2026-12-14T03:30:00.000Z', c); // 08:00 Kabul
    await runJob('rent_evening', '2026-12-14T12:30:00.000Z', c); // 17:00 Kabul
    expect(countNotifications('rent_reminder')).toBe(2);

    // payment recorded + reconciled (paid rent expense) → next window day stays silent
    const { categoryId } = await rentSetup(c);
    await paidRentExpense(c, categoryId, '2026-12-10');
    await runJob('rent_morning', '2026-12-15T03:30:00.000Z', c);
    expect(countNotifications('rent_reminder')).toBe(2); // unchanged — reminders stopped
  });

  it('salary reminders fire before the deadline and stop once paid', async () => {
    const c = await owner();
    const db = getDb();
    const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
    db.prepare(
      `INSERT INTO employees (tenant_id, code, name, job_title, base_salary)
       VALUES (?, 'E1', 'Worker One', 'Salesman', '3000')`,
    ).run(t1.id);
    const emp = db.prepare(`SELECT id FROM employees WHERE tenant_id = ?`).get(t1.id) as { id: number };
    db.prepare(
      `INSERT INTO salary_payments (tenant_id, employee_id, period, due_date, gross, net, status)
       VALUES (?, ?, '2026-12', '2026-12-18', '3000', '3000', 'due')`,
    ).run(t1.id, emp.id);

    await runJob('salary_reminders', '2026-12-14T03:35:00.000Z', c); // 4 days left ≤5
    expect(countNotifications('salary_reminder')).toBe(1);

    // mark paid → next day no new reminder
    db.prepare(`UPDATE salary_payments SET status='paid' WHERE tenant_id = ?`).run(t1.id);
    await runJob('salary_reminders', '2026-12-15T03:35:00.000Z', c);
    expect(countNotifications('salary_reminder')).toBe(1);
  });
});

describe('alerts', () => {
  it('flags repeated failed logins for the same email in one day', async () => {
    const c = await owner();
    const db = getDb();
    const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
    for (let i = 0; i < 3; i++) {
      db.prepare(
        `INSERT INTO audit_logs (tenant_id, user_id, action, entity, entity_id, details, ip, created_at)
         VALUES (?, NULL, 'auth.login_failed.owner', 'user', NULL, ?, '10.0.0.9', '2026-12-15 12:00:00')`,
      ).run(t1.id, JSON.stringify({ email: 'victim@t1.local' }));
    }
    // Fixed instant: UTC-stored rows and the Asia/Kabul business date of `at`
    // must land on the same calendar day regardless of when the suite runs.
    await runJob('alerts', '2026-12-15T12:00:00.000Z', c);
    expect(countNotifications('suspicious_login')).toBe(1);
    // same day rerun → no duplicate
    await runJob('alerts', '2026-12-15T12:00:00.000Z', c);
    expect(countNotifications('suspicious_login')).toBe(1);
  });

  it('flags below-cost sales using recorded FIFO cost layers', async () => {
    const c = await owner();
    const pid = await createProduct(c);
    await quickPurchase(c, pid, 10, '80'); // cost80 per unit
    // sell below cost
    const sup2 = await request(app)
      .post('/api/customers')
      .set('Cookie', c)
      .send({ code: `CB${Math.floor(Math.random() * 1e8)}`, name: 'Buyer' });
    const sale = await request(app)
      .post('/api/sales')
      .set('Cookie', c)
      .send({
        date: '2026-12-15',
        customerId: sup2.body.id,
        paymentMode: 'cash',
        lines: [{ productId: pid, quantity: 2, unitPrice: '50' }], // revenue100 < cost160
      });
    expect(sale.status).toBe(201);
    // Fixed instant: the sale date and the Asia/Kabul business date of `at`
    // must match no matter when the suite runs.
    await runJob('alerts', '2026-12-15T12:00:00.000Z', c);
    expect(countNotifications('below_cost')).toBe(1);
  });
});

describe('Office 4 announcement delivery', () => {
  it('fans out to the audience once and never duplicates on re-activation', async () => {
    const admin = await adminCookie();
    const c = await owner();

    const created = await request(app)
      .post('/api/office4/announcements')
      .set('Cookie', admin)
      .send({ title: 'System maintenance', body: 'Sunday02:00 Kabul', audience: 'owners', active: true });
    expect(created.status).toBe(201);

    const feed1 = await request(app).get('/api/notifications').set('Cookie', c);
    const ann1 = feed1.body.notifications.filter((n: { category: string }) => n.category === 'announcement');
    expect(ann1.length).toBe(1);
    expect(ann1[0].title).toBe('System maintenance');

    // deactivate + reactivate → delivery runs again but dedupe keeps one per user
    await request(app)
      .patch(`/api/office4/announcements/${created.body.id}`)
      .set('Cookie', admin)
      .send({ active: false });
    await request(app)
      .patch(`/api/office4/announcements/${created.body.id}`)
      .set('Cookie', admin)
      .send({ active: true });
    const feed2 = await request(app).get('/api/notifications').set('Cookie', c);
    const ann2 = feed2.body.notifications.filter((n: { category: string }) => n.category === 'announcement');
    expect(ann2.length).toBe(1);
  });
});

describe('tenant and user privacy', () => {
  it('never leaks notifications across tenants or to other users', () => {
    const db = getDb();
    const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
    const ownerUser = db.prepare(`SELECT id FROM users WHERE email='owner1@t1.local'`).get() as { id: number };

    // tenant broadcast for T1
    createNotification(db, {
      tenantId: t1.id,
      category: 'test_broadcast',
      title: 'T1 broadcast',
      dedupeKey: 'test:t1:broadcast',
    });
    // private row for the owner user only
    createNotification(db, {
      tenantId: t1.id,
      userId: ownerUser.id,
      category: 'test_private',
      title: 'Owner only',
      dedupeKey: 'test:t1:private',
    });

    const ownerFeed = listNotifications(db, t1.id, ownerUser.id);
    expect(ownerFeed.notifications.some((n) => n.category === 'test_broadcast')).toBe(true);
    expect(ownerFeed.notifications.some((n) => n.category === 'test_private')).toBe(true);

    // another tenant sees neither of T1's rows
    db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T2', 't2')`).run();
    const t2 = db.prepare(`SELECT id FROM tenants WHERE slug='t2'`).get() as { id: number };
    const otherUser = db
      .prepare(`INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'x@t2.local', ?, 'owner')`)
      .run(t2.id, hashPassword('Passw0rd1!'));
    void otherUser;
    const otherId = (db.prepare(`SELECT id FROM users WHERE email='x@t2.local'`).get() as { id: number }).id;
    const otherFeed = listNotifications(db, t2.id, otherId);
    expect(otherFeed.notifications.some((n) => n.category === 'test_broadcast')).toBe(false);
    expect(otherFeed.notifications.some((n) => n.category === 'test_private')).toBe(false);
    expect(otherFeed.unread).toBe(0);
  });
});

describe('delivery channels', () => {
  let hits = 0;
  let server: http.Server;
  let port = 0;

  beforeEach(async () => {
    hits = 0;
    server = http.createServer((req, res) => {
      hits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends to an enabled local provider, skips disabled channels, and dedupes', async () => {
    const c = await owner();
    const db = getDb();
    const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };

    // disabled channel → skipped, no HTTP call
    let res = await notify(db, {
      tenantId: t1.id,
      category: 'channel_test',
      title: 'First',
      dedupeKey: 'channel:test:1',
    });
    expect(res.delivery.inApp).toBe('sent');
    expect(res.delivery.email).toBe('skipped');
    expect(hits).toBe(0);

    // enable email pointing at a local authorized endpoint (http allowed for localhost)
    setAutomation(db, t1.id, {
      channels: { email: { enabled: true, providerUrl: `http://127.0.0.1:${port}/send`, apiKey: 'k1', from: 'shop@demo' } },
    }, null);
    res = await notify(db, {
      tenantId: t1.id,
      category: 'channel_test',
      title: 'Second',
      dedupeKey: 'channel:test:2',
    });
    expect(res.delivery.email).toBe('sent');
    expect(hits).toBe(1);

    // duplicate dedupe key → no second delivery anywhere
    res = await notify(db, {
      tenantId: t1.id,
      category: 'channel_test',
      title: 'Second',
      dedupeKey: 'channel:test:2',
    });
    expect(res.delivery.inApp).toBe('duplicate');
    expect(res.delivery.email).toBe('skipped');
    expect(hits).toBe(1);
  });
});

describe('Smart BI', () => {
  it('labels actual vs estimate and keeps the assistant read-only', async () => {
    const c = await owner();
    const pid = await createProduct(c);
    await quickPurchase(c, pid, 10, '50');
    await creditSale(c, pid, '100');

    const prof = await request(app).get('/api/bi/profitability').set('Cookie', c);
    expect(prof.status).toBe(200);
    expect(prof.body.items.length).toBeGreaterThan(0);
    expect(prof.body.items.every((i: { kind: string }) => i.kind === 'actual')).toBe(true);
    expect(prof.body).toHaveProperty('asOf');

    const cash = await request(app).get('/api/bi/cashflow').set('Cookie', c);
    expect(cash.status).toBe(200);
    const kinds = new Set(cash.body.items.map((i: { kind: string }) => i.kind));
    expect(kinds.has('estimate')).toBe(true);
    expect(cash.body.items.some((i: { label: string }) => i.label === 'cash_on_hand' && i.kind === 'actual')).toBe(
      true,
    );

    const anomalies = await request(app).get('/api/bi/expense-anomalies').set('Cookie', c);
    expect(anomalies.status).toBe(200);

    // assistant: GET only, read-only, no mutations
    const db = getDb();
    const before = (db.prepare('SELECT COUNT(*) AS n FROM expenses').get() as { n: number }).n;
    const ans = await request(app).get('/api/bi/assistant?q=what%20is%20my%20cash%20flow').set('Cookie', c);
    expect(ans.status).toBe(200);
    expect(ans.body.readOnly).toBe(true);
    expect(typeof ans.body.answer).toBe('string');
    expect(ans.body.answer.length).toBeGreaterThan(0);
    const after = (db.prepare('SELECT COUNT(*) AS n FROM expenses').get() as { n: number }).n;
    expect(after).toBe(before);

    const post = await request(app).post('/api/bi/assistant').set('Cookie', c).send({ q: 'delete everything' });
    expect(post.status).toBe(404); // GET-only surface — no mutation route exists

    const staff = await request(app).get('/api/bi/profitability').set('Cookie', c);
    expect(staff.status).toBe(200);
  });

  it('gates BI behind owner/manager roles', async () => {
    const db = getDb();
    const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
    db.prepare(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'clerk@t1.local', ?, 'staff')`,
    ).run(t1.id, hashPassword('Passw0rd1!'));
    const clerk = await login('clerk@t1.local', 'Passw0rd1!');
    const res = await request(app).get('/api/bi/profitability').set('Cookie', clerk);
    expect(res.status).toBe(403);
  });
});
