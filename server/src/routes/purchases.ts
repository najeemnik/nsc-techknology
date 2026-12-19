import { Router, type NextFunction, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import { ensureInventoryDefaults, defaultWarehouse } from '../inventory.js';
import { postPurchase } from '../purchases.js';
import { isValidAmount, isValidDec, type Dec } from '../decimal.js';

export const purchasesRouter = Router();
purchasesRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('purchases'));

/** Purchases touch inventory + AP + cash through the accounting engine. */
purchasesRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
  try {
    const tenantId = req.auth?.tenantId;
    if (tenantId) {
      ensureInventoryDefaults(getDb(), tenantId);
      ensureAccountingDefaults(getDb(), tenantId);
    }
    next();
  } catch (e) {
    next(e);
  }
});

function fail(res: Response, e: unknown): boolean {
  if (e instanceof AccountingError) {
    res.status(e.status).json({ error: e.message });
    return true;
  }
  return false;
}

function tenantOf(req: AuthedRequest): number {
  const t = req.auth!.tenantId;
  if (t === null) throw new AccountingError('forbidden', 403);
  return t;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IMAGE_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_CHARS = 60_000;

/* -------------------------------- Purchases -------------------------------- */

purchasesRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const filters = ['p.tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (req.query.supplierId) {
    filters.push('p.supplier_id = ?');
    params.push(Number(req.query.supplierId));
  }
  if (req.query.status) {
    filters.push('p.status = ?');
    params.push(String(req.query.status));
  }
  if (typeof req.query.from === 'string' && DATE_RE.test(req.query.from)) {
    filters.push('p.purchase_date >= ?');
    params.push(req.query.from);
  }
  if (typeof req.query.to === 'string' && DATE_RE.test(req.query.to)) {
    filters.push('p.purchase_date <= ?');
    params.push(req.query.to);
  }
  const rows = db
    .prepare(
      `SELECT p.*, s.name AS supplier_name, w.name AS warehouse_name,
              (SELECT COUNT(*) FROM purchase_lines l WHERE l.purchase_id = p.id) AS line_count
       FROM purchases p
       JOIN suppliers s ON s.id = p.supplier_id
       JOIN warehouses w ON w.id = p.warehouse_id
       WHERE ${filters.join(' AND ')}
       ORDER BY p.purchase_date DESC, p.purchase_no DESC LIMIT 200`,
    )
    .all(...(params as never[])) as unknown as Record<string, unknown>[];
  res.json({
    purchases: rows.map((p) => ({
      id: Number(p.id),
      purchaseNo: Number(p.purchase_no),
      supplierId: Number(p.supplier_id),
      supplierName: p.supplier_name as string,
      invoiceNo: (p.invoice_no as string | null) ?? null,
      date: p.purchase_date as string,
      dueDate: (p.due_date as string | null) ?? null,
      warehouseId: Number(p.warehouse_id),
      warehouseName: p.warehouse_name as string,
      currency: p.currency as string,
      total: p.total as string,
      totalFunc: p.total_func as string,
      paidFunc: p.paid_func as string,
      landedTotal: p.landed_total as string,
      paymentMode: p.payment_mode as string,
      status: p.status as string,
      lineCount: Number(p.line_count),
    })),
  });
});

purchasesRouter.get('/:id', (req: AuthedRequest, res, next) => {
  // fall through for named routes registered below (e.g. /orders, /receipts)
  if (!/^\d+$/.test(String(req.params.id))) {
    next();
    return;
  }
  const db = getDb();
  const tenantId = tenantOf(req);
  const id = Number(req.params.id);
  const p = db
    .prepare(
      `SELECT p.*, s.name AS supplier_name, w.name AS warehouse_name
       FROM purchases p
       JOIN suppliers s ON s.id = p.supplier_id
       JOIN warehouses w ON w.id = p.warehouse_id
       WHERE p.id = ? AND p.tenant_id = ?`,
    )
    .get(id, tenantId) as Record<string, unknown> | undefined;
  if (!p) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  const lines = db
    .prepare(
      `SELECT l.*, pr.code AS product_code, pr.name AS product_name
       FROM purchase_lines l JOIN products pr ON pr.id = l.product_id
       WHERE l.purchase_id = ? ORDER BY l.id`,
    )
    .all(id) as unknown as Record<string, unknown>[];
  const expenses = db
    .prepare('SELECT * FROM purchase_expenses WHERE purchase_id = ? ORDER BY id')
    .all(id) as unknown as Record<string, unknown>[];
  let attachments: unknown[] = [];
  try {
    attachments = p.attachments ? (JSON.parse(p.attachments as string) as unknown[]) : [];
  } catch {
    attachments = [];
  }
  res.json({
    purchase: {
      id: Number(p.id),
      purchaseNo: Number(p.purchase_no),
      supplierId: Number(p.supplier_id),
      supplierName: p.supplier_name as string,
      poId: (p.po_id as number | null) ?? null,
      receiptId: (p.receipt_id as number | null) ?? null,
      invoiceNo: (p.invoice_no as string | null) ?? null,
      date: p.purchase_date as string,
      dueDate: (p.due_date as string | null) ?? null,
      warehouseId: Number(p.warehouse_id),
      warehouseName: p.warehouse_name as string,
      currency: p.currency as string,
      fxRate: p.fx_rate as string,
      subtotal: p.subtotal as string,
      discountTotal: p.discount_total as string,
      expenseTotal: p.expense_total as string,
      landedTotal: p.landed_total as string,
      total: p.total as string,
      totalFunc: p.total_func as string,
      paidFunc: p.paid_func as string,
      paymentMode: p.payment_mode as string,
      paidNow: p.paid_now as string,
      status: p.status as string,
      warrantyNotes: (p.warranty_notes as string | null) ?? null,
      notes: (p.notes as string | null) ?? null,
      attachments,
      entryId: (p.entry_id as number | null) ?? null,
      lines: lines.map((l) => ({
        id: Number(l.id),
        productId: Number(l.product_id),
        productCode: l.product_code as string,
        productName: l.product_name as string,
        variantId: Number(l.variant_id),
        condition: l.condition as string,
        quantity: Number(l.quantity),
        unitCost: l.unit_cost as string,
        discount: l.discount as string,
        lineTotal: l.line_total as string,
        landedShare: l.landed_share as string,
        warrantyMonths: Number(l.warranty_months),
        serials: l.serials ? (JSON.parse(l.serials as string) as string[]) : [],
      })),
      expenses: expenses.map((e) => ({
        id: Number(e.id),
        kind: e.kind as string,
        description: (e.description as string | null) ?? null,
        amount: e.amount as string,
        eligible: e.eligible === 1,
      })),
    },
  });
});

function parsePurchaseBody(body: Record<string, unknown>) {
  const { date, dueDate, invoiceNo, supplierId, warehouseId, poId, currency, lines, expenses, payment, notes, warrantyNotes, attachments } =
    body ?? {};
  if (typeof date !== 'string' || !DATE_RE.test(date)) throw new AccountingError('invalid_date');
  if (dueDate !== undefined && dueDate !== null && (typeof dueDate !== 'string' || !DATE_RE.test(dueDate))) {
    throw new AccountingError('invalid_due_date');
  }
  if (!Array.isArray(lines) || lines.length === 0) throw new AccountingError('invalid_lines');
  const parsedLines = lines.map((raw) => {
    const l = raw as Record<string, unknown>;
    const quantity = Number(l.quantity);
    return {
      productId: Number(l.productId),
      variantId: l.variantId !== undefined && l.variantId !== null ? Number(l.variantId) : undefined,
      poLineId: l.poLineId !== undefined && l.poLineId !== null ? Number(l.poLineId) : undefined,
      description: typeof l.description === 'string' ? l.description : undefined,
      condition: l.condition as 'new' | 'used' | undefined,
      quantity,
      unitCost: String(l.unitCost ?? '') as Dec,
      discount: l.discount !== undefined && l.discount !== null ? (String(l.discount) as Dec) : undefined,
      warrantyMonths: l.warrantyMonths !== undefined && l.warrantyMonths !== null ? Number(l.warrantyMonths) : undefined,
      serials: Array.isArray(l.serials) ? (l.serials as unknown[]).map(String) : undefined,
    };
  });
  const parsedExpenses = Array.isArray(expenses)
    ? expenses.map((raw) => {
        const e = raw as Record<string, unknown>;
        return {
          kind: e.kind as 'freight' | 'customs' | 'loading' | 'insurance' | 'other',
          description: typeof e.description === 'string' ? e.description : undefined,
          amount: String(e.amount ?? '') as Dec,
          eligible: e.eligible !== false,
        };
      })
    : [];
  const paymentObj = (payment ?? {}) as Record<string, unknown>;
  const mode = paymentObj.mode === 'cash' || paymentObj.mode === 'partial' ? paymentObj.mode : 'credit';
  if (attachments !== undefined && attachments !== null) {
    if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) {
      throw new AccountingError('invalid_attachments');
    }
    for (const a of attachments) {
      const att = a as Record<string, unknown>;
      if (
        typeof att.dataUrl !== 'string' ||
        att.dataUrl.length > MAX_ATTACHMENT_CHARS ||
        !IMAGE_RE.test(att.dataUrl) ||
        typeof att.name !== 'string' ||
        !att.name.trim() ||
        att.name.length > 100
      ) {
        throw new AccountingError('invalid_attachment');
      }
    }
  }
  return {
    date,
    dueDate: dueDate as string | undefined,
    invoiceNo: typeof invoiceNo === 'string' && invoiceNo.trim() ? invoiceNo.trim() : undefined,
    supplierId: Number(supplierId),
    warehouseId: warehouseId !== undefined && warehouseId !== null ? Number(warehouseId) : undefined,
    poId: poId !== undefined && poId !== null ? Number(poId) : undefined,
    currency: typeof currency === 'string' && currency ? currency : 'AFN',
    lines: parsedLines,
    expenses: parsedExpenses,
    paymentMode: mode as 'cash' | 'credit' | 'partial',
    paidNow:
      paymentObj.amount !== undefined && paymentObj.amount !== null ? (String(paymentObj.amount) as Dec) : undefined,
    registerId:
      paymentObj.registerId !== undefined && paymentObj.registerId !== null
        ? Number(paymentObj.registerId)
        : undefined,
    notes: typeof notes === 'string' ? notes : null,
    warrantyNotes: typeof warrantyNotes === 'string' ? warrantyNotes : undefined,
    attachments: attachments as unknown[] | undefined,
  };
}

purchasesRouter.post('/', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const parsed = parsePurchaseBody((req.body ?? {}) as Record<string, unknown>);
    // cash defaults paidNow to the full total inside the engine; partial requires an explicit amount
    if (parsed.paymentMode === 'partial' && (parsed.paidNow === undefined || !isValidAmount(parsed.paidNow))) {
      res.status(400).json({ error: 'invalid_paid_now' });
      return;
    }
    if (parsed.paymentMode === 'cash' && parsed.paidNow !== undefined && !isValidAmount(parsed.paidNow)) {
      res.status(400).json({ error: 'invalid_paid_now' });
      return;
    }
    const result = postPurchase(db, { tenantId, createdBy: req.auth!.id, ...parsed });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.purchase_posted',
      entity: 'purchase',
      entityId: result.purchaseId,
      ip: clientIp(req),
      details: {
        purchaseNo: result.purchaseNo,
        supplierId: parsed.supplierId,
        total: result.total,
        paymentMode: parsed.paymentMode,
        landed: result.landedTotal,
      },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------ Purchase orders ------------------------------ */

purchasesRouter.get('/orders', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare(
      `SELECT o.*, s.name AS supplier_name, w.name AS warehouse_name
       FROM purchase_orders o
       JOIN suppliers s ON s.id = o.supplier_id
       JOIN warehouses w ON w.id = o.warehouse_id
       WHERE o.tenant_id = ? ORDER BY o.order_date DESC, o.po_no DESC LIMIT 200`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  const lineStmt = db.prepare(
    `SELECT l.*, pr.code AS product_code, pr.name AS product_name
     FROM purchase_order_lines l JOIN products pr ON pr.id = l.product_id WHERE l.po_id = ? ORDER BY l.id`,
  );
  res.json({
    orders: rows.map((o) => ({
      id: Number(o.id),
      poNo: Number(o.po_no),
      supplierId: Number(o.supplier_id),
      supplierName: o.supplier_name as string,
      orderDate: o.order_date as string,
      expectedDate: (o.expected_date as string | null) ?? null,
      warehouseId: Number(o.warehouse_id),
      warehouseName: o.warehouse_name as string,
      status: o.status as string,
      currency: o.currency as string,
      total: o.total as string,
      notes: (o.notes as string | null) ?? null,
      lines: (lineStmt.all(Number(o.id)) as unknown as Record<string, unknown>[]).map((l) => ({
        id: Number(l.id),
        productId: Number(l.product_id),
        productCode: l.product_code as string,
        productName: l.product_name as string,
        quantity: Number(l.quantity),
        receivedQty: Number(l.received_qty),
        unitCost: l.unit_cost as string,
        discount: l.discount as string,
        warrantyMonths: Number(l.warranty_months),
      })),
    })),
  });
});

purchasesRouter.post('/orders', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { supplierId, orderDate, expectedDate, warehouseId, currency, lines, notes } =
      (req.body ?? {}) as Record<string, unknown>;
    if (typeof orderDate !== 'string' || !DATE_RE.test(orderDate)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (expectedDate !== undefined && expectedDate !== null && (typeof expectedDate !== 'string' || !DATE_RE.test(expectedDate))) {
      res.status(400).json({ error: 'invalid_due_date' });
      return;
    }
    const supplier = db
      .prepare('SELECT id FROM suppliers WHERE id = ? AND tenant_id = ? AND active = 1')
      .get(Number(supplierId), tenantId);
    if (!supplier) {
      res.status(404).json({ error: 'supplier_not_found' });
      return;
    }
    const whId = warehouseId !== undefined && warehouseId !== null ? Number(warehouseId) : defaultWarehouse(db, tenantId).id;
    if (!db.prepare('SELECT id FROM warehouses WHERE id = ? AND tenant_id = ?').get(whId, tenantId)) {
      res.status(400).json({ error: 'invalid_warehouse' });
      return;
    }
    if (!Array.isArray(lines) || lines.length === 0) {
      res.status(400).json({ error: 'invalid_lines' });
      return;
    }
    const parsedLines = lines.map((raw) => {
      const l = raw as Record<string, unknown>;
      const quantity = Number(l.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) throw new AccountingError('invalid_quantity');
      if (!isValidAmount(String(l.unitCost ?? ''))) throw new AccountingError('invalid_amount');
      const discount = l.discount !== undefined && l.discount !== null ? String(l.discount) : '0';
      if (!isValidDec(discount) || decCmpLocal(discount, '0') < 0) throw new AccountingError('invalid_amount');
      const productId = Number(l.productId);
      if (!db.prepare('SELECT id FROM products WHERE id = ? AND tenant_id = ? AND active = 1').get(productId, tenantId)) {
        throw new AccountingError('product_not_found', 404);
      }
      return {
        productId,
        variantId: l.variantId !== undefined && l.variantId !== null ? Number(l.variantId) : 0,
        quantity,
        unitCost: String(l.unitCost) as Dec,
        discount: discount as Dec,
        warrantyMonths: l.warrantyMonths !== undefined && l.warrantyMonths !== null ? Number(l.warrantyMonths) : 0,
      };
    });
    const subtotal = parsedLines.reduce(
      (acc, l) => addLocal(acc, mulLocal(String(l.quantity), l.unitCost)),
      '0',
    );
    const total = parsedLines.reduce(
      (acc, l) => addLocal(acc, subLocal(mulLocal(String(l.quantity), l.unitCost), l.discount)),
      '0',
    );

    const created = withTransactionLocal((c) => {
      const poNo = (
        c.prepare('SELECT COALESCE(MAX(po_no), 0) AS n FROM purchase_orders WHERE tenant_id = ?').get(tenantId) as {
          n: number;
        }
      ).n + 1;
      const info = c
        .prepare(
          `INSERT INTO purchase_orders
             (tenant_id, po_no, supplier_id, order_date, expected_date, warehouse_id, status, currency, subtotal, total, notes, created_by)
           VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
        )
        .run(
          tenantId,
          poNo,
          Number(supplierId),
          orderDate,
          expectedDate ?? null,
          whId,
          typeof currency === 'string' && currency ? currency : 'AFN',
          subtotal,
          total,
          typeof notes === 'string' ? notes : null,
          req.auth!.id,
        );
      const poId = Number(info.lastInsertRowid);
      const ins = c.prepare(
        `INSERT INTO purchase_order_lines (po_id, product_id, variant_id, quantity, unit_cost, discount, warranty_months)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const l of parsedLines) {
        ins.run(poId, l.productId, l.variantId, l.quantity, l.unitCost, l.discount, l.warrantyMonths);
      }
      return { id: poId, poNo };
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.po_created',
      entity: 'purchase_order',
      entityId: created.id,
      ip: clientIp(req),
      details: { poNo: created.poNo },
    });
    res.status(201).json(created);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

purchasesRouter.post('/orders/:id/status', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const po = db
      .prepare('SELECT id, status FROM purchase_orders WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as { id: number; status: string } | undefined;
    if (!po) {
      res.status(404).json({ error: 'po_not_found' });
      return;
    }
    const { status } = req.body ?? {};
    if (status !== 'sent' && status !== 'cancelled') {
      res.status(400).json({ error: 'invalid_status' });
      return;
    }
    if (po.status !== 'draft' && !(po.status === 'sent' && status === 'cancelled')) {
      res.status(409).json({ error: 'po_not_open' });
      return;
    }
    db.prepare('UPDATE purchase_orders SET status = ?, updated_at = datetime(\'now\') WHERE id = ?').run(
      status,
      id,
    );
    res.json({ id, status });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/** Receive goods against a PO: posts stock + invoice + accounting atomically. */
purchasesRouter.post('/orders/:id/receive', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const poId = Number(req.params.id);
    const po = db
      .prepare('SELECT * FROM purchase_orders WHERE id = ? AND tenant_id = ?')
      .get(poId, tenantId) as Record<string, unknown> | undefined;
    if (!po) {
      res.status(404).json({ error: 'po_not_found' });
      return;
    }
    if (po.status === 'cancelled' || po.status === 'received') {
      res.status(409).json({ error: 'po_not_open' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    // default: receive everything still open on the PO at the PO's costs
    const poLines = db
      .prepare(
        `SELECT l.*, pr.condition AS product_condition FROM purchase_order_lines l
         JOIN products pr ON pr.id = l.product_id WHERE l.po_id = ?`,
      )
      .all(poId) as unknown as Record<string, unknown>[];
    const bodyLines = Array.isArray(body.lines) ? (body.lines as Record<string, unknown>[]) : null;
    // Default: one receive-line per PO line, keeping the exact poLine id so
    // duplicate product lines on the same PO each receive their own quantity.
    const source = bodyLines ?? poLines.map((l) => ({ poLineId: l.id }));
    const usedPoLines = new Set<number>();
    const lines = source.map((raw) => {
      const l = raw as Record<string, unknown>;
      let poLine: Record<string, unknown> | undefined;
      if (l.poLineId !== undefined && l.poLineId !== null) {
        poLine = poLines.find((p) => Number(p.id) === Number(l.poLineId));
      } else {
        const productId = Number(l.productId ?? l.product_id);
        const variantId = Number(l.variantId ?? l.variant_id ?? 0) || 0;
        poLine = poLines.find(
          (p) =>
            !usedPoLines.has(Number(p.id)) &&
            Number(p.product_id) === productId &&
            Number(p.variant_id) === variantId,
        );
      }
      if (!poLine) throw new AccountingError('po_line_not_found', 404);
      usedPoLines.add(Number(poLine.id));
      const productId = Number(poLine.product_id);
      const variantId = Number(poLine.variant_id ?? 0) || 0;
      const remaining = Number(poLine.quantity) - Number(poLine.received_qty);
      const quantity = l.quantity !== undefined ? Number(l.quantity) : remaining;
      if (!Number.isInteger(quantity) || quantity <= 0 || quantity > remaining) {
        throw new AccountingError('invalid_quantity');
      }
      return {
        productId,
        variantId,
        poLineId: Number(poLine.id),
        quantity,
        unitCost: String(poLine.unit_cost) as Dec,
        discount: String(poLine.discount) as Dec,
        warrantyMonths: Number(poLine.warranty_months),
        condition:
          (l.condition as 'new' | 'used' | undefined) ?? (poLine.product_condition === 'used' ? 'used' : undefined),
        serials: Array.isArray(l.serials) ? (l.serials as unknown[]).map(String) : undefined,
      };
    });
    const payment = (body.payment ?? {}) as Record<string, unknown>;
    const parsed = parsePurchaseBody({
      ...body,
      supplierId: po.supplier_id,
      warehouseId: body.warehouseId ?? po.warehouse_id,
      poId,
      currency: body.currency ?? po.currency,
      date: body.date ?? po.order_date,
      lines,
      payment: payment.mode ? payment : { mode: 'credit' },
    });
    const result = postPurchase(db, { tenantId, createdBy: req.auth!.id, ...parsed });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.po_received',
      entity: 'purchase_order',
      entityId: poId,
      ip: clientIp(req),
      details: { poNo: po.po_no, purchaseNo: result.purchaseNo },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Receipts -------------------------------- */

purchasesRouter.get('/receipts', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare(
      `SELECT r.*, s.name AS supplier_name, w.name AS warehouse_name
       FROM goods_receipts r
       JOIN suppliers s ON s.id = r.supplier_id
       JOIN warehouses w ON w.id = r.warehouse_id
       WHERE r.tenant_id = ? ORDER BY r.receipt_date DESC, r.receipt_no DESC LIMIT 200`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    receipts: rows.map((r) => ({
      id: Number(r.id),
      receiptNo: Number(r.receipt_no),
      supplierId: Number(r.supplier_id),
      supplierName: r.supplier_name as string,
      poId: (r.po_id as number | null) ?? null,
      date: r.receipt_date as string,
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name as string,
    })),
  });
});

/* Local decimal helpers (imports kept minimal at route level). */
import {
  decAdd as addLocal,
  decCmp as decCmpLocal,
  decMul as mulLocal,
  decSub as subLocal,
} from '../decimal.js';
import { withTransaction as withTransactionLocal } from '../db.js';
