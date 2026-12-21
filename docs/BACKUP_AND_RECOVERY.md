# Backup & Recovery

NiK Smart Count stores everything that matters in one SQLite database file
(`DATABASE_PATH`, default `./data/nsc.db`) plus the file system only for
static assets. Backups therefore snapshot that single file — consistently,
integrity-checked, and (recommended) encrypted.

## What a backup contains

- **Full database**: schema, migrations state, all tenants' data, documents
  (invoice PDFs and templates are stored inside the database), audit logs,
  settings, notifications, scheduler state.
- Taken with SQLite `VACUUM INTO` — an atomic, WAL-safe consistent snapshot;
  the live database is never locked for writers during the copy.
- The snapshot is written **encrypted** (AES-256-GCM, key derived from
  `BACKUP_ENCRYPTION_KEY` via scrypt) when the key is configured, then the
  plaintext intermediate is deleted immediately.
- A **sha256** hash of the final file and a `PRAGMA quick_check = ok` result
  are recorded with every run in the `backup_runs` table (history), readable
  through the owner-only Backups API (below).

## Scheduled backups

- The scheduler job **`backup`** runs daily at the configured time
  (business time zone; default **03:30**). In multi-tenant deployments it
  executes once per cycle from the lowest-numbered active tenant.
- Configure with `PUT /api/owner/backups/config`
  `{enabled, time, keepDays, retainCount}` (owner role), stored as the
  global `backup` setting; current values come back from
  `GET /api/owner/backups`.
- A failed run is recorded with `status='failed'` and raises a **critical
  notification** ("Backup failed") for owners (visible in the owner panel's
  notifications feed).

## Manual (authorized) backups

`POST /api/owner/backups` — **owner role only** (staff/manager get 403).
Creates a backup immediately, records history, applies retention, and writes
an `backup.created` audit entry.

## Integrity verification

`POST /api/owner/backups/verify` `{ "file": "...", "sha256": "..." }`

1. recomputes sha256 of the stored file (must match the recorded hash),
2. decrypts it (authenticated decryption — any tampering fails here),
3. opens the decrypted copy read-only and runs `PRAGMA quick_check`.

`ok: true` only if all three pass. Tampered or truncated files fail safely.

## Retention

After every backup the newest files are kept and older ones deleted when they
exceed **either** `keepDays` age **or** `retainCount` count (defaults: 30 days
/ 30 files). History rows in `backup_runs` are kept even after the file is
pruned (`fileExists: false` in the listing).

## Restore

### Verification drill (safe, always available)

```bash
curl -b cookies.txt -X POST http://localhost:3000/api/owner/backups/restore \
  -H 'Content-Type: application/json' -d '{"file":"nsc-backup-….nsbk"}'
```

`POST /api/owner/backups/restore` `{ "file": "..." }` decrypts the backup
into **`<file>.restored.db` next to the backup** and reports
`quickCheck` + row counts for key tables. It **refuses to write to the live
database path** (hard guard) and never modifies production data. Use this
after every backup change and during periodic DR drills.

### Actual recovery (production)

Recovery replaces the live file — do it only with the server **stopped**:

```bash
# 1. stop the application (systemctl stop nik-smart-count / Ctrl-C)

# 2. verify the chosen backup (POST /api/owner/backups/verify, or run the
#    restore drill and read ok:true from the result)

# 3. move the current database aside (do not delete)
mv data/nsc.db data/nsc.db.broken-$(date +%Y%m%d)
mv data/nsc.db-wal data/nsc.db-wal.broken 2>/dev/null || true
mv data/nsc.db-shm data/nsc.db-shm.broken 2>/dev/null || true

# 4. decrypt the backup into place (drill file or raw snapshot)
cp backups/<backup>.nsbk.restored.db data/nsc.db      # after a restore drill
#    or: decrypt manually if you keep raw .nsbk files

# 5. start the application — migrations re-apply automatically if needed
npm run migrate && NODE_ENV=production npm start

# 6. verify: GET /api/owner/backups shows the history; the accounting
#    reconciliation endpoint reports balanced: true
#    (GET /api/accounting/statement-reconciliation)
```

Documents (invoice PDFs) live inside the database, so they are restored with
it — no separate document store exists.

## Configuration reference

| Variable | Meaning |
| --- | --- |
| `BACKUP_DIR` | where `.nsbk` files are written (default `./backups`) |
| `BACKUP_ENCRYPTION_KEY` | passphrase ≥16 chars; **set in production** — without it snapshots are stored in plaintext (recorded as `encrypted: false`) |

`backups/`, `*.nsbk`, `*.restored.db` are git-ignored.

## What is NOT covered

- The `.env` file and TLS certificates — back them up with your normal
  server/config backup (they contain the session and backup keys; store them
  separately with equal care).
- Point-in-time replication: SQLite backups are snapshots; transactions
  committed after a snapshot are not in it.
