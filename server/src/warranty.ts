import { withTransaction, type Db } from './db.js';
import { decCmp, type Dec } from './decimal.js';
import { AccountingError, findAccount, postJournal } from './accounting.js';
import { assertIssuableSerials, defaultWarehouse, issueStock, sellSerials } from './inventory.js';

/**
 * Serial-based warranty engine.
 *
 *  - store warranty       : auto-registered after a completed sale when the sold
 *                           serial's line carries warranty_months > 0.
 *  - manufacturer warranty: auto-registered at purchase receipt when the purchase
 *                           line carries warranty_months > 0 (supplier = vendor).
 *  - supplier warranty    : manually registered against a supplier (explicit terms).
 *  - claims               : repair keeps the card active; replace issues a
 *                           replacement serial from stock (Dr 6700 / Cr 1200 at
 *                           FIFO cost) and opens a continuation card that keeps
 *                           the ORIGINAL expiry; refused leaves the card active.
 * Effective status is computed: 'active' past expiry reads as 'expired'.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type WarrantyType = 'store' | 'manufacturer' | 'supplier';

function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const total = y! * 12 + (m! - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const nd = Math.min(d!, lastDay);
  return `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}-${String(nd).padStart(2, '0')}`;
}

function nextNo(c: Db, tenantId: number, table: 'warranties' | 'warranty_claims'): number {
  const col = table === 'warranties' ? 'warranty_no' : 'claim_no';
  const row = c
    .prepare(`SELECT COALESCE(MAX(${col}), 0) AS n FROM ${table} WHERE tenant_id = ?`)
    .get(tenantId) as { n: number };
  return row.n + 1;
}

export function effectiveStatus(r: { status: string; expiry_date: string }): string {
  if (r.status === 'active' && r.expiry_date < new Date().toISOString().slice(0, 10)) {
    return 'expired';
  }
  return r.status;
}

/* --------------------------- Registration hooks --------------------------- */

interface WarrantyLine {
  kind: string;
  productId: number | null;
  variantId: number;
  quantity: number;
  serials: string[] | null;
  warrantyMonths: number;
}

/** After a completed sale: one store warranty card per serial with terms. */
export function registerSaleWarranties(
  c: Db,
  tenantId: number,
  saleId: number,
  saleDate: string,
  customerId: number,
  lines: WarrantyLine[],
  createdBy: number,
): number {
  let created = 0;
  for (const l of lines) {
    if (l.kind !== 'product' || l.productId === null) continue;
    if (!(l.warrantyMonths > 0) || !l.serials || l.serials.length === 0) continue;
    for (const serial of l.serials) {
      insertWarranty(c, {
        tenantId,
        serial,
        productId: l.productId,
        variantId: l.variantId,
        customerId,
        supplierId: null,
        saleId,
        type: 'store',
        startDate: saleDate,
        expiryDate: addMonths(saleDate, l.warrantyMonths),
        notes: `${l.warrantyMonths}-month store warranty`,
        createdBy,
      });
      created += 1;
    }
  }
  return created;
}

/** At purchase receipt: one manufacturer warranty card per serial with terms. */
export function registerPurchaseWarranties(
  c: Db,
  tenantId: number,
  purchaseId: number,
  date: string,
  supplierId: number,
  lines: WarrantyLine[],
  createdBy: number,
): number {
  let created = 0;
  for (const l of lines) {
    if (l.kind === 'service' || l.productId === null) continue;
    if (!(l.warrantyMonths > 0) || !l.serials || l.serials.length === 0) continue;
    for (const serial of l.serials) {
      insertWarranty(c, {
        tenantId,
        serial,
        productId: l.productId,
        variantId: l.variantId,
        customerId: null,
        supplierId,
        saleId: null,
        type: 'manufacturer',
        startDate: date,
        expiryDate: addMonths(date, l.warrantyMonths),
        notes: `${l.warrantyMonths}-month manufacturer warranty`,
        createdBy,
      });
      created += 1;
    }
  }
  return created;
}

function insertWarranty(
  c: Db,
  w: {
    tenantId: number;
    serial: string;
    productId: number;
    variantId: number;
    customerId: number | null;
    supplierId: number | null;
    saleId: number | null;
    type: WarrantyType;
    startDate: string;
    expiryDate: string;
    notes: string | null;
    createdBy: number;
  },
): number {
  const warrantyNo = nextNo(c, w.tenantId, 'warranties');
  const info = c
    .prepare(
      `INSERT INTO warranties
         (tenant_id, warranty_no, serial, product_id, variant_id, customer_id, supplier_id,
          sale_id, type, start_date, expiry_date, status, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .run(
      w.tenantId,
      warrantyNo,
      w.serial,
      w.productId,
      w.variantId,
      w.customerId,
      w.supplierId,
      w.saleId,
      w.type,
      w.startDate,
      w.expiryDate,
      w.notes,
      w.createdBy,
    );
  return Number(info.lastInsertRowid);
}

/* ------------------------------ Registration ------------------------------ */

export function registerSupplierWarranty(
  db: Db,
  input: {
    tenantId: number;
    serial: string;
    productId: number;
    supplierId: number;
    startDate: string;
    months: number;
    notes?: string | null;
    createdBy: number;
  },
): { warrantyId: number; warrantyNo: number } {
  if (!DATE_RE.test(input.startDate)) throw new AccountingError('invalid_date');
  if (!Number.isInteger(input.months) || input.months <= 0) throw new AccountingError('invalid_months');
  const serial = input.serial.trim();
  if (!serial) throw new AccountingError('invalid_serials');
  const product = db
    .prepare('SELECT id FROM products WHERE id = ? AND tenant_id = ? AND active = 1')
    .get(input.productId, input.tenantId) as { id: number } | undefined;
  if (!product) throw new AccountingError('product_not_found', 404);
  const supplier = db
    .prepare('SELECT id FROM suppliers WHERE id = ? AND tenant_id = ? AND active = 1')
    .get(input.supplierId, input.tenantId) as { id: number } | undefined;
  if (!supplier) throw new AccountingError('supplier_not_found', 404);
  const dup = db
    .prepare(
      `SELECT id FROM warranties
        WHERE tenant_id = ? AND serial = ? AND product_id = ? AND type = 'supplier'
          AND status IN ('active', 'claimed')`,
    )
    .get(input.tenantId, serial, input.productId) as { id: number } | undefined;
  if (dup) throw new AccountingError('warranty_exists', 409);
  return withTransaction((c) => {
    const warrantyNo = nextNo(c, input.tenantId, 'warranties');
    const id = insertWarranty(c, {
      tenantId: input.tenantId,
      serial,
      productId: input.productId,
      variantId: 0,
      customerId: null,
      supplierId: input.supplierId,
      saleId: null,
      type: 'supplier',
      startDate: input.startDate,
      expiryDate: addMonths(input.startDate, input.months),
      notes: input.notes ?? `${input.months}-month supplier warranty`,
      createdBy: input.createdBy,
    });
    return { warrantyId: id, warrantyNo };
  });
}

/* --------------------------------- Claims --------------------------------- */

export function claimWarranty(
  db: Db,
  input: {
    tenantId: number;
    warrantyId: number;
    date: string;
    issue: string;
    resolution: 'repair' | 'replace' | 'refused';
    replacement?: { serial: string; productId?: number };
    supplierClaimed?: boolean;
    notes?: string | null;
    createdBy: number;
  },
): {
  claimId: number;
  claimNo: number;
  warrantyStatus: string;
  replacementWarrantyId: number | null;
  entryId: number | null;
} {
  if (!DATE_RE.test(input.date)) throw new AccountingError('invalid_date');
  if (!input.issue || !input.issue.trim()) throw new AccountingError('invalid_issue');
  const w = db
    .prepare('SELECT * FROM warranties WHERE id = ? AND tenant_id = ?')
    .get(input.warrantyId, input.tenantId) as
    | ({ id: number } & Record<string, unknown>)
    | undefined;
  if (!w) throw new AccountingError('warranty_not_found', 404);
  const status = effectiveStatus({ status: w.status as string, expiry_date: w.expiry_date as string });
  if (status !== 'active') throw new AccountingError('warranty_not_active', 409);

  const productId = Number(w.product_id);
  if (input.resolution === 'replace') {
    if (!input.replacement || !input.replacement.serial || !input.replacement.serial.trim()) {
      throw new AccountingError('replacement_serial_required', 400);
    }
    if (input.replacement.productId != null && Number(input.replacement.productId) !== productId) {
      throw new AccountingError('replacement_product_mismatch', 400);
    }
  }

  return withTransaction((c) => {
    let entryId: number | null = null;
    let replacementWarrantyId: number | null = null;

    if (input.resolution === 'replace') {
      const serial = input.replacement!.serial.trim();
      const warehouseId = defaultWarehouse(c, input.tenantId).id;
      // the replacement unit must physically be in stock and issuable here
      assertIssuableSerials(c, input.tenantId, productId, warehouseId, [serial]);
      const issued = issueStock(
        c,
        input.tenantId,
        { warehouseId, productId, variantId: Number(w.variant_id), condition: 'new', ownership: 'owned' },
        1,
        {
          date: input.date,
          kind: 'warranty_replacement',
          reason: 'warranty replacement',
          refType: 'warranty_claim',
          refId: w.id,
          createdBy: input.createdBy,
          serials: [serial],
        },
      );
      sellSerials(c, input.tenantId, productId, [serial]);
      if (decCmp(issued.valueFunc as Dec, '0') > 0) {
        const expense = findAccount(c, input.tenantId, '6700');
        const inv = findAccount(c, input.tenantId, '1200');
        if (!expense || !inv) throw new AccountingError('account_not_found', 404);
        const entry = postJournal(c, {
          tenantId: input.tenantId,
          date: input.date,
          description: `Warranty replacement ${serial} (card #${w.warranty_no})`,
          sourceModule: 'warranty_repair',
          sourceRef: `warranty:${w.id}`,
          lines: [
            { accountId: expense.id, side: 'debit', amount: issued.valueFunc },
            { accountId: inv.id, side: 'credit', amount: issued.valueFunc },
          ],
          createdBy: input.createdBy,
        });
        entryId = entry.entryId;
      }
      // continuation card: same customer/supplier, ORIGINAL expiry carried over
      replacementWarrantyId = insertWarranty(c, {
        tenantId: input.tenantId,
        serial,
        productId,
        variantId: Number(w.variant_id),
        customerId: w.customer_id != null ? Number(w.customer_id) : null,
        supplierId: w.supplier_id != null ? Number(w.supplier_id) : null,
        saleId: w.sale_id != null ? Number(w.sale_id) : null,
        type: w.type as WarrantyType,
        startDate: input.date,
        expiryDate: w.expiry_date as string,
        notes: `Replacement for card #${w.warranty_no}`,
        createdBy: input.createdBy,
      });
      c.prepare(`UPDATE warranties SET status = 'replaced', claim_count = claim_count + 1 WHERE id = ?`).run(w.id);
    } else {
      // repair / refused: card stays usable (claim_count tracks history)
      c.prepare(`UPDATE warranties SET claim_count = claim_count + 1 WHERE id = ?`).run(w.id);
    }

    const claimNo = nextNo(c, input.tenantId, 'warranty_claims');
    const info = c
      .prepare(
        `INSERT INTO warranty_claims
           (tenant_id, claim_no, warranty_id, date, issue, resolution, replacement_serial,
            replacement_warranty_id, supplier_claimed, status, entry_id, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'closed', ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        claimNo,
        w.id,
        input.date,
        input.issue.trim(),
        input.resolution,
        input.resolution === 'replace' ? input.replacement!.serial.trim() : null,
        replacementWarrantyId,
        input.supplierClaimed || (w.supplier_id != null && w.type !== 'store') ? 1 : 0,
        entryId,
        input.notes ?? null,
        input.createdBy,
      );

    return {
      claimId: Number(info.lastInsertRowid),
      claimNo,
      warrantyStatus:
        input.resolution === 'replace'
          ? 'replaced'
          : (w.status as string),
      replacementWarrantyId,
      entryId,
    };
  });
}

/* --------------------------------- Queries -------------------------------- */

function serialize(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: Number(r.id),
    warrantyNo: Number(r.warranty_no),
    serial: r.serial as string,
    productId: Number(r.product_id),
    productName: (r.product_name as string | null) ?? null,
    productCode: (r.product_code as string | null) ?? null,
    customerId: r.customer_id != null ? Number(r.customer_id) : null,
    customerName: (r.customer_name as string | null) ?? null,
    supplierId: r.supplier_id != null ? Number(r.supplier_id) : null,
    supplierName: (r.supplier_name as string | null) ?? null,
    saleId: r.sale_id != null ? Number(r.sale_id) : null,
    type: r.type as string,
    startDate: r.start_date as string,
    expiryDate: r.expiry_date as string,
    status: effectiveStatus({ status: r.status as string, expiry_date: r.expiry_date as string }),
    claimCount: Number(r.claim_count ?? 0),
    notes: (r.notes as string | null) ?? null,
  };
}

const SELECT_WARRANTY = `
  SELECT w.*, p.name AS product_name, p.code AS product_code,
         c.name AS customer_name, s.name AS supplier_name
    FROM warranties w
    JOIN products p ON p.id = w.product_id
    LEFT JOIN customers c ON c.id = w.customer_id
    LEFT JOIN suppliers s ON s.id = w.supplier_id`;

export function listWarranties(
  db: Db,
  tenantId: number,
  opts: {
    serial?: string;
    productId?: number;
    customerId?: number;
    supplierId?: number;
    status?: string;
    type?: WarrantyType;
  } = {},
): Record<string, unknown>[] {
  const where = ['w.tenant_id = ?'];
  const params: (string | number)[] = [tenantId];
  if (opts.serial) {
    where.push('w.serial = ?');
    params.push(opts.serial);
  }
  if (opts.productId) {
    where.push('w.product_id = ?');
    params.push(opts.productId);
  }
  if (opts.customerId) {
    where.push('w.customer_id = ?');
    params.push(opts.customerId);
  }
  if (opts.supplierId) {
    where.push('w.supplier_id = ?');
    params.push(opts.supplierId);
  }
  if (opts.type) {
    where.push('w.type = ?');
    params.push(opts.type);
  }
  if (opts.status) {
    where.push('w.status = ?');
    params.push(opts.status);
  }
  const rows = db
    .prepare(`${SELECT_WARRANTY} WHERE ${where.join(' AND ')} ORDER BY w.id DESC LIMIT 500`)
    .all(...params) as unknown as Record<string, unknown>[];
  return rows.map(serialize);
}

/** Warranty card: the warranty + its full claim history. */
export function warrantyCard(db: Db, tenantId: number, id: number): Record<string, unknown> {
  const row = db
    .prepare(`${SELECT_WARRANTY} WHERE w.id = ? AND w.tenant_id = ?`)
    .get(id, tenantId) as Record<string, unknown> | undefined;
  if (!row) throw new AccountingError('warranty_not_found', 404);
  const claims = db
    .prepare(
      `SELECT * FROM warranty_claims WHERE tenant_id = ? AND warranty_id = ? ORDER BY date DESC, id DESC`,
    )
    .all(tenantId, id) as unknown as Record<string, unknown>[];
  return {
    warranty: serialize(row),
    claims: claims.map((cl) => ({
      id: Number(cl.id),
      claimNo: Number(cl.claim_no),
      date: cl.date as string,
      issue: cl.issue as string,
      resolution: cl.resolution as string,
      replacementSerial: (cl.replacement_serial as string | null) ?? null,
      replacementWarrantyId:
        cl.replacement_warranty_id != null ? Number(cl.replacement_warranty_id) : null,
      supplierClaimed: cl.supplier_claimed === 1,
      status: cl.status as string,
      entryId: cl.entry_id != null ? Number(cl.entry_id) : null,
      notes: (cl.notes as string | null) ?? null,
    })),
  };
}
