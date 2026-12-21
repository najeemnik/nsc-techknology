import { Router, type NextFunction, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import { effectiveModule } from '../modules.js';
import { buildForSale, detectLocale, ensureDocument } from '../invoices.js';
import { ensureInventoryDefaults } from '../inventory.js';
import {
  applyCustomerAdvance,
  cancelQuotation,
  completeSuspendedSale,
  convertQuotation,
  createQuotation,
  deleteSuspendedSale,
  postCustomerPayment,
  postSale,
  type SaleInput,
  type SaleLineInput,
} from '../sales.js';

export const salesRouter = Router();
salesRouter.use(requireAuth, requireRole('owner', 'manager', 'staff'), requireModule('sales'));

salesRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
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

/** staff must not see purchase cost / profit */
function stripForStaff(req: AuthedRequest): boolean {
  return req.auth?.role === 'staff';
}

/* -------------------------------- POS -------------------------------- */

salesRouter.get('/pos/lookup', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const barcode = typeof req.query.barcode === 'string' ? req.query.barcode.trim() : '';
  const serial = typeof req.query.serial === 'string' ? req.query.serial.trim() : '';
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const channel = req.query.channel === 'wholesale' ? 'wholesale' : 'retail';

  let product: Record<string, unknown> | undefined;
  if (barcode) {
    product = db
      .prepare('SELECT * FROM products WHERE tenant_id = ? AND active = 1 AND barcode = ?')
      .get(tenantId, barcode) as Record<string, unknown> | undefined;
  } else if (serial) {
    product = (db
      .prepare(
        `SELECT p.* FROM serial_numbers sn
         JOIN products p ON p.id = sn.product_id
         WHERE sn.tenant_id = ? AND sn.serial = ? AND sn.active = 1
         ORDER BY sn.id DESC LIMIT 1`,
      )
      .get(tenantId, serial) ?? undefined) as Record<string, unknown> | undefined;
  } else if (q) {
    product = (db
      .prepare(
        `SELECT * FROM products WHERE tenant_id = ? AND active = 1
           AND (name LIKE ? OR sku LIKE ? OR barcode LIKE ?)
         ORDER BY name LIMIT 1`,
      )
      .get(tenantId, `%${q}%`, `%${q}%`, `%${q}%`) ?? undefined) as Record<string, unknown> | undefined;
  }
  if (!product) {
    res.status(404).json({ error: 'product_not_found' });
    return;
  }
  const stock = db
    .prepare(
      `SELECT COALESCE(SUM(quantity), 0) AS qty FROM stock_levels
       WHERE tenant_id = ? AND product_id = ? AND ownership = 'owned'`,
    )
    .get(tenantId, Number(product.id)) as { qty: number };
  // purchase cost / margin never leaves this endpoint (staff-visible by design)
  const prices: { retail: string; wholesale: string; default: string } = {
    retail: (product.retail_price as string | null) ?? '0',
    wholesale: (product.wholesale_price as string | null) ?? '0',
    default:
      channel === 'wholesale' ? ((product.wholesale_price as string | null) ?? '0') : ((product.retail_price as string | null) ?? '0'),
  };
  // customer-specific price overrides the channel default for this lookup
  const customerId = req.query.customerId ? Number(req.query.customerId) : null;
  if (customerId) {
    const cp = db
      .prepare(
        'SELECT price FROM customer_prices WHERE tenant_id = ? AND customer_id = ? AND product_id = ? AND variant_id = 0',
      )
      .get(tenantId, customerId, Number(product.id)) as { price: string } | undefined;
    if (cp) prices.default = cp.price;
  }
  res.json({
    product: {
      id: Number(product.id),
      name: product.name as string,
      sku: product.code as string,
      barcode: (product.barcode as string | null) ?? null,
      kind: product.kind as string,
      trackSerials: product.track_serials === 1,
      valuationMethod: product.valuation_method as string,
    },
    prices,
    stock: { quantity: stock.qty },
    ...(serial ? { serial } : {}),
  });
});

salesRouter.get('/pos/recent', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const customers = db
    .prepare(
      `SELECT id, code, name, phone FROM customers
       WHERE tenant_id = ? AND active = 1 ORDER BY id DESC LIMIT 5`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  const products = db
    .prepare(
      `SELECT p.id, p.name, p.code AS sku, SUM(sl.quantity) AS sold
       FROM sale_lines sl
       JOIN sales s ON s.id = sl.sale_id
       JOIN products p ON p.id = sl.product_id
       WHERE s.tenant_id = ? AND s.status = 'completed' AND s.sale_date >= date('now', '-30 days')
       GROUP BY p.id ORDER BY sold DESC LIMIT 10`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    customers: customers.map((c) => ({ id: Number(c.id), code: c.code, name: c.name, phone: c.phone })),
    products: products.map((p) => ({ id: Number(p.id), name: p.name, sku: p.sku, sold: Number(p.sold) })),
  });
});

/* ------------------------------ Sales ------------------------------ */

function parseBodyToSaleInput(req: AuthedRequest): SaleInput {
  const b = req.body ?? {};
  const lines: SaleLineInput[] = Array.isArray(b.lines)
    ? b.lines.map((l: Record<string, unknown>) => ({
        productId: l.productId !== undefined && l.productId !== null ? Number(l.productId) : undefined,
        variantId: l.variantId !== undefined && l.variantId !== null ? Number(l.variantId) : 0,
        kind: l.kind === 'service' ? ('service' as const) : ('product' as const),
        description: typeof l.description === 'string' ? l.description : undefined,
        condition: l.condition === 'used' ? ('used' as const) : ('new' as const),
        quantity: Number(l.quantity),
        unitPrice: String(l.unitPrice ?? '') as never,
        discount: l.discount !== undefined && l.discount !== null && l.discount !== '' ? (String(l.discount) as never) : undefined,
        serials: Array.isArray(l.serials) ? l.serials.map(String) : undefined,
        warrantyMonths:
          l.warrantyMonths !== undefined && l.warrantyMonths !== null && Number.isInteger(Number(l.warrantyMonths))
            ? Number(l.warrantyMonths)
            : undefined,
      }))
    : [];
  const payments = Array.isArray(b.payments)
    ? b.payments.map((p: Record<string, unknown>) => ({
        registerId: p.registerId !== undefined && p.registerId !== null ? Number(p.registerId) : undefined,
        amount: String(p.amount ?? '') as never,
        currency: typeof p.currency === 'string' ? p.currency : undefined,
      }))
    : [];
  const tradeIn =
    b.tradeIn && typeof b.tradeIn === 'object'
      ? {
          productId: Number((b.tradeIn as Record<string, unknown>).productId),
          condition: (b.tradeIn as Record<string, unknown>).condition === 'used' ? ('used' as const) : ('new' as const),
          value: String((b.tradeIn as Record<string, unknown>).value ?? '0') as never,
        }
      : undefined;
  return {
    tenantId: 0, // filled by caller
    date: typeof b.date === 'string' ? b.date : '',
    paymentMode:
      b.paymentMode === 'cash' || b.paymentMode === 'partial' || b.paymentMode === 'installment'
        ? b.paymentMode
        : 'credit',
    channel: b.channel === 'wholesale' ? 'wholesale' : 'retail',
    customerId: b.customerId !== undefined && b.customerId !== null ? Number(b.customerId) : undefined,
    currency: typeof b.currency === 'string' ? b.currency : undefined,
    tendered: b.tendered !== undefined && b.tendered !== null && b.tendered !== '' ? (String(b.tendered) as never) : undefined,
    tradeIn,
    payments,
    discount: b.discount !== undefined && b.discount !== null && b.discount !== '' ? (String(b.discount) as never) : undefined,
    lines,
    reservationIds: Array.isArray(b.reservationIds) ? b.reservationIds.map(Number) : undefined,
    dueDate: typeof b.dueDate === 'string' && b.dueDate ? b.dueDate : null,
    suspended: b.suspended === true,
    notes: typeof b.notes === 'string' ? b.notes : null,
    clientRef: typeof b.clientRef === 'string' ? b.clientRef : null,
    createdBy: 0, // filled by caller
  };
}

/**
 * Phase 7: every completed sale gets its invoice PDF persisted (idempotent).
 * Generation never fails the sale — errors are logged and the API response
 * stays unchanged.
 */
async function generateSaleInvoice(
  db: ReturnType<typeof getDb>,
  tenantId: number,
  saleId: number,
  userId: number,
): Promise<void> {
  try {
    const row = db
      .prepare('SELECT status FROM sales WHERE id = ? AND tenant_id = ?')
      .get(saleId, tenantId) as { status: string } | undefined;
    if (!row || row.status !== 'completed') return;
    const eff = effectiveModule(db, tenantId, 'owner', userId, 'invoices_pdf');
    if (!eff || eff.reason === 'unavailable' || !eff.allowed) return;
    await ensureDocument(
      db,
      tenantId,
      'sales_invoice',
      String(saleId),
      () => buildForSale(db, tenantId, saleId, detectLocale(db, tenantId)),
      { userId },
    );
  } catch (e) {
    console.error('invoice_generation_failed', saleId, e);
  }
}

salesRouter.post('/', async (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const input = parseBodyToSaleInput(req);
    input.tenantId = tenantId;
    input.createdBy = req.auth!.id;
    const result = postSale(db, input);
    if (!result.duplicate) {
      audit(db, {
        tenantId,
        userId: req.auth!.id,
        action: 'sales.sale_created',
        entity: 'sale',
        entityId: result.saleId,
        ip: clientIp(req),
        details: { saleNo: result.saleNo, paymentMode: input.paymentMode },
      });
    }
    if (!result.duplicate) {
      await generateSaleInvoice(db, tenantId, result.saleId, req.auth!.id);
    }
    const staff = stripForStaff(req);
    res.status(result.duplicate ? 200 : 201).json(staff ? stripSale(result) : result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

function stripSale<T extends object>(o: T): T {
  const clone = { ...(o as Record<string, unknown>) };
  // postSale/loadSaleResult/completeSuspendedSale return cogs + margin (functional);
  // totalCost/grossProfit/marginPct are the GET-detail keys and stay belt-and-suspenders.
  delete clone.cogs;
  delete clone.margin;
  delete clone.totalCost;
  delete clone.grossProfit;
  delete clone.marginPct;
  return clone as T;
}

salesRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const where: string[] = ['s.tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (typeof req.query.status === 'string') {
    where.push('s.status = ?');
    params.push(req.query.status);
  }
  if (req.query.customerId) {
    where.push('s.customer_id = ?');
    params.push(Number(req.query.customerId));
  }
  if (typeof req.query.from === 'string' && req.query.from) {
    where.push('s.sale_date >= ?');
    params.push(req.query.from);
  }
  if (typeof req.query.to === 'string' && req.query.to) {
    where.push('s.sale_date <= ?');
    params.push(req.query.to);
  }
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const offset = Number(req.query.offset) || 0;
  const rows = db
    .prepare(
      `SELECT s.*, c.name AS customer_name,
              (SELECT COALESCE(SUM(cogs), 0) FROM sale_lines WHERE sale_id = s.id) AS total_cost
       FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id
       WHERE ${where.join(' AND ')} ORDER BY s.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as unknown as Record<string, unknown>[];
  const staff = stripForStaff(req);
  res.json({
    sales: rows.map((s) => ({
      id: Number(s.id),
      saleNo: Number(s.sale_no),
      status: s.status as string,
      date: s.sale_date as string,
      paymentMode: s.payment_mode as string,
      channel: s.channel as string,
      currency: s.currency as string,
      customerId: s.customer_id !== null ? Number(s.customer_id) : null,
      customerName: (s.customer_name as string | null) ?? null,
      total: s.total as string,
      paid: s.paid_func as string,
      discountTotal: s.discount_total as string,
      tradeIn: s.trade_in_value as string,
      notes: s.notes as string | null,
      ...(staff ? {} : { totalCost: s.total_cost as string, grossProfit: s.gross_profit as string }),
    })),
  });
});

/* ------------------------------ Quotations ------------------------------ */

salesRouter.get('/quotations', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const where: string[] = ['q.tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (typeof req.query.status === 'string' && req.query.status) {
    where.push('q.status = ?');
    params.push(req.query.status);
  }
  const rows = db
    .prepare(
      `SELECT q.*, c.name AS customer_name FROM quotations q
       LEFT JOIN customers c ON c.id = q.customer_id
       WHERE ${where.join(' AND ')} ORDER BY q.id DESC LIMIT 100`,
    )
    .all(...params) as unknown as Record<string, unknown>[];
  res.json({
    quotations: rows.map((q) => ({
      id: Number(q.id),
      quoteNo: Number(q.quote_no),
      status: q.status as string,
      date: q.quote_date as string,
      validUntil: (q.valid_until as string | null) ?? null,
      channel: q.channel as string,
      currency: q.currency as string,
      customerId: Number(q.customer_id),
      customerName: (q.customer_name as string | null) ?? null,
      subtotal: q.subtotal as string,
      discountTotal: q.discount_total as string,
      total: q.total as string,
    })),
  });
});

salesRouter.post('/quotations', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const input = parseBodyToSaleInput(req);
    const result = createQuotation(db, {
      tenantId,
      customerId: input.customerId,
      date: input.date,
      validUntil: typeof (req.body ?? {}).validUntil === 'string' ? (req.body as { validUntil: string }).validUntil : null,
      channel: input.channel,
      currency: input.currency,
      discount: input.discount,
      lines: input.lines,
      notes: input.notes,
      clientRef: input.clientRef,
      createdBy: req.auth!.id,
    });
    if (!(req.body as { clientRef?: string }).clientRef) {
      audit(db, {
        tenantId,
        userId: req.auth!.id,
        action: 'sales.quotation_created',
        entity: 'quotation',
        entityId: result.quoteId,
        ip: clientIp(req),
        details: { quoteNo: result.quoteNo },
      });
    }
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

salesRouter.get('/quotations/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const q = db
    .prepare('SELECT * FROM quotations WHERE id = ? AND tenant_id = ?')
    .get(Number(req.params.id), tenantId) as Record<string, unknown> | undefined;
  if (!q) throw new AccountingError('quote_not_found', 404);
  const lines = db
    .prepare(
      `SELECT ql.*, p.name AS product_name FROM quotation_lines ql
       LEFT JOIN products p ON p.id = ql.product_id WHERE ql.quotation_id = ? ORDER BY ql.id`,
    )
    .all(Number(q.id)) as unknown as Record<string, unknown>[];
  res.json({
    quotation: {
      id: Number(q.id),
      quoteNo: Number(q.quote_no),
      status: q.status as string,
      date: q.quote_date as string,
      validUntil: (q.valid_until as string | null) ?? null,
      channel: q.channel as string,
      currency: q.currency as string,
      customerId: Number(q.customer_id),
      subtotal: q.subtotal as string,
      discountTotal: q.discount_total as string,
      total: q.total as string,
      notes: (q.notes as string | null) ?? null,
    },
    lines: lines.map((l) => ({
      id: Number(l.id),
      productId: l.product_id !== null ? Number(l.product_id) : null,
      productName: (l.product_name as string | null) ?? null,
      kind: l.kind as string,
      condition: l.condition as string,
      quantity: Number(l.quantity),
      unitPrice: l.unit_price as string,
      discount: l.discount as string,
      lineTotal: l.line_total as string,
    })),
  });
});

salesRouter.post('/quotations/:id/convert', async (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const b = req.body ?? {};
    const payments = Array.isArray(b.payments)
      ? b.payments.map((p: Record<string, unknown>) => ({
          registerId: p.registerId !== undefined && p.registerId !== null ? Number(p.registerId) : undefined,
          amount: String(p.amount ?? '') as never,
          currency: typeof p.currency === 'string' ? p.currency : undefined,
        }))
      : [];
    const result = convertQuotation(db, {
      tenantId,
      quoteId: Number(req.params.id),
      paymentMode:
        b.paymentMode === 'cash' || b.paymentMode === 'partial' || b.paymentMode === 'installment'
          ? b.paymentMode
          : undefined,
      payments,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'sales.quotation_converted',
      entity: 'quotation',
      entityId: Number(req.params.id),
      ip: clientIp(req),
      details: { saleId: result.saleId },
    });
    await generateSaleInvoice(db, tenantId, result.saleId, req.auth!.id);
    res.status(201).json(stripForStaff(req) ? stripSale(result) : result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

salesRouter.post('/quotations/:id/cancel', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    cancelQuotation(db, tenantId, Number(req.params.id));
    res.json({ ok: true });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
function loadSale(db: ReturnType<typeof getDb>, tenantId: number, id: unknown) {
  const row = db
    .prepare(
      `SELECT s.*, c.name AS customer_name FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.id = ? AND s.tenant_id = ?`,
    )
    .get(Number(id), tenantId) as Record<string, unknown> | undefined;
  if (!row) throw new AccountingError('sale_not_found', 404);
  return row;
}

salesRouter.get('/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const sale = loadSale(db, tenantId, req.params.id);
  const costRow = db
    .prepare('SELECT COALESCE(SUM(cogs), 0) AS total_cost FROM sale_lines WHERE sale_id = ?')
    .get(Number(sale.id)) as { total_cost: string };
  sale.total_cost = costRow.total_cost;
  sale.gross_profit = (Number(sale.total_func) - Number(costRow.total_cost)).toFixed(6);
  const lines = db
    .prepare(
      `SELECT sl.*, p.name AS product_name, p.code AS sku FROM sale_lines sl
       LEFT JOIN products p ON p.id = sl.product_id
       WHERE sl.sale_id = ? ORDER BY sl.id`,
    )
    .all(Number(sale.id)) as unknown as Record<string, unknown>[];
  const staff = stripForStaff(req);
  res.json({
    sale: {
      id: Number(sale.id),
      saleNo: Number(sale.sale_no),
      status: sale.status as string,
      date: sale.sale_date as string,
      paymentMode: sale.payment_mode as string,
      channel: sale.channel as string,
      currency: sale.currency as string,
      customerId: sale.customer_id !== null ? Number(sale.customer_id) : null,
      customerName: (sale.customer_name as string | null) ?? null,
      total: sale.total as string,
      paid: sale.paid_func as string,
      due: sale.due as string,
      discountTotal: sale.discount_total as string,
      tradeIn: sale.trade_in_value as string,
      notes: sale.notes as string | null,
      ...(staff ? {} : { totalCost: sale.total_cost as string, grossProfit: sale.gross_profit as string }),
    },
    lines: lines.map((l) => ({
      id: Number(l.id),
      productId: l.product_id !== null ? Number(l.product_id) : null,
      productName: (l.product_name as string | null) ?? null,
      sku: (l.sku as string | null) ?? null,
      kind: l.kind as string,
      description: (l.description as string | null) ?? null,
      condition: l.condition as string,
      quantity: Number(l.quantity),
      unitPrice: l.unit_price as string,
      discount: l.discount as string,
      lineTotal: l.line_total as string,
      serials: l.serials ? (JSON.parse(l.serials as string) as string[]) : [],
      ...(staff ? {} : { cogs: l.cogs as string }),
    })),
    tendered: (sale.tendered as string | null) ?? null,
    change: (sale.change_given as string | null) ?? null,
  });
});

/** Convert a suspended sale into a completed sale (stock + journal post now). */
salesRouter.post('/:id/complete', async (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const input = parseBodyToSaleInput(req);
    const result = completeSuspendedSale(db, {
      tenantId,
      saleId: Number(req.params.id),
      tendered: input.tendered,
      tradeIn: input.tradeIn,
      payments: input.payments,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'sales.sale_completed',
      entity: 'sale',
      entityId: Number(req.params.id),
      ip: clientIp(req),
    });
    await generateSaleInvoice(db, tenantId, result.saleId, req.auth!.id);
    res.json(stripForStaff(req) ? stripSale(result) : result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/** Void a suspended sale (drafts only — completed sales are immutable). */
salesRouter.delete('/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    deleteSuspendedSale(db, tenantId, Number(req.params.id));
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'sales.sale_deleted',
      entity: 'sale',
      entityId: Number(req.params.id),
      ip: clientIp(req),
    });
    res.json({ ok: true });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------ Customer payments ------------------------------ */

salesRouter.post('/payments', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const b = req.body ?? {};
    if (!Number.isInteger(Number(b.customerId))) {
      res.status(400).json({ error: 'invalid_customer' });
      return;
    }
    const result = postCustomerPayment(db, {
      tenantId,
      customerId: Number(b.customerId),
      date: typeof b.date === 'string' ? b.date : '',
      amount: String(b.amount ?? '') as never,
      currency: typeof b.currency === 'string' ? b.currency : '',
      kind: b.kind === 'advance' ? 'advance' : 'payment',
      registerId: b.registerId !== undefined && b.registerId !== null ? Number(b.registerId) : undefined,
      saleIds: Array.isArray(b.saleIds) ? b.saleIds.map(Number) : undefined,
      notes: typeof b.notes === 'string' ? b.notes : null,
      clientRef: typeof b.clientRef === 'string' ? b.clientRef : null,
      createdBy: req.auth!.id,
    });
    if (!result.duplicate) {
      audit(db, {
        tenantId,
        userId: req.auth!.id,
        action: 'sales.customer_payment',
        entity: 'customer_payment',
        entityId: result.paymentId,
        ip: clientIp(req),
        details: { customerId: Number(b.customerId), kind: b.kind },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

salesRouter.post('/advances/:paymentId/apply', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const b = req.body ?? {};
    if (!Number.isInteger(Number(b.customerId))) {
      res.status(400).json({ error: 'invalid_customer' });
      return;
    }
    const result = applyCustomerAdvance(db, {
      tenantId,
      customerId: Number(b.customerId),
      advancePaymentId: Number(req.params.paymentId),
      saleIds: Array.isArray(b.saleIds) ? b.saleIds.map(Number) : undefined,
      createdBy: req.auth!.id,
    });
    res.json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

