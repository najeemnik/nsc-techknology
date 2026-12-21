import { Router, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import { ensureInventoryDefaults } from '../inventory.js';
import { approveBuild, cancelBuild, convertBuild, createBuild, listBuilds, loadBuild, updateBuild } from '../pcbuilder.js';

/**
 * PC Builder quotations over existing inventory. Owner/manager only — builds
 * expose acquisition cost and gross margin (purchase-cost visibility rule).
 */
export const pcbuilderRouter = Router();
pcbuilderRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('pc_builder'));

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

pcbuilderRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  res.json({
    builds: listBuilds(
      db,
      tenantId,
      typeof req.query.status === 'string' ? req.query.status : undefined,
    ),
  });
});

pcbuilderRouter.post('/', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    const b = req.body ?? {};
    const result = createBuild(db, {
      tenantId,
      name: String(b.name ?? ''),
      customerId: b.customerId !== undefined && b.customerId !== null ? Number(b.customerId) : null,
      items: Array.isArray(b.items) ? b.items : [],
      discount: b.discount !== undefined && b.discount !== '' ? String(b.discount) : undefined,
      notes: typeof b.notes === 'string' ? b.notes : null,
      clientRef: typeof b.clientRef === 'string' ? b.clientRef : null,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'pcbuilder.build_created',
      entity: 'pc_build',
      entityId: Number(result.id),
      ip: clientIp(req),
      details: { buildNo: result.buildNo },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

pcbuilderRouter.get('/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ build: loadBuild(db, tenantOf(req), Number(req.params.id), true) });
});

pcbuilderRouter.patch('/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const b = req.body ?? {};
    const result = updateBuild(db, {
      tenantId,
      buildId: Number(req.params.id),
      name: b.name !== undefined ? String(b.name) : undefined,
      customerId: b.customerId !== undefined ? (b.customerId !== null ? Number(b.customerId) : null) : undefined,
      items: Array.isArray(b.items) ? b.items : undefined,
      discount: b.discount !== undefined && b.discount !== '' ? String(b.discount) : undefined,
      notes: b.notes !== undefined ? (b.notes !== null ? String(b.notes) : null) : undefined,
      createdBy: req.auth!.id,
    });
    res.json({ build: result });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

pcbuilderRouter.post('/:id/approve', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const result = approveBuild(db, { tenantId, buildId: Number(req.params.id), createdBy: req.auth!.id });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'pcbuilder.build_approved',
      entity: 'pc_build',
      entityId: Number(req.params.id),
      ip: clientIp(req),
      details: { compatibility: result.compatibility },
    });
    res.json({ build: result });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

pcbuilderRouter.post('/:id/convert', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    ensureAccountingDefaults(db, tenantId);
    ensureInventoryDefaults(db, tenantId);
    const b = req.body ?? {};
    const mode = b.paymentMode === 'credit' || b.paymentMode === 'partial' || b.paymentMode === 'installment'
      ? b.paymentMode
      : 'cash';
    const result = convertBuild(db, {
      tenantId,
      buildId: Number(req.params.id),
      date: typeof b.date === 'string' ? b.date : new Date().toISOString().slice(0, 10),
      paymentMode: mode,
      customerId: b.customerId !== undefined && b.customerId !== null ? Number(b.customerId) : null,
      channel: b.channel === 'wholesale' ? 'wholesale' : 'retail',
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'pcbuilder.build_converted',
      entity: 'pc_build',
      entityId: Number(req.params.id),
      ip: clientIp(req),
      details: { saleId: result.sale.saleId },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

pcbuilderRouter.post('/:id/cancel', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const result = cancelBuild(db, { tenantId, buildId: Number(req.params.id) });
    res.json({ build: result });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
