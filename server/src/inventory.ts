import { getDb, withTransaction, type Db } from './db.js';
import {
  decAdd,
  decCmp,
  decDiv,
  decMul,
  decNeg,
  isValidDec,
  type Dec,
} from './decimal.js';
import { AccountingError, findAccount, postJournal } from './accounting.js';

/** Inventory & warehouse engine: stock levels, FIFO layers, weighted average,
 *  specific identification (serial cost), transfers, adjustments and counts.
 *  Every quantity change writes an immutable stock_movements row; owned-stock
 *  value changes are the caller's responsibility to journal (see postAdjustment). */

export type StockCondition = 'new' | 'used' | 'defective';
export type StockOwnership = 'owned' | 'custody' | 'consignment';
export type ValuationMethod = 'fifo' | 'wavg' | 'specific';

export interface StockKey {
  warehouseId: number;
  productId: number;
  variantId: number;
  condition: StockCondition;
  ownership: StockOwnership;
}

export interface StockRow {
  id: number;
  quantity: number;
  avg_cost: string;
}

const CONDITIONS: string[] = ['new', 'used', 'defective'];
const OWNERSHIPS: string[] = ['owned', 'custody', 'consignment'];

export function assertCondition(v: unknown): StockCondition {
  if (typeof v !== 'string' || !CONDITIONS.includes(v)) throw new AccountingError('invalid_condition');
  return v as StockCondition;
}

export function assertOwnership(v: unknown): StockOwnership {
  if (typeof v !== 'string' || !OWNERSHIPS.includes(v)) throw new AccountingError('invalid_ownership');
  return v as StockOwnership;
}

/* ------------------------------ Defaults ------------------------------ */

/** Category spec schemas (the dynamic-form contract rendered by the UI). */
export const DEFAULT_CATEGORIES: { code: string; name: string; schema: unknown[] }[] = [
  {
    code: 'laptop',
    name: 'Laptop',
    schema: [
      { key: 'cpu', label: 'CPU', type: 'text', required: true },
      { key: 'generation', label: 'Generation', type: 'text', required: true },
      { key: 'ram', label: 'RAM', type: 'text', required: true },
      { key: 'storage', label: 'Storage', type: 'text', required: true },
      { key: 'gpu', label: 'GPU', type: 'text' },
      { key: 'display', label: 'Display', type: 'text' },
      { key: 'battery_health', label: 'Battery Health (%)', type: 'number' },
      { key: 'serial_number', label: 'Serial Number', type: 'text' },
      { key: 'condition', label: 'Condition', type: 'select', options: ['new', 'used'], required: true },
    ],
  },
  {
    code: 'gpu',
    name: 'GPU',
    schema: [
      { key: 'model', label: 'Model', type: 'text', required: true },
      { key: 'vram', label: 'VRAM', type: 'text', required: true },
      { key: 'memory_type', label: 'Memory Type', type: 'text' },
      { key: 'power_requirements', label: 'Power Requirements', type: 'text' },
      { key: 'serial_number', label: 'Serial Number', type: 'text' },
    ],
  },
  {
    code: 'ram',
    name: 'RAM',
    schema: [
      { key: 'capacity', label: 'Capacity', type: 'text', required: true },
      { key: 'ddr_generation', label: 'DDR Generation', type: 'text', required: true },
      { key: 'frequency', label: 'Frequency', type: 'text' },
      { key: 'form_factor', label: 'Form Factor', type: 'text' },
    ],
  },
  {
    code: 'storage',
    name: 'SSD / HDD',
    schema: [
      { key: 'capacity', label: 'Capacity', type: 'text', required: true },
      { key: 'interface', label: 'Interface', type: 'text', required: true },
      { key: 'health', label: 'Health (%)', type: 'number' },
      { key: 'serial_number', label: 'Serial Number', type: 'text' },
    ],
  },
  {
    code: 'cpu',
    name: 'CPU',
    schema: [
      { key: 'generation', label: 'Generation', type: 'text', required: true },
      { key: 'socket', label: 'Socket', type: 'text', required: true },
      { key: 'cores', label: 'Cores', type: 'number', required: true },
      { key: 'threads', label: 'Threads', type: 'number', required: true },
    ],
  },
  {
    code: 'accessories',
    name: 'Accessories',
    schema: [
      { key: 'brand', label: 'Brand', type: 'text' },
      { key: 'model', label: 'Model', type: 'text' },
      { key: 'connection_type', label: 'Connection Type', type: 'text' },
      { key: 'color', label: 'Color', type: 'text' },
    ],
  },
];

/** Idempotent per-tenant defaults: category templates + the default warehouse. */
export function ensureInventoryDefaults(db: Db, tenantId: number): void {
  const hasWarehouse = db.prepare('SELECT 1 AS x FROM warehouses WHERE tenant_id = ? LIMIT 1').get(tenantId);
  if (hasWarehouse) return;
  const userId =
    (db.prepare('SELECT id FROM users WHERE tenant_id = ? ORDER BY id LIMIT 1').get(tenantId) as
      | { id: number }
      | undefined)?.id ?? null;
  withTransaction((c) => {
    const insertCat = c.prepare(
      `INSERT OR IGNORE INTO product_categories (tenant_id, code, name, spec_schema) VALUES (?, ?, ?, ?)`,
    );
    for (const cat of DEFAULT_CATEGORIES) {
      insertCat.run(tenantId, cat.code, cat.name, JSON.stringify(cat.schema));
    }
    c.prepare(
      `INSERT OR IGNORE INTO warehouses (tenant_id, code, name, is_default, created_by)
       VALUES (?, 'WH1', 'Main Warehouse', 1, ?)`,
    ).run(tenantId, userId);
  });
}

export function defaultWarehouse(db: Db, tenantId: number): { id: number; name: string } {
  const row = db
    .prepare(
      `SELECT id, name FROM warehouses WHERE tenant_id = ? AND active = 1
       ORDER BY is_default DESC, id LIMIT 1`,
    )
    .get(tenantId) as { id: number; name: string } | undefined;
  if (!row) throw new AccountingError('warehouse_not_found', 404);
  return row;
}

/* --------------------------- Spec validation --------------------------- */

export interface SpecField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select';
  required?: boolean;
  options?: string[];
}

export function parseSpecSchema(raw: string): SpecField[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (f): f is SpecField =>
        typeof f === 'object' &&
        f !== null &&
        typeof (f as SpecField).key === 'string' &&
        typeof (f as SpecField).label === 'string' &&
        ['text', 'number', 'select'].includes((f as SpecField).type),
    );
  } catch {
    return [];
  }
}

/** Validate a product's spec object against its category's dynamic-form schema.
 *  Returns a map of field → error code, or null when valid. */
export function validateSpec(schema: SpecField[], spec: unknown): Record<string, string> | null {
  if (schema.length === 0) return null; // no contract configured → free-form allowed
  if (spec !== undefined && spec !== null && (typeof spec !== 'object' || Array.isArray(spec))) {
    return { _: 'spec_not_object' };
  }
  const obj = (spec ?? {}) as Record<string, unknown>;
  const errors: Record<string, string> = {};
  for (const f of schema) {
    const v = obj[f.key];
    const missing = v === undefined || v === null || v === '';
    if (missing) {
      if (f.required) errors[f.key] = 'required';
      continue;
    }
    if (f.type === 'number') {
      if (typeof v !== 'string' && typeof v !== 'number') errors[f.key] = 'invalid_number';
      else if (!isValidDec(String(v))) errors[f.key] = 'invalid_number';
    } else if (f.type === 'select') {
      if (typeof v !== 'string' || !(f.options ?? []).includes(v)) errors[f.key] = 'invalid_option';
    } else if (typeof v !== 'string' || v.length > 300) {
      errors[f.key] = 'invalid_text';
    }
  }
  for (const k of Object.keys(obj)) {
    if (!schema.some((f) => f.key === k)) errors[k] = 'unknown_field';
  }
  return Object.keys(errors).length > 0 ? errors : null;
}

/* ------------------------------ Stock core ------------------------------ */

function getLevel(c: Db, tenantId: number, key: StockKey): StockRow | undefined {
  return c
    .prepare(
      `SELECT id, quantity, avg_cost FROM stock_levels
       WHERE tenant_id = ? AND warehouse_id = ? AND product_id = ? AND variant_id = ?
         AND condition = ? AND ownership = ?`,
    )
    .get(tenantId, key.warehouseId, key.productId, key.variantId, key.condition, key.ownership) as
    | StockRow
    | undefined;
}

function upsertQuantity(c: Db, tenantId: number, key: StockKey, nextQuantity: number, avgCost: Dec): void {
  const existing = getLevel(c, tenantId, key);
  if (existing) {
    c.prepare(
      `UPDATE stock_levels SET quantity = ?, avg_cost = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(nextQuantity, avgCost, existing.id);
  } else {
    c.prepare(
      `INSERT INTO stock_levels
         (tenant_id, warehouse_id, product_id, variant_id, condition, ownership, quantity, avg_cost)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      tenantId,
      key.warehouseId,
      key.productId,
      key.variantId,
      key.condition,
      key.ownership,
      nextQuantity,
      avgCost,
    );
  }
}

function valuationMethod(c: Db, tenantId: number, productId: number): ValuationMethod {
  const row = c
    .prepare('SELECT valuation_method FROM products WHERE id = ? AND tenant_id = ?')
    .get(productId, tenantId) as { valuation_method: string } | undefined;
  if (!row) throw new AccountingError('product_not_found', 404);
  return row.valuation_method as ValuationMethod;
}

export interface ReceiveInput {
  date: string;
  kind: string; // purchase | transfer_in | adjustment | count_variance | custody_in | consignment_in
  reason?: string | null;
  refType?: string | null;
  refId?: number | null;
  createdBy: number;
  /** Functional-currency value received (owned only; ignored for custody/consignment). */
  valueFunc?: Dec;
  sourceType?: string;
  sourceId?: number | null;
}

/** Add stock (receipt). Owned goods carry value: FIFO layer + weighted average upkeep. */
export function receiveStock(
  c: Db,
  tenantId: number,
  key: StockKey,
  qty: number,
  input: ReceiveInput,
): { valueFunc: Dec; movementId: number } {
  if (!Number.isInteger(qty) || qty <= 0) throw new AccountingError('invalid_quantity');
  const method = key.ownership === 'owned' ? valuationMethod(c, tenantId, key.productId) : null;
  const value: Dec = key.ownership === 'owned' ? (input.valueFunc ?? '0') : '0';
  if (key.ownership === 'owned' && !isValidDec(value)) throw new AccountingError('invalid_amount');
  if (key.ownership === 'owned' && decCmp(value, '0') < 0) throw new AccountingError('invalid_amount');

  const existing = getLevel(c, tenantId, key);
  const prevQty = existing?.quantity ?? 0;
  const prevAvg = existing?.avg_cost ?? '0';
  let nextAvg = prevAvg;
  if (method === 'wavg' && key.ownership === 'owned') {
    nextAvg = decDiv(decAdd(decMul(String(prevQty), prevAvg), value), String(prevQty + qty));
  }
  upsertQuantity(c, tenantId, key, prevQty + qty, nextAvg);

  if (method === 'fifo' && key.ownership === 'owned') {
    c.prepare(
      `INSERT INTO stock_layers
         (tenant_id, warehouse_id, product_id, variant_id, condition, received_qty, remaining_qty,
          unit_cost, received_date, source_type, source_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      tenantId,
      key.warehouseId,
      key.productId,
      key.variantId,
      key.condition,
      qty,
      qty,
      decDiv(value, String(qty)),
      input.date,
      input.sourceType ?? input.kind,
      input.refId ?? input.sourceId ?? null,
    );
  }
  // specific identification keeps layers too (cost basis fallback when no serials are given)
  if (method === 'specific' && key.ownership === 'owned') {
    c.prepare(
      `INSERT INTO stock_layers
         (tenant_id, warehouse_id, product_id, variant_id, condition, received_qty, remaining_qty,
          unit_cost, received_date, source_type, source_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      tenantId,
      key.warehouseId,
      key.productId,
      key.variantId,
      key.condition,
      qty,
      qty,
      decDiv(value, String(qty)),
      input.date,
      input.sourceType ?? input.kind,
      input.refId ?? input.sourceId ?? null,
    );
  }

  const movementId = insertMovement(
    c,
    tenantId,
    key,
    +qty,
    method && decCmp(value, '0') !== 0 ? decDiv(value, String(qty)) : null,
    value,
    input,
  );
  return { valueFunc: value, movementId };
}

export interface IssueInput {
  date: string;
  kind: string; // transfer_out | adjustment | count_variance | custody_out | consignment_out
  reason?: string | null;
  refType?: string | null;
  refId?: number | null;
  createdBy: number;
  /** Serials consumed (specific identification). */
  serials?: string[];
}

export interface IssueResult {
  valueFunc: Dec;
  unitCost: Dec | null;
  movementId: number;
}

/** Remove stock (issue). Prevents negative stock; values by the product's method. */
export function issueStock(c: Db, tenantId: number, key: StockKey, qty: number, input: IssueInput): IssueResult {
  if (!Number.isInteger(qty) || qty <= 0) throw new AccountingError('invalid_quantity');
  const existing = getLevel(c, tenantId, key);
  const prevQty = existing?.quantity ?? 0;
  if (prevQty < qty) throw new AccountingError('insufficient_stock', 409);

  let value: Dec = '0';
  const method = key.ownership === 'owned' ? valuationMethod(c, tenantId, key.productId) : null;

  if (method === 'wavg') {
    value = decMul(String(qty), existing?.avg_cost ?? '0');
  } else if (method === 'specific' && input.serials && input.serials.length > 0) {
    if (input.serials.length !== qty) throw new AccountingError('serial_qty_mismatch', 400);
    value = serialIssueValue(c, tenantId, key, input.serials);
    consumeLayers(c, tenantId, key, qty); // keep the cost basis coherent
  } else if (method !== null) {
    value = consumeLayers(c, tenantId, key, qty); // fifo / specific fallback
  }
  // custody/consignment (method === null) carries no cost layers: it leaves at
  // value 0 — never routed through consumeLayers, which would409 on the
  // layer-less non-owned bucket even though quantity is available.
  if (key.ownership !== 'owned') value = '0';

  const nextAvg = method === 'wavg' ? existing?.avg_cost ?? '0' : existing?.avg_cost ?? '0';
  upsertQuantity(c, tenantId, key, prevQty - qty, nextAvg);

  const unitCost = qty > 0 ? decDiv(value, String(qty)) : null;
  const movementId = insertMovement(c, tenantId, key, -qty, unitCost, decNeg(value), input);
  return { valueFunc: value, unitCost, movementId };
}

function serialIssueValue(c: Db, tenantId: number, key: StockKey, serials: string[]): Dec {
  let total: Dec = '0';
  for (const s of serials) {
    const row = c
      .prepare(
        `SELECT id, cost, status FROM serial_numbers
         WHERE tenant_id = ? AND serial = ? AND product_id = ? AND active = 1`,
      )
      .get(tenantId, s, key.productId) as { id: number; cost: string; status: string } | undefined;
    if (!row) throw new AccountingError('serial_not_found', 404);
    if (row.status !== 'in_stock') throw new AccountingError('serial_not_in_stock', 409);
    total = decAdd(total, isValidDec(row.cost) ? row.cost : '0');
  }
  return total;
}

/** Decrement FIFO layers oldest-first; returns the exact value issued. */
function consumeLayers(c: Db, tenantId: number, key: StockKey, qty: number): Dec {
  const layers = c
    .prepare(
      `SELECT id, remaining_qty, unit_cost FROM stock_layers
       WHERE tenant_id = ? AND warehouse_id = ? AND product_id = ? AND variant_id = ? AND condition = ?
         AND remaining_qty > 0
       ORDER BY received_date, id`,
    )
    .all(tenantId, key.warehouseId, key.productId, key.variantId, key.condition) as {
    id: number;
    remaining_qty: number;
    unit_cost: string;
  }[];
  let left = qty;
  let value: Dec = '0';
  for (const l of layers) {
    if (left <= 0) break;
    const take = Math.min(left, l.remaining_qty);
    value = decAdd(value, decMul(String(take), l.unit_cost));
    c.prepare('UPDATE stock_layers SET remaining_qty = remaining_qty - ? WHERE id = ?').run(take, l.id);
    left -= take;
  }
  if (left > 0) throw new AccountingError('insufficient_stock', 409);
  return value;
}

function insertMovement(
  c: Db,
  tenantId: number,
  key: StockKey,
  qtyDelta: number,
  unitCost: Dec | null,
  valueDelta: Dec,
    input: {
    date: string;
    kind: string;
    reason?: string | null;
    refType?: string | null;
    refId?: number | null;
    createdBy: number;
  },
): number {
  const info = c
    .prepare(
      `INSERT INTO stock_movements
       (tenant_id, movement_date, warehouse_id, product_id, variant_id, condition, ownership,
        qty_delta, unit_cost, value_delta, kind, reason, ref_type, ref_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      tenantId,
      input.date,
      key.warehouseId,
      key.productId,
      key.variantId,
      key.condition,
      key.ownership,
      qtyDelta,
      unitCost,
      valueDelta,
      input.kind,
      input.reason ?? null,
      input.refType ?? null,
      input.refId ?? null,
      input.createdBy,
    );
  return Number(info.lastInsertRowid);
}

/* ------------------------------ Transfers ------------------------------ */

export interface TransferLine {
  productId: number;
  variantId?: number;
  condition?: StockCondition;
  ownership?: StockOwnership;
  quantity: number;
  serials?: string[];
}

export interface TransferInput {
  tenantId: number;
  date: string;
  fromWarehouseId: number;
  toWarehouseId: number;
  lines: TransferLine[];
  notes?: string | null;
  createdBy: number;
}

/** Move stock between warehouses in one transaction; owned value is conserved exactly. */
export function postTransfer(db: Db, input: TransferInput): { movementIds: number[] } {
  const { tenantId, date, fromWarehouseId, toWarehouseId } = input;
  if (fromWarehouseId === toWarehouseId) throw new AccountingError('same_warehouse');
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new AccountingError('invalid_lines');
  const wh = (id: number) => {
    const row = db
      .prepare('SELECT id, active FROM warehouses WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as { id: number; active: number } | undefined;
    if (!row || row.active !== 1) throw new AccountingError('warehouse_not_found', 404);
    return row;
  };
  wh(fromWarehouseId);
  wh(toWarehouseId);

  return withTransaction((c) => {
    const ids: number[] = [];
    for (const line of input.lines) {
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) throw new AccountingError('invalid_quantity');
      const condition = assertCondition(line.condition ?? 'new');
      const ownership = assertOwnership(line.ownership ?? 'owned');
      const variantId = line.variantId ?? 0;
      const product = c
        .prepare('SELECT id, active, track_serials FROM products WHERE id = ? AND tenant_id = ?')
        .get(line.productId, tenantId) as { id: number; active: number; track_serials: number } | undefined;
      if (!product || product.active !== 1) throw new AccountingError('product_not_found', 404);

      if (
        line.serials !== undefined &&
        (!Array.isArray(line.serials) || line.serials.some((s) => typeof s !== 'string' || !s.trim()))
      ) {
        throw new AccountingError('invalid_serials');
      }
      const serials = Array.isArray(line.serials) && line.serials.length > 0 ? line.serials : null;
      if (serials && serials.length !== line.quantity) throw new AccountingError('serial_qty_mismatch', 400);
      // serialized products must name every unit that moves — otherwise serial rows
      // keep pointing at the source warehouse after the stock has left
      if (product.track_serials === 1 && !serials) throw new AccountingError('serials_required', 400);
      if (serials) {
        if (new Set(serials).size !== serials.length) throw new AccountingError('duplicate_serials_in_line');
        assertIssuableSerials(c, tenantId, line.productId, fromWarehouseId, serials);
      }

      const key = { warehouseId: fromWarehouseId, productId: line.productId, variantId, condition, ownership };
      const issued = issueStock(c, tenantId, key, line.quantity, {
        date,
        kind: 'transfer_out',
        reason: input.notes ?? null,
        refType: 'transfer',
        createdBy: input.createdBy,
        serials: serials ?? undefined,
      });
      const destKey = { ...key, warehouseId: toWarehouseId };
      const received = receiveStock(c, tenantId, destKey, line.quantity, {
        date,
        kind: 'transfer_in',
        reason: input.notes ?? null,
        refType: 'transfer',
        createdBy: input.createdBy,
        valueFunc: issued.valueFunc,
        sourceType: 'transfer_in',
      });
      ids.push(issued.movementId, received.movementId);
      if (serials) {
        const upd = c.prepare(
          `UPDATE serial_numbers SET warehouse_id = ?, updated_at = datetime('now')
           WHERE tenant_id = ? AND product_id = ? AND active = 1
             AND serial IN (${serials.map(() => '?').join(',')})`,
        );
        const info = upd.run(toWarehouseId, tenantId, line.productId, ...serials);
        if (info.changes !== serials.length) throw new AccountingError('serial_not_in_stock', 409);
      }
    }
    return { movementIds: ids };
  });
}

/* ----------------------------- Adjustments ----------------------------- */

export interface AdjustmentLine {
  productId: number;
  variantId?: number;
  condition?: StockCondition;
  ownership?: StockOwnership;
  qtyDelta: number; // signed, ≠ 0
  reason?: string | null;
  serials?: string[];
}

export interface AdjustmentInput {
  tenantId: number;
  warehouseId: number;
  date: string;
  reason: 'damage' | 'writeoff' | 'correction' | 'found' | 'other';
  lines: AdjustmentLine[];
  notes?: string | null;
  createdBy: number;
}

/** Authorized stock adjustment. Owned value decreases post Dr 6900 / Cr 1200,
 *  increases post Dr 1200 / Cr 4900 — always inside the same transaction. */
export function postAdjustment(
  db: Db,
  input: AdjustmentInput,
): { adjustmentId: number; entryId: number | null; entryNo: number | null } {
  const { tenantId, warehouseId, date } = input;
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new AccountingError('invalid_lines');
  const wh = db
    .prepare('SELECT id, active FROM warehouses WHERE id = ? AND tenant_id = ?')
    .get(warehouseId, tenantId) as { id: number; active: number } | undefined;
  if (!wh || wh.active !== 1) throw new AccountingError('warehouse_not_found', 404);

  // Pre-validate lines (products exist, quantities sane) before opening the tx.
  for (const line of input.lines) {
    if (!Number.isInteger(line.qtyDelta) || line.qtyDelta === 0) throw new AccountingError('invalid_quantity');
    const product = db
      .prepare('SELECT id, active, valuation_method, track_serials FROM products WHERE id = ? AND tenant_id = ?')
      .get(line.productId, tenantId) as
      | { id: number; active: number; valuation_method: string; track_serials: number }
      | undefined;
    if (!product || product.active !== 1) throw new AccountingError('product_not_found', 404);
    assertCondition(line.condition ?? 'new');
    assertOwnership(line.ownership ?? 'owned');
    if (
      line.serials !== undefined &&
      (!Array.isArray(line.serials) || line.serials.some((s) => typeof s !== 'string' || !s.trim()))
    ) {
      throw new AccountingError('invalid_serials');
    }
    const serials = Array.isArray(line.serials) && line.serials.length > 0 ? line.serials : null;
    if (serials) {
      if (new Set(serials).size !== serials.length) throw new AccountingError('duplicate_serials_in_line');
      if (serials.length !== Math.abs(line.qtyDelta)) throw new AccountingError('serial_qty_mismatch', 400);
    }
    // serialized products must name every unit that moves — otherwise serials are
    // left in_stock while quantity drops to zero (orphaned serials)
    if (product.track_serials === 1 && !serials) throw new AccountingError('serials_required', 400);
  }

  return withTransaction((c) => {
    const info = c
      .prepare(
        `INSERT INTO stock_adjustments (tenant_id, warehouse_id, adj_date, reason, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(tenantId, warehouseId, date, input.reason, input.notes ?? null, input.createdBy);
    const adjustmentId = Number(info.lastInsertRowid);
    const insertLine = c.prepare(
      `INSERT INTO stock_adjustment_lines
         (adjustment_id, product_id, variant_id, condition, ownership, qty_delta, reason, serials)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let valueDown: Dec = '0';
    let valueUp: Dec = '0';
    for (const line of input.lines) {
      const condition = assertCondition(line.condition ?? 'new');
      const ownership = assertOwnership(line.ownership ?? 'owned');
      const variantId = line.variantId ?? 0;
      insertLine.run(
        adjustmentId,
        line.productId,
        variantId,
        condition,
        ownership,
        line.qtyDelta,
        line.reason ?? input.reason,
        line.serials ? JSON.stringify(line.serials) : null,
      );
      const key = { warehouseId, productId: line.productId, variantId, condition, ownership };
      if (line.serials && line.serials.length > 0) {
        if (line.qtyDelta > 0) assertReceivableSerials(c, tenantId, line.productId, line.serials);
        else assertIssuableSerials(c, tenantId, line.productId, warehouseId, line.serials);
      }
      if (line.qtyDelta > 0) {
        // receipt at the product's current cost basis (found/correction-in)
        const unit = currentUnitCost(c, tenantId, key);
        const value = decMul(String(line.qtyDelta), unit);
        receiveStock(c, tenantId, key, line.qtyDelta, {
          date,
          kind: 'adjustment',
          reason: line.reason ?? input.reason,
          refType: 'adjustment',
          refId: adjustmentId,
          createdBy: input.createdBy,
          valueFunc: ownership === 'owned' ? value : '0',
          sourceType: 'adjustment_in',
          sourceId: adjustmentId,
        });
        if (ownership === 'owned') valueUp = decAdd(valueUp, value);
        markSerials(c, tenantId, line, 'in_stock', {
          warehouseId,
          condition,
          ownership,
          cost: unit,
          adjustmentId,
        });
      } else {
        const qty = Math.abs(line.qtyDelta);
        const issued = issueStock(c, tenantId, key, qty, {
          date,
          kind: 'adjustment',
          reason: line.reason ?? input.reason,
          refType: 'adjustment',
          refId: adjustmentId,
          createdBy: input.createdBy,
          serials: line.serials,
        });
        if (ownership === 'owned') valueDown = decAdd(valueDown, issued.valueFunc);
        markSerials(
          c,
          tenantId,
          { ...line, qtyDelta: qty },
          input.reason === 'damage' || input.reason === 'writeoff' ? 'retired' : 'defective',
          { warehouseId, condition, ownership, adjustmentId },
        );
      }
    }

    // journal the owned-value change (reuse the accounting engine — never a separate engine)
    let entryId: number | null = null;
    let entryNo: number | null = null;
    if (decCmp(valueDown, '0') > 0 || decCmp(valueUp, '0') > 0) {
      const inv = findAccount(c, tenantId, '1200');
      if (!inv) throw new AccountingError('account_not_found', 404);
      const lines = [];
      if (decCmp(valueDown, '0') > 0) {
        const exp = findAccount(c, tenantId, '6900');
        if (!exp) throw new AccountingError('account_not_found', 404);
        lines.push({ accountId: exp.id, side: 'debit' as const, amount: valueDown });
        lines.push({ accountId: inv.id, side: 'credit' as const, amount: valueDown });
      }
      if (decCmp(valueUp, '0') > 0) {
        const income = findAccount(c, tenantId, '4900');
        if (!income) throw new AccountingError('account_not_found', 404);
        lines.push({ accountId: inv.id, side: 'debit' as const, amount: valueUp });
        lines.push({ accountId: income.id, side: 'credit' as const, amount: valueUp });
      }
      if (lines.length >= 2) {
        const created = postJournal(c, {
          tenantId,
          date,
          description: `Stock adjustment (${input.reason})`,
          sourceModule: 'inventory',
          createdBy: input.createdBy,
          lines,
        });
        entryId = created.entryId;
        entryNo = created.entryNo;
        c.prepare('UPDATE stock_adjustments SET entry_id = ? WHERE id = ?').run(entryId, adjustmentId);
      }
    }
    return { adjustmentId, entryId, entryNo };
  });
}

/** Current per-unit cost for a receipt into the given stock key (owned). */
function currentUnitCost(c: Db, tenantId: number, key: StockKey): Dec {
  const method = key.ownership === 'owned' ? valuationMethod(c, tenantId, key.productId) : null;
  if (method === 'wavg') {
    const row = getLevel(c, tenantId, key);
    return row?.avg_cost ?? '0';
  }
  const layer = c
    .prepare(
      `SELECT unit_cost FROM stock_layers
       WHERE tenant_id = ? AND warehouse_id = ? AND product_id = ? AND variant_id = ? AND condition = ?
         AND remaining_qty > 0
       ORDER BY received_date, id LIMIT 1`,
    )
    .get(tenantId, key.warehouseId, key.productId, key.variantId, key.condition) as
    | { unit_cost: string }
    | undefined;
  if (layer) return layer.unit_cost;
  const row = getLevel(c, tenantId, key);
  return row?.avg_cost ?? '0';
}

/** Issue-side guard: a serial being removed must be live, in stock, and at this warehouse. */
/** Assert every serial is live, in stock, of this product, at this warehouse. */
export function assertIssuableSerials(
  c: Db,
  tenantId: number,
  productId: number,
  warehouseId: number,
  serials: string[],
): void {
  for (const s of serials) {
    const row = c
      .prepare(
        `SELECT status, warehouse_id FROM serial_numbers
         WHERE tenant_id = ? AND serial = ? AND product_id = ? AND active = 1`,
      )
      .get(tenantId, s, productId) as { status: string; warehouse_id: number | null } | undefined;
    if (!row) throw new AccountingError('serial_not_found', 404);
    if (row.status !== 'in_stock') throw new AccountingError('serial_not_in_stock', 409);
    if (row.warehouse_id !== warehouseId) throw new AccountingError('serial_wrong_warehouse', 409);
  }
}

/** Receipt-side guard: cannot receive a serial that is already live in stock or registered elsewhere. */
export function assertReceivableSerials(c: Db, tenantId: number, productId: number, serials: string[]): void {
  for (const s of serials) {
    const row = c
      .prepare('SELECT product_id, status FROM serial_numbers WHERE tenant_id = ? AND serial = ? AND active = 1')
      .get(tenantId, s) as { product_id: number; status: string } | undefined;
    if (row && (row.status === 'in_stock' || row.product_id !== productId)) {
      throw new AccountingError('serial_duplicate', 409);
    }
  }
}

/** Sale-side serial bookkeeping: units leave our stock as `sold`. The row stays
 *  active as history, so a warranty return can reactivate it later and the
 *  partial unique index still blocks a second live row. */
export function sellSerials(c: Db, tenantId: number, productId: number, serials: string[]): void {
  if (serials.length === 0) return;
  const res = c
    .prepare(
      `UPDATE serial_numbers SET status = 'sold', warehouse_id = NULL, updated_at = datetime('now')
       WHERE tenant_id = ? AND product_id = ? AND active = 1 AND status = 'in_stock'
         AND serial IN (${serials.map(() => '?').join(',')})`,
    )
    .run(tenantId, productId, ...serials);
  if (Number(res.changes) !== serials.length) throw new AccountingError('serial_not_in_stock', 409);
}

/** Return-side serial bookkeeping: reactivate (or insert) rows back into stock. */
export function restoreSerials(
  c: Db,
  tenantId: number,
  productId: number,
  serials: string[],
  ctx: {
    warehouseId: number;
    variantId?: number;
    condition: StockCondition;
    ownership: StockOwnership;
    cost?: Dec | null;
    source: string;
    sourceId: number;
  },
): void {
  if (serials.length === 0) return;
  assertReceivableSerials(c, tenantId, productId, serials);
  for (const s of serials) {
    const active = c
      .prepare('SELECT id FROM serial_numbers WHERE tenant_id = ? AND serial = ? AND active = 1')
      .get(tenantId, s) as { id: number } | undefined;
    if (active) {
      c.prepare(
        `UPDATE serial_numbers SET status = 'in_stock', warehouse_id = ?, condition = ?, ownership = ?,
           cost = ?, product_id = ?, updated_at = datetime('now')
         WHERE id = ?`,
      ).run(ctx.warehouseId, ctx.condition, ctx.ownership, ctx.cost ?? null, productId, active.id);
    } else {
      c.prepare(
        `INSERT INTO serial_numbers
           (tenant_id, serial, product_id, variant_id, warehouse_id, status, ownership, condition,
            cost, source, source_id, active)
         VALUES (?, ?, ?, ?, ?, 'in_stock', ?, ?, ?, ?, ?, 1)`,
      ).run(
        tenantId,
        s,
        productId,
        ctx.variantId ?? 0,
        ctx.warehouseId,
        ctx.ownership,
        ctx.condition,
        ctx.cost ?? null,
        ctx.source,
        ctx.sourceId,
      );
    }
  }
}

/** Sync serial rows with an adjustment: issues retire the row to inactive history
 *  (so the serial can legitimately re-enter later); receipts reactivate a dormant
 *  row or insert a new one — never a silent no-op. */
function markSerials(
  c: Db,
  tenantId: number,
  line: AdjustmentLine & { qtyDelta: number },
  status: 'in_stock' | 'defective' | 'retired',
  ctx: { warehouseId: number; condition: StockCondition; ownership: StockOwnership; cost?: Dec; adjustmentId: number },
): void {
  if (!line.serials || line.serials.length === 0) return;
  if (status === 'in_stock') {
    for (const s of line.serials) {
      const active = c
        .prepare('SELECT id FROM serial_numbers WHERE tenant_id = ? AND serial = ? AND active = 1')
        .get(tenantId, s) as { id: number } | undefined;
      if (active) {
        // pre-validation allowed this: same product, not currently in stock
        c.prepare(
          `UPDATE serial_numbers SET status = 'in_stock', warehouse_id = ?, condition = ?, ownership = ?, cost = ?,
             updated_at = datetime('now')
           WHERE id = ?`,
        ).run(ctx.warehouseId, ctx.condition, ctx.ownership, ctx.cost ?? null, active.id);
      } else {
        c.prepare(
          `INSERT INTO serial_numbers
             (tenant_id, serial, product_id, variant_id, warehouse_id, status, ownership, condition,
              cost, source, source_id, active)
           VALUES (?, ?, ?, ?, ?, 'in_stock', ?, ?, ?, 'adjustment', ?, 1)`,
        ).run(
          tenantId,
          s,
          line.productId,
          line.variantId ?? 0,
          ctx.warehouseId,
          ctx.ownership,
          ctx.condition,
          ctx.cost ?? null,
          ctx.adjustmentId,
        );
      }
    }
    return;
  }
  const upd = c.prepare(
    `UPDATE serial_numbers SET status = ?, active = 0, updated_at = datetime('now')
     WHERE tenant_id = ? AND product_id = ? AND active = 1 AND status = 'in_stock'
       AND serial IN (${line.serials.map(() => '?').join(',')})`,
  );
  const info = upd.run(status, tenantId, line.productId, ...line.serials);
  if (info.changes !== line.serials.length) throw new AccountingError('serial_not_in_stock', 409);
}

/* ---------------------------- Physical counts ---------------------------- */

export interface CountLine {
  productId: number;
  variantId?: number;
  condition?: StockCondition;
  ownership?: StockOwnership;
  countedQty: number;
  reason?: string | null;
}

export function createCount(
  db: Db,
  input: { tenantId: number; warehouseId: number; date: string; notes?: string | null; lines: CountLine[]; createdBy: number },
): { countId: number; lines: { productId: number; systemQty: number; countedQty: number; variance: number }[] } {
  const { tenantId, warehouseId, date } = input;
  const wh = db
    .prepare('SELECT id FROM warehouses WHERE id = ? AND tenant_id = ?')
    .get(warehouseId, tenantId) as { id: number } | undefined;
  if (!wh) throw new AccountingError('warehouse_not_found', 404);
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new AccountingError('invalid_lines');

  return withTransaction((c) => {
    const info = c
      .prepare(
        `INSERT INTO stock_counts (tenant_id, warehouse_id, count_date, notes, created_by)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(tenantId, warehouseId, date, input.notes ?? null, input.createdBy);
    const countId = Number(info.lastInsertRowid);
    const insert = c.prepare(
      `INSERT INTO stock_count_lines (count_id, product_id, variant_id, condition, ownership, system_qty, counted_qty, variance, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const out: { productId: number; systemQty: number; countedQty: number; variance: number }[] = [];
    for (const line of input.lines) {
      if (!Number.isInteger(line.countedQty) || line.countedQty < 0) throw new AccountingError('invalid_quantity');
      const condition = assertCondition(line.condition ?? 'new');
      const ownership = assertOwnership(line.ownership ?? 'owned');
      const variantId = line.variantId ?? 0;
      const level = getLevel(c, tenantId, { warehouseId, productId: line.productId, variantId, condition, ownership });
      const systemQty = level?.quantity ?? 0;
      const variance = line.countedQty - systemQty;
      // count lines carry no serials — a nonzero variance on a serialized product
      // would move quantity without identifying units; discrepancies must go through
      // /stock/adjustments, which enforce explicit serials
      if (variance !== 0) {
        const prod = c
          .prepare('SELECT track_serials FROM products WHERE id = ? AND tenant_id = ?')
          .get(line.productId, tenantId) as { track_serials: number } | undefined;
        if (prod && prod.track_serials === 1) {
          throw new AccountingError('serial_count_requires_adjustment', 400);
        }
      }
      insert.run(countId, line.productId, variantId, condition, ownership, systemQty, line.countedQty, variance, line.reason ?? null);
      out.push({ productId: line.productId, systemQty, countedQty: line.countedQty, variance });
    }
    return { countId, lines: out };
  });
}

/** Post a physical count: apply variances as adjustments + GL, then lock the count. */
export function postCount(
  db: Db,
  input: { tenantId: number; countId: number; by: number },
): { countId: number; applied: number; entryId: number | null } {
  const { tenantId, countId } = input;
  const count = db
    .prepare('SELECT * FROM stock_counts WHERE id = ? AND tenant_id = ?')
    .get(countId, tenantId) as { id: number; warehouse_id: number; count_date: string; status: string } | undefined;
  if (!count) throw new AccountingError('count_not_found', 404);
  if (count.status !== 'open') throw new AccountingError('count_not_open', 409);
  const lines = db
    .prepare('SELECT * FROM stock_count_lines WHERE count_id = ?')
    .all(countId) as {
    product_id: number;
    variant_id: number;
    condition: string;
    ownership: string;
    variance: number;
    reason: string | null;
  }[];

  return withTransaction((c) => {
    let applied = 0;
    let valueDown: Dec = '0';
    let valueUp: Dec = '0';
    for (const line of lines) {
      if (line.variance === 0) continue;
      // defense in depth: never move serialized quantity without naming units
      const prod = c
        .prepare('SELECT track_serials FROM products WHERE id = ? AND tenant_id = ?')
        .get(line.product_id, tenantId) as { track_serials: number } | undefined;
      if (prod && prod.track_serials === 1) {
        throw new AccountingError('serial_count_requires_adjustment', 409);
      }
      const key = {
        warehouseId: count.warehouse_id,
        productId: line.product_id,
        variantId: line.variant_id,
        condition: line.condition as StockCondition,
        ownership: line.ownership as StockOwnership,
      };
      if (line.variance > 0) {
        const unit = currentUnitCost(c, tenantId, key);
        const value = decMul(String(line.variance), unit);
        receiveStock(c, tenantId, key, line.variance, {
          date: count.count_date,
          kind: 'count_variance',
          reason: line.reason,
          refType: 'count',
          refId: countId,
          createdBy: input.by,
          valueFunc: key.ownership === 'owned' ? value : '0',
          sourceType: 'count',
          sourceId: countId,
        });
        if (key.ownership === 'owned') valueUp = decAdd(valueUp, value);
      } else {
        const qty = Math.abs(line.variance);
        const issued = issueStock(c, tenantId, key, qty, {
          date: count.count_date,
          kind: 'count_variance',
          reason: line.reason,
          refType: 'count',
          refId: countId,
          createdBy: input.by,
        });
        if (key.ownership === 'owned') valueDown = decAdd(valueDown, issued.valueFunc);
      }
      applied++;
    }

    let entryId: number | null = null;
    if (decCmp(valueDown, '0') > 0 || decCmp(valueUp, '0') > 0) {
      const lines2 = [];
      if (decCmp(valueDown, '0') > 0) {
        const exp = findAccount(c, tenantId, '6900');
        const inv = findAccount(c, tenantId, '1200');
        if (!exp || !inv) throw new AccountingError('account_not_found', 404);
        lines2.push({ accountId: exp.id, side: 'debit' as const, amount: valueDown });
        lines2.push({ accountId: inv.id, side: 'credit' as const, amount: valueDown });
      }
      if (decCmp(valueUp, '0') > 0) {
        const inv = findAccount(c, tenantId, '1200');
        const income = findAccount(c, tenantId, '4900');
        if (!inv || !income) throw new AccountingError('account_not_found', 404);
        lines2.push({ accountId: inv.id, side: 'debit' as const, amount: valueUp });
        lines2.push({ accountId: income.id, side: 'credit' as const, amount: valueUp });
      }
      if (lines2.length >= 2) {
        const created = postJournal(c, {
          tenantId,
          date: count.count_date,
          description: 'Physical stock count variance',
          sourceModule: 'inventory',
          createdBy: input.by,
          lines: lines2,
        });
        entryId = created.entryId;
      }
    }
    c.prepare(`UPDATE stock_counts SET status = 'posted', posted_by = ?, posted_at = ? WHERE id = ?`).run(
      input.by,
      new Date().toISOString(),
      countId,
    );
    return { countId, applied, entryId };
  });
}

/* ------------------------------ Valuation ------------------------------ */

export interface ValuationRow {
  warehouseId: number;
  warehouseName: string;
  productId: number;
  productCode: string;
  productName: string;
  variantId: number;
  condition: string;
  ownership: string;
  quantity: number;
  method: string;
  unitCost: Dec;
  value: Dec;
}

/** Inventory valuation: FIFO = open layers, wavg = qty × avg, specific = in-stock serial costs. */
export function valuationReport(
  db: Db,
  tenantId: number,
  opts: { warehouseId?: number; productId?: number } = {},
): { rows: ValuationRow[]; totalValue: Dec; ownedValue: Dec } {
  const filters: string[] = ['s.tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (opts.warehouseId) {
    filters.push('s.warehouse_id = ?');
    params.push(opts.warehouseId);
  }
  if (opts.productId) {
    filters.push('s.product_id = ?');
    params.push(opts.productId);
  }
  const rows = db
    .prepare(
      `SELECT s.*, w.name AS warehouse_name, p.code AS product_code, p.name AS product_name,
              p.valuation_method AS method
       FROM stock_levels s
       JOIN warehouses w ON w.id = s.warehouse_id
       JOIN products p ON p.id = s.product_id
       WHERE ${filters.join(' AND ')}
       ORDER BY w.name, p.code, s.variant_id, s.condition, s.ownership`,
    )
    .all(...(params as never[])) as {
    warehouse_id: number;
    warehouse_name: string;
    product_id: number;
    product_code: string;
    product_name: string;
    variant_id: number;
    condition: string;
    ownership: string;
    quantity: number;
    avg_cost: string;
    method: string;
  }[];

  const out: ValuationRow[] = [];
  let totalValue: Dec = '0';
  let ownedValue: Dec = '0';
  for (const r of rows) {
    if (r.quantity <= 0) continue;
    let unitCost: Dec = '0';
    let value: Dec = '0';
    if (r.ownership === 'owned') {
      if (r.method === 'wavg') {
        unitCost = r.avg_cost;
        value = decMul(String(r.quantity), r.avg_cost);
      } else if (r.method === 'specific') {
        const serialRows = db
          .prepare(
            `SELECT cost FROM serial_numbers
             WHERE tenant_id = ? AND warehouse_id = ? AND product_id = ? AND variant_id = ?
               AND condition = ? AND ownership = 'owned' AND status = 'in_stock' AND active = 1`,
          )
          .all(tenantId, r.warehouse_id, r.product_id, r.variant_id, r.condition) as { cost: string }[];
        for (const sr of serialRows) value = decAdd(value, isValidDec(sr.cost) ? sr.cost : '0');
        unitCost = decDiv(value, String(r.quantity));
      } else {
        const agg = db
          .prepare(
            `SELECT
               COALESCE(GROUP_CONCAT(CASE WHEN remaining_qty > 0 THEN CAST(remaining_qty AS TEXT) || '|' || unit_cost END, ';'), '') AS pairs
             FROM stock_layers
             WHERE tenant_id = ? AND warehouse_id = ? AND product_id = ? AND variant_id = ? AND condition = ?
               AND remaining_qty > 0`,
          )
          .get(tenantId, r.warehouse_id, r.product_id, r.variant_id, r.condition) as { pairs: string };
        for (const pair of agg.pairs.split(';').filter(Boolean)) {
          const [q, u] = pair.split('|');
          value = decAdd(value, decMul(q!, u!));
        }
        unitCost = r.quantity > 0 ? decDiv(value, String(r.quantity)) : '0';
      }
      ownedValue = decAdd(ownedValue, value);
    }
    totalValue = decAdd(totalValue, value);
    out.push({
      warehouseId: r.warehouse_id,
      warehouseName: r.warehouse_name,
      productId: r.product_id,
      productCode: r.product_code,
      productName: r.product_name,
      variantId: r.variant_id,
      condition: r.condition,
      ownership: r.ownership,
      quantity: r.quantity,
      method: r.method,
      unitCost,
      value,
    });
  }
  return { rows: out, totalValue, ownedValue };
}


