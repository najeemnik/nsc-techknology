import { getDb, withTransaction, type Db } from './db.js';
import { decAdd, decCmp, decIsZero, decMul, decSub, isValidAmount, type Dec } from './decimal.js';
import { getGeneral } from './settings.js';

/** Centralized double-entry accounting engine reused by every future module. */

export class AccountingError extends Error {
  status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.status = status;
  }
}

export interface JournalLineInput {
  accountId: number;
  side: 'debit' | 'credit';
  amount: Dec;
  currency?: string;
  fxRate?: Dec;
  /**
   * Exact functional-currency value. Normally derived as amount×fxRate;
   * may be supplied explicitly for currency-exchange legs where both sides
   * must tie to the exact same functional amount (balance is still enforced).
   */
  amountFunc?: Dec;
  memo?: string;
  partyType?: 'customer' | 'supplier' | 'partner' | 'shop';
  partyId?: number;
}

export interface PostJournalInput {
  tenantId: number;
  date: string; // YYYY-MM-DD
  description: string;
  sourceModule: string;
  sourceRef?: string;
  lines: JournalLineInput[];
  createdBy: number;
  isOpening?: boolean;
  /** Set on reversal entries: the original entry being reversed. */
  reversalOf?: number;
}

export const SYSTEM_ACCOUNTS: { code: string; name: string; type: string; subtype: string }[] = [
  { code: '1010', name: 'Cash on Hand', type: 'asset', subtype: 'cash' },
  { code: '1100', name: 'Accounts Receivable', type: 'asset', subtype: 'ar' },
  { code: '1150', name: 'Supplier Advances', type: 'asset', subtype: 'advances' },
  { code: '1170', name: 'Inter-store Receivables', type: 'asset', subtype: 'inter_ar' },
  { code: '1200', name: 'Inventory', type: 'asset', subtype: 'inventory' },
  { code: '1500', name: 'Fixed Assets', type: 'asset', subtype: 'fixed' },
  { code: '1510', name: 'Employee Advances', type: 'asset', subtype: 'advances' },
  { code: '2100', name: 'Accounts Payable', type: 'liability', subtype: 'ap' },
  { code: '2150', name: 'Customer Advances', type: 'liability', subtype: 'advances' },
  { code: '2170', name: 'Inter-store Payables', type: 'liability', subtype: 'inter_ap' },
  { code: '2180', name: 'Salaries Payable', type: 'liability', subtype: 'payroll' },
  { code: '2190', name: 'Employee Withholdings Payable', type: 'liability', subtype: 'payroll' },
  { code: '3100', name: 'Owner Capital', type: 'equity', subtype: 'capital' },
  { code: '3200', name: "Owner's Drawings", type: 'equity', subtype: 'drawings' },
  { code: '3300', name: 'Retained Earnings', type: 'equity', subtype: 'retained' },
  { code: '4100', name: 'Sales Revenue', type: 'revenue', subtype: 'sales' },
  { code: '4200', name: 'Service Revenue', type: 'revenue', subtype: 'service' },
  { code: '4900', name: 'Other Income', type: 'revenue', subtype: 'other' },
  { code: '5100', name: 'Cost of Goods Sold', type: 'expense', subtype: 'cogs' },
  { code: '6100', name: 'Rent Expense', type: 'expense', subtype: 'rent' },
  { code: '6200', name: 'Salaries Expense', type: 'expense', subtype: 'salaries' },
  { code: '6300', name: 'Electricity Expense', type: 'expense', subtype: 'electricity' },
  { code: '6400', name: 'Internet Expense', type: 'expense', subtype: 'internet' },
  { code: '6500', name: 'Transportation Expense', type: 'expense', subtype: 'transportation' },
  { code: '6600', name: 'Marketing Expense', type: 'expense', subtype: 'marketing' },
  { code: '6700', name: 'Maintenance Expense', type: 'expense', subtype: 'maintenance' },
  { code: '6900', name: 'Other Expense', type: 'expense', subtype: 'other' },
];

const DEFAULT_CATEGORIES: { code: string; name: string; account: string; interval: string }[] = [
  { code: 'rent', name: 'Rent', account: '6100', interval: 'monthly' },
  { code: 'salaries', name: 'Salaries', account: '6200', interval: 'monthly' },
  { code: 'electricity', name: 'Electricity', account: '6300', interval: 'monthly' },
  { code: 'internet', name: 'Internet', account: '6400', interval: 'monthly' },
  { code: 'transportation', name: 'Transportation', account: '6500', interval: 'none' },
  { code: 'marketing', name: 'Marketing', account: '6600', interval: 'none' },
  { code: 'maintenance', name: 'Maintenance', account: '6700', interval: 'none' },
  { code: 'other', name: 'Other', account: '6900', interval: 'none' },
];

export function getFunctionalCurrency(db: Db, tenantId: number): string {
  void tenantId;
  return getGeneral(db).currency || 'AFN';
}

export function findAccount(db: Db, tenantId: number, code: string) {
  return db.prepare('SELECT * FROM accounts WHERE tenant_id = ? AND code = ?').get(tenantId, code) as
    | { id: number; code: string; type: string; subtype: string; name: string }
    | undefined;
}

function monthEnd(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month, 0)); // day 0 of next month
  return d.toISOString().slice(0, 10);
}

/** Fiscal-year start (YYYY-MM-DD) for the fiscal year containing `date`. */
export function fiscalYearStartFor(tenantDate: string, fiscalStart: string): string {
  const [mm, dd] = fiscalStart.split('-');
  const year = Number(tenantDate.slice(0, 4));
  const candidate = `${year}-${mm}-${dd}`;
  return tenantDate >= candidate ? candidate : `${year - 1}-${mm}-${dd}`;
}

/** Ensure 12 monthly open periods exist for the fiscal year containing `date`. */
export function ensurePeriods(db: Db, tenantId: number, date: string): void {
  const fiscalStart = getGeneral(db).fiscalYearStart || '01-01';
  const fyStart = fiscalYearStartFor(date, fiscalStart);
  const startYear = Number(fyStart.slice(0, 4));
  const startMonth = Number(fyStart.slice(5, 7));
  const startDay = fyStart.slice(8, 10);
  for (let i = 0; i < 12; i++) {
    const mIndex = startMonth + i;
    const year = startYear + Math.floor((mIndex - 1) / 12);
    const month = ((mIndex - 1) % 12) + 1;
    const mm = String(month).padStart(2, '0');
    const start = `${year}-${mm}-${startDay}`;
    // period end = day before next period start (handles non-month-aligned FY)
    const nextMIndex = startMonth + i + 1;
    const nextYear = startYear + Math.floor((nextMIndex - 1) / 12);
    const nextMonth = ((nextMIndex - 1) % 12) + 1;
    const nextStart = `${nextYear}-${String(nextMonth).padStart(2, '0')}-${startDay}`;
    const end = new Date(Date.parse(nextStart + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
    void monthEnd;
    db.prepare(
      `INSERT OR IGNORE INTO fiscal_periods (tenant_id, code, name, start_date, end_date)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(tenantId, `${year}-${mm}`, `${year}-${mm}`, start, end);
  }
}

export function requireOpenPeriod(db: Db, tenantId: number, date: string): { id: number; start_date: string; end_date: string } {
  ensurePeriods(db, tenantId, date);
  const period = db
    .prepare(
      `SELECT id, start_date, end_date, status FROM fiscal_periods
       WHERE tenant_id = ? AND start_date <= ? AND end_date >= ?`,
    )
    .get(tenantId, date, date) as { id: number; start_date: string; end_date: string; status: string } | undefined;
  if (!period) throw new AccountingError('period_not_found', 404);
  if (period.status !== 'open') throw new AccountingError('period_closed', 409);
  return period;
}

function resolveFx(
  db: Db,
  tenantId: number,
  currency: string,
  functional: string,
  date: string,
  explicit?: Dec,
): { rate: Dec | null; amountFunc: Dec } | never {
  if (currency === functional) return { rate: null, amountFunc: '' }; // caller sets amountFunc = amount
  if (explicit !== undefined) {
    if (!isValidAmount(explicit)) throw new AccountingError('invalid_fx_rate');
    return { rate: explicit, amountFunc: '' };
  }
  const row = db
    .prepare(
      `SELECT rate FROM fx_rates WHERE tenant_id = ? AND currency = ? AND rate_date <= ?
       ORDER BY rate_date DESC LIMIT 1`,
    )
    .get(tenantId, currency, date) as { rate: string } | undefined;
  if (!row) throw new AccountingError('fx_rate_required');
  if (!isValidAmount(row.rate)) throw new AccountingError('invalid_fx_rate');
  return { rate: row.rate, amountFunc: '' };
}

/** Post a balanced journal entry atomically. Throws AccountingError on any violation. */
export function postJournal(db: Db, input: PostJournalInput): { entryId: number; entryNo: number } {
  const { tenantId, date, description, lines, createdBy } = input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AccountingError('invalid_date');
  if (!description.trim() || description.length > 500) throw new AccountingError('invalid_description');
  if (!Array.isArray(lines) || lines.length < 2) throw new AccountingError('min_two_lines');
  if (input.isOpening) {
    // opening balances are a one-shot setup: nothing may exist yet, not even another opening
    const existing = db
      .prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE tenant_id = ?`)
      .get(tenantId) as { n: number };
    if (existing.n > 0) throw new AccountingError('opening_only_first', 409);
  }

  const functional = getFunctionalCurrency(db, tenantId);
  const prepared: {
    accountId: number;
    side: string;
    amount: Dec;
    currency: string;
    fxRate: Dec | null;
    amountFunc: Dec;
    memo: string | null;
    partyType: string | null;
    partyId: number | null;
  }[] = [];
  let sumD: Dec = '0';
  let sumC: Dec = '0';

  for (const line of lines) {
    if (!isValidAmount(line.amount)) throw new AccountingError('invalid_amount');
    if (line.side !== 'debit' && line.side !== 'credit') throw new AccountingError('invalid_side');
    const account = db
      .prepare('SELECT id, active FROM accounts WHERE id = ? AND tenant_id = ?')
      .get(line.accountId, tenantId) as { id: number; active: number } | undefined;
    if (!account) throw new AccountingError('account_not_found', 404);
    if (account.active !== 1) throw new AccountingError('account_inactive');
    const currency = line.currency ?? functional;
    const cur = db.prepare('SELECT active FROM currencies WHERE code = ?').get(currency) as
      | { active: number }
      | undefined;
    if (!cur || cur.active !== 1) throw new AccountingError('invalid_currency');
    let amountFunc: Dec;
    let rate: Dec | null = null;
    if (currency === functional) {
      amountFunc = line.amount; // functional legs are always exact as given
    } else {
      const fx = resolveFx(db, tenantId, currency, functional, date, line.fxRate);
      rate = fx.rate;
      if (line.amountFunc !== undefined) {
        if (!isValidAmount(line.amountFunc)) throw new AccountingError('invalid_amount');
        amountFunc = line.amountFunc;
      } else {
        amountFunc = decMul(line.amount, rate!);
      }
    }
    prepared.push({
      accountId: line.accountId,
      side: line.side,
      amount: line.amount,
      currency,
      fxRate: rate,
      amountFunc,
      memo: line.memo ?? null,
      partyType: line.partyType ?? null,
      partyId: line.partyId ?? null,
    });
    if (line.side === 'debit') sumD = decAdd(sumD, amountFunc);
    else sumC = decAdd(sumC, amountFunc);
  }

  if (decCmp(sumD, sumC) !== 0) {
    throw new AccountingError(`unbalanced:${sumD}:${sumC}`, 422);
  }

  const period = requireOpenPeriod(db, tenantId, date);

  return withTransaction((c) => {
    const max = c
      .prepare('SELECT COALESCE(MAX(entry_no), 0) AS n FROM journal_entries WHERE tenant_id = ?')
      .get(tenantId) as { n: number };
    const entryNo = max.n + 1;
    const info = c
      .prepare(
        `INSERT INTO journal_entries
           (tenant_id, entry_no, entry_date, period_id, description, source_module, source_ref,
            status, is_opening, reversal_of, posted_by, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        entryNo,
        date,
        period.id,
        description.trim(),
        input.sourceModule,
        input.sourceRef ?? null,
        input.isOpening ? 1 : 0,
        input.reversalOf ?? null,
        createdBy,
        createdBy,
      );
    const entryId = Number(info.lastInsertRowid);
    const insertLine = c.prepare(
      `INSERT INTO journal_lines (entry_id, account_id, side, amount, currency, fx_rate, amount_func, memo, party_type, party_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const l of prepared) {
      insertLine.run(
        entryId,
        l.accountId,
        l.side,
        l.amount,
        l.currency,
        l.fxRate,
        l.amountFunc,
        l.memo,
        l.partyType,
        l.partyId,
      );
    }
    return { entryId, entryNo };
  });
}

/** Authorized reversal: creates a swapping entry; originals stay immutable forever. */
export function reverseJournal(
  db: Db,
  input: { tenantId: number; entryId: number; date: string; reason: string; by: number },
): { entryId: number; entryNo: number } {
  const entry = db
    .prepare('SELECT * FROM journal_entries WHERE id = ? AND tenant_id = ?')
    .get(input.entryId, input.tenantId) as Record<string, unknown> | undefined;
  if (!entry) throw new AccountingError('entry_not_found', 404);
  if (entry.status === 'reversed') throw new AccountingError('already_reversed', 409);
  if (!input.reason.trim()) throw new AccountingError('invalid_reason');
  const lines = db
    .prepare('SELECT * FROM journal_lines WHERE entry_id = ?')
    .all(input.entryId) as Record<string, unknown>[];

  return withTransaction((c) => {
    const created = postJournal(c, {
      tenantId: input.tenantId,
      date: input.date,
      description: `Reversal of #${entry.entry_no}: ${input.reason.trim()}`,
      sourceModule: 'reversal',
      sourceRef: String(input.entryId),
      reversalOf: input.entryId,
      createdBy: input.by,
      lines: lines.map((l) => ({
        accountId: Number(l.account_id),
        side: l.side === 'debit' ? ('credit' as const) : ('debit' as const),
        amount: l.amount as Dec,
        currency: l.currency as string,
        fxRate: (l.fx_rate as string | null) ?? undefined,
        memo: (l.memo as string | null) ?? undefined,
        partyType: (l.party_type as 'customer' | 'supplier' | 'partner' | null) ?? undefined,
        partyId: (l.party_id as number | null) ?? undefined,
      })),
    });
    c.prepare(
      `UPDATE journal_entries SET status = 'reversed', reversed_by = ? WHERE id = ? AND status = 'posted'`,
    ).run(created.entryId, input.entryId);
    return created;
  });
}

/** Historical FX rate vs functional currency on/before `date` (null when functional). */
export function lookupFx(db: Db, tenantId: number, currency: string, date: string): Dec | null {
  const functional = getFunctionalCurrency(db, tenantId);
  if (currency === functional) return null;
  const row = db
    .prepare(
      `SELECT rate FROM fx_rates WHERE tenant_id = ? AND currency = ? AND rate_date <= ?
       ORDER BY rate_date DESC LIMIT 1`,
    )
    .get(tenantId, currency, date) as { rate: string } | undefined;
  if (!row) throw new AccountingError('fx_rate_required');
  return row.rate;
}

/** The tenant's default cash register (created by ensureAccountingDefaults). */
export function defaultCashRegister(db: Db, tenantId: number): { id: number; account_id: number; currency: string } {
  const reg = db
    .prepare(
      `SELECT r.id, r.account_id, r.currency FROM registers r
       JOIN accounts a ON a.id = r.account_id
       WHERE r.tenant_id = ? AND r.kind = 'cash'
       ORDER BY r.id LIMIT 1`,
    )
    .get(tenantId) as { id: number; account_id: number; currency: string } | undefined;
  if (!reg) throw new AccountingError('register_not_found', 404);
  return reg;
}

/**
 * Idempotent per-tenant defaults: system chart of accounts, default cash
 * register, seed expense categories, current fiscal periods.
 */
export function ensureAccountingDefaults(db: Db, tenantId: number): void {
  const exists = db.prepare('SELECT 1 AS x FROM accounts WHERE tenant_id = ? LIMIT 1').get(tenantId);
  if (exists) return;
  const currency = getFunctionalCurrency(db, tenantId);
  withTransaction((c) => {
    const insertAccount = c.prepare(
      `INSERT OR IGNORE INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
       VALUES (?, ?, ?, ?, ?, 1, 1)`,
    );
    for (const a of SYSTEM_ACCOUNTS) insertAccount.run(tenantId, a.code, a.name, a.type, a.subtype);
    const cash = findAccount(c, tenantId, '1010');
    if (cash) {
      c.prepare(
        `INSERT OR IGNORE INTO registers (tenant_id, account_id, kind, name, currency, created_by)
         VALUES (?, ?, 'cash', 'Cash on Hand', ?, NULL)`,
      ).run(tenantId, cash.id, currency);
    }
    const insertCat = c.prepare(
      `INSERT OR IGNORE INTO expense_categories (tenant_id, code, name, account_code, recurring_interval)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const cat of DEFAULT_CATEGORIES) insertCat.run(tenantId, cat.code, cat.name, cat.account, cat.interval);
    const today = new Date().toISOString().slice(0, 10);
    ensurePeriods(c, tenantId, today);
  });
}

/**
 * Close a fiscal period: post the closing entry moving P&L activity into
 * Retained Earnings (3300), then lock the period. Sequential — each period
 * may only be closed in order. No row is ever deleted.
 */
export function closePeriod(
  db: Db,
  input: { tenantId: number; code: string; by: number },
): { periodId: number; entryNo: number | null } {
  const period = db
    .prepare('SELECT * FROM fiscal_periods WHERE tenant_id = ? AND code = ?')
    .get(input.tenantId, input.code) as
    | { id: number; start_date: string; end_date: string; status: string }
    | undefined;
  if (!period) throw new AccountingError('period_not_found', 404);
  if (period.status !== 'open') throw new AccountingError('period_closed', 409);
  // sequential locking: all earlier periods must be closed
  const earlier = db
    .prepare(
      `SELECT COUNT(*) AS n FROM fiscal_periods
       WHERE tenant_id = ? AND start_date < ? AND status <> 'closed'`,
    )
    .get(input.tenantId, period.start_date) as { n: number };
  if (earlier.n > 0) throw new AccountingError('previous_period_not_closed', 409);

  const from = period.start_date as string;
  const to = period.end_date as string;
  // net P&L activity per account for this period (exact decimals)
  const pnl = db
    .prepare(
      `SELECT a.id, a.type,
              COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'debit'  THEN jl.amount_func END), '') AS dvals,
              COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'credit' THEN jl.amount_func END), '') AS cvals
       FROM accounts a
       JOIN journal_lines jl ON jl.account_id = a.id
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE a.tenant_id = ? AND a.active = 1 AND a.type IN ('revenue','expense')
         AND je.status IN ('posted','reversed')
         AND je.entry_date >= ? AND je.entry_date <= ?
       GROUP BY a.id`,
    )
    .all(input.tenantId, from, to) as { id: number; type: string; dvals: string; cvals: string }[];

  const splitSum = (s: string): Dec => {
    let acc: Dec = '0';
    for (const v of s.split(',').filter(Boolean)) acc = decAdd(acc, v);
    return acc;
  };
  const lines: JournalLineInput[] = [];
  let totalRevenue: Dec = '0';
  let totalExpense: Dec = '0';
  for (const a of pnl) {
    const d = splitSum(a.dvals);
    const c = splitSum(a.cvals);
    if (a.type === 'revenue') {
      const net = decSub(c, d); // credit − debit
      if (decCmp(net, '0') > 0) {
        lines.push({ accountId: a.id, side: 'debit', amount: net });
        totalRevenue = decAdd(totalRevenue, net);
      } else if (decCmp(net, '0') < 0) {
        lines.push({ accountId: a.id, side: 'credit', amount: decSub(d, c) });
        totalExpense = decAdd(totalExpense, decSub(d, c));
      }
    } else {
      const net = decSub(d, c); // debit − credit
      if (decCmp(net, '0') > 0) {
        lines.push({ accountId: a.id, side: 'credit', amount: net });
        totalExpense = decAdd(totalExpense, net);
      } else if (decCmp(net, '0') < 0) {
        lines.push({ accountId: a.id, side: 'debit', amount: decSub(c, d) });
        totalRevenue = decAdd(totalRevenue, decSub(c, d));
      }
    }
  }
  if (lines.length === 0) {
    db.prepare(`UPDATE fiscal_periods SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?`).run(
      input.by,
      new Date().toISOString(),
      period.id,
    );
    return { periodId: period.id, entryNo: null };
  }
  const re = findAccount(db, input.tenantId, '3300');
  if (!re) throw new AccountingError('account_not_found', 404);
  const diff = decSub(totalRevenue, totalExpense);
  if (decCmp(diff, '0') > 0) lines.push({ accountId: re.id, side: 'credit', amount: diff });
  else if (decCmp(diff, '0') < 0) lines.push({ accountId: re.id, side: 'debit', amount: decSub(totalExpense, totalRevenue) });

  return withTransaction((c) => {
    const created = postJournal(c, {
      tenantId: input.tenantId,
      date: to,
      description: `Period closing ${input.code}`,
      sourceModule: 'closing',
      createdBy: input.by,
      lines,
    });
    c.prepare(`UPDATE fiscal_periods SET status = 'closed', closed_by = ?, closed_at = ? WHERE id = ?`).run(
      input.by,
      new Date().toISOString(),
      period.id,
    );
    return { periodId: period.id, entryNo: created.entryNo };
  });
}
