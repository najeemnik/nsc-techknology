-- Phase 4 — Products, Inventory, Suppliers & Purchases
-- Reuses the Phase 3 accounting engine (journal_entries lines carry every
-- inventory/supplier/cash movement into the double-entry ledger).

-- ============================== Catalog ==============================

CREATE TABLE IF NOT EXISTS product_categories (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code         TEXT NOT NULL,
  name         TEXT NOT NULL,
  -- JSON array of dynamic-form fields: [{key,label,type:'text'|'number'|'select',required,options[]}]
  spec_schema  TEXT NOT NULL DEFAULT '[]',
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS product_brands (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS product_models (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brand_id    INTEGER REFERENCES product_brands(id) ON DELETE SET NULL,
  name        TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, brand_id, name)
);

CREATE TABLE IF NOT EXISTS products (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code              TEXT NOT NULL,                 -- SKU
  name              TEXT NOT NULL,
  category_id       INTEGER REFERENCES product_categories(id) ON DELETE SET NULL,
  brand_id          INTEGER REFERENCES product_brands(id) ON DELETE SET NULL,
  model_id          INTEGER REFERENCES product_models(id) ON DELETE SET NULL,
  barcode           TEXT,
  qr_code           TEXT,
  condition         TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used')),
  purchase_price    TEXT NOT NULL DEFAULT '0',     -- default/last purchase price
  wholesale_price   TEXT NOT NULL DEFAULT '0',
  retail_price      TEXT NOT NULL DEFAULT '0',
  valuation_method  TEXT NOT NULL DEFAULT 'fifo' CHECK (valuation_method IN ('fifo','wavg','specific')),
  track_serials     INTEGER NOT NULL DEFAULT 0,
  min_stock         INTEGER NOT NULL DEFAULT 0,    -- minimum threshold (units)
  spec              TEXT NOT NULL DEFAULT '{}',    -- JSON validated against the category schema
  active            INTEGER NOT NULL DEFAULT 1,
  created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_barcode
  ON products(tenant_id, barcode) WHERE barcode IS NOT NULL AND active = 1;
CREATE INDEX IF NOT EXISTS idx_products_tenant ON products(tenant_id, category_id);

CREATE TABLE IF NOT EXISTS product_variants (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id       INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku              TEXT NOT NULL,
  name             TEXT NOT NULL,                  -- e.g. "16GB / 512GB"
  barcode          TEXT,
  wholesale_price  TEXT,
  retail_price     TEXT,
  spec             TEXT NOT NULL DEFAULT '{}',
  active           INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, sku)
);

CREATE TABLE IF NOT EXISTS product_images (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id  INTEGER REFERENCES product_variants(id) ON DELETE CASCADE,
  data_url    TEXT NOT NULL,                       -- data:image/...;base64, capped like expense attachments
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_images_product ON product_images(product_id);

-- ======================= Warehouses & stock ==========================

CREATE TABLE IF NOT EXISTS warehouses (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  is_default  INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code),
  UNIQUE (tenant_id, name)
);

-- On-hand stock per warehouse/product/variant/condition/ownership.
-- ownership separates owned goods from temporary custody (borrowed) and consignment.
CREATE TABLE IF NOT EXISTS stock_levels (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  warehouse_id  INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  product_id    INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id    INTEGER NOT NULL DEFAULT 0,        -- 0 = product-level stock (no FK by design)
  condition     TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used','defective')),
  ownership     TEXT NOT NULL DEFAULT 'owned' CHECK (ownership IN ('owned','custody','consignment')),
  quantity      INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  avg_cost      TEXT NOT NULL DEFAULT '0',         -- weighted-average unit cost (owned, functional currency)
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, warehouse_id, product_id, variant_id, condition, ownership)
);
CREATE INDEX IF NOT EXISTS idx_stock_product ON stock_levels(tenant_id, product_id);

-- FIFO cost layers (owned stock only; custody/consignment carry no value).
CREATE TABLE IF NOT EXISTS stock_layers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  warehouse_id  INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  product_id    INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id    INTEGER NOT NULL DEFAULT 0,
  condition     TEXT NOT NULL DEFAULT 'new',
  received_qty  INTEGER NOT NULL CHECK (received_qty > 0),
  remaining_qty INTEGER NOT NULL CHECK (remaining_qty >= 0),
  unit_cost     TEXT NOT NULL,                     -- functional currency, scale-6
  received_date TEXT NOT NULL,
  source_type   TEXT NOT NULL,                     -- purchase | transfer_in | adjustment_in | count
  source_id     INTEGER,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_layers_fifo
  ON stock_layers(tenant_id, warehouse_id, product_id, variant_id, condition, received_date, id);

-- Immutable movement ledger (every quantity/value change).
CREATE TABLE IF NOT EXISTS stock_movements (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  movement_date  TEXT NOT NULL,
  warehouse_id   INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  product_id     INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id     INTEGER NOT NULL DEFAULT 0,
  condition      TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used','defective')),
  ownership      TEXT NOT NULL DEFAULT 'owned' CHECK (ownership IN ('owned','custody','consignment')),
  qty_delta      INTEGER NOT NULL,                 -- signed (+ in / − out)
  unit_cost      TEXT,                             -- functional per-unit for value-carrying moves
  value_delta    TEXT NOT NULL DEFAULT '0',        -- functional total (owned only; 0 for custody/consignment)
  kind           TEXT NOT NULL CHECK (kind IN
    ('purchase','transfer_out','transfer_in','adjustment','count_variance',
     'custody_in','custody_out','consignment_in','consignment_out')),
  reason         TEXT,
  ref_type       TEXT,
  ref_id         INTEGER,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sm_tenant_date ON stock_movements(tenant_id, movement_date);
CREATE INDEX IF NOT EXISTS idx_sm_product ON stock_movements(tenant_id, product_id, warehouse_id);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id    INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id    INTEGER NOT NULL DEFAULT 0,
  warehouse_id  INTEGER REFERENCES warehouses(id) ON DELETE SET NULL,   -- NULL = any warehouse
  quantity      INTEGER NOT NULL CHECK (quantity > 0),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released','fulfilled')),
  ref           TEXT,
  notes         TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  released_at   TEXT
);

-- Serialized units: one row per serial; partial unique index prevents
-- duplicate ACTIVE serials per tenant (the engine + DB backstop).
CREATE TABLE IF NOT EXISTS serial_numbers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  serial         TEXT NOT NULL,
  product_id     INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id     INTEGER NOT NULL DEFAULT 0,
  warehouse_id   INTEGER REFERENCES warehouses(id) ON DELETE SET NULL,
  status         TEXT NOT NULL DEFAULT 'in_stock' CHECK (status IN ('in_stock','sold','in_transit','defective','retired')),
  ownership      TEXT NOT NULL DEFAULT 'owned' CHECK (ownership IN ('owned','custody','consignment')),
  condition      TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used','defective')),
  cost           TEXT,
  source         TEXT,
  source_id      INTEGER,
  warranty_until TEXT,
  notes          TEXT,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_serial_active
  ON serial_numbers(tenant_id, serial) WHERE active = 1;
CREATE INDEX IF NOT EXISTS idx_serial_product
  ON serial_numbers(product_id, status);

CREATE TABLE IF NOT EXISTS stock_counts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  warehouse_id  INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  count_date    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','posted','cancelled')),
  notes         TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  posted_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  posted_at     TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS stock_count_lines (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  count_id     INTEGER NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  product_id   INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id   INTEGER NOT NULL DEFAULT 0,
  condition    TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used','defective')),
  ownership    TEXT NOT NULL DEFAULT 'owned' CHECK (ownership IN ('owned','custody','consignment')),
  system_qty   INTEGER NOT NULL,
  counted_qty  INTEGER NOT NULL CHECK (counted_qty >= 0),
  variance     INTEGER NOT NULL,                   -- counted − system
  reason       TEXT
);

-- Authorized stock adjustments (applied atomically; owned-value changes also post to the GL).
CREATE TABLE IF NOT EXISTS stock_adjustments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  warehouse_id  INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  adj_date      TEXT NOT NULL,
  reason        TEXT NOT NULL CHECK (reason IN ('damage','writeoff','correction','found','other')),
  notes         TEXT,
  entry_id      INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS stock_adjustment_lines (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  adjustment_id INTEGER NOT NULL REFERENCES stock_adjustments(id) ON DELETE CASCADE,
  product_id    INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id    INTEGER NOT NULL DEFAULT 0,
  condition     TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used','defective')),
  ownership     TEXT NOT NULL DEFAULT 'owned' CHECK (ownership IN ('owned','custody','consignment')),
  qty_delta     INTEGER NOT NULL,                  -- signed, ≠ 0
  reason        TEXT,
  serials       TEXT                               -- JSON array (optional; required for specific-ID issues)
);

-- ============================= Suppliers =============================

CREATE TABLE IF NOT EXISTS suppliers (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code                TEXT NOT NULL,
  name                TEXT NOT NULL,
  contact_person      TEXT,
  phone               TEXT,
  email               TEXT,
  address             TEXT,
  currency            TEXT NOT NULL DEFAULT 'AFN',
  payment_terms_days  INTEGER NOT NULL DEFAULT 0,
  notes               TEXT,
  active              INTEGER NOT NULL DEFAULT 1,
  created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS supplier_price_history (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  supplier_id    INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  product_id     INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id     INTEGER NOT NULL DEFAULT 0,
  unit_cost      TEXT NOT NULL,
  currency       TEXT NOT NULL,
  fx_rate        TEXT,
  purchase_date  TEXT NOT NULL,
  purchase_id    INTEGER,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sph_supplier ON supplier_price_history(supplier_id, product_id);

-- kind: 'payment' settles AP, 'advance' prepayments (asset 1150).
CREATE TABLE IF NOT EXISTS supplier_payments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  supplier_id     INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  payment_date    TEXT NOT NULL,
  amount          TEXT NOT NULL,                    -- payment currency, > 0
  currency        TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment','advance')),
  register_id     INTEGER REFERENCES registers(id) ON DELETE SET NULL,
  applied_amount  TEXT NOT NULL DEFAULT '0',        -- functional: allocated (payments) / applied (advances)
  notes           TEXT,
  entry_id        INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sp_supplier ON supplier_payments(supplier_id, payment_date);

-- ============================= Purchases =============================

CREATE TABLE IF NOT EXISTS purchase_orders (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  po_no         INTEGER NOT NULL,
  supplier_id   INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  order_date    TEXT NOT NULL,
  expected_date TEXT,
  warehouse_id  INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','partial','received','cancelled')),
  currency      TEXT NOT NULL DEFAULT 'AFN',
  subtotal      TEXT NOT NULL DEFAULT '0',
  total         TEXT NOT NULL DEFAULT '0',
  notes         TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, po_no)
);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id           INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  variant_id      INTEGER NOT NULL DEFAULT 0,
  description     TEXT,
  quantity        INTEGER NOT NULL CHECK (quantity > 0),
  received_qty    INTEGER NOT NULL DEFAULT 0,
  unit_cost       TEXT NOT NULL,
  discount        TEXT NOT NULL DEFAULT '0',
  warranty_months INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS goods_receipts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  receipt_no    INTEGER NOT NULL,
  supplier_id   INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  po_id         INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
  receipt_date  TEXT NOT NULL,
  warehouse_id  INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  notes         TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, receipt_no)
);

-- Supplier invoice: goods + expenses, cash/credit/partial payment, landed cost.
CREATE TABLE IF NOT EXISTS purchases (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  purchase_no    INTEGER NOT NULL,
  supplier_id    INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  po_id          INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
  receipt_id     INTEGER REFERENCES goods_receipts(id) ON DELETE SET NULL,
  invoice_no     TEXT,
  purchase_date  TEXT NOT NULL,
  due_date       TEXT,
  warehouse_id   INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  currency       TEXT NOT NULL,
  fx_rate        TEXT NOT NULL,                      -- purchase currency → functional ('1' when equal)
  subtotal       TEXT NOT NULL,                      -- Σ qty × unit_cost (purchase currency)
  discount_total TEXT NOT NULL DEFAULT '0',
  expense_total  TEXT NOT NULL DEFAULT '0',          -- Σ purchase expenses
  landed_total   TEXT NOT NULL DEFAULT '0',          -- eligible portion capitalized into inventory
  total          TEXT NOT NULL,                      -- subtotal − discount + expense_total
  total_func     TEXT NOT NULL,                      -- functional equivalent
  paid_func      TEXT NOT NULL DEFAULT '0',          -- functional amount settled (cash at posting + payments)
  payment_mode   TEXT NOT NULL CHECK (payment_mode IN ('cash','credit','partial')),
  paid_now       TEXT NOT NULL DEFAULT '0',          -- cash paid at posting (purchase currency)
  status         TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid','partial','paid','cancelled')),
  warranty_notes TEXT,
  attachments    TEXT,                               -- JSON [{name,dataUrl}] capped 10 × 60k
  notes          TEXT,
  entry_id       INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, purchase_no)
);
CREATE INDEX IF NOT EXISTS idx_purchases_supplier ON purchases(supplier_id, purchase_date);
CREATE INDEX IF NOT EXISTS idx_purchases_status ON purchases(tenant_id, status);

CREATE TABLE IF NOT EXISTS purchase_lines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id     INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  variant_id      INTEGER NOT NULL DEFAULT 0,
  description     TEXT,
  condition       TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used')),
  quantity        INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost       TEXT NOT NULL,                     -- purchase currency, goods cost per unit
  discount        TEXT NOT NULL DEFAULT '0',
  line_total      TEXT NOT NULL DEFAULT '0',         -- qty × unit_cost − discount
  landed_share    TEXT NOT NULL DEFAULT '0',         -- allocated eligible expenses (purchase currency)
  warranty_months INTEGER NOT NULL DEFAULT 0,
  serials         TEXT                               -- JSON array of serial numbers received
);
CREATE INDEX IF NOT EXISTS idx_purchase_lines ON purchase_lines(purchase_id);

-- Functional-currency portions of supplier payments applied to specific purchases.
CREATE TABLE IF NOT EXISTS supplier_payment_allocations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  payment_id  INTEGER NOT NULL REFERENCES supplier_payments(id) ON DELETE CASCADE,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  amount      TEXT NOT NULL,                        -- functional currency portion
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS purchase_expenses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id  INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('freight','customs','loading','insurance','other')),
  description  TEXT,
  amount       TEXT NOT NULL,                        -- purchase currency
  eligible     INTEGER NOT NULL DEFAULT 1,           -- 1 → landed cost, 0 → period expense
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Phase 4 modules become available.
UPDATE modules SET availability = 'available'
 WHERE code IN ('inventory', 'purchases', 'suppliers');

-- Supplier advances asset account for tenants that already exist (new tenants
-- get it from ensureAccountingDefaults / SYSTEM_ACCOUNTS).
INSERT OR IGNORE INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
SELECT id, '1150', 'Supplier Advances', 'asset', 'advances', 1, 1 FROM tenants;
