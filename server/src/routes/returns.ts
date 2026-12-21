import { Router, type NextFunction, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import { ensureInventoryDefaults } from '../inventory.js';
import {
  postSaleReturn,
  type SaleLineInput,
  type SalePaymentInput,
  type SaleReturnInput,
  type SaleReturnLineInput,
} from '../sales.js';
import { postPurchaseReturn, type PurchaseReturnInput } from '../purchases.js';

export const returnsRouter = Router();
returnsRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('returns'));

returnsRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
  try {
    const tenantId = req.auth?.tenantId;
    if (tenantId) {
      ensureAccountingDefaults(getDb(), tenantId);
      ensureInventoryDefaults(getDb(), tenantId);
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

/* ---------------------------- Sales returns ---------------------------- */

returnsRouter.get('/sales', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const where: string[] = ['r.tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (req.query.saleId) {
    where.push('r.sale_id = ?');
    params.push(Number(req.query.saleId));
  }
  const rows = db
    .prepare(
      `SELECT r.*, s.sale_no, c.name AS customer_name FROM sales_returns r
       LEFT JOIN sales s ON s.id = r.sale_id
       LEFT JOIN customers c ON c.id = s.customer_id
       WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT 100`,
    )
    .all(...params) as unknown as Record<string, unknown>[];
  res.json({
    returns: rows.map((r) => ({
      id: Number(r.id),
      returnNo: Number(r.return_no),
      saleId: r.sale_id !== null ? Number(r.sale_id) : null,
      saleNo: r.sale_no !== null && r.sale_no !== undefined ? Number(r.sale_no) : null,
      customerName: (r.customer_name as string | null) ?? null,
      date: r.return_date as string,
      kind: r.kind as string,
      settlement: r.settlement as string,
      reason: r.reason as string,
      status: r.status as string,
      currency: r.currency as string,
      total: r.total as string,
      exchangeSaleId: r.exchange_sale_id !== null && r.exchange_sale_id !== undefined ? Number(r.exchange_sale_id) : null,
      entryId: r.entry_id !== null && r.entry_id !== undefined ? Number(r.entry_id) : null,
    })),
  });
});

/** Returnable quantities for a sale (caps enforced at POST time too). */
returnsRouter.get('/sales/:saleId/lines', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const saleId = Number(req.params.saleId);
  const sale = db.prepare('SELECT id FROM sales WHERE id = ? AND tenant_id = ?').get(saleId, tenantId) as
    | { id: number }
    | undefined;
  if (!sale) {
    res.status(404).json({ error: 'sale_not_found' });
    return;
  }
  const rows = db
    .prepare(
      `SELECT sl.id, sl.product_id, p.name AS product_name, sl.kind, sl.condition, sl.quantity,
              sl.unit_price, sl.line_total, sl.serials,
              COALESCE((SELECT SUM(rl.quantity) FROM sale_return_lines rl WHERE rl.sale_line_id = sl.id), 0) AS returned
       FROM sale_lines sl LEFT JOIN products p ON p.id = sl.product_id
       WHERE sl.sale_id = ? ORDER BY sl.id`,
    )
    .all(saleId) as unknown as Record<string, unknown>[];
  res.json({
    lines: rows.map((l) => {
      const sold = Number(l.quantity);
      const returned = Number(l.returned);
      return {
        saleLineId: Number(l.id),
        productId: l.product_id !== null ? Number(l.product_id) : null,
        productName: (l.product_name as string | null) ?? null,
        kind: l.kind as string,
        condition: l.condition as string,
        sold,
        returned,
        returnable: sold - returned,
        unitPrice: l.unit_price as string,
        lineTotal: l.line_total as string,
        serials: l.serials ? (JSON.parse(l.serials as string) as string[]) : [],
      };
    }),
  });
});

returnsRouter.post('/sales', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const b = req.body ?? {};
    const lines: SaleReturnLineInput[] = Array.isArray(b.lines)
      ? b.lines.map((l: Record<string, unknown>) => ({
          saleLineId: l.saleLineId !== undefined && l.saleLineId !== null ? Number(l.saleLineId) : undefined,
          productId: l.productId !== undefined && l.productId !== null ? Number(l.productId) : undefined,
          variantId: l.variantId !== undefined && l.variantId !== null ? Number(l.variantId) : 0,
          kind: l.kind === 'service' ? ('service' as const) : ('product' as const),
          quantity: Number(l.quantity),
          disposition:
            l.disposition === 'open_box' ||
            l.disposition === 'used' ||
            l.disposition === 'defective' ||
            l.disposition === 'repairable' ||
            l.disposition === 'supplier_return'
              ? l.disposition
              : ('sellable' as const),
          restockCondition: l.restockCondition === 'used' ? ('used' as const) : ('new' as const),
          serials: Array.isArray(l.serials) ? l.serials.map(String) : undefined,
        }))
      : [];
    const exLines: SaleLineInput[] = Array.isArray(b.exchange?.lines)
      ? (b.exchange.lines as Record<string, unknown>[]).map((l) => ({
          productId: l.productId !== undefined && l.productId !== null ? Number(l.productId) : undefined,
          variantId: l.variantId !== undefined && l.variantId !== null ? Number(l.variantId) : 0,
          kind: l.kind === 'service' ? ('service' as const) : ('product' as const),
          condition: l.condition === 'used' ? ('used' as const) : ('new' as const),
          quantity: Number(l.quantity),
          unitPrice: String(l.unitPrice ?? '') as never,
          discount:
            l.discount !== undefined && l.discount !== null && l.discount !== ''
              ? (String(l.discount) as never)
              : undefined,
          serials: Array.isArray(l.serials) ? l.serials.map(String) : undefined,
        }))
      : [];
    const exPayments: SalePaymentInput[] = Array.isArray(b.exchange?.payments)
      ? (b.exchange.payments as Record<string, unknown>[]).map((p) => ({
          registerId: p.registerId !== undefined && p.registerId !== null ? Number(p.registerId) : undefined,
          amount: String(p.amount ?? '') as never,
          currency: typeof p.currency === 'string' ? p.currency : undefined,
        }))
      : [];
    const input: SaleReturnInput = {
      tenantId,
      saleId: Number(b.saleId),
      date: typeof b.date === 'string' ? b.date : '',
      reason: typeof b.reason === 'string' ? b.reason : '',
      settlement:
        b.settlement === 'cash_refund'
          ? 'cash_refund'
          : b.settlement === 'exchange'
            ? 'exchange'
            : 'credit_note',
      registerId: b.registerId !== undefined && b.registerId !== null ? Number(b.registerId) : undefined,
      lines,
      exchange: b.exchange && typeof b.exchange === 'object' ? { lines: exLines, payments: exPayments } : undefined,
      clientRef: typeof b.clientRef === 'string' ? b.clientRef : null,
      notes: typeof b.notes === 'string' ? b.notes : null,
      createdBy: req.auth!.id,
    };
    const result = postSaleReturn(db, input);
    if (!result.duplicate) {
      audit(db, {
        tenantId,
        userId: req.auth!.id,
        action: 'returns.sale_return_created',
        entity: 'sales_return',
        entityId: result.returnId,
        ip: clientIp(req),
        details: { returnNo: result.returnNo, settlement: input.settlement },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

returnsRouter.get('/sales/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const r = db
    .prepare('SELECT * FROM sales_returns WHERE id = ? AND tenant_id = ?')
    .get(Number(req.params.id), tenantId) as Record<string, unknown> | undefined;
  if (!r) throw new AccountingError('return_not_found', 404);
  const lines = db
    .prepare(
      `SELECT rl.*, p.name AS product_name FROM sale_return_lines rl
       LEFT JOIN products p ON p.id = rl.product_id WHERE rl.return_id = ? ORDER BY rl.id`,
    )
    .all(Number(r.id)) as unknown as Record<string, unknown>[];
  res.json({
    return: {
      id: Number(r.id),
      returnNo: Number(r.return_no),
      saleId: r.sale_id !== null ? Number(r.sale_id) : null,
      date: r.return_date as string,
      kind: r.kind as string,
      settlement: r.settlement as string,
      reason: r.reason as string,
      status: r.status as string,
      currency: r.currency as string,
      total: r.total as string,
      exchangeSaleId: r.exchange_sale_id !== null && r.exchange_sale_id !== undefined ? Number(r.exchange_sale_id) : null,
      entryId: r.entry_id !== null && r.entry_id !== undefined ? Number(r.entry_id) : null,
    },
    lines: lines.map((l) => ({
      id: Number(l.id),
      productId: l.product_id !== null ? Number(l.product_id) : null,
      productName: (l.product_name as string | null) ?? null,
      kind: l.kind as string,
      quantity: Number(l.quantity),
      unitPrice: l.unit_price as string,
      lineTotal: l.line_total as string,
      disposition: l.disposition as string,
      restockCondition: (l.restock_condition as string | null) ?? null,
      serials: l.serials ? (JSON.parse(l.serials as string) as string[]) : [],
    })),
  });
});

/* --------------------------- Purchase returns --------------------------- */

returnsRouter.get('/purchase', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare(
      `SELECT pr.*, sp.name AS supplier_name FROM purchase_returns pr
       LEFT JOIN suppliers sp ON sp.id = pr.supplier_id
       WHERE pr.tenant_id = ? ORDER BY pr.id DESC LIMIT 100`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    returns: rows.map((r) => ({
      id: Number(r.id),
      returnNo: Number(r.return_no),
      supplierId: Number(r.supplier_id),
      supplierName: (r.supplier_name as string | null) ?? null,
      purchaseId: r.purchase_id !== null ? Number(r.purchase_id) : null,
      date: r.return_date as string,
      reason: r.reason as string,
      settlement: r.settlement as string,
      currency: r.currency as string,
      total: r.total as string,
      entryId: r.entry_id !== null && r.entry_id !== undefined ? Number(r.entry_id) : null,
    })),
  });
});

returnsRouter.post('/purchase', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const b = req.body ?? {};
    const lines: PurchaseReturnInput['lines'] = Array.isArray(b.lines)
      ? b.lines.map((l: Record<string, unknown>) => ({
          purchaseLineId: l.purchaseLineId !== undefined && l.purchaseLineId !== null ? Number(l.purchaseLineId) : undefined,
          productId: Number(l.productId),
          variantId: l.variantId !== undefined && l.variantId !== null ? Number(l.variantId) : 0,
          quantity: Number(l.quantity),
          condition: l.condition === 'used' ? ('used' as const) : ('new' as const),
          serials: Array.isArray(l.serials) ? l.serials.map(String) : undefined,
        }))
      : [];
    const input: PurchaseReturnInput = {
      tenantId,
      supplierId: Number(b.supplierId),
      purchaseId: b.purchaseId !== undefined && b.purchaseId !== null ? Number(b.purchaseId) : null,
      warehouseId: b.warehouseId !== undefined && b.warehouseId !== null ? Number(b.warehouseId) : undefined,
      date: typeof b.date === 'string' ? b.date : '',
      reason: typeof b.reason === 'string' ? b.reason : '',
      settlement: b.settlement === 'cash' ? 'cash' : 'ap',
      registerId: b.registerId !== undefined && b.registerId !== null ? Number(b.registerId) : undefined,
      lines,
      clientRef: typeof b.clientRef === 'string' ? b.clientRef : null,
      notes: typeof b.notes === 'string' ? b.notes : null,
      createdBy: req.auth!.id,
    };
    const result = postPurchaseReturn(db, input);
    if (!result.duplicate) {
      audit(db, {
        tenantId,
        userId: req.auth!.id,
        action: 'returns.purchase_return_created',
        entity: 'purchase_return',
        entityId: result.returnId,
        ip: clientIp(req),
        details: { returnNo: result.returnNo, settlement: input.settlement },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

returnsRouter.get('/purchase/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const r = db
    .prepare('SELECT * FROM purchase_returns WHERE id = ? AND tenant_id = ?')
    .get(Number(req.params.id), tenantId) as Record<string, unknown> | undefined;
  if (!r) throw new AccountingError('return_not_found', 404);
  const lines = db
    .prepare(
      `SELECT rl.*, p.name AS product_name FROM purchase_return_lines rl
       LEFT JOIN products p ON p.id = rl.product_id WHERE rl.return_id = ? ORDER BY rl.id`,
    )
    .all(Number(r.id)) as unknown as Record<string, unknown>[];
  res.json({
    return: {
      id: Number(r.id),
      returnNo: Number(r.return_no),
      supplierId: Number(r.supplier_id),
      purchaseId: r.purchase_id !== null ? Number(r.purchase_id) : null,
      date: r.return_date as string,
      reason: r.reason as string,
      settlement: r.settlement as string,
      currency: r.currency as string,
      total: r.total as string,
      entryId: r.entry_id !== null && r.entry_id !== undefined ? Number(r.entry_id) : null,
    },
    lines: lines.map((l) => ({
      id: Number(l.id),
      productId: l.product_id !== null ? Number(l.product_id) : null,
      productName: (l.product_name as string | null) ?? null,
      quantity: Number(l.quantity),
      unitCost: l.unit_cost as string,
      lineTotal: l.line_total as string,
      disposition: (l.disposition as string | null) ?? null,
      serials: l.serials ? (JSON.parse(l.serials as string) as string[]) : [],
    })),
  });
});
