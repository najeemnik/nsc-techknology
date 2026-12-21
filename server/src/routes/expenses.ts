import { Router, type NextFunction, type Response } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import {
  AccountingError,
  defaultCashRegister,
  ensureAccountingDefaults,
  findAccount,
  postJournal,
} from '../accounting.js';
import { decCmp, isValidAmount, type Dec } from '../decimal.js';

export const expensesRouter = Router();
expensesRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('expenses'));

expensesRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
  try {
    const tenantId = req.auth?.tenantId;
    if (tenantId) ensureAccountingDefaults(getDb(), tenantId);
    next();
  } catch (e) {
    next(e);
  }
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = ['operating', 'capital', 'inventory'];
const STATUSES = ['pending', 'approved', 'paid', 'rejected'];
const INTERVALS = ['none', 'weekly', 'monthly', 'quarterly', 'yearly'];
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_CHARS = 60_000; // keep well under the 64kb express.json body cap
const DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

function fail(res: Response, e: unknown): boolean {
  if (e instanceof AccountingError) {
    res.status(e.status).json({ error: e.message });
    return true;
  }
  return false;
}

function tenantOf(req: AuthedRequest): number {
  const t = req.auth!.tenantId;
  if (t === null) throw new AccountingError('forbidden', 403);
  return t;
}

interface ExpenseRow {
  id: number;
  tenant_id: number;
  date: string;
  category_id: number;
  account_id: number | null;
  register_id: number | null;
  amount: string;
  currency: string;
  description: string;
  kind: string;
  status: string;
  due_date: string | null;
  recurring_interval: string;
  notes: string | null;
  attachments: string | null;
}

function getExpense(db: ReturnType<typeof getDb>, tenantId: number, id: unknown): ExpenseRow {
  const row = db
    .prepare('SELECT * FROM expenses WHERE id = ? AND tenant_id = ?')
    .get(Number(id), tenantId) as unknown as ExpenseRow | undefined;
  if (!row) throw new AccountingError('expense_not_found', 404);
  return row;
}

function expenseAccountFor(db: ReturnType<typeof getDb>, tenantId: number, exp: ExpenseRow) {
  if (exp.kind === 'capital') return findAccount(db, tenantId, '1500');
  if (exp.kind === 'inventory') return findAccount(db, tenantId, '1200');
  const cat = db
    .prepare('SELECT account_code FROM expense_categories WHERE id = ? AND tenant_id = ?')
    .get(exp.category_id, tenantId) as { account_code: string } | undefined;
  if (!cat) throw new AccountingError('category_not_found', 404);
  return findAccount(db, tenantId, cat.account_code);
}

function registerOf(db: ReturnType<typeof getDb>, tenantId: number, exp: ExpenseRow) {
  if (exp.register_id !== null) {
    const r = db
      .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
      .get(exp.register_id, tenantId) as { id: number; account_id: number; currency: string } | undefined;
    if (!r) throw new AccountingError('register_not_found', 404);
    return r;
  }
  return defaultCashRegister(db, tenantId);
}

/* ----------------------------- Expense categories ----------------------------- */

expensesRouter.get('/expense-categories', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare('SELECT * FROM expense_categories WHERE tenant_id = ? ORDER BY code')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    categories: rows.map((c) => ({
      id: Number(c.id),
      code: c.code as string,
      name: c.name as string,
      accountCode: c.account_code as string,
      kind: (c.kind as string) ?? 'operating',
      recurringInterval: c.recurring_interval as string,
      active: c.active === 1,
    })),
  });
});

expensesRouter.post('/expense-categories', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { code, name, accountCode, kind, recurringInterval } = req.body ?? {};
    if (typeof code !== 'string' || !/^[a-z0-9_-]{2,40}$/.test(code)) {
      res.status(400).json({ error: 'invalid_code' });
      return;
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 80) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (typeof accountCode !== 'string' || !findAccount(db, tenantId, accountCode)) {
      res.status(400).json({ error: 'invalid_account' });
      return;
    }
    if (kind !== undefined && !KINDS.includes(kind)) {
      res.status(400).json({ error: 'invalid_kind' });
      return;
    }
    if (recurringInterval !== undefined && !INTERVALS.includes(recurringInterval)) {
      res.status(400).json({ error: 'invalid_interval' });
      return;
    }
    const dup = db
      .prepare('SELECT id FROM expense_categories WHERE tenant_id = ? AND code = ?')
      .get(tenantId, code);
    if (dup) {
      res.status(409).json({ error: 'code_taken' });
      return;
    }
    const info = db
      .prepare(
        `INSERT INTO expense_categories (tenant_id, code, name, account_code, kind, recurring_interval, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        code,
        name.trim(),
        accountCode,
        kind ?? 'operating',
        recurringInterval ?? 'none',
        req.auth!.id,
      );
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.category_created',
      entity: 'expense_category',
      entityId: Number(info.lastInsertRowid),
      ip: clientIp(req),
      details: { code, accountCode },
    });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

expensesRouter.patch('/expense-categories/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const cat = db
      .prepare('SELECT * FROM expense_categories WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as Record<string, unknown> | undefined;
    if (!cat) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const { name, accountCode, active, kind, recurringInterval } = req.body ?? {};
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.length > 80) {
        res.status(400).json({ error: 'invalid_name' });
        return;
      }
      db.prepare('UPDATE expense_categories SET name = ? WHERE id = ? AND tenant_id = ?').run(name.trim(), id, tenantId);
    }
    if (accountCode !== undefined) {
      if (typeof accountCode !== 'string' || !findAccount(db, tenantId, accountCode)) {
        res.status(400).json({ error: 'invalid_account' });
        return;
      }
      db.prepare('UPDATE expense_categories SET account_code = ? WHERE id = ? AND tenant_id = ?').run(
        accountCode,
        id,
        tenantId,
      );
    }
    if (kind !== undefined) {
      if (!KINDS.includes(kind)) {
        res.status(400).json({ error: 'invalid_kind' });
        return;
      }
      db.prepare('UPDATE expense_categories SET kind = ? WHERE id = ? AND tenant_id = ?').run(kind, id, tenantId);
    }
    if (recurringInterval !== undefined) {
      if (!INTERVALS.includes(recurringInterval)) {
        res.status(400).json({ error: 'invalid_interval' });
        return;
      }
      db.prepare('UPDATE expense_categories SET recurring_interval = ? WHERE id = ? AND tenant_id = ?').run(
        recurringInterval,
        id,
        tenantId,
      );
    }
    if (active !== undefined) {
      if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'invalid_active' });
        return;
      }
      db.prepare('UPDATE expense_categories SET active = ? WHERE id = ? AND tenant_id = ?').run(
        active ? 1 : 0,
        id,
        tenantId,
      );
    }
    res.json({ id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* --------------------------------- Expenses --------------------------------- */

function serializeExpense(row: ExpenseRow, full: boolean) {
  let attachments: unknown[] = [];
  try {
    attachments = row.attachments ? (JSON.parse(row.attachments) as unknown[]) : [];
  } catch {
    attachments = [];
  }
  return {
    id: row.id,
    date: row.date,
    categoryId: row.category_id,
    accountId: row.account_id,
    registerId: row.register_id,
    amount: row.amount,
    currency: row.currency,
    description: row.description,
    kind: row.kind,
    status: row.status,
    dueDate: row.due_date,
    recurringInterval: row.recurring_interval,
    notes: row.notes,
    attachments: full
      ? attachments
      : (attachments as { name: string; dataUrl?: string }[]).map((a) => ({
          name: a.name,
          size: typeof a.dataUrl === 'string' ? a.dataUrl.length : 0,
        })),
  };
}

expensesRouter.get('/expenses', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const status = typeof req.query.status === 'string' && STATUSES.includes(req.query.status) ? req.query.status : null;
  const from = typeof req.query.from === 'string' && DATE_RE.test(req.query.from) ? req.query.from : '0000-01-01';
  const to = typeof req.query.to === 'string' && DATE_RE.test(req.query.to) ? req.query.to : '9999-12-31';
  const rows = db
    .prepare(
      `SELECT * FROM expenses WHERE tenant_id = ?
         AND (? IS NULL OR status = ?)
         AND date >= ? AND date <= ?
       ORDER BY date DESC, id DESC LIMIT 500`,
    )
    .all(tenantId, status, status, from, to) as unknown as ExpenseRow[];
  res.json({ expenses: rows.map((r) => serializeExpense(r, false)) });
});

expensesRouter.get('/expenses/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const exp = getExpense(db, tenantId, req.params.id);
  res.json({ expense: serializeExpense(exp, true) });
});

/**
 * Create a pending expense (single source for the HTTP route and the PWA
 * sync queue). Throws AccountingError with the same codes the route returns.
 */
export function createExpense(
  db: ReturnType<typeof getDb>,
  tenantId: number,
  userId: number,
  body: Record<string, unknown>,
  ip?: string | null,
): number {
  const { date, categoryId, amount, currency, registerId, description, kind, dueDate, recurringInterval, notes } =
    body ?? {};
  if (typeof date !== 'string' || !DATE_RE.test(date)) throw new AccountingError('invalid_date', 400);
  const cat = db
    .prepare('SELECT * FROM expense_categories WHERE id = ? AND tenant_id = ? AND active = 1')
    .get(Number(categoryId), tenantId) as Record<string, unknown> | undefined;
  if (!cat) throw new AccountingError('invalid_category', 400);
  if (typeof amount !== 'string' || !isValidAmount(amount) || decCmp(amount as Dec, '0') <= 0) {
    throw new AccountingError('invalid_amount', 400);
  }
  if (kind !== undefined && !KINDS.includes(kind as string)) throw new AccountingError('invalid_kind', 400);
  if (typeof description !== 'string' || !description.trim() || description.length > 300) {
    throw new AccountingError('invalid_description', 400);
  }
  if (dueDate !== undefined && dueDate !== null && (typeof dueDate !== 'string' || !DATE_RE.test(dueDate))) {
    throw new AccountingError('invalid_due_date', 400);
  }
  if (recurringInterval !== undefined && !INTERVALS.includes(recurringInterval as string)) {
    throw new AccountingError('invalid_interval', 400);
  }
  const reg =
    registerId !== undefined && registerId !== null
      ? (db
          .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
          .get(Number(registerId), tenantId) as { id: number; account_id: number; currency: string } | undefined)
      : defaultCashRegister(db, tenantId);
  if (!reg) throw new AccountingError('invalid_register', 400);
  const cur = currency === undefined || currency === null ? reg.currency : (currency as string);
  if (cur !== reg.currency) throw new AccountingError('currency_mismatch', 400);
  const info = db
    .prepare(
      `INSERT INTO expenses (tenant_id, date, category_id, register_id, amount, currency, description, kind,
                            due_date, recurring_interval, notes, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      tenantId,
      date,
      Number(cat.id),
      reg.id,
      amount,
      cur,
      (description as string).trim(),
      (kind as string) ?? 'operating',
      (dueDate as string | null) ?? null,
      (recurringInterval as string) ?? (cat.recurring_interval as string),
      typeof notes === 'string' && notes.trim() ? notes.trim() : null,
      userId,
    );
  const id = Number(info.lastInsertRowid);
  audit(db, {
    tenantId,
    userId,
    action: 'accounting.expense_created',
    entity: 'expense',
    entityId: id,
    ip: ip ?? null,
    details: { amount, categoryId: Number(cat.id), kind: (kind as string) ?? 'operating' },
  });
  return id;
}

expensesRouter.post('/expenses', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const id = createExpense(db, tenantOf(req), req.auth!.id, req.body ?? {}, clientIp(req));
    res.status(201).json({ id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/** pending → approved: accrue Dr expense/capex/inventory, Cr AP (2100). */
expensesRouter.post('/expenses/:id/approve', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const exp = getExpense(db, tenantId, req.params.id);
    if (exp.status !== 'pending') {
      res.status(409).json({ error: 'invalid_status' });
      return;
    }
    const account = expenseAccountFor(db, tenantId, exp);
    if (!account) throw new AccountingError('account_not_found', 404);
    const ap = findAccount(db, tenantId, '2100');
    if (!ap) throw new AccountingError('account_not_found', 404);
    const created = postJournal(db, {
      tenantId,
      date: exp.date,
      description: `Expense approval — ${exp.description}`,
      sourceModule: exp.kind === 'capital' ? 'capex' : 'expense',
      createdBy: req.auth!.id,
      lines: [
        { accountId: account.id, side: 'debit', amount: exp.amount as Dec, currency: exp.currency },
        { accountId: ap.id, side: 'credit', amount: exp.amount as Dec, currency: exp.currency },
      ],
    });
    db.prepare(`UPDATE expenses SET status = 'approved', approved_by = ?, approved_at = ? WHERE id = ?`).run(
      req.auth!.id,
      new Date().toISOString(),
      exp.id,
    );
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.expense_approved',
      entity: 'expense',
      entityId: exp.id,
      ip: clientIp(req),
      details: { entryNo: created.entryNo },
    });
    res.status(201).json({ id: exp.id, entry: created });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/** approved (or pending — auto-approves first) → paid: Dr AP, Cr cash/bank register. */
expensesRouter.post('/expenses/:id/pay', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const exp = getExpense(db, tenantId, req.params.id);
    if (exp.status === 'paid') {
      res.status(409).json({ error: 'already_paid' });
      return;
    }
    if (exp.status === 'rejected') {
      res.status(409).json({ error: 'invalid_status' });
      return;
    }
    const { paymentDate } = req.body ?? {};
    const payDate =
      paymentDate === undefined || paymentDate === null
        ? exp.date
        : typeof paymentDate === 'string' && DATE_RE.test(paymentDate)
          ? paymentDate
          : null;
    if (payDate === null) {
      res.status(400).json({ error: 'invalid_payment_date' });
      return;
    }
    const ap = findAccount(db, tenantId, '2100');
    if (!ap) throw new AccountingError('account_not_found', 404);
    const reg = registerOf(db, tenantId, exp);

    const result = withTransaction((c) => {
      let entries: { entryId: number; entryNo: number }[] = [];
      if (exp.status === 'pending') {
        const account = expenseAccountFor(c, tenantId, exp);
        if (!account) throw new AccountingError('account_not_found', 404);
        const accrual = postJournal(c, {
          tenantId,
          date: exp.date,
          description: `Expense approval — ${exp.description}`,
          sourceModule: exp.kind === 'capital' ? 'capex' : 'expense',
          createdBy: req.auth!.id,
          lines: [
            { accountId: account.id, side: 'debit', amount: exp.amount as Dec, currency: exp.currency },
            { accountId: ap.id, side: 'credit', amount: exp.amount as Dec, currency: exp.currency },
          ],
        });
        c.prepare(`UPDATE expenses SET status = 'approved', approved_by = ?, approved_at = ? WHERE id = ?`).run(
          req.auth!.id,
          new Date().toISOString(),
          exp.id,
        );
        entries.push(accrual);
      }
      const payment = postJournal(c, {
        tenantId,
        date: payDate,
        description: `Expense payment — ${exp.description}`,
        sourceModule: exp.kind === 'capital' ? 'capex' : 'expense',
        createdBy: req.auth!.id,
        lines: [
          { accountId: ap.id, side: 'debit', amount: exp.amount as Dec, currency: exp.currency },
          { accountId: reg.account_id, side: 'credit', amount: exp.amount as Dec, currency: exp.currency },
        ],
      });
      c.prepare(`UPDATE expenses SET status = 'paid', paid_at = ? WHERE id = ?`).run(
        new Date().toISOString(),
        exp.id,
      );
      entries.push(payment);
      return entries;
    });

    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.expense_paid',
      entity: 'expense',
      entityId: exp.id,
      ip: clientIp(req),
      details: { amount: exp.amount, entries: result.map((e) => e.entryNo) },
    });
    res.status(201).json({ id: exp.id, entries: result });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

expensesRouter.post('/expenses/:id/reject', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const exp = getExpense(db, tenantId, req.params.id);
    if (exp.status !== 'pending') {
      res.status(409).json({ error: 'invalid_status' });
      return;
    }
    const { reason } = req.body ?? {};
    if (typeof reason !== 'string' || !reason.trim()) {
      res.status(400).json({ error: 'invalid_reason' });
      return;
    }
    db.prepare(`UPDATE expenses SET status = 'rejected', rejection_reason = ? WHERE id = ?`).run(
      reason.trim(),
      exp.id,
    );
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.expense_rejected',
      entity: 'expense',
      entityId: exp.id,
      ip: clientIp(req),
      details: { reason: reason.trim() },
    });
    res.json({ id: exp.id, status: 'rejected' });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Attachments -------------------------------- */

expensesRouter.post('/expenses/:id/attachments', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const exp = getExpense(db, tenantId, req.params.id);
    const { name, dataUrl } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 100) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (typeof dataUrl !== 'string' || dataUrl.length > MAX_ATTACHMENT_CHARS || !DATA_URL_RE.test(dataUrl)) {
      res.status(400).json({ error: 'invalid_attachment' });
      return;
    }
    let attachments: { name: string; dataUrl: string }[] = [];
    try {
      attachments = exp.attachments ? (JSON.parse(exp.attachments) as { name: string; dataUrl: string }[]) : [];
    } catch {
      attachments = [];
    }
    if (attachments.length >= MAX_ATTACHMENTS) {
      res.status(409).json({ error: 'too_many_attachments' });
      return;
    }
    attachments.push({ name: name.trim(), dataUrl });
    db.prepare('UPDATE expenses SET attachments = ? WHERE id = ? AND tenant_id = ?').run(
      JSON.stringify(attachments),
      exp.id,
      tenantId,
    );
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.expense_attachment',
      entity: 'expense',
      entityId: exp.id,
      ip: clientIp(req),
      details: { name: name.trim(), size: dataUrl.length },
    });
    res.status(201).json({ id: exp.id, count: attachments.length });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
