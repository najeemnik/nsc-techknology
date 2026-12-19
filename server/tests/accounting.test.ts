import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { hashPassword } from '../src/password.js';
import { currentTotp, generateSecret } from '../src/totp.js';
import { decAdd } from '../src/decimal.js';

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
const managerCookie = () => login('manager1@t1.local', 'Passw0rd1');
const staffCookie = () => login('staff1@t1.local', 'Passw0rd1');
const owner2Cookie = () => login('owner2@t2.local', 'Passw0rd1');

/** Full Office 4 login (password + TOTP) for platform-admin actions. */
async function adminCookie(): Promise<string> {
  const loginRes = await request(app)
    .post('/api/auth/office4/login')
    .send({ email: 'admin@office4.local', password: 'AdminPass1' });
  expect(loginRes.status).toBe(200);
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
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'manager1@t1.local', ?, 'manager')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'staff1@t1.local', ?, 'staff')`,
  ).run(t1.id, hashPassword('Passw0rd1'));
  db.prepare(`INSERT INTO tenants (name, slug) VALUES ('T2', 't2')`).run();
  const t2 = db.prepare(`SELECT id FROM tenants WHERE slug='t2'`).get() as { id: number };
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES (?, 'owner2@t2.local', ?, 'owner')`,
  ).run(t2.id, hashPassword('Passw0rd1'));
  db.prepare(
    `INSERT INTO users (tenant_id, email, password_hash, role, mfa_secret, mfa_enabled)
     VALUES (NULL, 'admin@office4.local', ?, 'platform_admin', ?, 1)`,
  ).run(hashPassword('AdminPass1'), generateSecret());
  app = createApp();
});

/** Number of posted journal entries for tenant 1. */
function entryCount(): number {
  const db = getDb();
  const t1 = db.prepare(`SELECT id FROM tenants WHERE slug='t1'`).get() as { id: number };
  return (
    db.prepare('SELECT COUNT(*) AS n FROM journal_entries WHERE tenant_id = ?').get(t1.id) as { n: number }
  ).n;
}

describe('defaults on business creation', () => {
  it('creates chart, default cash register, expense categories and fiscal periods for a new business', async () => {
    const admin = await adminCookie();
    const biz = await request(app)
      .post('/api/office4/businesses')
      .set('Cookie', admin)
      .send({ name: 'Kabul Laptops', ownerEmail: 'boss@kabul.local' });
    expect(biz.status).toBe(201);
    const owner = await login('boss@kabul.local', biz.body.oneTimePassword as string);

    const accounts = await request(app).get('/api/accounting/accounts').set('Cookie', owner);
    expect(accounts.status).toBe(200);
    const codes = (accounts.body.accounts as { code: string }[]).map((a) => a.code);
    for (const code of ['1010', '1100', '2100', '3100', '3200', '3300', '4100', '5100', '6100']) {
      expect(codes).toContain(code);
    }
    expect(accounts.body.currency).toBe('AFN');

    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    expect(registers.status).toBe(200);
    expect((registers.body.registers as { name: string }[])[0]?.name).toBe('Cash on Hand');

    const periods = await request(app).get('/api/accounting/periods').set('Cookie', owner);
    expect(periods.status).toBe(200);
    expect((periods.body.periods as unknown[]).length).toBeGreaterThanOrEqual(12);
    expect((periods.body.periods as { status: string }[]).every((p) => p.status === 'open')).toBe(true);

    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    expect(cats.status).toBe(200);
    expect((cats.body.categories as unknown[]).length).toBeGreaterThanOrEqual(8);
  });
});

describe('double-entry core', () => {
  it('posts a balanced entry and keeps trial balance equality (debit = credit)', async () => {
    const owner = await ownerCookie();
    const res = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        description: 'Owner cash investment',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1000' },
          { accountCode: '3100', side: 'credit', amount: '1000' },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.entryNo).toBe(1);

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.status).toBe(200);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.trialBalance.totalDebit).toBe(recon.body.trialBalance.totalCredit);
    expect(recon.body.trialBalance.totalDebit).toBe('1000');
    expect(recon.body.balanceSheet.balanced).toBe(true);
  });

  it('rejects unbalanced, single-line and invalid-amount entries', async () => {
    const owner = await ownerCookie();
    const unbalanced = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        description: 'bad',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '100' },
          { accountCode: '4100', side: 'credit', amount: '99' },
        ],
      });
    expect(unbalanced.status).toBe(422);
    expect(String(unbalanced.body.error)).toMatch(/^unbalanced:/);

    const single = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        description: 'bad',
        lines: [{ accountCode: '1010', side: 'debit', amount: '100' }],
      });
    expect(single.status).toBe(400);
    expect(single.body.error).toBe('min_two_lines');

    const zero = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        description: 'bad',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '0' },
          { accountCode: '4100', side: 'credit', amount: '0' },
        ],
      });
    expect(zero.status).toBe(400);
    expect(zero.body.error).toBe('invalid_amount');
    expect(entryCount()).toBe(0);
  });

  it('keeps exact decimal precision (no float drift) across sums', async () => {
    const owner = await ownerCookie();
    for (const amount of ['0.1', '0.2']) {
      const r = await request(app)
        .post('/api/accounting/journal')
        .set('Cookie', owner)
        .send({
          date: '2026-06-15',
          description: 'fractional',
          lines: [
            { accountCode: '1010', side: 'debit', amount },
            { accountCode: '4100', side: 'credit', amount },
          ],
        });
      expect(r.status).toBe(201);
    }
    const accounts = await request(app).get('/api/accounting/accounts').set('Cookie', owner);
    const cash = (accounts.body.accounts as { id: number; code: string }[]).find((a) => a.code === '1010')!;
    const bal = await request(app).get(`/api/accounting/accounts/${cash.id}/balance`).set('Cookie', owner);
    expect(bal.status).toBe(200);
    // exact: 0.1 + 0.2 = 0.3 (never 0.30000000000000004)
    expect(bal.body.balance).toBe('0.3');

    // 6 decimal places preserved exactly
    const precise = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-16',
        description: 'precise',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1234.567891' },
          { accountCode: '4100', side: 'credit', amount: '1234.567891' },
        ],
      });
    expect(precise.status).toBe(201);
    const bal2 = await request(app).get(`/api/accounting/accounts/${cash.id}/balance`).set('Cookie', owner);
    // 0.3 + 1234.567891 = 1234.867891 exactly
    expect(bal2.body.balance).toBe('1234.867891');
    // more than 6 dp is rejected outright
    const tooMany = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-16',
        description: 'bad',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1.1234567' },
          { accountCode: '4100', side: 'credit', amount: '1.1234567' },
        ],
      });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error).toBe('invalid_amount');
  });

  it('opening balances may only be posted before any other entry', async () => {
    const owner = await ownerCookie();
    const opening = await request(app)
      .post('/api/accounting/opening')
      .set('Cookie', owner)
      .send({
        date: '2026-01-01',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '5000' },
          { accountCode: '3100', side: 'credit', amount: '5000' },
        ],
      });
    expect(opening.status).toBe(201);

    const late = await request(app)
      .post('/api/accounting/opening')
      .set('Cookie', owner)
      .send({
        date: '2026-01-02',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1' },
          { accountCode: '3100', side: 'credit', amount: '1' },
        ],
      });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('opening_only_first');
  });
});

describe('capital contributions & partners', () => {
  it('records opening and additional capital against partner accounts', async () => {
    const owner = await ownerCookie();
    const p1 = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'Ahmad', ownershipPercent: '60', openingCapital: '5000', date: '2026-01-01' });
    expect(p1.status).toBe(201);
    expect(p1.body.code).toBe('3101');

    const list = await request(app).get('/api/accounting/partners').set('Cookie', owner);
    expect(list.status).toBe(200);
    const ahmad = (list.body.partners as { name: string; capitalBalance: string; ownershipPercent: string }[]).find(
      (p) => p.name === 'Ahmad',
    )!;
    expect(ahmad.capitalBalance).toBe('5000');
    expect(ahmad.ownershipPercent).toBe('60');

    // ownership cannot exceed 100%
    const p2 = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'Extra', ownershipPercent: '45' });
    expect(p2.status).toBe(409);
    expect(p2.body.error).toBe('ownership_exceeds_100');

    // additional contribution
    const add = await request(app)
      .post('/api/accounting/capital/contribution')
      .set('Cookie', owner)
      .send({ partnerId: ahmadId(list), amount: '1000', date: '2026-03-01' });
    expect(add.status).toBe(201);
    const list2 = await request(app).get('/api/accounting/partners').set('Cookie', owner);
    const ahmad2 = (list2.body.partners as { name: string; capitalBalance: string }[]).find(
      (p) => p.name === 'Ahmad',
    )!;
    expect(ahmad2.capitalBalance).toBe('6000');

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
  });

  it('distributes approved profit: Dr retained earnings, Cr partner capital', async () => {
    const owner = await ownerCookie();
    const p1 = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'Ahmad', ownershipPercent: '100' });
    expect(p1.status).toBe(201);
    const list = await request(app).get('/api/accounting/partners').set('Cookie', owner);

    const dist = await request(app)
      .post('/api/accounting/distributions')
      .set('Cookie', owner)
      .send({
        date: '2026-07-01',
        description: 'Q2 profit distribution',
        lines: [{ partnerId: ahmadId(list), amount: '800' }],
      });
    expect(dist.status).toBe(201);

    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]).find(
      (e) => e.sourceModule === 'distribution',
    )!;
    expect(entry.lines).toHaveLength(2);
    const dr = entry.lines.find((l) => l.side === 'debit')!;
    const cr = entry.lines.find((l) => l.side === 'credit')!;
    expect(dr.accountCode).toBe('3300');
    expect(dr.amount).toBe('800');
    expect(cr.amount).toBe('800');
    expect(cr.accountCode).toMatch(/^31\d\d$/);

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.balanceSheet.balanced).toBe(true);
  });
});

function ahmadId(list: request.Response): number {
  return (list.body.partners as { id: number; name: string }[]).find((p) => p.name === 'Ahmad')!.id;
}

describe("owner's drawings (never an expense)", () => {
  it('posts Dr drawings / Cr cash and leaves the income statement untouched', async () => {
    const owner = await ownerCookie();
    // seed some cash first
    await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-01-01',
        description: 'seed',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1000' },
          { accountCode: '3100', side: 'credit', amount: '1000' },
        ],
      });
    const before = await request(app).get('/api/accounting/statements/income').set('Cookie', owner);
    expect(before.body.netIncome).toBe('0');

    const draw = await request(app)
      .post('/api/accounting/drawings')
      .set('Cookie', owner)
      .send({ amount: '250', date: '2026-06-15', reason: 'personal expenses', notes: 'monthly' });
    expect(draw.status).toBe(201);

    // journal shows Dr 3200 / Cr 1010
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]).find(
      (e) => e.sourceModule === 'drawings',
    )!;
    expect(entry.lines.find((l) => l.side === 'debit')!.accountCode).toBe('3200');
    expect(entry.lines.find((l) => l.side === 'credit')!.accountCode).toBe('1010');
    expect(entry.lines.find((l) => l.side === 'debit')!.amount).toBe('250');

    // NOT an expense: income statement unchanged, expense list empty
    const after = await request(app).get('/api/accounting/statements/income').set('Cookie', owner);
    expect(after.body.netIncome).toBe('0');
    expect((after.body.expenses as unknown[]).length).toBe(0);
    const expenses = await request(app).get('/api/accounting/expenses').set('Cookie', owner);
    expect((expenses.body.expenses as unknown[]).length).toBe(0);

    // equity reduced on the balance sheet; books still balance
    const bs = await request(app).get('/api/accounting/statements/balance-sheet').set('Cookie', owner);
    expect(bs.status).toBe(200);
    expect(bs.body.balanced ?? true).toBe(true);
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.balanceSheet.balanced).toBe(true);

    // financing outflow in cash flow
    const cf = await request(app).get('/api/accounting/statements/cash-flow').set('Cookie', owner);
    expect(cf.body.financing).toBe('-250');
  });
});

describe('expense management & classification', () => {
  it('runs pending → approve → paid with correct GL postings and classification', async () => {
    const owner = await ownerCookie();
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const rent = (cats.body.categories as { id: number; code: string }[]).find((c) => c.code === 'rent')!;

    const created = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({
        date: '2026-06-05',
        categoryId: rent.id,
        amount: '400',
        description: 'June office rent',
      });
    expect(created.status).toBe(201);
    const expenseId = created.body.id as number;

    // pending: no journal yet
    expect(entryCount()).toBe(0);

    // approve → Dr rent / Cr AP
    const approve = await request(app)
      .post(`/api/accounting/expenses/${expenseId}/approve`)
      .set('Cookie', owner);
    expect(approve.status).toBe(201);
    expect(entryCount()).toBe(1);
    let journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    let entry = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string }[] }[])[0];
    expect(entry.sourceModule).toBe('expense');
    expect(entry.lines.find((l) => l.side === 'debit')!.accountCode).toBe('6100');
    expect(entry.lines.find((l) => l.side === 'credit')!.accountCode).toBe('2100');

    // approving again is a no-go
    const again = await request(app)
      .post(`/api/accounting/expenses/${expenseId}/approve`)
      .set('Cookie', owner);
    expect(again.status).toBe(409);

    // pay → Dr AP / Cr cash
    const pay = await request(app).post(`/api/accounting/expenses/${expenseId}/pay`).set('Cookie', owner);
    expect(pay.status).toBe(201);
    expect(entryCount()).toBe(2);
    journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const payment = (journal.body.entries as { lines: { accountCode: string; side: string }[] }[]).find((e) =>
      e.lines.some((l) => l.side === 'credit' && l.accountCode === '1010'),
    )!;
    expect(payment.lines.find((l) => l.side === 'debit')!.accountCode).toBe('2100');

    const paid = await request(app).get(`/api/accounting/expenses/${expenseId}`).set('Cookie', owner);
    expect(paid.body.expense.status).toBe('paid');

    // operating expense lands in the income statement
    const is = await request(app).get('/api/accounting/statements/income').set('Cookie', owner);
    expect(is.body.totalExpenses).toBe('400');
    expect(is.body.netIncome).toBe('-400');

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
  });

  it('classifies capital expenses as capex (asset, investing) — not operating expense', async () => {
    const owner = await ownerCookie();
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const maintenance = (cats.body.categories as { id: number; code: string }[]).find(
      (c) => c.code === 'maintenance',
    )!;

    const created = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({
        date: '2026-06-10',
        categoryId: maintenance.id,
        amount: '200',
        kind: 'capital',
        description: 'Workbench equipment',
      });
    expect(created.status).toBe(201);

    const pay = await request(app)
      .post(`/api/accounting/expenses/${created.body.id as number}/pay`)
      .set('Cookie', owner);
    expect(pay.status).toBe(201);

    // GL: Dr 1500 Fixed Assets (not an expense account)
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const accrual = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string }[] }[]).find(
      (e) => e.lines.some((l) => l.accountCode === '1500'),
    )!;
    expect(accrual).toBeTruthy();
    expect(accrual.lines.find((l) => l.side === 'debit')!.accountCode).toBe('1500');

    // income statement must NOT include capex
    const is = await request(app).get('/api/accounting/statements/income').set('Cookie', owner);
    expect(is.body.totalExpenses).toBe('0');

    // cash flow: the payment is an investing outflow
    const cf = await request(app).get('/api/accounting/statements/cash-flow').set('Cookie', owner);
    expect(cf.body.investing).toBe('-200');
    expect(cf.body.reconciles).toBe(true);

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.balanceSheet.balanced).toBe(true);
  });

  it('rejects an expense without posting anything, and stores capped attachments', async () => {
    const owner = await ownerCookie();
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const rent = (cats.body.categories as { id: number; code: string }[]).find((c) => c.code === 'rent')!;
    const created = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({ date: '2026-06-05', categoryId: rent.id, amount: '50', description: 'snacks' });
    expect(created.status).toBe(201);
    const id = created.body.id as number;

    const reject = await request(app)
      .post(`/api/accounting/expenses/${id}/reject`)
      .set('Cookie', owner)
      .send({ reason: 'not business related' });
    expect(reject.status).toBe(200);
    expect(entryCount()).toBe(0);

    // approve after rejection is blocked
    const approve = await request(app).post(`/api/accounting/expenses/${id}/approve`).set('Cookie', owner);
    expect(approve.status).toBe(409);

    // attachments: valid data URL accepted, oversized/invalid rejected
    const ok = await request(app)
      .post(`/api/accounting/expenses/${id}/attachments`)
      .set('Cookie', owner)
      .send({ name: 'receipt.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
    expect(ok.status).toBe(201);
    expect(ok.body.count).toBe(1);

    const bad = await request(app)
      .post(`/api/accounting/expenses/${id}/attachments`)
      .set('Cookie', owner)
      .send({ name: 'x.png', dataUrl: 'http://evil.example/x.png' });
    expect(bad.status).toBe(400);

    const huge = await request(app)
      .post(`/api/accounting/expenses/${id}/attachments`)
      .set('Cookie', owner)
      .send({ name: 'big.png', dataUrl: `data:image/png;base64,${'A'.repeat(61_000)}` });
    expect(huge.status).toBe(400);
  });
});

describe('cash & bank', () => {
  async function makeBank(owner: string): Promise<number> {
    const res = await request(app)
      .post('/api/accounting/registers')
      .set('Cookie', owner)
      .send({ name: 'Azizi Bank', kind: 'bank', bankName: 'Azizi', currency: 'AFN' });
    expect(res.status).toBe(201);
    return res.body.id as number;
  }

  it('transfers between registers move money without changing total cash', async () => {
    const owner = await ownerCookie();
    // seed cash
    await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-01',
        description: 'seed',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1000' },
          { accountCode: '3100', side: 'credit', amount: '1000' },
        ],
      });
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cashId = (registers.body.registers as { id: number; name: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!.id;
    const bankId = await makeBank(owner);

    const transfer = await request(app)
      .post(`/api/accounting/registers/${cashId}/movements`)
      .set('Cookie', owner)
      .send({ kind: 'transfer', targetRegisterId: bankId, amount: '300', date: '2026-06-10' });
    expect(transfer.status).toBe(201);

    const after = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cash = (after.body.registers as { id: number; balance: string }[]).find((r) => r.id === cashId)!;
    const bank = (after.body.registers as { id: number; balance: string }[]).find((r) => r.id === bankId)!;
    expect(cash.balance).toBe('700');
    expect(bank.balance).toBe('300');
    // total unchanged
    expect(decAdd(cash.balance, bank.balance)).toBe('1000');

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.cashFlow.reconciles).toBe(true);

    // deposit + withdrawal round trip
    const dep = await request(app)
      .post(`/api/accounting/registers/${cashId}/movements`)
      .set('Cookie', owner)
      .send({ kind: 'deposit', targetRegisterId: bankId, amount: '100', date: '2026-06-11' });
    expect(dep.status).toBe(201);
    const wd = await request(app)
      .post(`/api/accounting/registers/${bankId}/movements`)
      .set('Cookie', owner)
      .send({ kind: 'withdrawal', targetRegisterId: cashId, amount: '50', date: '2026-06-12' });
    expect(wd.status).toBe(201);
    const after2 = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cash2 = (after2.body.registers as { id: number; balance: string }[]).find((r) => r.id === cashId)!;
    const bank2 = (after2.body.registers as { id: number; balance: string }[]).find((r) => r.id === bankId)!;
    expect(cash2.balance).toBe('650');
    expect(bank2.balance).toBe('350');
    expect(decAdd(cash2.balance, bank2.balance)).toBe('1000');
  });

  it('records receipts and payments against the register', async () => {
    const owner = await ownerCookie();
    await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-01',
        description: 'seed',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '500' },
          { accountCode: '3100', side: 'credit', amount: '500' },
        ],
      });
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cashId = (registers.body.registers as { id: number; name: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!.id;

    const receipt = await request(app)
      .post(`/api/accounting/registers/${cashId}/movements`)
      .set('Cookie', owner)
      .send({ kind: 'receipt', amount: '50', date: '2026-06-15', memo: 'walk-in sale' });
    expect(receipt.status).toBe(201);

    const payment = await request(app)
      .post(`/api/accounting/registers/${cashId}/movements`)
      .set('Cookie', owner)
      .send({ kind: 'payment', amount: '30', date: '2026-06-15', accountCode: '6100' });
    expect(payment.status).toBe(201);

    const after = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cash = (after.body.registers as { id: number; balance: string }[]).find((r) => r.id === cashId)!;
    expect(cash.balance).toBe('520');

    const movements = await request(app)
      .get(`/api/accounting/registers/${cashId}/movements`)
      .set('Cookie', owner);
    expect(movements.status).toBe(200);
    expect((movements.body.movements as unknown[]).length).toBeGreaterThanOrEqual(3);
  });

  it('supports daily closings with variance and locks', async () => {
    const owner = await ownerCookie();
    await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-01',
        description: 'seed',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1000' },
          { accountCode: '3100', side: 'credit', amount: '1000' },
        ],
      });
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cashId = (registers.body.registers as { id: number; name: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!.id;

    const close = await request(app)
      .post('/api/accounting/closings')
      .set('Cookie', owner)
      .send({ registerId: cashId, date: '2026-06-15', counted: '995' });
    expect(close.status).toBe(201);
    expect(close.body.computed).toBe('1000');
    expect(close.body.variance).toBe('-5');

    const lock = await request(app)
      .post(`/api/accounting/closings/${close.body.id as number}/lock`)
      .set('Cookie', owner);
    expect(lock.status).toBe(200);
    expect(lock.body.status).toBe('locked');

    const relock = await request(app)
      .post(`/api/accounting/closings/${close.body.id as number}/lock`)
      .set('Cookie', owner);
    expect(relock.status).toBe(409);

    const reclose = await request(app)
      .post('/api/accounting/closings')
      .set('Cookie', owner)
      .send({ registerId: cashId, date: '2026-06-15', counted: '1000' });
    expect(reclose.status).toBe(409);
    expect(reclose.body.error).toBe('closing_locked');
  });

  it('reconciles register balance to statement, rejecting mismatches', async () => {
    const owner = await ownerCookie();
    await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-01',
        description: 'seed',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1000' },
          { accountCode: '3100', side: 'credit', amount: '1000' },
        ],
      });
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cashId = (registers.body.registers as { id: number; name: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!.id;

    // mismatch rejected
    const bad = await request(app)
      .post('/api/accounting/reconciliation')
      .set('Cookie', owner)
      .send({ registerId: cashId, date: '2026-06-30', statementBalance: '900', items: [] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('recon_out_of_balance');

    // exact match accepted
    const good = await request(app)
      .post('/api/accounting/reconciliation')
      .set('Cookie', owner)
      .send({ registerId: cashId, date: '2026-06-30', statementBalance: '1000', items: [] });
    expect(good.status).toBe(201);
    expect(good.body.adjusted).toBe('1000');

    // outstanding deposit makes the statement tie with a future credit
    const withOutstanding = await request(app)
      .post('/api/accounting/reconciliation')
      .set('Cookie', owner)
      .send({
        registerId: cashId,
        date: '2026-06-30',
        statementBalance: '1050',
        items: [{ type: 'outstanding_deposit', description: 'deposit in transit', amount: '50' }],
      });
    expect(withOutstanding.status).toBe(201);

    const history = await request(app)
      .get(`/api/accounting/reconciliation?registerId=${cashId}`)
      .set('Cookie', owner);
    expect((history.body.reconciliations as unknown[]).length).toBe(2);
  });
});

describe('foreign-currency accounting', () => {
  it('preserves original currency, applies historical FX rates exactly', async () => {
    const owner = await ownerCookie();
    // seed AFN cash
    await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-01-01',
        description: 'seed',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '10000' },
          { accountCode: '3100', side: 'credit', amount: '10000' },
        ],
      });

    // rate required before any foreign-currency posting
    const noRate = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        description: 'USD purchase without rate',
        lines: [
          { accountCode: '1200', side: 'debit', amount: '100', currency: 'USD' },
          { accountCode: '1010', side: 'credit', amount: '7050' },
        ],
      });
    expect(noRate.status).toBe(400);
    expect(noRate.body.error).toBe('fx_rate_required');

    // functional currency rate is rejected (nothing to convert)
    const fnRate = await request(app)
      .post('/api/accounting/fx-rates')
      .set('Cookie', owner)
      .send({ currency: 'AFN', date: '2026-01-01', rate: '1' });
    expect(fnRate.status).toBe(400);
    expect(fnRate.body.error).toBe('functional_currency_rate');

    const setRate = await request(app)
      .post('/api/accounting/fx-rates')
      .set('Cookie', owner)
      .send({ currency: 'USD', date: '2026-01-01', rate: '70.50' });
    expect(setRate.status).toBe(201);

    // purchase inventory in USD, pay in AFN — exact conversion 100 × 70.50 = 7050
    const purchase = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        description: 'Laptop stock purchase',
        lines: [
          { accountCode: '1200', side: 'debit', amount: '100', currency: 'USD', fxRate: '70.50' },
          { accountCode: '1010', side: 'credit', amount: '7050' },
        ],
      });
    expect(purchase.status).toBe(201);

    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const usdLine = (journal.body.entries as { lines: { currency: string; amount: string; amountFunc: string; fxRate: string | null }[] }[])
      .flatMap((e) => e.lines)
      .find((l) => l.currency === 'USD')!;
    expect(usdLine.amount).toBe('100'); // original currency preserved
    expect(usdLine.amountFunc).toBe('7050');
    expect(usdLine.fxRate).toBe('70.50');

    const rates = await request(app).get('/api/accounting/fx-rates').set('Cookie', owner);
    expect((rates.body.rates as { currency: string; rate: string }[])[0]).toMatchObject({
      currency: 'USD',
      rate: '70.50',
    });

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.balanceSheet.balanced).toBe(true);
  });

  it('exchanges between registers in both directions, rejecting wrong target amounts', async () => {
    const owner = await ownerCookie();
    await request(app)
      .post('/api/accounting/fx-rates')
      .set('Cookie', owner)
      .send({ currency: 'USD', date: '2026-01-01', rate: '70.50' });
    const usdReg = await request(app)
      .post('/api/accounting/registers')
      .set('Cookie', owner)
      .send({ name: 'USD Box', kind: 'cash', currency: 'USD' });
    expect(usdReg.status).toBe(201);
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const afnReg = (registers.body.registers as { id: number; currency: string }[]).find(
      (r) => r.currency === 'AFN',
    )!;

    // AFN → USD: 7050 AFN buys 100 USD at 70.50 (both legs tie exactly)
    const buy = await request(app)
      .post(`/api/accounting/registers/${afnReg.id}/movements`)
      .set('Cookie', owner)
      .send({
        kind: 'exchange',
        targetRegisterId: usdReg.body.id,
        amount: '7050',
        targetAmount: '100',
        date: '2026-06-15',
      });
    expect(buy.status).toBe(201);

    // USD → AFN with a wrong AFN target is rejected (target is the functional currency)
    const wrong = await request(app)
      .post(`/api/accounting/registers/${usdReg.body.id as number}/movements`)
      .set('Cookie', owner)
      .send({
        kind: 'exchange',
        targetRegisterId: afnReg.id,
        amount: '100',
        targetAmount: '7000',
        date: '2026-06-16',
      });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('exchange_rate_mismatch');

    // correct round trip: 100 USD → 7050 AFN
    const sell = await request(app)
      .post(`/api/accounting/registers/${usdReg.body.id as number}/movements`)
      .set('Cookie', owner)
      .send({
        kind: 'exchange',
        targetRegisterId: afnReg.id,
        amount: '100',
        targetAmount: '7050',
        date: '2026-06-16',
      });
    expect(sell.status).toBe(201);

    const after = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const usd = (after.body.registers as { id: number; balance: string; currency: string }[]).find(
      (r) => r.id === (usdReg.body.id as number),
    )!;
    const afn = (after.body.registers as { id: number; balance: string }[]).find(
      (r) => r.id === afnReg.id,
    )!;
    // balances are kept in the functional currency (exact, no drift)
    expect(usd.currency).toBe('USD');
    expect(usd.balance).toBe('0');
    expect(afn.balance).toBe('0');

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.cashFlow.reconciles).toBe(true);
  });
});

describe('reversals & immutability', () => {
  it('reverses by contra entry; originals stay forever, balances net to zero', async () => {
    const owner = await ownerCookie();
    const posted = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        description: 'mistake entry',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '400' },
          { accountCode: '4100', side: 'credit', amount: '400' },
        ],
      });
    expect(posted.status).toBe(201);
    const entryId = posted.body.entryId as number;

    const reversed = await request(app)
      .post(`/api/accounting/journal/${entryId}/reverse`)
      .set('Cookie', owner)
      .send({ date: '2026-06-16', reason: 'wrong amount' });
    expect(reversed.status).toBe(201);
    expect(reversed.body.entryNo).toBe(2);

    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const original = (journal.body.entries as { id: number; status: string; reversedBy: number | null }[]).find(
      (e) => e.id === entryId,
    )!;
    expect(original.status).toBe('reversed');
    expect(original.reversedBy).toBe(reversed.body.entryId as number);
    const contra = (journal.body.entries as { id: number; reversalOf: number | null }[]).find(
      (e) => e.id === (reversed.body.entryId as number),
    )!;
    expect(contra.reversalOf).toBe(entryId);

    // both rows remain (no deletion), net balance zero
    expect((journal.body.entries as unknown[]).length).toBe(2);
    const accounts = await request(app).get('/api/accounting/accounts').set('Cookie', owner);
    const revenue = (accounts.body.accounts as { id: number; code: string }[]).find((a) => a.code === '4100')!;
    const bal = await request(app)
      .get(`/api/accounting/accounts/${revenue.id}/balance`)
      .set('Cookie', owner);
    expect(bal.body.balance).toBe('0');

    // double reversal forbidden
    const again = await request(app)
      .post(`/api/accounting/journal/${entryId}/reverse`)
      .set('Cookie', owner)
      .send({ date: '2026-06-17', reason: 'nope' });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('already_reversed');
  });

  it('database triggers block UPDATE/DELETE of posted journal rows', async () => {
    const owner = await ownerCookie();
    const posted = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-06-15',
        description: 'posted row',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '10' },
          { accountCode: '4100', side: 'credit', amount: '10' },
        ],
      });
    const entryId = posted.body.entryId as number;
    const db = getDb();

    expect(() =>
      db.prepare(`UPDATE journal_entries SET description = 'tampered' WHERE id = ?`).run(entryId),
    ).toThrow(/posted_entry_immutable/);
    expect(() => db.prepare(`DELETE FROM journal_entries WHERE id = ?`).run(entryId)).toThrow(
      /posted_entry_immutable/,
    );
    expect(() =>
      db.prepare(`UPDATE journal_lines SET amount = '0' WHERE entry_id = ?`).run(entryId),
    ).toThrow(/posted_entry_immutable/);
    expect(() => db.prepare(`DELETE FROM journal_lines WHERE entry_id = ?`).run(entryId)).toThrow(
      /posted_entry_immutable/,
    );

    // still intact
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const entry = (journal.body.entries as { id: number; description: string }[]).find(
      (e) => e.id === entryId,
    )!;
    expect(entry.description).toBe('posted row');
  });
});

describe('fiscal period closing', () => {
  it('closes periods sequentially with a closing entry, then blocks postings', async () => {
    const owner = await ownerCookie();
    // January revenue
    await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-01-10',
        description: 'January sale',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '600' },
          { accountCode: '4100', side: 'credit', amount: '600' },
        ],
      });

    // cannot close a later period first
    const outOfOrder = await request(app)
      .post('/api/accounting/periods/2026-02/close')
      .set('Cookie', owner);
    expect(outOfOrder.status).toBe(409);
    expect(outOfOrder.body.error).toBe('previous_period_not_closed');

    const closed = await request(app)
      .post('/api/accounting/periods/2026-01/close')
      .set('Cookie', owner);
    expect(closed.status).toBe(200);
    expect(closed.body.entryNo).toBe(2); // closing entry posted

    // closing entry moved revenue into retained earnings
    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const closing = (journal.body.entries as { sourceModule: string; lines: { accountCode: string; side: string; amount: string }[] }[]).find(
      (e) => e.sourceModule === 'closing',
    )!;
    expect(closing.lines.find((l) => l.side === 'debit')!.accountCode).toBe('4100');
    expect(closing.lines.find((l) => l.side === 'credit')!.accountCode).toBe('3300');
    expect(closing.lines.find((l) => l.side === 'credit')!.amount).toBe('600');

    // posting into the closed period is forbidden
    const blocked = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-01-20',
        description: 'late entry',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '1' },
          { accountCode: '4100', side: 'credit', amount: '1' },
        ],
      });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('period_closed');

    // closing twice is forbidden
    const again = await request(app)
      .post('/api/accounting/periods/2026-01/close')
      .set('Cookie', owner);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('period_closed');

    // closed period blocks expense posting too (accrual date inside closed period)
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const rent = (cats.body.categories as { id: number; code: string }[]).find((c) => c.code === 'rent')!;
    const exp = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({ date: '2026-01-15', categoryId: rent.id, amount: '10', description: 'late rent' });
    expect(exp.status).toBe(201);
    const approve = await request(app)
      .post(`/api/accounting/expenses/${exp.body.id as number}/approve`)
      .set('Cookie', owner);
    expect(approve.status).toBe(409);
    expect(approve.body.error).toBe('period_closed');

    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
  });
});

describe('statement reconciliation', () => {
  it('keeps trial balance, balance sheet and cash flow mutually consistent', async () => {
    const owner = await ownerCookie();

    // 1. opening balances
    const opening = await request(app)
      .post('/api/accounting/opening')
      .set('Cookie', owner)
      .send({
        date: '2026-01-01',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '10000' },
          { accountCode: '3100', side: 'credit', amount: '10000' },
        ],
      });
    expect(opening.status).toBe(201);

    // 2. credit sale on account (AR tagged)
    const partner = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'Baryalai', ownershipPercent: '100' });
    expect(partner.status).toBe(201);
    const partners = await request(app).get('/api/accounting/partners').set('Cookie', owner);
    const baryalaiId = (partners.body.partners as { id: number; name: string }[]).find(
      (p) => p.name === 'Baryalai',
    )!.id;
    // reuse partner id semantics: customers are tagged on AR lines directly
    void baryalaiId;
    const sale = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-02-10',
        description: 'Sale on account',
        lines: [
          { accountCode: '1100', side: 'debit', amount: '500', partyType: 'customer', partyId: 1 },
          { accountCode: '4100', side: 'credit', amount: '500' },
        ],
      });
    expect(sale.status).toBe(201);

    // 3. cash sale
    await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-03-05',
        description: 'Cash sale',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '300' },
          { accountCode: '4100', side: 'credit', amount: '300' },
        ],
      });

    // 4. customer receipt settles the AR item
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cashId = (registers.body.registers as { id: number; name: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!.id;
    const arBefore = await request(app).get('/api/accounting/statements/ar').set('Cookie', owner);
    expect(arBefore.body.total).toBe('500');
    const receipt = await request(app)
      .post(`/api/accounting/registers/${cashId}/movements`)
      .set('Cookie', owner)
      .send({ kind: 'receipt', amount: '500', date: '2026-03-10', partnerId: 1 });
    expect(receipt.status).toBe(201);
    const arAfter = await request(app).get('/api/accounting/statements/ar').set('Cookie', owner);
    expect(arAfter.body.total).toBe('0');
    expect((arAfter.body.items as unknown[]).length).toBe(0);

    // 5. supplier-tagged payable then settle it (AP open items)
    const apOpen = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-04-01',
        description: 'Supplier invoice',
        lines: [
          { accountCode: '6100', side: 'debit', amount: '200' },
          { accountCode: '2100', side: 'credit', amount: '200', partyType: 'supplier', partyId: 1 },
        ],
      });
    expect(apOpen.status).toBe(201);
    const apBefore = await request(app).get('/api/accounting/statements/ap').set('Cookie', owner);
    expect(apBefore.body.total).toBe('200');
    const paySupplier = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-04-05',
        description: 'Pay supplier',
        lines: [
          { accountCode: '2100', side: 'debit', amount: '200', partyType: 'supplier', partyId: 1 },
          { accountCode: '1010', side: 'credit', amount: '200' },
        ],
      });
    expect(paySupplier.status).toBe(201);
    const apAfter = await request(app).get('/api/accounting/statements/ap').set('Cookie', owner);
    expect(apAfter.body.total).toBe('0');

    // 6. expense (approve + pay)
    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const salaries = (cats.body.categories as { id: number; code: string }[]).find(
      (c) => c.code === 'salaries',
    )!;
    const exp = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({ date: '2026-05-01', categoryId: salaries.id, amount: '400', description: 'May salaries' });
    expect(exp.status).toBe(201);
    const pay = await request(app)
      .post(`/api/accounting/expenses/${exp.body.id as number}/pay`)
      .set('Cookie', owner);
    expect(pay.status).toBe(201);

    // 7. drawings
    const draw = await request(app)
      .post('/api/accounting/drawings')
      .set('Cookie', owner)
      .send({ amount: '250', date: '2026-05-20', reason: 'personal' });
    expect(draw.status).toBe(201);

    // 8. capital contribution
    const partners2 = await request(app).get('/api/accounting/partners').set('Cookie', owner);
    const contrib = await request(app)
      .post('/api/accounting/capital/contribution')
      .set('Cookie', owner)
      .send({
        partnerId: (partners2.body.partners as { id: number }[])[0].id,
        amount: '2000',
        date: '2026-05-25',
      });
    expect(contrib.status).toBe(201);

    // final reconciliation: all three statements must agree
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.status).toBe(200);
    expect(recon.body.trialBalance.balanced).toBe(true);
    expect(recon.body.trialBalance.totalDebit).toBe(recon.body.trialBalance.totalCredit);
    expect(recon.body.balanceSheet.balanced).toBe(true);
    expect(recon.body.balanceSheet.totalAssets).toBe(recon.body.balanceSheet.totalLiabEquity);
    expect(recon.body.cashFlow.reconciles).toBe(true);
    expect(decAdd(recon.body.cashFlow.opening, recon.body.cashFlow.netChange)).toBe(
      recon.body.cashFlow.closing,
    );

    // income statement: revenue 800 − expenses 600 = 200
    const is = await request(app).get('/api/accounting/statements/income').set('Cookie', owner);
    expect(is.body.totalRevenue).toBe('800');
    expect(is.body.totalExpenses).toBe('600');
    expect(is.body.netIncome).toBe('200');

    // balance sheet identity: assets = liabilities + equity + current result
    const bs = await request(app).get('/api/accounting/statements/balance-sheet').set('Cookie', owner);
    expect(bs.body.totalAssets).toBe(bs.body.totalLiabEquity);
    expect(bs.body.currentResult).toBe('200');
  });
});

describe('atomic rollback', () => {
  it('rolls back the whole expense payment when the payment leg fails', async () => {
    const owner = await ownerCookie();
    // close January so a January payment date is invalid
    const closed = await request(app)
      .post('/api/accounting/periods/2026-01/close')
      .set('Cookie', owner);
    expect(closed.status).toBe(200);

    const cats = await request(app).get('/api/accounting/expense-categories').set('Cookie', owner);
    const rent = (cats.body.categories as { id: number; code: string }[]).find((c) => c.code === 'rent')!;
    const exp = await request(app)
      .post('/api/accounting/expenses')
      .set('Cookie', owner)
      .send({ date: '2026-06-15', categoryId: rent.id, amount: '300', description: 'June rent' });
    expect(exp.status).toBe(201);
    const before = entryCount();

    // payment date falls in the closed period → accrual (already written inside the
    // transaction) must be rolled back together with the failed payment leg.
    const pay = await request(app)
      .post(`/api/accounting/expenses/${exp.body.id as number}/pay`)
      .set('Cookie', owner)
      .send({ paymentDate: '2026-01-20' });
    expect(pay.status).toBe(409);
    expect(pay.body.error).toBe('period_closed');

    expect(entryCount()).toBe(before); // no partial entries
    const status = await request(app).get(`/api/accounting/expenses/${exp.body.id as number}`).set('Cookie', owner);
    expect(status.body.expense.status).toBe('pending'); // approval rolled back too

    // and the books still balance
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.body.trialBalance.balanced).toBe(true);
  });
});

describe('unauthorized financial access', () => {
  it('requires authentication', async () => {
    const res = await request(app).get('/api/accounting/accounts');
    expect(res.status).toBe(401);
  });

  it('forbids staff and platform admins (owner/manager only)', async () => {
    const staff = await staffCookie();
    expect((await request(app).get('/api/accounting/accounts').set('Cookie', staff)).status).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/accounting/journal')
          .set('Cookie', staff)
          .send({
            date: '2026-06-15',
            description: 'x',
            lines: [
              { accountCode: '1010', side: 'debit', amount: '1' },
              { accountCode: '4100', side: 'credit', amount: '1' },
            ],
          })
      ).status,
    ).toBe(403);

    const admin = await adminCookie();
    expect((await request(app).get('/api/accounting/accounts').set('Cookie', admin)).status).toBe(403);

    // manager is allowed
    const manager = await managerCookie();
    expect((await request(app).get('/api/accounting/accounts').set('Cookie', manager)).status).toBe(200);
  });

  it('isolates tenants: no cross-tenant reads, reversals or numbering', async () => {
    const owner1 = await ownerCookie();
    const mine = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner1)
      .send({
        date: '2026-06-15',
        description: 't1 entry',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '100' },
          { accountCode: '4100', side: 'credit', amount: '100' },
        ],
      });
    expect(mine.status).toBe(201);
    expect(mine.body.entryNo).toBe(1);

    const owner2 = await owner2Cookie();
    // sees only their own journal (empty)
    const theirJournal = await request(app).get('/api/accounting/journal').set('Cookie', owner2);
    expect(theirJournal.status).toBe(200);
    expect((theirJournal.body.entries as unknown[]).length).toBe(0);

    // their own numbering starts at 1 (per-tenant)
    const theirs = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner2)
      .send({
        date: '2026-06-15',
        description: 't2 entry',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '50' },
          { accountCode: '4100', side: 'credit', amount: '50' },
        ],
      });
    expect(theirs.status).toBe(201);
    expect(theirs.body.entryNo).toBe(1);

    // cannot reverse tenant 1's entry
    const cross = await request(app)
      .post(`/api/accounting/journal/${mine.body.entryId as number}/reverse`)
      .set('Cookie', owner2)
      .send({ date: '2026-06-16', reason: 'cross' });
    expect(cross.status).toBe(404);
    expect(cross.body.error).toBe('entry_not_found');

    // tenant 1's entry untouched
    const journal1 = await request(app).get('/api/accounting/journal').set('Cookie', owner1);
    expect((journal1.body.entries as { status: string }[])[0].status).toBe('posted');
  });

  it('enforces module gating: disabled → 403, unavailable → 503, per-module isolation', async () => {
    const owner = await ownerCookie();
    expect((await request(app).get('/api/accounting/accounts').set('Cookie', owner)).status).toBe(200);
    expect((await request(app).get('/api/accounting/registers').set('Cookie', owner)).status).toBe(200);

    // disable cash_bank at tenant scope → cash endpoints 403, accounting still fine
    const admin = await adminCookie();
    const disableCash = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId: 1, moduleCode: 'cash_bank', scope: 'tenant', enabled: false });
    expect(disableCash.status).toBe(200);
    const cashBlocked = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    expect(cashBlocked.status).toBe(403);
    expect(cashBlocked.body.error).toBe('module_disabled');
    expect((await request(app).get('/api/accounting/accounts').set('Cookie', owner)).status).toBe(200);

    // disable accounting entirely → accounting endpoints 403
    const disableAcc = await request(app)
      .put('/api/office4/modules/grants')
      .set('Cookie', admin)
      .send({ tenantId: 1, moduleCode: 'accounting', scope: 'tenant', enabled: false });
    expect(disableAcc.status).toBe(200);
    const accBlocked = await request(app).get('/api/accounting/accounts').set('Cookie', owner);
    expect(accBlocked.status).toBe(403);
    expect(accBlocked.body.error).toBe('module_disabled');

    // make accounting unavailable (not yet shipped scenario) → 503
    const db = getDb();
    db.prepare(`UPDATE modules SET availability = 'unavailable' WHERE code = 'accounting'`).run();
    const unavail = await request(app).get('/api/accounting/accounts').set('Cookie', owner);
    expect(unavail.status).toBe(503);
    expect(unavail.body.error).toBe('module_unavailable');
    expect(unavail.body.module).toBe('accounting');
  });
});

describe('audit regressions (Phase 3 audit)', () => {
  it('reversed journal entries stay immutable — trigger blocks UPDATE on reversed rows', async () => {
    const owner = await ownerCookie();
    const posted = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-09-10',
        description: 'to be reversed',
        lines: [
          { accountCode: '1010', side: 'debit', amount: '40' },
          { accountCode: '4100', side: 'credit', amount: '40' },
        ],
      });
    expect(posted.status).toBe(201);
    const entryId = posted.body.entryId as number;
    const reversed = await request(app)
      .post(`/api/accounting/journal/${entryId}/reverse`)
      .set('Cookie', owner)
      .send({ date: '2026-09-11', reason: 'audit check' });
    expect(reversed.status).toBe(201);

    const db = getDb();
    // the REVERSED original must be as immutable as a posted one
    expect(() =>
      db.prepare(`UPDATE journal_entries SET description = 'tampered' WHERE id = ?`).run(entryId),
    ).toThrow(/posted_entry_immutable/);
    // and it must be impossible to flip it back to posted (un-reverse)
    expect(() =>
      db.prepare(`UPDATE journal_entries SET status = 'posted' WHERE id = ?`).run(entryId),
    ).toThrow(/posted_entry_immutable/);
    // the contra entry (posted) is already covered by the posted guard
    expect(() =>
      db.prepare(`UPDATE journal_entries SET description = 'tampered' WHERE id = ?`).run(
        reversed.body.entryId as number,
      ),
    ).toThrow(/posted_entry_immutable/);

    const journal = await request(app).get('/api/accounting/journal').set('Cookie', owner);
    const original = (journal.body.entries as { id: number; description: string; status: string }[]).find(
      (e) => e.id === entryId,
    )!;
    expect(original.status).toBe('reversed');
    expect(original.description).toBe('to be reversed');
  });

  it('refuses to deactivate an account that has journal activity', async () => {
    const owner = await ownerCookie();
    const created = await request(app)
      .post('/api/accounting/accounts')
      .set('Cookie', owner)
      .send({ code: '6150', name: 'Audit Expense', type: 'expense' });
    expect(created.status).toBe(201);
    const accountId = created.body.id as number;

    const posted = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-09-12',
        description: 'uses the custom account',
        lines: [
          { accountCode: '6150', side: 'debit', amount: '100' },
          { accountCode: '1010', side: 'credit', amount: '100' },
        ],
      });
    expect(posted.status).toBe(201);

    // an account with a balance can never be archived — statements depend on it
    const toggle = await request(app)
      .post(`/api/accounting/accounts/${accountId}/toggle`)
      .set('Cookie', owner);
    expect(toggle.status).toBe(403);
    expect(toggle.body.error).toBe('account_in_use');

    // books still reconcile afterwards
    const recon = await request(app).get('/api/accounting/statement-reconciliation').set('Cookie', owner);
    expect(recon.status).toBe(200);
    expect(recon.body.trialBalance.balanced).toBe(true);

    // an unused account still toggles fine
    const fresh = await request(app)
      .post('/api/accounting/accounts')
      .set('Cookie', owner)
      .send({ code: '6160', name: 'Unused Expense', type: 'expense' });
    const freshToggle = await request(app)
      .post(`/api/accounting/accounts/${(fresh.body.id as number)}/toggle`)
      .set('Cookie', owner);
    expect(freshToggle.status).toBe(200);
    expect(freshToggle.body.active).toBe(false);
  });

  it('rejects an invalid journal side instead of silently coercing it to debit', async () => {
    const owner = await ownerCookie();
    const res = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-09-13',
        description: 'typo in side',
        lines: [
          { accountCode: '1010', side: 'credit', amount: '100' },
          { accountCode: '4100', side: 'banana', amount: '100' },
        ],
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_side');
  });

  it('reversing one invoice does not close another open item (AR FIFO)', async () => {
    const owner = await ownerCookie();
    const partner = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'Kabul Customer', ownershipPercent: '0' });
    expect(partner.status).toBe(201);
    const partyId = partner.body.id as number;

    const saleA = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-09-14',
        description: 'Sale A',
        lines: [
          { accountCode: '1100', side: 'debit', amount: '1000', partyType: 'customer', partyId },
          { accountCode: '4100', side: 'credit', amount: '1000' },
        ],
      });
    expect(saleA.status).toBe(201);
    const saleB = await request(app)
      .post('/api/accounting/journal')
      .set('Cookie', owner)
      .send({
        date: '2026-09-15',
        description: 'Sale B',
        lines: [
          { accountCode: '1100', side: 'debit', amount: '500', partyType: 'customer', partyId },
          { accountCode: '4100', side: 'credit', amount: '500' },
        ],
      });
    expect(saleB.status).toBe(201);

    // void Sale A — Sale B must remain fully open
    const reversed = await request(app)
      .post(`/api/accounting/journal/${saleA.body.entryId as number}/reverse`)
      .set('Cookie', owner)
      .send({ date: '2026-09-16', reason: 'voided invoice' });
    expect(reversed.status).toBe(201);

    const ar = await request(app).get('/api/accounting/statements/ar').set('Cookie', owner);
    expect(ar.status).toBe(200);
    expect(ar.body.total).toBe('500');
    const items = ar.body.items as { description: string; openAmount: string }[];
    expect(items).toHaveLength(1);
    expect(items[0]!.description).toBe('Sale B');
    expect(items[0]!.openAmount).toBe('500');
  });

  it('rejects duplicate partner and register names with 409, not 500', async () => {
    const owner = await ownerCookie();
    const first = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'Dup Partner', ownershipPercent: '0' });
    expect(first.status).toBe(201);
    const dupPartner = await request(app)
      .post('/api/accounting/partners')
      .set('Cookie', owner)
      .send({ name: 'Dup Partner', ownershipPercent: '0' });
    expect(dupPartner.status).toBe(409);
    expect(dupPartner.body.error).toBe('name_taken');

    const reg1 = await request(app)
      .post('/api/accounting/registers')
      .set('Cookie', owner)
      .send({ name: 'Dup Register', kind: 'cash' });
    expect(reg1.status).toBe(201);
    const reg2 = await request(app)
      .post('/api/accounting/registers')
      .set('Cookie', owner)
      .send({ name: 'Dup Register', kind: 'cash' });
    expect(reg2.status).toBe(409);
    expect(reg2.body.error).toBe('name_taken');
  });

  it('accepts zero counted balances and zero statement balances', async () => {
    const owner = await ownerCookie();
    const registers = await request(app).get('/api/accounting/registers').set('Cookie', owner);
    const cashId = (registers.body.registers as { id: number; name: string }[]).find(
      (r) => r.name === 'Cash on Hand',
    )!.id;

    // an empty cash box is a legitimate count
    const close = await request(app)
      .post('/api/accounting/closings')
      .set('Cookie', owner)
      .send({ registerId: cashId, date: '2026-09-17', counted: '0' });
    expect(close.status).toBe(201);
    expect(close.body.variance).toBe('0');

    // a zero bank statement against a zero ledger balances exactly
    const bank = await request(app)
      .post('/api/accounting/registers')
      .set('Cookie', owner)
      .send({ name: 'Zero Bank', kind: 'bank', bankName: 'Azizi' });
    expect(bank.status).toBe(201);
    const recon = await request(app)
      .post('/api/accounting/reconciliation')
      .set('Cookie', owner)
      .send({
        registerId: bank.body.id as number,
        date: '2026-09-17',
        statementBalance: '0',
        items: [],
      });
    expect(recon.status).toBe(201);
    expect(recon.body.adjusted).toBe('0');
  });
});
