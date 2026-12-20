-- Phase 6: business administration & specialized services
-- Customer/supplier extensions, employees & payroll, warranty, repairs, PC builder.
-- Applies fresh AND over an existing database (run-once via schema_migrations).

-- --------------------------------------------------------------------------- 
-- 1. Customer extensions
-- ---------------------------------------------------------------------------
ALTER TABLE customers ADD COLUMN category TEXT;

CREATE TABLE IF NOT EXISTS customer_prices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id  INTEGER NOT NULL DEFAULT 0,
  price       TEXT NOT NULL,
  currency    TEXT NOT NULL DEFAULT 'AFN',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, customer_id, product_id, variant_id)
);

-- Product-level warranty terms (months) — the eligibility source for automatic
-- warranty registration after completed sales (serial-based).
ALTER TABLE products ADD COLUMN warranty_months INTEGER NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------------
-- 2. Employees & payroll
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS employees (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code           TEXT NOT NULL,
  name           TEXT NOT NULL,
  phone          TEXT,
  email          TEXT,
  job_title      TEXT,
  role           TEXT NOT NULL DEFAULT 'employee',       -- business role (salesman, technician, ...)
  permissions    TEXT NOT NULL DEFAULT '[]',             -- JSON array of granted permission keys
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  base_salary    TEXT NOT NULL DEFAULT '0',
  currency       TEXT NOT NULL DEFAULT 'AFN',
  commission_rate TEXT NOT NULL DEFAULT '0',             -- share of attributed sales margin/revenue
  active         INTEGER NOT NULL DEFAULT 1,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS salary_advances (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  date        TEXT NOT NULL,
  amount      TEXT NOT NULL,
  remaining   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'settled')),
  notes       TEXT,
  client_ref  TEXT,
  entry_id    INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_advance_client_ref
  ON salary_advances(tenant_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_advance_employee ON salary_advances(tenant_id, employee_id, status);

CREATE TABLE IF NOT EXISTS salary_payments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id      INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  period           TEXT NOT NULL,                        -- YYYY-MM
  due_date         TEXT NOT NULL,
  base             TEXT NOT NULL DEFAULT '0',
  bonus            TEXT NOT NULL DEFAULT '0',
  commission       TEXT NOT NULL DEFAULT '0',
  deductions       TEXT NOT NULL DEFAULT '0',            -- total authorized deductions (incl. advance recovery)
  deduction_details TEXT NOT NULL DEFAULT '[]',          -- JSON [{code,label,amount}]
  advance_id       INTEGER REFERENCES salary_advances(id) ON DELETE SET NULL,
  gross            TEXT NOT NULL,
  net              TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'due' CHECK (status IN ('due', 'paid')),
  paid_at          TEXT,
  register_id      INTEGER,
  entry_id         INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  client_ref       TEXT,
  notes            TEXT,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_salary_client_ref
  ON salary_payments(tenant_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_salary_employee ON salary_payments(tenant_id, employee_id, status);


-- ---------------------------------------------------------------------------
-- 3. Warranty (serial-based)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS warranties (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  warranty_no  INTEGER NOT NULL,
  serial       TEXT NOT NULL,
  product_id   INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id   INTEGER NOT NULL DEFAULT 0,
  customer_id  INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  supplier_id  INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  sale_id      INTEGER REFERENCES sales(id) ON DELETE SET NULL,
  type         TEXT NOT NULL CHECK (type IN ('store', 'manufacturer', 'supplier')),
  start_date   TEXT NOT NULL,
  expiry_date  TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'claimed', 'replaced', 'void')),
  claim_count  INTEGER NOT NULL DEFAULT 0,
  notes        TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, warranty_no)
);
CREATE INDEX IF NOT EXISTS idx_warranty_serial ON warranties(tenant_id, serial);
CREATE INDEX IF NOT EXISTS idx_warranty_customer ON warranties(tenant_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_warranty_supplier ON warranties(tenant_id, supplier_id);

CREATE TABLE IF NOT EXISTS warranty_claims (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  claim_no           INTEGER NOT NULL,
  warranty_id        INTEGER NOT NULL REFERENCES warranties(id) ON DELETE CASCADE,
  date               TEXT NOT NULL,
  issue              TEXT NOT NULL,
  resolution         TEXT NOT NULL CHECK (resolution IN ('repair', 'replace', 'refused')),
  replacement_serial TEXT,
  replacement_warranty_id INTEGER REFERENCES warranties(id) ON DELETE SET NULL,
  supplier_claimed   INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'closed' CHECK (status IN ('open', 'closed')),
  entry_id           INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  notes              TEXT,
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, claim_no)
);
CREATE INDEX IF NOT EXISTS idx_claim_warranty ON warranty_claims(tenant_id, warranty_id);

-- ---------------------------------------------------------------------------
-- 4. Repairs & technical services
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS repair_jobs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_no            INTEGER NOT NULL,
  customer_id       INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  device_name       TEXT NOT NULL,
  device_specs      TEXT NOT NULL DEFAULT '{}',          -- JSON: os, cpu, ram, storage, ...
  serial            TEXT,
  physical_condition TEXT,
  problem           TEXT NOT NULL,
  service_type      TEXT NOT NULL CHECK (service_type IN
    ('windows_install', 'software_install', 'hardware_replacement', 'cleaning', 'diagnostics', 'other')),
  technician        TEXT,
  status            TEXT NOT NULL DEFAULT 'received' CHECK (status IN
    ('received', 'diagnosed', 'estimate', 'approved', 'repairing', 'testing', 'paid', 'delivered', 'cancelled')),
  diagnosis         TEXT,
  estimate_amount   TEXT,
  service_cost      TEXT,                                -- agreed price (approved)
  entry_id          INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  paid_at           TEXT,
  settlement        TEXT CHECK (settlement IN ('cash', 'credit')),
  notes             TEXT,
  created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, job_no)
);
CREATE INDEX IF NOT EXISTS idx_repair_customer ON repair_jobs(tenant_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_repair_status ON repair_jobs(tenant_id, status);

CREATE TABLE IF NOT EXISTS repair_parts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id      INTEGER NOT NULL REFERENCES repair_jobs(id) ON DELETE CASCADE,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  unit_price  TEXT NOT NULL DEFAULT '0',                 -- billed to the customer (retail default)
  unit_cost   TEXT,                                      -- FIFO cost, set when consumed
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, job_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_repair_parts_job ON repair_parts(tenant_id, job_id);

-- ---------------------------------------------------------------------------
-- 5. PC Builder
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pc_builds (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  build_no         INTEGER NOT NULL,
  name             TEXT NOT NULL,
  customer_id      INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'converted', 'cancelled')),
  compatibility    TEXT NOT NULL DEFAULT 'unverified' CHECK (compatibility IN ('verified', 'unverified')),
  warnings         TEXT NOT NULL DEFAULT '[]',           -- JSON [{rule,detail}]
  acquisition_cost TEXT NOT NULL DEFAULT '0',
  sell_subtotal    TEXT NOT NULL DEFAULT '0',
  discount         TEXT NOT NULL DEFAULT '0',
  assembly_cost    TEXT NOT NULL DEFAULT '0',
  total_sell       TEXT NOT NULL DEFAULT '0',
  gross_margin     TEXT NOT NULL DEFAULT '0',
  sale_id          INTEGER REFERENCES sales(id) ON DELETE SET NULL,
  client_ref       TEXT,
  notes            TEXT,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, build_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pcbuild_client_ref
  ON pc_builds(tenant_id, client_ref) WHERE client_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS pc_build_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  build_id    INTEGER NOT NULL REFERENCES pc_builds(id) ON DELETE CASCADE,
  slot        TEXT NOT NULL CHECK (slot IN
    ('cpu', 'motherboard', 'gpu', 'ram', 'storage', 'psu', 'case', 'cooling', 'accessory', 'service')),
  product_id  INTEGER REFERENCES products(id) ON DELETE SET NULL,
  description TEXT,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  unit_price  TEXT NOT NULL DEFAULT '0',                 -- selling price per unit
  unit_cost   TEXT NOT NULL DEFAULT '0',                 -- acquisition cost per unit (products.purchase_price)
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pcbuild_items ON pc_build_items(tenant_id, build_id);

-- ---------------------------------------------------------------------------
-- 6. Phase 6 accounts for tenants that already have a chart (new tenants get
--    them from ensureAccountingDefaults / SYSTEM_ACCOUNTS).
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
SELECT id, '1510', 'Employee Advances', 'asset', 'advances', 1, 1 FROM tenants;
INSERT OR IGNORE INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
SELECT id, '2180', 'Salaries Payable', 'liability', 'payroll', 1, 1 FROM tenants;
INSERT OR IGNORE INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
SELECT id, '2190', 'Employee Withholdings Payable', 'liability', 'payroll', 1, 1 FROM tenants;

-- ---------------------------------------------------------------------------
-- 7. Phase 6 modules become available.
-- ---------------------------------------------------------------------------
UPDATE modules SET availability = 'available'
 WHERE code IN ('employees', 'warranty_repair', 'pc_builder');
