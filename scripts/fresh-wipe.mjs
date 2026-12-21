/**
 * Preview tooling (session utility, not part of the app): reset a seeded
 * database back to a pristine FIRST-INSTALL state while keeping the two
 * issued preview accounts (owner + Office 4 admin) and all system/install
 * rows (schema, chart of accounts, modules, currencies, expense categories,
 * default cash register, product category templates).
 *
 * Usage: node scripts/fresh-wipe.mjs <db-path>
 */
import { DatabaseSync } from 'node:sqlite';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('usage: node scripts/fresh-wipe.mjs <db-path>');
  process.exit(1);
}

const KEEP_USERS = ['owner@preview.local', 'admin4@preview.local'];

// Business activity + user-created masters. Everything here is recreated by
// the app's idempotent ensure* defaults or by the first user action.
const DELETE_TABLES = [
  'sessions', 'password_resets', 'login_attempts', 'audit_logs', 'module_usage',
  'fiscal_periods', 'journal_entries', 'journal_lines',
  'register_movements', 'cash_closings', 'bank_reconciliations', 'reconciliation_items',
  'partners', 'capital_events', 'drawings', 'expenses', 'fx_rates',
  'products', 'product_variants', 'product_images',
  'product_brands', 'product_models',
  'warehouses', 'stock_levels', 'stock_layers', 'stock_reservations',
  'stock_counts', 'stock_count_lines', 'stock_adjustments', 'stock_adjustment_lines',
  'stock_movements', 'serial_numbers',
  'suppliers', 'supplier_price_history', 'supplier_payments', 'supplier_payment_allocations',
  'purchase_orders', 'purchase_order_lines', 'goods_receipts',
  'purchases', 'purchase_lines', 'purchase_expenses',
  'customers', 'customer_payments', 'customer_payment_allocations', 'customer_prices',
  'shops', 'sales', 'sale_lines', 'quotations', 'quotation_lines',
  'sales_returns', 'sale_return_lines', 'purchase_returns', 'purchase_return_lines',
  'quick_trades',
  'employees', 'salary_advances', 'salary_payments',
  'warranties', 'warranty_claims', 'repair_jobs', 'repair_parts',
  'pc_builds', 'pc_build_items',
  'invoice_documents', 'notifications', 'push_subscriptions',
  'sync_operations', 'backup_runs',
];

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = OFF');
db.exec('BEGIN IMMEDIATE');
try {
  // The schema enforces "posted entries are immutable" via triggers. This is
  // a whole-database reset, so lift those triggers inside the same transaction
  // and restore them verbatim before COMMIT (SQLite DDL is transactional —
  // any error rolls rows AND triggers back together).
  const jeTriggers = db
    .prepare(
      `SELECT name, sql FROM sqlite_master
        WHERE type = 'trigger' AND tbl_name IN ('journal_entries', 'journal_lines')`,
    )
    .all();
  for (const trg of jeTriggers) db.exec(`DROP TRIGGER "${trg.name}"`);

  const placeholders = KEEP_USERS.map(() => '?').join(', ');
  const users = db.prepare(`DELETE FROM users WHERE email NOT IN (${placeholders})`).run(...KEEP_USERS);
  let tables = 0;
  for (const t of DELETE_TABLES) {
    db.prepare(`DELETE FROM ${t}`).run();
    tables += 1;
  }
  // Non-system registers (created_by set) — the ensure* default stays.
  db.prepare('DELETE FROM registers WHERE created_by IS NOT NULL').run();

  for (const trg of jeTriggers) db.exec(trg.sql);
  const restored = db
    .prepare(
      `SELECT COUNT(*) c FROM sqlite_master
        WHERE type = 'trigger' AND tbl_name IN ('journal_entries', 'journal_lines')`,
    )
    .get();
  if (restored.c !== jeTriggers.length) throw new Error('trigger restore mismatch');
  db.exec('COMMIT');
  console.log(
    `fresh-wipe ${dbPath}: removed ${users.changes} user(s), cleared ${tables} tables, ` +
      `restored ${jeTriggers.length} immutability triggers`,
  );
} catch (e) {
  db.exec('ROLLBACK');
  throw e;
}

// Verification report
const expectZero = ['suppliers', 'customers', 'products', 'purchases', 'sales', 'sale_lines',
  'journal_entries', 'journal_lines', 'stock_layers', 'quick_trades', 'sessions', 'audit_logs',
  'fiscal_periods', 'expenses', 'partners', 'invoice_documents', 'shops', 'warehouses', 'fx_rates'];
let bad = 0;
for (const t of expectZero) {
  const c = db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
  if (c !== 0) { console.error(`FAIL ${t} = ${c}`); bad += 1; }
}
const users = db.prepare('SELECT email FROM users ORDER BY id').all().map((r) => r.email);
const regs = db.prepare('SELECT name, created_by FROM registers').all();
const keep = {
  tenants: db.prepare('SELECT COUNT(*) c FROM tenants').get().c,
  accounts: db.prepare('SELECT COUNT(*) c FROM accounts').get().c,
  modules: db.prepare('SELECT COUNT(*) c FROM modules').get().c,
  currencies: db.prepare('SELECT COUNT(*) c FROM currencies').get().c,
  expense_categories: db.prepare('SELECT COUNT(*) c FROM expense_categories').get().c,
  product_categories: db.prepare('SELECT COUNT(*) c FROM product_categories').get().c,
};
console.log('users:', users.join(', '));
console.log('registers:', JSON.stringify(regs));
console.log('kept install rows:', JSON.stringify(keep));
if (bad > 0 || users.length !== 2 || regs.length !== 1 || regs[0].created_by !== null) {
  console.error('FRESH-WIPE VERIFICATION FAILED');
  process.exit(2);
}
console.log('fresh-wipe OK');
db.close();
