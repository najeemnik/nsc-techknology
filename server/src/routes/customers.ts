import { Router, type NextFunction, type Response } from 'express';
import { getDb } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { AccountingError, ensureAccountingDefaults } from '../accounting.js';
import { applyCustomerAdvance, postCustomerPayment } from '../sales.js';
import { openItems } from '../statements.js';
import { listWarranties } from '../warranty.js';
import { decAdd, decCmp, decSub, type Dec } from '../decimal.js';

export const customersRouter = Router();
customersRouter.use(requireAuth, requireRole('owner', 'manager', 'staff'), requireModule('customers'));

customersRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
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

function getCustomer(db: ReturnType<typeof getDb>, tenantId: number, id: unknown) {
  const row = db
    .prepare('SELECT * FROM customers WHERE id = ? AND tenant_id = ?')
    .get(Number(id), tenantId) as ({ id: number } & Record<string, unknown>) | undefined;
  if (!row) throw new AccountingError('customer_not_found', 404);
  return row;
}

function serialize(r: Record<string, unknown>) {
  return {
    id: Number(r.id),
    code: r.code as string,
    name: r.name as string,
    phone: (r.phone as string | null) ?? null,
    email: (r.email as string | null) ?? null,
    address: (r.address as string | null) ?? null,
    currency: (r.currency as string) ?? 'AFN',
    creditLimit: r.credit_limit as string | null,
    paymentTermsDays: Number(r.payment_terms_days ?? 0),
    category: (r.category as string | null) ?? null,
    notes: (r.notes as string | null) ?? null,
    active: r.active === 1,
    createdAt: r.created_at as string,
  };
}

/* -------------------------------- Profiles -------------------------------- */

customersRouter.get('/', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
  const limit = Math.min(Number(req.query.limit) || 100, 200);
  const where = ['tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (q) {
    where.push('(name LIKE ? OR phone LIKE ? OR code LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  if (category) {
    where.push('category = ?');
    params.push(category);
  }
  params.push(limit);
  const rows = db
    .prepare(`SELECT * FROM customers WHERE ${where.join(' AND ')} ORDER BY name LIMIT ?`)
    .all(...params) as unknown as Record<string, unknown>[];
  res.json({ customers: rows.map(serialize) });
});

customersRouter.post('/', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { code, name, phone, email, address, creditLimit, paymentTermsDays, category, notes } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    let finalCode: string;
    if (code !== undefined && code !== null && code !== '') {
      if (typeof code !== 'string' || !/^[A-Za-z0-9._-]{1,20}$/.test(code)) {
        res.status(400).json({ error: 'invalid_code' });
        return;
      }
      if (db.prepare('SELECT id FROM customers WHERE tenant_id = ? AND code = ?').get(tenantId, code)) {
        res.status(409).json({ error: 'code_taken' });
        return;
      }
      finalCode = code;
    } else {
      // POS speed: auto code C1, C2, ...
      const max = db
        .prepare(`SELECT COUNT(*) AS n FROM customers WHERE tenant_id = ? AND code LIKE 'C%'`)
        .get(tenantId) as { n: number };
      let n = max.n + 1;
      while (db.prepare('SELECT id FROM customers WHERE tenant_id = ? AND code = ?').get(tenantId, `C${n}`)) n++;
      finalCode = `C${n}`;
    }
    if (creditLimit !== undefined && creditLimit !== null && creditLimit !== '') {
      const v = String(creditLimit);
      if (!/^\d+(\.\d{1,6})?$/.test(v)) {
        res.status(400).json({ error: 'invalid_credit_limit' });
        return;
      }
    }
    if (email !== undefined && email !== null && email !== '' && typeof email !== 'string') {
      res.status(400).json({ error: 'invalid_email' });
      return;
    }
    if (paymentTermsDays !== undefined && paymentTermsDays !== null && paymentTermsDays !== '') {
      const v = Number(paymentTermsDays);
      if (!Number.isInteger(v) || v < 0 || v > 3650) {
        res.status(400).json({ error: 'invalid_payment_terms' });
        return;
      }
    }
    if (category !== undefined && category !== null && category !== '') {
      if (typeof category !== 'string' || !category.trim() || category.length > 60) {
        res.status(400).json({ error: 'invalid_category' });
        return;
      }
    }
    const info = db
      .prepare(
        `INSERT INTO customers (tenant_id, code, name, phone, email, address, credit_limit,
                                payment_terms_days, category, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        finalCode,
        name.trim(),
        typeof phone === 'string' ? phone : null,
        typeof email === 'string' && email !== '' ? email : null,
        typeof address === 'string' ? address : null,
        creditLimit !== undefined && creditLimit !== null && creditLimit !== '' ? String(creditLimit) : '0',
        paymentTermsDays !== undefined && paymentTermsDays !== null && paymentTermsDays !== ''
          ? Number(paymentTermsDays)
          : 0,
        typeof category === 'string' && category.trim() ? category.trim() : null,
        typeof notes === 'string' ? notes : null,
        req.auth!.id,
      );
    const id = Number(info.lastInsertRowid);
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'sales.customer_created',
      entity: 'customer',
      entityId: id,
      ip: clientIp(req),
      details: { code: finalCode },
    });
    res.status(201).json({ id, code: finalCode });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

customersRouter.get('/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const row = getCustomer(db, tenantId, req.params.id);
  res.json({ customer: serialize(row) });
});

customersRouter.patch('/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const customer = getCustomer(db, tenantId, req.params.id);
    const { name, phone, email, address, creditLimit, paymentTermsDays, category, notes, active } = req.body ?? {};
    // validate the entire payload first, then a single UPDATE (no partial writes)
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.length > 120) {
        res.status(400).json({ error: 'invalid_name' });
        return;
      }
      sets.push('name = ?');
      vals.push(name.trim());
    }
    if (phone !== undefined) {
      if (phone !== null && typeof phone !== 'string') {
        res.status(400).json({ error: 'invalid_phone' });
        return;
      }
      sets.push('phone = ?');
      vals.push(phone ?? null);
    }
    if (email !== undefined) {
      if (email !== null && (typeof email !== 'string' || email.length > 120)) {
        res.status(400).json({ error: 'invalid_email' });
        return;
      }
      sets.push('email = ?');
      vals.push(email ?? null);
    }
    if (paymentTermsDays !== undefined) {
      const v = Number(paymentTermsDays);
      if (!Number.isInteger(v) || v < 0 || v > 3650) {
        res.status(400).json({ error: 'invalid_payment_terms' });
        return;
      }
      sets.push('payment_terms_days = ?');
      vals.push(v);
    }
    if (category !== undefined) {
      if (category !== null && (typeof category !== 'string' || !category.trim() || category.length > 60)) {
        res.status(400).json({ error: 'invalid_category' });
        return;
      }
      sets.push('category = ?');
      vals.push(category !== null && typeof category === 'string' && category.trim() ? category.trim() : null);
    }
    if (address !== undefined) {
      if (address !== null && typeof address !== 'string') {
        res.status(400).json({ error: 'invalid_address' });
        return;
      }
      sets.push('address = ?');
      vals.push(address ?? null);
    }
    if (creditLimit !== undefined) {
      if (creditLimit !== null && creditLimit !== '') {
        const v = String(creditLimit);
        if (!/^\d+(\.\d{1,6})?$/.test(v)) {
          res.status(400).json({ error: 'invalid_credit_limit' });
          return;
        }
        sets.push('credit_limit = ?');
        vals.push(v);
      } else {
        sets.push('credit_limit = ?');
        vals.push('0');
      }
    }
    if (notes !== undefined) {
      if (notes !== null && typeof notes !== 'string') {
        res.status(400).json({ error: 'invalid_notes' });
        return;
      }
      sets.push('notes = ?');
      vals.push(notes ?? null);
    }
    if (active !== undefined) {
      if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'invalid_active' });
        return;
      }
      sets.push('active = ?');
      vals.push(active ? 1 : 0);
    }
    if (sets.length === 0) {
      res.status(400).json({ error: 'no_changes' });
      return;
    }
    db.prepare(`UPDATE customers SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(
      ...vals,
      customer.id,
      tenantId,
    );
    res.json({ customer: serialize(getCustomer(db, tenantId, customer.id)) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

customersRouter.delete('/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const customer = getCustomer(db, tenantId, req.params.id);
    const used =
      (db
        .prepare('SELECT COUNT(*) AS n FROM sales WHERE tenant_id = ? AND customer_id = ?')
        .get(tenantId, customer.id) as { n: number }).n +
      (db
        .prepare('SELECT COUNT(*) AS n FROM customer_payments WHERE tenant_id = ? AND customer_id = ?')
        .get(tenantId, customer.id) as { n: number }).n;
    if (used > 0) {
      res.status(409).json({ error: 'customer_in_use' });
      return;
    }
    db.prepare('DELETE FROM customers WHERE id = ? AND tenant_id = ?').run(customer.id, tenantId);
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'sales.customer_deleted',
      entity: 'customer',
      entityId: customer.id,
      ip: clientIp(req),
    });
    res.json({ ok: true });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------ Statement ------------------------------ */

customersRouter.get('/:id/statement', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const customer = getCustomer(db, tenantId, req.params.id);
  const statement = openItems(db, tenantId, 'ar', { partyId: Number(customer.id) });
  // customer advances (2150): posted journal balance + raw advance payments
  const advRows = db
    .prepare(
      `SELECT jl.side, jl.amount_func FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
       WHERE je.tenant_id = ? AND je.status = 'posted' AND a.code = '2150'
         AND jl.party_type = 'customer' AND jl.party_id = ?`,
    )
    .all(tenantId, customer.id) as unknown as { side: string; amount_func: string }[];
  let advanceBalance: Dec = '0';
  for (const r of advRows) {
    advanceBalance =
      r.side === 'credit' ? decAdd(advanceBalance, r.amount_func) : decSub(advanceBalance, r.amount_func);
  }
  const advances = db
    .prepare(
      `SELECT id, payment_date, amount, currency, applied_amount FROM customer_payments
       WHERE tenant_id = ? AND customer_id = ? AND kind = 'advance' ORDER BY id DESC LIMIT 50`,
    )
    .all(tenantId, customer.id) as unknown as Record<string, unknown>[];
  res.json({
    customer: serialize(customer),
    openItems: statement.items.map((i) => ({
      entryId: i.entryId,
      entryNo: i.entryNo,
      date: i.date,
      openAmount: i.openAmount,
      description: i.description,
      dueDate: i.dueDate ?? null,
    })),
    advances: advances.map((a) => ({
      id: Number(a.id),
      date: a.payment_date as string,
      amount: a.amount as string,
      currency: a.currency as string,
      applied: a.applied_amount as string,
    })),
    advanceBalance,
  });
});

/* ------------------------------ Payments ------------------------------ */

customersRouter.post('/:id/payments', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const customer = getCustomer(db, tenantId, req.params.id);
    const { date, amount, currency, kind, registerId, saleIds, notes, clientRef } = req.body ?? {};
    const result = postCustomerPayment(db, {
      tenantId,
      customerId: Number(customer.id),
      date: typeof date === 'string' ? date : '',
      amount: String(amount ?? '') as never,
      currency: typeof currency === 'string' ? currency : '',
      kind: kind === 'advance' ? 'advance' : kind === 'payment' ? 'payment' : 'payment',
      registerId: registerId !== undefined && registerId !== null ? Number(registerId) : undefined,
      saleIds: Array.isArray(saleIds) ? saleIds.map(Number) : undefined,
      notes: typeof notes === 'string' ? notes : null,
      clientRef: typeof clientRef === 'string' ? clientRef : null,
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
        details: { customerId: Number(customer.id), kind },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

customersRouter.post('/:id/advances/apply', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const customer = getCustomer(db, tenantId, req.params.id);
    const { paymentId, saleIds } = req.body ?? {};
    if (!Number.isInteger(Number(paymentId))) {
      res.status(400).json({ error: 'invalid_payment' });
      return;
    }
    const result = applyCustomerAdvance(db, {
      tenantId,
      customerId: Number(customer.id),
      advancePaymentId: Number(paymentId),
      saleIds: Array.isArray(saleIds) ? saleIds.map(Number) : undefined,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'sales.advance_applied',
      entity: 'customer_payment',
      entityId: Number(paymentId),
      ip: clientIp(req),
      details: { applied: result.appliedFunc },
    });
    res.json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ---------------------- Purchase / payment history ---------------------- */

customersRouter.get('/:id/sales', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const customer = getCustomer(db, tenantId, req.params.id);
  const rows = db
    .prepare(
      `SELECT id, sale_no, sale_date, due_date, status, payment_mode, channel, currency,
              total, total_func, paid_func, created_at
         FROM sales WHERE tenant_id = ? AND customer_id = ?
        ORDER BY id DESC LIMIT 200`,
    )
    .all(tenantId, customer.id) as unknown as Record<string, unknown>[];
  res.json({
    sales: rows.map((r) => ({
      id: Number(r.id),
      saleNo: Number(r.sale_no),
      date: r.sale_date as string,
      dueDate: (r.due_date as string | null) ?? null,
      status: r.status as string,
      paymentMode: r.payment_mode as string,
      channel: r.channel as string,
      currency: r.currency as string,
      total: r.total as string,
      outstandingFunc: decSub(r.total_func as Dec, r.paid_func as Dec),
      createdAt: r.created_at as string,
    })),
  });
});

customersRouter.get('/:id/payments', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const customer = getCustomer(db, tenantId, req.params.id);
  const rows = db
    .prepare(
      `SELECT id, payment_date, kind, amount, currency, applied_amount, entry_id, notes, client_ref
         FROM customer_payments WHERE tenant_id = ? AND customer_id = ?
        ORDER BY id DESC LIMIT 200`,
    )
    .all(tenantId, customer.id) as unknown as Record<string, unknown>[];
  res.json({
    payments: rows.map((r) => ({
      id: Number(r.id),
      date: r.payment_date as string,
      kind: r.kind as string,
      amount: r.amount as string,
      currency: r.currency as string,
      applied: r.applied_amount as string,
      entryId: r.entry_id != null ? Number(r.entry_id) : null,
      notes: (r.notes as string | null) ?? null,
      clientRef: (r.client_ref as string | null) ?? null,
    })),
  });
});

customersRouter.get('/:id/installments', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const customer = getCustomer(db, tenantId, req.params.id);
  const rows = db
    .prepare(
      `SELECT id, sale_no, sale_date, due_date, status, currency, total, total_func, paid_func
         FROM sales
        WHERE tenant_id = ? AND customer_id = ? AND payment_mode = 'installment'
        ORDER BY due_date IS NULL, due_date, id LIMIT 200`,
    )
    .all(tenantId, customer.id) as unknown as Record<string, unknown>[];
  res.json({
    installments: rows.map((r) => ({
      id: Number(r.id),
      saleNo: Number(r.sale_no),
      date: r.sale_date as string,
      dueDate: (r.due_date as string | null) ?? null,
      status: r.status as string,
      currency: r.currency as string,
      total: r.total as string,
      totalFunc: r.total_func as string,
      paidFunc: r.paid_func as string,
      outstandingFunc: decSub(r.total_func as Dec, r.paid_func as Dec),
      overdue:
        r.status === 'completed' && r.due_date != null
          ? (r.due_date as string) < new Date().toISOString().slice(0, 10) &&
            decCmp(decSub(r.total_func as Dec, r.paid_func as Dec), '0') > 0
          : false,
    })),
  });
});

/* ------------------------ Customer-specific prices ----------------------- */

customersRouter.get('/:id/prices', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const customer = getCustomer(db, tenantId, req.params.id);
  const rows = db
    .prepare(
      `SELECT cp.*, p.code AS product_code, p.name AS product_name
         FROM customer_prices cp JOIN products p ON p.id = cp.product_id
        WHERE cp.tenant_id = ? AND cp.customer_id = ?
        ORDER BY p.name`,
    )
    .all(tenantId, customer.id) as unknown as Record<string, unknown>[];
  res.json({
    prices: rows.map((r) => ({
      productId: Number(r.product_id),
      productCode: r.product_code as string,
      productName: r.product_name as string,
      variantId: Number(r.variant_id ?? 0),
      price: r.price as string,
      currency: r.currency as string,
    })),
  });
});

customersRouter.post('/:id/prices', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const customer = getCustomer(db, tenantId, req.params.id);
    const b = req.body ?? {};
    const productId = Number(b.productId);
    const variantId = b.variantId !== undefined && b.variantId !== null ? Number(b.variantId) : 0;
    const price = String(b.price ?? '');
    if (!Number.isInteger(productId) || !Number.isInteger(variantId) || variantId < 0) {
      res.status(400).json({ error: 'invalid_product' });
      return;
    }
    if (!/^\d+(\.\d{1,6})?$/.test(price)) {
      res.status(400).json({ error: 'invalid_price' });
      return;
    }
    const product = db
      .prepare('SELECT id FROM products WHERE id = ? AND tenant_id = ? AND active = 1')
      .get(productId, tenantId) as { id: number } | undefined;
    if (!product) {
      res.status(404).json({ error: 'product_not_found' });
      return;
    }
    db.prepare(
      `INSERT INTO customer_prices (tenant_id, customer_id, product_id, variant_id, price, currency)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, customer_id, product_id, variant_id)
       DO UPDATE SET price = excluded.price`,
    ).run(tenantId, customer.id, productId, variantId, price, 'AFN');
    res.status(201).json({ productId, variantId, price });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* --------------------- Warranty & return history ------------------------ */

customersRouter.get('/:id/history', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const customer = getCustomer(db, tenantId, req.params.id);
  const returns = db
    .prepare(
      `SELECT id, return_no, return_date, kind, settlement, currency, total, total_func, reason
         FROM sales_returns WHERE tenant_id = ? AND customer_id = ?
        ORDER BY id DESC LIMIT 100`,
    )
    .all(tenantId, customer.id) as unknown as Record<string, unknown>[];
  res.json({
    returns: returns.map((r) => ({
      id: Number(r.id),
      returnNo: Number(r.return_no),
      date: r.return_date as string,
      kind: r.kind as string,
      settlement: r.settlement as string,
      currency: r.currency as string,
      total: r.total as string,
      reason: (r.reason as string | null) ?? null,
    })),
    warranties: listWarranties(db, tenantId, { customerId: Number(customer.id) }),
  });
});
