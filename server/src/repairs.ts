import { withTransaction, type Db } from './db.js';
import { decAdd, decCmp, decMul, isValidAmount, type Dec } from './decimal.js';
import { AccountingError, findAccount, postJournal } from './accounting.js';
import { defaultWarehouse, issueStock } from './inventory.js';

/**
 * Repairs & technical services engine.
 *
 * Workflow (enforced transitions):
 *   received → diagnosed → estimate → approved → repairing → testing → paid → delivered
 *   (any pre-repair state may also go to cancelled)
 *
 * At the PAID transition, in ONE transaction:
 *   - consumed parts are issued from stock (FIFO cost) — automatic inventory deduction
 *   - ONE balanced journal: Dr cash/AR (service + parts billed),
 *     Cr 4200 service revenue, Cr 4100 parts revenue, Dr 5100 / Cr 1200 parts COGS.
 *
 * Sensitive device data (specs, problem, serial, condition) is redacted from LIST
 * responses and only returned on the detail endpoint (owner/manager router only).
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const REPAIR_STATUSES = [
  'received',
  'diagnosed',
  'estimate',
  'approved',
  'repairing',
  'testing',
  'paid',
  'delivered',
  'cancelled',
] as const;

const TRANSITIONS: Record<string, string[]> = {
  received: ['diagnosed', 'cancelled'],
  diagnosed: ['estimate', 'cancelled'],
  estimate: ['approved', 'cancelled'],
  approved: ['repairing', 'cancelled'],
  repairing: ['testing'],
  testing: ['paid', 'repairing'],
  paid: ['delivered'],
  delivered: [],
  cancelled: [],
};

const SERVICE_TYPES = [
  'windows_install',
  'software_install',
  'hardware_replacement',
  'cleaning',
  'diagnostics',
  'other',
];

function getJob(db: Db, tenantId: number, id: number) {
  const row = db
    .prepare('SELECT * FROM repair_jobs WHERE id = ? AND tenant_id = ?')
    .get(id, tenantId) as ({ id: number } & Record<string, unknown>) | undefined;
  if (!row) throw new AccountingError('repair_not_found', 404);
  return row;
}

function validAmount(v: unknown, field: string): Dec {
  const s = String(v ?? '');
  if (!isValidAmount(s) || decCmp(s as Dec, '0') < 0) throw new AccountingError(`invalid_${field}`);
  return s as Dec;
}

/* --------------------------------- Create --------------------------------- */

export function createRepairJob(
  db: Db,
  input: {
    tenantId: number;
    customerId: number;
    deviceName: string;
    deviceSpecs?: Record<string, unknown>;
    serial?: string | null;
    physicalCondition?: string | null;
    problem: string;
    serviceType: string;
    technician?: string | null;
    notes?: string | null;
    createdBy: number;
  },
): { jobId: number; jobNo: number } {
  const deviceName = String(input.deviceName ?? '').trim();
  const problem = String(input.problem ?? '').trim();
  if (!deviceName || deviceName.length > 120) throw new AccountingError('invalid_device_name');
  if (!problem || problem.length > 2000) throw new AccountingError('invalid_problem');
  if (!SERVICE_TYPES.includes(input.serviceType)) throw new AccountingError('invalid_service_type');
  const customer = db
    .prepare('SELECT id FROM customers WHERE id = ? AND tenant_id = ? AND active = 1')
    .get(input.customerId, input.tenantId) as { id: number } | undefined;
  if (!customer) throw new AccountingError('customer_not_found', 404);
  const specs = input.deviceSpecs && typeof input.deviceSpecs === 'object' ? input.deviceSpecs : {};
  return withTransaction((c) => {
    const jobNo = (
      c.prepare('SELECT COALESCE(MAX(job_no), 0) AS n FROM repair_jobs WHERE tenant_id = ?').get(
        input.tenantId,
      ) as { n: number }
    ).n + 1;
    const info = c
      .prepare(
        `INSERT INTO repair_jobs
           (tenant_id, job_no, customer_id, device_name, device_specs, serial, physical_condition,
            problem, service_type, technician, status, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`,
      )
      .run(
        input.tenantId,
        jobNo,
        input.customerId,
        deviceName,
        JSON.stringify(specs),
        input.serial ?? null,
        input.physicalCondition ?? null,
        problem,
        input.serviceType,
        input.technician ?? null,
        input.notes ?? null,
        input.createdBy,
      );
    return { jobId: Number(info.lastInsertRowid), jobNo };
  });
}

/* ---------------------------------- Parts --------------------------------- */

export function addRepairPart(
  db: Db,
  input: {
    tenantId: number;
    jobId: number;
    productId: number;
    quantity: number;
    unitPrice?: string;
    createdBy: number;
  },
): { partId: number; unitPrice: Dec } {
  const job = getJob(db, input.tenantId, input.jobId);
  // parts may be added any time before the payment step consumes them
  const editable = ['received', 'diagnosed', 'estimate', 'approved', 'repairing', 'testing'];
  if (!editable.includes(job.status as string)) throw new AccountingError('job_not_editable', 409);
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
    throw new AccountingError('invalid_quantity');
  }
  const product = db
    .prepare('SELECT id, active, retail_price FROM products WHERE id = ? AND tenant_id = ?')
    .get(input.productId, input.tenantId) as
    | { id: number; active: number; retail_price: string | null }
    | undefined;
  if (!product || product.active !== 1) throw new AccountingError('product_not_found', 404);
  const unitPrice =
    input.unitPrice !== undefined && input.unitPrice !== ''
      ? validAmount(input.unitPrice, 'amount')
      : ((product.retail_price ?? '0') as Dec);
  const dup = db
    .prepare('SELECT id FROM repair_parts WHERE tenant_id = ? AND job_id = ? AND product_id = ?')
    .get(input.tenantId, input.jobId, input.productId) as { id: number } | undefined;
  if (dup) {
    // accumulate quantities on the same part line
    const row = db
      .prepare('SELECT quantity FROM repair_parts WHERE id = ?')
      .get(dup.id) as { quantity: number };
    const total = row.quantity + input.quantity;
    db.prepare('UPDATE repair_parts SET quantity = ?, unit_price = ? WHERE id = ?').run(
      total,
      unitPrice,
      dup.id,
    );
    return { partId: dup.id, unitPrice };
  }
  const info = db
    .prepare(
      `INSERT INTO repair_parts (tenant_id, job_id, product_id, quantity, unit_price)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(input.tenantId, input.jobId, input.productId, input.quantity, unitPrice);
  return { partId: Number(info.lastInsertRowid), unitPrice };
}

/* ------------------------------ Transitions ------------------------------- */

export function transitionRepair(
  db: Db,
  input: {
    tenantId: number;
    jobId: number;
    to: string;
    date?: string;
    diagnosis?: string | null;
    estimateAmount?: string | null;
    serviceCost?: string | null;
    settlement?: 'cash' | 'credit';
    registerId?: number;
    createdBy: number;
  },
): {
  jobId: number;
  status: string;
  entryId: number | null;
  totalDue: Dec | null;
  partsCogs: Dec | null;
} {
  if (!REPAIR_STATUSES.includes(input.to as (typeof REPAIR_STATUSES)[number])) {
    throw new AccountingError('invalid_status');
  }
  const date = input.date ?? new Date().toISOString().slice(0, 10);
  if (!DATE_RE.test(date)) throw new AccountingError('invalid_date');

  return withTransaction((c) => {
    const job = getJob(c, input.tenantId, input.jobId);
    const from = job.status as string;
    if (!TRANSITIONS[from]?.includes(input.to)) {
      throw new AccountingError('invalid_transition', 409);
    }

    let entryId: number | null = null;
    let totalDue: Dec | null = null;
    let partsCogs: Dec | null = null;

    if (input.to === 'estimate') {
      const est = input.estimateAmount != null ? validAmount(input.estimateAmount, 'amount') : null;
      if (est == null) throw new AccountingError('estimate_amount_required', 400);
      c.prepare('UPDATE repair_jobs SET status = ?, diagnosis = COALESCE(?, diagnosis), estimate_amount = ?, updated_at = datetime(\'now\') WHERE id = ?')
        .run(input.to, input.diagnosis ?? null, est, input.jobId);
    } else if (input.to === 'approved') {
      const cost =
        input.serviceCost != null
          ? validAmount(input.serviceCost, 'amount')
          : ((job.estimate_amount as string | null) ?? null);
      if (cost == null || decCmp(cost, '0') < 0) throw new AccountingError('service_cost_required', 400);
      c.prepare(`UPDATE repair_jobs SET status = ?, service_cost = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(input.to, cost, input.jobId);
    } else if (input.to === 'paid') {
      // ---- consumption + revenue + cash in ONE balanced transaction ----------
      const serviceCost = (job.service_cost as string | null) ?? null;
      if (serviceCost == null) throw new AccountingError('service_cost_required', 400);
      const settlement = input.settlement === 'credit' ? 'credit' : 'cash';
      if (settlement === 'credit' && job.customer_id == null) {
        throw new AccountingError('customer_required', 400);
      }

      const parts = c
        .prepare('SELECT * FROM repair_parts WHERE tenant_id = ? AND job_id = ? ORDER BY id')
        .all(input.tenantId, input.jobId) as unknown as Record<string, unknown>[];

      let partsRevenue: Dec = '0';
      let partsCost: Dec = '0';
      const cogsByPart: { id: number; cogs: Dec }[] = [];
      for (const p of parts) {
        const qty = Number(p.quantity);
        partsRevenue = decAdd(partsRevenue, decMul(String(p.unit_price) as Dec, String(qty)));
        const issued = issueStock(
          c,
          input.tenantId,
          {
            warehouseId: defaultWarehouseId(c, input.tenantId),
            productId: Number(p.product_id),
            variantId: 0,
            condition: 'new',
            ownership: 'owned',
          },
          qty,
          {
            date,
            kind: 'repair',
            reason: 'repair job consumption',
            refType: 'repair',
            refId: input.jobId,
            createdBy: input.createdBy,
          },
        );
        partsCost = decAdd(partsCost, issued.valueFunc);
        cogsByPart.push({ id: Number(p.id), cogs: issued.valueFunc });
      }
      for (const cp of cogsByPart) {
        c.prepare('UPDATE repair_parts SET unit_cost = ? WHERE id = ?').run(cp.cogs, cp.id);
      }

      totalDue = decAdd(serviceCost, partsRevenue);
      if (decCmp(totalDue, '0') <= 0) throw new AccountingError('invalid_amount');

      const customer = getJobCustomer(c, input.tenantId, Number(job.customer_id));
      const cashAcc = settlement === 'cash' ? cashAccountId(c, input.tenantId, input.registerId) : null;
      const ar = settlement === 'credit' ? findAccount(c, input.tenantId, '1100') : null;
      const srv = findAccount(c, input.tenantId, '4200');
      const partsAcc = findAccount(c, input.tenantId, '4100');
      const cogsAcc = findAccount(c, input.tenantId, '5100');
      const inv = findAccount(c, input.tenantId, '1200');

      if (!srv || !partsAcc || !cogsAcc || !inv) throw new AccountingError('account_not_found', 404);
      const lines: Parameters<typeof postJournal>[1]['lines'] = [
        settlement === 'cash'
          ? { accountId: cashAcc!.id, side: 'debit', amount: totalDue }
          : { accountId: ar!.id, side: 'debit', amount: totalDue, partyType: 'customer', partyId: customer },
        { accountId: srv.id, side: 'credit', amount: serviceCost },
      ];
      if (decCmp(partsRevenue, '0') > 0) {
        lines.push({ accountId: partsAcc.id, side: 'credit', amount: partsRevenue });
      }
      if (decCmp(partsCost, '0') > 0) {
        lines.push({ accountId: cogsAcc.id, side: 'debit', amount: partsCost });
        lines.push({ accountId: inv.id, side: 'credit', amount: partsCost });
      }
      const entry = postJournal(c, {
        tenantId: input.tenantId,
        date,
        description: `Repair job #${job.job_no} payment`,
        sourceModule: 'warranty_repair',
        sourceRef: `repair:${job.id}`,
        lines,
        createdBy: input.createdBy,
      });
      entryId = entry.entryId;
      partsCogs = partsCost;
      c.prepare(
        `UPDATE repair_jobs SET status = 'paid', paid_at = ?, settlement = ?, entry_id = ?, updated_at = datetime('now')
          WHERE id = ?`,
      ).run(date, settlement, entry.entryId, input.jobId);
    } else {
      const sets = ['status = ?', 'updated_at = datetime(\'now\')'];
      const vals: (string | number)[] = [input.to];
      if (input.to === 'diagnosed' && input.diagnosis != null) {
        sets.push('diagnosis = ?');
        vals.push(input.diagnosis);
      }
      vals.push(input.jobId);
      c.prepare(`UPDATE repair_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    }

    return { jobId: input.jobId, status: input.to, entryId, totalDue, partsCogs };
  });
}

function defaultWarehouseId(c: Db, tenantId: number): number {
  return defaultWarehouse(c, tenantId).id;
}

function getJobCustomer(c: Db, tenantId: number, customerId: number): number {
  const row = c.prepare('SELECT id FROM customers WHERE id = ? AND tenant_id = ?').get(customerId, tenantId) as
    | { id: number }
    | undefined;
  if (!row) throw new AccountingError('customer_not_found', 404);
  return row.id;
}

function cashAccountId(c: Db, tenantId: number, registerId?: number): { id: number } {
  if (registerId) {
    const reg = c
      .prepare('SELECT id, account_id FROM registers WHERE id = ? AND tenant_id = ?')
      .get(registerId, tenantId) as { id: number; account_id: number } | undefined;
    if (!reg) throw new AccountingError('register_not_found', 404);
    return { id: reg.account_id };
  }
  const def = c
    .prepare(
      `SELECT id, account_id FROM registers WHERE tenant_id = ? AND kind = 'cash'
        ORDER BY (name = 'Cash on Hand') DESC, id LIMIT 1`,
    )
    .get(tenantId) as { id: number; account_id: number } | undefined;
  if (!def) throw new AccountingError('register_not_found', 404);
  return { id: def.account_id };
}

/* --------------------------------- Queries -------------------------------- */

function serializeJob(r: Record<string, unknown>, detail: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: Number(r.id),
    jobNo: Number(r.job_no),
    customerId: Number(r.customer_id),
    customerName: (r.customer_name as string | null) ?? null,
    deviceName: r.device_name as string,
    serviceType: r.service_type as string,
    technician: (r.technician as string | null) ?? null,
    status: r.status as string,
    estimateAmount: (r.estimate_amount as string | null) ?? null,
    serviceCost: (r.service_cost as string | null) ?? null,
    settlement: (r.settlement as string | null) ?? null,
    entryId: r.entry_id != null ? Number(r.entry_id) : null,
    paidAt: (r.paid_at as string | null) ?? null,
    createdAt: r.created_at as string,
  };
  if (detail) {
    base.serial = (r.serial as string | null) ?? null;
    base.physicalCondition = (r.physical_condition as string | null) ?? null;
    base.problem = r.problem as string;
    base.diagnosis = (r.diagnosis as string | null) ?? null;
    base.notes = (r.notes as string | null) ?? null;
    let specs: unknown = {};
    try {
      specs = JSON.parse(String(r.device_specs ?? '{}'));
    } catch {
      specs = {};
    }
    base.deviceSpecs = specs;
  } else {
    // LIST responses never expose the sensitive device payload
    base.hasSensitiveDetails = true;
  }
  return base;
}

export function listRepairJobs(
  db: Db,
  tenantId: number,
  opts: { status?: string; customerId?: number } = {},
): Record<string, unknown>[] {
  const where = ['r.tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (opts.status) {
    where.push('r.status = ?');
    params.push(opts.status);
  }
  if (opts.customerId) {
    where.push('r.customer_id = ?');
    params.push(opts.customerId);
  }
  const rows = db
    .prepare(
      `SELECT r.*, c.name AS customer_name FROM repair_jobs r
         JOIN customers c ON c.id = r.customer_id
        WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT 500`,
    )
    .all(...params) as unknown as Record<string, unknown>[];
  return rows.map((r) => serializeJob(r, false));
}

export function repairJobDetail(db: Db, tenantId: number, id: number): Record<string, unknown> {
  const row = db
    .prepare(
      `SELECT r.*, c.name AS customer_name FROM repair_jobs r
         JOIN customers c ON c.id = r.customer_id
        WHERE r.id = ? AND r.tenant_id = ?`,
    )
    .get(id, tenantId) as Record<string, unknown> | undefined;
  if (!row) throw new AccountingError('repair_not_found', 404);
  const parts = db
    .prepare(
      `SELECT rp.*, p.name AS product_name, p.code AS product_code
         FROM repair_parts rp JOIN products p ON p.id = rp.product_id
        WHERE rp.tenant_id = ? AND rp.job_id = ? ORDER BY rp.id`,
    )
    .all(tenantId, id) as unknown as Record<string, unknown>[];
  return {
    job: serializeJob(row, true),
    parts: parts.map((p) => ({
      id: Number(p.id),
      productId: Number(p.product_id),
      productName: p.product_name as string,
      productCode: p.product_code as string,
      quantity: Number(p.quantity),
      unitPrice: p.unit_price as string,
      unitCost: (p.unit_cost as string | null) ?? null,
    })),
  };
}
