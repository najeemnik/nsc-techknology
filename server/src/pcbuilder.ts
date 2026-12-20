import { withTransaction, type Db } from './db.js';
import { decAdd, decCmp, decMul, decSub, isValidAmount, type Dec } from './decimal.js';
import { AccountingError } from './accounting.js';
import { postSale, type SaleResult } from './sales.js';

/**
 * PC Builder engine — configurable quotations over existing inventory.
 *
 *  - acquisition cost = Σ qty × products.purchase_price (non-service items)
 *  - sell subtotal    = Σ qty × unit_price (all items, assembly included)
 *  - assembly cost    = Σ service-slot items (assembly services)
 *  - total sell       = subtotal − discount; gross margin = total − acquisition
 *  - compatibility    = rules over products.spec JSON (cpu↔motherboard socket,
 *                       motherboard↔case form factor, psu wattage vs component TDP).
 *                       Complete + matching → 'verified'; incomplete data →
 *                       'unverified' with machine-readable warnings; a complete
 *                       CONFLICT blocks approval (400 incompatible_components).
 *  - approved quotes convert to a real sale through the regular postSale engine.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLOTS = [
  'cpu',
  'motherboard',
  'gpu',
  'ram',
  'storage',
  'psu',
  'case',
  'cooling',
  'accessory',
  'service',
] as const;

interface BuildItemInput {
  slot: string;
  productId?: number | null;
  description?: string | null;
  quantity: number;
  unitPrice?: string;
}

interface Totals {
  acquisitionCost: Dec;
  sellSubtotal: Dec;
  discount: Dec;
  assemblyCost: Dec;
  totalSell: Dec;
  grossMargin: Dec;
}

function validAmount(v: unknown, field: string): Dec {
  const s = String(v ?? '');
  if (!isValidAmount(s) || decCmp(s as Dec, '0') < 0) throw new AccountingError(`invalid_${field}`);
  return s as Dec;
}

function getBuild(db: Db, tenantId: number, id: number) {
  const row = db
    .prepare('SELECT * FROM pc_builds WHERE id = ? AND tenant_id = ?')
    .get(id, tenantId) as ({ id: number } & Record<string, unknown>) | undefined;
  if (!row) throw new AccountingError('build_not_found', 404);
  return row;
}

function loadItems(db: Db, tenantId: number, buildId: number): Record<string, unknown>[] {
  return db
    .prepare('SELECT * FROM pc_build_items WHERE tenant_id = ? AND build_id = ? ORDER BY id')
    .all(tenantId, buildId) as unknown as Record<string, unknown>[];
}

/* ------------------------------ Compatibility ----------------------------- */

interface SpecCheck {
  warnings: { rule: string; detail: string }[];
  conflict: string | null;
}

function specOf(db: Db, tenantId: number, productId: number): Record<string, unknown> | null {
  const row = db
    .prepare('SELECT spec FROM products WHERE id = ? AND tenant_id = ?')
    .get(productId, tenantId) as { spec: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.spec || '{}') as Record<string, unknown>;
  } catch {
    return null;
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null;
}

/**
 * Verified-when-complete compatibility. Returns conflicts (block) and warnings
 * (incomplete data → unverified display state).
 */
function checkCompatibility(
  db: Db,
  tenantId: number,
  items: { slot: string; productId: number | null }[],
): SpecCheck {
  const warnings: { rule: string; detail: string }[] = [];
  let conflict: string | null = null;
  const pick = (slot: string) => items.find((i) => i.slot === slot && i.productId != null);

  const cpuItem = pick('cpu');
  const mbItem = pick('motherboard');
  const gpuItem = pick('gpu');
  const psuItem = pick('psu');
  const caseItem = pick('case');

  // 1. CPU socket ↔ motherboard socket
  if (cpuItem && mbItem) {
    const cpu = specOf(db, tenantId, cpuItem.productId!) ?? {};
    const mb = specOf(db, tenantId, mbItem.productId!) ?? {};
    const cpuSocket = str(cpu.socket);
    const mbSocket = str(mb.socket);
    if (cpuSocket && mbSocket) {
      if (cpuSocket !== mbSocket) {
        conflict ??= `cpu_socket:${cpuSocket} != motherboard_socket:${mbSocket}`;
      }
    } else {
      warnings.push({ rule: 'cpu_socket', detail: 'CPU or motherboard socket specification missing' });
    }
  }

  // 2. Motherboard form factor ↔ case support
  if (mbItem && caseItem) {
    const mb = specOf(db, tenantId, mbItem.productId!) ?? {};
    const cs = specOf(db, tenantId, caseItem.productId!) ?? {};
    const mbFf = str(mb.form_factor);
    const caseFfs = Array.isArray(cs.form_factors)
      ? (cs.form_factors as unknown[]).map((f) => str(f)).filter(Boolean)
      : str(cs.form_factor)
        ? [str(cs.form_factor)]
        : [];
    if (mbFf && caseFfs.length > 0) {
      if (!caseFfs.includes(mbFf)) {
        conflict ??= `motherboard_form_factor:${mbFf} not supported by case`;
      }
    } else {
      warnings.push({ rule: 'form_factor', detail: 'Motherboard or case form-factor specification missing' });
    }
  }

  // 3. PSU wattage vs CPU+GPU TDP headroom (×1.3)
  if (psuItem && (cpuItem || gpuItem)) {
    const psu = specOf(db, tenantId, psuItem.productId!) ?? {};
    const cpu = cpuItem ? (specOf(db, tenantId, cpuItem.productId!) ?? {}) : {};
    const gpu = gpuItem ? (specOf(db, tenantId, gpuItem.productId!) ?? {}) : {};
    const wattage = Number(psu.wattage);
    const tdp = Number(cpu.tdp ?? 0) + Number(gpu.tdp ?? 0);
    const hasWattage = Number.isFinite(wattage) && wattage > 0;
    const hasTdp = tdp > 0 && (cpuItem ? Number.isFinite(Number(cpu.tdp)) && Number(cpu.tdp) > 0 : true) &&
      (gpuItem ? Number.isFinite(Number(gpu.tdp)) && Number(gpu.tdp) > 0 : true);
    if (hasWattage && hasTdp) {
      if (wattage < Math.ceil(tdp * 1.3)) {
        conflict ??= `psu_wattage:${wattage} < required ${Math.ceil(tdp * 1.3)}`;
      }
    } else {
      warnings.push({ rule: 'psu_wattage', detail: 'PSU wattage or component TDP specification missing' });
    }
  }

  return { warnings, conflict };
}

/* --------------------------------- Totals --------------------------------- */

function computeTotals(
  db: Db,
  tenantId: number,
  items: BuildItemInput[],
  discount: Dec,
): Totals & { resolved: { slot: string; productId: number | null; description: string | null; quantity: number; unitPrice: Dec; unitCost: Dec }[] } {
  if (items.length === 0 || items.length > 60) throw new AccountingError('invalid_lines');
  let acquisitionCost: Dec = '0';
  let sellSubtotal: Dec = '0';
  let assemblyCost: Dec = '0';
  const resolved: {
    slot: string;
    productId: number | null;
    description: string | null;
    quantity: number;
    unitPrice: Dec;
    unitCost: Dec;
  }[] = [];
  for (const raw of items) {
    if (!SLOTS.includes(raw.slot as (typeof SLOTS)[number])) {
      throw new AccountingError('invalid_slot');
    }
    if (!Number.isInteger(raw.quantity) || raw.quantity <= 0) {
      throw new AccountingError('invalid_quantity');
    }
    const slot = raw.slot;
    if (slot === 'service') {
      const description = typeof raw.description === 'string' ? raw.description.trim() : '';
      if (!description) throw new AccountingError('description_required');
      const unitPrice = raw.unitPrice !== undefined && raw.unitPrice !== ''
        ? validAmount(raw.unitPrice, 'amount')
        : '0';
      const lineSell = decMul(unitPrice, String(raw.quantity));
      sellSubtotal = decAdd(sellSubtotal, lineSell);
      assemblyCost = decAdd(assemblyCost, lineSell);
      resolved.push({ slot, productId: null, description, quantity: raw.quantity, unitPrice, unitCost: '0' });
      continue;
    }
    const productId = Number(raw.productId);
    if (!Number.isInteger(productId)) throw new AccountingError('invalid_product');
    const product = db
      .prepare(
        'SELECT id, active, purchase_price, retail_price, wholesale_price FROM products WHERE id = ? AND tenant_id = ?',
      )
      .get(productId, tenantId) as
      | { id: number; active: number; purchase_price: string; retail_price: string | null; wholesale_price: string | null }
      | undefined;
    if (!product || product.active !== 1) throw new AccountingError('product_not_found', 404);
    const unitPrice =
      raw.unitPrice !== undefined && raw.unitPrice !== ''
        ? validAmount(raw.unitPrice, 'amount')
        : (((product.retail_price ?? '0') as Dec));
    const unitCost = (product.purchase_price ?? '0') as Dec;
    const lineSell = decMul(unitPrice, String(raw.quantity));
    sellSubtotal = decAdd(sellSubtotal, lineSell);
    acquisitionCost = decAdd(acquisitionCost, decMul(unitCost, String(raw.quantity)));
    resolved.push({ slot, productId, description: null, quantity: raw.quantity, unitPrice, unitCost });
  }
  if (decCmp(discount, '0') > 0 && decCmp(discount, sellSubtotal) > 0) {
    throw new AccountingError('discount_exceeds_subtotal', 400);
  }
  const totalSell = decSub(sellSubtotal, discount);
  const grossMargin = decSub(totalSell, acquisitionCost);
  return { acquisitionCost, sellSubtotal, discount, assemblyCost, totalSell, grossMargin, resolved };
}

/* --------------------------------- Create --------------------------------- */

export function createBuild(
  db: Db,
  input: {
    tenantId: number;
    name: string;
    customerId?: number | null;
    items: BuildItemInput[];
    discount?: string;
    notes?: string | null;
    clientRef?: string | null;
    createdBy: number;
  },
): Record<string, unknown> {
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 120) throw new AccountingError('invalid_name');
  const discount = input.discount !== undefined && input.discount !== '' ? validAmount(input.discount, 'amount') : '0';
  if (input.customerId != null) {
    const customer = db
      .prepare('SELECT id FROM customers WHERE id = ? AND tenant_id = ? AND active = 1')
      .get(input.customerId, input.tenantId) as { id: number } | undefined;
    if (!customer) throw new AccountingError('customer_not_found', 404);
  }
  if (input.clientRef) {
    const dup = db
      .prepare('SELECT id FROM pc_builds WHERE tenant_id = ? AND client_ref = ?')
      .get(input.tenantId, input.clientRef) as { id: number } | undefined;
    if (dup) return loadBuild(db, input.tenantId, dup.id, true);
  }
  const totals = computeTotals(db, input.tenantId, input.items ?? [], discount);
  const compat = checkCompatibility(db, input.tenantId, totals.resolved);

  return withTransaction((c) => {
    const buildNo = (
      c.prepare('SELECT COALESCE(MAX(build_no), 0) AS n FROM pc_builds WHERE tenant_id = ?').get(
        input.tenantId,
      ) as { n: number }
    ).n + 1;
    const info = c
      .prepare(
        `INSERT INTO pc_builds
           (tenant_id, build_no, name, customer_id, status, compatibility, warnings,
            acquisition_cost, sell_subtotal, discount, assembly_cost, total_sell, gross_margin,
            client_ref, notes, created_by)
         VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        buildNo,
        name,
        input.customerId ?? null,
        compat.conflict || compat.warnings.length > 0 ? 'unverified' : 'verified',
        JSON.stringify(compat.conflict ? [...compat.warnings, { rule: 'conflict', detail: compat.conflict }] : compat.warnings),
        totals.acquisitionCost,
        totals.sellSubtotal,
        totals.discount,
        totals.assemblyCost,
        totals.totalSell,
        totals.grossMargin,
        input.clientRef ?? null,
        input.notes ?? null,
        input.createdBy,
      );
    const buildId = Number(info.lastInsertRowid);
    insertItems(c, input.tenantId, buildId, totals.resolved);
    return loadBuild(c, input.tenantId, buildId, true);
  });
}

function insertItems(
  c: Db,
  tenantId: number,
  buildId: number,
  items: { slot: string; productId: number | null; description: string | null; quantity: number; unitPrice: Dec; unitCost: Dec }[],
): void {
  const ins = c.prepare(
    `INSERT INTO pc_build_items (tenant_id, build_id, slot, product_id, description, quantity, unit_price, unit_cost)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const it of items) {
    ins.run(tenantId, buildId, it.slot, it.productId, it.description, it.quantity, it.unitPrice, it.unitCost);
  }
}

/* ---------------------------------- Update -------------------------------- */

export function updateBuild(
  db: Db,
  input: {
    tenantId: number;
    buildId: number;
    name?: string;
    customerId?: number | null;
    items?: BuildItemInput[];
    discount?: string;
    notes?: string | null;
    createdBy: number;
  },
): Record<string, unknown> {
  return withTransaction((c) => {
    const build = getBuild(c, input.tenantId, input.buildId);
    if (build.status !== 'draft') throw new AccountingError('build_not_draft', 409);
    const name = input.name !== undefined ? String(input.name).trim() : (build.name as string);
    if (!name || name.length > 120) throw new AccountingError('invalid_name');
    const discount =
      input.discount !== undefined && input.discount !== ''
        ? validAmount(input.discount, 'amount')
        : (build.discount as Dec);
    const items =
      input.items ??
      loadItems(c, input.tenantId, input.buildId).map((r) => ({
        slot: r.slot as string,
        productId: r.product_id as number | null,
        description: r.description as string | null,
        quantity: Number(r.quantity),
        unitPrice: r.unit_price as string,
      }));
    const totals = computeTotals(c, input.tenantId, items, discount);
    const compat = checkCompatibility(c, input.tenantId, totals.resolved);
    c.prepare('DELETE FROM pc_build_items WHERE tenant_id = ? AND build_id = ?').run(
      input.tenantId,
      input.buildId,
    );
    insertItems(c, input.tenantId, input.buildId, totals.resolved);
    c.prepare(
      `UPDATE pc_builds SET name = ?, customer_id = ?, compatibility = ?, warnings = ?,
         acquisition_cost = ?, sell_subtotal = ?, discount = ?, assembly_cost = ?,
         total_sell = ?, gross_margin = ?, notes = ?, updated_at = datetime('now')
       WHERE id = ? AND tenant_id = ?`,
    ).run(
      name,
      input.customerId !== undefined ? input.customerId : (build.customer_id as number | null),
      compat.conflict || compat.warnings.length > 0 ? 'unverified' : 'verified',
      JSON.stringify(compat.conflict ? [...compat.warnings, { rule: 'conflict', detail: compat.conflict }] : compat.warnings),
      totals.acquisitionCost,
      totals.sellSubtotal,
      totals.discount,
      totals.assemblyCost,
      totals.totalSell,
      totals.grossMargin,
      input.notes !== undefined ? input.notes : (build.notes as string | null),
      input.buildId,
      input.tenantId,
    );
    return loadBuild(c, input.tenantId, input.buildId, true);
  });
}

/* --------------------------------- Approve -------------------------------- */

export function approveBuild(
  db: Db,
  input: { tenantId: number; buildId: number; createdBy: number },
): Record<string, unknown> {
  const build = getBuild(db, input.tenantId, input.buildId);
  if (build.status !== 'draft') throw new AccountingError('build_not_draft', 409);
  const items = loadItems(db, input.tenantId, input.buildId);
  const compat = checkCompatibility(
    db,
    input.tenantId,
    items.map((r) => ({ slot: r.slot as string, productId: r.product_id as number | null })),
  );
  if (compat.conflict) throw new AccountingError('incompatible_components', 409);
  db.prepare(
    `UPDATE pc_builds SET status = 'approved', compatibility = ?, warnings = ?, updated_at = datetime('now')
      WHERE id = ? AND tenant_id = ?`,
  ).run(compat.warnings.length > 0 ? 'unverified' : 'verified', JSON.stringify(compat.warnings), input.buildId, input.tenantId);
  return loadBuild(db, input.tenantId, input.buildId, true);
}

/* --------------------------------- Convert -------------------------------- */

export function convertBuild(
  db: Db,
  input: {
    tenantId: number;
    buildId: number;
    date: string;
    paymentMode: 'cash' | 'credit' | 'partial' | 'installment';
    customerId?: number | null;
    channel?: 'retail' | 'wholesale';
    createdBy: number;
  },
): { build: Record<string, unknown>; sale: SaleResult } {
  if (!DATE_RE.test(input.date)) throw new AccountingError('invalid_date');
  const build = getBuild(db, input.tenantId, input.buildId);
  if (build.status !== 'approved') throw new AccountingError('build_not_approved', 409);
  const customerId = input.customerId ?? (build.customer_id != null ? Number(build.customer_id) : undefined);
  const items = loadItems(db, input.tenantId, input.buildId);
  if (items.length === 0) throw new AccountingError('invalid_lines');

  const sale = postSale(db, {
    tenantId: input.tenantId,
    customerId,
    date: input.date,
    paymentMode: input.paymentMode,
    channel: input.channel ?? 'retail',
    discount: build.discount as Dec,
    lines: items.map((r) => ({
      ...(r.product_id != null ? { productId: Number(r.product_id) } : {}),
      kind: r.product_id != null ? ('product' as const) : ('service' as const),
      description: r.description != null ? (r.description as string) : undefined,
      quantity: Number(r.quantity),
      unitPrice: r.unit_price as Dec,
    })),
    notes: `PC build #${build.build_no} — ${build.name}`,
    createdBy: input.createdBy,
  });

  db.prepare(
    `UPDATE pc_builds SET status = 'converted', sale_id = ?, updated_at = datetime('now')
      WHERE id = ? AND tenant_id = ?`,
  ).run(sale.saleId, input.buildId, input.tenantId);
  return { build: loadBuild(db, input.tenantId, input.buildId, true), sale };
}

export function cancelBuild(
  db: Db,
  input: { tenantId: number; buildId: number },
): Record<string, unknown> {
  const build = getBuild(db, input.tenantId, input.buildId);
  if (build.status !== 'draft' && build.status !== 'approved') {
    throw new AccountingError('build_not_cancellable', 409);
  }
  db.prepare(`UPDATE pc_builds SET status = 'cancelled', updated_at = datetime('now') WHERE id = ? AND tenant_id = ?`).run(
    input.buildId,
    input.tenantId,
  );
  return loadBuild(db, input.tenantId, input.buildId, true);
}

/* --------------------------------- Queries -------------------------------- */

export function loadBuild(db: Db, tenantId: number, id: number, withItems: boolean): Record<string, unknown> {
  const build = getBuild(db, tenantId, id);
  let warnings: unknown = [];
  try {
    warnings = JSON.parse(String(build.warnings ?? '[]'));
  } catch {
    warnings = [];
  }
  const base: Record<string, unknown> = {
    id: Number(build.id),
    buildNo: Number(build.build_no),
    name: build.name as string,
    customerId: build.customer_id != null ? Number(build.customer_id) : null,
    status: build.status as string,
    compatibility: build.compatibility as string,
    warnings,
    acquisitionCost: build.acquisition_cost as string,
    sellSubtotal: build.sell_subtotal as string,
    discount: build.discount as string,
    assemblyCost: build.assembly_cost as string,
    totalSell: build.total_sell as string,
    grossMargin: build.gross_margin as string,
    saleId: build.sale_id != null ? Number(build.sale_id) : null,
    clientRef: (build.client_ref as string | null) ?? null,
    notes: (build.notes as string | null) ?? null,
    createdAt: build.created_at as string,
  };
  if (withItems) {
    base.items = loadItems(db, tenantId, id).map((r) => ({
      id: Number(r.id),
      slot: r.slot as string,
      productId: r.product_id != null ? Number(r.product_id) : null,
      description: (r.description as string | null) ?? null,
      quantity: Number(r.quantity),
      unitPrice: r.unit_price as string,
      unitCost: r.unit_cost as string,
    }));
  }
  return base;
}

export function listBuilds(db: Db, tenantId: number, status?: string): Record<string, unknown>[] {
  const rows = status
    ? (db
        .prepare('SELECT * FROM pc_builds WHERE tenant_id = ? AND status = ? ORDER BY id DESC LIMIT 200')
        .all(tenantId, status) as unknown as Record<string, unknown>[])
    : (db
        .prepare('SELECT * FROM pc_builds WHERE tenant_id = ? ORDER BY id DESC LIMIT 200')
        .all(tenantId) as unknown as Record<string, unknown>[]);
  return rows.map((r) => loadBuild(db, tenantId, Number(r.id), false));
}
