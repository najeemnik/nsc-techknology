import { Router, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import {
  claimWarranty,
  listWarranties,
  registerSupplierWarranty,
  warrantyCard,
} from '../warranty.js';

/**
 * Warranty registry, cards, claims and supplier-warranty tracking.
 * Owner/manager only (warranty claims touch inventory + the ledger).
 */
export const warrantyRouter = Router();
warrantyRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('warranty_repair'));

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

/* ------------------------------- Registry -------------------------------- */

warrantyRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  res.json({
    warranties: listWarranties(db, tenantId, {
      serial: typeof req.query.serial === 'string' ? req.query.serial : undefined,
      productId: req.query.productId ? Number(req.query.productId) : undefined,
      customerId: req.query.customerId ? Number(req.query.customerId) : undefined,
      supplierId: req.query.supplierId ? Number(req.query.supplierId) : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      type:
        req.query.type === 'store' || req.query.type === 'manufacturer' || req.query.type === 'supplier'
          ? req.query.type
          : undefined,
    }),
  });
});

warrantyRouter.post('/', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = registerSupplierWarranty(db, {
      tenantId,
      serial: String(b.serial ?? ''),
      productId: Number(b.productId),
      supplierId: Number(b.supplierId),
      startDate: String(b.startDate ?? ''),
      months: Number(b.months),
      notes: typeof b.notes === 'string' ? b.notes : null,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'warranty.warranty_registered',
      entity: 'warranty',
      entityId: result.warrantyId,
      ip: clientIp(req),
      details: { warrantyNo: result.warrantyNo, type: 'supplier' },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* --------------------------------- Cards --------------------------------- */

warrantyRouter.get('/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(warrantyCard(db, tenantOf(req), Number(req.params.id)));
});

/* --------------------------------- Claims -------------------------------- */

warrantyRouter.post('/:id/claims', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    const b = req.body ?? {};
    const resolution = b.resolution === 'replace' || b.resolution === 'refused' ? b.resolution : 'repair';
    const result = claimWarranty(db, {
      tenantId,
      warrantyId: Number(req.params.id),
      date: String(b.date ?? ''),
      issue: String(b.issue ?? ''),
      resolution,
      replacement:
        resolution === 'replace' && b.replacement && typeof b.replacement === 'object'
          ? {
              serial: String((b.replacement as Record<string, unknown>).serial ?? ''),
              productId:
                (b.replacement as Record<string, unknown>).productId != null
                  ? Number((b.replacement as Record<string, unknown>).productId)
                  : undefined,
            }
          : undefined,
      supplierClaimed: b.supplierClaimed === true,
      notes: typeof b.notes === 'string' ? b.notes : null,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'warranty.claim_created',
      entity: 'warranty_claim',
      entityId: result.claimId,
      ip: clientIp(req),
      details: { claimNo: result.claimNo, resolution, warrantyId: Number(req.params.id) },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------- Supplier warranty view ------------------------ */

warrantyRouter.get('/suppliers/:supplierId/claims', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const supplierId = Number(req.params.supplierId);
  const warranties = listWarranties(db, tenantId, { supplierId });
  res.json({ warranties });
});
