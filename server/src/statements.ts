import { type Db } from './db.js';
import { decAdd, decCmp, decSub, isValidDec, type Dec } from './decimal.js';
import { AccountingError, getFunctionalCurrency } from './accounting.js';

/**
 * Financial statement CALCULATION SERVICES (pure data; UI arrives in Phase 7).
 * All figures are exact decimal strings computed from amount_func in the
 * functional currency; no floating-point arithmetic anywhere in this module.
 */

interface StatementOptions {
  from?: string;
  to?: string;
}

function rows<T = Record<string, unknown>>(db: Db, sql: string, params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as unknown as T[];
}

/** Exact sum over any valid decimal strings — negatives and zero included. */
function sumOf(values: string[]): Dec {
  let acc: Dec = '0';
  for (const v of values) if (isValidDec(v)) acc = decAdd(acc, v);
  return acc;
}

/** --- Trial balance --- */
export function trialBalance(db: Db, tenantId: number, opts: StatementOptions = {}) {
  const from = opts.from ?? '0000-01-01';
  const to = opts.to ?? '9999-12-31';
  const accounts = rows<{
    id: number;
    code: string;
    name: string;
    type: string;
    subtype: string;
    is_system: number;
  }>(
    db,
    'SELECT id, code, name, type, subtype, is_system FROM accounts WHERE tenant_id = ? AND active = 1 ORDER BY code',
    [tenantId],
  );
  const lines = rows<{ account_id: number; side: string; amount_func: string }>(
    db,
    `SELECT jl.account_id, jl.side, jl.amount_func
     FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id
     WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
       AND je.entry_date >= ? AND je.entry_date <= ?`,
    [tenantId, from, to],
  );
  const debits = new Map<number, Dec>();
  const credits = new Map<number, Dec>();
  for (const l of lines) {
    const map = l.side === 'debit' ? debits : credits;
    map.set(l.account_id, decAdd(map.get(l.account_id) ?? '0', l.amount_func));
  }
  const items = accounts.map((a) => {
    const d = debits.get(a.id) ?? '0';
    const c = credits.get(a.id) ?? '0';
    return { code: a.code, name: a.name, type: a.type, debit: d, credit: c };
  });
  const totalDebit = sumOf(items.map((i) => i.debit));
  const totalCredit = sumOf(items.map((i) => i.credit));
  return { from, to, currency: getFunctionalCurrency(db, tenantId), items, totalDebit, totalCredit };
}

function accountTypeBalance(
  db: Db,
  tenantId: number,
  types: string[],
  range: { from?: string; to?: string },
): Dec {
  const from = range.from ?? '0000-01-01';
  const to = range.to ?? '9999-12-31';
  const dvals = rows<{ v: string }>(
    db,
    `SELECT jl.amount_func AS v FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id
     JOIN accounts a ON a.id = jl.account_id
     WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
       AND je.entry_date >= ? AND je.entry_date <= ?
       AND jl.side = 'debit' AND a.type IN (${types.map(() => '?').join(',')})`,
    [tenantId, from, to, ...types],
  );
  const cvals = rows<{ v: string }>(
    db,
    `SELECT jl.amount_func AS v FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id
     JOIN accounts a ON a.id = jl.account_id
     WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
       AND je.entry_date >= ? AND je.entry_date <= ?
       AND jl.side = 'credit' AND a.type IN (${types.map(() => '?').join(',')})`,
    [tenantId, from, to, ...types],
  );
  return decSub(sumOf(dvals.map((r) => r.v)), sumOf(cvals.map((r) => r.v)));
}

/** --- Income statement (P&L): revenue − expenses for the period --- */
export function incomeStatement(db: Db, tenantId: number, opts: StatementOptions = {}) {
  const from = opts.from ?? '0000-01-01';
  const to = opts.to ?? '9999-12-31';
  const accounts = rows<{ id: number; code: string; name: string; type: string }>(
    db,
    `SELECT id, code, name, type FROM accounts
     WHERE tenant_id = ? AND active = 1 AND type IN ('revenue','expense') ORDER BY code`,
    [tenantId],
  );
  const lines = rows<{ account_id: number; side: string; amount_func: string }>(
    db,
    `SELECT jl.account_id, jl.side, jl.amount_func FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id
     WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
       AND je.entry_date >= ? AND je.entry_date <= ?`,
    [tenantId, from, to],
  );
  const byAccount = new Map<number, { d: Dec; c: Dec }>();
  for (const l of lines) {
    const cur = byAccount.get(l.account_id) ?? { d: '0' as Dec, c: '0' as Dec };
    if (l.side === 'debit') cur.d = decAdd(cur.d, l.amount_func);
    else cur.c = decAdd(cur.c, l.amount_func);
    byAccount.set(l.account_id, cur);
  }
  const revenue: { code: string; name: string; amount: Dec }[] = [];
  const expenses: { code: string; name: string; amount: Dec }[] = [];
  let totalRevenue: Dec = '0';
  let totalExpenses: Dec = '0';
  for (const a of accounts) {
    const bal = byAccount.get(a.id) ?? { d: '0' as Dec, c: '0' as Dec };
    // revenue natural credit, expense natural debit — exact decimals
    const amount = a.type === 'revenue' ? decSub(bal.c, bal.d) : decSub(bal.d, bal.c);
    if (decCmp(amount, '0') === 0) continue;
    if (a.type === 'revenue') {
      revenue.push({ code: a.code, name: a.name, amount });
      totalRevenue = decAdd(totalRevenue, amount);
    } else {
      expenses.push({ code: a.code, name: a.name, amount });
      totalExpenses = decAdd(totalExpenses, amount);
    }
  }
  const netIncome = decSub(totalRevenue, totalExpenses);
  return { from, to, currency: getFunctionalCurrency(db, tenantId), revenue, expenses, totalRevenue, totalExpenses, netIncome };
}

/** --- Balance sheet: assets = liabilities + equity (+ current-period net income) --- */
export function balanceSheet(db: Db, tenantId: number, opts: StatementOptions = {}) {
  const to = opts.to ?? '9999-12-31';
  const from = opts.from ?? '0000-01-01';
  const accounts = rows<{ id: number; code: string; name: string; type: string }>(
    db,
    `SELECT id, code, name, type FROM accounts WHERE tenant_id = ? AND active = 1 ORDER BY code`,
    [tenantId],
  );
  const lines = rows<{ account_id: number; side: string; amount_func: string }>(
    db,
    `SELECT jl.account_id, jl.side, jl.amount_func FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id
     WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
       AND je.entry_date >= ? AND je.entry_date <= ?`,
    [tenantId, from, to],
  );
  const byAccount = new Map<number, { d: Dec; c: Dec }>();
  for (const l of lines) {
    const cur = byAccount.get(l.account_id) ?? { d: '0' as Dec, c: '0' as Dec };
    if (l.side === 'debit') cur.d = decAdd(cur.d, l.amount_func);
    else cur.c = decAdd(cur.c, l.amount_func);
    byAccount.set(l.account_id, cur);
  }
  const bucket = (type: string): { code: string; name: string; amount: Dec }[] => {
    const out: { code: string; name: string; amount: Dec }[] = [];
    for (const a of accounts) {
      if (a.type !== type) continue;
      const bal = byAccount.get(a.id) ?? { d: '0' as Dec, c: '0' as Dec };
      const amount =
        type === 'asset' || type === 'expense'
          ? decSub(bal.d, bal.c)
          : decSub(bal.c, bal.d);
      if (decCmp(amount, '0') === 0) continue;
      out.push({ code: a.code, name: a.name, amount });
    }
    return out;
  };
  const assets = bucket('asset');
  const liabilities = bucket('liability');
  const equity = bucket('equity');
  // current-period revenue/expense balances close into RE at period end; show them
  // as "current period result" so the sheet balances before closing:
  const revenueAccounts = rows<{ id: number; code: string; name: string }>(
    db,
    `SELECT id, code, name FROM accounts WHERE tenant_id = ? AND active = 1 AND type = 'revenue' ORDER BY code`,
    [tenantId],
  );
  const expenseAccounts = rows<{ id: number; code: string; name: string }>(
    db,
    `SELECT id, code, name FROM accounts WHERE tenant_id = ? AND active = 1 AND type = 'expense' ORDER BY code`,
    [tenantId],
  );
  let currentResult: Dec = '0';
  for (const a of revenueAccounts) {
    const bal = byAccount.get(a.id) ?? { d: '0' as Dec, c: '0' as Dec };
    currentResult = decAdd(currentResult, decSub(bal.c, bal.d));
  }
  for (const a of expenseAccounts) {
    const bal = byAccount.get(a.id) ?? { d: '0' as Dec, c: '0' as Dec };
    currentResult = decSub(currentResult, decSub(bal.d, bal.c));
  }
  const totalAssets = sumOf(assets.map((i) => i.amount));
  const totalLiabilities = sumOf(liabilities.map((i) => i.amount));
  const totalEquity = decAdd(sumOf(equity.map((i) => i.amount)), currentResult);
  const totalLiabEquity = decAdd(totalLiabilities, totalEquity);
  if (decCmp(totalAssets, totalLiabEquity) !== 0) {
    throw new AccountingError(`balance_sheet_out_of_balance:${totalAssets}:${totalLiabEquity}`, 500);
  }
  return {
    to,
    from,
    currency: getFunctionalCurrency(db, tenantId),
    assets,
    liabilities,
    equity,
    currentResult,
    totalAssets,
    totalLiabilities,
    totalEquity,
    totalLiabEquity,
  };
}

/** --- Cash flow: opening + net change = closing for cash/bank accounts (exact) --- */
export function cashFlow(db: Db, tenantId: number, opts: StatementOptions = {}) {
  const from = opts.from ?? '0000-01-01';
  const to = opts.to ?? '9999-12-31';
  const functional = getFunctionalCurrency(db, tenantId);
  const cashAccounts = rows<{ id: number; code: string; name: string }>(
    db,
    `SELECT id, code, name FROM accounts
     WHERE tenant_id = ? AND active = 1 AND (subtype = 'cash' OR subtype = 'bank') ORDER BY code`,
    [tenantId],
  );
  if (cashAccounts.length === 0) {
    return {
      from,
      to,
      currency: functional,
      accounts: [] as { code: string; name: string; opening: Dec; closing: Dec; netChange: Dec }[],
      operating: '0' as Dec,
      investing: '0' as Dec,
      financing: '0' as Dec,
      transfers: '0' as Dec,
      netChange: '0' as Dec,
      opening: '0' as Dec,
      closing: '0' as Dec,
      reconciles: true,
    };
  }
  const ids = cashAccounts.map((a) => a.id);
  const placeholders = ids.map(() => '?').join(',');
  // every movement on cash accounts in range
  const movements = rows<{
    entry_id: number;
    source_module: string;
    orig_source: string | null;
    date: string;
    d: string;
    c: string;
  }>(
    db,
    `SELECT je.id AS entry_id, je.source_module, je.entry_date AS date,
            (SELECT e2.source_module FROM journal_entries e2 WHERE e2.id = je.reversal_of) AS orig_source,
            COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'debit'  THEN jl.amount_func END), '') AS d,
            COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'credit' THEN jl.amount_func END), '') AS c
     FROM journal_entries je
     JOIN journal_lines jl ON jl.entry_id = je.id
     WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
       AND jl.account_id IN (${placeholders})
     GROUP BY je.id ORDER BY je.entry_date, je.id`,
    [tenantId, ...ids],
  );
  let opening: Dec = '0';
  let operating: Dec = '0';
  let investing: Dec = '0';
  let financing: Dec = '0';
  let transfers: Dec = '0';
  const splitDec = (s: string): Dec => {
    let acc: Dec = '0';
    for (const v of s.split(',').filter(Boolean)) acc = decAdd(acc, v);
    return acc;
  };
  for (const m of movements) {
    const d = splitDec(m.d);
    const c = splitDec(m.c);
    const net = decSub(d, c); // positive = cash in
    if (m.date < from) {
      opening = decAdd(opening, net);
      continue;
    }
    // reversals inherit the original entry's classification
    const cls = m.source_module === 'reversal' && m.orig_source ? m.orig_source : m.source_module;
    if (cls === 'transfer') {
      transfers = decAdd(transfers, net);
    } else if (cls === 'capital' || cls === 'drawings' || cls === 'distribution') {
      financing = decAdd(financing, net);
    } else if (cls === 'opening') {
      opening = decAdd(opening, net);
    } else if (cls === 'capex') {
      investing = decAdd(investing, net);
    } else {
      // sales, purchases (inventory = operating), expenses, receivables, other
      operating = decAdd(operating, net);
    }
  }
  const netChange = decAdd(decAdd(operating, investing), decAdd(financing, transfers));
  const closing = decAdd(opening, netChange);
  // closing must equal direct ledger balance over all dates ≤ to
  const direct = cashAccounts
    .map((a) => {
      const row = db
        .prepare(
          `SELECT
             COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'debit'  THEN jl.amount_func END), '') AS d,
             COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'credit' THEN jl.amount_func END), '') AS c
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
           WHERE je.tenant_id = ? AND jl.account_id = ? AND je.status IN ('posted','reversed')
             AND je.entry_date <= ?`,
        )
        .get(tenantId, a.id, to) as { d: string; c: string };
      return decSub(splitDec(row.d), splitDec(row.c));
    })
    .reduce((acc, v) => decAdd(acc, v), '0' as Dec);
  const reconciles = decCmp(closing, direct) === 0;
  return {
    from,
    to,
    currency: functional,
    accounts: cashAccounts.map((a) => {
      const balAt = (limit: string): Dec => {
        const row = db
          .prepare(
            `SELECT
               COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'debit'  THEN jl.amount_func END), '') AS d,
               COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'credit' THEN jl.amount_func END), '') AS c
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id
             WHERE je.tenant_id = ? AND jl.account_id = ? AND je.status IN ('posted','reversed')
               AND je.entry_date <= ?`,
          )
          .get(tenantId, a.id, limit) as { d: string; c: string };
        return decSub(splitDec(row.d), splitDec(row.c));
      };
      const open = balAt(new Date(Date.parse(from + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10));
      const close = balAt(to);
      return { code: a.code, name: a.name, opening: open, closing: close, netChange: decSub(close, open) };
    }),
    operating,
    investing,
    financing,
    transfers,
    netChange,
    opening,
    closing,
    reconciles,
  };
}

/** --- Open AR/AP items: journal lines with party tags, FIFO offset for display --- */
export function openItems(
  db: Db,
  tenantId: number,
  kind: 'ar' | 'ap',
  opts: StatementOptions & { partyId?: number } = {},
): {
  items: {
    entryId: number;
    entryNo: number;
    date: string;
    partyName: string | null;
    partyType: string | null;
    partyId: number | null;
    openAmount: Dec;
    description: string;
    dueDate?: string | null;
  }[];
  total: Dec;
} {
  const from = opts.from ?? '0000-01-01';
  const to = opts.to ?? '9999-12-31';
  const partyType = kind === 'ar' ? 'customer' : 'supplier';
  const partyFilter = opts.partyId !== undefined ? ' AND jl.party_id = ?' : '';
  // AR/AP subledger lives only on the 1100/2100 accounts: party-tagged lines on
  // other accounts (e.g. supplier advances on 1150) must not affect open items.
  const subledgerCode = kind === 'ar' ? '1100' : '2100';
  // tagged originals
  const tagged = rows<{
    entry_id: number;
    entry_no: number;
    date: string;
    description: string;
    party_id: number | null;
    party_name: string | null;
    d: string;
    c: string;
  }>(
    db,
    `SELECT je.id AS entry_id, je.entry_no, je.entry_date AS date, je.description,
            jl.party_id,
            CASE jl.party_type
              WHEN 'customer' THEN (SELECT name FROM customers WHERE id = jl.party_id)
              WHEN 'supplier' THEN (SELECT name FROM suppliers WHERE id = jl.party_id)
              ELSE NULL END AS party_name,
            COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'debit'  THEN jl.amount_func END), '') AS d,
            COALESCE(GROUP_CONCAT(CASE WHEN jl.side = 'credit' THEN jl.amount_func END), '') AS c
     FROM journal_entries je
     JOIN journal_lines jl ON jl.entry_id = je.id
     JOIN accounts a ON a.id = jl.account_id
     WHERE je.tenant_id = ? AND je.status = 'posted'
       AND je.reversal_of IS NULL
       AND je.entry_date >= ? AND je.entry_date <= ?
       AND a.code = ?
       AND ((? = 'ar' AND jl.side = 'debit'  AND jl.party_type = 'customer')
         OR (? = 'ap' AND jl.side = 'credit' AND jl.party_type = 'supplier'))
       ${partyFilter}
     GROUP BY je.id, jl.party_id
     ORDER BY je.entry_date, je.id`,
    [tenantId, from, to, subledgerCode, kind, kind, ...(opts.partyId !== undefined ? [opts.partyId] : [])],
  );
  const splitDec = (s: string): Dec => {
    let acc: Dec = '0';
    for (const v of s.split(',').filter(Boolean)) acc = decAdd(acc, v);
    return acc;
  };
  // settlements: opposite-side party-tagged lines on the subledger account only
  // (AR: credits to 1100; AP: debits to 2100) — advances on 1150 don't settle AP
  const settlements = rows<{ party_id: number | null; amt: string }>(
    db,
    `SELECT jl.party_id, jl.amount_func AS amt
     FROM journal_entries je
     JOIN journal_lines jl ON jl.entry_id = je.id
     JOIN accounts a ON a.id = jl.account_id
     WHERE je.tenant_id = ? AND je.status = 'posted'
       AND je.reversal_of IS NULL
       AND je.entry_date >= ? AND je.entry_date <= ?
       AND a.code = ?
       AND jl.party_type = ?
       AND jl.side = ?
       ${partyFilter}
     ORDER BY je.entry_date, je.id`,
    [
      tenantId,
      from,
      to,
      subledgerCode,
      partyType,
      kind === 'ar' ? 'credit' : 'debit',
      ...(opts.partyId !== undefined ? [opts.partyId] : []),
    ],
  );
  // FIFO allocation: settle oldest tagged items first, per party
  const openByEntry = new Map<number, Dec>();
  const order: number[] = [];
  for (const t of tagged) {
    const gross = kind === 'ar' ? splitDec(t.d) : splitDec(t.c);
    if (!openByEntry.has(t.entry_id)) order.push(t.entry_id);
    openByEntry.set(t.entry_id, decAdd(openByEntry.get(t.entry_id) ?? '0', gross));
  }
  const perParty = new Map<string, number[]>();
  for (const t of tagged) {
    const key = String(t.party_id ?? 0);
    const list = perParty.get(key) ?? [];
    if (!list.includes(t.entry_id)) list.push(t.entry_id);
    perParty.set(key, list);
  }
  for (const s of settlements) {
    let remaining = s.amt;
    const key = String(s.party_id ?? 0);
    for (const entryId of perParty.get(key) ?? []) {
      if (decCmp(remaining, '0') <= 0) break;
      const open = openByEntry.get(entryId) ?? '0';
      if (decCmp(open, '0') <= 0) continue;
      const applied = decCmp(open, remaining) <= 0 ? open : remaining;
      openByEntry.set(entryId, decSub(open, applied));
      remaining = decSub(remaining, applied);
    }
  }
  const meta = new Map(tagged.map((t) => [t.entry_id, t]));
  const items = order
    .map((id) => {
      const t = meta.get(id)!;
      return {
        entryId: t.entry_id,
        entryNo: t.entry_no,
        date: t.date,
        partyName: t.party_name,
        partyType,
        partyId: t.party_id,
        openAmount: openByEntry.get(id) ?? '0',
        description: t.description,
      };
    })
    .filter((i) => decCmp(i.openAmount, '0') > 0);
  const total = items.reduce((acc, i) => decAdd(acc, i.openAmount), '0' as Dec);
  return { items, total };
}

/** Trial-balance equality proof used by tests and the reconciliation endpoint. */
export function assertTrialBalance(db: Db, tenantId: number, opts: StatementOptions = {}): void {
  const tb = trialBalance(db, tenantId, opts);
  if (decCmp(tb.totalDebit, tb.totalCredit) !== 0) {
    throw new AccountingError(`trial_balance_out_of_balance:${tb.totalDebit}:${tb.totalCredit}`, 500);
  }
}

export function assertBalanceSheetBalances(db: Db, tenantId: number, opts: StatementOptions = {}): void {
  balanceSheet(db, tenantId, opts);
}
