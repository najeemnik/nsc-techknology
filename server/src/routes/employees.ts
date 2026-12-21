import { Router } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import {
  advanceHistory,
  createEmployee,
  employeePerformance,
  grantAdvance,
  listEmployees,
  updateEmployee,
  outstandingPayroll,
  paySalaryDue,
  recordSalary,
  salaryHistory,
} from '../payroll.js';

/**
 * Employees & salaries — payroll documents + advances + performance.
 * Owner/manager only: compensation data must never reach staff sessions.
 */
export const employeesRouter = Router();
employeesRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('employees'));

function tenantOf(req: AuthedRequest): number {
  const t = req.auth!.tenantId;
  if (t === null) throw new AccountingError('forbidden', 403);
  return t;
}

function fail(res: import('express').Response, e: unknown): boolean {
  if (e instanceof AccountingError) {
    res.status(e.status).json({ error: e.message });
    return true;
  }
  return false;
}

/* ------------------------------- Employees ------------------------------- */

employeesRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ employees: listEmployees(db, tenantOf(req)) });
});

employeesRouter.post('/', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = createEmployee(db, {
      tenantId,
      code: String(b.code ?? ''),
      name: String(b.name ?? ''),
      phone: typeof b.phone === 'string' ? b.phone : null,
      email: typeof b.email === 'string' ? b.email : null,
      jobTitle: typeof b.jobTitle === 'string' ? b.jobTitle : null,
      role: typeof b.role === 'string' ? b.role : undefined,
      permissions: Array.isArray(b.permissions) ? b.permissions.map(String) : [],
      userId: b.userId !== undefined && b.userId !== null ? Number(b.userId) : null,
      baseSalary: b.baseSalary !== undefined && b.baseSalary !== '' ? String(b.baseSalary) : undefined,
      currency: typeof b.currency === 'string' ? b.currency : undefined,
      commissionRate: b.commissionRate !== undefined && b.commissionRate !== '' ? String(b.commissionRate) : undefined,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'employees.employee_created',
      entity: 'employee',
      entityId: result.employeeId,
      ip: clientIp(req),
      details: { code: result.code },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

employeesRouter.patch('/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const b = req.body ?? {};
    const result = updateEmployee(db, {
      tenantId,
      employeeId: Number(req.params.id),
      code: b.code !== undefined ? String(b.code) : undefined,
      name: b.name !== undefined ? String(b.name) : undefined,
      phone: b.phone !== undefined ? (b.phone !== null ? String(b.phone) : null) : undefined,
      email: b.email !== undefined ? (b.email !== null ? String(b.email) : null) : undefined,
      jobTitle: b.jobTitle !== undefined ? (b.jobTitle !== null ? String(b.jobTitle) : null) : undefined,
      role: b.role !== undefined ? String(b.role) : undefined,
      permissions: Array.isArray(b.permissions) ? b.permissions.map(String) : undefined,
      userId: b.userId !== undefined ? (b.userId !== null ? Number(b.userId) : null) : undefined,
      baseSalary: b.baseSalary !== undefined && b.baseSalary !== '' ? String(b.baseSalary) : undefined,
      currency: b.currency !== undefined ? String(b.currency) : undefined,
      commissionRate:
        b.commissionRate !== undefined && b.commissionRate !== '' ? String(b.commissionRate) : undefined,
      active: typeof b.active === 'boolean' ? b.active : undefined,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'employees.employee_updated',
      entity: 'employee',
      entityId: result.employeeId,
      ip: clientIp(req),
      details: { fields: Object.keys(b) },
    });
    const employee = listEmployees(db, tenantId).find((e) => e.id === result.employeeId);
    res.json({ employeeId: result.employeeId, employee });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Payroll -------------------------------- */

employeesRouter.get('/salary', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const status = req.query.status === 'due' || req.query.status === 'paid' ? req.query.status : undefined;
  const employeeId = req.query.employeeId ? Number(req.query.employeeId) : undefined;
  res.json({ payments: salaryHistory(db, tenantId, { status, employeeId }) });
});

employeesRouter.post('/salary', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = recordSalary(db, {
      tenantId,
      employeeId: Number(b.employeeId),
      period: String(b.period ?? ''),
      dueDate: String(b.dueDate ?? b.date ?? ''),
      base: b.base !== undefined && b.base !== '' ? String(b.base) : undefined,
      bonus: b.bonus !== undefined && b.bonus !== '' ? String(b.bonus) : undefined,
      commission: b.commission !== undefined && b.commission !== '' ? String(b.commission) : undefined,
      deductions: Array.isArray(b.deductions)
        ? b.deductions.map((d: Record<string, unknown>) => ({
            code: String(d.code ?? 'other'),
            label: String(d.label ?? d.code ?? 'deduction'),
            amount: String(d.amount ?? '0'),
          }))
        : [],
      advanceId: b.advanceId !== undefined && b.advanceId !== null ? Number(b.advanceId) : null,
      payNow: b.payNow === true,
      registerId: b.registerId !== undefined && b.registerId !== null ? Number(b.registerId) : undefined,
      clientRef: typeof b.clientRef === 'string' ? b.clientRef : null,
      notes: typeof b.notes === 'string' ? b.notes : null,
      createdBy: req.auth!.id,
    });
    if (!result.duplicate) {
      audit(db, {
        tenantId,
        userId: req.auth!.id,
        action: 'employees.salary_recorded',
        entity: 'salary_payment',
        entityId: result.paymentId,
        ip: clientIp(req),
        details: { period: b.period, status: result.status },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

employeesRouter.post('/salary/:id/pay', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = paySalaryDue(db, {
      tenantId,
      paymentId: Number(req.params.id),
      registerId: b.registerId !== undefined && b.registerId !== null ? Number(b.registerId) : undefined,
      date: typeof b.date === 'string' ? b.date : undefined,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'employees.salary_paid',
      entity: 'salary_payment',
      entityId: result.paymentId,
      ip: clientIp(req),
      details: { entryId: result.entryId },
    });
    res.json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------- Advances -------------------------------- */

employeesRouter.get('/advances', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const employeeId = req.query.employeeId ? Number(req.query.employeeId) : undefined;
  res.json({ advances: advanceHistory(db, tenantId, employeeId) });
});

employeesRouter.post('/advances', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = grantAdvance(db, {
      tenantId,
      employeeId: Number(b.employeeId),
      date: String(b.date ?? ''),
      amount: String(b.amount ?? ''),
      notes: typeof b.notes === 'string' ? b.notes : null,
      clientRef: typeof b.clientRef === 'string' ? b.clientRef : null,
      createdBy: req.auth!.id,
    });
    if (!result.duplicate) {
      audit(db, {
        tenantId,
        userId: req.auth!.id,
        action: 'employees.advance_granted',
        entity: 'salary_advance',
        entityId: result.advanceId,
        ip: clientIp(req),
        details: { amount: result.amount },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* --------------------------- Outstanding / history ----------------------- */

employeesRouter.get('/outstanding', (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(outstandingPayroll(db, tenantOf(req)));
});

employeesRouter.get('/:id/performance', (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(employeePerformance(db, tenantOf(req), Number(req.params.id)));
});
