import { withTransaction, type Db } from './db.js';
import { registerPurchaseWarranties } from './warranty.js';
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
  assertIssuableSerials,
  defaultWarehouse,
  issueStock,
  receiveStock,
  type StockCondition,
} from './inventory.js';

/** Purchases & supplier-settlement engine.
 *  Posting a purchase atomically updates: inventory (stock + cost layers),
 *  supplier AP (party-tagged journal lines), cash/bank (payment legs) and the
 *  double-entry ledger — all inside ONE transaction that reuses the Phase 3 engine. */

const EXPENSE_ACCOUNT: Record<string, string> = {
  freight: '6500',
  loading: '6500',
  insurance: '6900',
  customs: '6900',
  other: '6900',
};

export interface PurchaseLineInput {
  productId: number;
  variantId?: number;
  /** Exact PO line to receive against (disambiguates duplicate product lines). */
  poLineId?: number;
  description?: string;
  condition?: 'new' | 'used';
  quantity: number;
  unitCost: Dec;
  discount?: Dec;
  warrantyMonths?: number;
  serials?: string[];
}

export interface PurchaseExpenseInput {
  kind: 'freight' | 'customs' | 'loading' | 'insurance' | 'other';
  description?: string;
  amount: Dec;
  /** Eligible acquisition costs are capitalized into inventory (landed cost). */
  eligible?: boolean;
}

export interface PostPurchaseInput {
  tenantId: number;
  supplierId: number;
  warehouseId?: number;
  date: string;
  dueDate?: string;
  invoiceNo?: string;
  poId?: number;
  currency: string;
  lines: PurchaseLineInput[];
  expenses?: PurchaseExpenseInput[];
  paymentMode: 'cash' | 'credit' | 'partial';
  paidNow?: Dec;
  registerId?: number;
  warrantyNotes?: string;
  attachments?: unknown;
  notes?: string | null;
  createdBy: number;
}

export interface PostPurchaseResult {
  purchaseId: number;
  purchaseNo: number;
  receiptId: number;
  entryId: number;
  entryNo: number;
  total: Dec;
  totalFunc: Dec;
  landedTotal: Dec;
  paidFunc: Dec;
  status: 'paid' | 'partial' | 'unpaid';
}

function addMonths(isoDate: string, months: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Post a supplier purchase: goods + expenses + landed-cost allocation + stock
 *  receipt + AP/cash legs + journal, atomically. */
export function postPurchase(db: Db, input: PostPurchaseInput): PostPurchaseResult {
  const { tenantId, supplierId, date, currency, paymentMode } = input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AccountingError('invalid_date');
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new AccountingError('invalid_lines');
  if (paymentMode !== 'cash' && paymentMode !== 'credit' && paymentMode !== 'partial') {
    throw new AccountingError('invalid_payment_mode');
  }
  const supplier = db
    .prepare('SELECT id, active, payment_terms_days FROM suppliers WHERE id = ? AND tenant_id = ?')
    .get(supplierId, tenantId) as { id: number; active: number; payment_terms_days: number } | undefined;
  if (!supplier || supplier.active !== 1) throw new AccountingError('supplier_not_found', 404);
  const warehouseId = input.warehouseId ?? defaultWarehouse(db, tenantId).id;
  const wh = db
    .prepare('SELECT id, active FROM warehouses WHERE id = ? AND tenant_id = ?')
    .get(warehouseId, tenantId) as { id: number; active: number } | undefined;
  if (!wh || wh.active !== 1) throw new AccountingError('warehouse_not_found', 404);
  const cur = db.prepare('SELECT active FROM currencies WHERE code = ?').get(currency) as
    | { active: number }
    | undefined;
  if (!cur || cur.active !== 1) throw new AccountingError('invalid_currency');

  // ---- validate + compute (reads only) ------------------------------------
  let subtotal: Dec = '0';
  let discountTotal: Dec = '0';
  let goodsNet: Dec = '0';
  const lineTotals: Dec[] = [];
  for (const l of input.lines) {
    if (!Number.isInteger(l.quantity) || l.quantity <= 0) throw new AccountingError('invalid_quantity');
    if (!isValidAmount(l.unitCost)) throw new AccountingError('invalid_amount');
    const discount = l.discount ?? '0';
    if (!isValidDec(discount) || decCmp(discount, '0') < 0) throw new AccountingError('invalid_amount');
    if (l.condition !== undefined && l.condition !== 'new' && l.condition !== 'used') {
      throw new AccountingError('invalid_condition');
    }
    const product = db
      .prepare('SELECT id, active, track_serials FROM products WHERE id = ? AND tenant_id = ?')
      .get(l.productId, tenantId) as { id: number; active: number; track_serials: number } | undefined;
    if (!product || product.active !== 1) throw new AccountingError('product_not_found', 404);
    if (l.serials) {
      if (!Array.isArray(l.serials) || l.serials.some((s) => typeof s !== 'string' || !s.trim())) {
        throw new AccountingError('invalid_serials');
      }
      if (new Set(l.serials).size !== l.serials.length) throw new AccountingError('duplicate_serials_in_line');
    }
    // serialized products must record one serial per unit received — otherwise stock
    // grows with no serial rows and later issues can never name the units that left
    if (product.track_serials === 1) {
      if (!l.serials || l.serials.length === 0) throw new AccountingError('serials_required', 400);
      if (l.serials.length !== l.quantity) throw new AccountingError('serial_qty_mismatch', 400);
    }
    const gross = decMul(String(l.quantity), l.unitCost);
    const lineTotal = decSub(gross, discount);
    if (decCmp(lineTotal, '0') <= 0) throw new AccountingError('invalid_amount');
    subtotal = decAdd(subtotal, gross);
    discountTotal = decAdd(discountTotal, discount);
    goodsNet = decAdd(goodsNet, lineTotal);
    lineTotals.push(lineTotal);
  }
  if (decCmp(goodsNet, '0') <= 0) throw new AccountingError('invalid_amount');

  const expenses = input.expenses ?? [];
  let expenseTotal: Dec = '0';
  let eligibleTotal: Dec = '0';
  for (const e of expenses) {
    if (!isValidAmount(e.amount)) throw new AccountingError('invalid_amount');
    if (e.kind !== 'freight' && e.kind !== 'customs' && e.kind !== 'loading' && e.kind !== 'insurance' && e.kind !== 'other') {
      throw new AccountingError('invalid_expense_kind');
    }
    expenseTotal = decAdd(expenseTotal, e.amount);
    if (e.eligible !== false) eligibleTotal = decAdd(eligibleTotal, e.amount);
  }
  const ineligibleTotal = decSub(expenseTotal, eligibleTotal);
  const total = decAdd(goodsNet, expenseTotal);

  // payment validation against the computed total
  let paidNow: Dec = '0';
  if (paymentMode === 'cash') {
    paidNow = input.paidNow ?? total;
    if (decCmp(paidNow, total) !== 0) throw new AccountingError('invalid_paid_now');
  } else if (paymentMode === 'partial') {
    paidNow = input.paidNow ?? '';
    if (!isValidAmount(paidNow) || decCmp(paidNow, total) >= 0) throw new AccountingError('invalid_paid_now');
  }
  if (decCmp(paidNow, '0') > 0) {
    const register = (
      input.registerId
        ? (db
            .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
            .get(input.registerId, tenantId) as { id: number; account_id: number; currency: string } | undefined)
        : (defaultCashRegister(db, tenantId) as { id: number; account_id: number; currency: string })
    );
    if (!register) throw new AccountingError('register_not_found', 404);
    if (register.currency !== currency) throw new AccountingError('currency_mismatch', 409);
  }

  // FX to functional currency
  const functional = getFunctionalCurrency(db, tenantId);
  const rate: Dec = currency === functional ? '1' : (lookupFx(db, tenantId, currency, date) ?? '1');

  // landed-cost allocation (exact; remainder to the last line)
  const shares: Dec[] = input.lines.map(() => '0' as Dec);
  if (decCmp(eligibleTotal, '0') > 0) {
    let allocated: Dec = '0';
    for (let i = 0; i < input.lines.length - 1; i++) {
      const share = decDiv(decMul(eligibleTotal, lineTotals[i]!), goodsNet);
      shares[i] = share;
      allocated = decAdd(allocated, share);
    }
    shares[shares.length - 1] = decSub(eligibleTotal, allocated);
  }

  // per-line functional values (goods + landed share)
  const lineValuesFunc: Dec[] = input.lines.map((_, i) =>
    currency === functional ? decAdd(lineTotals[i]!, shares[i]!) : decMul(decAdd(lineTotals[i]!, shares[i]!), rate),
  );
  const inventoryFunc = lineValuesFunc.reduce((a, v) => decAdd(a, v), '0' as Dec);
  const ineligibleFunc = currency === functional ? ineligibleTotal : decMul(ineligibleTotal, rate);
  const cashFunc = decCmp(paidNow, '0') > 0 ? (currency === functional ? paidNow : decMul(paidNow, rate)) : '0';
  const drTotal = decAdd(inventoryFunc, ineligibleFunc);
  const apAmount = decSub(total, paidNow); // purchase currency still owed
  // AP functional leg derived so the journal balances exactly (rounding absorbed here)
  const apAmountFunc = currency === functional ? apAmount : decSub(drTotal, cashFunc);
  if (decCmp(apAmount, '0') > 0 && decCmp(apAmountFunc, '0') <= 0) throw new AccountingError('invalid_paid_now');
  const totalFunc = currency === functional ? total : decMul(total, rate);

  const dueDate =
    input.dueDate ?? (supplier.payment_terms_days > 0 ? addDays(date, supplier.payment_terms_days) : date);

  const register =
    decCmp(paidNow, '0') > 0
      ? (input.registerId
          ? (db
              .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
              .get(input.registerId, tenantId) as { id: number; account_id: number; currency: string } | undefined)
          : (defaultCashRegister(db, tenantId) as { id: number; account_id: number; currency: string }))
      : null;
  if (decCmp(paidNow, '0') > 0 && !register) throw new AccountingError('register_not_found', 404);

  // ---- the single atomic transaction ---------------------------------------
  return withTransaction((c) => {
    const purchaseNo = (
      c.prepare('SELECT COALESCE(MAX(purchase_no), 0) AS n FROM purchases WHERE tenant_id = ?').get(tenantId) as {
        n: number;
      }
    ).n + 1;
    const receiptNo = (
      c.prepare('SELECT COALESCE(MAX(receipt_no), 0) AS n FROM goods_receipts WHERE tenant_id = ?').get(tenantId) as {
        n: number;
      }
    ).n + 1;

    const receiptInfo = c
      .prepare(
        `INSERT INTO goods_receipts (tenant_id, receipt_no, supplier_id, po_id, receipt_date, warehouse_id, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        receiptNo,
        supplierId,
        input.poId ?? null,
        date,
        warehouseId,
        input.notes ?? null,
        input.createdBy,
      );
    const receiptId = Number(receiptInfo.lastInsertRowid);

    const purchaseInfo = c
      .prepare(
        `INSERT INTO purchases
           (tenant_id, purchase_no, supplier_id, po_id, receipt_id, invoice_no, purchase_date, due_date,
            warehouse_id, currency, fx_rate, subtotal, discount_total, expense_total, landed_total,
            total, total_func, paid_func, payment_mode, paid_now, status, warranty_notes, attachments, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        purchaseNo,
        supplierId,
        input.poId ?? null,
        receiptId,
        input.invoiceNo ?? null,
        date,
        dueDate,
        warehouseId,
        currency,
        rate,
        subtotal,
        discountTotal,
        expenseTotal,
        eligibleTotal,
        total,
        totalFunc,
        '0',
        paymentMode,
        paidNow,
        paymentMode === 'cash' ? 'paid' : paymentMode === 'partial' ? 'partial' : 'unpaid',
        input.warrantyNotes ?? null,
        input.attachments !== undefined && input.attachments !== null ? JSON.stringify(input.attachments) : null,
        input.notes ?? null,
        input.createdBy,
      );
    const purchaseId = Number(purchaseInfo.lastInsertRowid);

    const insertLine = c.prepare(
      `INSERT INTO purchase_lines
         (purchase_id, product_id, variant_id, description, condition, quantity, unit_cost, discount,
          line_total, landed_share, warranty_months, serials)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertExpense = c.prepare(
      `INSERT INTO purchase_expenses (purchase_id, kind, description, amount, eligible)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertSerial = c.prepare(
      `INSERT INTO serial_numbers
         (tenant_id, serial, product_id, variant_id, warehouse_id, status, ownership, condition,
          warranty_until, cost, source, source_id)
       VALUES (?, ?, ?, ?, ?, 'in_stock', 'owned', ?, ?, ?, 'purchase', ?)`,
    );
    const updateProductCost = c.prepare(
      `UPDATE products SET purchase_price = ?, updated_at = datetime('now') WHERE id = ? AND tenant_id = ?`,
    );
    const insertPrice = c.prepare(
      `INSERT INTO supplier_price_history
         (tenant_id, supplier_id, product_id, variant_id, unit_cost, currency, fx_rate, purchase_date, purchase_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (let i = 0; i < input.lines.length; i++) {
      const l = input.lines[i]!;
      const variantId = l.variantId ?? 0;
      const condition: StockCondition = l.condition ?? 'new';
      insertLine.run(
        purchaseId,
        l.productId,
        variantId,
        l.description ?? null,
        condition,
        l.quantity,
        l.unitCost,
        l.discount ?? '0',
        lineTotals[i]!,
        shares[i]!,
        l.warrantyMonths ?? 0,
        l.serials ? JSON.stringify(l.serials) : null,
      );
      // stock receipt (owned, valued at goods + landed share)
      receiveStock(
        c,
        tenantId,
        { warehouseId, productId: l.productId, variantId, condition, ownership: 'owned' },
        l.quantity,
        {
          date,
          kind: 'purchase',
          refType: 'purchase',
          refId: purchaseId,
          createdBy: input.createdBy,
          valueFunc: lineValuesFunc[i]!,
          sourceType: 'purchase',
          sourceId: purchaseId,
        },
      );
      // serial numbers (duplicate active serials are rejected)
      if (l.serials) {
        for (const serial of l.serials) {
          const dup = c
            .prepare('SELECT id FROM serial_numbers WHERE tenant_id = ? AND serial = ? AND active = 1')
            .get(tenantId, serial) as { id: number } | undefined;
          if (dup) throw new AccountingError('serial_duplicate', 409);
          insertSerial.run(
            tenantId,
            serial,
            l.productId,
            variantId,
            warehouseId,
            condition,
            (l.warrantyMonths ?? 0) > 0 ? addMonths(date, l.warrantyMonths!) : null,
            decDiv(lineValuesFunc[i]!, String(l.quantity)),
            purchaseId,
          );
        }
      }
      const unitCostFunc =
        currency === functional ? l.unitCost : decMul(l.unitCost, rate);
      updateProductCost.run(unitCostFunc, l.productId, tenantId);
      insertPrice.run(
        tenantId,
        supplierId,
        l.productId,
        variantId,
        l.unitCost,
        currency,
        currency === functional ? null : rate,
        date,
        purchaseId,
      );
    }
    // manufacturer warranty cards for serials with terms
    registerPurchaseWarranties(
      c,
      tenantId,
      purchaseId,
      date,
      supplierId,
      input.lines.map((l) => ({
        kind: 'product',
        productId: Number(l.productId),
        variantId: l.variantId ?? 0,
        quantity: l.quantity,
        serials: l.serials ?? null,
        warrantyMonths: l.warrantyMonths ?? 0,
      })),
      input.createdBy,
    );

    for (const e of expenses) {
      insertExpense.run(purchaseId, e.kind, e.description ?? null, e.amount, e.eligible === false ? 0 : 1);
    }

    // goods received against a purchase order?
    if (input.poId) {
      const po = c
        .prepare('SELECT id, supplier_id, status FROM purchase_orders WHERE id = ? AND tenant_id = ?')
        .get(input.poId, tenantId) as { id: number; supplier_id: number; status: string } | undefined;
      if (!po) throw new AccountingError('po_not_found', 404);
      if (po.supplier_id !== supplierId) throw new AccountingError('po_supplier_mismatch', 400);
      if (po.status === 'cancelled' || po.status === 'received') throw new AccountingError('po_not_open', 409);
      for (const l of input.lines) {
        const poLine = l.poLineId
          ? (c
              .prepare('SELECT id, quantity, received_qty FROM purchase_order_lines WHERE id = ? AND po_id = ?')
              .get(l.poLineId, input.poId) as { id: number; quantity: number; received_qty: number } | undefined)
          : (c
              .prepare(
                `SELECT id, quantity, received_qty FROM purchase_order_lines
                 WHERE po_id = ? AND product_id = ? AND variant_id = ?`,
              )
              .get(input.poId, l.productId, l.variantId ?? 0) as
              | { id: number; quantity: number; received_qty: number }
              | undefined);
        if (poLine) {
          c.prepare('UPDATE purchase_order_lines SET received_qty = received_qty + ? WHERE id = ?').run(
            l.quantity,
            poLine.id,
          );
        }
      }
      const totals = c
        .prepare(
          `SELECT SUM(quantity) AS ordered, SUM(received_qty) AS received FROM purchase_order_lines WHERE po_id = ?`,
        )
        .get(input.poId) as { ordered: number; received: number };
      const fully = totals.ordered !== null && totals.received >= totals.ordered;
      c.prepare('UPDATE purchase_orders SET status = ?, updated_at = datetime(\'now\') WHERE id = ?').run(
        fully ? 'received' : 'partial',
        input.poId,
      );
    }

    // ---- accounting: Dr inventory + ineligible expense, Cr cash + AP (party) ----
    const inv = findAccount(c, tenantId, '1200');
    if (!inv) throw new AccountingError('account_not_found', 404);
    const journalLines = [];
    if (decCmp(inventoryFunc, '0') > 0) {
      journalLines.push({ accountId: inv.id, side: 'debit' as const, amount: inventoryFunc });
    }
    if (decCmp(ineligibleFunc, '0') > 0) {
      const ineligibleKinds = expenses.filter((e) => e.eligible === false);
      const code = EXPENSE_ACCOUNT[ineligibleKinds[0]?.kind ?? 'other'] ?? '6900';
      const expAcc = findAccount(c, tenantId, code);
      if (!expAcc) throw new AccountingError('account_not_found', 404);
      journalLines.push({ accountId: expAcc.id, side: 'debit' as const, amount: ineligibleFunc });
    }
    if (decCmp(cashFunc, '0') > 0 && register) {
      journalLines.push({
        accountId: register.account_id,
        side: 'credit' as const,
        amount: paidNow,
        currency,
        amountFunc: cashFunc,
      });
    }
    if (decCmp(apAmount, '0') > 0) {
      const ap = findAccount(c, tenantId, '2100');
      if (!ap) throw new AccountingError('account_not_found', 404);
      journalLines.push({
        accountId: ap.id,
        side: 'credit' as const,
        amount: apAmount,
        currency,
        amountFunc: apAmountFunc,
        partyType: 'supplier' as const,
        partyId: supplierId,
      });
    }
    const created = postJournal(c, {
      tenantId,
      date,
      description: `Purchase #${purchaseNo}${input.invoiceNo ? ` (inv ${input.invoiceNo})` : ''}`,
      sourceModule: 'purchase',
      sourceRef: String(purchaseId),
      createdBy: input.createdBy,
      lines: journalLines,
    });
    c.prepare('UPDATE purchases SET entry_id = ?, paid_func = ? WHERE id = ?').run(
      created.entryId,
      cashFunc,
      purchaseId,
    );

    return {
      purchaseId,
      purchaseNo,
      receiptId,
      entryId: created.entryId,
      entryNo: created.entryNo,
      total,
      totalFunc,
      landedTotal: eligibleTotal,
      paidFunc: cashFunc,
      status: paymentMode === 'cash' ? 'paid' : paymentMode === 'partial' ? 'partial' : 'unpaid',
    };
  });
}

/* ------------------------- Supplier payments ------------------------- */

export interface SupplierPaymentInput {
  tenantId: number;
  supplierId: number;
  date: string;
  amount: Dec;
  currency: string;
  kind: 'payment' | 'advance';
  registerId?: number;
  purchaseIds?: number[];
  notes?: string | null;
  createdBy: number;
}

/** Settle AP ('payment') or prepay ('advance'). Payments allocate FIFO across
 *  the supplier's open purchases; advances are applied later via applyAdvance. */
export function postSupplierPayment(
  db: Db,
  input: SupplierPaymentInput,
): { paymentId: number; entryId: number; appliedFunc: Dec } {
  const { tenantId, supplierId, date, amount, currency, kind } = input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AccountingError('invalid_date');
  if (kind !== 'payment' && kind !== 'advance') throw new AccountingError('invalid_payment_kind');
  if (!isValidAmount(amount)) throw new AccountingError('invalid_amount');
  const supplier = db
    .prepare('SELECT id, active FROM suppliers WHERE id = ? AND tenant_id = ?')
    .get(supplierId, tenantId) as { id: number; active: number } | undefined;
  if (!supplier || supplier.active !== 1) throw new AccountingError('supplier_not_found', 404);
  const cur = db.prepare('SELECT active FROM currencies WHERE code = ?').get(currency) as
    | { active: number }
    | undefined;
  if (!cur || cur.active !== 1) throw new AccountingError('invalid_currency');
  const register = input.registerId
    ? (db
        .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
        .get(input.registerId, tenantId) as { id: number; account_id: number; currency: string } | undefined)
    : (defaultCashRegister(db, tenantId) as { id: number; account_id: number; currency: string });
  if (!register) throw new AccountingError('register_not_found', 404);
  if (register.currency !== currency) throw new AccountingError('currency_mismatch', 409);

  const functional = getFunctionalCurrency(db, tenantId);
  const rate: Dec = currency === functional ? '1' : (lookupFx(db, tenantId, currency, date) ?? '1');
  const amountFunc = currency === functional ? amount : decMul(amount, rate);

  return withTransaction((c) => {
    const info = c
      .prepare(
        `INSERT INTO supplier_payments
           (tenant_id, supplier_id, payment_date, amount, currency, kind, register_id, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        supplierId,
        date,
        amount,
        currency,
        kind,
        register.id,
        input.notes ?? null,
        input.createdBy,
      );
    const paymentId = Number(info.lastInsertRowid);

    const journalLines = [];
    if (kind === 'payment') {
      const ap = findAccount(c, tenantId, '2100');
      if (!ap) throw new AccountingError('account_not_found', 404);
      journalLines.push({
        accountId: ap.id,
        side: 'debit' as const,
        amount,
        currency,
        amountFunc,
        partyType: 'supplier' as const,
        partyId: supplierId,
      });
    } else {
      const adv = findAccount(c, tenantId, '1150');
      if (!adv) throw new AccountingError('account_not_found', 404);
      journalLines.push({
        accountId: adv.id,
        side: 'debit' as const,
        amount,
        currency,
        amountFunc,
        partyType: 'supplier' as const,
        partyId: supplierId,
      });
    }
    journalLines.push({
      accountId: register.account_id,
      side: 'credit' as const,
      amount,
      currency,
      amountFunc,
    });
    const created = postJournal(c, {
      tenantId,
      date,
      description: `Supplier ${kind} — ${amount} ${currency}`,
      sourceModule: 'supplier_payment',
      sourceRef: String(paymentId),
      createdBy: input.createdBy,
      lines: journalLines,
    });
    c.prepare('UPDATE supplier_payments SET entry_id = ? WHERE id = ?').run(created.entryId, paymentId);

    let appliedFunc: Dec = '0';
    if (kind === 'payment') {
      appliedFunc = allocateToPurchases(c, {
        tenantId,
        supplierId,
        paymentId,
        remaining: amountFunc,
        purchaseIds: input.purchaseIds,
        createdBy: input.createdBy,
      });
      c.prepare('UPDATE supplier_payments SET applied_amount = ? WHERE id = ?').run(appliedFunc, paymentId);
    }
    return { paymentId, entryId: created.entryId, appliedFunc };
  });
}

interface AllocateInput {
  tenantId: number;
  supplierId: number;
  paymentId: number;
  remaining: Dec;
  purchaseIds?: number[];
  createdBy: number;
}

/** FIFO-allocate a functional amount across the supplier's open purchases. */
function allocateToPurchases(c: Db, input: AllocateInput): Dec {
  const { tenantId, supplierId, paymentId } = input;
  let remaining = input.remaining;
  let candidates: { id: number; purchase_no: number; total_func: string; paid_func: string; currency: string }[];
  if (input.purchaseIds && input.purchaseIds.length > 0) {
    candidates = [];
    for (const id of input.purchaseIds) {
      const row = c
        .prepare(
          `SELECT id, purchase_no, total_func, paid_func, currency FROM purchases
           WHERE id = ? AND tenant_id = ? AND supplier_id = ?`,
        )
        .get(id, tenantId, supplierId) as (typeof candidates)[number] | undefined;
      if (!row) throw new AccountingError('purchase_not_found', 404);
      candidates.push(row);
    }
  } else {
    candidates = c
      .prepare(
        `SELECT id, purchase_no, total_func, paid_func, currency FROM purchases
         WHERE tenant_id = ? AND supplier_id = ? AND status IN ('unpaid','partial')
         ORDER BY purchase_no`,
      )
      .all(tenantId, supplierId) as (typeof candidates)[number][];
  }
  const insert = c.prepare(
    `INSERT INTO supplier_payment_allocations (tenant_id, payment_id, purchase_id, amount)
     VALUES (?, ?, ?, ?)`,
  );
  let applied: Dec = '0';
  for (const p of candidates) {
    if (decCmp(remaining, '0') <= 0) break;
    const balance = decSub(p.total_func, p.paid_func);
    if (decCmp(balance, '0') <= 0) continue;
    const portion = decCmp(remaining, balance) <= 0 ? remaining : balance;
    const newPaid = decAdd(p.paid_func, portion);
    const status = decCmp(newPaid, p.total_func) >= 0 ? 'paid' : 'partial';
    c.prepare('UPDATE purchases SET paid_func = ?, status = ? WHERE id = ?').run(newPaid, status, p.id);
    insert.run(tenantId, paymentId, p.id, portion);
    applied = decAdd(applied, portion);
    remaining = decSub(remaining, portion);
  }
  return applied;
}

/* --------------------------- Advance application --------------------------- */

/** Apply an advance payment to the supplier's open purchases:
 *  Dr AP / Cr Supplier Advances, per purchase, atomically. */
export function applyAdvance(
  db: Db,
  input: {
    tenantId: number;
    supplierId: number;
    advancePaymentId: number;
    purchaseIds?: number[];
    createdBy: number;
  },
): { appliedFunc: Dec; entryId: number; allocations: number } {
  const { tenantId, supplierId, advancePaymentId } = input;
  const payment = db
    .prepare(
      `SELECT * FROM supplier_payments WHERE id = ? AND tenant_id = ? AND supplier_id = ?`,
    )
    .get(advancePaymentId, tenantId, supplierId) as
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
  const rate: Dec = payment.currency === functional ? '1' : (lookupFx(db, tenantId, payment.currency, payment.payment_date) ?? '1');
  const advanceFunc = payment.currency === functional ? payment.amount : decMul(payment.amount, rate);
  const remaining = decSub(advanceFunc, payment.applied_amount);
  if (decCmp(remaining, '0') <= 0) throw new AccountingError('advance_fully_applied', 409);

  return withTransaction((c) => {
    // resolve target purchases first (same FIFO rules)
    let candidates: { id: number; purchase_no: number; total_func: string; paid_func: string; currency: string }[];
    if (input.purchaseIds && input.purchaseIds.length > 0) {
      candidates = [];
      for (const id of input.purchaseIds) {
        const row = c
          .prepare(
            `SELECT id, purchase_no, total_func, paid_func, currency FROM purchases
             WHERE id = ? AND tenant_id = ? AND supplier_id = ?`,
          )
          .get(id, tenantId, supplierId) as (typeof candidates)[number] | undefined;
        if (!row) throw new AccountingError('purchase_not_found', 404);
        candidates.push(row);
      }
    } else {
      candidates = c
        .prepare(
          `SELECT id, purchase_no, total_func, paid_func, currency FROM purchases
           WHERE tenant_id = ? AND supplier_id = ? AND status IN ('unpaid','partial')
           ORDER BY purchase_no`,
        )
        .all(tenantId, supplierId) as (typeof candidates)[number][];
    }

    const purchaseRate = (pCurrency: string): Dec =>
      pCurrency === functional ? '1' : (lookupFx(c, tenantId, pCurrency, payment.payment_date) ?? '1');

    const journalLines = [];
    const allocations: { purchaseId: number; portion: Dec; currency: string; rate: Dec }[] = [];
    let totalApplied: Dec = '0';
    let left = remaining;
    for (const p of candidates) {
      if (decCmp(left, '0') <= 0) break;
      const balance = decSub(p.total_func, p.paid_func);
      if (decCmp(balance, '0') <= 0) continue;
      const portion = decCmp(left, balance) <= 0 ? left : balance;
      const pRate = purchaseRate(p.currency);
      const portionCcy = pRate === '1' ? portion : decDiv(portion, pRate);
      const ap = findAccount(c, tenantId, '2100');
      if (!ap) throw new AccountingError('account_not_found', 404);
      journalLines.push({
        accountId: ap.id,
        side: 'debit' as const,
        amount: portionCcy,
        currency: p.currency,
        amountFunc: portion,
        partyType: 'supplier' as const,
        partyId: supplierId,
      });
      allocations.push({ purchaseId: p.id, portion, currency: p.currency, rate: pRate });
      totalApplied = decAdd(totalApplied, portion);
      left = decSub(left, portion);
    }
    if (allocations.length === 0) throw new AccountingError('no_open_purchases', 409);

    const adv = findAccount(c, tenantId, '1150');
    if (!adv) throw new AccountingError('account_not_found', 404);
    const advRate = rate;
    const advPortionCcy = advRate === '1' ? totalApplied : decDiv(totalApplied, advRate);
    journalLines.push({
      accountId: adv.id,
      side: 'credit' as const,
      amount: advPortionCcy,
      currency: payment.currency,
      amountFunc: totalApplied,
    });
    const created = postJournal(c, {
      tenantId,
      date: payment.payment_date,
      description: `Advance applied to purchases`,
      sourceModule: 'supplier_advance',
      sourceRef: String(payment.id),
      createdBy: input.createdBy,
      lines: journalLines,
    });

    const insertAlloc = c.prepare(
      `INSERT INTO supplier_payment_allocations (tenant_id, payment_id, purchase_id, amount)
       VALUES (?, ?, ?, ?)`,
    );
    for (const a of allocations) {
      insertAlloc.run(tenantId, payment.id, a.purchaseId, a.portion);
      const row = c
        .prepare('SELECT total_func, paid_func FROM purchases WHERE id = ?')
        .get(a.purchaseId) as { total_func: string; paid_func: string };
      const newPaid = decAdd(row.paid_func, a.portion);
      const status = decCmp(newPaid, row.total_func) >= 0 ? 'paid' : 'partial';
      c.prepare('UPDATE purchases SET paid_func = ?, status = ? WHERE id = ?').run(newPaid, status, a.purchaseId);
    }
    const newApplied = decAdd(payment.applied_amount, totalApplied);
    c.prepare('UPDATE supplier_payments SET applied_amount = ? WHERE id = ?').run(newApplied, payment.id);

    return { appliedFunc: totalApplied, entryId: created.entryId, allocations: allocations.length };
  });
}

/* ------------------------- Purchase returns (debit notes) ------------------------- */

export interface PurchaseReturnInput {
  tenantId: number;
  supplierId: number;
  purchaseId?: number | null;
  warehouseId?: number;
  date: string;
  reason: string;
  settlement: 'ap' | 'cash';
  registerId?: number;
  lines: {
    purchaseLineId?: number;
    productId: number;
    variantId?: number;
    quantity: number;
    condition?: 'new' | 'used';
    serials?: string[];
  }[];
  clientRef?: string | null;
  notes?: string | null;
  createdBy: number;
}

/** Return goods to a supplier: issues stock out (at carrying value) and either
 *  debits AP (debit note) or takes a cash refund — one atomic document.
 *  Guards: cumulative quantity per referenced purchase line, serial discipline,
 *  idempotent client refs. */
export function postPurchaseReturn(
  db: Db,
  input: PurchaseReturnInput,
): { returnId: number; returnNo: number; total: Dec; entryId: number | null; entryNo: number | null; duplicate?: boolean } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new AccountingError('invalid_date');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 200) {
    throw new AccountingError('invalid_reason');
  }
  if (input.settlement !== 'ap' && input.settlement !== 'cash') throw new AccountingError('invalid_settlement');
  if (input.clientRef != null) {
    if (typeof input.clientRef !== 'string' || !input.clientRef.trim() || input.clientRef.length > 100) {
      throw new AccountingError('invalid_client_ref');
    }
    const dup = db
      .prepare('SELECT id FROM purchase_returns WHERE tenant_id = ? AND client_ref = ?')
      .get(input.tenantId, input.clientRef) as { id: number } | undefined;
    if (dup) {
      const r = db
        .prepare('SELECT return_no, total, entry_id FROM purchase_returns WHERE id = ? AND tenant_id = ?')
        .get(dup.id, input.tenantId) as { return_no: number; total: string; entry_id: number | null };
      const entryNo = r.entry_id
        ? ((db.prepare('SELECT entry_no FROM journal_entries WHERE id = ?').get(r.entry_id) as
            | { entry_no: number }
            | undefined)?.entry_no ?? null)
        : null;
      return { returnId: dup.id, returnNo: r.return_no, total: r.total as Dec, entryId: r.entry_id, entryNo, duplicate: true };
    }
  }
  const supplier = db
    .prepare('SELECT id, active FROM suppliers WHERE id = ? AND tenant_id = ?')
    .get(input.supplierId, input.tenantId) as { id: number; active: number } | undefined;
  if (!supplier || supplier.active !== 1) throw new AccountingError('supplier_not_found', 404);
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new AccountingError('invalid_lines');

  const warehouseId = input.warehouseId ?? defaultWarehouse(db, input.tenantId).id;
  const wh = db
    .prepare('SELECT id, active FROM warehouses WHERE id = ? AND tenant_id = ?')
    .get(warehouseId, input.tenantId) as { id: number; active: number } | undefined;
  if (!wh || wh.active !== 1) throw new AccountingError('warehouse_not_found', 404);

  let purchase: { id: number; supplier_id: number } | undefined;
  if (input.purchaseId) {
    purchase = db
      .prepare('SELECT id, supplier_id FROM purchases WHERE id = ? AND tenant_id = ?')
      .get(input.purchaseId, input.tenantId) as { id: number; supplier_id: number } | undefined;
    if (!purchase) throw new AccountingError('purchase_not_found', 404);
    if (purchase.supplier_id !== input.supplierId) throw new AccountingError('invalid_purchase', 400);
  }

  // validate every line (quantities, serials, cumulative caps) before writing
  interface ValidatedLine {
    purchaseLineId: number | null;
    productId: number;
    variantId: number;
    condition: StockCondition;
    quantity: number;
    serials: string[] | null;
  }
  const validated: ValidatedLine[] = [];
  for (const raw of input.lines) {
    const productId = Number(raw.productId);
    if (!Number.isInteger(productId)) throw new AccountingError('invalid_product');
    const product = db
      .prepare('SELECT id, active, track_serials FROM products WHERE id = ? AND tenant_id = ?')
      .get(productId, input.tenantId) as { id: number; active: number; track_serials: number } | undefined;
    if (!product || product.active !== 1) throw new AccountingError('product_not_found', 404);
    if (!Number.isInteger(raw.quantity) || raw.quantity <= 0) throw new AccountingError('invalid_quantity');
    const condition = raw.condition ?? 'new';
    if (condition !== 'new' && condition !== 'used') throw new AccountingError('invalid_condition');
    const serials = raw.serials ? (raw.serials as unknown[]).map((s) => String(s)) : null;
    if (serials) {
      if (serials.some((s) => typeof s !== 'string' || !s.trim())) throw new AccountingError('invalid_serials');
      if (new Set(serials).size !== serials.length) throw new AccountingError('duplicate_serials_in_line');
      if (serials.length !== raw.quantity) throw new AccountingError('serial_qty_mismatch', 400);
    }
    if (product.track_serials === 1 && (!serials || serials.length === 0)) {
      throw new AccountingError('serials_required', 400);
    }

    // resolve + cap against the referenced purchase line
    let purchaseLineId: number | null = null;
    if (purchase) {
      let pl: { id: number; quantity: number } | undefined;
      if (raw.purchaseLineId) {
        pl = db
          .prepare('SELECT id, quantity FROM purchase_lines WHERE id = ? AND purchase_id = ?')
          .get(Number(raw.purchaseLineId), purchase.id) as { id: number; quantity: number } | undefined;
        if (!pl) throw new AccountingError('invalid_line');
      } else {
        pl = db
          .prepare(
            'SELECT id, quantity FROM purchase_lines WHERE purchase_id = ? AND product_id = ? AND variant_id = ? ORDER BY id LIMIT 1',
          )
          .get(purchase.id, productId, Number(raw.variantId) || 0) as { id: number; quantity: number } | undefined;
        if (!pl) throw new AccountingError('invalid_line');
      }
      const already = db
        .prepare(`SELECT COALESCE(SUM(quantity), 0) AS q FROM purchase_return_lines WHERE purchase_line_id = ?`)
        .get(pl.id) as { q: number };
      if (already.q + raw.quantity > pl.quantity) {
        throw new AccountingError('return_exceeds_purchased', 409);
      }
      purchaseLineId = pl.id;
    }
    validated.push({
      purchaseLineId,
      productId,
      variantId: Number(raw.variantId) || 0,
      condition,
      quantity: raw.quantity,
      serials,
    });
  }

  return withTransaction((c) => {
    let refundReg: { id: number; account_id: number; currency: string } | null = null;
    if (input.settlement === 'cash') {
      const functional = getFunctionalCurrency(c, input.tenantId);
      refundReg =
        (input.registerId
          ? (c
              .prepare('SELECT id, account_id, currency FROM registers WHERE id = ? AND tenant_id = ?')
              .get(input.registerId, input.tenantId) as
              | { id: number; account_id: number; currency: string }
              | undefined)
          : (defaultCashRegister(c, input.tenantId) as { id: number; account_id: number; currency: string } | undefined)) ??
        null;
      if (!refundReg) throw new AccountingError('register_not_found', 404);
      if (refundReg.currency !== functional) throw new AccountingError('currency_mismatch', 409);
    }

    const returnNo =
      (c.prepare('SELECT COALESCE(MAX(return_no), 0) AS n FROM purchase_returns WHERE tenant_id = ?').get(
        input.tenantId,
      ) as { n: number }).n + 1;
    const info = c
      .prepare(
        `INSERT INTO purchase_returns
           (tenant_id, return_no, supplier_id, purchase_id, warehouse_id, return_date, reason,
            settlement, currency, notes, client_ref, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        returnNo,
        input.supplierId,
        purchase ? purchase.id : null,
        warehouseId,
        input.date,
        input.reason.trim(),
        input.settlement,
        getFunctionalCurrency(c, input.tenantId),
        input.notes ?? null,
        input.clientRef ?? null,
        input.createdBy,
      );
    const returnId = Number(info.lastInsertRowid);

    const insLine = c.prepare(
      `INSERT INTO purchase_return_lines
         (return_id, purchase_line_id, product_id, variant_id, condition, quantity, unit_cost, line_total, serials)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let total: Dec = '0';
    for (const l of validated) {
      if (l.serials) assertIssuableSerials(c, input.tenantId, l.productId, warehouseId, l.serials);
      const issued = issueStock(
        c,
        input.tenantId,
        { warehouseId, productId: l.productId, variantId: l.variantId, condition: l.condition, ownership: 'owned' },
        l.quantity,
        {
          date: input.date,
          kind: 'purchase_return',
          refType: 'purchase_return',
          refId: returnId,
          createdBy: input.createdBy,
          serials: l.serials ?? undefined,
        },
      );
      // serials leave for the supplier: retire to inactive history
      if (l.serials) {
        const res = c
          .prepare(
            `UPDATE serial_numbers SET status = 'retired', active = 0, warehouse_id = NULL, updated_at = datetime('now')
             WHERE tenant_id = ? AND product_id = ? AND active = 1 AND status = 'in_stock'
               AND serial IN (${l.serials.map(() => '?').join(',')})`,
          )
          .run(input.tenantId, l.productId, ...(l.serials as string[]));
        if (Number(res.changes) !== l.serials.length) throw new AccountingError('serial_not_in_stock', 409);
      }
      const unitCost = decDiv(issued.valueFunc, String(l.quantity));
      insLine.run(
        returnId,
        l.purchaseLineId,
        l.productId,
        l.variantId,
        l.condition,
        l.quantity,
        unitCost,
        issued.valueFunc,
        l.serials ? JSON.stringify(l.serials) : null,
      );
      total = decAdd(total, issued.valueFunc);
    }

    let entryId: number | null = null;
    let entryNo: number | null = null;
    if (decCmp(total, '0') > 0) {
      const ap = findAccount(c, input.tenantId, '2100');
      const inv = findAccount(c, input.tenantId, '1200');
      if (!ap || !inv) throw new AccountingError('account_not_found', 404);
      const legs: Parameters<typeof postJournal>[1]['lines'] = [
        input.settlement === 'cash' && refundReg
          ? { accountId: refundReg.account_id, side: 'debit', amount: total }
          : {
              accountId: ap.id,
              side: 'debit',
              amount: total,
              partyType: 'supplier',
              partyId: input.supplierId,
            },
        { accountId: inv.id, side: 'credit', amount: total },
      ];
      const created = postJournal(c, {
        tenantId: input.tenantId,
        date: input.date,
        description: `Purchase return #${returnNo}`,
        sourceModule: 'purchases',
        sourceRef: String(returnId),
        createdBy: input.createdBy,
        lines: legs,
      });
      entryId = created.entryId;
      entryNo = created.entryNo;
      c.prepare('UPDATE purchase_returns SET entry_id = ?, total = ? WHERE id = ?').run(entryId, total, returnId);
    } else {
      c.prepare('UPDATE purchase_returns SET total = ? WHERE id = ?').run(total, returnId);
    }

    return { returnId, returnNo, total, entryId, entryNo };
  });
}
