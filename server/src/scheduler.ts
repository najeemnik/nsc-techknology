import { type Db } from './db.js';
import {
  addDays,
  businessTimeZone,
  daysBetween,
  getAutomation,
  meetsMinimum,
  zonedNow,
  zonedToUtc,
  type AutomationConfig,
  type ZonedNow,
} from './automation.js';
import { getFunctionalCurrency } from './accounting.js';
import { notify } from './notifications.js';
import {
  DEFAULT_BACKUP_CONFIG,
  getBackupConfig,
  runBackupCycle,
} from './backup.js';

/**
 * Persistent backend scheduler (Phase 8). Every job keeps its next run in
 * `scheduler_state` so schedules survive restarts; `runDueJobs` advances due
 * jobs for every active tenant using the configured business time zone.
 * Manual runs (owner, tests) go through `force` + an explicit instant —
 * "today" is always the run instant in business time, never the host clock.
 */

export interface JobCtx {
  db: Db;
  tenantId: number;
  now: ZonedNow;
  at: Date;
  cfg: AutomationConfig;
  currency: string;
}

export interface JobDef {
  name: string;
  /** Next run strictly after `at`, in the business zone. `db` lets jobs read global config. */
  next(now: ZonedNow, at: Date, cfg: AutomationConfig, tz: string, db: Db): Date;
  run(ctx: JobCtx): Promise<void> | void;
}

/**
 * Daily encrypted database backup. The schedule/retention live in the global
 * `backup` setting; the job executes once per cycle from the lowest-numbered
 * active tenant so multi-tenant deployments do not snapshot N times.
 */
const backupJob: JobDef = {
  name: 'backup',
  next(now, at, cfg, tz, db) {
    void cfg;
    const time = (db ? getBackupConfig(db).time : DEFAULT_BACKUP_CONFIG.time) ?? '03:30';
    return nextAt(now, at, cfg, tz, time);
  },
  run({ db, tenantId }) {
    const tenants = db
      .prepare(`SELECT id FROM tenants WHERE status = 'active' ORDER BY id`)
      .all() as unknown as { id: number }[];
    if (tenants.length > 0 && tenantId !== tenants[0].id) return; // primary tenant only
    if (!getBackupConfig(db).enabled) return;
    const result = runBackupCycle('scheduled');
    if (!result.ok) throw new Error(result.error ?? 'backup failed');
  },
};

/**
 * Open AR/AP documents from the actual sales/purchases records
 * (total_func − paid_func, the same outstanding figure customers.ts uses).
 */
const OPEN_AR = `
  SELECT 'sale' AS type, s.id, s.sale_no AS doc_no, s.customer_id AS party_id, c.name AS party_name,
         s.sale_date AS date, s.due_date,
         CAST(s.total_func - s.paid_func AS TEXT) AS open_amount
    FROM sales s JOIN customers c ON c.id = s.customer_id
   WHERE s.tenant_id = ? AND s.status = 'completed'
     AND s.payment_mode IN ('credit','partial','installment')
     AND CAST(s.total_func AS REAL) > CAST(s.paid_func AS REAL)`;

const OPEN_AP = `
  SELECT 'purchase' AS type, p.id, p.purchase_no AS doc_no, p.supplier_id AS party_id, sp.name AS party_name,
         p.purchase_date AS date, p.due_date,
         CAST(p.total_func - p.paid_func AS TEXT) AS open_amount
    FROM purchases p LEFT JOIN suppliers sp ON sp.id = p.supplier_id
   WHERE p.tenant_id = ? AND p.status IN ('unpaid','partial')
     AND CAST(p.total_func AS REAL) > CAST(p.paid_func AS REAL)`;

interface OpenItem {
  type: 'sale' | 'purchase';
  id: number;
  doc_no: string | number;
  party_id: number | null;
  party_name: string | null;
  date: string;
  due_date: string | null;
  open_amount: string;
}

function openItems(db: Db, tenantId: number, kind: 'ar' | 'ap' | 'both' = 'both'): OpenItem[] {
  const out: OpenItem[] = [];
  if (kind === 'ar' || kind === 'both') {
    out.push(...(db.prepare(OPEN_AR).all(tenantId) as unknown as OpenItem[]));
  }
  if (kind === 'ap' || kind === 'both') {
    out.push(...(db.prepare(OPEN_AP).all(tenantId) as unknown as OpenItem[]));
  }
  return out;
}

function itemDue(it: OpenItem): string {
  return it.due_date ?? it.date;
}

/* --------------------------- schedule helpers --------------------------- */

function dowOf(date: string, tz: string): number {
  const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short' }).formatToParts(
    zonedToUtc(date, '12:00', tz),
  );
  return map[parts.find((p) => p.type === 'weekday')?.value ?? 'Sun'] ?? 0;
}

/** First instant strictly after `at` matching (day ≥ today, optional weekday) at `time`. */
function nextAt(now: ZonedNow, at: Date, cfg: AutomationConfig, tz: string, time: string, dow?: number): Date {
  void cfg;
  for (let i = 0; i < 8; i++) {
    const day = addDays(now.date, i);
    if (dow !== undefined && dowOf(day, tz) !== dow) continue;
    const inst = zonedToUtc(day, time, tz);
    if (inst.getTime() > at.getTime()) return inst;
  }
  return new Date(at.getTime() + 86_400_000);
}

function daysInMonth(date: string): number {
  const [y, m] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** This month's (or next month's, if already past) rent due date. */
function rentDueDate(now: ZonedNow, dueDay: number): string {
  const [y, m] = now.date.split('-').map(Number);
  const dim = daysInMonth(now.date);
  const day = Math.min(dueDay, dim);
  const thisDue = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (now.date <= thisDue) return thisDue;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const nDim = daysInMonth(`${ny}-${String(nm).padStart(2, '0')}-01`);
  const nDay = Math.min(dueDay, nDim);
  return `${ny}-${String(nm).padStart(2, '0')}-${String(nDay).padStart(2, '0')}`;
}

/* -------------------------------- jobs ---------------------------------- */

const customerDebts: JobDef = {
  name: 'customer_debts',
  next(now, at, cfg, tz) {
    const dow = cfg.debt.frequency === 'weekly' ? 1 : cfg.debt.frequency === 'thursday' ? 4 : undefined;
    return nextAt(now, at, cfg, tz, cfg.debt.time, dow);
  },
  async run({ db, tenantId, now, cfg, currency }) {
    if (!cfg.debt.enabled) return;
    if (cfg.debt.frequency === 'weekly' && now.dow !== 1) return;
    if (cfg.debt.frequency === 'thursday' && now.dow !== 4) return;
    const items = openItems(db, tenantId, 'ar').filter((i) => i.party_id != null);
    for (const it of items) {
      const due = itemDue(it);
      const daysLeft = daysBetween(now.date, due);
      if (!(daysLeft < 0 || cfg.debt.reminderDays.includes(daysLeft))) continue;
      if (!meetsMinimum(it.open_amount, cfg.debt.minOutstanding)) continue;
      const overdue = daysLeft < 0;
      await notify(db, {
        tenantId,
        category: 'debt_reminder',
        severity: overdue ? 'warning' : 'info',
        title: overdue
          ? `Overdue customer debt — ${it.party_name ?? 'customer'}`
          : `Payment due in ${daysLeft} day(s) — ${it.party_name ?? 'customer'}`,
        body: `Invoice ${it.doc_no} still has ${it.open_amount} ${currency} open (due ${due}).`,
        data: { saleId: it.id, due, openAmount: it.open_amount, currency, overdue },
        dedupeKey: `debt:${tenantId}:sale:${it.id}:${now.date}`,
      });
    }
  },
};

const debtSummary: JobDef = {
  name: 'debt_summary_thursday',
  next(now, at, cfg, tz) {
    return nextAt(now, at, cfg, tz, cfg.debt.summaryTime, 4);
  },
  async run({ db, tenantId, now, cfg, currency }) {
    if (!cfg.debt.enabled || now.dow !== 4) return;
    const items = openItems(db, tenantId, 'ar');
    let outstanding = 0;
    let overdue = 0;
    for (const it of items) {
      outstanding += Number(it.open_amount);
      if (daysBetween(now.date, itemDue(it)) < 0) overdue += Number(it.open_amount);
    }
    if (items.length === 0) return;
    const expected = outstanding - overdue;
    await notify(db, {
      tenantId,
      category: 'debt_summary',
      severity: overdue > 0 ? 'warning' : 'info',
      title: 'Thursday customer debt summary',
      body:
        `${items.length} open invoice(s): ${outstanding.toFixed(2)} ${currency} outstanding, ` +
        `${overdue.toFixed(2)} overdue, ${expected.toFixed(2)} expected (not yet overdue).`,
      data: {
        outstanding: outstanding.toFixed(2),
        overdue: overdue.toFixed(2),
        expected: expected.toFixed(2),
        currency,
        invoices: items.length,
      },
      dedupeKey: `debt-summary:${tenantId}:${now.date}`,
    });
  },
};

const supplierReminders: JobDef = {
  name: 'supplier_reminders',
  next(now, at, cfg, tz) {
    return nextAt(now, at, cfg, tz, '08:15');
  },
  async run({ db, tenantId, now, cfg, currency }) {
    if (!cfg.supplier.enabled) return;
    const horizon = addDays(now.date, cfg.supplier.daysBefore);
    const upcoming = db
      .prepare(
        `SELECT p.id, p.purchase_no, p.due_date, sp.name AS supplier, p.total
           FROM purchases p LEFT JOIN suppliers sp ON sp.id = p.supplier_id
          WHERE p.tenant_id = ? AND p.status IN ('unpaid','partial')
            AND p.due_date IS NOT NULL AND p.due_date >= ? AND p.due_date <= ?`,
      )
      .all(tenantId, now.date, horizon) as unknown as {
      id: number;
      purchase_no: number;
      due_date: string;
      supplier: string | null;
      total: string;
    }[];
    for (const p of upcoming) {
      const daysLeft = daysBetween(now.date, p.due_date);
      await notify(db, {
        tenantId,
        category: 'supplier_reminder',
        severity: daysLeft <= 2 ? 'warning' : 'info',
        title: `Supplier payment due in ${daysLeft} day(s) — ${p.supplier ?? 'supplier'}`,
        body: `Purchase ${p.purchase_no} of ${p.total} ${currency} is due ${p.due_date}.`,
        data: { purchaseId: p.id, dueDate: p.due_date, amount: p.total, currency },
        dedupeKey: `supplier:${tenantId}:${p.id}:${now.date}`,
      });
    }
    // overdue supplier balances (aggregate, one per day)
    const overdue = openItems(db, tenantId, 'ap').filter(
      (i) => daysBetween(now.date, itemDue(i)) < 0,
    );
    if (overdue.length > 0) {
      const total = overdue.reduce((s, i) => s + Number(i.open_amount), 0).toFixed(2);
      await notify(db, {
        tenantId,
        category: 'supplier_reminder',
        severity: 'warning',
        title: 'Overdue supplier balances',
        body: `${overdue.length} purchase(s) past due, ${total} ${currency} open.`,
        data: { count: overdue.length, total, currency },
        dedupeKey: `ap-overdue:${tenantId}:${now.date}`,
      });
    }
  },
};

const interstoreReminders: JobDef = {
  name: 'interstore_reminders',
  next(now, at, cfg, tz) {
    return nextAt(now, at, cfg, tz, '08:20');
  },
  async run({ db, tenantId, now, cfg, currency }) {
    if (!cfg.interstore) return;
    const r = db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(CAST(receivable AS REAL)),0) AS recv,
                COALESCE(SUM(CAST(payable AS REAL)),0) AS pay
           FROM quick_trades WHERE tenant_id = ? AND settlement_status != 'settled'`,
      )
      .get(tenantId) as { n: number; recv: number; pay: number };
    if (r.n > 0) {
      await notify(db, {
        tenantId,
        category: 'interstore',
        severity: 'info',
        title: 'Inter-store trades awaiting settlement',
        body:
          `${r.n} quick-trade(s) unsettled — receivable ${r.recv.toFixed(2)} / ` +
          `payable ${r.pay.toFixed(2)} ${currency}.`,
        data: { count: r.n, receivable: r.recv.toFixed(2), payable: r.pay.toFixed(2), currency },
        dedupeKey: `interstore:${tenantId}:${now.date}`,
      });
    }
    // borrowed products still out (custody_in without matching custody_return)
    const borrowed = db
      .prepare(
        `SELECT tt.product_id, p.name, tt.quantity AS received,
                COALESCE((SELECT SUM(rt.quantity) FROM quick_trades rt
                   WHERE rt.tenant_id = tt.tenant_id AND rt.trade_type = 'custody_return'
                     AND rt.product_id = tt.product_id AND rt.trade_date >= tt.trade_date), 0) AS returned
           FROM quick_trades tt
           JOIN products p ON p.id = tt.product_id
          WHERE tt.tenant_id = ? AND tt.trade_type = 'custody_in'
            AND tt.settlement_status != 'settled' AND tt.product_id IS NOT NULL`,
      )
      .all(tenantId) as unknown as { product_id: number; name: string; received: number; returned: number }[];
    for (const b of borrowed) {
      const remaining = Number(b.received) - Number(b.returned);
      if (remaining <= 0) continue;
      await notify(db, {
        tenantId,
        category: 'interstore',
        severity: 'warning',
        title: `Borrowed product not returned — ${b.name}`,
        body: `${remaining} unit(s) still out on custody from another store.`,
        data: { productId: b.product_id, remaining },
        dedupeKey: `borrowed:${tenantId}:${b.product_id}:${now.date}`,
      });
    }
  },
};

const lowStock: JobDef = {
  name: 'low_stock',
  next(now, at, cfg, tz) {
    return nextAt(now, at, cfg, tz, '08:10');
  },
  async run({ db, tenantId, now, cfg }) {
    if (!cfg.lowStock) return;
    const rows = db
      .prepare(
        `SELECT p.id, p.name, p.min_stock, COALESCE(SUM(sl.quantity), 0) AS on_hand
           FROM products p
           LEFT JOIN stock_levels sl ON sl.product_id = p.id AND sl.tenant_id = p.tenant_id
          WHERE p.tenant_id = ? AND p.active = 1
          GROUP BY p.id
         HAVING on_hand <= 0 OR (CAST(p.min_stock AS REAL) > 0 AND on_hand <= CAST(p.min_stock AS REAL))`,
      )
      .all(tenantId) as unknown as { id: number; name: string; on_hand: number; min_stock: string }[];
    for (const p of rows) {
      const out = Number(p.on_hand) <= 0;
      await notify(db, {
        tenantId,
        category: 'low_stock',
        severity: out ? 'critical' : 'warning',
        title: out ? `Out of stock — ${p.name}` : `Low stock — ${p.name}`,
        body: `On hand ${p.on_hand} (minimum ${p.min_stock}).`,
        data: { productId: p.id, onHand: String(p.on_hand), minStock: p.min_stock },
        dedupeKey: `lowstock:${tenantId}:${p.id}:${now.date}`,
      });
    }
  },
};

function rentJob(part: 'morning' | 'evening'): JobDef {
  return {
    name: `rent_${part}`,
    next(now, at, cfg, tz) {
      return nextAt(now, at, cfg, tz, part === 'morning' ? cfg.rent.morning : cfg.rent.evening);
    },
    async run({ db, tenantId, now, cfg }) {
      if (!cfg.rent.enabled) return;
      const due = rentDueDate(now, cfg.rent.dueDay);
      const windowStart = addDays(due, -cfg.rent.lookbackDays);
      if (now.date < windowStart || now.date > due) return; // 7-day window before the deadline
      // payment recorded + reconciled → rent expense posted as paid in window
      const paid = db
        .prepare(
          `SELECT COUNT(*) AS n FROM expenses e
             JOIN expense_categories c ON c.id = e.category_id
            WHERE e.tenant_id = ? AND lower(c.name) LIKE '%rent%'
              AND e.status = 'paid' AND e.date >= ? AND e.date <= ?`,
        )
        .get(tenantId, windowStart, addDays(due, 7)) as { n: number };
      if (paid.n > 0) return; // stop reminders after payment
      const pending = db
        .prepare(
          `SELECT COALESCE(SUM(CAST(e.amount AS REAL)),0) AS total FROM expenses e
             JOIN expense_categories c ON c.id = e.category_id
            WHERE e.tenant_id = ? AND lower(c.name) LIKE '%rent%'
              AND e.status IN ('pending','approved') AND e.date >= ? AND e.date <= ?`,
        )
        .get(tenantId, windowStart, due) as { total: number };
      await notify(db, {
        tenantId,
        category: 'rent_reminder',
        severity: now.date >= addDays(due, -2) ? 'critical' : 'warning',
        title: `Rent payment due ${due}`,
        body:
          `Rent for this period is due ${due} (today is ${now.date}). ` +
          (pending.total > 0 ? `Scheduled amount: ${pending.total.toFixed(2)}.` : 'No rent expense recorded yet.'),
        data: { dueDate: due, windowStart, part, amount: pending.total.toFixed(2) },
        dedupeKey: `rent:${tenantId}:${now.date}:${part}`,
      });
    },
  };
}

const salaryReminders: JobDef = {
  name: 'salary_reminders',
  next(now, at, cfg, tz) {
    return nextAt(now, at, cfg, tz, '08:05');
  },
  async run({ db, tenantId, now, cfg, currency }) {
    if (!cfg.salary.enabled) return;
    const rows = db
      .prepare(
        `SELECT sp.id, sp.due_date, sp.net AS amount, e.name AS employee, e.job_title AS department
           FROM salary_payments sp JOIN employees e ON e.id = sp.employee_id
          WHERE sp.tenant_id = ? AND sp.status = 'due' AND sp.due_date IS NOT NULL`,
      )
      .all(tenantId) as unknown as {
      id: number;
      due_date: string;
      amount: string;
      employee: string;
      department: string | null;
    }[];
    for (const s of rows) {
      const daysLeft = daysBetween(now.date, s.due_date);
      if (daysLeft < 0) {
        await notify(db, {
          tenantId,
          category: 'salary_reminder',
          severity: 'critical',
          title: `Salary overdue — ${s.employee}`,
          body: `${s.amount} ${currency} was due ${s.due_date} (${s.department ?? 'staff'}).`,
          data: { paymentId: s.id, dueDate: s.due_date, amount: s.amount, overdue: -daysLeft },
          dedupeKey: `salary:${tenantId}:${s.id}:${now.date}`,
        });
      } else if (daysLeft <= cfg.salary.daysBefore) {
        await notify(db, {
          tenantId,
          category: 'salary_reminder',
          severity: 'warning',
          title: `Salary due in ${daysLeft} day(s) — ${s.employee}`,
          body: `${s.amount} ${currency} due ${s.due_date}.`,
          data: { paymentId: s.id, dueDate: s.due_date, amount: s.amount, daysLeft },
          dedupeKey: `salary:${tenantId}:${s.id}:${now.date}`,
        });
      }
    }
  },
};

const alerts: JobDef = {
  name: 'alerts',
  next(now, at, cfg, tz) {
    return nextAt(now, at, cfg, tz, '09:10');
  },
  async run({ db, tenantId, now, cfg, currency }) {
    const a = cfg.alerts;

    if (a.warrantyExpiryDays > 0) {
      const horizon = addDays(now.date, a.warrantyExpiryDays);
      const rows = db
        .prepare(
          `SELECT id, warranty_no, expiry_date FROM warranties
            WHERE tenant_id = ? AND status = 'active' AND expiry_date >= ? AND expiry_date <= ?`,
        )
        .all(tenantId, now.date, horizon) as unknown as { id: number; warranty_no: number; expiry_date: string }[];
      for (const w of rows) {
        await notify(db, {
          tenantId,
          category: 'warranty_expiry',
          severity: 'warning',
          title: `Warranty expiring — #${w.warranty_no}`,
          body: `Warranty expires ${w.expiry_date} (${daysBetween(now.date, w.expiry_date)} day(s) left).`,
          data: { warrantyId: w.id, expiryDate: w.expiry_date },
          dedupeKey: `warranty:${tenantId}:${w.id}:${now.date}`,
        });
      }
    }

    if (a.pendingRepairs) {
      const r = db
        .prepare(
          `SELECT COUNT(*) AS n FROM repair_jobs
            WHERE tenant_id = ? AND status NOT IN ('delivered','cancelled')`,
        )
        .get(tenantId) as { n: number };
      if (r.n > 0) {
        await notify(db, {
          tenantId,
          category: 'repair_pending',
          severity: 'info',
          title: `${r.n} repair job(s) still pending`,
          body: 'Repair jobs are open and awaiting completion or delivery.',
          data: { count: r.n },
          dedupeKey: `repairs:${tenantId}:${now.date}`,
        });
      }
    }

    if (a.slowMoving) {
      const rows = db
        .prepare(
          `SELECT p.id, p.name FROM products p
            WHERE p.tenant_id = ? AND p.active = 1
              AND COALESCE((SELECT SUM(quantity) FROM stock_levels sl2
                             WHERE sl2.tenant_id = p.tenant_id AND sl2.product_id = p.id), 0) > 0
              AND NOT EXISTS (
                SELECT 1 FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
                 WHERE s.tenant_id = p.tenant_id AND sl.product_id = p.id
                   AND s.status = 'completed' AND s.sale_date >= date(?, '-90 days'))
              AND NOT EXISTS (
                SELECT 1 FROM quick_trades t
                 WHERE t.tenant_id = p.tenant_id AND t.product_id = p.id
                   AND t.trade_date >= date(?, '-90 days'))
            LIMIT 25`,
        )
        .all(tenantId, now.date, now.date) as unknown as { id: number; name: string }[];
      if (rows.length > 0) {
        await notify(db, {
          tenantId,
          category: 'slow_moving',
          severity: 'info',
          title: `${rows.length} slow-moving product(s)`,
          body: `No movement in 90 days: ${rows.slice(0, 5).map((p) => p.name).join(', ')}${rows.length > 5 ? ', …' : ''}`,
          data: { count: rows.length, productIds: rows.map((p) => p.id) },
          dedupeKey: `slow:${tenantId}:${now.date.slice(0, 10)}`,
        });
      }
    }

    if (a.unusualExpense) {
      const avg = db
        .prepare(
          `SELECT COALESCE(AVG(CAST(amount AS REAL)), 0) AS avg FROM expenses
            WHERE tenant_id = ? AND status IN ('pending','approved','paid')
              AND date >= date(?, '-30 days') AND date < ?`,
        )
        .get(tenantId, now.date, now.date) as { avg: number };
      const rows = db
        .prepare(
          `SELECT id, amount, description AS note FROM expenses
            WHERE tenant_id = ? AND status IN ('pending','approved','paid') AND date = ?`,
        )
        .all(tenantId, now.date) as unknown as { id: number; amount: string; note: string | null }[];
      for (const e of rows) {
        if (Number(avg.avg) > 0 && Number(e.amount) >= a.unusualExpenseMultiplier * Number(avg.avg)) {
          await notify(db, {
            tenantId,
            category: 'unusual_expense',
            severity: 'warning',
            title: 'Unusual expense detected',
            body: `${e.amount} ${currency} on "${e.note ?? 'expense'}" is ≥${a.unusualExpenseMultiplier}× the 30-day average.`,
            data: { expenseId: e.id, amount: e.amount, avg30d: Number(avg.avg).toFixed(2) },
            dedupeKey: `unusual-exp:${tenantId}:${e.id}`,
          });
        }
      }
    }

    if (a.belowCost) {
      const lines = db
        .prepare(
          `SELECT s.id AS sale_id, s.sale_no, sl.product_id, p.name, sl.quantity, sl.unit_price, sl.cogs
             FROM sales s
             JOIN sale_lines sl ON sl.sale_id = s.id
             LEFT JOIN products p ON p.id = sl.product_id
            WHERE s.tenant_id = ? AND s.status = 'completed' AND s.sale_date = ?`,
        )
        .all(tenantId, now.date) as unknown as {
        sale_id: number;
        sale_no: number;
        product_id: number;
        name: string | null;
        quantity: string;
        unit_price: string;
        cogs: string | null;
      }[];
      for (const l of lines) {
        if (l.cogs == null || Number(l.cogs) <= 0) continue; // unvalued line → nothing to compare
        const revenue = Number(l.unit_price) * Number(l.quantity);
        if (revenue < Number(l.cogs)) {
          await notify(db, {
            tenantId,
            category: 'below_cost',
            severity: 'warning',
            title: `Sale below cost — invoice ${l.sale_no}`,
            body: `${l.name ?? 'product'}: revenue ${revenue.toFixed(2)} < cost ${l.cogs} ${currency}.`,
            data: { saleId: l.sale_id, productId: l.product_id, revenue: revenue.toFixed(2), cost: l.cogs },
            dedupeKey: `belowcost:${tenantId}:${l.sale_id}:${l.product_id}:${now.date}`,
          });
        }
      }
    }

    if (a.backupFailed) {
      const rows = db
        .prepare(
          `SELECT id, detail FROM backup_runs
            WHERE (tenant_id = ? OR tenant_id IS NULL) AND status = 'failed'
              AND date(created_at) = ?`,
        )
        .all(tenantId, now.date) as unknown as { id: number; detail: string | null }[];
      for (const b of rows) {
        await notify(db, {
          tenantId,
          category: 'backup_failed',
          severity: 'critical',
          title: 'Backup failed',
          body: b.detail ?? 'The scheduled backup did not complete.',
          data: { backupRunId: b.id },
          dedupeKey: `backup:${tenantId}:${b.id}`,
        });
      }
    }

    if (a.suspiciousLogin) {
      const rows = db
        .prepare(
          `SELECT json_extract(details, '$.email') AS email, COUNT(*) AS n, MAX(ip) AS ip
             FROM audit_logs
            WHERE tenant_id = ? AND action LIKE 'auth.login_failed%' AND date(created_at) = ?
            GROUP BY email HAVING COUNT(*) >= 3`,
        )
        .all(tenantId, now.date) as unknown as { email: string | null; n: number; ip: string | null }[];
      for (const row of rows) {
        const email = row.email ?? 'unknown';
        await notify(db, {
          tenantId,
          category: 'suspicious_login',
          severity: 'critical',
          title: 'Repeated failed sign-in attempts',
          body: `${row.n} failed attempts for ${email} today (last IP ${row.ip ?? 'n/a'}).`,
          data: { email, attempts: row.n, ip: row.ip },
          dedupeKey: `susplog:${tenantId}:${email}:${now.date}`,
        });
      }
    }
  },
};

export const JOBS: JobDef[] = [
  backupJob,
  customerDebts,
  debtSummary,
  supplierReminders,
  interstoreReminders,
  lowStock,
  rentJob('morning'),
  rentJob('evening'),
  salaryReminders,
  alerts,
];

export function jobNames(): string[] {
  return JOBS.map((j) => j.name);
}

interface JobState {
  last_run_at: string | null;
  next_run_at: string | null;
  runs: number;
}

function getState(db: Db, key: string): JobState | undefined {
  return db.prepare('SELECT last_run_at, next_run_at, runs FROM scheduler_state WHERE job = ?').get(key) as
    | JobState
    | undefined;
}

function saveState(
  db: Db,
  key: string,
  state: { lastRunAt: string; status: string; error: string | null; nextRunAt: string; runs: number },
): void {
  db.prepare(
    `INSERT INTO scheduler_state (job, last_run_at, last_status, last_error, next_run_at, runs)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(job) DO UPDATE SET last_run_at=excluded.last_run_at, last_status=excluded.last_status,
       last_error=excluded.last_error, next_run_at=excluded.next_run_at, runs=excluded.runs`,
  ).run(key, state.lastRunAt, state.status, state.error, state.nextRunAt, state.runs);
}

export interface RunResult {
  job: string;
  tenantId: number;
  status: 'ok' | 'error' | 'skipped';
  error?: string;
}

/**
 * Run every job whose persisted `next_run_at` is due at `at` (all active
 * tenants). `force`/`job` bypass scheduling for manual runs and tests; each
 * job's next run is always recomputed strictly after `at`.
 */
export async function runDueJobs(
  db: Db,
  at: Date = new Date(),
  opts: { force?: boolean; job?: string } = {},
): Promise<RunResult[]> {
  const tz = businessTimeZone(db);
  const now = zonedNow(tz, at);
  const currency = getFunctionalCurrency(db, 0);
  const tenants = db.prepare(`SELECT id FROM tenants WHERE status = 'active'`).all() as unknown as { id: number }[];
  const defs = opts.job ? JOBS.filter((j) => j.name === opts.job) : JOBS;
  const results: RunResult[] = [];

  for (const tenant of tenants) {
    const cfg = getAutomation(db, tenant.id);
    if (!cfg.enabled) continue;
    for (const def of defs) {
      const key = `${def.name}#${tenant.id}`;
      const state = getState(db, key);
      const due =
        opts.force ||
        (state?.next_run_at != null && Date.parse(state.next_run_at) <= at.getTime());
      if (!state && !opts.force) {
        // first sight of this job: schedule it, don't fire retroactively
        saveState(db, key, {
          lastRunAt: null as unknown as string,
          status: 'scheduled',
          error: null,
          nextRunAt: def.next(now, at, cfg, tz, db).toISOString(),
          runs: 0,
        });
        results.push({ job: def.name, tenantId: tenant.id, status: 'skipped' });
        continue;
      }
      if (!due) continue;
      let status: RunResult['status'] = 'ok';
      let error: string | null = null;
      try {
        await def.run({ db, tenantId: tenant.id, now, at, cfg, currency });
      } catch (err) {
        status = 'error';
        error = err instanceof Error ? err.message : String(err);
      }
      saveState(db, key, {
        lastRunAt: at.toISOString(),
        status,
        error,
        nextRunAt: def.next(now, at, cfg, tz, db).toISOString(),
        runs: (state?.runs ?? 0) + 1,
      });
      results.push({ job: def.name, tenantId: tenant.id, status, ...(error ? { error } : {}) });
    }
  }
  return results;
}

/** Read persisted scheduler state (dashboard/debug). */
export function schedulerState(db: Db): Record<string, unknown>[] {
  return db
    .prepare('SELECT job, last_run_at, last_status, last_error, next_run_at, runs FROM scheduler_state ORDER BY job')
    .all() as unknown as Record<string, unknown>[];
}

export { getAutomation, zonedNow, zonedToUtc, addDays, daysBetween };
