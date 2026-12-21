-- 006_sales_trading.sql — Phase 5: sales/POS, returns & exchanges, quick inter-store trading.

-- ------------------------------ Customers ------------------------------
-- Essential customer records; AR journal lines tag party_type='customer' with these ids.
CREATE TABLE IF NOT EXISTS customers (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code               TEXT NOT NULL,
  name               TEXT NOT NULL,
  phone              TEXT,
  email              TEXT,
  address            TEXT,
  currency           TEXT NOT NULL DEFAULT 'AFN',
  credit_limit       TEXT NOT NULL DEFAULT '0',
  payment_terms_days INTEGER NOT NULL DEFAULT 0,
  notes              TEXT,
  active             INTEGER NOT NULL DEFAULT 1,
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code),
  UNIQUE (tenant_id, name)
);
CREATE INDEX IF NOT EXISTS idx_customers_tenant ON customers(tenant_id, active);

-- ------------------------------ Shops (inter-store) ------------------------------
CREATE TABLE IF NOT EXISTS shops (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code       TEXT NOT NULL,
  name       TEXT NOT NULL,
  phone      TEXT,
  contact    TEXT,
  address    TEXT,
  active     INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code),
  UNIQUE (tenant_id, name)
);
CREATE INDEX IF NOT EXISTS idx_shops_tenant ON shops(tenant_id, active);

-- ------------------------------ Sales ------------------------------
CREATE TABLE IF NOT EXISTS sales (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sale_no        INTEGER NOT NULL,
  customer_id    INTEGER NOT NULL REFERENCES customers(id),
  warehouse_id   INTEGER REFERENCES warehouses(id) ON DELETE SET NULL,
  sale_date      TEXT NOT NULL,
  due_date       TEXT,
  payment_mode   TEXT NOT NULL CHECK (payment_mode IN ('cash','credit','partial','installment')),
  channel        TEXT NOT NULL DEFAULT 'retail' CHECK (channel IN ('retail','wholesale')),
  status         TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','suspended')),
  currency       TEXT NOT NULL,
  subtotal       TEXT NOT NULL DEFAULT '0',
  discount_total TEXT NOT NULL DEFAULT '0',
  total          TEXT NOT NULL,
  total_func     TEXT NOT NULL DEFAULT '0',
  paid_func      TEXT NOT NULL DEFAULT '0',
  tendered       TEXT,                       -- gross cash handed over (POS change calc)
  change_given   TEXT,                       -- tendered − total
  trade_in_value TEXT NOT NULL DEFAULT '0',
  entry_id       INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  notes          TEXT,
  client_ref     TEXT,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, sale_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_client_ref
  ON sales(tenant_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sales_customer ON sales(tenant_id, customer_id, sale_date);
CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(tenant_id, sale_date);

CREATE TABLE IF NOT EXISTS sale_lines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id         INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product_id      INTEGER REFERENCES products(id) ON DELETE RESTRICT,
  variant_id      INTEGER NOT NULL DEFAULT 0,
  kind            TEXT NOT NULL DEFAULT 'product' CHECK (kind IN ('product','service')),
  description     TEXT,
  condition       TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used')),
  quantity        INTEGER NOT NULL CHECK (quantity > 0),
  unit_price      TEXT NOT NULL,
  discount        TEXT NOT NULL DEFAULT '0',
  line_total      TEXT NOT NULL,
  cogs            TEXT NOT NULL DEFAULT '0',  -- functional; service lines stay 0
  serials         TEXT,
  warranty_months INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sale_lines ON sale_lines(sale_id);

-- Customer receipts / advances — mirrors supplier_payments (FIFO settlement of AR).
CREATE TABLE IF NOT EXISTS customer_payments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id   INTEGER NOT NULL REFERENCES customers(id),
  payment_date  TEXT NOT NULL,
  amount        TEXT NOT NULL,
  currency      TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('payment','advance')),
  register_id   INTEGER REFERENCES registers(id) ON DELETE SET NULL,
  applied_amount TEXT NOT NULL DEFAULT '0',   -- functional
  notes         TEXT,
  entry_id      INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  client_ref    TEXT,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cpay_client_ref
  ON customer_payments(tenant_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cpay_customer ON customer_payments(tenant_id, customer_id);

CREATE TABLE IF NOT EXISTS customer_payment_allocations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  payment_id INTEGER NOT NULL REFERENCES customer_payments(id) ON DELETE CASCADE,
  sale_id    INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  amount     TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, payment_id, sale_id)
);

-- ------------------------------ Quotations ------------------------------
CREATE TABLE IF NOT EXISTS quotations (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  quote_no       INTEGER NOT NULL,
  customer_id    INTEGER NOT NULL REFERENCES customers(id),
  quote_date     TEXT NOT NULL,
  valid_until    TEXT,
  channel        TEXT NOT NULL DEFAULT 'retail' CHECK (channel IN ('retail','wholesale')),
  currency       TEXT NOT NULL,
  subtotal       TEXT NOT NULL DEFAULT '0',
  discount_total TEXT NOT NULL DEFAULT '0',
  total          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','converted','cancelled')),
  notes          TEXT,
  client_ref     TEXT,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, quote_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quotes_client_ref
  ON quotations(tenant_id, client_ref) WHERE client_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS quotation_lines (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  quotation_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  product_id   INTEGER REFERENCES products(id) ON DELETE RESTRICT,
  variant_id   INTEGER NOT NULL DEFAULT 0,
  kind         TEXT NOT NULL DEFAULT 'product' CHECK (kind IN ('product','service')),
  description  TEXT,
  condition    TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used')),
  quantity     INTEGER NOT NULL CHECK (quantity > 0),
  unit_price   TEXT NOT NULL,
  discount     TEXT NOT NULL DEFAULT '0',
  line_total   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quote_lines ON quotation_lines(quotation_id);

-- ------------------------------ Sales returns (credit notes / exchanges) ------------------------------
CREATE TABLE IF NOT EXISTS sales_returns (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  return_no      INTEGER NOT NULL,
  sale_id        INTEGER NOT NULL REFERENCES sales(id),
  customer_id    INTEGER NOT NULL REFERENCES customers(id),
  warehouse_id   INTEGER REFERENCES warehouses(id) ON DELETE SET NULL,
  return_date    TEXT NOT NULL,
  reason         TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'return' CHECK (kind IN ('return','exchange')),
  settlement     TEXT NOT NULL CHECK (settlement IN ('credit_note','cash_refund','exchange')),
  currency       TEXT NOT NULL,
  total          TEXT NOT NULL,               -- returned value (sale currency)
  total_func     TEXT NOT NULL DEFAULT '0',
  restocked_cogs TEXT NOT NULL DEFAULT '0',   -- functional value back into inventory
  entry_id       INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  notes          TEXT,
  client_ref     TEXT,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, return_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sret_client_ref
  ON sales_returns(tenant_id, client_ref) WHERE client_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS sale_return_lines (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id        INTEGER NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
  sale_line_id     INTEGER NOT NULL REFERENCES sale_lines(id),
  product_id       INTEGER REFERENCES products(id) ON DELETE RESTRICT,
  variant_id       INTEGER NOT NULL DEFAULT 0,
  kind             TEXT NOT NULL DEFAULT 'product' CHECK (kind IN ('product','service')),
  condition        TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used')),
  quantity         INTEGER NOT NULL CHECK (quantity > 0),
  unit_price       TEXT NOT NULL,
  line_total       TEXT NOT NULL,
  cogs             TEXT NOT NULL DEFAULT '0',       -- functional portion returned
  serials          TEXT,
  disposition      TEXT NOT NULL DEFAULT 'sellable'
                   CHECK (disposition IN ('sellable','open_box','used','defective','repairable','supplier_return')),
  restock_condition TEXT CHECK (restock_condition IN ('new','used','defective')) -- NULL for services
);
CREATE INDEX IF NOT EXISTS idx_sret_lines ON sale_return_lines(return_id);
CREATE INDEX IF NOT EXISTS idx_sret_sale_line ON sale_return_lines(sale_line_id);

-- ------------------------------ Purchase returns (debit notes) ------------------------------
CREATE TABLE IF NOT EXISTS purchase_returns (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  return_no    INTEGER NOT NULL,
  supplier_id  INTEGER NOT NULL REFERENCES suppliers(id),
  purchase_id  INTEGER REFERENCES purchases(id) ON DELETE SET NULL,
  warehouse_id INTEGER REFERENCES warehouses(id) ON DELETE SET NULL,
  return_date  TEXT NOT NULL,
  reason       TEXT NOT NULL,
  settlement   TEXT NOT NULL DEFAULT 'ap' CHECK (settlement IN ('ap','cash')),
  currency     TEXT NOT NULL,
  total        TEXT NOT NULL DEFAULT '0',     -- carrying value (functional)
  entry_id     INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  notes        TEXT,
  client_ref   TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, return_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pret_client_ref
  ON purchase_returns(tenant_id, client_ref) WHERE client_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS purchase_return_lines (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id        INTEGER NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
  purchase_line_id INTEGER REFERENCES purchase_lines(id) ON DELETE SET NULL,
  product_id       INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  variant_id       INTEGER NOT NULL DEFAULT 0,
  condition        TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used')),
  quantity         INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost        TEXT NOT NULL DEFAULT '0',
  line_total       TEXT NOT NULL DEFAULT '0', -- carrying value issued out
  serials          TEXT
);
CREATE INDEX IF NOT EXISTS idx_pret_lines ON purchase_return_lines(return_id);

-- ------------------------------ Quick inter-store trading ------------------------------
CREATE TABLE IF NOT EXISTS quick_trades (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  trade_no        INTEGER NOT NULL,
  trade_type      TEXT NOT NULL CHECK (trade_type IN (
                    'buy_resell','credit_buy_resell','custody_in','custody_return','consignment_in',
                    'commission_sale','supply_out','supply_return','direct_delivery',
                    'inter_store_exchange','settlement')),
  shop_id         INTEGER NOT NULL REFERENCES shops(id),
  product_id      INTEGER REFERENCES products(id) ON DELETE RESTRICT,
  variant_id      INTEGER NOT NULL DEFAULT 0,
  warehouse_id    INTEGER REFERENCES warehouses(id) ON DELETE SET NULL,
  customer_id     INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  quantity        INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  condition       TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used','defective')),
  unit_cost       TEXT NOT NULL DEFAULT '0',          -- acquisition cost / our cost basis (per unit)
  unit_price      TEXT NOT NULL DEFAULT '0',          -- selling price (per unit)
  amount_received TEXT NOT NULL DEFAULT '0',
  amount_paid     TEXT NOT NULL DEFAULT '0',
  direct_expenses TEXT NOT NULL DEFAULT '0',
  out_product_id  INTEGER REFERENCES products(id) ON DELETE RESTRICT,  -- exchange: what we supply
  out_variant_id  INTEGER NOT NULL DEFAULT 0,
  out_quantity    INTEGER NOT NULL DEFAULT 0,
  out_unit_price  TEXT NOT NULL DEFAULT '0',
  out_serials     TEXT,           -- exchange: serials of goods given out (JSON array)
  agent           INTEGER NOT NULL DEFAULT 0,         -- direct_delivery: principal (0) vs agent (1)
  currency        TEXT NOT NULL,
  -- stored derived figures (functional currency) for statements/reporting
  revenue         TEXT NOT NULL DEFAULT '0',
  cogs            TEXT NOT NULL DEFAULT '0',
  gross_margin    TEXT NOT NULL DEFAULT '0',
  contribution    TEXT NOT NULL DEFAULT '0',
  receivable      TEXT NOT NULL DEFAULT '0',          -- customer side still owed
  payable         TEXT NOT NULL DEFAULT '0',          -- shop side still owed
  settlement_status TEXT NOT NULL DEFAULT 'open' CHECK (settlement_status IN ('open','partial','settled')),
  trade_date      TEXT NOT NULL,
  entry_id        INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  client_ref      TEXT,
  serials         TEXT,
  notes           TEXT,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, trade_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_qt_client_ref
  ON quick_trades(tenant_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_qt_shop ON quick_trades(tenant_id, shop_id, trade_date);
CREATE INDEX IF NOT EXISTS idx_qt_type ON quick_trades(tenant_id, trade_type);

-- ------------------------------ Sales reservations ------------------------------
ALTER TABLE stock_reservations ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL;
ALTER TABLE stock_reservations ADD COLUMN sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL;

-- ------------------------------ stock_movements kind CHECK ------------------------------
-- SQLite cannot alter a CHECK in place: rebuild the table with the Phase 5 movement kinds.
CREATE TABLE stock_movements_v6 (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  movement_date  TEXT NOT NULL,
  warehouse_id   INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  product_id     INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id     INTEGER NOT NULL DEFAULT 0,
  condition      TEXT NOT NULL DEFAULT 'new' CHECK (condition IN ('new','used','defective')),
  ownership      TEXT NOT NULL DEFAULT 'owned' CHECK (ownership IN ('owned','custody','consignment')),
  qty_delta      INTEGER NOT NULL,
  unit_cost      TEXT,
  value_delta    TEXT NOT NULL DEFAULT '0',
  kind           TEXT NOT NULL CHECK (kind IN
    ('purchase','transfer_out','transfer_in','adjustment','count_variance',
     'custody_in','custody_out','consignment_in','consignment_out',
     'sale','sale_return','trade_in','purchase_return',
     'trade_buy','trade_sell','trade_custody_in','trade_custody_out','trade_consign_in',
     'trade_supply_out','trade_supply_return','trade_exchange_in','trade_exchange_out')),
  reason         TEXT,
  ref_type       TEXT,
  ref_id         INTEGER,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO stock_movements_v6
  (id, tenant_id, movement_date, warehouse_id, product_id, variant_id, condition, ownership,
   qty_delta, unit_cost, value_delta, kind, reason, ref_type, ref_id, created_by, created_at)
SELECT id, tenant_id, movement_date, warehouse_id, product_id, variant_id, condition, ownership,
       qty_delta, unit_cost, value_delta, kind, reason, ref_type, ref_id, created_by, created_at
FROM stock_movements;
DROP TABLE stock_movements;
ALTER TABLE stock_movements_v6 RENAME TO stock_movements;
CREATE INDEX IF NOT EXISTS idx_sm_tenant_date ON stock_movements(tenant_id, movement_date);
CREATE INDEX IF NOT EXISTS idx_sm_product ON stock_movements(tenant_id, product_id, warehouse_id);

-- ------------------------------ Accounts + modules ------------------------------
-- Phase 5 accounts for tenants that already have a chart (new tenants get them
-- from ensureAccountingDefaults / SYSTEM_ACCOUNTS).
INSERT OR IGNORE INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
SELECT id, '1170', 'Inter-store Receivables', 'asset', 'inter_ar', 1, 1 FROM tenants;
INSERT OR IGNORE INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
SELECT id, '2150', 'Customer Advances', 'liability', 'advances', 1, 1 FROM tenants;
INSERT OR IGNORE INTO accounts (tenant_id, code, name, type, subtype, is_system, active)
SELECT id, '2170', 'Inter-store Payables', 'liability', 'inter_ap', 1, 1 FROM tenants;

-- Phase 5 modules become available.
UPDATE modules SET availability = 'available'
 WHERE code IN ('sales', 'returns', 'trading', 'customers');

-- ---------------------------------------------------------------------------
-- 4b. journal_lines: extend party_type for inter-shop trade accounts ('shop')
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_jl_block_delete;
DROP TRIGGER IF EXISTS trg_jl_block_update;
CREATE TABLE IF NOT EXISTS journal_lines_v7 (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id    INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  side        TEXT NOT NULL CHECK (side IN ('debit','credit')),
  amount      TEXT NOT NULL,
  currency    TEXT NOT NULL,
  fx_rate     TEXT,
  amount_func TEXT NOT NULL,
  memo        TEXT,
  party_type  TEXT CHECK (party_type IS NULL OR party_type IN ('customer','supplier','partner','shop')),
  party_id    INTEGER
);
INSERT INTO journal_lines_v7 (id, entry_id, account_id, side, amount, currency, fx_rate, amount_func, memo, party_type, party_id)
  SELECT id, entry_id, account_id, side, amount, currency, fx_rate, amount_func, memo, party_type, party_id FROM journal_lines;
DROP TABLE journal_lines;
ALTER TABLE journal_lines_v7 RENAME TO journal_lines;
CREATE INDEX IF NOT EXISTS idx_jl_entry ON journal_lines(entry_id);
CREATE INDEX IF NOT EXISTS idx_jl_account ON journal_lines(account_id);
CREATE TRIGGER IF NOT EXISTS trg_jl_block_delete
BEFORE DELETE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) IN ('posted','reversed')
BEGIN
  SELECT RAISE(ABORT, 'posted_entry_immutable');
END;
CREATE TRIGGER IF NOT EXISTS trg_jl_block_update
BEFORE UPDATE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) IN ('posted','reversed')
BEGIN
  SELECT RAISE(ABORT, 'posted_entry_immutable');
END;
