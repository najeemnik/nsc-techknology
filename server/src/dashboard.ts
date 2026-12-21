import { type Db } from './db.js';
import { decAdd, decCmp, decMul, decSub, type Dec } from './decimal.js';
import { getFunctionalCurrency } from './accounting.js';
import { openItems, incomeStatement } from './statements.js';
import { valuationReport } from './inventory.js';

/**
 * Business Owner Dashboard — every figure comes from real records or the
 * ledger (exact decimal folds; no random/statistical values, no SQLite SUM
 * over TEXT decimals).
 */

export type Granularity = 'daily' | 'weekly' | 'monthly' | 'yearly';

interface Row extends Record<string, unknown> {
  v?: string;
}

function fold(rows: Row[], key = 'v'): Dec {
  let acc: Dec = '0';
  for (const r of rows) {
    const v = r[key];
    if (typeof v === 'string') acc = decAdd(acc, v);
  }
  return acc;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Account balance (debit − credit) folded exactly from posted journal lines. */
function accountBalance(db: Db, tenantId: number, where: string, params: (string | number)[]): Dec {
  const lines = db
    .prepare(
      `SELECT jl.side, jl.amount_func AS v
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
          AND ${where}`,
      )
    .all(tenantId, ...params) as unknown as { side: string; v: string }[];
  let dr: Dec = '0';
  let cr: Dec = '0';
  for (const l of lines) {
    if (l.side === 'debit') dr = decAdd(dr, l.v);
    else cr = decAdd(cr, l.v);
  }
  return decSub(dr, cr);
}

export interface DashboardData {
  date: string;
  currency: string;
  today: {
    sales: Dec;
    salesCount: number;
    purchases: Dec;
    purchaseCount: number;
    grossProfit: Dec;
    expenses: Dec;
  };
  netProfit: Dec;
  expensesTotal: Dec;
  balances: {
    cashBank: Dec;
    inventoryValue: Dec;
    receivables: Dec;
    payables: Dec;
    capital: Dec;
    drawings: Dec;
  };
  lowStock: { productId: number; code: string; name: string; onHand: number; minStock: number }[];
  overdue: { receivables: Dec; payables: Dec };
  pending: {
    interStoreCount: number;
    interStoreReceivable: Dec;
    interStorePayable: Dec;
    repairs: number;
  };
  upcoming: {
    salaries: { count: number; total: Dec; earliestDue: string | null };
    rent: { count: number; total: Dec; earliestDate: string | null };
  };
}

function sumOwnedInventory(db: Db, tenantId: number): Dec {
  // same valuation service the inventory module exposes — one number everywhere
  return valuationReport(db, tenantId).ownedValue;
}

function overdueFor(
  db: Db,
  tenantId: number,
  kind: 'ar' | 'ap',
  asOf: string,
): Dec {
  const statement = openItems(db, tenantId, kind, { to: asOf });
  const table = kind === 'ar' ? 'customers' : 'suppliers';
  let total: Dec = '0';
  for (const item of statement.items) {
    if (item.partyId == null) continue;
    const party = db
      .prepare(`SELECT payment_terms_days FROM ${table} WHERE id = ? AND tenant_id = ?`)
      .get(item.partyId, tenantId) as { payment_terms_days: number } | undefined;
    const terms = Number(party?.payment_terms_days ?? 0);
    const due = addDays(item.date, terms);
    if (due < asOf) total = decAdd(total, item.openAmount);
  }
  return total;
}

export function ownerDashboard(db: Db, tenantId: number): DashboardData {
  const date = today();
  const currency = getFunctionalCurrency(db, tenantId);

  // --- today's sales / purchases (exact folds over decimal TEXT) -----------
  const salesRows = db
    .prepare(
      `SELECT total_func AS v FROM sales
        WHERE tenant_id = ? AND sale_date = ? AND status = 'completed'`,
    )
    .all(tenantId, date) as unknown as Row[];
  const salesCount = salesRows.length;
  const sales = fold(salesRows);

  const purchaseRows = db
    .prepare(
      `SELECT total_func AS v FROM purchases
        WHERE tenant_id = ? AND purchase_date = ?`,
    )
    .all(tenantId, date) as unknown as Row[];
  const purchaseCount = purchaseRows.length;
  const purchases = fold(purchaseRows);

  // gross profit today = functional revenue (net of today's returns) − COGS
  // (net of restocked cost), all exact decimals.
  const cogsRows = db
    .prepare(
      `SELECT sl.cogs AS v FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
        WHERE s.tenant_id = ? AND s.sale_date = ? AND s.status = 'completed'`,
    )
    .all(tenantId, date) as unknown as Row[];
  const retRows = db
    .prepare(`SELECT total_func AS v, restocked_cogs AS v2 FROM sales_returns
               WHERE tenant_id = ? AND return_date = ?`)
    .all(tenantId, date) as unknown as { v: string; v2: string }[];
  let returnsTotal: Dec = '0';
  let returnsCogs: Dec = '0';
  for (const r of retRows) {
    returnsTotal = decAdd(returnsTotal, r.v);
    returnsCogs = decAdd(returnsCogs, r.v2);
  }
  const revenue = decSub(sales, returnsTotal);
  const cogs = decSub(fold(cogsRows), returnsCogs);
  const grossProfit = decSub(revenue, cogs);

  // --- expenses (operating) from the ledger, today + all-time -------------
  const expenseLines = (dateFilter: string | null): Row[] =>
    db
      .prepare(
        `SELECT jl.amount_func AS v
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
           JOIN accounts a ON a.id = jl.account_id
          WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
            AND je.source_module = 'expense' AND a.type = 'expense'
            ${dateFilter ? 'AND je.entry_date = ?' : ''}`,
      )
      .all(...(dateFilter ? [tenantId, dateFilter] : [tenantId])) as unknown as Row[];
  const expenses = fold(expenseLines(date));
  const expensesTotal = fold(expenseLines(null));

  // --- net profit (all-time income statement) -----------------------------
  const netProfit = incomeStatement(db, tenantId).netIncome;

  // --- balances ------------------------------------------------------------
  const cashBank = accountBalance(db, tenantId, "(a.subtype = 'cash' OR a.subtype = 'bank')", []);
  const inventoryValue = sumOwnedInventory(db, tenantId);
  const receivables = openItems(db, tenantId, 'ar', { to: date }).total;
  const payables = openItems(db, tenantId, 'ap', { to: date }).total;
  const capitalRaw = accountBalance(db, tenantId, "a.subtype = 'capital'", []);
  const capital = decCmp(capitalRaw, '0') < 0 ? decSub('0', capitalRaw) : capitalRaw;
  const drawingsRaw = accountBalance(db, tenantId, "a.subtype = 'drawings'", []);
  const drawings = decCmp(drawingsRaw, '0') < 0 ? decSub('0', drawingsRaw) : drawingsRaw;

  // --- low stock -----------------------------------------------------------
  const lowRows = db
    .prepare(
      `SELECT p.id, p.code, p.name, p.min_stock,
              COALESCE((SELECT SUM(quantity) FROM stock_levels sl
                         WHERE sl.tenant_id = p.tenant_id AND sl.product_id = p.id
                           AND sl.ownership = 'owned'), 0) AS on_hand
         FROM products p
        WHERE p.tenant_id = ? AND p.active = 1 AND p.min_stock > 0
        ORDER BY p.id`,
    )
    .all(tenantId) as unknown as { id: number; code: string; name: string; min_stock: number; on_hand: number }[];
  const lowStock = lowRows
    .filter((r) => Number(r.on_hand) < Number(r.min_stock))
    .slice(0, 50)
    .map((r) => ({
      productId: Number(r.id),
      code: r.code,
      name: r.name,
      onHand: Number(r.on_hand),
      minStock: Number(r.min_stock),
    }));

  // --- overdue debts (open items past party payment terms) -----------------
  const overdueReceivables = overdueFor(db, tenantId, 'ar', date);
  const overduePayables = overdueFor(db, tenantId, 'ap', date);

  // --- pending inter-store transactions + repairs --------------------------
  const tradeRows = db
    .prepare(
      `SELECT receivable, payable FROM quick_trades
        WHERE tenant_id = ? AND settlement_status IN ('open','partial')`,
    )
    .all(tenantId) as unknown as { receivable: string; payable: string }[];
  let interStoreReceivable: Dec = '0';
  let interStorePayable: Dec = '0';
  for (const t of tradeRows) {
    interStoreReceivable = decAdd(interStoreReceivable, t.receivable);
    interStorePayable = decAdd(interStorePayable, t.payable);
  }
  const pendingRepairs = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM repair_jobs
          WHERE tenant_id = ? AND status NOT IN ('delivered','cancelled')`,
      )
      .get(tenantId) as { n: number }
  ).n;

  // --- upcoming salaries + rent -------------------------------------------
  const salaryRows = db
    .prepare(
      `SELECT net AS v, due_date FROM salary_payments
        WHERE tenant_id = ? AND status = 'due' ORDER BY due_date`,
    )
    .all(tenantId) as unknown as { v: string; due_date: string }[];
  const upcomingSalaries = {
    count: salaryRows.length,
    total: fold(salaryRows),
    earliestDue: salaryRows.length > 0 ? salaryRows[0].due_date : null,
  };

  const rentRows = db
    .prepare(
      `SELECT e.amount AS v, e.currency, e.date
         FROM expenses e
         JOIN expense_categories c ON c.id = e.category_id
        WHERE e.tenant_id = ? AND e.date > ?
          AND (LOWER(c.code) = 'rent' OR LOWER(c.name) LIKE '%rent%')
        ORDER BY e.date`,
    )
    .all(tenantId, date) as unknown as { v: string; currency: string; date: string }[];
  let rentTotal: Dec = '0';
  for (const r of rentRows) {
    // expenses post in register (functional) currency; foreign rows are skipped
    if (r.currency !== currency) continue;
    rentTotal = decAdd(rentTotal, r.v);
  }
  const upcomingRent = {
    count: rentRows.length,
    total: rentTotal,
    earliestDate: rentRows.length > 0 ? rentRows[0].date : null,
  };

  return {
    date,
    currency,
    today: { sales, salesCount, purchases, purchaseCount, grossProfit, expenses },
    netProfit,
    expensesTotal,
    balances: { cashBank, inventoryValue, receivables, payables, capital, drawings },
    lowStock,
    overdue: { receivables: overdueReceivables, payables: overduePayables },
    pending: {
      interStoreCount: tradeRows.length,
      interStoreReceivable,
      interStorePayable,
      repairs: pendingRepairs,
    },
    upcoming: { salaries: upcomingSalaries, rent: upcomingRent },
  };
}

/* --------------------------------- Charts -------------------------------- */

export interface SeriesPoint {
  bucket: string; // daily: YYYY-MM-DD, weekly: YYYY-Www, monthly: YYYY-MM, yearly: YYYY
  sales: Dec;
  purchases: Dec;
  grossProfit: Dec;
  expenses: Dec;
}

function bucketKey(date: string, granularity: Granularity): string {
  if (granularity === 'daily') return date.slice(0, 10);
  if (granularity === 'monthly') return date.slice(0, 7);
  if (granularity === 'yearly') return date.slice(0, 4);
  // weekly — ISO week (Monday start), year of the Thursday
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day); // Thursday of this week
  const isoYear = d.getUTCFullYear();
  const firstThu = new Date(Date.UTC(isoYear, 0, 4));
  const firstThuDay = firstThu.getUTCDay() || 7;
  firstThu.setUTCDate(firstThu.getUTCDate() + 4 - firstThuDay);
  const week = 1 + Math.round((d.getTime() - firstThu.getTime()) / (7 * 86_400_000));
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

function iterateBuckets(from: string, to: string, granularity: Granularity): string[] {
  const out: string[] = [];
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return out;
  const cur = new Date(start);
  let guard = 0;
  while (cur <= end && guard++ < 1500) {
    const iso = cur.toISOString().slice(0, 10);
    out.push(bucketKey(iso, granularity));
    if (granularity === 'daily') cur.setUTCDate(cur.getUTCDate() + 1);
    else if (granularity === 'weekly') cur.setUTCDate(cur.getUTCDate() + 7);
    else if (granularity === 'monthly') cur.setUTCMonth(cur.getUTCMonth() + 1);
    else cur.setUTCFullYear(cur.getUTCFullYear() + 1);
  }
  return [...new Set(out)];
}

/**
 * Interactive chart series: exact daily/weekly/monthly/yearly buckets over a
 * custom date range for sales, purchases, gross profit and expenses.
 */
export function dashboardSeries(
  db: Db,
  tenantId: number,
  opts: { from: string; to: string; granularity: Granularity },
): { granularity: Granularity; from: string; to: string; points: SeriesPoint[] } {
  const { from, to, granularity } = opts;
  const buckets = iterateBuckets(from, to, granularity);
  const map = new Map<string, SeriesPoint>();
  for (const b of buckets) {
    map.set(b, { bucket: b, sales: '0', purchases: '0', grossProfit: '0', expenses: '0' });
  }
  const bump = (key: string, field: keyof Omit<SeriesPoint, 'bucket'>, amount: Dec) => {
    const p = map.get(key);
    if (p) p[field] = decAdd(p[field], amount);
  };

  // sales per day (revenue first; COGS subtracted line-by-line below)
  const salesRows = db
    .prepare(
      `SELECT sale_date AS d, total_func AS v FROM sales
        WHERE tenant_id = ? AND sale_date >= ? AND sale_date <= ? AND status = 'completed'`,
    )
    .all(tenantId, from, to) as unknown as { d: string; v: string }[];
  for (const s of salesRows) {
    const key = bucketKey(s.d, granularity);
    bump(key, 'sales', s.v);
    bump(key, 'grossProfit', s.v);
  }
  const cogsRows = db
    .prepare(
      `SELECT s.sale_date AS d, sl.cogs AS v FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
        WHERE s.tenant_id = ? AND s.sale_date >= ? AND s.sale_date <= ? AND s.status = 'completed'`,
    )
    .all(tenantId, from, to) as unknown as { d: string; v: string }[];
  for (const c of cogsRows) bump(bucketKey(c.d, granularity), 'grossProfit', decSub('0', c.v));
  // returns reduce same-day revenue/cogs
  const retRows = db
    .prepare(
      `SELECT return_date AS d, total_func AS v, restocked_cogs AS v2 FROM sales_returns
        WHERE tenant_id = ? AND return_date >= ? AND return_date <= ?`,
    )
    .all(tenantId, from, to) as unknown as { d: string; v: string; v2: string }[];
  for (const r of retRows) {
    const key = bucketKey(r.d, granularity);
    bump(key, 'sales', decSub('0', r.v));
    bump(key, 'grossProfit', decSub(decSub('0', r.v), decSub('0', r.v2)));
  }

  const purchaseRows = db
    .prepare(
      `SELECT purchase_date AS d, total_func AS v FROM purchases
        WHERE tenant_id = ? AND purchase_date >= ? AND purchase_date <= ?`,
    )
    .all(tenantId, from, to) as unknown as { d: string; v: string }[];
  for (const p of purchaseRows) bump(bucketKey(p.d, granularity), 'purchases', p.v);

  const expRows = db
    .prepare(
      `SELECT je.entry_date AS d, jl.amount_func AS v
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
          AND je.source_module = 'expense' AND a.type = 'expense'
          AND je.entry_date >= ? AND je.entry_date <= ?`,
    )
    .all(tenantId, from, to) as unknown as { d: string; v: string }[];
  for (const e of expRows) bump(bucketKey(e.d, granularity), 'expenses', e.v);

  return {
    granularity,
    from,
    to,
    points: [...map.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
  };
}
