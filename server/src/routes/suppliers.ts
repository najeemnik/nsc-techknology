import { Router, type NextFunction, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults, getFunctionalCurrency, lookupFx } from '../accounting.js';
import { applyAdvance, postSupplierPayment } from '../purchases.js';
import { openItems } from '../statements.js';
import { decCmp, decAdd, decMul, decSub, isValidAmount, type Dec } from '../decimal.js';

export const suppliersRouter = Router();
suppliersRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('suppliers'));

/** Supplier payments settle AP through the accounting engine. */
suppliersRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
  try {
    const tenantId = req.auth?.tenantId;
    if (tenantId) ensureAccountingDefaults(getDb(), tenantId);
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

function getSupplier(db: ReturnType<typeof getDb>, tenantId: number, id: unknown) {
  const row = db
    .prepare('SELECT * FROM suppliers WHERE id = ? AND tenant_id = ?')
    .get(Number(id), tenantId) as ({ id: number } & Record<string, unknown>) | undefined;
  if (!row) throw new AccountingError('supplier_not_found', 404);
  return row;
}

/* -------------------------------- Profiles -------------------------------- */

suppliersRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare('SELECT * FROM suppliers WHERE tenant_id = ? ORDER BY name')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    suppliers: rows.map((s) => ({
      id: Number(s.id),
      code: s.code as string,
      name: s.name as string,
      contactPerson: (s.contact_person as string | null) ?? null,
      phone: (s.phone as string | null) ?? null,
      email: (s.email as string | null) ?? null,
      currency: s.currency as string,
      paymentTermsDays: Number(s.payment_terms_days),
      active: s.active === 1,
    })),
  });
});

suppliersRouter.post('/', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { code, name, contactPerson, phone, email, address, currency, paymentTermsDays, notes } =
      req.body ?? {};
    if (typeof code !== 'string' || !/^[A-Za-z0-9._-]{1,20}$/.test(code)) {
      res.status(400).json({ error: 'invalid_code' });
      return;
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (currency !== undefined) {
      if (
        typeof currency !== 'string' ||
        !(db.prepare('SELECT code FROM currencies WHERE code = ? AND active = 1').get(currency))
      ) {
        res.status(400).json({ error: 'invalid_currency' });
        return;
      }
    }
    if (
      paymentTermsDays !== undefined &&
      (!Number.isInteger(Number(paymentTermsDays)) || Number(paymentTermsDays) < 0 || Number(paymentTermsDays) > 365)
    ) {
      res.status(400).json({ error: 'invalid_terms' });
      return;
    }
    if (db.prepare('SELECT id FROM suppliers WHERE tenant_id = ? AND code = ?').get(tenantId, code)) {
      res.status(409).json({ error: 'code_taken' });
      return;
    }
    if (db.prepare('SELECT id FROM suppliers WHERE tenant_id = ? AND name = ?').get(tenantId, name.trim())) {
      res.status(409).json({ error: 'name_taken' });
      return;
    }
    const info = db
      .prepare(
        `INSERT INTO suppliers
           (tenant_id, code, name, contact_person, phone, email, address, currency, payment_terms_days, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        code,
        name.trim(),
        typeof contactPerson === 'string' ? contactPerson : null,
        typeof phone === 'string' ? phone : null,
        typeof email === 'string' ? email : null,
        typeof address === 'string' ? address : null,
        currency ?? 'AFN',
        paymentTermsDays !== undefined ? Number(paymentTermsDays) : 0,
        typeof notes === 'string' ? notes : null,
        req.auth!.id,
      );
    const id = Number(info.lastInsertRowid);
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.supplier_created',
      entity: 'supplier',
      entityId: id,
      ip: clientIp(req),
      details: { code },
    });
    res.status(201).json({ id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

suppliersRouter.patch('/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const supplier = getSupplier(db, tenantId, req.params.id);
    const { name, contactPerson, phone, email, address, currency, paymentTermsDays, notes, active } =
      req.body ?? {};
    // Validate the entire payload first, then apply in one UPDATE — a later
    // field's 400 must never leave earlier fields silently changed.
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.length > 120) {
        res.status(400).json({ error: 'invalid_name' });
        return;
      }
      const dup = db
        .prepare('SELECT id FROM suppliers WHERE tenant_id = ? AND name = ? AND id <> ?')
        .get(tenantId, name.trim(), supplier.id);
      if (dup) {
        res.status(409).json({ error: 'name_taken' });
        return;
      }
      sets.push('name = ?');
      vals.push(name.trim());
    }
    if (currency !== undefined) {
      if (
        typeof currency !== 'string' ||
        !(db.prepare('SELECT code FROM currencies WHERE code = ? AND active = 1').get(currency))
      ) {
        res.status(400).json({ error: 'invalid_currency' });
        return;
      }
      sets.push('currency = ?');
      vals.push(currency);
    }
    if (paymentTermsDays !== undefined) {
      if (!Number.isInteger(Number(paymentTermsDays)) || Number(paymentTermsDays) < 0) {
        res.status(400).json({ error: 'invalid_terms' });
        return;
      }
      sets.push('payment_terms_days = ?');
      vals.push(Number(paymentTermsDays));
    }
    const textFields: [string, unknown][] = [
      ['contact_person', contactPerson],
      ['phone', phone],
      ['email', email],
      ['address', address],
      ['notes', notes],
    ];
    for (const [col, v] of textFields) {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        vals.push(typeof v === 'string' ? v : null);
      }
    }
    if (active !== undefined) {
      if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'invalid_active' });
        return;
      }
      sets.push('active = ?');
      vals.push(active ? 1 : 0);
    }
    if (sets.length > 0) {
      db.prepare(`UPDATE suppliers SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(
        ...(vals as never[]),
        supplier.id,
        tenantId,
      );
    }
    res.json({ id: Number(supplier.id) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------ AP & history ------------------------------ */

/** Supplier AP balance from the accounting engine's party-tagged open items. */
function supplierAp(db: ReturnType<typeof getDb>, tenantId: number, supplierId: number) {
  return openItems(db, tenantId, 'ap', { partyId: supplierId });
}

suppliersRouter.get('/:id/history', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const supplier = getSupplier(db, tenantId, req.params.id);
  const purchases = db
    .prepare(
      `SELECT id, purchase_no, invoice_no, purchase_date, due_date, currency, total, total_func,
              paid_func, status, payment_mode, warehouse_id
       FROM purchases WHERE tenant_id = ? AND supplier_id = ?
       ORDER BY purchase_date DESC, purchase_no DESC LIMIT 200`,
    )
    .all(tenantId, supplier.id) as unknown as Record<string, unknown>[];
  const payments = db
    .prepare(
      `SELECT id, payment_date, amount, currency, kind, applied_amount, notes
       FROM supplier_payments WHERE tenant_id = ? AND supplier_id = ?
       ORDER BY payment_date DESC, id DESC LIMIT 200`,
    )
    .all(tenantId, supplier.id) as unknown as Record<string, unknown>[];
  res.json({
    supplier: { id: Number(supplier.id), name: supplier.name as string },
    purchases: purchases.map((p) => ({
      id: Number(p.id),
      purchaseNo: Number(p.purchase_no),
      invoiceNo: (p.invoice_no as string | null) ?? null,
      date: p.purchase_date as string,
      dueDate: (p.due_date as string | null) ?? null,
      currency: p.currency as string,
      total: p.total as string,
      totalFunc: p.total_func as string,
      paidFunc: p.paid_func as string,
      status: p.status as string,
      paymentMode: p.payment_mode as string,
    })),
    payments: payments.map((p) => ({
      id: Number(p.id),
      date: p.payment_date as string,
      amount: p.amount as string,
      currency: p.currency as string,
      kind: p.kind as string,
      appliedAmount: p.applied_amount as string,
      notes: (p.notes as string | null) ?? null,
    })),
  });
});

suppliersRouter.get('/:id/statement', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const supplier = getSupplier(db, tenantId, req.params.id);
  const ap = supplierAp(db, tenantId, Number(supplier.id));

  // advance balance: Σ advances − Σ applied (functional currency)
  const functional = getFunctionalCurrency(db, tenantId);
  const advRows = db
    .prepare(
      `SELECT amount, currency, applied_amount, payment_date FROM supplier_payments
       WHERE tenant_id = ? AND supplier_id = ? AND kind = 'advance'`,
    )
    .all(tenantId, supplier.id) as {
    amount: string;
    currency: string;
    applied_amount: string;
    payment_date: string;
  }[];
  let advancesTotal: Dec = '0';
  let advancesApplied: Dec = '0';
  for (const a of advRows) {
    // applied_amount is stored functional, so both sides of the balance must be
    // functional: convert foreign advances at the rate in effect on their payment
    // date (the same rate used when the advance was posted). Skipping them here
    // made `total` understate while `applied` still counted → negative balances.
    const amountFunc: Dec =
      a.currency === functional
        ? a.amount
        : // lookupFx only returns null for the functional currency, handled above
          decMul(a.amount, lookupFx(db, tenantId, a.currency, a.payment_date) as Dec);
    advancesTotal = decAdd(advancesTotal, amountFunc);
    advancesApplied = decAdd(advancesApplied, a.applied_amount);
  }

  // open purchases with due-date status
  const openPurchases = db
    .prepare(
      `SELECT id, purchase_no, invoice_no, purchase_date, due_date, currency, total_func, paid_func, status
       FROM purchases
       WHERE tenant_id = ? AND supplier_id = ? AND status IN ('unpaid','partial')
       ORDER BY purchase_no`,
    )
    .all(tenantId, supplier.id) as unknown as Record<string, unknown>[];
  const today = new Date().toISOString().slice(0, 10);
  const dueItems = openPurchases.map((p) => {
    const balance = decSub(p.total_func as string, p.paid_func as string);
    return {
      purchaseId: Number(p.id),
      purchaseNo: Number(p.purchase_no),
      invoiceNo: (p.invoice_no as string | null) ?? null,
      date: p.purchase_date as string,
      dueDate: (p.due_date as string | null) ?? null,
      balance,
      overdue: Boolean(p.due_date && (p.due_date as string) < today),
    };
  });

  res.json({
    supplier: {
      id: Number(supplier.id),
      name: supplier.name as string,
      currency: supplier.currency as string,
      paymentTermsDays: Number(supplier.payment_terms_days),
    },
    accountsPayable: { total: ap.total, items: ap.items },
    advances: {
      total: advancesTotal,
      applied: advancesApplied,
      balance: decSub(advancesTotal, advancesApplied),
    },
    dueItems,
  });
});

/* ---------------------------- Price history ---------------------------- */

suppliersRouter.get('/:id/prices', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const supplier = getSupplier(db, tenantId, req.params.id);
  const rows = db
    .prepare(
      `SELECT h.*, p.code AS product_code, p.name AS product_name
       FROM supplier_price_history h
       JOIN products p ON p.id = h.product_id
       WHERE h.tenant_id = ? AND h.supplier_id = ?
       ORDER BY h.purchase_date DESC, h.id DESC LIMIT 500`,
    )
    .all(tenantId, supplier.id) as unknown as Record<string, unknown>[];
  res.json({
    prices: rows.map((r) => ({
      productId: Number(r.product_id),
      productCode: r.product_code as string,
      productName: r.product_name as string,
      unitCost: r.unit_cost as string,
      currency: r.currency as string,
      fxRate: (r.fx_rate as string | null) ?? null,
      date: r.purchase_date as string,
      purchaseId: (r.purchase_id as number | null) ?? null,
    })),
  });
});

/* --------------------------- Price comparison --------------------------- */

suppliersRouter.get('/price-compare', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const productId = Number(req.query.productId);
  if (!Number.isInteger(productId)) {
    res.status(400).json({ error: 'invalid_product' });
    return;
  }
  const product = db
    .prepare('SELECT id, name, code FROM products WHERE id = ? AND tenant_id = ?')
    .get(productId, tenantId) as { id: number; name: string; code: string } | undefined;
  if (!product) {
    res.status(404).json({ error: 'product_not_found' });
    return;
  }
  // latest known quote per supplier, converted to functional for comparison
  const rows = db
    .prepare(
      `SELECT h.supplier_id, h.unit_cost, h.currency, h.fx_rate, h.purchase_date, h.purchase_id,
              s.name AS supplier_name, s.code AS supplier_code
         FROM supplier_price_history h
         JOIN suppliers s ON s.id = h.supplier_id
        WHERE h.tenant_id = ? AND h.product_id = ?
        ORDER BY h.purchase_date DESC, h.id DESC`,
    )
    .all(tenantId, productId) as unknown as Record<string, unknown>[];
  const seen = new Set<number>();
  const quotes: Record<string, unknown>[] = [];
  for (const r of rows) {
    const sid = Number(r.supplier_id);
    if (seen.has(sid)) continue;
    seen.add(sid);
    const rate = (r.fx_rate as string | null) ?? '1';
    const costFunc = decMul(r.unit_cost as string, rate);
    quotes.push({
      supplierId: sid,
      supplierName: r.supplier_name as string,
      supplierCode: r.supplier_code as string,
      unitCost: r.unit_cost as string,
      currency: r.currency as string,
      costFunc,
      date: r.purchase_date as string,
      purchaseId: r.purchase_id != null ? Number(r.purchase_id) : null,
    });
  }
  quotes.sort((a, b) => decCmp(a.costFunc as string, b.costFunc as string));
  res.json({
    productId,
    productCode: product.code,
    productName: product.name,
    quotes,
    best: quotes.length > 0 ? quotes[0] : null,
  });
});

/* ------------------------- Payments & advances ------------------------- */

suppliersRouter.get('/payments', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare(
      `SELECT sp.*, s.name AS supplier_name FROM supplier_payments sp
       JOIN suppliers s ON s.id = sp.supplier_id
       WHERE sp.tenant_id = ?
       ORDER BY sp.payment_date DESC, sp.id DESC LIMIT 200`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    payments: rows.map((p) => ({
      id: Number(p.id),
      supplierId: Number(p.supplier_id),
      supplierName: p.supplier_name as string,
      date: p.payment_date as string,
      amount: p.amount as string,
      currency: p.currency as string,
      kind: p.kind as string,
      appliedAmount: p.applied_amount as string,
      notes: (p.notes as string | null) ?? null,
    })),
  });
});

suppliersRouter.post('/:id/payments', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const supplier = getSupplier(db, tenantId, req.params.id);
    const { date, amount, currency, kind, registerId, purchaseIds, notes } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (typeof amount !== 'string' || !isValidAmount(amount)) {
      res.status(400).json({ error: 'invalid_amount' });
      return;
    }
    const result = postSupplierPayment(db, {
      tenantId,
      supplierId: Number(supplier.id),
      date,
      amount,
      currency: typeof currency === 'string' ? currency : 'AFN',
      kind: kind === 'advance' ? 'advance' : 'payment',
      registerId: registerId !== undefined && registerId !== null ? Number(registerId) : undefined,
      purchaseIds: Array.isArray(purchaseIds) ? purchaseIds.map(Number) : undefined,
      notes: typeof notes === 'string' ? notes : null,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.supplier_payment',
      entity: 'supplier_payment',
      entityId: result.paymentId,
      ip: clientIp(req),
      details: { supplierId: Number(supplier.id), kind, amount },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

suppliersRouter.post('/:id/advances/:paymentId/apply', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const supplier = getSupplier(db, tenantId, req.params.id);
    const { purchaseIds } = req.body ?? {};
    const result = applyAdvance(db, {
      tenantId,
      supplierId: Number(supplier.id),
      advancePaymentId: Number(req.params.paymentId),
      purchaseIds: Array.isArray(purchaseIds) ? purchaseIds.map(Number) : undefined,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.supplier_advance_applied',
      entity: 'supplier_payment',
      entityId: Number(req.params.paymentId),
      ip: clientIp(req),
      details: { supplierId: Number(supplier.id), applied: result.appliedFunc },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});
