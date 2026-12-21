import { withTransaction, type Db } from './db.js';
import { openItems } from './statements.js';
import { registerSaleWarranties } from './warranty.js';
import {
  decAdd,
  decCmp,
  decDiv,
  decMul,
  decSub,
  isValidAmount,
  isValidDec,
  type Dec,
} from './decimal.js';
import {
  AccountingError,
  defaultCashRegister,
  findAccount,
  getFunctionalCurrency,
  lookupFx,
  postJournal,
} from './accounting.js';
import {
  assertCondition,
  assertIssuableSerials,
  defaultWarehouse,
  issueStock,
  receiveStock,
  restoreSerials,
  sellSerials,
  type StockCondition,
} from './inventory.js';

/** Sales, customers, quotations & returns engine.
 *  Every completed document posts through the Phase 3 journal in ONE
 *  transaction together with stock movements — no separate accounting path. */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/* ------------------------------ Customers ------------------------------ */

/** Idempotent walk-in customer so POS cash sales need no setup. */
export function ensureCustomersDefaults(db: Db, tenantId: number): void {
  // seed the walk-in specifically — other customers may already exist
  const has = db.prepare(`SELECT 1 AS x FROM customers WHERE tenant_id = ? AND code = 'WALKIN' LIMIT 1`).get(tenantId);
  if (has) return;
  const userId =
    (db.prepare('SELECT id FROM users WHERE tenant_id = ? ORDER BY id LIMIT 1').get(tenantId) as
      | { id: number }
      | undefined)?.id ?? null;
  withTransaction((c) => {
    c.prepare(
      `INSERT OR IGNORE INTO customers (tenant_id, code, name, payment_terms_days, created_by)
       VALUES (?, 'WALKIN', 'Walk-in Customer', 0, ?)`,
    ).run(tenantId, userId);
  });
}

export function walkInCustomer(db: Db, tenantId: number): number {
  ensureCustomersDefaults(db, tenantId);
  const row = db
    .prepare(`SELECT id FROM customers WHERE tenant_id = ? AND code = 'WALKIN'`)
    .get(tenantId) as { id: number } | undefined;
  if (!row) throw new AccountingError('customer_not_found', 404);
  return row.id;
}

function getCustomer(db: Db, tenantId: number, id: number) {
  const row = db
    .prepare('SELECT * FROM customers WHERE id = ? AND tenant_id = ?')
    .get(id, tenantId) as ({ id: number } & Record<string, unknown>) | undefined;
  if (!row || row.active !== 1) throw new AccountingError('customer_not_found', 404);
  return row;
}

function getRegister(db: Db, tenantId: number, registerId: number | undefined, currency: string) {
  const reg = registerId
    ? (db
        .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
        .get(registerId, tenantId) as { id: number; account_id: number; currency: string } | undefined)
    : (defaultCashRegister(db, tenantId) as { id: number; account_id: number; currency: string });
  if (!reg) throw new AccountingError('register_not_found', 404);
  if (reg.currency !== currency) throw new AccountingError('currency_mismatch', 409);
  return reg;
}

/* ------------------------------ Sale posting ------------------------------ */

export interface SaleLineInput {
  productId?: number;
  variantId?: number;
  kind?: 'product' | 'service';
  description?: string;
  condition?: 'new' | 'used';
  quantity: number;
  unitPrice?: Dec;
  discount?: Dec;
  serials?: string[];
  warrantyMonths?: number;
}

export interface SalePaymentInput {
  registerId?: number;
  amount: Dec;
}

export interface SaleInput {
  tenantId: number;
  customerId?: number;
  warehouseId?: number;
  date: string;
  dueDate?: string | null;
  paymentMode: 'cash' | 'credit' | 'partial' | 'installment';
  channel?: 'retail' | 'wholesale';
  currency?: string;
  discount?: Dec;
  tendered?: Dec;
  payments?: SalePaymentInput[];
  lines: SaleLineInput[];
  tradeIn?: { productId: number; variantId?: number; quantity?: number; value: Dec; condition?: StockCondition };
  suspended?: boolean;
  reservationIds?: number[];
  clientRef?: string | null;
  notes?: string | null;
  createdBy: number;
}

interface ParsedLine {
  productId: number | null;
  variantId: number;
  kind: 'product' | 'service';
  description: string | null;
  condition: StockCondition;
  quantity: number;
  unitPrice: Dec;
  discount: Dec;
  lineTotal: Dec;
  serials: string[] | null;
  warrantyMonths: number;
  revenue: Dec; // after order-discount allocation (computed later)
}

export interface SaleResult {
  saleId: number;
  saleNo: number;
  status: 'completed' | 'suspended';
  duplicate?: boolean;
  total: Dec;
  totalFunc: Dec;
  paid: Dec;
  due: Dec;
  change: Dec | null;
  currency: string;
  cogs?: Dec;
  margin?: Dec;
  entryId: number | null;
  entryNo: number | null;
}

/** Parse + validate sale lines (shared by completed and suspended paths). */
function parseSaleLines(db: Db, input: SaleInput, channel: 'retail' | 'wholesale'): ParsedLine[] {
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new AccountingError('invalid_lines');
  }
  return input.lines.map((raw) => {
    const kind = raw.kind === 'service' ? 'service' : 'product';
    if (!Number.isInteger(raw.quantity) || raw.quantity <= 0) {
      throw new AccountingError('invalid_quantity');
    }
    const discount = raw.discount !== undefined && raw.discount !== null ? String(raw.discount) : '0';
    if (!isValidDec(discount) || decCmp(discount, '0') < 0) throw new AccountingError('invalid_amount');
    if (kind === 'service') {
      const price = String(raw.unitPrice ?? '0');
      if (!isValidDec(price) || decCmp(price, '0') < 0) throw new AccountingError('invalid_amount');
      const lineTotal = decSub(decMul(String(raw.quantity), price), discount);
      if (decCmp(lineTotal, '0') < 0) throw new AccountingError('invalid_amount');
      return {
        productId: null,
        variantId: 0,
        kind: 'service' as const,
        description: typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : null,
        condition: 'new' as StockCondition,
        quantity: raw.quantity,
        unitPrice: price as Dec,
        discount: discount as Dec,
        lineTotal,
        serials: null,
        warrantyMonths: 0,
        revenue: lineTotal,
      };
    }
    const productId = Number(raw.productId);
    if (!Number.isInteger(productId)) throw new AccountingError('invalid_product');
    const product = db
      .prepare(
        'SELECT id, active, track_serials, wholesale_price, retail_price, warranty_months FROM products WHERE id = ? AND tenant_id = ?',
      )
      .get(productId, input.tenantId) as
      | {
          id: number;
          active: number;
          track_serials: number;
          wholesale_price: string | null;
          retail_price: string | null;
          warranty_months: number;
        }
      | undefined;
    if (!product || product.active !== 1) throw new AccountingError('product_not_found', 404);
    const condition = raw.condition ?? 'new';
    // only new/used stock is sellable — defective & repairable units never are
    if (condition !== 'new' && condition !== 'used') throw new AccountingError('invalid_condition');
    let defaultPrice = channel === 'wholesale' ? product.wholesale_price : product.retail_price;
    // customer-specific price beats the channel default (explicit unitPrice still wins)
    if (input.customerId) {
      const cp = db
        .prepare(
          'SELECT price FROM customer_prices WHERE tenant_id = ? AND customer_id = ? AND product_id = ? AND variant_id = ?',
        )
        .get(input.tenantId, input.customerId, productId, Number(raw.variantId) || 0) as
        | { price: string }
        | undefined;
      if (cp) defaultPrice = cp.price;
    }
    const price =
      raw.unitPrice !== undefined && raw.unitPrice !== null && String(raw.unitPrice) !== ''
        ? String(raw.unitPrice)
        : (defaultPrice ?? '0');
    if (!isValidDec(price) || decCmp(price, '0') < 0) throw new AccountingError('invalid_amount');
    const lineTotal = decSub(decMul(String(raw.quantity), price), discount);
    if (decCmp(lineTotal, '0') < 0) throw new AccountingError('invalid_amount');
    const serials =
      raw.serials !== undefined && raw.serials !== null
        ? (raw.serials as unknown[]).map((s) => String(s))
        : null;
    if (serials) {
      if (serials.some((s) => typeof s !== 'string' || !s.trim())) throw new AccountingError('invalid_serials');
      if (new Set(serials).size !== serials.length) throw new AccountingError('duplicate_serials_in_line');
      if (serials.length !== raw.quantity) throw new AccountingError('serial_qty_mismatch', 400);
    }
    if (product.track_serials === 1 && (!serials || serials.length === 0)) {
      throw new AccountingError('serials_required', 400);
    }
    return {
      productId,
      variantId: Number(raw.variantId) || 0,
      kind: 'product' as const,
      description: null,
      condition: condition as StockCondition,
      quantity: raw.quantity,
      unitPrice: price as Dec,
      discount: discount as Dec,
      lineTotal,
      serials,
      warrantyMonths:
        raw.warrantyMonths !== undefined && raw.warrantyMonths !== null && Number.isInteger(Number(raw.warrantyMonths))
          ? Number(raw.warrantyMonths)
          : Number(product.warranty_months ?? 0),
      revenue: lineTotal,
    };
  });
}

/** Allocate the order-level discount across lines pro-rata (remainder to last). */
function allocateOrderDiscount(lines: ParsedLine[], orderDiscount: Dec): void {
  if (decCmp(orderDiscount, '0') === 0) return;
  const subtotal = lines.reduce((a, l) => decAdd(a, l.lineTotal), '0' as Dec);
  if (decCmp(subtotal, '0') <= 0) throw new AccountingError('invalid_amount');
  let allocated: Dec = '0';
  for (let i = 0; i < lines.length - 1; i++) {
    const share = decDiv(decMul(orderDiscount, lines[i]!.lineTotal), subtotal);
    lines[i]!.revenue = decSub(lines[i]!.lineTotal, share);
    allocated = decAdd(allocated, share);
  }
  const last = lines[lines.length - 1]!;
  last.revenue = decSub(last.lineTotal, decSub(orderDiscount, allocated));
  for (const l of lines) {
    if (decCmp(l.revenue, '0') < 0) throw new AccountingError('invalid_amount');
  }
}

/**
 * Post a sale (or store it as a suspended draft). Completed sales issue stock,
 * optionally take a trade-in, and post ONE journal entry covering cash/AR,
 * revenue (4100/4200), COGS (5100/1200) and the trade-in receipt.
 */
export function postSale(db: Db, input: SaleInput): SaleResult {
  if (!DATE_RE.test(input.date)) throw new AccountingError('invalid_date');
  if (input.dueDate != null && !DATE_RE.test(input.dueDate)) throw new AccountingError('invalid_due_date');
  const mode = input.paymentMode;
  if (mode !== 'cash' && mode !== 'credit' && mode !== 'partial' && mode !== 'installment') {
    throw new AccountingError('invalid_payment_mode');
  }
  const channel = input.channel === 'wholesale' ? 'wholesale' : 'retail';
  if (input.clientRef !== undefined && input.clientRef !== null) {
    if (typeof input.clientRef !== 'string' || !input.clientRef.trim() || input.clientRef.length > 100) {
      throw new AccountingError('invalid_client_ref');
    }
    const dup = db
      .prepare('SELECT id FROM sales WHERE tenant_id = ? AND client_ref = ?')
      .get(input.tenantId, input.clientRef) as { id: number } | undefined;
    if (dup) return { ...loadSaleResult(db, input.tenantId, dup.id), duplicate: true };
  }

  const customerId = input.customerId ?? walkInCustomer(db, input.tenantId);
  const customer = getCustomer(db, input.tenantId, customerId);
  const warehouseId = input.warehouseId ?? defaultWarehouse(db, input.tenantId).id;
  const wh = db
    .prepare('SELECT id, active FROM warehouses WHERE id = ? AND tenant_id = ?')
    .get(warehouseId, input.tenantId) as { id: number; active: number } | undefined;
  if (!wh || wh.active !== 1) throw new AccountingError('warehouse_not_found', 404);

  const currency = input.currency ?? getFunctionalCurrency(db, input.tenantId);
  const cur = db.prepare('SELECT active FROM currencies WHERE code = ?').get(currency) as
    | { active: number }
    | undefined;
  if (!cur || cur.active !== 1) throw new AccountingError('invalid_currency');

  const lines = parseSaleLines(db, input, channel);
  const orderDiscount =
    input.discount !== undefined && input.discount !== null ? String(input.discount) : '0';
  if (!isValidDec(orderDiscount) || decCmp(orderDiscount, '0') < 0) throw new AccountingError('invalid_amount');
  allocateOrderDiscount(lines, orderDiscount);

  const subtotal = lines.reduce((a, l) => decAdd(a, l.lineTotal), '0' as Dec);
  const lineDiscounts = lines.reduce((a, l) => decAdd(a, l.discount), '0' as Dec);
  const discountTotal = decAdd(lineDiscounts, orderDiscount);
  const total = decSub(subtotal, orderDiscount);
  if (decCmp(total, '0') < 0) throw new AccountingError('invalid_amount');

  const tradeIn = input.tradeIn;
  let tradeInValue: Dec = '0';
  if (tradeIn) {
    if (!Number.isInteger(tradeIn.quantity ?? 1) || (tradeIn.quantity ?? 1) <= 0) {
      throw new AccountingError('invalid_quantity');
    }
    if (!isValidDec(String(tradeIn.value)) || decCmp(String(tradeIn.value) as Dec, '0') < 0) {
      throw new AccountingError('invalid_amount');
    }
    const tp = db
      .prepare('SELECT id, active FROM products WHERE id = ? AND tenant_id = ?')
      .get(Number(tradeIn.productId), input.tenantId) as { id: number; active: number } | undefined;
    if (!tp || tp.active !== 1) throw new AccountingError('product_not_found', 404);
    tradeInValue = String(tradeIn.value) as Dec;
  }

  const functional = getFunctionalCurrency(db, input.tenantId);
  const rate: Dec = currency === functional ? '1' : (lookupFx(db, input.tenantId, currency, input.date) as Dec);
  const totalFunc = decMul(total, rate);

  // ---- payments & tender rules -------------------------------------------
  const paymentsIn = input.payments ?? [];
  let paid: Dec = '0';
  const paymentRegs: { id: number; account_id: number; currency: string; amount: Dec }[] = [];
  for (const p of paymentsIn) {
    if (!isValidAmount(String(p.amount))) throw new AccountingError('invalid_amount');
    const reg = getRegister(db, input.tenantId, p.registerId, currency);
    paymentRegs.push({ ...reg, amount: String(p.amount) as Dec });
    paid = decAdd(paid, String(p.amount) as Dec);
  }
  const tendered = input.tendered !== undefined && input.tendered !== null ? String(input.tendered) : null;
  const cashDue = decSub(total, tradeInValue); // cash still needed after trade-in
  if (tendered !== null) {
    if (mode !== 'cash') throw new AccountingError('tender_only_for_cash');
    // the customer may hand cash covering only the remainder after the trade-in
    if (!isValidAmount(tendered) || decCmp(tendered as Dec, cashDue) < 0) throw new AccountingError('invalid_tendered');
  }
  const applied = decAdd(paid, tradeInValue);
  if (decCmp(applied, total) > 0) throw new AccountingError('overpayment');
  if (mode === 'cash') {
    if (decCmp(applied, total) !== 0) {
      if (paymentsIn.length === 0 && decCmp(tradeInValue, total) === 0) {
        // fully paid by trade-in — no cash leg needed
      } else if (paymentsIn.length === 0) {
        // default: take the remainder on the default register
        const rest = decSub(total, tradeInValue);
        if (decCmp(rest, '0') > 0) {
          const reg = getRegister(db, input.tenantId, undefined, currency);
          paymentRegs.push({ ...reg, amount: rest });
          paid = rest;
        }
      } else {
        throw new AccountingError('invalid_paid_now');
      }
    }
  } else if (mode === 'partial') {
    if (decCmp(applied, '0') <= 0 || decCmp(applied, total) >= 0) throw new AccountingError('invalid_paid_now');
  } else {
    // credit / installment: at most the total, never fully pre-paid here
    if (decCmp(applied, total) >= 0 && paymentsIn.length > 0) throw new AccountingError('invalid_paid_now');
  }
  const paidTotal = decAdd(paid, tradeInValue);
  const change = tendered !== null ? decSub(tendered as Dec, cashDue) : null;
  const due = decSub(total, paidTotal);

  const dueDate =
    input.dueDate ??
    (mode === 'credit' || mode === 'installment'
      ? Number(customer.payment_terms_days) > 0
        ? addDays(input.date, Number(customer.payment_terms_days))
        : mode === 'installment'
          ? addDays(input.date, 30)
          : null
      : null);

  // ---- credit limit: outstanding + this sale's due must fit the limit ------
  if (!input.suspended && decCmp(due, '0') > 0 && decCmp(String(customer.credit_limit ?? '0') as Dec, '0') > 0) {
    const open = openItems(db, input.tenantId, 'ar', { partyId: customerId }).total;
    const limitCur = (customer.currency as string) || functional;
    const limitRate = limitCur === functional ? '1' : lookupFx(db, input.tenantId, limitCur, input.date);
    if (limitRate == null) throw new AccountingError('fx_rate_required', 400);
    const limitFunc = decMul(String(customer.credit_limit) as Dec, limitRate);
    const projected = decAdd(open, decMul(due, rate));
    if (decCmp(projected, limitFunc) > 0) throw new AccountingError('credit_limit_exceeded', 409);
  }

  // ---- suspended draft: no stock, no journal ------------------------------
  if (input.suspended) {
    return withTransaction((c) => {
      const saleNo = nextSaleNo(c, input.tenantId);
      const info = c
        .prepare(
          `INSERT INTO sales
             (tenant_id, sale_no, customer_id, warehouse_id, sale_date, due_date, payment_mode, channel,
              status, currency, subtotal, discount_total, total, total_func, paid_func, tendered,
              change_given, trade_in_value, notes, client_ref, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'suspended', ?, ?, ?, ?, ?, '0', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.tenantId,
          saleNo,
          customerId,
          warehouseId,
          input.date,
          dueDate,
          mode,
          channel,
          currency,
          subtotal,
          discountTotal,
          total,
          totalFunc,
          tendered,
          change,
          tradeInValue,
          input.notes ?? null,
          input.clientRef ?? null,
          input.createdBy,
        );
      const saleId = Number(info.lastInsertRowid);
      insertSaleLines(c, saleId, lines);
      return {
        saleId,
        saleNo,
        status: 'suspended' as const,
        total,
        totalFunc,
        paid: '0',
        due: total,
        change,
        currency,
        entryId: null,
        entryNo: null,
      };
    });
  }

  // ---- completed sale ------------------------------------------------------
  return withTransaction((c) => {
    const saleNo = nextSaleNo(c, input.tenantId);
    const info = c
      .prepare(
        `INSERT INTO sales
           (tenant_id, sale_no, customer_id, warehouse_id, sale_date, due_date, payment_mode, channel,
            status, currency, subtotal, discount_total, total, total_func, paid_func, tendered,
            change_given, trade_in_value, notes, client_ref, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        saleNo,
        customerId,
        warehouseId,
        input.date,
        dueDate,
        mode,
        channel,
        currency,
        subtotal,
        discountTotal,
        total,
        totalFunc,
        paid,
        tendered,
        change,
        tradeInValue,
        input.notes ?? null,
        input.clientRef ?? null,
        input.createdBy,
      );
    const saleId = Number(info.lastInsertRowid);

    const cogsByIndex = issueSaleStock(c, input, saleId, warehouseId, lines);
    const cogs = cogsByIndex.reduce((a, v) => decAdd(a, v), '0' as Dec);
    if (tradeIn) receiveTradeIn(c, input, saleId, warehouseId, tradeIn, rate);

    const entry = postSaleJournal(c, {
      tenantId: input.tenantId,
      saleId,
      saleNo,
      date: input.date,
      currency,
      rate,
      lines,
      total,
      totalFunc,
      paid,
      tradeInValue,
      paymentRegs,
      customerId,
      cogs,
      createdBy: input.createdBy,
    });

    // paid_func is functional: cash applied + trade-in value (both settle the sale)
    c.prepare('UPDATE sales SET entry_id = ?, paid_func = ? WHERE id = ?').run(
      entry.entryId,
      decMul(decAdd(paid, tradeInValue), rate),
      saleId,
    );
    insertSaleLines(c, saleId, lines, cogsByIndex);
    // auto warranty registration: one store card per serial with terms
    registerSaleWarranties(c, input.tenantId, saleId, input.date, customerId, lines, input.createdBy);

    if (input.reservationIds && input.reservationIds.length > 0) {
      for (const rid of input.reservationIds) {
        const res = c
          .prepare(`SELECT id FROM stock_reservations WHERE id = ? AND tenant_id = ? AND status = 'active'`)
          .get(rid, input.tenantId) as { id: number } | undefined;
        if (!res) throw new AccountingError('reservation_not_found', 404);
        c.prepare(
          `UPDATE stock_reservations SET status = 'fulfilled', sale_id = ?, released_at = NULL WHERE id = ?`,
        ).run(saleId, rid);
      }
    }

    return {
      saleId,
      saleNo,
      status: 'completed' as const,
      total,
      totalFunc,
      paid: paidTotal,
      due,
      change,
      currency,
      cogs,
      margin: decSub(totalFunc, cogs),
      entryId: entry.entryId,
      entryNo: entry.entryNo,
    };
  });
}

/** Idempotent re-POST / duplicate-as-new lookup: rebuild the result from a stored sale. */
function loadSaleResult(db: Db, tenantId: number, saleId: number): SaleResult {
  const s = db
    .prepare(
      `SELECT sale_no, status, currency, total, total_func, paid_func, trade_in_value, sale_date, entry_id
       FROM sales WHERE id = ? AND tenant_id = ?`,
    )
    .get(saleId, tenantId) as
    | {
        sale_no: number;
        status: string;
        currency: string;
        total: string;
        total_func: string;
        paid_func: string;
        trade_in_value: string;
        sale_date: string;
        entry_id: number | null;
      }
    | undefined;
  if (!s) throw new AccountingError('sale_not_found', 404);
  const cogsExact = db
    .prepare(`SELECT COALESCE(GROUP_CONCAT(cogs, ','), '') AS s FROM sale_lines WHERE sale_id = ?`)
    .get(saleId) as { s: string };
  let cogs: Dec = '0';
  for (const v of cogsExact.s.split(',').filter(Boolean)) cogs = decAdd(cogs, v as Dec);
  // paid_func is functional; convert back to the sale currency for display
  const rate: Dec =
    s.currency === getFunctionalCurrency(db, tenantId)
      ? '1'
      : (lookupFx(db, tenantId, s.currency, s.sale_date) as Dec);
  const paid = decDiv(s.paid_func, rate);
  const entryNo = s.entry_id
    ? (db.prepare('SELECT entry_no FROM journal_entries WHERE id = ?').get(s.entry_id) as
        | { entry_no: number }
        | undefined)?.entry_no ?? null
    : null;
  return {
    saleId,
    saleNo: s.sale_no,
    status: s.status as 'completed' | 'suspended',
    total: s.total as Dec,
    totalFunc: s.total_func as Dec,
    paid,
    due: decSub(s.total as Dec, paid),
    change: null,
    currency: s.currency,
    cogs,
    margin: decSub(s.total_func as Dec, cogs),
    entryId: s.entry_id,
    entryNo,
  };
}

function nextSaleNo(c: Db, tenantId: number): number {
  const row = c.prepare('SELECT COALESCE(MAX(sale_no), 0) AS n FROM sales WHERE tenant_id = ?').get(tenantId) as {
    n: number;
  };
  return row.n + 1;
}

function insertSaleLines(c: Db, saleId: number, lines: ParsedLine[], cogsByIndex?: Dec[]): void {
  const ins = c.prepare(
    `INSERT INTO sale_lines
       (sale_id, product_id, variant_id, kind, description, condition, quantity, unit_price,
        discount, line_total, cogs, serials, warranty_months)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((l, i) => {
    ins.run(
      saleId,
      l.productId,
      l.variantId,
      l.kind,
      l.description,
      l.condition,
      l.quantity,
      l.unitPrice,
      l.discount,
      l.lineTotal,
      cogsByIndex ? cogsByIndex[i] ?? '0' : '0',
      l.serials ? JSON.stringify(l.serials) : null,
      l.warrantyMonths,
    );
  });
}

/** Issue stock for product lines; returns per-line functional COGS (index-aligned). */
function issueSaleStock(
  c: Db,
  input: SaleInput,
  saleId: number,
  warehouseId: number,
  lines: ParsedLine[],
): Dec[] {
  const cogsByIndex: Dec[] = [];
  for (const l of lines) {
    if (l.kind !== 'product' || l.productId === null) {
      cogsByIndex.push('0');
      continue;
    }
    if (l.serials) assertIssuableSerials(c, input.tenantId, l.productId, warehouseId, l.serials);
    const issued = issueStock(
      c,
      input.tenantId,
      { warehouseId, productId: l.productId, variantId: l.variantId, condition: l.condition, ownership: 'owned' },
      l.quantity,
      {
        date: input.date,
        kind: 'sale',
        refType: 'sale',
        refId: saleId,
        createdBy: input.createdBy,
        serials: l.serials ?? undefined,
      },
    );
    if (l.serials) sellSerials(c, input.tenantId, l.productId, l.serials);
    cogsByIndex.push(issued.valueFunc);
  }
  return cogsByIndex;
}

function receiveTradeIn(
  c: Db,
  input: SaleInput,
  saleId: number,
  warehouseId: number,
  tradeIn: NonNullable<SaleInput['tradeIn']>,
  rate: Dec,
): void {
  const qty = tradeIn.quantity ?? 1;
  const condition = (tradeIn.condition ?? 'used') as StockCondition;
  if (condition !== 'new' && condition !== 'used' && condition !== 'defective') {
    throw new AccountingError('invalid_condition');
  }
  receiveStock(
    c,
    input.tenantId,
    {
      warehouseId,
      productId: Number(tradeIn.productId),
      variantId: Number(tradeIn.variantId) || 0,
      condition,
      ownership: 'owned',
    },
    qty,
    {
      date: input.date,
      kind: 'trade_in',
      refType: 'sale',
      refId: saleId,
      createdBy: input.createdBy,
      valueFunc: decMul(String(tradeIn.value), rate),
      sourceType: 'trade_in',
      sourceId: saleId,
    },
  );
}

interface SaleJournalInput {
  tenantId: number;
  saleId: number;
  saleNo: number;
  date: string;
  currency: string;
  rate: Dec;
  lines: ParsedLine[];
  total: Dec;
  totalFunc: Dec;
  paid: Dec;
  tradeInValue: Dec;
  paymentRegs: { id: number; account_id: number; currency: string; amount: Dec }[];
  customerId: number;
  cogs: Dec;
  createdBy: number;
}

function postSaleJournal(c: Db, j: SaleJournalInput): { entryId: number; entryNo: number } {
  const inv = findAccount(c, j.tenantId, '1200');
  const ar = findAccount(c, j.tenantId, '1100');
  const rev = findAccount(c, j.tenantId, '4100');
  const srv = findAccount(c, j.tenantId, '4200');
  const cogsAcc = findAccount(c, j.tenantId, '5100');
  if (!inv || !ar || !rev || !srv || !cogsAcc) throw new AccountingError('account_not_found', 404);

  const legs: Parameters<typeof postJournal>[1]['lines'] = [];
  // cash legs (each split payment on its own register)
  let paidFunc: Dec = '0';
  for (const p of j.paymentRegs) {
    const f = decMul(p.amount, j.rate);
    paidFunc = decAdd(paidFunc, f);
    legs.push({ accountId: p.account_id, side: 'debit', amount: p.amount, currency: j.currency, amountFunc: f });
  }
  // trade-in receipt (inventory in)
  const tradeInFunc = decMul(j.tradeInValue, j.rate);
  if (decCmp(j.tradeInValue, '0') > 0) {
    legs.push({ accountId: inv.id, side: 'debit', amount: tradeInFunc });
  }
  // AR remainder (residual so the entry balances exactly in functional)
  const arAmount = decSub(j.total, decAdd(j.paid, j.tradeInValue));
  if (decCmp(arAmount, '0') > 0) {
    const arFunc = decSub(j.totalFunc, decAdd(paidFunc, tradeInFunc));
    legs.push({
      accountId: ar.id,
      side: 'debit',
      amount: arAmount,
      currency: j.currency,
      amountFunc: arFunc,
      partyType: 'customer',
      partyId: j.customerId,
    });
  }
  // revenue split (product → 4100, service → 4200) with exact functional total
  const productRev = j.lines
    .filter((l) => l.kind === 'product')
    .reduce((a, l) => decAdd(a, l.revenue), '0' as Dec);
  const serviceRev = j.lines
    .filter((l) => l.kind === 'service')
    .reduce((a, l) => decAdd(a, l.revenue), '0' as Dec);
  const productRevFunc = decMul(productRev, j.rate);
  const serviceRevFunc = decSub(j.totalFunc, productRevFunc); // remainder absorbs rounding
  if (decCmp(productRev, '0') > 0) {
    legs.push({
      accountId: rev.id,
      side: 'credit',
      amount: productRev,
      currency: j.currency,
      amountFunc: productRevFunc,
    });
  }
  if (decCmp(serviceRev, '0') > 0) {
    legs.push({
      accountId: srv.id,
      side: 'credit',
      amount: serviceRev,
      currency: j.currency,
      amountFunc: serviceRevFunc,
    });
  }
  // COGS
  if (decCmp(j.cogs, '0') > 0) {
    legs.push({ accountId: cogsAcc.id, side: 'debit', amount: j.cogs });
    legs.push({ accountId: inv.id, side: 'credit', amount: j.cogs });
  }
  if (legs.length < 2) throw new AccountingError('invalid_total');
  return postJournal(c, {
    tenantId: j.tenantId,
    date: j.date,
    description: `Sale #${j.saleNo}`,
    sourceModule: 'sales',
    sourceRef: String(j.saleId),
    createdBy: j.createdBy,
    lines: legs,
  });
}

/* ------------------------------ Sales returns / exchanges ------------------------------ */

export interface SaleReturnLineInput {
  saleLineId: number;
  quantity: number;
  serials?: string[];
  disposition?: 'sellable' | 'open_box' | 'used' | 'defective' | 'repairable' | 'supplier_return';
}

export interface SaleReturnInput {
  tenantId: number;
  saleId: number;
  date: string;
  reason: string;
  settlement: 'credit_note' | 'cash_refund' | 'exchange';
  registerId?: number;
  lines: SaleReturnLineInput[];
  exchange?: { lines: SaleLineInput[]; payments?: SalePaymentInput[] };
  clientRef?: string | null;
  notes?: string | null;
  createdBy: number;
}

export interface SaleReturnResult {
  returnId: number;
  returnNo: number;
  total: Dec;
  totalFunc: Dec;
  restockedCogs: Dec;
  settlement: string;
  entryId: number | null;
  entryNo: number | null;
  exchangeSaleId: number | null;
  duplicate?: boolean;
}

const DISPOSITIONS = ['sellable', 'open_box', 'used', 'defective', 'repairable', 'supplier_return'];

function restockConditionFor(disposition: string, original: StockCondition): StockCondition | null {
  switch (disposition) {
    case 'sellable':
      return original; // back to the condition it was sold from
    case 'open_box':
    case 'used':
      return 'used';
    case 'defective':
    case 'repairable':
    case 'supplier_return':
      return 'defective'; // tracked, but never sellable
    default:
      throw new AccountingError('invalid_disposition');
  }
}

/**
 * Post a sales return (credit note / cash refund) or an exchange (return +
 * replacement sale in one transaction). Guards: cumulative quantity per sale
 * line, serial discipline, disposition-driven restocking (defective units go
 * to the defective bucket, never to sellable stock), idempotent client refs.
 */
export function postSaleReturn(db: Db, input: SaleReturnInput): SaleReturnResult {
  if (!DATE_RE.test(input.date)) throw new AccountingError('invalid_date');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 200) {
    throw new AccountingError('invalid_reason');
  }
  const settlement = input.settlement;
  if (settlement !== 'credit_note' && settlement !== 'cash_refund' && settlement !== 'exchange') {
    throw new AccountingError('invalid_settlement');
  }
  if (settlement === 'exchange' && (!input.exchange || !Array.isArray(input.exchange.lines) || input.exchange.lines.length === 0)) {
    throw new AccountingError('invalid_lines');
  }
  if (input.clientRef != null) {
    if (typeof input.clientRef !== 'string' || !input.clientRef.trim() || input.clientRef.length > 100) {
      throw new AccountingError('invalid_client_ref');
    }
    const dup = db
      .prepare('SELECT id FROM sales_returns WHERE tenant_id = ? AND client_ref = ?')
      .get(input.tenantId, input.clientRef) as { id: number } | undefined;
    if (dup) {
      const existing = loadReturnResult(db, input.tenantId, dup.id);
      return { ...existing, duplicate: true };
    }
  }

  const sale = db
    .prepare(
      `SELECT id, sale_no, customer_id, warehouse_id, sale_date, currency, status, channel
       FROM sales WHERE id = ? AND tenant_id = ?`,
    )
    .get(input.saleId, input.tenantId) as
    | {
        id: number;
        sale_no: number;
        customer_id: number;
        warehouse_id: number | null;
        sale_date: string;
        currency: string;
        status: string;
        channel: string;
      }
    | undefined;
  if (!sale) throw new AccountingError('sale_not_found', 404);
  if (sale.status !== 'completed') throw new AccountingError('sale_not_completed', 409);
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new AccountingError('invalid_lines');

  const warehouseId = sale.warehouse_id ?? defaultWarehouse(db, input.tenantId).id;
  const currency = sale.currency;
  const functional = getFunctionalCurrency(db, input.tenantId);
  const rate: Dec = currency === functional ? '1' : (lookupFx(db, input.tenantId, currency, sale.sale_date) as Dec);

  // validate lines against the original sale (quantity caps live in SQL + engine)
  interface ParsedReturnLine {
    saleLineId: number;
    productId: number | null;
    variantId: number;
    kind: 'product' | 'service';
    condition: StockCondition;
    quantity: number;
    unitPrice: Dec;
    lineTotal: Dec;
    cogs: Dec;
    serials: string[] | null;
    disposition: string;
    restockCondition: StockCondition | null;
  }
  const parsed: ParsedReturnLine[] = [];
  for (const raw of input.lines) {
    if (!Number.isInteger(raw.saleLineId)) throw new AccountingError('invalid_line');
    const line = db
      .prepare(
        `SELECT id, product_id, variant_id, kind, condition, quantity, unit_price, line_total, cogs, serials
         FROM sale_lines WHERE id = ? AND sale_id = ?`,
      )
      .get(raw.saleLineId, sale.id) as
      | {
          id: number;
          product_id: number | null;
          variant_id: number;
          kind: string;
          condition: string;
          quantity: number;
          unit_price: string;
          line_total: string;
          cogs: string;
          serials: string | null;
        }
      | undefined;
    if (!line) throw new AccountingError('invalid_line');
    if (!Number.isInteger(raw.quantity) || raw.quantity <= 0) throw new AccountingError('invalid_quantity');
    const already = db
      .prepare(`SELECT COALESCE(SUM(quantity), 0) AS q FROM sale_return_lines WHERE sale_line_id = ?`)
      .get(line.id) as { q: number };
    if (already.q + raw.quantity > line.quantity) throw new AccountingError('return_exceeds_sold', 409);

    const disposition = raw.disposition ?? 'sellable';
    if (!DISPOSITIONS.includes(disposition)) throw new AccountingError('invalid_disposition');
    const kind = line.kind === 'service' ? 'service' : 'product';
    const serials =
      raw.serials !== undefined && raw.serials !== null ? (raw.serials as unknown[]).map((s) => String(s)) : null;
    if (serials) {
      if (serials.some((s) => typeof s !== 'string' || !s.trim())) throw new AccountingError('invalid_serials');
      if (new Set(serials).size !== serials.length) throw new AccountingError('duplicate_serials_in_line');
      if (serials.length !== raw.quantity) throw new AccountingError('serial_qty_mismatch', 400);
    }
    if (kind === 'product' && line.product_id !== null) {
      const product = db
        .prepare('SELECT track_serials FROM products WHERE id = ? AND tenant_id = ?')
        .get(line.product_id, input.tenantId) as { track_serials: number } | undefined;
      if (product?.track_serials === 1 && (!serials || serials.length === 0)) {
        throw new AccountingError('serials_required', 400);
      }
    }
    const unitEff = decDiv(line.line_total as Dec, String(line.quantity));
    const lineTotal = decMul(unitEff, String(raw.quantity));
    const cogsUnit = decDiv(line.cogs as Dec, String(line.quantity));
    const cogs = decMul(cogsUnit, String(raw.quantity));
    const originalCondition = (line.condition as StockCondition) ?? 'new';
    const restockCondition = kind === 'service' ? null : restockConditionFor(disposition, originalCondition);
    parsed.push({
      saleLineId: line.id,
      productId: line.product_id,
      variantId: line.variant_id,
      kind,
      condition: originalCondition,
      quantity: raw.quantity,
      unitPrice: unitEff,
      lineTotal,
      cogs,
      serials,
      disposition,
      restockCondition,
    });
  }

  const returnTotal = parsed.reduce((a, l) => decAdd(a, l.lineTotal), '0' as Dec);
  const restockedCogs = parsed.reduce((a, l) => decAdd(a, l.cogs), '0' as Dec);
  const returnTotalFunc = decMul(returnTotal, rate);
  const productRev = parsed.filter((l) => l.kind === 'product').reduce((a, l) => decAdd(a, l.lineTotal), '0' as Dec);
  const serviceRev = parsed.filter((l) => l.kind === 'service').reduce((a, l) => decAdd(a, l.lineTotal), '0' as Dec);

  return withTransaction((c) => {
    // cash refund register must match the sale currency
    let refundReg: { id: number; account_id: number; currency: string } | null = null;
    if (settlement === 'cash_refund') {
      refundReg = getRegister(c, input.tenantId, input.registerId, currency);
    }

    const returnNo =
      (c.prepare('SELECT COALESCE(MAX(return_no), 0) AS n FROM sales_returns WHERE tenant_id = ?').get(
        input.tenantId,
      ) as { n: number }).n + 1;
    const info = c
      .prepare(
        `INSERT INTO sales_returns
           (tenant_id, return_no, sale_id, customer_id, warehouse_id, return_date, reason, kind,
            settlement, currency, total, total_func, restocked_cogs, notes, client_ref, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        returnNo,
        sale.id,
        sale.customer_id,
        warehouseId,
        input.date,
        input.reason.trim(),
        settlement === 'exchange' ? 'exchange' : 'return',
        settlement,
        currency,
        returnTotal,
        returnTotalFunc,
        restockedCogs,
        input.notes ?? null,
        input.clientRef ?? null,
        input.createdBy,
      );
    const returnId = Number(info.lastInsertRowid);

    const insLine = c.prepare(
      `INSERT INTO sale_return_lines
         (return_id, sale_line_id, product_id, variant_id, kind, condition, quantity, unit_price,
          line_total, cogs, serials, disposition, restock_condition)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const l of parsed) {
      insLine.run(
        returnId,
        l.saleLineId,
        l.productId,
        l.variantId,
        l.kind,
        l.condition,
        l.quantity,
        l.unitPrice,
        l.lineTotal,
        l.cogs,
        l.serials ? JSON.stringify(l.serials) : null,
        l.disposition,
        l.restockCondition,
      );
    }

    // restock (except services): defective units land in the defective bucket
    for (const l of parsed) {
      if (l.kind !== 'product' || l.productId === null || !l.restockCondition) continue;
      if (l.serials) {
        // a returned serial must have left our stock as sold (never an in-stock unit)
        for (const s of l.serials) {
          const row = c
            .prepare(
              `SELECT status FROM serial_numbers WHERE tenant_id = ? AND serial = ? AND product_id = ? AND active = 1`,
            )
            .get(input.tenantId, s, l.productId) as { status: string } | undefined;
          if (!row) throw new AccountingError('serial_not_found', 404);
          if (row.status !== 'sold') throw new AccountingError('serial_not_in_stock', 409);
        }
      }
      receiveStock(
        c,
        input.tenantId,
        { warehouseId, productId: l.productId, variantId: l.variantId, condition: l.restockCondition, ownership: 'owned' },
        l.quantity,
        {
          date: input.date,
          kind: 'sale_return',
          refType: 'sale_return',
          refId: returnId,
          createdBy: input.createdBy,
          valueFunc: l.cogs,
          sourceType: 'sale_return',
          sourceId: returnId,
        },
      );
      if (l.serials) {
        restoreSerials(c, input.tenantId, l.productId, l.serials, {
          warehouseId,
          variantId: l.variantId,
          condition: l.restockCondition,
          ownership: 'owned',
          cost: decDiv(l.cogs, String(l.quantity)),
          source: 'sale_return',
          sourceId: returnId,
        });
      }
    }

    // journal: reverse revenue, settle per method, put cost back into inventory
    const rev = findAccount(c, input.tenantId, '4100');
    const srv = findAccount(c, input.tenantId, '4200');
    const ar = findAccount(c, input.tenantId, '1100');
    const inv = findAccount(c, input.tenantId, '1200');
    const cogsAcc = findAccount(c, input.tenantId, '5100');
    if (!rev || !srv || !ar || !inv || !cogsAcc) throw new AccountingError('account_not_found', 404);

    const legs: Parameters<typeof postJournal>[1]['lines'] = [];
    const productRevFunc = decMul(productRev, rate);
    const serviceRevFunc = decSub(returnTotalFunc, productRevFunc);
    if (decCmp(productRev, '0') > 0) {
      legs.push({ accountId: rev.id, side: 'debit', amount: productRev, currency, amountFunc: productRevFunc });
    }
    if (decCmp(serviceRev, '0') > 0) {
      legs.push({ accountId: srv.id, side: 'debit', amount: serviceRev, currency, amountFunc: serviceRevFunc });
    }
    if (decCmp(returnTotal, '0') > 0) {
      if (settlement === 'cash_refund' && refundReg) {
        legs.push({
          accountId: refundReg.account_id,
          side: 'credit',
          amount: returnTotal,
          currency,
          amountFunc: returnTotalFunc,
        });
      } else {
        legs.push({
          accountId: ar.id,
          side: 'credit',
          amount: returnTotal,
          currency,
          amountFunc: returnTotalFunc,
          partyType: 'customer',
          partyId: sale.customer_id,
        });
      }
    }
    if (decCmp(restockedCogs, '0') > 0) {
      legs.push({ accountId: inv.id, side: 'debit', amount: restockedCogs });
      legs.push({ accountId: cogsAcc.id, side: 'credit', amount: restockedCogs });
    }
    let entryId: number | null = null;
    let entryNo: number | null = null;
    if (legs.length >= 2) {
      const created = postJournal(c, {
        tenantId: input.tenantId,
        date: input.date,
        description: `${settlement === 'exchange' ? 'Exchange' : 'Sales return'} #${returnNo} (sale #${sale.sale_no})`,
        sourceModule: 'returns',
        sourceRef: String(returnId),
        createdBy: input.createdBy,
        lines: legs,
      });
      entryId = created.entryId;
      entryNo = created.entryNo;
      c.prepare('UPDATE sales_returns SET entry_id = ? WHERE id = ?').run(entryId, returnId);
    } else if (decCmp(returnTotal, '0') === 0 && decCmp(restockedCogs, '0') === 0) {
      throw new AccountingError('invalid_total');
    }

    // exchange: post the replacement sale inside the same transaction
    let exchangeSaleId: number | null = null;
    if (settlement === 'exchange' && input.exchange) {
      const ex = postSale(c, {
        tenantId: input.tenantId,
        customerId: sale.customer_id,
        warehouseId,
        date: input.date,
        paymentMode: input.exchange.payments && input.exchange.payments.length > 0 ? 'partial' : 'credit',
        channel: sale.channel === 'wholesale' ? 'wholesale' : 'retail',
        currency,
        lines: input.exchange.lines,
        payments: input.exchange.payments ?? [],
        notes: `exchange for return #${returnNo}`,
        createdBy: input.createdBy,
      });
      exchangeSaleId = ex.saleId;
      c.prepare('UPDATE sales_returns SET notes = COALESCE(notes, ?) WHERE id = ?').run(
        `exchange sale #${ex.saleNo}`,
        returnId,
      );
    }

    return {
      returnId,
      returnNo,
      total: returnTotal,
      totalFunc: returnTotalFunc,
      restockedCogs,
      settlement,
      entryId,
      entryNo,
      exchangeSaleId,
    };
  });
}

function loadReturnResult(db: Db, tenantId: number, returnId: number): SaleReturnResult {
  const r = db
    .prepare(
      `SELECT return_no, settlement, total, total_func, restocked_cogs, entry_id
       FROM sales_returns WHERE id = ? AND tenant_id = ?`,
    )
    .get(returnId, tenantId) as
    | {
        return_no: number;
        settlement: string;
        total: string;
        total_func: string;
        restocked_cogs: string;
        entry_id: number | null;
      }
    | undefined;
  if (!r) throw new AccountingError('return_not_found', 404);
  const entryNo = r.entry_id
    ? (db.prepare('SELECT entry_no FROM journal_entries WHERE id = ?').get(r.entry_id) as
        | { entry_no: number }
        | undefined)?.entry_no ?? null
    : null;
  return {
    returnId,
    returnNo: r.return_no,
    total: r.total as Dec,
    totalFunc: r.total_func as Dec,
    restockedCogs: r.restocked_cogs as Dec,
    settlement: r.settlement,
    entryId: r.entry_id,
    entryNo,
    exchangeSaleId: null,
  };
}

/* ------------------------------ Suspended sales ------------------------------ */

export function completeSuspendedSale(
  db: Db,
  input: { tenantId: number; saleId: number; payments?: SalePaymentInput[]; tendered?: Dec; tradeIn?: SaleInput['tradeIn']; createdBy: number },
): SaleResult {
  const s = db
    .prepare(
      `SELECT id, sale_no, customer_id, warehouse_id, sale_date, due_date, payment_mode, channel,
              currency, subtotal, discount_total, total, total_func, trade_in_value, client_ref, status
       FROM sales WHERE id = ? AND tenant_id = ?`,
    )
    .get(input.saleId, input.tenantId) as (Record<string, unknown> & { id: number }) | undefined;
  if (!s) throw new AccountingError('sale_not_found', 404);
  if (s.status !== 'suspended') throw new AccountingError('sale_not_suspended', 409);

  const rows = db
    .prepare(
      `SELECT id, product_id, variant_id, kind, description, condition, quantity, unit_price,
              discount, line_total, serials, warranty_months
       FROM sale_lines WHERE sale_id = ? ORDER BY id`,
    )
    .all(input.saleId) as Record<string, unknown>[];
  if (rows.length === 0) throw new AccountingError('invalid_lines');

  const lines: ParsedLine[] = rows.map((r) => ({
    productId: (r.product_id as number | null) ?? null,
    variantId: Number(r.variant_id),
    kind: r.kind === 'service' ? ('service' as const) : ('product' as const),
    description: (r.description as string | null) ?? null,
    condition: r.condition as StockCondition,
    quantity: Number(r.quantity),
    unitPrice: r.unit_price as Dec,
    discount: r.discount as Dec,
    lineTotal: r.line_total as Dec,
    serials: r.serials ? (JSON.parse(r.serials as string) as string[]) : null,
    warrantyMonths: Number(r.warranty_months),
    revenue: r.line_total as Dec,
  }));
  const storedOrderDiscount = decSub(s.discount_total as Dec, lines.reduce((a, l) => decAdd(a, l.discount), '0' as Dec));
  allocateOrderDiscount(lines, storedOrderDiscount);

  const currency = s.currency as string;
  const functional = getFunctionalCurrency(db, input.tenantId);
  const date = s.sale_date as string;
  const rate: Dec = currency === functional ? '1' : (lookupFx(db, input.tenantId, currency, date) as Dec);
  const total = s.total as Dec;
  const totalFunc = s.total_func as Dec;
  const mode = s.payment_mode as SaleInput['paymentMode'];

  // payments (same tender rules as a fresh sale)
  const paymentsIn = input.payments ?? [];
  let paid: Dec = '0';
  const paymentRegs: { id: number; account_id: number; currency: string; amount: Dec }[] = [];
  for (const p of paymentsIn) {
    if (!isValidAmount(String(p.amount))) throw new AccountingError('invalid_amount');
    const reg = getRegister(db, input.tenantId, p.registerId, currency);
    paymentRegs.push({ ...reg, amount: String(p.amount) as Dec });
    paid = decAdd(paid, String(p.amount) as Dec);
  }
  const storedTradeIn = String(s.trade_in_value ?? '0') as Dec;
  if (decCmp(storedTradeIn, '0') > 0 && !input.tradeIn) {
    throw new AccountingError('trade_in_required', 400);
  }
  // the stored value is authoritative: re-supplied trade-in carries product/serial info
  const tradeInValue: Dec = decCmp(storedTradeIn, '0') > 0 ? storedTradeIn : '0';
  const applied = decAdd(paid, tradeInValue);
  if (decCmp(applied, total) > 0) throw new AccountingError('overpayment');
  if (mode === 'cash') {
    if (decCmp(applied, total) !== 0) {
      if (paymentsIn.length === 0) {
        const rest = decSub(total, tradeInValue);
        if (decCmp(rest, '0') > 0) {
          const reg = getRegister(db, input.tenantId, undefined, currency);
          paymentRegs.push({ ...reg, amount: rest });
          paid = rest;
        }
      } else {
        throw new AccountingError('invalid_paid_now');
      }
    }
  } else if (mode === 'partial') {
    if (decCmp(decAdd(paid, tradeInValue), '0') <= 0 || decCmp(decAdd(paid, tradeInValue), total) >= 0) {
      throw new AccountingError('invalid_paid_now');
    }
  } else if (paymentsIn.length > 0 && decCmp(decAdd(paid, tradeInValue), total) >= 0) {
    throw new AccountingError('invalid_paid_now');
  }
  const tendered = input.tendered ?? null;
  const cashDue = decSub(total, storedTradeIn);
  if (tendered !== null) {
    if (mode !== 'cash') throw new AccountingError('tender_only_for_cash');
    if (!isValidAmount(tendered) || decCmp(tendered, cashDue) < 0) throw new AccountingError('invalid_tendered');
  }
  const change = tendered !== null ? decSub(tendered, cashDue) : null;
  const paidTotal = decAdd(paid, tradeInValue);
  const due = decSub(total, paidTotal);

  return withTransaction((c) => {
    const again = c.prepare(`SELECT status FROM sales WHERE id = ?`).get(input.saleId) as { status: string };
    if (again.status !== 'suspended') throw new AccountingError('sale_not_suspended', 409);

    const warehouseId = s.warehouse_id as number;
    const cogsByIndex = issueSaleStock(c, { ...input, date, paymentMode: mode, lines } as SaleInput, input.saleId, warehouseId, lines);
    const cogs = cogsByIndex.reduce((a, v) => decAdd(a, v), '0' as Dec);
    if (input.tradeIn) {
      receiveTradeIn(
        c,
        { ...input, date, paymentMode: mode, lines, tenantId: input.tenantId } as SaleInput,
        input.saleId,
        warehouseId,
        { ...input.tradeIn, value: tradeInValue },
        rate,
      );
    }

    const entry = postSaleJournal(c, {
      tenantId: input.tenantId,
      saleId: input.saleId,
      saleNo: Number(s.sale_no),
      date,
      currency,
      rate,
      lines,
      total,
      totalFunc,
      paid,
      tradeInValue,
      paymentRegs,
      customerId: Number(s.customer_id),
      cogs,
      createdBy: input.createdBy,
    });

    c.prepare(
      `UPDATE sales SET status = 'completed', entry_id = ?, paid_func = ?, tendered = ?, change_given = ?,
         trade_in_value = ?
       WHERE id = ?`,
    ).run(
      entry.entryId,
      decMul(paidTotal, rate),
      tendered,
      change,
      tradeInValue,
      input.saleId,
    );
    // lines already exist from the suspended draft — record their cogs
    const upd = c.prepare(`UPDATE sale_lines SET cogs = ? WHERE sale_id = ? AND id = ?`);
    const lineIds = rows.map((r) => Number(r.id));
    cogsByIndex.forEach((v, i) => upd.run(v, input.saleId, lineIds[i]));
    // auto warranty registration for the completed draft
    registerSaleWarranties(
      c,
      input.tenantId,
      input.saleId,
      date,
      Number(s.customer_id),
      lines,
      input.createdBy,
    );

    return {
      saleId: input.saleId,
      saleNo: Number(s.sale_no),
      status: 'completed' as const,
      total,
      totalFunc,
      paid: paidTotal,
      due,
      change,
      currency,
      cogs,
      margin: decSub(totalFunc, cogs),
      entryId: entry.entryId,
      entryNo: entry.entryNo,
    };
  });
}

export function deleteSuspendedSale(db: Db, tenantId: number, saleId: number): void {
  const s = db.prepare('SELECT status FROM sales WHERE id = ? AND tenant_id = ?').get(saleId, tenantId) as
    | { status: string }
    | undefined;
  if (!s) throw new AccountingError('sale_not_found', 404);
  if (s.status !== 'suspended') throw new AccountingError('sale_not_suspended', 409);
  db.prepare('DELETE FROM sales WHERE id = ? AND tenant_id = ?').run(saleId, tenantId);
}

/* ------------------------------ Customer payments ------------------------------ */

export interface CustomerPaymentInput {
  tenantId: number;
  customerId: number;
  date: string;
  amount: Dec;
  currency: string;
  kind: 'payment' | 'advance';
  registerId?: number;
  saleIds?: number[];
  notes?: string | null;
  clientRef?: string | null;
  createdBy: number;
}

/** Customer receipt (settles AR FIFO) or advance (credit balance on 2150). */
export function postCustomerPayment(
  db: Db,
  input: CustomerPaymentInput,
): { paymentId: number; entryId: number; appliedFunc: Dec; duplicate?: boolean } {
  const { tenantId, customerId, date, amount, currency, kind } = input;
  if (!DATE_RE.test(date)) throw new AccountingError('invalid_date');
  if (kind !== 'payment' && kind !== 'advance') throw new AccountingError('invalid_payment_kind');
  if (!isValidAmount(amount)) throw new AccountingError('invalid_amount');
  if (input.clientRef != null) {
    if (typeof input.clientRef !== 'string' || !input.clientRef.trim() || input.clientRef.length > 100) {
      throw new AccountingError('invalid_client_ref');
    }
    const dup = db
      .prepare('SELECT id, entry_id, applied_amount FROM customer_payments WHERE tenant_id = ? AND client_ref = ?')
      .get(tenantId, input.clientRef) as { id: number; entry_id: number | null; applied_amount: string } | undefined;
    if (dup) {
      return { paymentId: dup.id, entryId: dup.entry_id ?? 0, appliedFunc: dup.applied_amount as Dec, duplicate: true };
    }
  }
  getCustomer(db, tenantId, customerId);
  const cur = db.prepare('SELECT active FROM currencies WHERE code = ?').get(currency) as
    | { active: number }
    | undefined;
  if (!cur || cur.active !== 1) throw new AccountingError('invalid_currency');
  const reg = getRegister(db, tenantId, input.registerId, currency);
  const functional = getFunctionalCurrency(db, tenantId);
  const rate: Dec = currency === functional ? '1' : (lookupFx(db, tenantId, currency, date) as Dec);
  const amountFunc = decMul(amount, rate);

  return withTransaction((c) => {
    const info = c
      .prepare(
        `INSERT INTO customer_payments
           (tenant_id, customer_id, payment_date, amount, currency, kind, register_id, notes, client_ref, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        customerId,
        date,
        amount,
        currency,
        kind,
        reg.id,
        input.notes ?? null,
        input.clientRef ?? null,
        input.createdBy,
      );
    const paymentId = Number(info.lastInsertRowid);

    const ar = findAccount(c, tenantId, '1100');
    const adv = findAccount(c, tenantId, '2150');
    if (!ar || !adv) throw new AccountingError('account_not_found', 404);
    const legs: Parameters<typeof postJournal>[1]['lines'] = [
      { accountId: reg.account_id, side: 'debit', amount, currency, amountFunc },
      kind === 'payment'
        ? {
            accountId: ar.id,
            side: 'credit',
            amount,
            currency,
            amountFunc,
            partyType: 'customer',
            partyId: customerId,
          }
        : {
            accountId: adv.id,
            side: 'credit',
            amount,
            currency,
            amountFunc,
            partyType: 'customer',
            partyId: customerId,
          },
    ];
    const created = postJournal(c, {
      tenantId,
      date,
      description: `Customer ${kind} — ${amount} ${currency}`,
      sourceModule: 'sales',
      sourceRef: String(paymentId),
      createdBy: input.createdBy,
      lines: legs,
    });
    c.prepare('UPDATE customer_payments SET entry_id = ? WHERE id = ?').run(created.entryId, paymentId);

    let appliedFunc: Dec = '0';
    if (kind === 'payment') {
      appliedFunc = allocateToSales(c, {
        tenantId,
        customerId,
        paymentId,
        remaining: amountFunc,
        saleIds: input.saleIds,
      });
      c.prepare('UPDATE customer_payments SET applied_amount = ? WHERE id = ?').run(appliedFunc, paymentId);
    }
    return { paymentId, entryId: created.entryId, appliedFunc };
  });
}

/** FIFO-allocate a functional amount across the customer's open sales. */
function allocateToSales(
  c: Db,
  input: { tenantId: number; customerId: number; paymentId: number; remaining: Dec; saleIds?: number[] },
): Dec {
  const { tenantId, customerId, paymentId } = input;
  let remaining = input.remaining;
  let candidates: { id: number; sale_no: number; total_func: string; paid_func: string; currency: string }[];
  if (input.saleIds && input.saleIds.length > 0) {
    candidates = [];
    const seen = new Set<number>();
    for (const id of input.saleIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const row = c
        .prepare(
          `SELECT id, sale_no, total_func, paid_func, currency FROM sales
           WHERE id = ? AND tenant_id = ? AND customer_id = ? AND status = 'completed'`,
        )
        .get(id, tenantId, customerId) as (typeof candidates)[number] | undefined;
      if (!row) throw new AccountingError('sale_not_found', 404);
      candidates.push(row);
    }
  } else {
    const rowsAll = c
      .prepare(
        `SELECT id, sale_no, total_func, paid_func, currency FROM sales
         WHERE tenant_id = ? AND customer_id = ? AND status = 'completed'
         ORDER BY sale_no`,
      )
      .all(tenantId, customerId) as (typeof candidates)[number][];
    candidates = rowsAll.filter((s) => decCmp(s.total_func as Dec, s.paid_func as Dec) > 0);
  }
  const insert = c.prepare(
    `INSERT INTO customer_payment_allocations (tenant_id, payment_id, sale_id, amount)
     VALUES (?, ?, ?, ?)`,
  );
  let applied: Dec = '0';
  for (const s of candidates) {
    if (decCmp(remaining, '0') <= 0) break;
    const balance = decSub(s.total_func as Dec, s.paid_func as Dec);
    if (decCmp(balance, '0') <= 0) continue;
    const portion = decCmp(remaining, balance) <= 0 ? remaining : balance;
    const newPaid = decAdd(s.paid_func as Dec, portion);
    c.prepare('UPDATE sales SET paid_func = ? WHERE id = ?').run(newPaid, s.id);
    insert.run(tenantId, paymentId, s.id, portion);
    applied = decAdd(applied, portion);
    remaining = decSub(remaining, portion);
  }
  return applied;
}

/** Apply a customer advance against open sales: Dr 2150 / Cr 1100 per sale. */
export function applyCustomerAdvance(
  db: Db,
  input: { tenantId: number; customerId: number; advancePaymentId: number; saleIds?: number[]; createdBy: number },
): { appliedFunc: Dec; entryId: number; allocations: number } {
  const { tenantId, customerId, advancePaymentId } = input;
  const payment = db
    .prepare(`SELECT * FROM customer_payments WHERE id = ? AND tenant_id = ? AND customer_id = ?`)
    .get(advancePaymentId, tenantId, customerId) as
    | {
        id: number;
        kind: string;
        amount: string;
        currency: string;
        payment_date: string;
        applied_amount: string;
      }
    | undefined;
  if (!payment) throw new AccountingError('payment_not_found', 404);
  if (payment.kind !== 'advance') throw new AccountingError('not_an_advance', 400);
  const functional = getFunctionalCurrency(db, tenantId);
  const rate: Dec =
    payment.currency === functional ? '1' : (lookupFx(db, tenantId, payment.currency, payment.payment_date) as Dec);
  const advanceFunc = decMul(payment.amount as Dec, rate);
  const remaining = decSub(advanceFunc, payment.applied_amount as Dec);
  if (decCmp(remaining, '0') <= 0) throw new AccountingError('advance_fully_applied', 409);

  return withTransaction((c) => {
    let candidates: { id: number; sale_no: number; total_func: string; paid_func: string; currency: string }[];
    if (input.saleIds && input.saleIds.length > 0) {
      candidates = [];
      const seen = new Set<number>();
      for (const id of input.saleIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const row = c
          .prepare(
            `SELECT id, sale_no, total_func, paid_func, currency FROM sales
             WHERE id = ? AND tenant_id = ? AND customer_id = ? AND status = 'completed'`,
          )
          .get(id, tenantId, customerId) as (typeof candidates)[number] | undefined;
        if (!row) throw new AccountingError('sale_not_found', 404);
        candidates.push(row);
      }
    } else {
      const rowsAll = c
        .prepare(
          `SELECT id, sale_no, total_func, paid_func, currency FROM sales
           WHERE tenant_id = ? AND customer_id = ? AND status = 'completed'
           ORDER BY sale_no`,
        )
        .all(tenantId, customerId) as (typeof candidates)[number][];
      candidates = rowsAll.filter((s) => decCmp(s.total_func as Dec, s.paid_func as Dec) > 0);
    }

    const legs: Parameters<typeof postJournal>[1]['lines'] = [];
    const allocations: { saleId: number; portion: Dec }[] = [];
    let totalApplied: Dec = '0';
    let left = remaining;
    for (const s of candidates) {
      if (decCmp(left, '0') <= 0) break;
      const balance = decSub(s.total_func as Dec, s.paid_func as Dec);
      if (decCmp(balance, '0') <= 0) continue;
      const portion = decCmp(left, balance) <= 0 ? left : balance;
      const saleRate: Dec =
        s.currency === functional ? '1' : (lookupFx(c, tenantId, s.currency, payment.payment_date) as Dec);
      const portionCcy = saleRate === '1' ? portion : decDiv(portion, saleRate);
      legs.push({
        accountId: findAccount(c, tenantId, '2150')!.id,
        side: 'debit',
        amount: portionCcy,
        currency: s.currency,
        amountFunc: portion,
        partyType: 'customer',
        partyId: customerId,
      });
      allocations.push({ saleId: s.id, portion });
      totalApplied = decAdd(totalApplied, portion);
      left = decSub(left, portion);
    }
    if (allocations.length === 0) throw new AccountingError('no_open_sales', 409);

    const advRate = rate;
    const advPortionCcy = advRate === '1' ? totalApplied : decDiv(totalApplied, advRate);
    legs.push({
      accountId: findAccount(c, tenantId, '1100')!.id,
      side: 'credit',
      amount: advPortionCcy,
      currency: payment.currency,
      amountFunc: totalApplied,
      partyType: 'customer',
      partyId: customerId,
    });
    const created = postJournal(c, {
      tenantId,
      date: payment.payment_date,
      description: 'Customer advance applied to sales',
      sourceModule: 'sales',
      sourceRef: String(payment.id),
      createdBy: input.createdBy,
      lines: legs,
    });

    const insertAlloc = c.prepare(
      `INSERT INTO customer_payment_allocations (tenant_id, payment_id, sale_id, amount)
       VALUES (?, ?, ?, ?)`,
    );
    for (const a of allocations) {
      insertAlloc.run(tenantId, payment.id, a.saleId, a.portion);
      const row = c.prepare('SELECT total_func, paid_func FROM sales WHERE id = ?').get(a.saleId) as {
        total_func: string;
        paid_func: string;
      };
      const newPaid = decAdd(row.paid_func as Dec, a.portion);
      c.prepare('UPDATE sales SET paid_func = ? WHERE id = ?').run(newPaid, a.saleId);
    }
    const newApplied = decAdd(payment.applied_amount as Dec, totalApplied);
    c.prepare('UPDATE customer_payments SET applied_amount = ? WHERE id = ?').run(newApplied, payment.id);

    return { appliedFunc: totalApplied, entryId: created.entryId, allocations: allocations.length };
  });
}

/* ------------------------------ Quotations ------------------------------ */

export function createQuotation(
  db: Db,
  input: {
    tenantId: number;
    customerId?: number;
    date: string;
    validUntil?: string | null;
    channel?: 'retail' | 'wholesale';
    currency?: string;
    discount?: Dec;
    lines: SaleLineInput[];
    notes?: string | null;
    clientRef?: string | null;
    createdBy: number;
  },
): { quoteId: number; quoteNo: number; total: Dec; status: string } {
  if (!DATE_RE.test(input.date)) throw new AccountingError('invalid_date');
  if (input.validUntil != null && !DATE_RE.test(input.validUntil)) throw new AccountingError('invalid_due_date');
  if (input.clientRef != null) {
    const dup = db
      .prepare('SELECT id FROM quotations WHERE tenant_id = ? AND client_ref = ?')
      .get(input.tenantId, input.clientRef) as { id: number } | undefined;
    if (dup) {
      const q = db.prepare('SELECT quote_no, total, status FROM quotations WHERE id = ?').get(dup.id) as {
        quote_no: number;
        total: string;
        status: string;
      };
      return { quoteId: dup.id, quoteNo: q.quote_no, total: q.total as Dec, status: q.status };
    }
  }
  const customerId = input.customerId ?? walkInCustomer(db, input.tenantId);
  getCustomer(db, input.tenantId, customerId);
  const channel = input.channel === 'wholesale' ? 'wholesale' : 'retail';
  const currency = input.currency ?? getFunctionalCurrency(db, input.tenantId);
  const cur = db.prepare('SELECT active FROM currencies WHERE code = ?').get(currency) as
    | { active: number }
    | undefined;
  if (!cur || cur.active !== 1) throw new AccountingError('invalid_currency');

  const lines = parseSaleLines(db, { ...input, paymentMode: 'credit', lines: input.lines } as SaleInput, channel);
  const orderDiscount = input.discount !== undefined && input.discount !== null ? String(input.discount) : '0';
  if (!isValidDec(orderDiscount) || decCmp(orderDiscount, '0') < 0) throw new AccountingError('invalid_amount');
  allocateOrderDiscount(lines, orderDiscount);
  const subtotal = lines.reduce((a, l) => decAdd(a, l.lineTotal), '0' as Dec);
  const discountTotal = decAdd(
    lines.reduce((a, l) => decAdd(a, l.discount), '0' as Dec),
    orderDiscount,
  );
  const total = decSub(subtotal, orderDiscount);
  if (decCmp(total, '0') <= 0) throw new AccountingError('invalid_total');

  return withTransaction((c) => {
    const quoteNo =
      (c.prepare('SELECT COALESCE(MAX(quote_no), 0) AS n FROM quotations WHERE tenant_id = ?').get(
        input.tenantId,
      ) as { n: number }).n + 1;
    const info = c
      .prepare(
        `INSERT INTO quotations
           (tenant_id, quote_no, customer_id, quote_date, valid_until, channel, currency,
            subtotal, discount_total, total, notes, client_ref, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        quoteNo,
        customerId,
        input.date,
        input.validUntil ?? null,
        channel,
        currency,
        subtotal,
        discountTotal,
        total,
        input.notes ?? null,
        input.clientRef ?? null,
        input.createdBy,
      );
    const quoteId = Number(info.lastInsertRowid);
    const ins = c.prepare(
      `INSERT INTO quotation_lines
         (quotation_id, product_id, variant_id, kind, description, condition, quantity, unit_price, discount, line_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const l of lines) {
      ins.run(
        quoteId,
        l.productId,
        l.variantId,
        l.kind,
        l.description,
        l.condition,
        l.quantity,
        l.unitPrice,
        l.discount,
        l.lineTotal,
      );
    }
    return { quoteId, quoteNo, total, status: 'open' };
  });
}

/** Convert an open quotation into a posted sale (atomic: quote flips with the sale). */
export function convertQuotation(
  db: Db,
  input: {
    tenantId: number;
    quoteId: number;
    paymentMode?: 'cash' | 'credit' | 'partial' | 'installment';
    payments?: SalePaymentInput[];
    createdBy: number;
  },
): SaleResult {
  const q = db
    .prepare(
      `SELECT id, quote_no, customer_id, quote_date, channel, currency, discount_total, status, notes
       FROM quotations WHERE id = ? AND tenant_id = ?`,
    )
    .get(input.quoteId, input.tenantId) as (Record<string, unknown> & { id: number }) | undefined;
  if (!q) throw new AccountingError('quote_not_found', 404);
  if (q.status !== 'open') throw new AccountingError('quote_not_open', 409);
  const rows = db
    .prepare(
      `SELECT product_id, variant_id, kind, description, condition, quantity, unit_price, discount, line_total
       FROM quotation_lines WHERE quotation_id = ? ORDER BY id`,
    )
    .all(input.quoteId) as Record<string, unknown>[];
  const lines: SaleLineInput[] = rows.map((r) => ({
    productId: (r.product_id as number | null) ?? undefined,
    variantId: Number(r.variant_id),
    kind: r.kind === 'service' ? ('service' as const) : ('product' as const),
    description: (r.description as string | null) ?? undefined,
    condition: r.condition as 'new' | 'used',
    quantity: Number(r.quantity),
    unitPrice: r.unit_price as Dec,
    discount: r.discount as Dec,
  }));
  // order-level discount stored on the quote: re-apply it on conversion
  const lineDiscounts = rows.reduce((a, r) => decAdd(a, r.discount as Dec), '0' as Dec);
  const orderDiscount = decSub(q.discount_total as Dec, lineDiscounts);

  return withTransaction((c) => {
    // re-check inside the transaction: a concurrent convert must not double-post
    const fresh = c.prepare('SELECT status FROM quotations WHERE id = ?').get(input.quoteId) as {
      status: string;
    };
    if (fresh.status !== 'open') throw new AccountingError('quote_not_open', 409);
    const result = postSale(c, {
      tenantId: input.tenantId,
      customerId: Number(q.customer_id),
      date: q.quote_date as string,
      paymentMode: input.paymentMode ?? 'credit',
      channel: q.channel === 'wholesale' ? 'wholesale' : 'retail',
      currency: q.currency as string,
      discount: orderDiscount,
      lines,
      payments: input.payments ?? [],
      notes: `quote #${q.quote_no}`,
      createdBy: input.createdBy,
    });
    c.prepare(`UPDATE quotations SET status = 'converted' WHERE id = ? AND status = 'open'`).run(input.quoteId);
    return result;
  });
}

export function cancelQuotation(db: Db, tenantId: number, quoteId: number): void {
  const q = db.prepare('SELECT status FROM quotations WHERE id = ? AND tenant_id = ?').get(quoteId, tenantId) as
    | { status: string }
    | undefined;
  if (!q) throw new AccountingError('quote_not_found', 404);
  if (q.status !== 'open') throw new AccountingError('quote_not_open', 409);
  db.prepare(`UPDATE quotations SET status = 'cancelled' WHERE id = ?`).run(quoteId);
}
