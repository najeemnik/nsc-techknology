import { AccountingError, findAccount, getFunctionalCurrency, postJournal } from './accounting.js';
import { withTransaction, type Db } from './db.js';
import { decAdd, decCmp, decMul, decSub, isValidDec, type Dec } from './decimal.js';
import {
  assertIssuableSerials,
  defaultWarehouse,
  issueStock,
  receiveStock,
  restoreSerials,
  sellSerials,
} from './inventory.js';
import { walkInCustomer } from './sales.js';

/**
 * Quick Trading — the rapid inter-store module.
 *
 * One compact document per exchange; posting, stock, and accounting happen
 * automatically in a single transaction. No manual purchase/inventory/sales/
 * accounting steps per transaction.
 *
 * Accounting model (functional currency only — speed over FX):
 *  - shop-owed amounts live in 1170/2170 (party = shop) — never netted;
 *  - customer-owed amounts live in 1100 (party = customer);
 *  - commission income (agent) recognizes only the store's margin (4900);
 *  - custody trades move no value: history only (Example B);
 *  - direct_expenses post Dr 6900 / Cr 1010; contribution = margin − expenses
 *    (stored on the row and in the summary — NOT an account, NOT net profit).
 */

export type TradeType =
  | 'buy_resell'
  | 'credit_buy_resell'
  | 'custody_in'
  | 'custody_return'
  | 'consignment_in'
  | 'commission_sale'
  | 'supply_out'
  | 'supply_return'
  | 'direct_delivery'
  | 'inter_store_exchange'
  | 'settlement';

const TRADE_TYPES: readonly TradeType[] = [
  'buy_resell',
  'credit_buy_resell',
  'custody_in',
  'custody_return',
  'consignment_in',
  'commission_sale',
  'supply_out',
  'supply_return',
  'direct_delivery',
  'inter_store_exchange',
  'settlement',
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface QuickTradeInput {
  tenantId: number;
  tradeType: TradeType;
  shopId: number;
  tradeDate: string;
  productId?: number;
  variantId?: number;
  warehouseId?: number;
  customerId?: number;
  quantity?: number;
  condition?: 'new' | 'used' | 'defective';
  unitCost?: Dec;
  unitPrice?: Dec;
  amountReceived?: Dec;
  amountPaid?: Dec;
  directExpenses?: Dec;
  /** exchange: what we hand out */
  outProductId?: number;
  outVariantId?: number;
  outQuantity?: number;
  outUnitPrice?: Dec;
  outSerials?: string[];
  /** direct_delivery: principal (default) vs agent */
  agent?: boolean;
  serials?: string[];
  clientRef?: string | null;
  notes?: string | null;
  createdBy: number;
}

export interface QuickTradeResult {
  tradeId: number;
  tradeNo: number;
  tradeType: TradeType;
  revenue: Dec;
  cogs: Dec;
  grossMargin: Dec;
  directExpenses: Dec;
  contribution: Dec;
  receivable: Dec;
  payable: Dec;
  settlementStatus: 'open' | 'partial' | 'settled';
  entryId: number | null;
  entryNo: number | null;
  duplicate?: boolean;
}

function getShop(db: Db, tenantId: number, shopId: number): { id: number; code: string; name: string; active: number } {
  const row = db
    .prepare('SELECT id, code, name, active FROM shops WHERE id = ? AND tenant_id = ?')
    .get(shopId, tenantId) as { id: number; code: string; name: string; active: number } | undefined;
  if (!row || row.active !== 1) throw new AccountingError('shop_not_found', 404);
  return row;
}

function decOf(raw: unknown, fallback: Dec = '0'): Dec {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const v = String(raw);
  if (!isValidDec(v)) throw new AccountingError('invalid_amount');
  if (decCmp(v, '0') < 0) throw new AccountingError('invalid_amount');
  return v as Dec;
}

function statusOf(receivable: Dec, payable: Dec, moneyMoved: boolean): 'open' | 'partial' | 'settled' {
  if (decCmp(receivable, '0') <= 0 && decCmp(payable, '0') <= 0) return 'settled';
  return moneyMoved ? 'partial' : 'open';
}

/** Current pending quantity for custody / consignment / supply relationships. */
function pendingFor(
  c: Db,
  tenantId: number,
  shopId: number,
  inType: TradeType,
  outTypes: TradeType[],
  productId: number,
  variantId: number,
  /** current trade row (already inserted) — must not count against itself */
  excludeId: number,
): number {
  const sumFor = (tg: TradeType): number => {
    const row = c
      .prepare(
        `SELECT COALESCE(SUM(quantity), 0) AS q FROM quick_trades
         WHERE tenant_id = ? AND shop_id = ? AND trade_type = ? AND product_id = ? AND variant_id = ?
           AND id <> ?`,
      )
      .get(tenantId, shopId, tg, productId, variantId, excludeId) as { q: number };
    return row.q;
  };
  return sumFor(inType) - outTypes.reduce((a, t) => a + sumFor(t), 0);
}

/** Retire serials leaving to a shop (custody returns). */
function retireSerials(c: Db, tenantId: number, productId: number, serials: string[]): void {
  const res = c
    .prepare(
      `UPDATE serial_numbers SET status = 'retired', active = 0, warehouse_id = NULL, updated_at = datetime('now')
       WHERE tenant_id = ? AND product_id = ? AND active = 1 AND status = 'in_stock'
         AND serial IN (${serials.map(() => '?').join(',')})`,
    )
    .run(tenantId, productId, ...(serials as string[]));
  if (Number(res.changes) !== serials.length) throw new AccountingError('serial_not_in_stock', 409);
}

function assertSerialList(serials: unknown[] | undefined | null): string[] | null {
  if (serials === undefined || serials === null) return null;
  const list = serials.map((s) => String(s));
  if (list.some((s) => !s.trim())) throw new AccountingError('invalid_serials');
  if (new Set(list).size !== list.length) throw new AccountingError('duplicate_serials_in_line');
  return list;
}

export function postQuickTrade(db: Db, input: QuickTradeInput): QuickTradeResult {
  const tenantId = input.tenantId;
  const t = input.tradeType;
  if (!TRADE_TYPES.includes(t)) throw new AccountingError('invalid_trade_type');
  if (!DATE_RE.test(input.tradeDate)) throw new AccountingError('invalid_date');
  if (input.clientRef != null) {
    if (typeof input.clientRef !== 'string' || !input.clientRef.trim() || input.clientRef.length > 100) {
      throw new AccountingError('invalid_client_ref');
    }
    const dup = db
      .prepare('SELECT id FROM quick_trades WHERE tenant_id = ? AND client_ref = ?')
      .get(tenantId, input.clientRef) as { id: number } | undefined;
    if (dup) {
      const row = db.prepare('SELECT trade_no, entry_id FROM quick_trades WHERE id = ?').get(dup.id) as {
        trade_no: number;
        entry_id: number | null;
      };
      const entryNo = row.entry_id
        ? ((db.prepare('SELECT entry_no FROM journal_entries WHERE id = ?').get(row.entry_id) as
            | { entry_no: number }
            | undefined)?.entry_no ?? null)
        : null;
      const stored = db
        .prepare(
          `SELECT revenue, cogs, gross_margin, direct_expenses, contribution, receivable, payable,
                  settlement_status FROM quick_trades WHERE id = ?`,
        )
        .get(dup.id) as Record<string, string>;
      return {
        tradeId: dup.id,
        tradeNo: row.trade_no,
        tradeType: t,
        revenue: stored.revenue as Dec,
        cogs: stored.cogs as Dec,
        grossMargin: stored.gross_margin as Dec,
        directExpenses: stored.direct_expenses as Dec,
        contribution: stored.contribution as Dec,
        receivable: stored.receivable as Dec,
        payable: stored.payable as Dec,
        settlementStatus: stored.settlement_status as 'open' | 'partial' | 'settled',
        entryId: row.entry_id,
        entryNo,
        duplicate: true,
      };
    }
  }
  const shop = getShop(db, tenantId, input.shopId);
  const functional = getFunctionalCurrency(db, tenantId);
  const warehouseId = input.warehouseId ?? defaultWarehouse(db, tenantId).id;
  const condition = input.condition ?? 'new';
  if (condition !== 'new' && condition !== 'used' && condition !== 'defective') {
    throw new AccountingError('invalid_condition');
  }
  const qty = input.quantity ?? 0;
  const outQty = input.outQuantity ?? 0;
  const unitCost = decOf(input.unitCost);
  const unitPrice = decOf(input.unitPrice);
  const received = decOf(input.amountReceived);
  const paid = decOf(input.amountPaid);
  const expenses = decOf(input.directExpenses);
  const outUnitPrice = decOf(input.outUnitPrice);
  const acqTotal = decMul(unitCost, String(qty));
  const saleTotal = decMul(unitPrice, String(qty));
  const outTotal = decMul(outUnitPrice, String(outQty));

  // --- per-type validation (no writes yet) -----------------------------------
  const needsProduct: TradeType[] = [
    'buy_resell',
    'credit_buy_resell',
    'custody_in',
    'custody_return',
    'consignment_in',
    'commission_sale',
    'supply_out',
    'supply_return',
    'direct_delivery',
    'inter_store_exchange',
  ];
  const stockTypes: TradeType[] = [
    'buy_resell',
    'credit_buy_resell',
    'custody_in',
    'custody_return',
    'consignment_in',
    'commission_sale',
    'supply_out',
    'supply_return',
    'inter_store_exchange',
  ];
  const touchesStock = stockTypes.includes(t);

  let product: { id: number; track_serials: number } | undefined;
  if (needsProduct.includes(t)) {
    if (!input.productId) throw new AccountingError('invalid_product');
    product = db
      .prepare('SELECT id, track_serials FROM products WHERE id = ? AND tenant_id = ?')
      .get(Number(input.productId), tenantId) as { id: number; track_serials: number } | undefined;
    if (!product) throw new AccountingError('product_not_found', 404);
    if (!Number.isInteger(qty) || qty <= 0) throw new AccountingError('invalid_quantity');
  }
  let outProduct: { id: number; track_serials: number } | undefined;
  if (t === 'inter_store_exchange') {
    if (!input.outProductId) throw new AccountingError('invalid_product');
    outProduct = db
      .prepare('SELECT id, track_serials FROM products WHERE id = ? AND tenant_id = ?')
      .get(Number(input.outProductId), tenantId) as { id: number; track_serials: number } | undefined;
    if (!outProduct) throw new AccountingError('product_not_found', 404);
    if (!Number.isInteger(outQty) || outQty <= 0) throw new AccountingError('invalid_quantity');
    if (decCmp(outTotal, '0') <= 0) throw new AccountingError('invalid_amount');
    if (decCmp(received, outTotal) > 0) throw new AccountingError('received_exceeds_price');
  }

  const serials = assertSerialList(input.serials);
  if (serials && needsProduct.includes(t) && serials.length !== qty) {
    throw new AccountingError('serial_qty_mismatch', 400);
  }
  if (product && product.track_serials === 1 && touchesStock && (!serials || serials.length === 0)) {
    throw new AccountingError('serials_required', 400);
  }
  const outSerials = assertSerialList(input.outSerials);
  if (t === 'inter_store_exchange' && outProduct && outProduct.track_serials === 1) {
    if (!outSerials || outSerials.length !== outQty) throw new AccountingError('serials_required', 400);
  }

  const revenueSale = t === 'buy_resell' || t === 'credit_buy_resell' || t === 'commission_sale' || t === 'supply_out' || t === 'direct_delivery';
  if (revenueSale && decCmp(saleTotal, '0') <= 0) throw new AccountingError('invalid_amount');
  if ((t === 'buy_resell' || t === 'credit_buy_resell') && decCmp(received, saleTotal) > 0) {
    throw new AccountingError('received_exceeds_price');
  }
  if ((t === 'buy_resell' || t === 'credit_buy_resell') && decCmp(paid, acqTotal) > 0) {
    throw new AccountingError('paid_exceeds_cost');
  }
  if ((t === 'commission_sale' || t === 'direct_delivery') && decCmp(saleTotal, acqTotal) < 0) {
    throw new AccountingError('below_owner_price', 400);
  }
  if (t === 'commission_sale' && decCmp(received, saleTotal) > 0) {
    throw new AccountingError('received_exceeds_price');
  }
  if (t === 'supply_out' && decCmp(received, saleTotal) > 0) {
    throw new AccountingError('received_exceeds_price');
  }
  if (t === 'direct_delivery' && decCmp(received, saleTotal) > 0) {
    throw new AccountingError('received_exceeds_price');
  }
  if (t === 'direct_delivery' && decCmp(paid, acqTotal) > 0) {
    throw new AccountingError('paid_exceeds_cost');
  }
  if (t === 'settlement' && decCmp(received, '0') <= 0 && decCmp(paid, '0') <= 0) {
    throw new AccountingError('invalid_amount');
  }

  // a customer party is needed whenever a customer might owe (or for reporting)
  const needsCustomerParty =
    t === 'buy_resell' ||
    t === 'credit_buy_resell' ||
    t === 'commission_sale' ||
    t === 'direct_delivery';
  let customerId: number | undefined;
  if (input.customerId) {
    const cust = db
      .prepare('SELECT id FROM customers WHERE id = ? AND tenant_id = ?')
      .get(input.customerId, tenantId) as { id: number } | undefined;
    if (!cust) throw new AccountingError('customer_not_found', 404);
    customerId = input.customerId;
  } else if (needsCustomerParty) {
    customerId = walkInCustomer(db, tenantId);
  }

  return withTransaction((c) => {
    const tradeNo =
      (c.prepare('SELECT COALESCE(MAX(trade_no), 0) AS n FROM quick_trades WHERE tenant_id = ?').get(tenantId) as {
        n: number;
      }).n + 1;
    // insert first so stock movements can reference the trade id
    const info = c
      .prepare(
        `INSERT INTO quick_trades
           (tenant_id, trade_no, trade_type, shop_id, product_id, variant_id, warehouse_id, customer_id,
            quantity, condition, unit_cost, unit_price, amount_received, amount_paid, direct_expenses,
            out_product_id, out_variant_id, out_quantity, out_unit_price, out_serials, agent, currency,
            trade_date, client_ref, serials, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        tradeNo,
        t,
        shop.id,
        input.productId ? Number(input.productId) : null,
        Number(input.variantId) || 0,
        touchesStock ? warehouseId : null,
        customerId ?? null,
        qty,
        condition,
        unitCost,
        unitPrice,
        received,
        paid,
        expenses,
        input.outProductId ? Number(input.outProductId) : null,
        Number(input.outVariantId) || 0,
        outQty,
        outUnitPrice,
        outSerials ? JSON.stringify(outSerials) : null,
        input.agent ? 1 : 0,
        functional,
        input.tradeDate,
        input.clientRef ?? null,
        serials ? JSON.stringify(serials) : null,
        input.notes ?? null,
        input.createdBy,
      );
    const tradeId = Number(info.lastInsertRowid);
    const variantId = Number(input.variantId) || 0;

    let revenue: Dec = '0';
    let cogs: Dec = '0';
    let grossMargin: Dec = '0';
    let receivable: Dec = '0';
    let payable: Dec = '0';
    const legs: Parameters<typeof postJournal>[1]['lines'] = [];

    const receiveOwned = (kind: string, unitCost: Dec) => {
      // receiveStock takes the TOTAL value; serial rows keep the per-unit cost
      const totalValue = decMul(unitCost, String(qty));
      if (serials)
        restoreSerials(c, tenantId, product!.id, serials, {
          warehouseId,
          variantId,
          condition,
          ownership: 'owned',
          cost: unitCost,
          source: kind,
          sourceId: tradeId,
        });
      return receiveStock(
        c,
        tenantId,
        { warehouseId, productId: product!.id, variantId, condition, ownership: 'owned' },
        qty,
        {
          date: input.tradeDate,
          kind,
          refType: 'quick_trade',
          refId: tradeId,
          createdBy: input.createdBy,
          valueFunc: totalValue,
        },
      );
    };
    const issueOwned = (kind: string, targetSerials?: string[] | null) => {
      if (targetSerials) assertIssuableSerials(c, tenantId, product!.id, warehouseId, targetSerials);
      const issued = issueStock(
        c,
        tenantId,
        { warehouseId, productId: product!.id, variantId, condition, ownership: 'owned' },
        qty,
        {
          date: input.tradeDate,
          kind,
          refType: 'quick_trade',
          refId: tradeId,
          createdBy: input.createdBy,
          serials: targetSerials ?? undefined,
        },
      );
      if (targetSerials) sellSerials(c, tenantId, product!.id, targetSerials);
      return issued;
    };

    switch (t) {
      case 'buy_resell':
      case 'credit_buy_resell': {
        receiveOwned('trade_buy', unitCost);
        const issued = issueOwned('trade_sell', serials);
        revenue = saleTotal;
        cogs = issued.valueFunc;
        grossMargin = decSub(revenue, cogs);
        receivable = decSub(saleTotal, received);
        payable = decSub(acqTotal, paid);
        // Dr inventory (acquisition) + Dr COGS + Cr revenue
        legs.push(
          { accountId: findAccount(c, tenantId, '1200')!.id, side: 'debit', amount: acqTotal },
          { accountId: findAccount(c, tenantId, '4100')!.id, side: 'credit', amount: saleTotal },
        );
        if (decCmp(cogs, '0') > 0)
          legs.push(
            { accountId: findAccount(c, tenantId, '5100')!.id, side: 'debit', amount: cogs },
            { accountId: findAccount(c, tenantId, '1200')!.id, side: 'credit', amount: cogs },
          );
        if (decCmp(paid, '0') > 0)
          legs.push({ accountId: findAccount(c, tenantId, '1010')!.id, side: 'credit', amount: paid });
        if (decCmp(payable, '0') > 0)
          legs.push({
            accountId: findAccount(c, tenantId, '2170')!.id,
            side: 'credit',
            amount: payable,
            partyType: 'shop',
            partyId: shop.id,
          });
        if (decCmp(received, '0') > 0)
          legs.push({ accountId: findAccount(c, tenantId, '1010')!.id, side: 'debit', amount: received });
        if (decCmp(receivable, '0') > 0)
          legs.push({
            accountId: findAccount(c, tenantId, '1100')!.id,
            side: 'debit',
            amount: receivable,
            partyType: 'customer',
            partyId: customerId!,
          });
        break;
      }
      case 'custody_in': {
        // history only: no revenue, no payable (Example B)
        if (serials)
          restoreSerials(c, tenantId, product!.id, serials, {
            warehouseId,
            variantId,
            condition,
            ownership: 'custody',
            cost: null,
            source: 'trade_custody_in',
            sourceId: tradeId,
          });
        receiveStock(
          c,
          tenantId,
          { warehouseId, productId: product!.id, variantId, condition, ownership: 'custody' },
          qty,
          {
            date: input.tradeDate,
            kind: 'trade_custody_in',
            refType: 'quick_trade',
            refId: tradeId,
            createdBy: input.createdBy,
          },
        );
        break;
      }
      case 'custody_return': {
        const pending = pendingFor(c, tenantId, shop.id, 'custody_in', ['custody_return'], product!.id, variantId, tradeId);
        if (qty > pending) throw new AccountingError('custody_exceeded', 409);
        if (serials) assertIssuableSerials(c, tenantId, product!.id, warehouseId, serials);
        issueStock(
          c,
          tenantId,
          { warehouseId, productId: product!.id, variantId, condition, ownership: 'custody' },
          qty,
          {
            date: input.tradeDate,
            kind: 'trade_custody_out',
            refType: 'quick_trade',
            refId: tradeId,
            createdBy: input.createdBy,
            serials: serials ?? undefined,
          },
        );
        if (serials) retireSerials(c, tenantId, product!.id, serials);
        break;
      }
      case 'consignment_in': {
        if (serials)
          restoreSerials(c, tenantId, product!.id, serials, {
            warehouseId,
            variantId,
            condition,
            ownership: 'consignment',
            cost: null,
            source: 'trade_consign_in',
            sourceId: tradeId,
          });
        receiveStock(
          c,
          tenantId,
          { warehouseId, productId: product!.id, variantId, condition, ownership: 'consignment' },
          qty,
          {
            date: input.tradeDate,
            kind: 'trade_consign_in',
            refType: 'quick_trade',
            refId: tradeId,
            createdBy: input.createdBy,
          },
        );
        break;
      }
      case 'commission_sale': {
        const pending = pendingFor(c, tenantId, shop.id, 'consignment_in', ['commission_sale'], product!.id, variantId, tradeId);
        if (qty > pending) throw new AccountingError('consignment_exceeded', 409);
        if (serials) assertIssuableSerials(c, tenantId, product!.id, warehouseId, serials);
        issueStock(
          c,
          tenantId,
          { warehouseId, productId: product!.id, variantId, condition, ownership: 'consignment' },
          qty,
          {
            date: input.tradeDate,
            kind: 'trade_sell',
            refType: 'quick_trade',
            refId: tradeId,
            createdBy: input.createdBy,
            serials: serials ?? undefined,
          },
        );
        if (serials) sellSerials(c, tenantId, product!.id, serials);
        // principal-vs-agent: only the commission is our revenue (Example C)
        revenue = saleTotal;
        cogs = '0'; // goods belong to the owner
        grossMargin = decSub(saleTotal, acqTotal); // commission earned
        receivable = decSub(saleTotal, received);
        payable = acqTotal; // owner is owed their price
        legs.push({
          accountId: findAccount(c, tenantId, '2170')!.id,
          side: 'credit',
          amount: acqTotal,
          partyType: 'shop',
          partyId: shop.id,
        });
        if (decCmp(grossMargin, '0') > 0)
          legs.push({ accountId: findAccount(c, tenantId, '4900')!.id, side: 'credit', amount: grossMargin });
        if (decCmp(received, '0') > 0)
          legs.push({ accountId: findAccount(c, tenantId, '1010')!.id, side: 'debit', amount: received });
        if (decCmp(receivable, '0') > 0)
          legs.push({
            accountId: findAccount(c, tenantId, '1100')!.id,
            side: 'debit',
            amount: receivable,
            partyType: 'customer',
            partyId: customerId!,
          });
        break;
      }
      case 'supply_out': {
        const issued = issueOwned('trade_supply_out', serials);
        revenue = saleTotal;
        cogs = issued.valueFunc;
        grossMargin = decSub(revenue, cogs);
        receivable = decSub(saleTotal, received);
        legs.push({ accountId: findAccount(c, tenantId, '4100')!.id, side: 'credit', amount: saleTotal });
        if (decCmp(cogs, '0') > 0)
          legs.push(
            { accountId: findAccount(c, tenantId, '5100')!.id, side: 'debit', amount: cogs },
            { accountId: findAccount(c, tenantId, '1200')!.id, side: 'credit', amount: cogs },
          );
        if (decCmp(received, '0') > 0)
          legs.push({ accountId: findAccount(c, tenantId, '1010')!.id, side: 'debit', amount: received });
        if (decCmp(receivable, '0') > 0)
          legs.push({
            accountId: findAccount(c, tenantId, '1170')!.id,
            side: 'debit',
            amount: receivable,
            partyType: 'shop',
            partyId: shop.id,
          });
        break;
      }
      case 'supply_return': {
        const pending = pendingFor(c, tenantId, shop.id, 'supply_out', ['supply_return'], product!.id, variantId, tradeId);
        if (qty > pending) throw new AccountingError('return_exceeds_supplied', 409);
        // weighted-average of prior supply prices → AR reduced at the original sale price
        const origPriceRows = c
          .prepare(
            `SELECT quantity, unit_price FROM quick_trades
             WHERE tenant_id = ? AND shop_id = ? AND trade_type = 'supply_out'
               AND product_id = ? AND variant_id = ?`,
          )
          .all(tenantId, shop.id, product!.id, variantId) as { quantity: number; unit_price: string }[];
        let priceSum: Dec = '0';
        let qtySum = 0;
        for (const r of origPriceRows) {
          priceSum = decAdd(priceSum, decMul(r.unit_price as Dec, String(r.quantity)));
          qtySum += r.quantity;
        }
        const origUnitPrice = qtySum > 0 && qtySum !== 0 ? (Number(priceSum) / qtySum) : Number(unitPrice);
        const origSaleTotal = decMul(String(origUnitPrice) as Dec, String(qty));
        const valueTotal = decMul(unitCost, String(qty));

        if (serials)
          restoreSerials(c, tenantId, product!.id, serials, {
            warehouseId,
            variantId,
            condition,
            ownership: 'owned',
            cost: unitCost,
            source: 'trade_supply_return',
            sourceId: tradeId,
          });
        receiveStock(
          c,
          tenantId,
          { warehouseId, productId: product!.id, variantId, condition, ownership: 'owned' },
          qty,
          {
            date: input.tradeDate,
            kind: 'trade_supply_return',
            refType: 'quick_trade',
            refId: tradeId,
            createdBy: input.createdBy,
            valueFunc: valueTotal,
          },
        );
        revenue = decSub('0', origSaleTotal); // reverses the original supply revenue
        cogs = valueTotal; // goods come back at cost
        // economic effect of the return; margin reports exclude return rows
        grossMargin = decSub(valueTotal, origSaleTotal);
        receivable = '0';
        payable = '0';
        legs.push(
          { accountId: findAccount(c, tenantId, '4100')!.id, side: 'debit', amount: origSaleTotal },
          {
            accountId: findAccount(c, tenantId, '1170')!.id,
            side: 'credit',
            amount: origSaleTotal,
            partyType: 'shop',
            partyId: shop.id,
          },
        );
        if (decCmp(valueTotal, '0') > 0)
          legs.push(
            { accountId: findAccount(c, tenantId, '1200')!.id, side: 'debit', amount: valueTotal },
            { accountId: findAccount(c, tenantId, '5100')!.id, side: 'credit', amount: valueTotal },
          );
        break;
      }
      case 'direct_delivery': {
        if (input.agent) {
          // agent: only the commission is income (Example C pattern)
          revenue = saleTotal;
          grossMargin = decSub(saleTotal, acqTotal);
          receivable = decSub(saleTotal, received);
          payable = decSub(acqTotal, paid);
          legs.push({
            accountId: findAccount(c, tenantId, '2170')!.id,
            side: 'credit',
            amount: acqTotal,
            partyType: 'shop',
            partyId: shop.id,
          });
          if (decCmp(grossMargin, '0') > 0)
            legs.push({ accountId: findAccount(c, tenantId, '4900')!.id, side: 'credit', amount: grossMargin });
        } else {
          // principal: full revenue, goods cost through COGS + supplier payable
          revenue = saleTotal;
          cogs = acqTotal;
          grossMargin = decSub(saleTotal, acqTotal);
          receivable = decSub(saleTotal, received);
          payable = decSub(acqTotal, paid);
          legs.push(
            { accountId: findAccount(c, tenantId, '4100')!.id, side: 'credit', amount: saleTotal },
            { accountId: findAccount(c, tenantId, '5100')!.id, side: 'debit', amount: acqTotal },
            {
              accountId: findAccount(c, tenantId, '2170')!.id,
              side: 'credit',
              amount: acqTotal,
              partyType: 'shop',
              partyId: shop.id,
            },
          );
        }
        if (decCmp(paid, '0') > 0)
          legs.push(
            {
              accountId: findAccount(c, tenantId, '2170')!.id,
              side: 'debit',
              amount: paid,
              partyType: 'shop',
              partyId: shop.id,
            },
            { accountId: findAccount(c, tenantId, '1010')!.id, side: 'credit', amount: paid },
          );
        if (decCmp(received, '0') > 0)
          legs.push({ accountId: findAccount(c, tenantId, '1010')!.id, side: 'debit', amount: received });
        if (decCmp(receivable, '0') > 0)
          legs.push({
            accountId: findAccount(c, tenantId, '1100')!.id,
            side: 'debit',
            amount: receivable,
            partyType: 'customer',
            partyId: customerId ?? walkInCustomer(c, tenantId),
          });
        break;
      }
      case 'inter_store_exchange': {
        // in side — goods we receive (owned, at acquisition cost)
        if (serials)
          restoreSerials(c, tenantId, product!.id, serials, {
            warehouseId,
            variantId,
            condition,
            ownership: 'owned',
            cost: unitCost,
            source: 'trade_exchange_in',
            sourceId: tradeId,
          });
        receiveStock(
          c,
          tenantId,
          { warehouseId, productId: product!.id, variantId, condition, ownership: 'owned' },
          qty,
          {
            date: input.tradeDate,
            kind: 'trade_exchange_in',
            refType: 'quick_trade',
            refId: tradeId,
            createdBy: input.createdBy,
            valueFunc: decMul(unitCost, String(qty)),
          },
        );
        // out side — goods we hand over (our cost leaves, shop owes/owes us the difference)
        const outVariant = Number(input.outVariantId) || 0;
        if (outSerials) assertIssuableSerials(c, tenantId, outProduct!.id, warehouseId, outSerials);
        const outIssued = issueStock(
          c,
          tenantId,
          { warehouseId, productId: outProduct!.id, variantId: outVariant, condition, ownership: 'owned' },
          outQty,
          {
            date: input.tradeDate,
            kind: 'trade_exchange_out',
            refType: 'quick_trade',
            refId: tradeId,
            createdBy: input.createdBy,
            serials: outSerials ?? undefined,
          },
        );
        if (outSerials) sellSerials(c, tenantId, outProduct!.id, outSerials);

        const inAcq = decMul(unitCost, String(qty));
        revenue = outTotal;
        cogs = outIssued.valueFunc;
        grossMargin = decSub(revenue, cogs);
        receivable = decSub(outTotal, received);
        payable = decSub(inAcq, paid);
        legs.push(
          { accountId: findAccount(c, tenantId, '1200')!.id, side: 'debit', amount: inAcq },
          { accountId: findAccount(c, tenantId, '4100')!.id, side: 'credit', amount: outTotal },
        );
        if (decCmp(cogs, '0') > 0)
          legs.push(
            { accountId: findAccount(c, tenantId, '5100')!.id, side: 'debit', amount: cogs },
            { accountId: findAccount(c, tenantId, '1200')!.id, side: 'credit', amount: cogs },
          );
        if (decCmp(paid, '0') > 0)
          legs.push({ accountId: findAccount(c, tenantId, '1010')!.id, side: 'credit', amount: paid });
        if (decCmp(payable, '0') > 0)
          legs.push({
            accountId: findAccount(c, tenantId, '2170')!.id,
            side: 'credit',
            amount: payable,
            partyType: 'shop',
            partyId: shop.id,
          });
        if (decCmp(received, '0') > 0)
          legs.push({ accountId: findAccount(c, tenantId, '1010')!.id, side: 'debit', amount: received });
        if (decCmp(receivable, '0') > 0)
          legs.push({
            accountId: findAccount(c, tenantId, '1170')!.id,
            side: 'debit',
            amount: receivable,
            partyType: 'shop',
            partyId: shop.id,
          });
        break;
      }
      case 'settlement': {
        // authorized mutual settlement — directions recorded separately, never netted
        if (decCmp(paid, '0') > 0)
          legs.push(
            {
              accountId: findAccount(c, tenantId, '2170')!.id,
              side: 'debit',
              amount: paid,
              partyType: 'shop',
              partyId: shop.id,
            },
            { accountId: findAccount(c, tenantId, '1010')!.id, side: 'credit', amount: paid },
          );
        if (decCmp(received, '0') > 0)
          legs.push(
            { accountId: findAccount(c, tenantId, '1010')!.id, side: 'debit', amount: received },
            {
              accountId: findAccount(c, tenantId, '1170')!.id,
              side: 'credit',
              amount: received,
              partyType: 'shop',
              partyId: shop.id,
            },
          );
        break;
      }
    }

    // direct expenses: Dr 6900 / Cr 1010 (any type, same transaction)
    if (decCmp(expenses, '0') > 0) {
      legs.push(
        { accountId: findAccount(c, tenantId, '6900')!.id, side: 'debit', amount: expenses },
        { accountId: findAccount(c, tenantId, '1010')!.id, side: 'credit', amount: expenses },
      );
    }

    let entryId: number | null = null;
    let entryNo: number | null = null;
    if (legs.length > 0) {
      if (legs.length < 2) throw new AccountingError('invalid_journal', 400);
      const created = postJournal(c, {
        tenantId,
        date: input.tradeDate,
        description: `Quick trade #${tradeNo} — ${t}`,
        sourceModule: 'trading',
        sourceRef: String(tradeId),
        createdBy: input.createdBy,
        lines: legs,
      });
      entryId = created.entryId;
      entryNo = created.entryNo;
    }

    const contribution = decSub(grossMargin, expenses);
    const settlementStatus = statusOf(receivable, payable, decCmp(received, '0') > 0 || decCmp(paid, '0') > 0);
    c
      .prepare(
        `UPDATE quick_trades
           SET revenue = ?, cogs = ?, gross_margin = ?, direct_expenses = ?, contribution = ?,
               receivable = ?, payable = ?, settlement_status = ?, entry_id = ?
         WHERE id = ?`,
      )
      .run(revenue, cogs, grossMargin, expenses, contribution, receivable, payable, settlementStatus, entryId, tradeId);

    return {
      tradeId,
      tradeNo,
      tradeType: t,
      revenue,
      cogs,
      grossMargin,
      directExpenses: expenses,
      contribution,
      receivable,
      payable,
      settlementStatus,
      entryId,
      entryNo,
    };
  });
}

/* ------------------------------ Read side ------------------------------ */

export interface TradeRow {
  id: number;
  trade_no: number;
  trade_type: TradeType;
  shop_id: number;
  shop_name: string;
  product_id: number | null;
  product_name: string | null;
  quantity: number;
  unit_cost: string;
  unit_price: string;
  amount_received: string;
  amount_paid: string;
  direct_expenses: string;
  revenue: string;
  cogs: string;
  gross_margin: string;
  contribution: string;
  receivable: string;
  payable: string;
  settlement_status: string;
  trade_date: string;
  entry_id: number | null;
  notes: string | null;
}

export function listQuickTrades(
  db: Db,
  tenantId: number,
  filter: { shopId?: number; type?: TradeType; from?: string; to?: string; limit?: number; offset?: number },
): { items: TradeRow[]; total: number } {
  const where: string[] = ['qt.tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (filter.shopId) {
    where.push('qt.shop_id = ?');
    params.push(filter.shopId);
  }
  if (filter.type) {
    where.push('qt.trade_type = ?');
    params.push(filter.type);
  }
  if (filter.from) {
    where.push('qt.trade_date >= ?');
    params.push(filter.from);
  }
  if (filter.to) {
    where.push('qt.trade_date <= ?');
    params.push(filter.to);
  }
  const whereSql = where.join(' AND ');
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM quick_trades qt WHERE ${whereSql}`).get(...params) as { n: number }
  ).n;
  const rows = db
    .prepare(
      `SELECT qt.id, qt.trade_no, qt.trade_type, qt.shop_id, s.name AS shop_name,
              qt.product_id, p.name AS product_name, qt.quantity, qt.unit_cost, qt.unit_price,
              qt.amount_received, qt.amount_paid, qt.direct_expenses, qt.revenue, qt.cogs,
              qt.gross_margin, qt.contribution, qt.receivable, qt.payable, qt.settlement_status,
              qt.trade_date, qt.entry_id, qt.notes
       FROM quick_trades qt
       JOIN shops s ON s.id = qt.shop_id
       LEFT JOIN products p ON p.id = qt.product_id
       WHERE ${whereSql}
       ORDER BY qt.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, filter.limit ?? 50, filter.offset ?? 0) as unknown as TradeRow[];
  return { items: rows, total };
}

/** Sum posted journal amounts for a shop on one account (exact decimal in JS). */
function shopAccountBalance(
  c: Db,
  tenantId: number,
  accountCode: string,
  shopId: number,
  from?: string,
  to?: string,
): Dec {
  const where: string[] = [
    'je.tenant_id = ?',
    'a.code = ?',
    "je.status = 'posted'",
    'jl.party_type = ?',
    'jl.party_id = ?',
  ];
  const params: (string | number)[] = [tenantId, accountCode, 'shop', shopId];
  if (from) {
    where.push('je.entry_date >= ?');
    params.push(from);
  }
  if (to) {
    where.push('je.entry_date <= ?');
    params.push(to);
  }
  const rows = c
    .prepare(
      `SELECT jl.side, jl.amount_func FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
       WHERE ${where.join(' AND ')}`,
    )
    .all(...params) as { side: string; amount_func: string }[];
  let bal: Dec = '0';
  for (const r of rows) {
    bal = r.side === 'debit' ? decAdd(bal, r.amount_func as Dec) : decSub(bal, r.amount_func as Dec);
  }
  return bal;
}

export interface ShopStatement {
  shop: { id: number; code: string; name: string };
  opening: { receivable: Dec; payable: Dec };
  closing: { receivable: Dec; payable: Dec };
  productsReceived: number;
  productsSupplied: number;
  productsReturned: number;
  pendingCustody: { productId: number; productName: string | null; variantId: number; quantity: number }[];
  settlements: { id: number; tradeNo: number; tradeDate: string; paid: Dec; received: Dec }[];
  tradingMargins: Dec;
  commissionIncome: Dec;
  contribution: Dec;
}

/** Per-shop inter-store statement: flows, pending custody, balances, margins. */
export function shopStatement(
  db: Db,
  tenantId: number,
  shopId: number,
  range: { from?: string; to?: string } = {},
): ShopStatement {
  const shop = getShop(db, tenantId, shopId);
  const where: string[] = ['qt.tenant_id = ?', 'qt.shop_id = ?'];
  const params: (string | number)[] = [tenantId, shopId];
  if (range.from) {
    where.push('qt.trade_date >= ?');
    params.push(range.from);
  }
  if (range.to) {
    where.push('qt.trade_date <= ?');
    params.push(range.to);
  }
  const whereSql = where.join(' AND ');

  const flow = (types: TradeType[], qtyCol = 'quantity') => {
    if (types.length === 0) return 0;
    const rows = db
      .prepare(
        `SELECT COALESCE(SUM(${qtyCol}), 0) AS q FROM quick_trades qt
         WHERE ${whereSql} AND qt.trade_type IN (${types.map(() => '?').join(',')})`,
      )
      .all(...params, ...types) as unknown as { q: number }[];
    return rows[0]?.q ?? 0;
  };

  const productsReceived = flow([
    'buy_resell',
    'credit_buy_resell',
    'custody_in',
    'consignment_in',
    'supply_return',
    'inter_store_exchange',
  ]);
  const productsSupplied = flow(['supply_out']) + flow(['inter_store_exchange'], 'out_quantity');
  const productsReturned = flow(['custody_return']);

  // pending custody is a current snapshot (not date-ranged)
  const pendingRows = db
    .prepare(
      `SELECT qt.product_id, p.name AS product_name, qt.variant_id,
              SUM(CASE WHEN qt.trade_type = 'custody_in' THEN qt.quantity ELSE -qt.quantity END) AS pending
       FROM quick_trades qt
       LEFT JOIN products p ON p.id = qt.product_id
       WHERE qt.tenant_id = ? AND qt.shop_id = ? AND qt.trade_type IN ('custody_in','custody_return')
       GROUP BY qt.product_id, qt.variant_id
       HAVING pending > 0`,
    )
    .all(tenantId, shopId) as { product_id: number; product_name: string | null; variant_id: number; pending: number }[];
  const pendingCustody = pendingRows.map((r) => ({
    productId: r.product_id,
    productName: r.product_name,
    variantId: r.variant_id,
    quantity: r.pending,
  }));

  const settlementRows = db
    .prepare(
      `SELECT id, trade_no, trade_date, amount_paid, amount_received FROM quick_trades qt
       WHERE ${whereSql} AND qt.trade_type = 'settlement' ORDER BY qt.id DESC LIMIT 100`,
    )
    .all(...params) as { id: number; trade_no: number; trade_date: string; amount_paid: string; amount_received: string }[];
  const settlements = settlementRows.map((r) => ({
    id: r.id,
    tradeNo: r.trade_no,
    tradeDate: r.trade_date,
    paid: r.amount_paid as Dec,
    received: r.amount_received as Dec,
  }));

  // exact decimal sums: never SUM() TEXT decimals (SQLite coerces to REAL)
  const sumRows = (col: 'gross_margin' | 'contribution', predicate: string, predParams: (string | number)[] = []): Dec => {
    const rows = db
      .prepare(`SELECT ${col} AS v FROM quick_trades qt WHERE ${whereSql} AND (${predicate})`)
      .all(...params, ...predParams) as unknown as { v: string }[];
    let acc: Dec = '0';
    for (const r of rows) acc = decAdd(acc, r.v as Dec);
    return acc;
  };
  // returns are excluded from margin reporting (their effect shows in contribution)
  const tradingMargins = sumRows(
    'gross_margin',
    `qt.trade_type IN ('buy_resell','credit_buy_resell','supply_out','inter_store_exchange')`,
  );
  const commission = sumRows(
    'gross_margin',
    `qt.trade_type = 'commission_sale' OR (qt.trade_type = 'direct_delivery' AND qt.agent = 1)`,
  );
  const contribution = sumRows('contribution', `qt.trade_type <> 'settlement'`);

  // opening = balance before `from`; closing = balance through `to`
  const fullReceivable = shopAccountBalance(db, tenantId, '1170', shopId);
  const fullPayable = shopAccountBalance(db, tenantId, '2170', shopId);
  const openingReceivable: Dec = range.from
    ? decSub(fullReceivable, shopAccountBalance(db, tenantId, '1170', shopId, range.from, undefined))
    : '0';
  const openingPayable: Dec = range.from
    ? decSub('0', decSub(fullPayable, shopAccountBalance(db, tenantId, '2170', shopId, range.from, undefined)))
    : '0';
  const closingReceivable: Dec = range.to
    ? shopAccountBalance(db, tenantId, '1170', shopId, undefined, range.to)
    : fullReceivable;
  // payable is credit-positive: flip the debit-positive account balance
  const closingPayable: Dec = decSub(
    '0',
    range.to ? shopAccountBalance(db, tenantId, '2170', shopId, undefined, range.to) : fullPayable,
  );

  return {
    shop: { id: shop.id, code: shop.code, name: shop.name },
    opening: { receivable: openingReceivable, payable: openingPayable },
    closing: { receivable: closingReceivable, payable: closingPayable },
    productsReceived,
    productsSupplied,
    productsReturned,
    pendingCustody,
    settlements,
    tradingMargins,
    commissionIncome: commission,
    contribution,
  };
}

export interface TradingSummary {
  revenue: Dec;
  cogs: Dec;
  grossMargin: Dec;
  directExpenses: Dec;
  contribution: Dec;
  commissionIncome: Dec;
  trades: number;
  byType: { tradeType: TradeType; count: number }[];
}

/** Business-level quick-trading summary (contribution is not net profit). */
export function tradingSummary(
  db: Db,
  tenantId: number,
  range: { from?: string; to?: string } = {},
): TradingSummary {
  const where: string[] = ['qt.tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (range.from) {
    where.push('qt.trade_date >= ?');
    params.push(range.from);
  }
  if (range.to) {
    where.push('qt.trade_date <= ?');
    params.push(range.to);
  }
  const whereSql = where.join(' AND ');
  const all = db
    .prepare(
      `SELECT qt.revenue, qt.cogs, qt.direct_expenses, qt.contribution, qt.gross_margin, qt.trade_type, qt.agent
       FROM quick_trades qt WHERE ${whereSql}`,
    )
    .all(...params) as unknown as {
    revenue: string;
    cogs: string;
    direct_expenses: string;
    contribution: string;
    gross_margin: string;
    trade_type: TradeType;
    agent: number;
  }[];
  let revenue: Dec = '0';
  let cogs: Dec = '0';
  let expenses: Dec = '0';
  let contribution: Dec = '0';
  let margins: Dec = '0';
  let commission: Dec = '0';
  let agentRevenue: Dec = '0';
  for (const r of all) {
    revenue = decAdd(revenue, r.revenue as Dec);
    cogs = decAdd(cogs, r.cogs as Dec);
    expenses = decAdd(expenses, r.direct_expenses as Dec);
    contribution = decAdd(contribution, r.contribution as Dec);
    const isAgentRow =
      r.trade_type === 'commission_sale' || (r.trade_type === 'direct_delivery' && r.agent === 1);
    if (isAgentRow) {
      agentRevenue = decAdd(agentRevenue, r.revenue as Dec);
      commission = decAdd(commission, r.gross_margin as Dec);
    } else if (
      r.trade_type === 'buy_resell' ||
      r.trade_type === 'credit_buy_resell' ||
      r.trade_type === 'supply_out' ||
      r.trade_type === 'inter_store_exchange'
    ) {
      margins = decAdd(margins, r.gross_margin as Dec);
    }
  }
  // agent rows recognize only their commission (tracked in commissionIncome) —
  // their sale size must not inflate headline revenue
  const headlineRevenue = decSub(revenue, agentRevenue);
  const byType = db
    .prepare(
      `SELECT qt.trade_type AS tradeType, COUNT(*) AS count FROM quick_trades qt
       WHERE ${whereSql} GROUP BY qt.trade_type ORDER BY qt.trade_type`,
    )
    .all(...params) as unknown as { tradeType: TradeType; count: number }[];

  return {
    revenue: headlineRevenue,
    cogs,
    grossMargin: margins,
    directExpenses: expenses,
    contribution,
    commissionIncome: commission,
    trades: all.length,
    byType,
  };
}
