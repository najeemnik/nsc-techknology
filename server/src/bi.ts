import { type Db } from './db.js';
import { getFunctionalCurrency } from './accounting.js';
import { addDays } from './automation.js';

/**
 * Smart BI (Phase 8): database-backed analytics over recorded business data.
 * Every figure is labelled `actual` (derived from stored records) or
 * `estimate` (forecast/projection/threshold rule) — nothing is invented and
 * nothing here writes to the books.
 */

export type Kind = 'actual' | 'estimate';

export interface BiItem {
  [k: string]: unknown;
  kind: Kind;
}

export interface BiResult {
  asOf: string;
  currency: string;
  items: BiItem[];
}

function today(db: Db): string {
  const r = db.prepare(`SELECT date('now') AS d`).get() as { d: string };
  return r.d;
}

/** On-hand quantity + recorded stock value per product (stock_levels). */
function stockLevels(db: Db, tenantId: number): Map<number, { onHand: number; value: number }> {
  const rows = db
    .prepare(
      `SELECT product_id,
              SUM(CAST(quantity AS REAL)) AS on_hand,
              SUM(CAST(quantity AS REAL) * CAST(avg_cost AS REAL)) AS avg_value
         FROM stock_levels WHERE tenant_id = ? GROUP BY product_id`,
    )
    .all(tenantId) as unknown as { product_id: number; on_hand: number; avg_value: number }[];
  const layers = db
    .prepare(
      `SELECT product_id, SUM(CAST(remaining_qty AS REAL) * CAST(unit_cost AS REAL)) AS value
         FROM stock_layers WHERE tenant_id = ? GROUP BY product_id`,
    )
    .all(tenantId) as unknown as { product_id: number; value: number }[];
  const layerMap = new Map(layers.map((l) => [l.product_id, l.value]));
  return new Map(
    rows.map((r) => [
      r.product_id,
      { onHand: r.on_hand, value: layerMap.get(r.product_id) ?? r.avg_value },
    ]),
  );
}

/* 1. Product profitability (actual: recorded revenue minus FIFO-ish cost). */
export function biProfitability(db: Db, tenantId: number): BiResult {
  const asOf = today(db);
  const rows = db
    .prepare(
      `SELECT sl.product_id, p.name,
              SUM(CAST(sl.line_total AS REAL)) AS revenue,
              SUM(CAST(sl.cogs AS REAL)) AS cogs
         FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
         LEFT JOIN products p ON p.id = sl.product_id
        WHERE s.tenant_id = ? AND s.status = 'completed'
          AND s.sale_date >= date(?, '-90 days')
          AND sl.product_id IS NOT NULL
        GROUP BY sl.product_id, p.name
        ORDER BY revenue DESC LIMIT 50`,
    )
    .all(tenantId, asOf) as unknown as {
    product_id: number;
    name: string | null;
    revenue: number;
    cogs: number;
  }[];
  const items: BiItem[] = rows.map((r) => {
    const profit = r.revenue - r.cogs;
    return {
      productId: r.product_id,
      name: r.name ?? '—',
      revenue: r.revenue.toFixed(2),
      cogs: r.cogs.toFixed(2),
      profit: profit.toFixed(2),
      marginPct: r.revenue === 0 ? null : ((profit / r.revenue) * 100).toFixed(1),
      kind: 'actual' as Kind,
    };
  });
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items };
}

/* 2. Inventory turnover (estimate:30-day COGS over average stock value). */
export function biTurnover(db: Db, tenantId: number): BiResult {
  const asOf = today(db);
  const levels = stockLevels(db, tenantId);
  const cogs30row = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(sl.cogs AS REAL)),0) AS cogs
         FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
        WHERE s.tenant_id = ? AND s.status = 'completed' AND s.sale_date >= date(?, '-30 days')`,
    )
    .get(tenantId, asOf) as { cogs: number };
  let totalCogs30 = cogs30row.cogs;
  let totalStockValue = 0;
  const items: BiItem[] = [];
  for (const lvl of levels.values()) {
    totalStockValue += lvl.value;
  }
  const monthlyTurnover = totalStockValue > 0 ? totalCogs30 / totalStockValue : 0;
  items.push({
    metric: 'inventory_turnover_30d',
    cogs30: totalCogs30.toFixed(2),
    avgStockValue: totalStockValue.toFixed(2),
    turnover: monthlyTurnover.toFixed(2),
    annualizedTurnover: (monthlyTurnover * 12).toFixed(2),
    kind: 'estimate' as Kind,
    basis: '30-day COGS ÷ current stock value (average-cost approximation)',
  });
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items };
}

/* 3. Dead stock (actual idle days from recorded sales/trades). */
export function biDeadStock(db: Db, tenantId: number): BiResult {
  const asOf = today(db);
  const levels = stockLevels(db, tenantId);
  const rows = db
    .prepare(
      `SELECT p.id, p.name,
              (SELECT MAX(d) FROM (
                 SELECT MAX(s.sale_date) AS d FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
                  WHERE s.tenant_id = p.tenant_id AND sl.product_id = p.id AND s.status='completed'
                 UNION ALL
                 SELECT MAX(t.trade_date) FROM quick_trades t
                  WHERE t.tenant_id = p.tenant_id AND t.product_id = p.id)
               ) AS last_move
         FROM products p
        WHERE p.tenant_id = ? AND p.active = 1 AND CAST(p.on_hand AS REAL) > 0
          AND NOT EXISTS (
            SELECT 1 FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
             WHERE s.tenant_id = p.tenant_id AND sl.product_id = p.id
               AND s.status='completed' AND s.sale_date >= date(?, '-90 days'))
        LIMIT 100`,
    )
    .all(tenantId, asOf) as unknown as {
    id: number;
    name: string;
    last_move: string | null;
  }[];
  const items: BiItem[] = rows.map((r) => ({
    productId: r.id,
    name: r.name,
    onHand: levels.get(r.id)?.onHand ?? 0,
    stockValue: (levels.get(r.id)?.value ?? 0).toFixed(2),
    lastMove: r.last_move,
    idleDays: r.last_move ? Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${r.last_move}T00:00:00Z`)) / 86_400_000) : null,
    kind: 'actual' as Kind,
  }));
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items };
}

/* 4. Purchasing suggestions (estimate from actual 30-day sales velocity). */
export function biPurchasing(db: Db, tenantId: number): BiResult {
  const asOf = today(db);
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT p.id, p.name,
                COALESCE((SELECT SUM(st.quantity) FROM stock_levels st
                           WHERE st.tenant_id = p.tenant_id AND st.product_id = p.id), 0) AS on_hand,
                CAST(p.min_stock AS REAL) AS min_stock,
                COALESCE((SELECT SUM(CAST(sl.quantity AS REAL)) FROM sale_lines sl
                   JOIN sales s ON s.id = sl.sale_id
                  WHERE s.tenant_id = p.tenant_id AND sl.product_id = p.id
                    AND s.status='completed' AND s.sale_date >= date(?, '-30 days')), 0) AS sold30
           FROM products p
          WHERE p.tenant_id = ? AND p.active = 1)
        WHERE sold30 > 0 OR on_hand <= min_stock
        LIMIT 100`,
    )
    .all(asOf, tenantId) as unknown as {
    id: number;
    name: string;
    on_hand: number;
    min_stock: number;
    sold30: number;
  }[];
  const items: BiItem[] = [];
  for (const r of rows) {
    const daily = r.sold30 / 30;
    const coverDays = daily > 0 ? r.on_hand / daily : Infinity;
    const targetQty = Math.ceil(daily * 30);
    const suggest = Math.max(0, targetQty - r.on_hand);
    if (r.sold30 === 0 && r.on_hand > r.min_stock) continue;
    if (suggest <= 0 && r.on_hand > r.min_stock) continue;
    items.push({
      productId: r.id,
      name: r.name,
      onHand: r.on_hand,
      minStock: r.min_stock,
      avgDailySales: daily.toFixed(2),
      coverDays: Number.isFinite(coverDays) ? Math.round(coverDays) : null,
      suggestedQty: suggest > 0 ? suggest : Math.max(0, Math.ceil(r.min_stock - r.on_hand)),
      kind: 'estimate' as Kind,
      basis: '30-day sales velocity vs on-hand and minimum stock',
    });
  }
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items };
}

/* 5. Supplier price comparison (actual purchase records per product). */
export function biSupplierPrices(db: Db, tenantId: number): BiResult {
  const asOf = today(db);
  const rows = db
    .prepare(
      `SELECT pl.product_id, p.name, s.name AS supplier,
              CAST(pl.unit_cost AS REAL) AS price, pu.purchase_date AS date
         FROM purchase_lines pl
         JOIN purchases pu ON pu.id = pl.purchase_id
         JOIN suppliers s ON s.id = pu.supplier_id
         LEFT JOIN products p ON p.id = pl.product_id
        WHERE pu.tenant_id = ? AND pu.status != 'cancelled'
          AND pl.product_id > 0
        ORDER BY pl.product_id, pu.purchase_date DESC`,
    )
    .all(tenantId) as unknown as {
    product_id: number;
    name: string | null;
    supplier: string;
    price: number;
    date: string;
  }[];
  const byProduct = new Map<number, { name: string | null; suppliers: Map<string, { min: number; max: number; last: string; lastPrice: number }> }>();
  for (const r of rows) {
    let entry = byProduct.get(r.product_id);
    if (!entry) {
      entry = { name: r.name, suppliers: new Map() };
      byProduct.set(r.product_id, entry);
    }
    const sup = entry.suppliers.get(r.supplier) ?? { min: r.price, max: r.price, last: r.date, lastPrice: r.price };
    sup.min = Math.min(sup.min, r.price);
    sup.max = Math.max(sup.max, r.price);
    if (r.date >= sup.last) {
      sup.last = r.date;
      sup.lastPrice = r.price;
    }
    entry.suppliers.set(r.supplier, sup);
  }
  const items: BiItem[] = [];
  for (const [productId, entry] of byProduct) {
    if (entry.suppliers.size < 1) continue;
    const prices = [...entry.suppliers.values()].map((s) => s.lastPrice);
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    items.push({
      productId,
      name: entry.name ?? '—',
      suppliers: [...entry.suppliers.entries()].map(([name, s]) => ({
        supplier: name,
        minPrice: s.min.toFixed(2),
        maxPrice: s.max.toFixed(2),
        lastPrice: s.lastPrice.toFixed(2),
        lastDate: s.last,
      })),
      bestPrice: min.toFixed(2),
      worstPrice: max.toFixed(2),
      spreadPct: max > 0 ? (((max - min) / max) * 100).toFixed(1) : '0.0',
      kind: 'actual' as Kind,
    });
  }
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items: items.slice(0, 50) };
}

/* 6. Sales trends (actual history + simple estimate for next month). */
export function biTrends(db: Db, tenantId: number): BiResult {
  const asOf = today(db);
  const sales = db
    .prepare(
      `SELECT strftime('%Y-%m', sale_date) AS month, SUM(CAST(total_func AS REAL)) AS total
         FROM sales WHERE tenant_id = ? AND status='completed' AND sale_date >= date(?, '-180 days')
        GROUP BY month ORDER BY month`,
    )
    .all(tenantId, asOf) as unknown as { month: string; total: number }[];
  const expenses = db
    .prepare(
      `SELECT strftime('%Y-%m', date) AS month, SUM(CAST(amount AS REAL)) AS total
         FROM expenses WHERE tenant_id = ? AND status IN ('approved','paid') AND date >= date(?, '-180 days')
        GROUP BY month ORDER BY month`,
    )
    .all(tenantId, asOf) as unknown as { month: string; total: number }[];
  const expMap = new Map(expenses.map((e) => [e.month, e.total]));
  const items: BiItem[] = sales.map((s) => ({
    month: s.month,
    sales: s.total.toFixed(2),
    expenses: (expMap.get(s.month) ?? 0).toFixed(2),
    kind: 'actual' as Kind,
  }));
  if (sales.length >= 2) {
    const last3 = sales.slice(-3);
    const avg = last3.reduce((s, m) => s + m.total, 0) / last3.length;
    const prev = sales[sales.length - 2].total;
    const growth = prev > 0 ? (sales[sales.length - 1].total - prev) / prev : 0;
    const projected = avg * (1 + growth);
    items.push({
      month: 'next',
      projectedSales: projected.toFixed(2),
      kind: 'estimate' as Kind,
      basis: '3-month average × last month-over-month growth',
    });
  }
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items };
}

/* 7. Cash-flow forecast (actual open obligations + expected collections). */
export function biCashflow(db: Db, tenantId: number): BiResult {
  const asOf = today(db);
  const horizon = addDays(asOf, 30);
  const receivable = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(s.total_func AS REAL) - CAST(s.paid_func AS REAL)),0) AS total
         FROM sales s
        WHERE s.tenant_id = ? AND s.status='completed'
          AND s.payment_mode IN ('credit','partial','installment')
          AND CAST(s.total_func AS REAL) > CAST(s.paid_func AS REAL)
          AND date(COALESCE(s.due_date, s.sale_date)) BETWEEN ? AND ?`,
    )
    .get(tenantId, asOf, horizon) as { total: number };
  const payable = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(p.total_func AS REAL) - CAST(p.paid_func AS REAL)),0) AS total
         FROM purchases p
        WHERE p.tenant_id = ? AND p.status IN ('unpaid','partial')
          AND CAST(p.total_func AS REAL) > CAST(p.paid_func AS REAL)
          AND p.due_date IS NOT NULL AND p.due_date BETWEEN ? AND ?`,
    )
    .get(tenantId, asOf, horizon) as { total: number };
  const salaryDue = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(net AS REAL)),0) AS total FROM salary_payments
        WHERE tenant_id = ? AND status='due' AND due_date BETWEEN ? AND ?`,
    )
    .get(tenantId, asOf, horizon) as { total: number };
  const cash = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN jl.side='debit' THEN CAST(jl.amount_func AS REAL)
                                ELSE -CAST(jl.amount_func AS REAL) END),0) AS total
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.tenant_id = ? AND je.status='posted' AND je.reversal_of IS NULL
          AND a.subtype = 'cash'`,
    )
    .get(tenantId) as { total: number };
  const items: BiItem[] = [
    { label: 'cash_on_hand', amount: (cash.total ?? 0).toFixed(2), kind: 'actual' as Kind },
    {
      label: 'expected_collections_30d',
      amount: receivable.total.toFixed(2),
      kind: 'estimate' as Kind,
      basis: 'open credit sales due within 30 days',
    },
    {
      label: 'due_supplier_payments_30d',
      amount: payable.total.toFixed(2),
      kind: 'estimate' as Kind,
      basis: 'open credit purchases due within 30 days',
    },
    {
      label: 'salary_due_30d',
      amount: salaryDue.total.toFixed(2),
      kind: 'estimate' as Kind,
      basis: 'salary payments marked due within 30 days',
    },
    {
      label: 'projected_net_30d',
      amount: (receivable.total - payable.total - salaryDue.total).toFixed(2),
      kind: 'estimate' as Kind,
      basis: 'expected collections minus due payments and salaries',
    },
  ];
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items };
}

/* 8. Customer payment risk (actual overdue components; band is a rule). */
export function biRisk(db: Db, tenantId: number): BiResult {
  const asOf = today(db);
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT c.id, c.name,
                COALESCE((SELECT SUM(CAST(s.total_func AS REAL) - CAST(s.paid_func AS REAL))
                   FROM sales s
                  WHERE s.tenant_id = c.tenant_id AND s.customer_id = c.id AND s.status='completed'
                    AND s.payment_mode IN ('credit','partial','installment')
                    AND CAST(s.total_func AS REAL) > CAST(s.paid_func AS REAL)),0) AS debt,
                COALESCE((SELECT SUM(CAST(s.total_func AS REAL) - CAST(s.paid_func AS REAL))
                   FROM sales s
                  WHERE s.tenant_id = c.tenant_id AND s.customer_id = c.id AND s.status='completed'
                    AND s.payment_mode IN ('credit','partial','installment')
                    AND CAST(s.total_func AS REAL) > CAST(s.paid_func AS REAL)
                    AND date(COALESCE(s.due_date, s.sale_date)) < date(?)),0) AS overdue,
                COALESCE((SELECT MAX(CAST(julianday(date(?)) - julianday(date(COALESCE(s.due_date, s.sale_date))) AS INTEGER))
                   FROM sales s
                  WHERE s.tenant_id = c.tenant_id AND s.customer_id = c.id AND s.status='completed'
                    AND s.payment_mode IN ('credit','partial','installment')
                    AND CAST(s.total_func AS REAL) > CAST(s.paid_func AS REAL)),0) AS oldest_overdue
           FROM customers c
          WHERE c.tenant_id = ?
      ) WHERE debt > 0
        ORDER BY overdue DESC, debt DESC LIMIT 50`,
    )
    .all(asOf, asOf, tenantId) as unknown as {
    id: number;
    name: string;
    debt: number;
    overdue: number;
    oldest_overdue: number;
  }[];
  const items: BiItem[] = rows.map((r) => {
    const band = r.overdue <= 0 ? 'low' : r.oldest_overdue > 30 || r.overdue > r.debt * 0.5 ? 'high' : 'medium';
    return {
      customerId: r.id,
      name: r.name,
      debt: r.debt.toFixed(2),
      overdue: r.overdue.toFixed(2),
      oldestOverdueDays: r.oldest_overdue ?? 0,
      riskBand: band,
      kind: 'estimate' as Kind,
      basis: 'band is a rule over actual debt and overdue amounts',
      actualDebtKind: 'actual' as Kind,
    };
  });
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items };
}

/* 9. Expense anomalies (actual amounts vs actual category averages). */
export function biExpenseAnomalies(db: Db, tenantId: number, multiplier = 3): BiResult {
  const asOf = today(db);
  const avg = db
    .prepare(
      `SELECT e.category_id, COALESCE(AVG(CAST(e.amount AS REAL)),0) AS avg
         FROM expenses e
        WHERE e.tenant_id = ? AND e.status IN ('pending','approved','paid')
          AND e.date >= date(?, '-90 days') AND e.date < ?
        GROUP BY e.category_id`,
    )
    .all(tenantId, asOf, asOf) as unknown as { category_id: number; avg: number }[];
  const avgMap = new Map(avg.map((a) => [a.category_id, a.avg]));
  const rows = db
    .prepare(
      `SELECT e.id, e.amount, e.date, e.description, c.name AS category, e.category_id
         FROM expenses e LEFT JOIN expense_categories c ON c.id = e.category_id
        WHERE e.tenant_id = ? AND e.status IN ('pending','approved','paid')
          AND e.date >= date(?, '-30 days')
        ORDER BY CAST(e.amount AS REAL) DESC LIMIT 100`,
    )
    .all(tenantId, asOf) as unknown as {
    id: number;
    amount: string;
    date: string;
    note: string | null;
    category: string | null;
    category_id: number;
  }[];
  const items: BiItem[] = rows
    .map((r) => {
      const base = avgMap.get(r.category_id) ?? 0;
      const ratio = base > 0 ? Number(r.amount) / base : null;
      const flagged = ratio !== null && ratio >= multiplier;
      return {
        expenseId: r.id,
        date: r.date,
        category: r.category ?? '—',
        note: r.note,
        amount: r.amount,
        categoryAvg90d: base.toFixed(2),
        ratio: ratio === null ? null : ratio.toFixed(1),
        flagged,
        kind: 'actual' as Kind,
        rule: `flagged when amount ≥ ${multiplier}× the90-day category average`,
      };
    })
    .filter((i) => i.flagged);
  return { asOf, currency: getFunctionalCurrency(db, tenantId), items };
}

/* ------------------------- read-only Business Assistant ------------------- */

/**
 * Rule-based assistant over the same recorded data. Read-only by design:
 * it answers questions with derived facts and explicitly refuses anything
 * that would require inventing records or changing transactions.
 */
export function biAssistant(db: Db, tenantId: number, question: string): { answer: string; readOnly: true; sources: string[] } {
  const q = question.toLowerCase();
  const asOf = today(db);
  const sources: string[] = [];
  const num = (v: unknown): string => Number(v ?? 0).toFixed(2);

  if (q.includes('slow') || q.includes('dead')) {
    const dead = biDeadStock(db, tenantId);
    sources.push('cost_layers, sales, quick_trades');
    return {
      answer:
        dead.items.length === 0
          ? 'No dead stock: every in-stock product moved in the last 90 days.'
          : `${dead.items.length} product(s) have had no movement in 90 days (as of ${asOf}): ` +
            dead.items.slice(0, 5).map((i) => `${i.name} (${i.onHand} units)`).join(', ') + '.',
      readOnly: true,
      sources,
    };
  }
  if (q.includes('risk') || q.includes('overdue') || q.includes('debt')) {
    const risk = biRisk(db, tenantId);
    const overdueTotal = risk.items.reduce((s, i) => s + Number(i.overdue), 0);
    sources.push('sales, account_payments');
    const worst = risk.items.find((i) => i.riskBand === 'high');
    return {
      answer:
        `Total customer debt is ${num(risk.items.reduce((s, i) => s + Number(i.debt), 0))} ${risk.currency}, ` +
        `of which ${num(overdueTotal)} is overdue (actual figures, as of ${asOf}).` +
        (worst ? ` Highest risk: ${worst.name} with ${worst.overdue} overdue.` : ' No high-risk accounts.'),
      readOnly: true,
      sources,
    };
  }
  if (q.includes('cash') || q.includes('forecast') || q.includes('collection')) {
    const cf = biCashflow(db, tenantId);
    const get = (label: string): string => String(cf.items.find((i) => i.label === label)?.amount ?? '0.00');
    sources.push('sales, purchases, salary_payments, journal_entries');
    return {
      answer:
        `Next 30 days (estimate): expected collections ${get('expected_collections_30d')} ${cf.currency}, ` +
        `due supplier payments ${get('due_supplier_payments_30d')}, salaries ${get('salary_due_30d')} → ` +
        `projected net ${get('projected_net_30d')} ${cf.currency}. Cash on hand today: ${get('cash_on_hand')} (actual).`,
      readOnly: true,
      sources,
    };
  }
  if (q.includes('profit') || q.includes('margin')) {
    const pf = biProfitability(db, tenantId);
    const top = pf.items.find((i) => i.profit != null);
    sources.push('sales, cost_layer_links');
    return {
      answer:
        top
          ? `Top product by revenue (last 90 days, actual): ${top.name} — revenue ${top.revenue}, ` +
            `profit ${top.profit} ${pf.currency} (margin ${top.marginPct}%).`
          : 'No completed sales in the last 90 days to rank.',
      readOnly: true,
      sources,
    };
  }
  if (q.includes('stock') || q.includes('purchase') || q.includes('buy')) {
    const pu = biPurchasing(db, tenantId);
    sources.push('products, sales');
    return {
      answer:
        pu.items.length === 0
          ? 'Nothing needs purchasing right now based on 30-day sales velocity.'
          : `${pu.items.length} product(s) may need restocking (estimate): ` +
            pu.items.slice(0, 5).map((i) => `${i.name} → suggest ${i.suggestedQty}`).join(', ') + '.',
      readOnly: true,
      sources,
    };
  }
  // general overview
  const sales = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(total_func AS REAL)),0) AS total FROM sales
        WHERE tenant_id = ? AND status='completed' AND sale_date = ?`,
    )
    .get(tenantId, asOf) as { total: number };
  const exp = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(amount AS REAL)),0) AS total FROM expenses
        WHERE tenant_id = ? AND status IN ('approved','paid') AND date = ?`,
    )
    .get(tenantId, asOf) as { total: number };
  const unread = db
    .prepare(`SELECT COUNT(*) AS n FROM notifications WHERE tenant_id = ? AND read_at IS NULL`)
    .get(tenantId) as { n: number };
  sources.push('sales, expenses, notifications');
  return {
    answer:
      `Today (${asOf}, actual): sales ${num(sales.total)}, expenses ${num(exp.total)} ${getFunctionalCurrency(db, tenantId)}. ` +
      `${unread.n} unread notification(s). Ask me about profit, risk, cash flow, stock, or dead stock — ` +
      `I answer read-only from recorded data and never change transactions.`,
    readOnly: true,
    sources,
  };
}
