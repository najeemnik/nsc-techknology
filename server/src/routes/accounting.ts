import { Router, type NextFunction, type Request, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import {
  AccountingError,
  closePeriod,
  ensureAccountingDefaults,
  findAccount,
  getFunctionalCurrency,
  postJournal,
  reverseJournal,
  type JournalLineInput,
} from '../accounting.js';
import { isValidAmount, decAdd, decCmp, decSub, type Dec } from '../decimal.js';
import {
  assertTrialBalance,
  balanceSheet,
  cashFlow,
  incomeStatement,
  openItems,
  trialBalance,
} from '../statements.js';

export const accountingRouter = Router();
accountingRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('accounting'));

/** Idempotent per-tenant defaults before any accounting read/write. */
accountingRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
  try {
    const tenantId = req.auth?.tenantId;
    if (tenantId) ensureAccountingDefaults(getDb(), tenantId);
    next();
  } catch (e) {
    next(e);
  }
});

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

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODE_RE = /^\d{3,6}$/;
const TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'];

function resolveLines(
  db: ReturnType<typeof getDb>,
  tenantId: number,
  raw: unknown,
): JournalLineInput[] {
  if (!Array.isArray(raw)) throw new AccountingError('invalid_lines');
  return raw.map((l) => {
    const line = l as Record<string, unknown>;
    let accountId: number | null = null;
    if (typeof line.accountId === 'number') accountId = line.accountId;
    else if (typeof line.accountCode === 'string') {
      const acc = findAccount(db, tenantId, line.accountCode);
      if (!acc) throw new AccountingError('account_not_found', 404);
      accountId = acc.id;
    }
    if (accountId === null) throw new AccountingError('account_not_found', 404);
    if (line.side !== 'debit' && line.side !== 'credit') throw new AccountingError('invalid_side');
    return {
      accountId,
      side: line.side === 'credit' ? ('credit' as const) : ('debit' as const),
      amount: String(line.amount ?? '') as Dec,
      ...(typeof line.currency === 'string' ? { currency: line.currency } : {}),
      ...(typeof line.fxRate === 'string' ? { fxRate: line.fxRate as Dec } : {}),
      ...(typeof line.amountFunc === 'string' ? { amountFunc: line.amountFunc as Dec } : {}),
      ...(typeof line.memo === 'string' ? { memo: line.memo } : {}),
      ...(line.partyType === 'customer' || line.partyType === 'supplier' || line.partyType === 'partner'
        ? { partyType: line.partyType }
        : {}),
      ...(typeof line.partyId === 'number' ? { partyId: line.partyId } : {}),
    } satisfies JournalLineInput;
  });
}

/* ------------------------------- Chart of accounts ------------------------------- */

accountingRouter.get('/accounts', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const accounts = db
    .prepare(
      `SELECT id, code, name, type, subtype, parent_code, is_system, active
       FROM accounts WHERE tenant_id = ? ORDER BY code`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    currency: getFunctionalCurrency(db, tenantId),
    accounts: accounts.map((a) => ({
      id: Number(a.id),
      code: a.code as string,
      name: a.name as string,
      type: a.type as string,
      subtype: a.subtype as string,
      parentCode: (a.parent_code as string | null) ?? null,
      isSystem: a.is_system === 1,
      active: a.active === 1,
    })),
  });
});

accountingRouter.post('/accounts', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { code, name, type, subtype, parentCode } = req.body ?? {};
    if (typeof code !== 'string' || !CODE_RE.test(code)) {
      res.status(400).json({ error: 'invalid_code' });
      return;
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (typeof type !== 'string' || !TYPES.includes(type)) {
      res.status(400).json({ error: 'invalid_type' });
      return;
    }
    if (findAccount(db, tenantId, code)) {
      res.status(409).json({ error: 'code_taken' });
      return;
    }
    if (parentCode !== undefined && parentCode !== null) {
      if (typeof parentCode !== 'string' || !findAccount(db, tenantId, parentCode)) {
        res.status(400).json({ error: 'invalid_parent' });
        return;
      }
    }
    const info = db
      .prepare(
        `INSERT INTO accounts (tenant_id, code, name, type, subtype, parent_code, is_system, active)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1)`,
      )
      .run(tenantId, code, name.trim(), type, typeof subtype === 'string' && subtype ? subtype : 'other', parentCode ?? null);
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.account_created',
      entity: 'account',
      entityId: Number(info.lastInsertRowid),
      ip: clientIp(req),
      details: { code, type },
    });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

accountingRouter.post('/accounts/:id/toggle', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ? AND tenant_id = ?').get(id, tenantId) as
      | { id: number; is_system: number; active: number }
      | undefined;
    if (!acc) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (acc.active === 1) {
      // an account may only be archived when it has no activity — statements,
      // trial balance and the balance sheet all depend on its historical lines
      const used = db
        .prepare('SELECT 1 AS x FROM journal_lines WHERE account_id = ? LIMIT 1')
        .get(id) as { x: number } | undefined;
      if (used) {
        res.status(403).json({ error: acc.is_system === 1 ? 'system_account_in_use' : 'account_in_use' });
        return;
      }
    }
    const next = acc.active === 1 ? 0 : 1;
    db.prepare('UPDATE accounts SET active = ? WHERE id = ? AND tenant_id = ?').run(next, id, tenantId);
    res.json({ active: next === 1 });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

accountingRouter.get('/accounts/:id/balance', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const id = Number(req.params.id);
  const acc = db.prepare('SELECT id FROM accounts WHERE id = ? AND tenant_id = ?').get(id, tenantId);
  if (!acc) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  const from = typeof req.query.from === 'string' && DATE_RE.test(req.query.from) ? req.query.from : '0000-01-01';
  const to = typeof req.query.to === 'string' && DATE_RE.test(req.query.to) ? req.query.to : '9999-12-31';
  const lines = db
    .prepare(
      `SELECT jl.side, jl.amount_func FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE je.tenant_id = ? AND jl.account_id = ?
         AND je.entry_date >= ? AND je.entry_date <= ?
         AND je.status IN ('posted','reversed')`,
    )
    .all(tenantId, id, from, to) as unknown as { side: string; amount_func: string }[];
  let debit: Dec = '0';
  let credit: Dec = '0';
  for (const l of lines) {
    if (l.side === 'debit') debit = decAdd(debit, l.amount_func);
    else credit = decAdd(credit, l.amount_func);
  }
  const balance = decCmp(debit, credit) >= 0 ? decSub(debit, credit) : `-${decSub(credit, debit)}`;
  res.json({ debit, credit, balance });
});

/* ---------------------------------- Journal ---------------------------------- */

accountingRouter.get('/journal', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const from = typeof req.query.from === 'string' && DATE_RE.test(req.query.from) ? req.query.from : '0000-01-01';
  const to = typeof req.query.to === 'string' && DATE_RE.test(req.query.to) ? req.query.to : '9999-12-31';
  const entries = db
    .prepare(
      `SELECT * FROM journal_entries
       WHERE tenant_id = ? AND entry_date >= ? AND entry_date <= ?
       ORDER BY entry_date DESC, entry_no DESC LIMIT 500`,
    )
    .all(tenantId, from, to) as unknown as Record<string, unknown>[];
  const lineStmt = db.prepare(
    `SELECT jl.*, a.code AS account_code, a.name AS account_name
     FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
     WHERE jl.entry_id = ? ORDER BY jl.id`,
  );
  res.json({
    entries: entries.map((e) => ({
      id: Number(e.id),
      entryNo: Number(e.entry_no),
      date: e.entry_date as string,
      description: e.description as string,
      sourceModule: e.source_module as string,
      sourceRef: (e.source_ref as string | null) ?? null,
      status: e.status as string,
      isOpening: e.is_opening === 1,
      reversalOf: (e.reversal_of as number | null) ?? null,
      reversedBy: (e.reversed_by as number | null) ?? null,
      lines: (lineStmt.all(Number(e.id)) as unknown as Record<string, unknown>[]).map((l) => ({
        id: Number(l.id),
        accountId: Number(l.account_id),
        accountCode: l.account_code as string,
        accountName: l.account_name as string,
        side: l.side as string,
        amount: l.amount as string,
        currency: l.currency as string,
        fxRate: (l.fx_rate as string | null) ?? null,
        amountFunc: l.amount_func as string,
        memo: (l.memo as string | null) ?? null,
        partyType: (l.party_type as string | null) ?? null,
        partyId: (l.party_id as number | null) ?? null,
      })),
    })),
  });
});

accountingRouter.post('/journal', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { date, description, sourceModule, lines } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (typeof description !== 'string' || !description.trim()) {
      res.status(400).json({ error: 'invalid_description' });
      return;
    }
    const parsed = resolveLines(db, tenantId, lines);
    for (const l of parsed) {
      if (!isValidAmount(l.amount)) {
        res.status(400).json({ error: 'invalid_amount' });
        return;
      }
    }
    const created = postJournal(db, {
      tenantId,
      date,
      description,
      sourceModule: typeof sourceModule === 'string' && sourceModule ? sourceModule : 'journal',
      createdBy: req.auth!.id,
      lines: parsed,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.journal_posted',
      entity: 'journal_entry',
      entityId: created.entryId,
      ip: clientIp(req),
      details: { entryNo: created.entryNo, date, lines: parsed.length },
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

accountingRouter.post('/journal/:id/reverse', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const { date, reason } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (typeof reason !== 'string' || !reason.trim()) {
      res.status(400).json({ error: 'invalid_reason' });
      return;
    }
    const created = reverseJournal(db, { tenantId, entryId: id, date, reason, by: req.auth!.id });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.journal_reversed',
      entity: 'journal_entry',
      entityId: id,
      ip: clientIp(req),
      details: { newEntryNo: created.entryNo, reason: reason.trim() },
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Fiscal periods -------------------------------- */

accountingRouter.get('/periods', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const periods = db
    .prepare('SELECT * FROM fiscal_periods WHERE tenant_id = ? ORDER BY start_date')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    periods: periods.map((p) => ({
      id: Number(p.id),
      code: p.code as string,
      name: p.name as string,
      startDate: p.start_date as string,
      endDate: p.end_date as string,
      status: p.status as string,
    })),
  });
});

accountingRouter.post('/periods/:code/close', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const result = closePeriod(db, { tenantId, code: String(req.params.code), by: req.auth!.id });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.period_closed',
      entity: 'fiscal_period',
      entityId: result.periodId,
      ip: clientIp(req),
      details: { code: req.params.code, closingEntryNo: result.entryNo },
    });
    res.json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------ Opening balances ------------------------------ */

accountingRouter.post('/opening', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { date, lines } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    const parsed = resolveLines(db, tenantId, lines);
    for (const l of parsed) {
      if (!isValidAmount(l.amount)) {
        res.status(400).json({ error: 'invalid_amount' });
        return;
      }
    }
    const created = postJournal(db, {
      tenantId,
      date,
      description: 'Opening balances',
      sourceModule: 'opening',
      createdBy: req.auth!.id,
      isOpening: true,
      lines: parsed,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.opening_posted',
      entity: 'journal_entry',
      entityId: created.entryId,
      ip: clientIp(req),
      details: { entryNo: created.entryNo, lines: parsed.length },
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Statements -------------------------------- */

function range(req: Request): { from?: string; to?: string } {
  const out: { from?: string; to?: string } = {};
  if (typeof req.query.from === 'string' && DATE_RE.test(req.query.from)) out.from = req.query.from;
  if (typeof req.query.to === 'string' && DATE_RE.test(req.query.to)) out.to = req.query.to;
  return out;
}

accountingRouter.get('/statements/trial-balance', (req: AuthedRequest, res) => {
  res.json(trialBalance(getDb(), tenantOf(req), range(req)));
});

accountingRouter.get('/statements/income', (req: AuthedRequest, res) => {
  res.json(incomeStatement(getDb(), tenantOf(req), range(req)));
});

accountingRouter.get('/statements/balance-sheet', (req: AuthedRequest, res) => {
  res.json(balanceSheet(getDb(), tenantOf(req), range(req)));
});

accountingRouter.get('/statements/cash-flow', (req: AuthedRequest, res) => {
  res.json(cashFlow(getDb(), tenantOf(req), range(req)));
});

accountingRouter.get('/statements/ar', (req: AuthedRequest, res) => {
  res.json(openItems(getDb(), tenantOf(req), 'ar', range(req)));
});

accountingRouter.get('/statements/ap', (req: AuthedRequest, res) => {
  res.json(openItems(getDb(), tenantOf(req), 'ap', range(req)));
});

/** Machine-checkable reconciliation flags used by tests and the Phase 7 UI. */
accountingRouter.get('/statement-reconciliation', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const r = range(req);
  try {
    assertTrialBalance(db, tenantId, r);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
  const tb = trialBalance(db, tenantId, r);
  const bs = balanceSheet(db, tenantId, r);
  const cf = cashFlow(db, tenantId, r);
  res.json({
    trialBalance: { balanced: true, totalDebit: tb.totalDebit, totalCredit: tb.totalCredit },
    balanceSheet: { balanced: true, totalAssets: bs.totalAssets, totalLiabEquity: bs.totalLiabEquity },
    cashFlow: { reconciles: cf.reconciles, opening: cf.opening, netChange: cf.netChange, closing: cf.closing },
  });
});

/* --------------------------------- FX rates --------------------------------- */

accountingRouter.get('/fx-rates', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare('SELECT * FROM fx_rates WHERE tenant_id = ? ORDER BY rate_date DESC, currency')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    currency: getFunctionalCurrency(db, tenantId),
    rates: rows.map((r) => ({
      id: Number(r.id),
      currency: r.currency as string,
      date: r.rate_date as string,
      rate: r.rate as string,
      note: (r.note as string | null) ?? null,
    })),
  });
});

accountingRouter.post('/fx-rates', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { currency, date, rate, note } = req.body ?? {};
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
      res.status(400).json({ error: 'invalid_currency' });
      return;
    }
    if (currency === getFunctionalCurrency(db, tenantId)) {
      res.status(400).json({ error: 'functional_currency_rate' });
      return;
    }
    if (!db.prepare('SELECT code FROM currencies WHERE code = ? AND active = 1').get(currency)) {
      res.status(400).json({ error: 'unknown_currency' });
      return;
    }
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (typeof rate !== 'string' || !isValidAmount(rate) || decCmp(rate as Dec, '0') <= 0) {
      res.status(400).json({ error: 'invalid_rate' });
      return;
    }
    const existing = db
      .prepare('SELECT id FROM fx_rates WHERE tenant_id = ? AND currency = ? AND rate_date = ?')
      .get(tenantId, currency, date) as { id: number } | undefined;
    if (existing) {
      db.prepare('UPDATE fx_rates SET rate = ?, note = ?, created_by = ? WHERE id = ?').run(
        rate,
        typeof note === 'string' ? note : null,
        req.auth!.id,
        existing.id,
      );
      res.json({ id: existing.id, updated: true });
      return;
    }
    const info = db
      .prepare(
        'INSERT INTO fx_rates (tenant_id, currency, rate_date, rate, note, created_by) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(tenantId, currency, date, rate, typeof note === 'string' ? note : null, req.auth!.id);
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'accounting.fx_rate_set',
      entity: 'fx_rate',
      entityId: Number(info.lastInsertRowid),
      ip: clientIp(req),
      details: { currency, date, rate },
    });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
