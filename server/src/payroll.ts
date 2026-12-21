import { withTransaction, type Db } from './db.js';
import { decAdd, decCmp, decMul, decSub, isValidAmount, type Dec } from './decimal.js';
import { AccountingError, findAccount, getFunctionalCurrency, postJournal } from './accounting.js';

/**
 * Employees & payroll engine.
 *
 * Accounting model (all functional-currency):
 *  - salary recorded as due  : Dr 6200 Salaries Expense / Cr 2180 Salaries Payable (gross)
 *  - salary paid now         : Dr 6200 / Cr 1510 (advance recovery) / Cr register (net)
 *  - due salary settled      : Dr 2180 / Cr 1510 (recovery) / Cr register (net)
 *  - advance granted         : Dr 1510 Employee Advances / Cr register
 *  - bonuses & sales commissions ride on the salary document (inside gross → 6200).
 * Exact decimals only — no SQLite SUM() over TEXT, no float totals.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_RE = /^\d{4}-\d{2}$/;

export interface EmployeeInput {
  tenantId: number;
  code: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  jobTitle?: string | null;
  role?: string;
  permissions?: string[];
  userId?: number | null;
  baseSalary?: string;
  currency?: string;
  commissionRate?: string;
  createdBy: number;
}

export interface SalaryInput {
  tenantId: number;
  employeeId: number;
  period: string;
  dueDate: string;
  base?: string;
  bonus?: string;
  commission?: string;
  deductions?: { code: string; label: string; amount: string }[];
  advanceId?: number | null;
  payNow?: boolean;
  registerId?: number;
  clientRef?: string | null;
  notes?: string | null;
  createdBy: number;
}

function getEmployee(db: Db, tenantId: number, id: number) {
  const row = db
    .prepare('SELECT * FROM employees WHERE id = ? AND tenant_id = ?')
    .get(id, tenantId) as ({ id: number } & Record<string, unknown>) | undefined;
  if (!row || row.active !== 1) throw new AccountingError('employee_not_found', 404);
  return row;
}

function getRegister(db: Db, tenantId: number, registerId: number | undefined) {
  const functional = getFunctionalCurrency(db, tenantId);
  const reg = registerId
    ? (db
        .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
        .get(registerId, tenantId) as { id: number; account_id: number; currency: string } | undefined)
    : (db
        .prepare(
          `SELECT id, account_id, currency FROM registers
            WHERE tenant_id = ? AND currency = ? AND kind = 'cash'
            ORDER BY (name = 'Cash on Hand') DESC, id LIMIT 1`,
        )
        .get(tenantId, functional) as { id: number; account_id: number; currency: string } | undefined);
  if (!reg) throw new AccountingError('register_not_found', 404);
  if (reg.currency !== functional) throw new AccountingError('currency_mismatch', 409);
  return reg;
}

function validAmount(v: unknown, field: string): Dec {
  const s = String(v ?? '0');
  if (!isValidAmount(s) || decCmp(s as Dec, '0') < 0) throw new AccountingError(`invalid_${field}`);
  return s as Dec;
}

/* ------------------------------ Employees ------------------------------ */

export function createEmployee(db: Db, input: EmployeeInput): { employeeId: number; code: string } {
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!code || code.length > 40) throw new AccountingError('invalid_code');
  if (!name || name.length > 120) throw new AccountingError('invalid_name');
  const baseSalary = input.baseSalary !== undefined ? validAmount(input.baseSalary, 'amount') : '0';
  const commissionRate =
    input.commissionRate !== undefined ? validAmount(input.commissionRate, 'amount') : '0';
  if (decCmp(commissionRate, '1') > 0) throw new AccountingError('invalid_rate');
  const permissions = Array.isArray(input.permissions) ? input.permissions.map(String) : [];
  const dup = db
    .prepare('SELECT id FROM employees WHERE tenant_id = ? AND (code = ? OR name = ?)')
    .get(input.tenantId, code, name) as { id: number } | undefined;
  if (dup) throw new AccountingError('employee_exists', 409);
  if (input.userId != null) {
    const u = db
      .prepare('SELECT id FROM users WHERE id = ? AND tenant_id = ?')
      .get(input.userId, input.tenantId) as { id: number } | undefined;
    if (!u) throw new AccountingError('user_not_found', 404);
  }
  const info = db
    .prepare(
      `INSERT INTO employees
         (tenant_id, code, name, phone, email, job_title, role, permissions, user_id,
          base_salary, currency, commission_rate, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.tenantId,
      code,
      name,
      input.phone ?? null,
      input.email ?? null,
      input.jobTitle ?? null,
      input.role && input.role.trim() ? input.role.trim().slice(0, 40) : 'employee',
      JSON.stringify(permissions),
      input.userId ?? null,
      baseSalary,
      input.currency ?? getFunctionalCurrency(db, input.tenantId),
      commissionRate,
      input.createdBy,
    );
  return { employeeId: Number(info.lastInsertRowid), code };
}

export function listEmployees(db: Db, tenantId: number): Record<string, unknown>[] {
  const rows = db
    .prepare('SELECT * FROM employees WHERE tenant_id = ? ORDER BY id')
    .all(tenantId) as unknown as Record<string, unknown>[];
  return rows.map(serializeEmployee);
}

export interface EmployeePatch {
  tenantId: number;
  employeeId: number;
  code?: string;
  name?: string;
  phone?: string | null;
  email?: string | null;
  jobTitle?: string | null;
  role?: string;
  permissions?: string[];
  userId?: number | null;
  baseSalary?: string;
  currency?: string;
  commissionRate?: string;
  active?: boolean;
}

/** Correct an employee profile: identity, role/permissions, compensation, active flag. */
export function updateEmployee(db: Db, input: EmployeePatch): { employeeId: number } {
  const row = db
    .prepare('SELECT * FROM employees WHERE id = ? AND tenant_id = ?')
    .get(input.employeeId, input.tenantId) as ({ id: number } & Record<string, unknown>) | undefined;
  if (!row) throw new AccountingError('employee_not_found', 404);

  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  const push = (col: string, v: string | number | null) => {
    sets.push(`${col} = ?`);
    vals.push(v);
  };

  if (input.code !== undefined) {
    const code = input.code.trim();
    if (!code || code.length > 40) throw new AccountingError('invalid_code');
    push('code', code);
  }
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name || name.length > 120) throw new AccountingError('invalid_name');
    push('name', name);
  }
  if (input.phone !== undefined) push('phone', input.phone);
  if (input.email !== undefined) push('email', input.email);
  if (input.jobTitle !== undefined) push('job_title', input.jobTitle);
  if (input.role !== undefined) push('role', input.role);
  if (input.permissions !== undefined) {
    if (!Array.isArray(input.permissions)) throw new AccountingError('invalid_permissions');
    push('permissions', JSON.stringify(input.permissions.map(String)));
  }
  if (input.userId !== undefined) push('user_id', input.userId);
  if (input.baseSalary !== undefined) push('base_salary', validAmount(input.baseSalary, 'amount'));
  if (input.currency !== undefined) push('currency', input.currency);
  if (input.commissionRate !== undefined) {
    const rate = validAmount(input.commissionRate, 'amount');
    if (decCmp(rate, '1') > 0) throw new AccountingError('invalid_rate');
    push('commission_rate', rate);
  }
  if (input.active !== undefined) push('active', input.active ? 1 : 0);

  if (sets.length === 0) return { employeeId: input.employeeId };

  // code/name uniqueness across the tenant, excluding this row
  const codeNow = (input.code !== undefined ? input.code.trim() : (row.code as string));
  const nameNow = (input.name !== undefined ? input.name.trim() : (row.name as string));
  const dup = db
    .prepare(
      `SELECT id FROM employees WHERE tenant_id = ? AND (code = ? OR name = ?) AND id <> ?`,
    )
    .get(input.tenantId, codeNow, nameNow, input.employeeId) as { id: number } | undefined;
  if (dup) throw new AccountingError('employee_exists', 409);

  db.prepare(`UPDATE employees SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(
    ...vals,
    input.employeeId,
    input.tenantId,
  );
  return { employeeId: input.employeeId };
}

function serializeEmployee(r: Record<string, unknown>): Record<string, unknown> {
  let perms: unknown = [];
  try {
    perms = JSON.parse(String(r.permissions ?? '[]'));
  } catch {
    perms = [];
  }
  return {
    id: Number(r.id),
    code: r.code as string,
    name: r.name as string,
    phone: (r.phone as string | null) ?? null,
    email: (r.email as string | null) ?? null,
    jobTitle: (r.job_title as string | null) ?? null,
    role: r.role as string,
    permissions: perms,
    userId: r.user_id !== null && r.user_id !== undefined ? Number(r.user_id) : null,
    baseSalary: r.base_salary as string,
    currency: r.currency as string,
    commissionRate: r.commission_rate as string,
    active: r.active === 1,
  };
}

/* ------------------------------ Advances ------------------------------ */

export function grantAdvance(
  db: Db,
  input: {
    tenantId: number;
    employeeId: number;
    date: string;
    amount: string;
    notes?: string | null;
    clientRef?: string | null;
    createdBy: number;
  },
): { advanceId: number; amount: Dec; duplicate?: boolean } {
  if (!DATE_RE.test(input.date)) throw new AccountingError('invalid_date');
  const amount = validAmount(input.amount, 'amount');
  if (decCmp(amount, '0') <= 0) throw new AccountingError('invalid_amount');
  getEmployee(db, input.tenantId, input.employeeId);
  if (input.clientRef) {
    const dup = db
      .prepare('SELECT id FROM salary_advances WHERE tenant_id = ? AND client_ref = ?')
      .get(input.tenantId, input.clientRef) as { id: number } | undefined;
    if (dup) return { advanceId: dup.id, amount, duplicate: true };
  }
  return withTransaction((c) => {
    const reg = getRegister(c, input.tenantId, undefined);
    const adv = findAccount(c, input.tenantId, '1510');
    if (!adv) throw new AccountingError('account_not_found', 404);
    const entry = postJournal(c, {
      tenantId: input.tenantId,
      date: input.date,
      description: `Employee advance #${input.employeeId}`,
      sourceModule: 'employees',
      sourceRef: `advance:${input.employeeId}`,
      lines: [
        { accountId: adv.id, side: 'debit', amount },
        { accountId: reg.account_id, side: 'credit', amount },
      ],
      createdBy: input.createdBy,
    });
    const info = c
      .prepare(
        `INSERT INTO salary_advances
           (tenant_id, employee_id, date, amount, remaining, status, notes, client_ref, entry_id, created_by)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        input.employeeId,
        input.date,
        amount,
        amount,
        input.notes ?? null,
        input.clientRef ?? null,
        entry.entryId,
        input.createdBy,
      );
    return { advanceId: Number(info.lastInsertRowid), amount };
  });
}

/* ------------------------------ Salary payments ------------------------------ */

export function recordSalary(db: Db, input: SalaryInput): {
  paymentId: number;
  status: 'due' | 'paid';
  gross: Dec;
  net: Dec;
  entryId: number | null;
  duplicate?: boolean;
} {
  if (!PERIOD_RE.test(input.period)) throw new AccountingError('invalid_period');
  if (!DATE_RE.test(input.dueDate)) throw new AccountingError('invalid_due_date');
  const emp = getEmployee(db, input.tenantId, input.employeeId);
  const base =
    input.base !== undefined ? validAmount(input.base, 'amount') : (emp.base_salary as string);
  const bonus = input.bonus !== undefined ? validAmount(input.bonus, 'amount') : '0';
  const commission = input.commission !== undefined ? validAmount(input.commission, 'amount') : '0';
  const deductions = Array.isArray(input.deductions) ? input.deductions : [];
  let deductTotal: Dec = '0';
  const details: { code: string; label: string; amount: Dec }[] = [];
  for (const d of deductions) {
    const amt = validAmount(d.amount, 'amount');
    if (decCmp(amt, '0') <= 0) throw new AccountingError('invalid_amount');
    deductTotal = decAdd(deductTotal, amt);
    details.push({ code: String(d.code ?? 'other'), label: String(d.label ?? d.code ?? 'deduction'), amount: amt });
  }
  const gross = decAdd(decAdd(base, bonus), commission);
  if (decCmp(gross, '0') <= 0) throw new AccountingError('invalid_amount');

  // advance recovery is validated against the remaining balance at posting time
  let advance: { id: number; remaining: Dec } | undefined;
  if (input.advanceId != null) {
    const row = db
      .prepare(`SELECT id, remaining FROM salary_advances WHERE id = ? AND tenant_id = ? AND status = 'active'`)
      .get(input.advanceId, input.tenantId) as { id: number; remaining: string } | undefined;
    if (!row) throw new AccountingError('advance_not_found', 404);
    advance = { id: row.id, remaining: row.remaining as Dec };
    if (decCmp(advance.remaining, '0') <= 0) throw new AccountingError('advance_not_active', 409);
  }
  const recovery = advance ? advance.remaining : '0';
  const net = decSub(decSub(gross, deductTotal), recovery);
  if (decCmp(net, '0') < 0) throw new AccountingError('net_negative', 409);

  if (input.clientRef) {
    const dup = db
      .prepare('SELECT id, status, entry_id FROM salary_payments WHERE tenant_id = ? AND client_ref = ?')
      .get(input.tenantId, input.clientRef) as
      | { id: number; status: string; entry_id: number | null }
      | undefined;
    if (dup) {
      return {
        paymentId: dup.id,
        status: dup.status as 'due' | 'paid',
        gross,
        net,
        entryId: dup.entry_id,
        duplicate: true,
      };
    }
  }

  const payNow = input.payNow === true;
  const payDate = payNow ? input.dueDate : null;

  return withTransaction((c) => {
    let entryId: number | null = null;
    let registerId: number | null = null;
    let status: 'due' | 'paid' = 'due';
    if (payNow) {
      const reg = getRegister(c, input.tenantId, input.registerId);
      const expense = findAccount(c, input.tenantId, '6200');
      const advAcc = findAccount(c, input.tenantId, '1510');
      const withhold = findAccount(c, input.tenantId, '2190');
      if (!expense || !advAcc || !withhold) throw new AccountingError('account_not_found', 404);
      const lines: Parameters<typeof postJournal>[1]['lines'] = [
        { accountId: expense.id, side: 'debit', amount: gross },
      ];
      if (decCmp(recovery, '0') > 0) {
        lines.push({ accountId: advAcc.id, side: 'credit', amount: recovery });
      }
      if (decCmp(deductTotal, '0') > 0) {
        lines.push({ accountId: withhold.id, side: 'credit', amount: deductTotal });
      }
      lines.push({ accountId: reg.account_id, side: 'credit', amount: net });
      const entry = postJournal(c, {
        tenantId: input.tenantId,
        date: payDate!,
        description: `Salary ${input.period} — employee #${input.employeeId}`,
        sourceModule: 'employees',
        sourceRef: `salary:${input.employeeId}:${input.period}`,
        lines,
        createdBy: input.createdBy,
      });
      entryId = entry.entryId;
      registerId = reg.id;
      status = 'paid';
      settleAdvance(c, input.tenantId, advance, recovery);
    } else {
      // Due salary: expense incurred but not yet paid — accrue Dr6200 / Cr2180.
      // Settling later (settleDueSalary) posts Dr2180 / Cr register for the same gross.
      const expense = findAccount(c, input.tenantId, '6200');
      const payable = findAccount(c, input.tenantId, '2180');
      if (!expense || !payable) throw new AccountingError('account_not_found', 404);
      const accrual = postJournal(c, {
        tenantId: input.tenantId,
        date: input.dueDate,
        description: `Salary accrual ${input.period} — employee #${input.employeeId}`,
        sourceModule: 'employees',
        sourceRef: `salary-accrual:${input.employeeId}:${input.period}`,
        lines: [
          { accountId: expense.id, side: 'debit', amount: gross },
          { accountId: payable.id, side: 'credit', amount: gross },
        ],
        createdBy: input.createdBy,
      });
      entryId = accrual.entryId;
    }
    const info = c
      .prepare(
        `INSERT INTO salary_payments
           (tenant_id, employee_id, period, due_date, base, bonus, commission, deductions,
            deduction_details, advance_id, gross, net, status, paid_at, register_id, entry_id,
            client_ref, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        input.employeeId,
        input.period,
        input.dueDate,
        base,
        bonus,
        commission,
        deductTotal,
        JSON.stringify(details),
        advance?.id ?? null,
        gross,
        net,
        status,
        payDate,
        registerId,
        entryId,
        input.clientRef ?? null,
        input.notes ?? null,
        input.createdBy,
      );
    return { paymentId: Number(info.lastInsertRowid), status, gross, net, entryId };
  });
}

function settleAdvance(
  c: Db,
  tenantId: number,
  advance: { id: number; remaining: Dec } | undefined,
  recovery: Dec,
): void {
  if (!advance || decCmp(recovery, '0') <= 0) return;
  const remaining = decSub(advance.remaining, recovery);
  c.prepare(
    `UPDATE salary_advances SET remaining = ?, status = CASE WHEN ? <= '0' THEN 'settled' ELSE 'active' END
      WHERE id = ? AND tenant_id = ?`,
  ).run(remaining, remaining, advance.id, tenantId);
}

/** Settle a previously recorded (due) salary: Dr 2180 gross / Cr 1510 recovery / Cr register net. */
export function paySalaryDue(
  db: Db,
  input: { tenantId: number; paymentId: number; registerId?: number; date?: string; createdBy: number },
): { paymentId: number; entryId: number; status: 'paid' } {
  return withTransaction((c) => {
    const row = c
      .prepare('SELECT * FROM salary_payments WHERE id = ? AND tenant_id = ?')
      .get(input.paymentId, input.tenantId) as
      | ({ id: number } & Record<string, unknown>)
      | undefined;
    if (!row) throw new AccountingError('payment_not_found', 404);
    if (row.status !== 'due') throw new AccountingError('already_paid', 409);
    const gross = row.gross as Dec;
    const net = row.net as Dec;
    const deduct = row.deductions as Dec;
    const payDate = input.date ?? (row.due_date as string);
    if (!DATE_RE.test(payDate)) throw new AccountingError('invalid_date');
    const reg = getRegister(c, input.tenantId, input.registerId);
    const payable = findAccount(c, input.tenantId, '2180');
    const advAcc = findAccount(c, input.tenantId, '1510');
    const withhold = findAccount(c, input.tenantId, '2190');
    const recovery = decSub(decSub(gross, deduct), net);
    if (!payable || !advAcc || !withhold) throw new AccountingError('account_not_found', 404);
    const lines: Parameters<typeof postJournal>[1]['lines'] = [
      { accountId: payable.id, side: 'debit', amount: gross },
    ];
    if (decCmp(recovery, '0') > 0) {
      lines.push({ accountId: advAcc.id, side: 'credit', amount: recovery });
    }
    if (decCmp(deduct, '0') > 0) {
      lines.push({ accountId: withhold.id, side: 'credit', amount: deduct });
    }
    lines.push({ accountId: reg.account_id, side: 'credit', amount: net });
    const entry = postJournal(c, {
      tenantId: input.tenantId,
      date: payDate,
      description: `Salary settlement ${row.period} — employee #${row.employee_id}`,
      sourceModule: 'employees',
      sourceRef: `salary:${row.employee_id}:${row.period}`,
      lines,
      createdBy: input.createdBy,
    });
    // recover the advance recorded on the document (if any)
    if (row.advance_id != null && decCmp(recovery, '0') > 0) {
      const adv = c
        .prepare(`SELECT id, remaining FROM salary_advances WHERE id = ? AND tenant_id = ?`)
        .get(Number(row.advance_id), input.tenantId) as { id: number; remaining: string } | undefined;
      if (adv) {
        settleAdvance(c, input.tenantId, { id: adv.id, remaining: adv.remaining as Dec }, recovery);
      }
    }
    c.prepare(
      `UPDATE salary_payments SET status = 'paid', paid_at = ?, register_id = ?, entry_id = ?
        WHERE id = ? AND tenant_id = ?`,
    ).run(payDate, reg.id, entry.entryId, row.id, input.tenantId);
    return { paymentId: row.id, entryId: entry.entryId, status: 'paid' as const };
  });
}

/* ------------------------------ Queries ------------------------------ */

export function salaryHistory(
  db: Db,
  tenantId: number,
  opts: { employeeId?: number; status?: 'due' | 'paid' } = {},
): Record<string, unknown>[] {
  const where = ['sp.tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (opts.employeeId) {
    where.push('employee_id = ?');
    params.push(opts.employeeId);
  }
  if (opts.status) {
    where.push('status = ?');
    params.push(opts.status);
  }
  const rows = db
    .prepare(
      `SELECT sp.*, e.name AS employee_name, e.code AS employee_code
         FROM salary_payments sp JOIN employees e ON e.id = sp.employee_id
        WHERE ${where.join(' AND ')}
        ORDER BY sp.due_date DESC, sp.id DESC LIMIT 500`,
    )
    .all(...params) as unknown as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    employeeId: Number(r.employee_id),
    employeeName: r.employee_name as string,
    employeeCode: r.employee_code as string,
    period: r.period as string,
    dueDate: r.due_date as string,
    base: r.base as string,
    bonus: r.bonus as string,
    commission: r.commission as string,
    deductions: r.deductions as string,
    deductionDetails: safeJson(r.deduction_details, []),
    gross: r.gross as string,
    net: r.net as string,
    status: r.status as string,
    paidAt: (r.paid_at as string | null) ?? null,
    registerId: r.register_id !== null && r.register_id !== undefined ? Number(r.register_id) : null,
    entryId: r.entry_id !== null && r.entry_id !== undefined ? Number(r.entry_id) : null,
    clientRef: (r.client_ref as string | null) ?? null,
    notes: (r.notes as string | null) ?? null,
  }));
}

function safeJson(raw: unknown, fallback: unknown): unknown {
  try {
    return JSON.parse(String(raw ?? 'null')) ?? fallback;
  } catch {
    return fallback;
  }
}

export function advanceHistory(db: Db, tenantId: number, employeeId?: number): Record<string, unknown>[] {
  const rows = employeeId
    ? (db
        .prepare(
          `SELECT a.*, e.name AS employee_name FROM salary_advances a
             JOIN employees e ON e.id = a.employee_id
            WHERE a.tenant_id = ? AND a.employee_id = ? ORDER BY a.date DESC, a.id DESC LIMIT 200`,
        )
        .all(tenantId, employeeId) as unknown as Record<string, unknown>[])
    : (db
        .prepare(
          `SELECT a.*, e.name AS employee_name FROM salary_advances a
             JOIN employees e ON e.id = a.employee_id
            WHERE a.tenant_id = ? ORDER BY a.date DESC, a.id DESC LIMIT 200`,
        )
        .all(tenantId) as unknown as Record<string, unknown>[]);
  return rows.map((r) => ({
    id: Number(r.id),
    employeeId: Number(r.employee_id),
    employeeName: r.employee_name as string,
    date: r.date as string,
    amount: r.amount as string,
    remaining: r.remaining as string,
    status: r.status as string,
    notes: (r.notes as string | null) ?? null,
    entryId: r.entry_id !== null && r.entry_id !== undefined ? Number(r.entry_id) : null,
  }));
}

/** Outstanding payroll: due salary payments + active advance balances (exact decimal). */
export function outstandingPayroll(db: Db, tenantId: number): {
  dueSalaries: Dec;
  dueCount: number;
  activeAdvances: Dec;
  advanceCount: number;
} {
  const dueRows = db
    .prepare(`SELECT gross, net FROM salary_payments WHERE tenant_id = ? AND status = 'due'`)
    .all(tenantId) as { gross: string; net: string }[];
  const advRows = db
    .prepare(`SELECT remaining FROM salary_advances WHERE tenant_id = ? AND status = 'active'`)
    .all(tenantId) as { remaining: string }[];
  // outstanding SALARY is the net payable (what still leaves the register)
  const dueSalaries = dueRows.reduce((a, r) => decAdd(a, r.net), '0' as Dec);
  const activeAdvances = advRows.reduce((a, r) => decAdd(a, r.remaining), '0' as Dec);
  return {
    dueSalaries,
    dueCount: dueRows.length,
    activeAdvances,
    advanceCount: advRows.length,
  };
}

/**
 * Employee performance: attributed sales (via linked user), revenue in functional
 * currency, and commissions earned — exact decimal reduce, never SQL SUM.
 */
export function employeePerformance(
  db: Db,
  tenantId: number,
  employeeId: number,
): Record<string, unknown> {
  const emp = getEmployee(db, tenantId, employeeId);
  const sales = emp.user_id
    ? (db
        .prepare(
          `SELECT total_func FROM sales
            WHERE tenant_id = ? AND created_by = ? AND status = 'completed'`,
        )
        .all(tenantId, Number(emp.user_id)) as { total_func: string }[])
    : [];
  const revenueFunc = sales.reduce((a, r) => decAdd(a, r.total_func), '0' as Dec);
  const payRows = db
    .prepare(`SELECT commission FROM salary_payments WHERE tenant_id = ? AND employee_id = ?`)
    .all(tenantId, employeeId) as { commission: string }[];
  const commissionPaid = payRows.reduce((a, r) => decAdd(a, r.commission), '0' as Dec);
  const rate = (emp.commission_rate as string) ?? '0';
  const earnedCommission = decMul(revenueFunc, rate);
  const dueRows = db
    .prepare(`SELECT net FROM salary_payments WHERE tenant_id = ? AND employee_id = ? AND status = 'due'`)
    .all(tenantId, employeeId) as { net: string }[];
  const dueSalary = dueRows.reduce((a, r) => decAdd(a, r.net), '0' as Dec);
  return {
    employeeId,
    userId: emp.user_id != null ? Number(emp.user_id) : null,
    attributedSales: sales.length,
    revenueFunc,
    commissionRate: rate,
    commissionEarned: earnedCommission,
    commissionPaid,
    dueSalary,
  };
}
