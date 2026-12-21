import { Router, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import { ensureInventoryDefaults } from '../inventory.js';
import { addRepairPart, createRepairJob, listRepairJobs, repairJobDetail, transitionRepair } from '../repairs.js';

/**
 * Repairs & technical services — device receipt through delivery.
 * Owner/manager only: device payloads (specs, serial, problem) are sensitive
 * customer information and never surface to staff sessions; LIST responses omit
 * them entirely (defense in depth alongside the role gate).
 */
export const repairsRouter = Router();
repairsRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('warranty_repair'));

function tenantOf(req: AuthedRequest): number {
  const t = req.auth!.tenantId;
  if (t === null) throw new AccountingError('forbidden', 403);
  return t;
}

function fail(res: Response, e: unknown): boolean {
  if (e instanceof AccountingError) {
    res.status(e.status).json({ error: e.message });
    return true;
  }
  return false;
}

repairsRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  res.json({
    jobs: listRepairJobs(db, tenantId, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      customerId: req.query.customerId ? Number(req.query.customerId) : undefined,
    }),
  });
});

repairsRouter.post('/', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    ensureInventoryDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = createRepairJob(db, {
      tenantId,
      customerId: Number(b.customerId),
      deviceName: String(b.deviceName ?? ''),
      deviceSpecs: b.deviceSpecs && typeof b.deviceSpecs === 'object' ? (b.deviceSpecs as Record<string, unknown>) : {},
      serial: typeof b.serial === 'string' ? b.serial : null,
      physicalCondition: typeof b.physicalCondition === 'string' ? b.physicalCondition : null,
      problem: String(b.problem ?? ''),
      serviceType: String(b.serviceType ?? ''),
      technician: typeof b.technician === 'string' ? b.technician : null,
      notes: typeof b.notes === 'string' ? b.notes : null,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'repairs.job_created',
      entity: 'repair_job',
      entityId: result.jobId,
      ip: clientIp(req),
      details: { jobNo: result.jobNo },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

repairsRouter.get('/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(repairJobDetail(db, tenantOf(req), Number(req.params.id)));
});

repairsRouter.post('/:id/parts', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureInventoryDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = addRepairPart(db, {
      tenantId,
      jobId: Number(req.params.id),
      productId: Number(b.productId),
      quantity: Number(b.quantity),
      unitPrice: b.unitPrice !== undefined && b.unitPrice !== '' ? String(b.unitPrice) : undefined,
      createdBy: req.auth!.id,
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

repairsRouter.post('/:id/status', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    ensureInventoryDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = transitionRepair(db, {
      tenantId,
      jobId: Number(req.params.id),
      to: String(b.status ?? ''),
      date: typeof b.date === 'string' ? b.date : undefined,
      diagnosis: typeof b.diagnosis === 'string' ? b.diagnosis : null,
      estimateAmount: b.estimateAmount !== undefined && b.estimateAmount !== '' ? String(b.estimateAmount) : null,
      serviceCost: b.serviceCost !== undefined && b.serviceCost !== '' ? String(b.serviceCost) : null,
      settlement: b.settlement === 'credit' ? 'credit' : 'cash',
      registerId: b.registerId !== undefined && b.registerId !== null ? Number(b.registerId) : undefined,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'repairs.status_changed',
      entity: 'repair_job',
      entityId: result.jobId,
      ip: clientIp(req),
      details: { to: result.status, entryId: result.entryId },
    });
    res.json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
