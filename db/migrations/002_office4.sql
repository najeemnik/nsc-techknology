-- Phase 2 — Office 4 central administration

-- Business limits + user account expiration
ALTER TABLE tenants ADD COLUMN user_limit INTEGER NOT NULL DEFAULT 5;
ALTER TABLE tenants ADD COLUMN branch_limit INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN expires_at TEXT;

-- Central module registry (planned modules registered as unavailable; no fake functionality)
CREATE TABLE IF NOT EXISTS modules (
  code          TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  category      TEXT NOT NULL,
  availability  TEXT NOT NULL CHECK (availability IN ('available', 'unavailable')),
  dependencies  TEXT NOT NULL DEFAULT '[]',
  sort_order    INTEGER NOT NULL DEFAULT 0,
  description   TEXT
);

-- Per-business / per-role / per-user grants. Most specific scope wins (user > role > tenant).
CREATE TABLE IF NOT EXISTS module_grants (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  module_code   TEXT NOT NULL REFERENCES modules(code) ON DELETE CASCADE,
  scope         TEXT NOT NULL CHECK (scope IN ('tenant', 'role', 'user')),
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role          TEXT CHECK (role IS NULL OR role IN ('owner', 'manager', 'staff')),
  user_id       INTEGER REFERENCES users(id) ON DELETE CASCADE,
  enabled       INTEGER,
  locked        INTEGER,
  hidden        INTEGER,
  readonly      INTEGER,
  restrictions  TEXT,
  usage_limit   INTEGER,
  expires_at    TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CHECK (scope = 'tenant' OR role IS NOT NULL OR user_id IS NOT NULL),
  CHECK (scope <> 'user' OR user_id IS NOT NULL),
  CHECK (scope <> 'role' OR role IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_grants_unique
  ON module_grants(module_code, scope, tenant_id, COALESCE(role, ''), COALESCE(user_id, 0));
CREATE INDEX IF NOT EXISTS idx_grants_tenant ON module_grants(tenant_id, scope);

-- Monthly usage counters for usage-limited modules
CREATE TABLE IF NOT EXISTS module_usage (
  module_code  TEXT NOT NULL REFERENCES modules(code) ON DELETE CASCADE,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  period       TEXT NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (module_code, tenant_id, period)
);

-- Centralized settings (global or per-tenant, JSON values)
CREATE TABLE IF NOT EXISTS settings (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scope       TEXT NOT NULL CHECK (scope IN ('global', 'tenant')),
  tenant_id   INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CHECK ((scope = 'global') = (tenant_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_settings_unique ON settings(scope, COALESCE(tenant_id, 0), key);

-- Office 4 announcements (delivery/notifications arrive in Phase 8)
CREATE TABLE IF NOT EXISTS announcements (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  audience    TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'owners', 'staff')),
  active      INTEGER NOT NULL DEFAULT 1,
  starts_at   TEXT,
  ends_at     TEXT,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Module registry seed: every planned business module, registered as unavailable.
INSERT OR IGNORE INTO modules (code, name, category, availability, dependencies, sort_order, description) VALUES
  ('inventory',        'Inventory',            'core',     'unavailable', '[]',                              10, 'Stock tracking and product catalog'),
  ('purchases',        'Purchases',            'trade',    'unavailable', '["inventory"]',                   20, 'Purchase orders and supplier receipts'),
  ('sales',            'Sales',                'trade',    'unavailable', '["inventory"]',                   30, 'Sales and checkout'),
  ('returns',          'Returns',              'trade',    'unavailable', '["sales"]',                       40, 'Customer and supplier returns'),
  ('trading',          'Inter-store Trading',  'trade',    'unavailable', '["inventory"]',                   50, 'Rapid trading between branches'),
  ('customers',        'Customers',            'parties',  'unavailable', '[]',                              60, 'Customer registry and history'),
  ('suppliers',        'Suppliers',            'parties',  'unavailable', '[]',                              70, 'Supplier registry and history'),
  ('accounting',       'Double-entry Accounting', 'finance', 'unavailable', '[]',                            80, 'Chart of accounts, journals, ledger'),
  ('cash_bank',        'Cash & Bank',          'finance',  'unavailable', '["accounting"]',                  90, 'Cash boxes and bank accounts'),
  ('expenses',         'Expenses',             'finance',  'unavailable', '["accounting"]',                 100, 'Expense recording'),
  ('capital_drawings', 'Capital & Drawings',   'finance',  'unavailable', '["accounting"]',                 110, 'Owner capital and drawings'),
  ('employees',        'Employees & Salary',   'people',   'unavailable', '[]',                             120, 'Employees, salaries, attendance'),
  ('warranty_repair',  'Warranty & Repair',    'service',  'unavailable', '["inventory"]',                  130, 'Warranty tracking and repair jobs'),
  ('pc_builder',       'PC Builder',           'service',  'unavailable', '["inventory"]',                  140, 'Custom PC configuration and quotes'),
  ('reports',          'Reports & Dashboards', 'insight',  'unavailable', '["accounting"]',                 150, 'Financial reports and smart dashboards'),
  ('invoices_pdf',     'Invoices & PDF',       'insight',  'unavailable', '["sales"]',                      160, 'Customizable invoices and PDF printing'),
  ('notifications',    'Scheduled Notifications', 'system','unavailable', '[]',                             170, 'Scheduled notifications (Phase 8)'),
  ('pwa_offline',      'PWA & Offline',        'system',   'unavailable', '[]',                             180, 'Installable PWA with offline support');
