import { Router, type NextFunction, type Request, type Response } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import { clientIp, requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import {
  AccountingError,
  ensureAccountingDefaults,
  getFunctionalCurrency,
} from '../accounting.js';
import {
  assertCondition,
  assertOwnership,
  createCount,
  ensureInventoryDefaults,
  parseSpecSchema,
  postAdjustment,
  postCount,
  postTransfer,
  valuationReport,
  validateSpec,
} from '../inventory.js';
import { decCmp, isValidDec, type Dec } from '../decimal.js';

export const inventoryRouter = Router();
inventoryRouter.use(requireAuth, requireRole('owner', 'manager'), requireModule('inventory'));

/** Catalog + warehouses seed before any inventory read/write; adjustments post journals. */
inventoryRouter.use((req: AuthedRequest, _res: Response, next: NextFunction) => {
  try {
    const tenantId = req.auth?.tenantId;
    if (tenantId) {
      ensureInventoryDefaults(getDb(), tenantId);
      ensureAccountingDefaults(getDb(), tenantId);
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

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IMAGE_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_IMAGES = 10;
const MAX_IMAGE_CHARS = 60_000;

/* ------------------------------ Categories ------------------------------ */

inventoryRouter.get('/categories', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare('SELECT * FROM product_categories WHERE tenant_id = ? ORDER BY code')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    categories: rows.map((c) => ({
      id: Number(c.id),
      code: c.code as string,
      name: c.name as string,
      specSchema: parseSpecSchema(c.spec_schema as string),
      active: c.active === 1,
    })),
  });
});

function validateSpecSchemaInput(raw: unknown): unknown[] | null {
  if (!Array.isArray(raw)) return null;
  const keys = new Set<string>();
  for (const f of raw) {
    if (typeof f !== 'object' || f === null) return null;
    const field = f as Record<string, unknown>;
    if (typeof field.key !== 'string' || !/^[a-z0-9_]{1,40}$/.test(field.key)) return null;
    if (keys.has(field.key)) return null;
    keys.add(field.key);
    if (typeof field.label !== 'string' || !field.label.trim() || field.label.length > 80) return null;
    if (!['text', 'number', 'select'].includes(field.type as string)) return null;
    if (field.type === 'select') {
      if (!Array.isArray(field.options) || field.options.length === 0) return null;
      if (field.options.some((o) => typeof o !== 'string')) return null;
    }
    if (field.required !== undefined && typeof field.required !== 'boolean') return null;
  }
  return raw;
}

inventoryRouter.post('/categories', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { code, name, specSchema } = req.body ?? {};
    if (typeof code !== 'string' || !/^[a-z0-9_-]{2,40}$/.test(code)) {
      res.status(400).json({ error: 'invalid_code' });
      return;
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 80) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    let schema: unknown[] = [];
    if (specSchema !== undefined) {
      const parsed = validateSpecSchemaInput(specSchema);
      if (parsed === null) {
        res.status(400).json({ error: 'invalid_spec_schema' });
        return;
      }
      schema = parsed;
    }
    if (db.prepare('SELECT id FROM product_categories WHERE tenant_id = ? AND code = ?').get(tenantId, code)) {
      res.status(409).json({ error: 'code_taken' });
      return;
    }
    const info = db
      .prepare(
        'INSERT INTO product_categories (tenant_id, code, name, spec_schema) VALUES (?, ?, ?, ?)',
      )
      .run(tenantId, code, name.trim(), JSON.stringify(schema));
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.category_created',
      entity: 'product_category',
      entityId: Number(info.lastInsertRowid),
      ip: clientIp(req),
      details: { code },
    });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

inventoryRouter.patch('/categories/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const cat = db
      .prepare('SELECT * FROM product_categories WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as Record<string, unknown> | undefined;
    if (!cat) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const { name, specSchema, active } = req.body ?? {};
    // validate everything first, then apply once (a later 400 must not leave
    // earlier fields changed)
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.length > 80) {
        res.status(400).json({ error: 'invalid_name' });
        return;
      }
      sets.push('name = ?');
      vals.push(name.trim());
    }
    if (specSchema !== undefined) {
      const parsed = validateSpecSchemaInput(specSchema);
      if (parsed === null) {
        res.status(400).json({ error: 'invalid_spec_schema' });
        return;
      }
      sets.push('spec_schema = ?');
      vals.push(JSON.stringify(parsed));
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
      db.prepare(`UPDATE product_categories SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(
        ...(vals as never[]),
        id,
        tenantId,
      );
    }
    res.json({ id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Brands -------------------------------- */

inventoryRouter.get('/brands', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare('SELECT * FROM product_brands WHERE tenant_id = ? ORDER BY name')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    brands: rows.map((b) => ({
      id: Number(b.id),
      name: b.name as string,
      active: b.active === 1,
    })),
  });
});

inventoryRouter.post('/brands', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { name } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 80) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (db.prepare('SELECT id FROM product_brands WHERE tenant_id = ? AND name = ?').get(tenantId, name.trim())) {
      res.status(409).json({ error: 'name_taken' });
      return;
    }
    const info = db
      .prepare('INSERT INTO product_brands (tenant_id, name) VALUES (?, ?)')
      .run(tenantId, name.trim());
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Models -------------------------------- */

inventoryRouter.get('/models', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare(
      `SELECT m.*, b.name AS brand_name FROM product_models m
       LEFT JOIN product_brands b ON b.id = m.brand_id
       WHERE m.tenant_id = ? ORDER BY m.name`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    models: rows.map((m) => ({
      id: Number(m.id),
      name: m.name as string,
      brandId: (m.brand_id as number | null) ?? null,
      brandName: (m.brand_name as string | null) ?? null,
      active: m.active === 1,
    })),
  });
});

inventoryRouter.post('/models', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { name, brandId } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 80) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (brandId !== undefined && brandId !== null) {
      const brand = db
        .prepare('SELECT id FROM product_brands WHERE id = ? AND tenant_id = ?')
        .get(Number(brandId), tenantId);
      if (!brand) {
        res.status(400).json({ error: 'invalid_brand' });
        return;
      }
    }
    const dup =
      brandId !== undefined && brandId !== null
        ? db
            .prepare('SELECT id FROM product_models WHERE tenant_id = ? AND brand_id = ? AND name = ?')
            .get(tenantId, Number(brandId), name.trim())
        : db
            .prepare('SELECT id FROM product_models WHERE tenant_id = ? AND brand_id IS NULL AND name = ?')
            .get(tenantId, name.trim());
    if (dup) {
      res.status(409).json({ error: 'name_taken' });
      return;
    }
    const info = db
      .prepare('INSERT INTO product_models (tenant_id, brand_id, name) VALUES (?, ?, ?)')
      .run(tenantId, brandId !== undefined && brandId !== null ? Number(brandId) : null, name.trim());
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------- Products ------------------------------- */

function barcodeTaken(db: ReturnType<typeof getDb>, tenantId: number, barcode: string, excludeProductId?: number): boolean {
  const p = db
    .prepare(
      `SELECT id FROM products WHERE tenant_id = ? AND barcode = ? AND active = 1 AND id <> ?`,
    )
    .get(tenantId, barcode, excludeProductId ?? -1) as { id: number } | undefined;
  if (p) return true;
  const v = db
    .prepare(
      `SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id
       WHERE v.tenant_id = ? AND v.barcode = ? AND v.active = 1 AND p.id <> ?`,
    )
    .get(tenantId, barcode, excludeProductId ?? -1) as { id: number } | undefined;
  return Boolean(v);
}

function readProductInput(
  db: ReturnType<typeof getDb>,
  tenantId: number,
  body: Record<string, unknown>,
  existing?: { category_id: number | null },
): { values: Record<string, unknown>; specErrors: Record<string, string> | null } {
  const values: Record<string, unknown> = {};
  if (body.code !== undefined) {
    if (typeof body.code !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(body.code)) {
      throw new AccountingError('invalid_code');
    }
    values.code = body.code;
  }
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200) {
      throw new AccountingError('invalid_name');
    }
    values.name = body.name.trim();
  }
  for (const field of ['categoryId', 'brandId', 'modelId'] as const) {
    if (body[field] !== undefined) {
      const col = field === 'categoryId' ? 'category_id' : field === 'brandId' ? 'brand_id' : 'model_id';
      if (body[field] === null) {
        values[col] = null;
      } else {
        const table =
          field === 'categoryId' ? 'product_categories' : field === 'brandId' ? 'product_brands' : 'product_models';
        const row = db
          .prepare(`SELECT id FROM ${table} WHERE id = ? AND tenant_id = ?`)
          .get(Number(body[field]), tenantId) as { id: number } | undefined;
        if (!row) throw new AccountingError(field === 'categoryId' ? 'category_not_found' : 'invalid_reference', 400);
        values[col] = Number(body[field]);
      }
    }
  }
  if (body.barcode !== undefined) {
    if (body.barcode === null) values.barcode = null;
    else if (typeof body.barcode !== 'string' || body.barcode.length > 64) throw new AccountingError('invalid_barcode');
    else values.barcode = body.barcode;
  }
  if (body.qrCode !== undefined) {
    if (body.qrCode === null) values.qr_code = null;
    else if (typeof body.qrCode !== 'string' || body.qrCode.length > 512) throw new AccountingError('invalid_qr');
    else values.qr_code = body.qrCode;
  }
  if (body.condition !== undefined) {
    if (body.condition !== 'new' && body.condition !== 'used') throw new AccountingError('invalid_condition');
    values.condition = body.condition;
  }
  for (const field of ['purchasePrice', 'wholesalePrice', 'retailPrice'] as const) {
    if (body[field] !== undefined) {
      const v = String(body[field]);
      if (!isValidDec(v) || decCmp(v as Dec, '0') < 0) throw new AccountingError('invalid_amount');
      const col =
        field === 'purchasePrice' ? 'purchase_price' : field === 'wholesalePrice' ? 'wholesale_price' : 'retail_price';
      values[col] = v;
    }
  }
  if (body.valuationMethod !== undefined) {
    if (!['fifo', 'wavg', 'specific'].includes(body.valuationMethod as string)) {
      throw new AccountingError('invalid_valuation_method');
    }
    values.valuation_method = body.valuationMethod;
  }
  if (body.trackSerials !== undefined) {
    if (typeof body.trackSerials !== 'boolean') throw new AccountingError('invalid_flag');
    values.track_serials = body.trackSerials ? 1 : 0;
  }
  if (body.minStock !== undefined) {
    const v = Number(body.minStock);
    if (!Number.isInteger(v) || v < 0) throw new AccountingError('invalid_min_stock');
    values.min_stock = v;
  }
  if (body.spec !== undefined) {
    if (body.spec !== null && (typeof body.spec !== 'object' || Array.isArray(body.spec))) {
      throw new AccountingError('invalid_spec');
    }
    values.spec = body.spec === null ? '{}' : JSON.stringify(body.spec);
  }
  if (body.warrantyMonths !== undefined) {
    const v = Number(body.warrantyMonths);
    if (!Number.isInteger(v) || v < 0 || v > 1200) throw new AccountingError('invalid_warranty_months');
    values.warranty_months = v;
  }

  // dynamic-form validation against the category schema
  const categoryId =
    values.category_id !== undefined ? (values.category_id as number | null) : (existing?.category_id ?? null);
  let specErrors: Record<string, string> | null = null;
  if (values.spec !== undefined || values.category_id !== undefined) {
    if (categoryId !== null) {
      const cat = db
        .prepare('SELECT spec_schema FROM product_categories WHERE id = ? AND tenant_id = ?')
        .get(categoryId, tenantId) as { spec_schema: string } | undefined;
      if (cat) {
        const specRaw = values.spec !== undefined ? (values.spec as string) : '{}';
        let specObj: unknown = {};
        try {
          specObj = JSON.parse(specRaw);
        } catch {
          specObj = {};
        }
        specErrors = validateSpec(parseSpecSchema(cat.spec_schema), specObj);
      }
    }
  }
  return { values, specErrors };
}

inventoryRouter.get('/products', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const categoryId = Number(req.query.categoryId) || 0;
  const filters = ['p.tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (q) {
    filters.push('(p.name LIKE ? OR p.code LIKE ? OR p.barcode LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  if (categoryId) {
    filters.push('p.category_id = ?');
    params.push(categoryId);
  }
  const rows = db
    .prepare(
      `SELECT p.*, c.name AS category_name, b.name AS brand_name,
              (SELECT COUNT(*) FROM product_variants v WHERE v.product_id = p.id AND v.active = 1) AS variant_count,
              (SELECT COALESCE(SUM(s.quantity), 0) FROM stock_levels s
                WHERE s.product_id = p.id AND s.ownership = 'owned') AS on_hand
       FROM products p
       LEFT JOIN product_categories c ON c.id = p.category_id
       LEFT JOIN product_brands b ON b.id = p.brand_id
       WHERE ${filters.join(' AND ')}
       ORDER BY p.name LIMIT 500`,
    )
    .all(...(params as never[])) as unknown as Record<string, unknown>[];
  res.json({
    products: rows.map((p) => ({
      id: Number(p.id),
      code: p.code as string,
      name: p.name as string,
      categoryId: (p.category_id as number | null) ?? null,
      categoryName: (p.category_name as string | null) ?? null,
      brandId: (p.brand_id as number | null) ?? null,
      brandName: (p.brand_name as string | null) ?? null,
      barcode: (p.barcode as string | null) ?? null,
      condition: p.condition as string,
      wholesalePrice: p.wholesale_price as string,
      retailPrice: p.retail_price as string,
      purchasePrice: p.purchase_price as string,
      valuationMethod: p.valuation_method as string,
      minStock: Number(p.min_stock),
      onHand: Number(p.on_hand),
      variantCount: Number(p.variant_count),
      active: p.active === 1,
    })),
  });
});

inventoryRouter.post('/products', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.code === undefined || body.name === undefined) {
      res.status(400).json({ error: 'invalid_code' });
      return;
    }
    const { values, specErrors } = readProductInput(db, tenantId, body);
    if (specErrors) {
      res.status(400).json({ error: 'invalid_spec', fields: specErrors });
      return;
    }
    if (values.barcode && barcodeTaken(db, tenantId, values.barcode as string)) {
      res.status(409).json({ error: 'barcode_taken' });
      return;
    }
    if (db.prepare('SELECT id FROM products WHERE tenant_id = ? AND code = ?').get(tenantId, values.code as string)) {
      res.status(409).json({ error: 'code_taken' });
      return;
    }
    const cols = ['tenant_id', 'code', 'name', 'created_by'];
    const vals: unknown[] = [tenantId, values.code, values.name, req.auth!.id];
    const colMap: Record<string, string> = {
      category_id: 'category_id',
      brand_id: 'brand_id',
      model_id: 'model_id',
      barcode: 'barcode',
      qr_code: 'qr_code',
      condition: 'condition',
      purchase_price: 'purchase_price',
      wholesale_price: 'wholesale_price',
      retail_price: 'retail_price',
      valuation_method: 'valuation_method',
      track_serials: 'track_serials',
      min_stock: 'min_stock',
      spec: 'spec',
      warranty_months: 'warranty_months',
    };
    for (const [k, col] of Object.entries(colMap)) {
      if (values[k] !== undefined) {
        cols.push(col);
        vals.push(values[k]);
      }
    }
    const info = db
      .prepare(`INSERT INTO products (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...(vals as never[]));
    const id = Number(info.lastInsertRowid);
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.product_created',
      entity: 'product',
      entityId: id,
      ip: clientIp(req),
      details: { code: values.code },
    });
    res.status(201).json({ id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

inventoryRouter.get('/products/:id', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const id = Number(req.params.id);
  const p = db
    .prepare(
      `SELECT p.*, c.name AS category_name, c.spec_schema, b.name AS brand_name, m.name AS model_name
       FROM products p
       LEFT JOIN product_categories c ON c.id = p.category_id
       LEFT JOIN product_brands b ON b.id = p.brand_id
       LEFT JOIN product_models m ON m.id = p.model_id
       WHERE p.id = ? AND p.tenant_id = ?`,
    )
    .get(id, tenantId) as Record<string, unknown> | undefined;
  if (!p) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  const variants = db
    .prepare('SELECT * FROM product_variants WHERE product_id = ? AND tenant_id = ? ORDER BY id')
    .all(id, tenantId) as unknown as Record<string, unknown>[];
  const images = db
    .prepare('SELECT * FROM product_images WHERE product_id = ? AND tenant_id = ? ORDER BY sort_order, id')
    .all(id, tenantId) as unknown as Record<string, unknown>[];
  let spec: unknown = {};
  try {
    spec = JSON.parse(p.spec as string);
  } catch {
    spec = {};
  }
  res.json({
    product: {
      id: Number(p.id),
      code: p.code as string,
      name: p.name as string,
      categoryId: (p.category_id as number | null) ?? null,
      categoryName: (p.category_name as string | null) ?? null,
      specSchema: parseSpecSchema((p.spec_schema as string) ?? '[]'),
      brandId: (p.brand_id as number | null) ?? null,
      brandName: (p.brand_name as string | null) ?? null,
      modelId: (p.model_id as number | null) ?? null,
      modelName: (p.model_name as string | null) ?? null,
      barcode: (p.barcode as string | null) ?? null,
      qrCode: (p.qr_code as string | null) ?? null,
      condition: p.condition as string,
      purchasePrice: p.purchase_price as string,
      wholesalePrice: p.wholesale_price as string,
      retailPrice: p.retail_price as string,
      valuationMethod: p.valuation_method as string,
      trackSerials: p.track_serials === 1,
      minStock: Number(p.min_stock),
      spec,
      active: p.active === 1,
      variants: variants.map((v) => ({
        id: Number(v.id),
        sku: v.sku as string,
        name: v.name as string,
        barcode: (v.barcode as string | null) ?? null,
        wholesalePrice: (v.wholesale_price as string | null) ?? null,
        retailPrice: (v.retail_price as string | null) ?? null,
        active: v.active === 1,
      })),
      images: images.map((i) => ({
        id: Number(i.id),
        dataUrl: i.data_url as string,
        sortOrder: Number(i.sort_order),
      })),
    },
  });
});

inventoryRouter.patch('/products/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const existing = db
      .prepare('SELECT id, category_id, code FROM products WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as { id: number; category_id: number | null; code: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { values, specErrors } = readProductInput(db, tenantId, body, existing);
    if (specErrors) {
      res.status(400).json({ error: 'invalid_spec', fields: specErrors });
      return;
    }
    if (values.barcode && barcodeTaken(db, tenantId, values.barcode as string, id)) {
      res.status(409).json({ error: 'barcode_taken' });
      return;
    }
    if (values.code !== undefined && values.code !== existing.code) {
      if (db.prepare('SELECT id FROM products WHERE tenant_id = ? AND code = ?').get(tenantId, values.code as string)) {
        res.status(409).json({ error: 'code_taken' });
        return;
      }
    }
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(values)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (sets.length > 0) {
      sets.push(`updated_at = datetime('now')`);
      db.prepare(`UPDATE products SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(
        ...(vals as never[]),
        id,
        tenantId,
      );
    }
    res.json({ id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

inventoryRouter.post('/products/:id/toggle', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const p = db
      .prepare('SELECT id, active FROM products WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as { id: number; active: number } | undefined;
    if (!p) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (p.active === 1) {
      const held = db
        .prepare(
          `SELECT 1 AS x FROM stock_levels WHERE product_id = ? AND quantity > 0 LIMIT 1`,
        )
        .get(id) as { x: number } | undefined;
      if (held) {
        res.status(409).json({ error: 'product_in_stock' });
        return;
      }
    }
    const next = p.active === 1 ? 0 : 1;
    db.prepare('UPDATE products SET active = ?, updated_at = datetime(\'now\') WHERE id = ? AND tenant_id = ?').run(
      next,
      id,
      tenantId,
    );
    res.json({ active: next === 1 });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* -------------------------------- Images -------------------------------- */

inventoryRouter.post('/products/:id/images', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const product = db
      .prepare('SELECT id FROM products WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as { id: number } | undefined;
    if (!product) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const { dataUrl, sortOrder } = req.body ?? {};
    if (typeof dataUrl !== 'string' || dataUrl.length > MAX_IMAGE_CHARS || !IMAGE_RE.test(dataUrl)) {
      res.status(400).json({ error: 'invalid_image' });
      return;
    }
    const count = (
      db.prepare('SELECT COUNT(*) AS n FROM product_images WHERE product_id = ?').get(id) as { n: number }
    ).n;
    if (count >= MAX_IMAGES) {
      res.status(409).json({ error: 'too_many_images' });
      return;
    }
    const info = db
      .prepare(
        'INSERT INTO product_images (tenant_id, product_id, data_url, sort_order) VALUES (?, ?, ?, ?)',
      )
      .run(tenantId, id, dataUrl, Number.isInteger(sortOrder) ? Number(sortOrder) : count);
    res.status(201).json({ id: Number(info.lastInsertRowid), count: count + 1 });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

inventoryRouter.delete('/products/:id/images/:imageId', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const info = db
    .prepare('DELETE FROM product_images WHERE id = ? AND product_id = ? AND tenant_id = ?')
    .run(Number(req.params.imageId), Number(req.params.id), tenantId);
  if (info.changes === 0) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  res.json({ deleted: true });
});

/* ------------------------------- Variants ------------------------------- */

inventoryRouter.post('/products/:id/variants', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const productId = Number(req.params.id);
    const product = db
      .prepare('SELECT id FROM products WHERE id = ? AND tenant_id = ?')
      .get(productId, tenantId) as { id: number } | undefined;
    if (!product) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const { sku, name, barcode, wholesalePrice, retailPrice, spec } = req.body ?? {};
    if (typeof sku !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(sku)) {
      res.status(400).json({ error: 'invalid_sku' });
      return;
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (db.prepare('SELECT id FROM product_variants WHERE tenant_id = ? AND sku = ?').get(tenantId, sku)) {
      res.status(409).json({ error: 'sku_taken' });
      return;
    }
    if (barcode !== undefined && barcode !== null) {
      if (typeof barcode !== 'string' || barcodeTaken(db, tenantId, barcode, productId)) {
        res.status(409).json({ error: 'barcode_taken' });
        return;
      }
    }
    for (const v of [wholesalePrice, retailPrice]) {
      if (v !== undefined && v !== null && (!isValidDec(String(v)) || decCmp(String(v) as Dec, '0') < 0)) {
        res.status(400).json({ error: 'invalid_amount' });
        return;
      }
    }
    const info = db
      .prepare(
        `INSERT INTO product_variants (tenant_id, product_id, sku, name, barcode, wholesale_price, retail_price, spec)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        productId,
        sku,
        name.trim(),
        barcode ?? null,
        wholesalePrice ?? null,
        retailPrice ?? null,
        spec !== undefined && spec !== null ? JSON.stringify(spec) : '{}',
      );
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ------------------------------- Warehouses ------------------------------- */

inventoryRouter.get('/warehouses', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare('SELECT * FROM warehouses WHERE tenant_id = ? ORDER BY is_default DESC, id')
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    warehouses: rows.map((w) => ({
      id: Number(w.id),
      code: w.code as string,
      name: w.name as string,
      isDefault: w.is_default === 1,
      active: w.active === 1,
    })),
  });
});

inventoryRouter.post('/warehouses', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { code, name } = req.body ?? {};
    if (typeof code !== 'string' || !/^[A-Za-z0-9._-]{1,20}$/.test(code)) {
      res.status(400).json({ error: 'invalid_code' });
      return;
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 120) {
      res.status(400).json({ error: 'invalid_name' });
      return;
    }
    if (db.prepare('SELECT id FROM warehouses WHERE tenant_id = ? AND (code = ? OR name = ?)').get(tenantId, code, name.trim())) {
      res.status(409).json({ error: 'code_or_name_taken' });
      return;
    }
    const info = db
      .prepare(
        'INSERT INTO warehouses (tenant_id, code, name, created_by) VALUES (?, ?, ?, ?)',
      )
      .run(tenantId, code, name.trim(), req.auth!.id);
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

inventoryRouter.patch('/warehouses/:id', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const id = Number(req.params.id);
    const w = db
      .prepare('SELECT id, is_default FROM warehouses WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as { id: number; is_default: number } | undefined;
    if (!w) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const { name, active, isDefault } = req.body ?? {};
    // validate the whole payload first, then apply atomically — a later 400
    // must not leave earlier fields changed
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.length > 120) {
        res.status(400).json({ error: 'invalid_name' });
        return;
      }
      const dup = db
        .prepare('SELECT id FROM warehouses WHERE tenant_id = ? AND name = ? AND id <> ?')
        .get(tenantId, name.trim(), id);
      if (dup) {
        res.status(409).json({ error: 'name_taken' });
        return;
      }
      sets.push('name = ?');
      vals.push(name.trim());
    }
    if (active !== undefined) {
      if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'invalid_active' });
        return;
      }
      if (!active) {
        const used = db
          .prepare('SELECT 1 AS x FROM stock_levels WHERE warehouse_id = ? AND quantity > 0 LIMIT 1')
          .get(id) as { x: number } | undefined;
        if (used) {
          res.status(409).json({ error: 'warehouse_in_use' });
          return;
        }
      }
      sets.push('active = ?');
      vals.push(active ? 1 : 0);
    }
    if (sets.length > 0 || isDefault === true) {
      withTransaction((c) => {
        if (sets.length > 0) {
          c.prepare(`UPDATE warehouses SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(
            ...(vals as never[]),
            id,
            tenantId,
          );
        }
        if (isDefault === true) {
          c.prepare('UPDATE warehouses SET is_default = 0 WHERE tenant_id = ?').run(tenantId);
          c.prepare('UPDATE warehouses SET is_default = 1 WHERE id = ? AND tenant_id = ?').run(id, tenantId);
        }
      });
    }
    res.json({ id });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* --------------------------------- Stock --------------------------------- */

inventoryRouter.get('/stock', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const filters = ['s.tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (req.query.productId) {
    filters.push('s.product_id = ?');
    params.push(Number(req.query.productId));
  }
  if (req.query.warehouseId) {
    filters.push('s.warehouse_id = ?');
    params.push(Number(req.query.warehouseId));
  }
  if (req.query.condition) {
    filters.push('s.condition = ?');
    params.push(String(req.query.condition));
  }
  if (req.query.ownership) {
    filters.push('s.ownership = ?');
    params.push(String(req.query.ownership));
  }
  const rows = db
    .prepare(
      `SELECT s.*, p.code AS product_code, p.name AS product_name, p.min_stock, w.name AS warehouse_name,
              (SELECT COALESCE(SUM(r.quantity), 0) FROM stock_reservations r
                WHERE r.tenant_id = s.tenant_id AND r.product_id = s.product_id AND r.variant_id = s.variant_id
                  AND r.status = 'active' AND r.warehouse_id = s.warehouse_id) AS reserved
       FROM stock_levels s
       JOIN products p ON p.id = s.product_id
       JOIN warehouses w ON w.id = s.warehouse_id
       WHERE ${filters.join(' AND ')}
       ORDER BY w.name, p.name`,
    )
    .all(...(params as never[])) as unknown as Record<string, unknown>[];
  res.json({
    stock: rows.map((s) => ({
      warehouseId: Number(s.warehouse_id),
      warehouseName: s.warehouse_name as string,
      productId: Number(s.product_id),
      productCode: s.product_code as string,
      productName: s.product_name as string,
      variantId: Number(s.variant_id),
      condition: s.condition as string,
      ownership: s.ownership as string,
      quantity: Number(s.quantity),
      reserved: Number(s.reserved),
      available: Number(s.quantity) - Number(s.reserved),
      avgCost: s.avg_cost as string,
      minStock: Number(s.min_stock),
    })),
  });
});

inventoryRouter.get('/stock/low', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare(
      `SELECT id, code, name, min_stock, on_hand FROM (
         SELECT p.id, p.code, p.name, p.min_stock,
                COALESCE((SELECT SUM(s.quantity) FROM stock_levels s
                  WHERE s.product_id = p.id AND s.ownership = 'owned'), 0) AS on_hand
         FROM products p
         WHERE p.tenant_id = ? AND p.active = 1 AND p.min_stock > 0
       ) WHERE on_hand <= min_stock
       ORDER BY name`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    low: rows.map((r) => ({
      productId: Number(r.id),
      code: r.code as string,
      name: r.name as string,
      minStock: Number(r.min_stock),
      onHand: Number(r.on_hand),
    })),
  });
});

inventoryRouter.get('/stock/slow-moving', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const days = Number(req.query.days) > 0 ? Number(req.query.days) : 90;
  const today = new Date().toISOString().slice(0, 10);
  const rows = db
    .prepare(
      `SELECT s.product_id, s.variant_id, s.warehouse_id, s.condition, s.ownership, s.quantity,
              p.code, p.name, w.name AS warehouse_name, MAX(m.movement_date) AS last_move
       FROM stock_levels s
       JOIN products p ON p.id = s.product_id
       JOIN warehouses w ON w.id = s.warehouse_id
       LEFT JOIN stock_movements m
         ON m.tenant_id = s.tenant_id AND m.product_id = s.product_id AND m.warehouse_id = s.warehouse_id
       WHERE s.tenant_id = ? AND s.quantity > 0
       GROUP BY s.id
       HAVING last_move IS NULL OR julianday(?) - julianday(last_move) >= ?
       ORDER BY last_move`,
    )
    .all(tenantId, today, days) as unknown as Record<string, unknown>[];
  res.json({
    days,
    slow: rows.map((r) => ({
      productId: Number(r.product_id),
      variantId: Number(r.variant_id),
      warehouseId: Number(r.warehouse_id),
      productCode: r.code as string,
      productName: r.name as string,
      warehouseName: r.warehouse_name as string,
      condition: r.condition as string,
      ownership: r.ownership as string,
      quantity: Number(r.quantity),
      lastMove: (r.last_move as string | null) ?? null,
    })),
  });
});

inventoryRouter.get('/movements', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const filters = ['m.tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (req.query.productId) {
    filters.push('m.product_id = ?');
    params.push(Number(req.query.productId));
  }
  if (req.query.warehouseId) {
    filters.push('m.warehouse_id = ?');
    params.push(Number(req.query.warehouseId));
  }
  if (typeof req.query.from === 'string' && DATE_RE.test(req.query.from)) {
    filters.push('m.movement_date >= ?');
    params.push(req.query.from);
  }
  if (typeof req.query.to === 'string' && DATE_RE.test(req.query.to)) {
    filters.push('m.movement_date <= ?');
    params.push(req.query.to);
  }
  const rows = db
    .prepare(
      `SELECT m.*, p.code AS product_code, p.name AS product_name, w.name AS warehouse_name
       FROM stock_movements m
       JOIN products p ON p.id = m.product_id
       JOIN warehouses w ON w.id = m.warehouse_id
       WHERE ${filters.join(' AND ')}
       ORDER BY m.movement_date DESC, m.id DESC LIMIT 500`,
    )
    .all(...(params as never[])) as unknown as Record<string, unknown>[];
  res.json({
    movements: rows.map((m) => ({
      id: Number(m.id),
      date: m.movement_date as string,
      warehouseId: Number(m.warehouse_id),
      warehouseName: m.warehouse_name as string,
      productId: Number(m.product_id),
      productCode: m.product_code as string,
      productName: m.product_name as string,
      variantId: Number(m.variant_id),
      condition: m.condition as string,
      ownership: m.ownership as string,
      qtyDelta: Number(m.qty_delta),
      unitCost: (m.unit_cost as string | null) ?? null,
      valueDelta: m.value_delta as string,
      kind: m.kind as string,
      reason: (m.reason as string | null) ?? null,
      refType: (m.ref_type as string | null) ?? null,
      refId: (m.ref_id as number | null) ?? null,
    })),
  });
});

/* ------------------------------ Transfers ------------------------------ */

inventoryRouter.post('/transfers', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { date, fromWarehouseId, toWarehouseId, lines, notes } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    const result = postTransfer(db, {
      tenantId,
      date,
      fromWarehouseId: Number(fromWarehouseId),
      toWarehouseId: Number(toWarehouseId),
      lines: Array.isArray(lines) ? lines : [],
      notes: typeof notes === 'string' ? notes : null,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.transfer',
      entity: 'stock_transfer',
      entityId: Number(fromWarehouseId),
      ip: clientIp(req),
      details: { from: Number(fromWarehouseId), to: Number(toWarehouseId), lines: Array.isArray(lines) ? lines.length : 0 },
    });
    res.status(201).json({ ok: true, ...result });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* ----------------------------- Adjustments ----------------------------- */

inventoryRouter.post('/adjustments', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { warehouseId, date, reason, lines, notes } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    if (!['damage', 'writeoff', 'correction', 'found', 'other'].includes(reason)) {
      res.status(400).json({ error: 'invalid_reason' });
      return;
    }
    const result = postAdjustment(db, {
      tenantId,
      warehouseId: Number(warehouseId),
      date,
      reason,
      lines: Array.isArray(lines) ? lines : [],
      notes: typeof notes === 'string' ? notes : null,
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.adjustment',
      entity: 'stock_adjustment',
      entityId: result.adjustmentId,
      ip: clientIp(req),
      details: { reason, entryNo: result.entryNo },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

/* --------------------------- Physical counts --------------------------- */

inventoryRouter.get('/counts', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const counts = db
    .prepare(
      `SELECT c.*, w.name AS warehouse_name FROM stock_counts c
       JOIN warehouses w ON w.id = c.warehouse_id
       WHERE c.tenant_id = ? ORDER BY c.count_date DESC, c.id DESC LIMIT 100`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  const lineStmt = db.prepare(
    `SELECT l.*, p.code AS product_code, p.name AS product_name FROM stock_count_lines l
     JOIN products p ON p.id = l.product_id WHERE l.count_id = ?`,
  );
  res.json({
    counts: counts.map((c) => ({
      id: Number(c.id),
      warehouseId: Number(c.warehouse_id),
      warehouseName: c.warehouse_name as string,
      date: c.count_date as string,
      status: c.status as string,
      notes: (c.notes as string | null) ?? null,
      lines: (lineStmt.all(Number(c.id)) as unknown as Record<string, unknown>[]).map((l) => ({
        productId: Number(l.product_id),
        productCode: l.product_code as string,
        productName: l.product_name as string,
        variantId: Number(l.variant_id),
        condition: l.condition as string,
        ownership: l.ownership as string,
        systemQty: Number(l.system_qty),
        countedQty: Number(l.counted_qty),
        variance: Number(l.variance),
      })),
    })),
  });
});

inventoryRouter.post('/counts', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { warehouseId, date, notes, lines } = req.body ?? {};
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      res.status(400).json({ error: 'invalid_date' });
      return;
    }
    const result = createCount(db, {
      tenantId,
      warehouseId: Number(warehouseId),
      date,
      notes: typeof notes === 'string' ? notes : null,
      lines: Array.isArray(lines) ? lines : [],
      createdBy: req.auth!.id,
    });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.count_created',
      entity: 'stock_count',
      entityId: result.countId,
      ip: clientIp(req),
      details: { warehouseId: Number(warehouseId), lines: result.lines.length },
    });
    res.status(201).json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

inventoryRouter.post('/counts/:id/post', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const result = postCount(db, { tenantId, countId: Number(req.params.id), by: req.auth!.id });
    audit(db, {
      tenantId,
      userId: req.auth!.id,
      action: 'inventory.count_posted',
      entity: 'stock_count',
      entityId: result.countId,
      ip: clientIp(req),
      details: { applied: result.applied },
    });
    res.json(result);
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

inventoryRouter.post('/counts/:id/cancel', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const count = db
    .prepare('SELECT id, status FROM stock_counts WHERE id = ? AND tenant_id = ?')
    .get(Number(req.params.id), tenantId) as { id: number; status: string } | undefined;
  if (!count) {
    res.status(404).json({ error: 'count_not_found' });
    return;
  }
  if (count.status !== 'open') {
    res.status(409).json({ error: 'count_not_open' });
    return;
  }
  db.prepare(`UPDATE stock_counts SET status = 'cancelled' WHERE id = ?`).run(count.id);
  res.json({ id: count.id, status: 'cancelled' });
});

/* ----------------------------- Reservations ----------------------------- */

inventoryRouter.get('/reservations', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const rows = db
    .prepare(
      `SELECT r.*, p.code AS product_code, p.name AS product_name, w.name AS warehouse_name
       FROM stock_reservations r
       JOIN products p ON p.id = r.product_id
       LEFT JOIN warehouses w ON w.id = r.warehouse_id
       WHERE r.tenant_id = ? ORDER BY r.id DESC LIMIT 200`,
    )
    .all(tenantId) as unknown as Record<string, unknown>[];
  res.json({
    reservations: rows.map((r) => ({
      id: Number(r.id),
      productId: Number(r.product_id),
      productCode: r.product_code as string,
      productName: r.product_name as string,
      variantId: Number(r.variant_id),
      warehouseId: (r.warehouse_id as number | null) ?? null,
      warehouseName: (r.warehouse_name as string | null) ?? null,
      quantity: Number(r.quantity),
      status: r.status as string,
      ref: (r.ref as string | null) ?? null,
      notes: (r.notes as string | null) ?? null,
    })),
  });
});

inventoryRouter.post('/reservations', (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const tenantId = tenantOf(req);
    const { productId, variantId, warehouseId, quantity, ref, notes } = req.body ?? {};
    if (!Number.isInteger(Number(quantity)) || Number(quantity) <= 0) {
      res.status(400).json({ error: 'invalid_quantity' });
      return;
    }
    const product = db
      .prepare('SELECT id FROM products WHERE id = ? AND tenant_id = ? AND active = 1')
      .get(Number(productId), tenantId) as { id: number } | undefined;
    if (!product) {
      res.status(404).json({ error: 'product_not_found' });
      return;
    }
    const vid = Number(variantId) || 0;
    // available = owned on-hand (warehouse-specific or all) − active reservations
    const qtyParams: unknown[] = [tenantId, Number(productId), vid];
    let qtySql = `SELECT COALESCE(SUM(quantity), 0) AS q FROM stock_levels
                  WHERE tenant_id = ? AND product_id = ? AND variant_id = ? AND ownership = 'owned'`;
    if (warehouseId !== undefined && warehouseId !== null) {
      qtySql += ' AND warehouse_id = ?';
      qtyParams.push(Number(warehouseId));
    }
    const onHand = Number((db.prepare(qtySql).get(...(qtyParams as never[])) as { q: number }).q);
    const resParams: unknown[] = [tenantId, Number(productId), vid];
    let resSql = `SELECT COALESCE(SUM(quantity), 0) AS q FROM stock_reservations
                  WHERE tenant_id = ? AND product_id = ? AND variant_id = ? AND status = 'active'`;
    if (warehouseId !== undefined && warehouseId !== null) {
      resSql += ' AND warehouse_id = ?';
      resParams.push(Number(warehouseId));
    }
    const already = Number((db.prepare(resSql).get(...(resParams as never[])) as { q: number }).q);
    if (already + Number(quantity) > onHand) {
      res.status(409).json({ error: 'insufficient_available', onHand, reserved: already });
      return;
    }
    const info = db
      .prepare(
        `INSERT INTO stock_reservations (tenant_id, product_id, variant_id, warehouse_id, quantity, ref, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        Number(productId),
        vid,
        warehouseId !== undefined && warehouseId !== null ? Number(warehouseId) : null,
        Number(quantity),
        typeof ref === 'string' ? ref : null,
        typeof notes === 'string' ? notes : null,
        req.auth!.id,
      );
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (e) {
    if (fail(res, e)) return;
    throw e;
  }
});

inventoryRouter.post('/reservations/:id/release', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const row = db
    .prepare('SELECT id, status FROM stock_reservations WHERE id = ? AND tenant_id = ?')
    .get(Number(req.params.id), tenantId) as { id: number; status: string } | undefined;
  if (!row) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  if (row.status !== 'active') {
    res.status(409).json({ error: 'not_active' });
    return;
  }
  db.prepare(
    `UPDATE stock_reservations SET status = 'released', released_at = ? WHERE id = ?`,
  ).run(new Date().toISOString(), row.id);
  res.json({ id: row.id, status: 'released' });
});

/* ------------------------- Valuation & serials ------------------------- */

inventoryRouter.get('/valuation', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const report = valuationReport(db, tenantId, {
    warehouseId: req.query.warehouseId ? Number(req.query.warehouseId) : undefined,
    productId: req.query.productId ? Number(req.query.productId) : undefined,
  });
  res.json({ ...report, currency: getFunctionalCurrency(db, tenantId) });
});

inventoryRouter.get('/serials', (req: AuthedRequest, res) => {
  const db = getDb();
  const tenantId = tenantOf(req);
  const filters = ['s.tenant_id = ?'];
  const params: unknown[] = [tenantId];
  if (typeof req.query.q === 'string' && req.query.q.trim()) {
    filters.push('s.serial LIKE ?');
    params.push(`%${req.query.q.trim()}%`);
  }
  if (typeof req.query.status === 'string' && req.query.status) {
    filters.push('s.status = ?');
    params.push(req.query.status);
  }
  const rows = db
    .prepare(
      `SELECT s.*, p.code AS product_code, p.name AS product_name, w.name AS warehouse_name
       FROM serial_numbers s
       JOIN products p ON p.id = s.product_id
       LEFT JOIN warehouses w ON w.id = s.warehouse_id
       WHERE ${filters.join(' AND ')}
       ORDER BY s.serial LIMIT 500`,
    )
    .all(...(params as never[])) as unknown as Record<string, unknown>[];
  res.json({
    serials: rows.map((s) => ({
      id: Number(s.id),
      serial: s.serial as string,
      productId: Number(s.product_id),
      productCode: s.product_code as string,
      productName: s.product_name as string,
      variantId: Number(s.variant_id),
      warehouseId: (s.warehouse_id as number | null) ?? null,
      warehouseName: (s.warehouse_name as string | null) ?? null,
      status: s.status as string,
      condition: s.condition as string,
      ownership: s.ownership as string,
      warrantyUntil: (s.warranty_until as string | null) ?? null,
      cost: s.cost as string,
    })),
  });
});

/* Re-exported for validation use in other routers. */
export { assertCondition, assertOwnership };
