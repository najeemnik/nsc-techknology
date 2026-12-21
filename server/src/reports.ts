import { type Db } from './db.js';
import { decAdd, decCmp, decMul, decSub, type Dec } from './decimal.js';
import { AccountingError, getFunctionalCurrency } from './accounting.js';
import {
  balanceSheet,
  cashFlow,
  incomeStatement,
  openItems,
  trialBalance,
} from './statements.js';
import { valuationReport } from './inventory.js';

/**
 * Financial & operational reports over real records. Every monetary figure is
 * an exact decimal fold of ledger/document amounts — reports that derive from
 * the journal reconcile with it by construction (asserted in tests).
 */

export interface ReportFilters {
  from?: string;
  to?: string;
  customerId?: number;
  supplierId?: number;
  warehouseId?: number;
  categoryId?: number;
  productId?: number;
  currency?: string;
  accountCode?: string;
  status?: string;
}

export interface ReportColumn {
  key: string;
  label: string;
  align?: 'left' | 'right' | 'center';
}

export interface ReportResult {
  report: string;
  title: string;
  columns: ReportColumn[];
  rows: Record<string, unknown>[];
  totals?: Record<string, string>;
  meta?: Record<string, unknown>;
}

function rows<T = Record<string, unknown>>(db: Db, sql: string, params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as unknown as T[];
}
function one<T = Record<string, unknown>>(db: Db, sql: string, params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as T | undefined;
}
function fold(vals: string[]): Dec {
  let acc: Dec = '0';
  for (const v of vals) acc = decAdd(acc, v);
  return acc;
}
function range(f: ReportFilters): [string, string] {
  return [f.from ?? '0000-01-01', f.to ?? '9999-12-31'];
}
function today(): string {
  return new Date().toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string): number {
  return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
function agingBucket(days: number): string {
  if (days <= 0) return 'current';
  if (days <= 30) return '1-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}

const R = (key: string, label: string, align?: ReportColumn['align']): ReportColumn => ({
  key,
  label,
  align,
});

/* ------------------------------- Sales ---------------------------------- */

function salesReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.customerId) {
    extra += ' AND s.customer_id = ?';
    params.push(f.customerId);
  }
  if (f.currency) {
    extra += ' AND s.currency = ?';
    params.push(f.currency);
  }
  if (f.warehouseId) {
    extra += ' AND s.warehouse_id = ?';
    params.push(f.warehouseId);
  }
  if (f.productId) {
    extra += ' AND EXISTS (SELECT 1 FROM sale_lines sl WHERE sl.sale_id = s.id AND sl.product_id = ?)';
    params.push(f.productId);
  }
  const list = rows<{
    id: number; sale_no: number; sale_date: string; customer_name: string; payment_mode: string;
    status: string; currency: string; total: string; total_func: string; paid_func: string;
  }>(
    db,
    `SELECT s.id, s.sale_no, s.sale_date, c.name AS customer_name, s.payment_mode, s.status,
            s.currency, s.total, s.total_func, s.paid_func
       FROM sales s JOIN customers c ON c.id = s.customer_id
      WHERE s.tenant_id = ? AND s.sale_date >= ? AND s.sale_date <= ? AND s.status = 'completed' ${extra}
      ORDER BY s.sale_date, s.sale_no`,
    params,
  );
  const out = list.map((s) => ({
    date: s.sale_date,
    saleNo: s.sale_no,
    customer: s.customer_name,
    paymentMode: s.payment_mode,
    currency: s.currency,
    total: s.total,
    totalFunc: s.total_func,
    paidFunc: s.paid_func,
    dueFunc: s.currency === f.currency || !f.currency ? undefined : undefined,
  }));
  return {
    report: 'sales',
    title: 'Sales report',
    columns: [
      R('date', 'Date'), R('saleNo', 'Sale #', 'right'), R('customer', 'Customer'),
      R('paymentMode', 'Payment'), R('currency', 'Currency'), R('total', 'Total', 'right'),
      R('totalFunc', 'Functional', 'right'), R('paidFunc', 'Paid', 'right'),
    ],
    rows: out,
    totals: {
      count: String(list.length),
      totalFunc: fold(list.map((s) => s.total_func)),
    },
    meta: { from, to, currency: getFunctionalCurrency(db, tenantId) },
  };
}

/* ------------------------------ Purchases -------------------------------- */

function purchasesReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.supplierId) {
    extra += ' AND p.supplier_id = ?';
    params.push(f.supplierId);
  }
  if (f.warehouseId) {
    extra += ' AND p.warehouse_id = ?';
    params.push(f.warehouseId);
  }
  if (f.currency) {
    extra += ' AND p.currency = ?';
    params.push(f.currency);
  }
  const list = rows<{
    purchase_no: number; purchase_date: string; invoice_no: string | null; supplier_name: string;
    status: string; currency: string; total: string; total_func: string; paid_func: string;
  }>(
    db,
    `SELECT p.purchase_no, p.purchase_date, p.invoice_no, s.name AS supplier_name, p.status,
            p.currency, p.total, p.total_func, p.paid_func
       FROM purchases p JOIN suppliers s ON s.id = p.supplier_id
      WHERE p.tenant_id = ? AND p.purchase_date >= ? AND p.purchase_date <= ? ${extra}
      ORDER BY p.purchase_date, p.purchase_no`,
    params,
  );
  return {
    report: 'purchases',
    title: 'Purchases report',
    columns: [
      R('date', 'Date'), R('purchaseNo', 'Purchase #', 'right'), R('supplier', 'Supplier'),
      R('invoiceNo', 'Invoice'), R('currency', 'Currency'), R('total', 'Total', 'right'),
      R('totalFunc', 'Functional', 'right'), R('paidFunc', 'Paid', 'right'),
    ],
    rows: list.map((p) => ({
      date: p.purchase_date,
      purchaseNo: p.purchase_no,
      supplier: p.supplier_name,
      invoiceNo: p.invoice_no ?? '',
      currency: p.currency,
      total: p.total,
      totalFunc: p.total_func,
      paidFunc: p.paid_func,
    })),
    totals: { count: String(list.length), totalFunc: fold(list.map((p) => p.total_func)) },
    meta: { from, to, currency: getFunctionalCurrency(db, tenantId) },
  };
}

/* ------------------------------- Returns --------------------------------- */

function returnsReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const sParams: unknown[] = [tenantId, from, to];
  let sExtra = '';
  if (f.customerId) {
    sExtra += ' AND r.customer_id = ?';
    sParams.push(f.customerId);
  }
  const salesRows = rows<{ return_no: number; return_date: string; party: string; settlement: string; currency: string; total: string; total_func: string }>(
    db,
    `SELECT r.return_no, r.return_date, c.name AS party, r.settlement, r.currency, r.total, r.total_func
       FROM sales_returns r JOIN customers c ON c.id = r.customer_id
      WHERE r.tenant_id = ? AND r.return_date >= ? AND r.return_date <= ? ${sExtra}
      ORDER BY r.return_date, r.return_no`,
    sParams,
  );
  const pParams: unknown[] = [tenantId, from, to];
  let pExtra = '';
  if (f.supplierId) {
    pExtra += ' AND r.supplier_id = ?';
    pParams.push(f.supplierId);
  }
  const purchaseRows = rows<{ return_no: number; return_date: string; party: string; settlement: string; currency: string; total: string }>(
    db,
    `SELECT r.return_no, r.return_date, s.name AS party, r.settlement, r.currency, r.total
       FROM purchase_returns r JOIN suppliers s ON s.id = r.supplier_id
      WHERE r.tenant_id = ? AND r.return_date >= ? AND r.return_date <= ? ${pExtra}
      ORDER BY r.return_date, r.return_no`,
    pParams,
  );
  const out: Record<string, unknown>[] = [
    ...salesRows.map((r) => ({
      date: r.return_date, type: 'sales', returnNo: r.return_no, party: r.party,
      settlement: r.settlement, currency: r.currency, total: r.total, totalFunc: r.total_func,
    })),
    ...purchaseRows.map((r) => ({
      date: r.return_date, type: 'purchase', returnNo: r.return_no, party: r.party,
      settlement: r.settlement, currency: r.currency, total: r.total, totalFunc: '',
    })),
  ].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return {
    report: 'returns',
    title: 'Returns report',
    columns: [
      R('date', 'Date'), R('type', 'Type'), R('returnNo', 'Return #', 'right'), R('party', 'Party'),
      R('settlement', 'Settlement'), R('currency', 'Currency'), R('total', 'Total', 'right'),
      R('totalFunc', 'Functional', 'right'),
    ],
    rows: out,
    totals: {
      salesReturns: fold(salesRows.map((r) => r.total_func)),
      purchaseReturns: fold(purchaseRows.map((r) => r.total)),
      count: String(out.length),
    },
    meta: { from, to, currency: getFunctionalCurrency(db, tenantId) },
  };
}

/* --------------------------- Profit summary ------------------------------ */

function profitReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const is = incomeStatement(db, tenantId, { from, to });
  // gross profit: sales revenue (4100) − COGS (5100) from the ledger
  const cogsAccounts = rows<{ id: number }>(
    db,
    `SELECT id FROM accounts WHERE tenant_id = ? AND code = '5100'`,
    [tenantId],
  );
  let cogs: Dec = '0';
  if (cogsAccounts.length > 0) {
    // net COGS = debits − credits (returns restock cost back into 5100)
    const vals = rows<{ side: string; v: string }>(
      db,
      `SELECT jl.side, jl.amount_func AS v FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
          AND je.entry_date >= ? AND je.entry_date <= ? AND jl.account_id = ?`,
      [tenantId, from, to, cogsAccounts[0].id],
    );
    let dr: Dec = '0';
    let cr: Dec = '0';
    for (const v of vals) {
      if (v.side === 'debit') dr = decAdd(dr, v.v);
      else cr = decAdd(cr, v.v);
    }
    cogs = decSub(dr, cr);
  }
  const salesRevenue = is.revenue.filter((r) => r.code === '4100').reduce((a, r) => decAdd(a, r.amount), '0' as Dec);
  const grossProfit = decSub(salesRevenue, cogs);
  const netProfit = is.netIncome;
  const out: Record<string, unknown>[] = [
    { line: 'Sales revenue (4100)', amount: salesRevenue },
    { line: 'Cost of goods sold (5100)', amount: `-${cogs}` },
    { line: 'Gross profit', amount: grossProfit },
    { line: 'Total revenue (all)', amount: is.totalRevenue },
    { line: 'Total expenses', amount: `-${is.totalExpenses}` },
    { line: 'Net profit', amount: netProfit },
  ];
  return {
    report: 'profit',
    title: 'Gross & net profit report',
    columns: [R('line', 'Line'), R('amount', 'Amount', 'right')],
    rows: out,
    totals: { grossProfit, netProfit, totalRevenue: is.totalRevenue, totalExpenses: is.totalExpenses },
    meta: { from, to, currency: is.currency },
  };
}

/* --------------------------- Statements ---------------------------------- */

function incomeStatementReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const is = incomeStatement(db, tenantId, { from, to });
  const out: Record<string, unknown>[] = [
    ...is.revenue.map((r) => ({ section: 'Revenue', code: r.code, name: r.name, amount: r.amount })),
    ...is.expenses.map((r) => ({ section: 'Expense', code: r.code, name: r.name, amount: `-${r.amount}` })),
    { section: 'Result', code: '', name: 'Net income', amount: is.netIncome },
  ];
  return {
    report: 'income-statement',
    title: 'Income statement',
    columns: [R('section', 'Section'), R('code', 'Code'), R('name', 'Account'), R('amount', 'Amount', 'right')],
    rows: out,
    totals: { totalRevenue: is.totalRevenue, totalExpenses: is.totalExpenses, netIncome: is.netIncome },
    meta: { from, to, currency: is.currency },
  };
}

function balanceSheetReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const bs = balanceSheet(db, tenantId, { from, to });
  const out: Record<string, unknown>[] = [
    ...bs.assets.map((a) => ({ section: 'Assets', code: a.code, name: a.name, amount: a.amount })),
    ...bs.liabilities.map((a) => ({ section: 'Liabilities', code: a.code, name: a.name, amount: a.amount })),
    ...bs.equity.map((a) => ({ section: 'Equity', code: a.code, name: a.name, amount: a.amount })),
    { section: 'Equity', code: '', name: 'Current period result', amount: bs.currentResult },
    { section: 'Total', code: '', name: 'Total assets', amount: bs.totalAssets },
    { section: 'Total', code: '', name: 'Total liabilities + equity', amount: bs.totalLiabEquity },
  ];
  return {
    report: 'balance-sheet',
    title: 'Balance sheet',
    columns: [R('section', 'Section'), R('code', 'Code'), R('name', 'Account'), R('amount', 'Amount', 'right')],
    rows: out,
    totals: { totalAssets: bs.totalAssets, totalLiabilities: bs.totalLiabilities, totalEquity: bs.totalEquity, totalLiabEquity: bs.totalLiabEquity },
    meta: { from, to, currency: bs.currency },
  };
}

function trialBalanceReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const tb = trialBalance(db, tenantId, { from, to });
  return {
    report: 'trial-balance',
    title: 'Trial balance',
    columns: [R('code', 'Code'), R('name', 'Account'), R('type', 'Type'), R('debit', 'Debit', 'right'), R('credit', 'Credit', 'right')],
    rows: tb.items.map((i) => ({ ...i })),
    totals: { totalDebit: tb.totalDebit, totalCredit: tb.totalCredit },
    meta: { from, to, currency: tb.currency, balanced: decCmp(tb.totalDebit, tb.totalCredit) === 0 },
  };
}

function generalLedgerReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.accountCode) {
    extra = ' AND a.code = ?';
    params.push(f.accountCode);
  }
  const lines = rows<{
    entry_date: string; entry_no: number; description: string; side: string; amount_func: string;
    code: string; name: string;
  }>(
    db,
    `SELECT je.entry_date, je.entry_no, je.description, jl.side, jl.amount_func, a.code, a.name
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
        AND je.entry_date >= ? AND je.entry_date <= ? ${extra}
      ORDER BY je.entry_date, je.id, jl.id`,
    params,
  );
  let running: Dec = '0';
  const out = lines.map((l) => {
    running = l.side === 'debit' ? decAdd(running, l.amount_func) : decSub(running, l.amount_func);
    return {
      date: l.entry_date,
      entryNo: l.entry_no,
      account: `${l.code} ${l.name}`,
      description: l.description,
      debit: l.side === 'debit' ? l.amount_func : '',
      credit: l.side === 'credit' ? l.amount_func : '',
      // a running balance is only meaningful within ONE account
      balance: f.accountCode ? running : ('' as unknown as Dec),
    };
  });
  const meta: Record<string, unknown> = { from, to, currency: getFunctionalCurrency(db, tenantId) };
  if (f.accountCode) {
    // closing balance must equal the trial-balance net for the account
    const tb = trialBalance(db, tenantId, { from: '0000-01-01', to });
    const item = tb.items.find((i) => i.code === f.accountCode);
    meta.closingBalance = running;
    meta.trialBalanceNet = item ? decSub(item.debit, item.credit) : '0';
  }
  return {
    report: 'general-ledger',
    title: 'General ledger',
    columns: [R('date', 'Date'), R('entryNo', 'Entry #', 'right'), R('account', 'Account'), R('description', 'Description'), R('debit', 'Debit', 'right'), R('credit', 'Credit', 'right'), R('balance', 'Balance', 'right')],
    rows: out,
    totals: { debit: fold(lines.filter((l) => l.side === 'debit').map((l) => l.amount_func)), credit: fold(lines.filter((l) => l.side === 'credit').map((l) => l.amount_func)) },
    meta,
  };
}

function cashFlowReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const cf = cashFlow(db, tenantId, { from, to });
  const out: Record<string, unknown>[] = [
    { section: 'Opening', line: 'Opening cash balance', amount: cf.opening },
    { section: 'Operating', line: 'Net operating cash', amount: cf.operating },
    { section: 'Investing', line: 'Net investing cash', amount: cf.investing },
    { section: 'Financing', line: 'Net financing cash', amount: cf.financing },
    { section: 'Transfers', line: 'Net transfers', amount: cf.transfers },
    { section: 'Closing', line: 'Net change', amount: cf.netChange },
    { section: 'Closing', line: 'Closing cash balance', amount: cf.closing },
    ...cf.accounts.map((a) => ({ section: 'Account', line: `${a.code} ${a.name}`, amount: a.closing })),
  ];
  return {
    report: 'cash-flow',
    title: 'Cash flow statement',
    columns: [R('section', 'Section'), R('line', 'Line'), R('amount', 'Amount', 'right')],
    rows: out,
    totals: { opening: cf.opening, netChange: cf.netChange, closing: cf.closing },
    meta: { from, to, currency: cf.currency, reconciles: cf.reconciles },
  };
}

/* ------------------------------- Aging ----------------------------------- */

function agingReport(db: Db, tenantId: number, f: ReportFilters, kind: 'ar' | 'ap'): ReportResult {
  const [from, to] = range(f);
  const asOf = f.to ?? today();
  const statement = openItems(db, tenantId, kind, { from, to, ...(kind === 'ar' && f.customerId ? { partyId: f.customerId } : {}), ...(kind === 'ap' && f.supplierId ? { partyId: f.supplierId } : {}) });
  const buckets: Record<string, Dec> = { current: '0', '1-30': '0', '31-60': '0', '61-90': '0', '90+': '0' };
  const out = statement.items.map((item) => {
    const days = daysBetween(item.date, asOf);
    const bucket = agingBucket(days);
    buckets[bucket] = decAdd(buckets[bucket], item.openAmount);
    return {
      date: item.date,
      party: item.partyName ?? '',
      entryNo: item.entryNo,
      description: item.description,
      days,
      bucket,
      openAmount: item.openAmount,
    };
  });
  return {
    report: kind === 'ar' ? 'ar-aging' : 'ap-aging',
    title: kind === 'ar' ? 'Receivable aging' : 'Payable aging',
    columns: [R('date', 'Date'), R('party', 'Party'), R('entryNo', 'Entry #', 'right'), R('description', 'Description'), R('days', 'Days', 'right'), R('bucket', 'Bucket'), R('openAmount', 'Open', 'right')],
    rows: out,
    totals: { ...Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v])), total: statement.total },
    meta: { from, to, asOf, currency: getFunctionalCurrency(db, tenantId) },
  };
}

/* ---------------------------- Inventory ---------------------------------- */

function inventoryValuationReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const report = valuationReport(db, tenantId, {
    ...(f.warehouseId ? { warehouseId: f.warehouseId } : {}),
    ...(f.productId ? { productId: f.productId } : {}),
  });
  const filtered = report.rows.filter((r) => {
    if (f.categoryId) {
      const p = one<{ category_id: number | null }>(db, 'SELECT category_id FROM products WHERE id = ?', [r.productId]);
      if ((p?.category_id ?? null) !== f.categoryId) return false;
    }
    return true;
  });
  let owned: Dec = '0';
  for (const r of filtered) if (r.ownership === 'owned') owned = decAdd(owned, r.value);
  return {
    report: 'inventory-valuation',
    title: 'Inventory valuation',
    columns: [R('warehouse', 'Warehouse'), R('code', 'Code'), R('name', 'Product'), R('condition', 'Condition'), R('ownership', 'Ownership'), R('quantity', 'Qty', 'right'), R('avgCost', 'Avg cost', 'right'), R('value', 'Value', 'right')],
    rows: filtered.map((r) => ({
      warehouse: r.warehouseName, code: r.productCode, name: r.productName,
      condition: r.condition, ownership: r.ownership, quantity: r.quantity,
      avgCost: r.unitCost, value: r.value,
    })),
    totals: { ownedValue: owned, rowCount: String(filtered.length) },
    meta: { currency: getFunctionalCurrency(db, tenantId) },
  };
}

function inventoryMovementReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.warehouseId) {
    extra += ' AND m.warehouse_id = ?';
    params.push(f.warehouseId);
  }
  if (f.productId) {
    extra += ' AND m.product_id = ?';
    params.push(f.productId);
  }
  const list = rows<{
    movement_date: string; kind: string; product_code: string; product_name: string;
    warehouse_name: string; condition: string; qty_delta: number; value_delta: string; reason: string | null;
  }>(
    db,
    `SELECT m.movement_date, m.kind, p.code AS product_code, p.name AS product_name,
            w.name AS warehouse_name, m.condition, m.qty_delta, m.value_delta, m.reason
       FROM stock_movements m
       JOIN products p ON p.id = m.product_id
       JOIN warehouses w ON w.id = m.warehouse_id
      WHERE m.tenant_id = ? AND m.movement_date >= ? AND m.movement_date <= ? ${extra}
      ORDER BY m.movement_date, m.id`,
    params,
  );
  return {
    report: 'inventory-movement',
    title: 'Inventory movement',
    columns: [R('movement_date', 'Date'), R('product_code', 'Code'), R('product_name', 'Product'), R('warehouse_name', 'Warehouse'), R('kind', 'Kind'), R('condition', 'Condition'), R('qty_delta', 'Qty Δ', 'right'), R('value_delta', 'Value Δ', 'right'), R('reason', 'Reason')],
    rows: list as unknown as Record<string, unknown>[],
    totals: { valueDelta: fold(list.map((m) => m.value_delta)), movements: String(list.length) },
    meta: { from, to, currency: getFunctionalCurrency(db, tenantId) },
  };
}

function stockAgingReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const asOf = f.to ?? today();
  const params: unknown[] = [tenantId];
  let extra = '';
  if (f.productId) {
    extra += ' AND l.product_id = ?';
    params.push(f.productId);
  }
  if (f.warehouseId) {
    extra += ' AND l.warehouse_id = ?';
    params.push(f.warehouseId);
  }
  const layers = rows<{
    product_id: number; code: string; name: string; warehouse_name: string;
    remaining_qty: number; unit_cost: string; received_date: string;
  }>(
    db,
    `SELECT l.product_id, p.code, p.name, w.name AS warehouse_name,
            l.remaining_qty, l.unit_cost, l.received_date
       FROM stock_layers l
       JOIN products p ON p.id = l.product_id
       JOIN warehouses w ON w.id = l.warehouse_id
      WHERE l.tenant_id = ? AND l.remaining_qty > 0 ${extra}
      ORDER BY l.received_date`,
    params,
  );
  const buckets: Record<string, Dec> = { '0-30': '0', '31-60': '0', '61-90': '0', '90+': '0' };
  const out = layers.map((l) => {
    const days = daysBetween(l.received_date, asOf);
    const bucket = days <= 30 ? '0-30' : days <= 60 ? '31-60' : days <= 90 ? '61-90' : '90+';
    const value = decMul(String(l.remaining_qty), l.unit_cost);
    buckets[bucket] = decAdd(buckets[bucket], value);
    return { received: l.received_date, code: l.code, name: l.name, warehouse: l.warehouse_name, qty: l.remaining_qty, unitCost: l.unit_cost, days, bucket, value };
  });
  return {
    report: 'stock-aging',
    title: 'Stock aging',
    columns: [R('received', 'Received'), R('code', 'Code'), R('name', 'Product'), R('warehouse', 'Warehouse'), R('qty', 'Qty', 'right'), R('unitCost', 'Unit cost', 'right'), R('days', 'Days', 'right'), R('bucket', 'Bucket'), R('value', 'Value', 'right')],
    rows: out,
    totals: { ...Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v])), totalValue: fold(layers.map((l) => decMul(String(l.remaining_qty), l.unit_cost))) },
    meta: { asOf, currency: getFunctionalCurrency(db, tenantId) },
  };
}

/* ------------------------ Best sellers / slow moving ---------------------- */

function bestSellingReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const functional = getFunctionalCurrency(db, tenantId);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.productId) {
    extra += ' AND sl.product_id = ?';
    params.push(f.productId);
  }
  if (f.categoryId) {
    extra += ' AND p.category_id = ?';
    params.push(f.categoryId);
  }
  const list = rows<{ product_id: number; code: string; name: string; qty: number }>(
    db,
    `SELECT sl.product_id, p.code, p.name, SUM(sl.quantity) AS qty
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       JOIN products p ON p.id = sl.product_id
      WHERE s.tenant_id = ? AND s.status = 'completed' AND s.sale_date >= ? AND s.sale_date <= ?
        AND sl.product_id IS NOT NULL ${extra}
      GROUP BY sl.product_id
      ORDER BY qty DESC, p.code
      LIMIT 100`,
    params,
  );
  const withRevenue = list.map((r) => {
    const exactRows = rows<{ line_total: string; cur: string }>(
      db,
      `SELECT sl.line_total, s.currency AS cur FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
        WHERE s.tenant_id = ? AND s.status = 'completed' AND s.sale_date >= ? AND s.sale_date <= ?
          AND sl.product_id = ?`,
      [tenantId, from, to, r.product_id],
    );
    let revenue: Dec = '0';
    for (const e of exactRows) if (e.cur === functional) revenue = decAdd(revenue, e.line_total);
    return { code: r.code, name: r.name, qty: Number(r.qty), revenue };
  });
  return {
    report: 'best-selling',
    title: 'Best-selling products',
    columns: [R('rank', '#', 'right'), R('code', 'Code'), R('name', 'Product'), R('qty', 'Qty sold', 'right'), R('revenue', 'Revenue', 'right')],
    rows: withRevenue.map((r, i) => ({ rank: i + 1, code: r.code, name: r.name, qty: r.qty, revenue: r.revenue })),
    totals: { totalQty: String(withRevenue.reduce((a, r) => a + r.qty, 0)), revenue: fold(withRevenue.map((r) => String(r.revenue))) },
    meta: { from, to, currency: functional, note: 'Revenue counts functional-currency sales only' },
  };
}

function slowMovingReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const asOf = f.to ?? today();
  const threshold = 90;
  const productParams: unknown[] = [asOf, tenantId];
  let productExtra = '';
  if (f.productId) {
    productExtra += ' AND p.id = ?';
    productParams.push(f.productId);
  }
  if (f.categoryId) {
    productExtra += ' AND p.category_id = ?';
    productParams.push(f.categoryId);
  }
  const products = rows<{
    id: number; code: string; name: string; on_hand: number;
    last_sale: string | null; first_received: string | null;
  }>(
    db,
    `SELECT p.id, p.code, p.name,
            COALESCE((SELECT SUM(quantity) FROM stock_levels sl
                       WHERE sl.tenant_id = p.tenant_id AND sl.product_id = p.id
                         AND sl.ownership = 'owned'), 0) AS on_hand,
            (SELECT MAX(s.sale_date) FROM sales s
               JOIN sale_lines sl2 ON sl2.sale_id = s.id
              WHERE s.tenant_id = p.tenant_id AND s.status = 'completed' AND sl2.product_id = p.id
                AND s.sale_date <= ?) AS last_sale,
            (SELECT MIN(l.received_date) FROM stock_layers l
              WHERE l.tenant_id = p.tenant_id AND l.product_id = p.id) AS first_received
       FROM products p
      WHERE p.tenant_id = ? AND p.active = 1 ${productExtra}
      ORDER BY p.id`,
    productParams,
  );
  const out: Record<string, unknown>[] = [];
  for (const p of products) {
    if (Number(p.on_hand) <= 0) continue;
    const base = p.last_sale ?? p.first_received;
    if (!base) continue;
    const idle = daysBetween(base, asOf);
    if (idle < threshold) continue;
    const levelRows = rows<{ quantity: number; avg_cost: string }>(
      db,
      `SELECT quantity, avg_cost FROM stock_levels
        WHERE tenant_id = ? AND product_id = ? AND ownership = 'owned'`,
      [tenantId, p.id],
    );
    let value: Dec = '0';
    for (const l of levelRows) value = decAdd(value, decMul(String(l.quantity), l.avg_cost));
    out.push({
      code: p.code, name: p.name, onHand: Number(p.on_hand),
      value,
      lastActivity: base, idleDays: idle,
    });
  }
  out.sort((a, b) => Number(b.idleDays) - Number(a.idleDays));
  return {
    report: 'slow-moving',
    title: `Slow-moving products (≥ ${threshold} days idle)`,
    columns: [R('code', 'Code'), R('name', 'Product'), R('onHand', 'On hand', 'right'), R('value', 'Value', 'right'), R('lastActivity', 'Last activity'), R('idleDays', 'Idle days', 'right')],
    rows: out,
    totals: { products: String(out.length) },
    meta: { asOf, threshold },
  };
}

/* --------------------------- Profit by X --------------------------------- */

function profitByProductReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const functional = getFunctionalCurrency(db, tenantId);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.productId) {
    extra += ' AND sl.product_id = ?';
    params.push(f.productId);
  }
  if (f.categoryId) {
    extra += ' AND p.category_id = ?';
    params.push(f.categoryId);
  }
  // revenue only from functional-currency sales keeps the fold exact (no fx ratio)
  const list = rows<{ product_id: number; code: string; name: string; revenue: string; cogs: string; excluded: number }>(
    db,
    `SELECT sl.product_id, p.code, p.name,
            SUM(CASE WHEN s.currency = ? THEN CAST(sl.line_total AS REAL) ELSE 0 END) AS revenue,
            SUM(CAST(sl.cogs AS REAL)) AS cogs,
            SUM(CASE WHEN s.currency <> ? THEN 1 ELSE 0 END) AS excluded
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       JOIN products p ON p.id = sl.product_id
      WHERE s.tenant_id = ? AND s.status = 'completed' AND s.sale_date >= ? AND s.sale_date <= ?
        AND sl.product_id IS NOT NULL ${extra}
      GROUP BY sl.product_id
      ORDER BY p.code`,
    [functional, functional, ...params],
  );
  // exact decimal re-fold per product (REAL above is only for grouping; re-sum exactly)
  const exact = list.map((r) => {
    const exactRows = rows<{ line_total: string; cogs: string; cur: string }>(
      db,
      `SELECT sl.line_total, sl.cogs, s.currency AS cur FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
        WHERE s.tenant_id = ? AND s.status = 'completed' AND s.sale_date >= ? AND s.sale_date <= ?
          AND sl.product_id = ?`,
      [tenantId, from, to, r.product_id],
    );
    let revenue: Dec = '0';
    let cogs: Dec = '0';
    for (const e of exactRows) {
      if (e.cur === functional) revenue = decAdd(revenue, e.line_total);
      cogs = decAdd(cogs, e.cogs);
    }
    return { code: r.code, name: r.name, revenue, cogs, profit: decSub(revenue, cogs) };
  });
  let tr: Dec = '0';
  let tc: Dec = '0';
  for (const r of exact) {
    tr = decAdd(tr, r.revenue);
    tc = decAdd(tc, r.cogs);
  }
  return {
    report: 'profit-by-product',
    title: 'Profit by product',
    columns: [R('code', 'Code'), R('name', 'Product'), R('revenue', 'Revenue', 'right'), R('cogs', 'COGS', 'right'), R('profit', 'Gross profit', 'right')],
    rows: exact.map((r) => ({ code: r.code, name: r.name, revenue: r.revenue, cogs: r.cogs, profit: r.profit })),
    totals: { revenue: tr, cogs: tc, grossProfit: decSub(tr, tc) },
    meta: { from, to, currency: functional },
  };
}

function profitByCategoryReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const base = profitByProductReport(db, tenantId, f);
  const byCat = new Map<string, { revenue: Dec; cogs: Dec }>();
  for (const row of base.rows) {
    const p = one<{ category_id: number | null; name: string | null }>(
      db,
      'SELECT category_id, (SELECT name FROM product_categories WHERE id = products.category_id) AS name FROM products WHERE code = ? AND tenant_id = ?',
      [String(row.code), tenantId],
    );
    const key = p?.category_id != null ? String(p.name ?? p.category_id) : 'Uncategorised';
    const cur = byCat.get(key) ?? { revenue: '0' as Dec, cogs: '0' as Dec };
    cur.revenue = decAdd(cur.revenue, String(row.revenue));
    cur.cogs = decAdd(cur.cogs, String(row.cogs));
    byCat.set(key, cur);
  }
  let tr: Dec = '0';
  let tc: Dec = '0';
  const out = [...byCat.entries()].map(([name, v]) => {
    tr = decAdd(tr, v.revenue);
    tc = decAdd(tc, v.cogs);
    return { category: name, revenue: v.revenue, cogs: v.cogs, profit: decSub(v.revenue, v.cogs) };
  });
  return {
    report: 'profit-by-category',
    title: 'Profit by category',
    columns: [R('category', 'Category'), R('revenue', 'Revenue', 'right'), R('cogs', 'COGS', 'right'), R('profit', 'Gross profit', 'right')],
    rows: out,
    totals: { revenue: tr, cogs: tc, grossProfit: decSub(tr, tc) },
    meta: base.meta,
  };
}

/* -------------------------- Employee sales ------------------------------- */

function employeeSalesReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const list = rows<{ created_by: number | null; employee: string | null; email: string | null; n: number; total: string }>(
    db,
    `SELECT s.created_by,
            e.name AS employee, u.email,
            COUNT(*) AS n, '' AS total
       FROM sales s
       LEFT JOIN users u ON u.id = s.created_by
       LEFT JOIN employees e ON e.user_id = s.created_by AND e.tenant_id = s.tenant_id
      WHERE s.tenant_id = ? AND s.status = 'completed' AND s.sale_date >= ? AND s.sale_date <= ?
      GROUP BY s.created_by`,
    [tenantId, from, to],
  );
  const out = list.map((r) => {
    const totals = rows<{ v: string }>(
      db,
      `SELECT total_func AS v FROM sales
        WHERE tenant_id = ? AND status = 'completed' AND sale_date >= ? AND sale_date <= ?
          AND ${r.created_by == null ? 'created_by IS NULL' : 'created_by = ?'}`,
      r.created_by == null ? [tenantId, from, to] : [tenantId, from, to, r.created_by],
    );
    return {
      employee: r.employee ?? r.email ?? 'Unknown',
      salesCount: Number(r.n),
      revenue: fold(totals.map((t) => t.v)),
    };
  });
  return {
    report: 'employee-sales',
    title: 'Employee sales',
    columns: [R('employee', 'Employee'), R('salesCount', 'Sales', 'right'), R('revenue', 'Revenue', 'right')],
    rows: out,
    totals: { revenue: fold(out.map((o) => String(o.revenue))), salesCount: String(out.reduce((a, o) => a + o.salesCount, 0)) },
    meta: { from, to, currency: getFunctionalCurrency(db, tenantId) },
  };
}

/* ------------------------------ Expenses --------------------------------- */

function expensesReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.categoryId) {
    extra += ' AND e.category_id = ?';
    params.push(f.categoryId);
  }
  const list = rows<{
    id: number; date: string; category: string; description: string; amount: string;
    currency: string; status: string; kind: string;
  }>(
    db,
    `SELECT e.id, e.date, c.name AS category, e.description, e.amount, e.currency, e.status, e.kind
       FROM expenses e JOIN expense_categories c ON c.id = e.category_id
      WHERE e.tenant_id = ? AND e.date >= ? AND e.date <= ? ${extra}
      ORDER BY e.date, e.id`,
    params,
  );
  // functional total straight from the ledger (expense postings)
  const funcRows = rows<{ v: string }>(
    db,
    `SELECT jl.amount_func AS v FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
        AND je.source_module = 'expense' AND a.type = 'expense'
        AND je.entry_date >= ? AND je.entry_date <= ?`,
    [tenantId, from, to],
  );
  return {
    report: 'expenses',
    title: 'Expenses report',
    columns: [R('date', 'Date'), R('category', 'Category'), R('description', 'Description'), R('amount', 'Amount', 'right'), R('currency', 'Currency'), R('status', 'Status'), R('kind', 'Kind')],
    rows: list as unknown as Record<string, unknown>[],
    totals: { functionalTotal: fold(funcRows.map((v) => v.v)), count: String(list.length) },
    meta: { from, to, currency: getFunctionalCurrency(db, tenantId) },
  };
}

/* ----------------------- Capital & partner statements -------------------- */

function capitalDrawingsReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  // Ledger-driven (capital_events is not populated by the app): contributions,
  // distributions and owner drawings come straight from posted journal entries.
  const entries = rows<{ id: number; entry_date: string; source_module: string; description: string }>(
    db,
    `SELECT je.id, je.entry_date, je.source_module, je.description
       FROM journal_entries je
      WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
        AND je.source_module IN ('capital','distribution','drawings')
        AND je.entry_date >= ? AND je.entry_date <= ?
      ORDER BY je.entry_date, je.id`,
    [tenantId, from, to],
  );
  const out: Record<string, unknown>[] = [];
  let contributions: Dec = '0';
  let distributions: Dec = '0';
  let drawingsTotal: Dec = '0';
  for (const je of entries) {
    const lines = rows<{
      side: string; amount_func: string; code: string; name: string; subtype: string;
      party_type: string | null; party_id: number | null;
    }>(
      db,
      `SELECT jl.side, jl.amount_func, a.code, a.name, a.subtype, jl.party_type, jl.party_id
         FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.entry_id = ?`,
      [je.id],
    );
    for (const l of lines) {
      const partyName = l.party_type === 'partner' && l.party_id != null
        ? (one<{ name: string }>(db, 'SELECT name FROM partners WHERE id = ?', [l.party_id])?.name ?? '')
        : '';
      if (je.source_module === 'capital' && l.side === 'credit' && (l.subtype === 'capital' || l.subtype === 'partner')) {
        contributions = decAdd(contributions, l.amount_func);
        out.push({ date: je.entry_date, type: 'contribution', party: partyName || 'Owner', amount: l.amount_func, note: je.description });
      } else if (je.source_module === 'distribution' && l.side === 'debit' && (l.subtype === 'partner' || l.subtype === 'capital')) {
        distributions = decAdd(distributions, l.amount_func);
        out.push({ date: je.entry_date, type: 'distribution', party: partyName || 'Owner', amount: l.amount_func, note: je.description });
      } else if (je.source_module === 'drawings' && l.side === 'debit' && l.subtype === 'drawings') {
        drawingsTotal = decAdd(drawingsTotal, l.amount_func);
        out.push({ date: je.entry_date, type: 'drawing', party: partyName || 'Owner', amount: l.amount_func, note: je.description });
      }
    }
  }
  out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return {
    report: 'capital-drawings',
    title: "Capital & owner's drawings",
    columns: [R('date', 'Date'), R('type', 'Type'), R('party', 'Partner/Owner'), R('amount', 'Amount', 'right'), R('note', 'Note')],
    rows: out,
    totals: { contributions, distributions, drawings: drawingsTotal },
    meta: { from, to, currency: getFunctionalCurrency(db, tenantId), source: 'ledger' },
  };
}

function partnerStatementReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const partners = rows<{ id: number; name: string }>(
    db,
    'SELECT id, name FROM partners WHERE tenant_id = ? ORDER BY id',
    [tenantId],
  );
  const out = partners.map((p) => {
    // party-tagged journal lines are the partner's capital account movements
    const lines = rows<{ side: string; amount_func: string; entry_date: string }>(
      db,
      `SELECT jl.side, jl.amount_func, je.entry_date
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
          AND jl.party_type = 'partner' AND jl.party_id = ?
          AND je.entry_date >= ? AND je.entry_date <= ?
        ORDER BY je.entry_date, je.id`,
      [tenantId, p.id, from, to],
    );
    let contributed: Dec = '0';
    let distributed: Dec = '0';
    for (const l of lines) {
      if (l.side === 'credit') contributed = decAdd(contributed, l.amount_func);
      else distributed = decAdd(distributed, l.amount_func);
    }
    return {
      partner: p.name,
      contributions: contributed,
      distributions: distributed,
      balance: decSub(contributed, distributed),
      events: lines.length,
    };
  });
  return {
    report: 'partner-statement',
    title: 'Partner statement',
    columns: [R('partner', 'Partner'), R('contributions', 'Contributions', 'right'), R('distributions', 'Distributions', 'right'), R('balance', 'Balance', 'right'), R('events', 'Entries', 'right')],
    rows: out as unknown as Record<string, unknown>[],
    totals: {
      contributions: fold(out.map((o) => o.contributions)),
      distributions: fold(out.map((o) => o.distributions)),
      balance: fold(out.map((o) => o.balance)),
    },
    meta: { from, to, currency: getFunctionalCurrency(db, tenantId) },
  };
}

/* ------------------- Warranty / repair / trading / fx --------------------- */

function warrantyReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.status) {
    extra += ' AND w.status = ?';
    params.push(f.status);
  }
  if (f.productId) {
    extra += ' AND w.product_id = ?';
    params.push(f.productId);
  }
  const list = rows<{
    warranty_no: number; serial: string; type: string; status: string; product_name: string;
    start_date: string; expiry_date: string; claim_count: number; supplier_name: string | null;
  }>(
    db,
    `SELECT w.warranty_no, w.serial, w.type, w.status, p.name AS product_name,
            w.start_date, w.expiry_date, w.claim_count, s.name AS supplier_name
       FROM warranties w
       JOIN products p ON p.id = w.product_id
       LEFT JOIN suppliers s ON s.id = w.supplier_id
      WHERE w.tenant_id = ? AND w.start_date >= ? AND w.start_date <= ? ${extra}
      ORDER BY w.start_date, w.warranty_no`,
    params,
  );
  const byType: Record<string, number> = { store: 0, manufacturer: 0, supplier: 0, warranty_replacement: 0 };
  for (const r of list) byType[r.type] = (byType[r.type] ?? 0) + 1;
  const claims = rows<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM warranty_claims cl
       JOIN warranties w ON w.id = cl.warranty_id
      WHERE cl.tenant_id = ? AND cl.date >= ? AND cl.date <= ?`,
    [tenantId, from, to],
  );
  return {
    report: 'warranty',
    title: 'Warranty report',
    columns: [R('warranty_no', 'Card #', 'right'), R('serial', 'Serial'), R('product_name', 'Product'), R('type', 'Type'), R('status', 'Status'), R('start_date', 'Start'), R('expiry_date', 'Expiry'), R('claim_count', 'Claims', 'right'), R('supplier_name', 'Supplier')],
    rows: list as unknown as Record<string, unknown>[],
    totals: { cards: String(list.length), claimsInRange: String(claims[0]?.n ?? 0) },
    meta: { from, to, byType },
  };
}

function repairReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.status) {
    extra += ' AND r.status = ?';
    params.push(f.status);
  }
  const list = rows<{
    job_no: number; customer_name: string; device_name: string; service_type: string;
    status: string; technician: string | null; estimate_amount: string | null;
    service_cost: string | null; settlement: string | null; created_at: string;
  }>(
    db,
    `SELECT r.job_no, c.name AS customer_name, r.device_name, r.service_type, r.status,
            r.technician, r.estimate_amount, r.service_cost, r.settlement, r.created_at
       FROM repair_jobs r JOIN customers c ON c.id = r.customer_id
      WHERE r.tenant_id = ? AND substr(r.created_at, 1, 10) >= ? AND substr(r.created_at, 1, 10) <= ? ${extra}
      ORDER BY r.job_no`,
    params,
  );
  const byStatus: Record<string, number> = {};
  for (const r of list) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  let revenue: Dec = '0';
  for (const r of list) {
    if ((r.status === 'paid' || r.status === 'delivered') && r.service_cost) revenue = decAdd(revenue, r.service_cost);
  }
  return {
    report: 'repair',
    title: 'Repair report',
    columns: [R('job_no', 'Job #', 'right'), R('customer_name', 'Customer'), R('device_name', 'Device'), R('service_type', 'Service'), R('status', 'Status'), R('technician', 'Technician'), R('estimate_amount', 'Estimate', 'right'), R('service_cost', 'Service cost', 'right'), R('settlement', 'Settlement')],
    rows: list as unknown as Record<string, unknown>[],
    totals: { jobs: String(list.length), serviceRevenue: revenue },
    meta: { from, to, byStatus },
  };
}

function tradingReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const params: unknown[] = [tenantId, from, to];
  let extra = '';
  if (f.status) {
    extra += ' AND t.settlement_status = ?';
    params.push(f.status);
  }
  const list = rows<{
    trade_no: number; trade_date: string; trade_type: string; shop_name: string;
    product_name: string | null; quantity: number; amount_received: string; amount_paid: string;
    receivable: string; payable: string; settlement_status: string;
  }>(
    db,
    `SELECT t.trade_no, t.trade_date, t.trade_type, sh.name AS shop_name, p.name AS product_name,
            t.quantity, t.amount_received, t.amount_paid, t.receivable, t.payable, t.settlement_status
       FROM quick_trades t
       JOIN shops sh ON sh.id = t.shop_id
       LEFT JOIN products p ON p.id = t.product_id
      WHERE t.tenant_id = ? AND t.trade_date >= ? AND t.trade_date <= ? ${extra}
      ORDER BY t.trade_date, t.trade_no`,
    params,
  );
  let receivable: Dec = '0';
  let payable: Dec = '0';
  for (const r of list) {
    receivable = decAdd(receivable, r.receivable);
    payable = decAdd(payable, r.payable);
  }
  const openCount = list.filter((r) => r.settlement_status !== 'settled').length;
  const interAr = rows<{ v: string }>(
    db,
    `SELECT COALESCE(GROUP_CONCAT(CASE WHEN jl.side='debit' THEN jl.amount_func END), '') AS v
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.tenant_id = ? AND je.status IN ('posted','reversed') AND a.code = '1170'`,
    [tenantId],
  );
  const interAp = rows<{ v: string }>(
    db,
    `SELECT COALESCE(GROUP_CONCAT(CASE WHEN jl.side='credit' THEN jl.amount_func END), '') AS v
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.tenant_id = ? AND je.status IN ('posted','reversed') AND a.code = '2170'`,
    [tenantId],
  );
  const splitDec = (s: string): Dec => fold(s.split(',').filter(Boolean));
  return {
    report: 'trading',
    title: 'Inter-store trading report',
    columns: [R('trade_no', 'Trade #', 'right'), R('trade_date', 'Date'), R('trade_type', 'Type'), R('shop_name', 'Shop'), R('product_name', 'Product'), R('quantity', 'Qty', 'right'), R('amount_received', 'Received', 'right'), R('amount_paid', 'Paid', 'right'), R('receivable', 'Receivable', 'right'), R('payable', 'Payable', 'right'), R('settlement_status', 'Settlement')],
    rows: list as unknown as Record<string, unknown>[],
    totals: { receivable, payable, openCount: String(openCount), count: String(list.length) },
    meta: {
      from, to, currency: getFunctionalCurrency(db, tenantId),
      interShopReceivable: fold(interAr.map((r) => r.v).map(splitDec)),
      interShopPayable: fold(interAp.map((r) => r.v).map(splitDec)),
    },
  };
}

function fxReport(db: Db, tenantId: number, f: ReportFilters): ReportResult {
  const [from, to] = range(f);
  const functional = getFunctionalCurrency(db, tenantId);
  const list = rows<{
    entry_date: string; entry_no: number; description: string; currency: string;
    amount: string; fx_rate: string | null; amount_func: string;
  }>(
    db,
    `SELECT je.entry_date, je.entry_no, je.description, jl.currency, jl.amount, jl.fx_rate, jl.amount_func
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.tenant_id = ? AND je.status IN ('posted','reversed')
        AND je.entry_date >= ? AND je.entry_date <= ?
        AND jl.fx_rate IS NOT NULL AND jl.currency <> ?
      ORDER BY je.entry_date, je.id`,
    [tenantId, from, to, functional],
  );
  const rates = rows<{ rate_date: string; currency: string; rate: string }>(
    db,
    'SELECT rate_date, currency, rate FROM fx_rates WHERE tenant_id = ? ORDER BY rate_date DESC, currency LIMIT 100',
    [tenantId],
  );
  return {
    report: 'fx',
    title: 'Foreign exchange report',
    columns: [R('entry_date', 'Date'), R('entry_no', 'Entry #', 'right'), R('description', 'Description'), R('currency', 'Currency'), R('amount', 'Amount', 'right'), R('fx_rate', 'Rate', 'right'), R('amount_func', 'Functional', 'right')],
    rows: list as unknown as Record<string, unknown>[],
    totals: { lines: String(list.length) },
    meta: {
      from, to, currency: functional,
      rates: rates.map((r) => ({ date: r.rate_date, currency: r.currency, rate: r.rate })),
    },
  };
}

/* ------------------------------ Registry --------------------------------- */

const BUILDERS: Record<string, (db: Db, tenantId: number, f: ReportFilters) => ReportResult> = {
  sales: salesReport,
  purchases: purchasesReport,
  returns: returnsReport,
  profit: profitReport,
  'income-statement': incomeStatementReport,
  'balance-sheet': balanceSheetReport,
  'trial-balance': trialBalanceReport,
  'general-ledger': generalLedgerReport,
  'cash-flow': cashFlowReport,
  'ar-aging': (db, t, f) => agingReport(db, t, f, 'ar'),
  'ap-aging': (db, t, f) => agingReport(db, t, f, 'ap'),
  'inventory-valuation': inventoryValuationReport,
  'inventory-movement': inventoryMovementReport,
  'stock-aging': stockAgingReport,
  'best-selling': bestSellingReport,
  'slow-moving': slowMovingReport,
  'profit-by-product': profitByProductReport,
  'profit-by-category': profitByCategoryReport,
  'employee-sales': employeeSalesReport,
  expenses: expensesReport,
  'capital-drawings': capitalDrawingsReport,
  'partner-statement': partnerStatementReport,
  warranty: warrantyReport,
  repair: repairReport,
  trading: tradingReport,
  fx: fxReport,
};

export const REPORT_NAMES = Object.keys(BUILDERS);

export function runReport(db: Db, tenantId: number, name: string, f: ReportFilters): ReportResult {
  const build = BUILDERS[name];
  if (!build) throw new AccountingError('report_not_found', 404);
  return build(db, tenantId, f);
}
