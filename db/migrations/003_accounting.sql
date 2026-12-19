-- Phase 3 — Accounting & Financial Engine (double-entry, exact decimals as TEXT)

CREATE TABLE IF NOT EXISTS currencies (
  code        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  exponent    INTEGER NOT NULL DEFAULT 2,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO currencies (code, name, exponent) VALUES
  ('AFN', 'Afghan Afghani', 2),
  ('USD', 'US Dollar', 2),
  ('EUR', 'Euro', 2),
  ('PKR', 'Pakistani Rupee', 2);

-- Chart of accounts (per tenant)
CREATE TABLE IF NOT EXISTS accounts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  subtype     TEXT NOT NULL DEFAULT 'other',
  parent_code TEXT,
  is_system   INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code)
);
CREATE INDEX IF NOT EXISTS idx_accounts_tenant ON accounts(tenant_id, type);

-- Fiscal periods (monthly, per tenant fiscal year)
CREATE TABLE IF NOT EXISTS fiscal_periods (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  start_date  TEXT NOT NULL,
  end_date    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_at   TEXT,
  closed_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, start_date)
);

-- Journal entries: posted rows are immutable (enforced by triggers below)
CREATE TABLE IF NOT EXISTS journal_entries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  entry_no      INTEGER NOT NULL,
  entry_date    TEXT NOT NULL,
  period_id     INTEGER REFERENCES fiscal_periods(id) ON DELETE SET NULL,
  description   TEXT NOT NULL,
  source_module TEXT NOT NULL DEFAULT 'manual',
  source_ref    TEXT,
  status        TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','reversed')),
  is_opening    INTEGER NOT NULL DEFAULT 0,
  reversal_of   INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  reversed_by   INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  posted_at     TEXT NOT NULL DEFAULT (datetime('now')),
  posted_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, entry_no)
);
CREATE INDEX IF NOT EXISTS idx_je_tenant_date ON journal_entries(tenant_id, entry_date);
CREATE INDEX IF NOT EXISTS idx_je_source ON journal_entries(tenant_id, source_module, source_ref);

CREATE TABLE IF NOT EXISTS journal_lines (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id    INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  side        TEXT NOT NULL CHECK (side IN ('debit','credit')),
  amount      TEXT NOT NULL,           -- original currency, exact decimal
  currency    TEXT NOT NULL,
  fx_rate     TEXT,                    -- rate to functional currency when currency <> functional
  amount_func TEXT NOT NULL,           -- functional-currency amount (balance basis)
  memo        TEXT,
  party_type  TEXT CHECK (party_type IS NULL OR party_type IN ('customer','supplier','partner')),
  party_id    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_jl_entry ON journal_lines(entry_id);
CREATE INDEX IF NOT EXISTS idx_jl_account ON journal_lines(account_id);

-- Immutability: posted (or reversed) journal data can never be deleted or silently modified.
CREATE TRIGGER IF NOT EXISTS trg_je_block_delete
BEFORE DELETE ON journal_entries
WHEN OLD.status IN ('posted','reversed')
BEGIN
  SELECT RAISE(ABORT, 'posted_entry_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_je_block_update
BEFORE UPDATE ON journal_entries
WHEN OLD.status = 'posted'
  AND NOT (NEW.status = 'reversed' AND OLD.status = 'posted' AND NEW.id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'posted_entry_immutable');
END;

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

-- Cash registers & bank accounts (each linked to a GL account)
CREATE TABLE IF NOT EXISTS registers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('cash','bank')),
  name            TEXT NOT NULL,
  currency        TEXT NOT NULL DEFAULT 'AFN',
  bank_name       TEXT,
  account_number  TEXT,
  account_id      INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  active          INTEGER NOT NULL DEFAULT 1,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS register_movements (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  register_id   INTEGER NOT NULL REFERENCES registers(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('receipt','payment','transfer_in','transfer_out','exchange_in','exchange_out','opening')),
  amount        TEXT NOT NULL,
  currency      TEXT NOT NULL,
  fx_rate       TEXT,
  counterparty  TEXT,
  entry_id      INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  movement_date TEXT NOT NULL,
  reconciled_at TEXT,
  recon_id      INTEGER,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_rm_register ON register_movements(register_id, movement_date);

CREATE TABLE IF NOT EXISTS cash_closings (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  register_id      INTEGER NOT NULL REFERENCES registers(id) ON DELETE CASCADE,
  date             TEXT NOT NULL,
  opening_balance  TEXT NOT NULL,
  computed_balance TEXT NOT NULL,
  counted_balance  TEXT,
  variance         TEXT,
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','locked')),
  locked_at        TEXT,
  locked_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (register_id, date)
);

CREATE TABLE IF NOT EXISTS bank_reconciliations (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  register_id       INTEGER NOT NULL REFERENCES registers(id) ON DELETE CASCADE,
  date              TEXT NOT NULL,
  statement_balance TEXT NOT NULL,
  ledger_balance    TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'reconciled' CHECK (status IN ('reconciled')),
  created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_recon_register ON bank_reconciliations(register_id, date);

CREATE TABLE IF NOT EXISTS reconciliation_items (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  reconciliation_id INTEGER NOT NULL REFERENCES bank_reconciliations(id) ON DELETE CASCADE,
  journal_line_id  INTEGER,
  type             TEXT NOT NULL CHECK (type IN ('matched','outstanding_deposit','outstanding_withdrawal')),
  description      TEXT,
  amount           TEXT NOT NULL
);

-- Partners & capital
CREATE TABLE IF NOT EXISTS partners (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  email             TEXT,
  ownership_percent TEXT NOT NULL DEFAULT '0',   -- exact decimal percent
  share_of_profit   TEXT NOT NULL DEFAULT '0',   -- exact decimal percent
  account_id        INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  active            INTEGER NOT NULL DEFAULT 1,
  created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS capital_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  partner_id  INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('initial','additional','distribution')),
  amount      TEXT NOT NULL,
  currency    TEXT NOT NULL,
  fx_rate     TEXT,
  event_date  TEXT NOT NULL,
  register_id INTEGER REFERENCES registers(id) ON DELETE SET NULL,
  entry_id    INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  notes       TEXT,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Owner's Drawings (never an expense)
CREATE TABLE IF NOT EXISTS drawings (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  owner_name   TEXT NOT NULL,
  amount       TEXT NOT NULL,
  currency     TEXT NOT NULL,
  fx_rate      TEXT,
  draw_date    TEXT NOT NULL,
  register_id  INTEGER NOT NULL REFERENCES registers(id) ON DELETE RESTRICT,
  reason       TEXT NOT NULL,
  notes        TEXT,
  entry_id     INTEGER REFERENCES journal_entries(id) ON DELETE SET NULL,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Expenses
CREATE TABLE IF NOT EXISTS expense_categories (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  code               TEXT NOT NULL,
  name               TEXT NOT NULL,
  kind               TEXT NOT NULL DEFAULT 'operating' CHECK (kind IN ('operating','capital','inventory')),
  account_code       TEXT NOT NULL,
  recurring_interval TEXT NOT NULL DEFAULT 'none' CHECK (recurring_interval IN ('none','daily','weekly','monthly','quarterly','yearly')),
  active             INTEGER NOT NULL DEFAULT 1,
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS expenses (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  category_id        INTEGER NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
  register_id        INTEGER REFERENCES registers(id) ON DELETE SET NULL,
  account_id         INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  amount             TEXT NOT NULL,
  currency           TEXT NOT NULL,
  date               TEXT NOT NULL,
  description        TEXT NOT NULL,
  kind               TEXT NOT NULL DEFAULT 'operating' CHECK (kind IN ('operating','capital','inventory')),
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','paid')),
  due_date           TEXT,
  recurring_interval TEXT NOT NULL DEFAULT 'none' CHECK (recurring_interval IN ('none','daily','weekly','monthly','quarterly','yearly')),
  notes              TEXT,
  attachments        TEXT,                       -- JSON [{name, dataUrl}] capped at 10 × 60k
  rejection_reason   TEXT,
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_at        TEXT,
  paid_at            TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_expenses_tenant_status ON expenses(tenant_id, status);

-- Historical FX rates (preserved forever; original currency kept on every line)
CREATE TABLE IF NOT EXISTS fx_rates (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  currency   TEXT NOT NULL,
  rate_date  TEXT NOT NULL,
  rate       TEXT NOT NULL,
  note       TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, currency, rate_date)
);

-- Phase 3 modules become available (real functionality now exists).
UPDATE modules SET availability = 'available'
 WHERE code IN ('accounting', 'cash_bank', 'expenses', 'capital_drawings');
