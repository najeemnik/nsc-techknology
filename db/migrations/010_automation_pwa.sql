-- Phase 8: Automation, Notifications, PWA & Developer page.
UPDATE modules SET availability = 'available'
 WHERE code IN ('notifications', 'pwa_offline');

-- Persistent notification feed (in-app). dedupe_key is globally unique so a
-- scheduler/announcement run can never deliver the same notification twice.
CREATE TABLE IF NOT EXISTS notifications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER REFERENCES tenants(id) ON DELETE CASCADE,  -- NULL = platform-wide
  user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,    -- NULL = tenant broadcast
  category    TEXT NOT NULL,
  severity    TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warning','critical')),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  data        TEXT NOT NULL DEFAULT '{}',
  dedupe_key  TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  read_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_feed ON notifications(tenant_id, user_id, created_at);

-- Web Push subscriptions (PWA push "where supported").
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    TEXT NOT NULL UNIQUE,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);

-- Persistent backend scheduler state (survives restarts).
CREATE TABLE IF NOT EXISTS scheduler_state (
  job          TEXT PRIMARY KEY,
  last_run_at  TEXT,
  last_status  TEXT,
  last_error   TEXT,
  next_run_at  TEXT,
  runs         INTEGER NOT NULL DEFAULT 0
);

-- Controlled synchronization queue (offline drafts → server), idempotent by
-- (tenant, idempotency_key); payload_hash powers conflict detection.
CREATE TABLE IF NOT EXISTS sync_operations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  client_id       TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  op_type         TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  payload         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('applied','conflict','failed')),
  result          TEXT,
  error           TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  applied_at      TEXT,
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_sync_ops_client ON sync_operations(tenant_id, client_id, created_at);

-- External backup job results (failed-backup alerts read this table).
CREATE TABLE IF NOT EXISTS backup_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  status      TEXT NOT NULL CHECK (status IN ('ok','failed')),
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
