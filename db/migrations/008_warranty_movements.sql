-- Phase 6: allow the warranty-replacement and repair-consumption movement kinds.
-- SQLite cannot alter a CHECK in place: rebuild the table with the extended kind list.
CREATE TABLE stock_movements_v8 (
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
     'trade_supply_out','trade_supply_return','trade_exchange_in','trade_exchange_out',
     'repair','warranty_replacement')),
  reason         TEXT,
  ref_type       TEXT,
  ref_id         INTEGER,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO stock_movements_v8
  (id, tenant_id, movement_date, warehouse_id, product_id, variant_id, condition, ownership,
   qty_delta, unit_cost, value_delta, kind, reason, ref_type, ref_id, created_by, created_at)
SELECT id, tenant_id, movement_date, warehouse_id, product_id, variant_id, condition, ownership,
       qty_delta, unit_cost, value_delta, kind, reason, ref_type, ref_id, created_by, created_at
FROM stock_movements;
DROP TABLE stock_movements;
ALTER TABLE stock_movements_v8 RENAME TO stock_movements;
CREATE INDEX IF NOT EXISTS idx_sm_tenant_date ON stock_movements(tenant_id, movement_date);
CREATE INDEX IF NOT EXISTS idx_sm_product ON stock_movements(tenant_id, product_id, warehouse_id);
