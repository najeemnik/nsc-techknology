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
  // every claim filed against this supplier's warranty coverage
  const rows = db
    .prepare(
      `SELECT cl.*, w.serial, p.name AS product_name
         FROM warranty_claims cl
         JOIN warranties w ON w.id = cl.warranty_id
         LEFT JOIN products p ON p.id = w.product_id
        WHERE cl.tenant_id = ? AND w.supplier_id = ?
        ORDER BY cl.date DESC, cl.id DESC LIMIT 200`,
    )
    .all(tenantId, supplierId) as unknown as Record<string, unknown>[];
  const claims = rows.map((cl) => ({
    id: Number(cl.id),
    claimNo: Number(cl.claim_no),
    warrantyId: Number(cl.warranty_id),
    serial: cl.serial as string,
    productName: (cl.product_name as string | null) ?? null,
    date: cl.date as string,
    issue: cl.issue as string,
    resolution: cl.resolution as string,
    replacementSerial: (cl.replacement_serial as string | null) ?? null,
    supplierClaimed: cl.supplier_claimed === 1,
    status: cl.status as string,
    notes: (cl.notes as string | null) ?? null,
  }));
  res.json({ warranties, claims });
});
