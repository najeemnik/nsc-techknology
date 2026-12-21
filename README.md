# NiK Smart Count — Simple Store Management System

**Developer: Ahmad Najeem Nik**

Full-stack store management: point of sale, inventory, purchases, customers &
suppliers, repairs & warranties, accounting (double-entry), payroll, reports &
PDF invoices, multi-shop quick trading, Office 4 platform administration,
notifications/automation, and an offline-capable PWA.

- **Client:** React 19 + Vite (SPA), light/dark themes, English / فارسی / پښتو (RTL)
- **Server:** Node.js + Express 5, TypeScript (ESM), `node:sqlite` (WAL)
- **Persistence:** SQLite database file + migrations in `db/migrations/`
- **Documents:** PDF generation (pdfkit + Vazirmatn for RTL), xlsx/csv exports

## Quick start (development)

```bash
npm install
cp .env.example .env          # then edit values (see below)
npm run migrate               # create/upgrade ./data/nsc.db
npm run seed                  # OPTIONAL demo tenant + Office 4 admin (dev only)
npm run dev                   # API + Vite dev server (port 3000)
```

Default seed credentials (**development only**, change immediately):
`owner@demo.local` / `ChangeMe123!` — Office 4: `admin@office4.local` (MFA, secret printed once by the seed).

## Production

```bash
npm ci
cp .env.example .env          # set SESSION_SECRET, COOKIE_SECURE=true,
                              # BACKUP_ENCRYPTION_KEY, VAPID keys
npm run migrate
npm run build                 # dist-server/ + dist-client/
NODE_ENV=production npm start # serves API + built client on PORT (default 3000)
```

Full instructions: [`docs/INSTALL_AND_DEPLOYMENT.md`](docs/INSTALL_AND_DEPLOYMENT.md).

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | watch-mode API + Vite dev server |
| `npm run build` | compile server (`tsconfig.server.json`) + client bundle |
| `npm start` | run the compiled server (serves API + `dist-client`) |
| `npm run migrate` | apply pending SQL migrations |
| `npm run seed` | **opt-in** demo data (refuses to run when `NODE_ENV=production` unless `FORCE_DEMO_SEED=1`) |
| `npm test` | full test suite (vitest: server + client) |
| `npm run typecheck` | server + client TypeScript checks |

## Environment (`.env`)

See [`.env.example`](.env.example) for the annotated list: `SESSION_SECRET`,
`COOKIE_SECURE`, `SESSION_TTL_HOURS`, `DATABASE_PATH`, `VAPID_*`,
`BACKUP_DIR`, `BACKUP_ENCRYPTION_KEY`, `SCHEDULER_TICK_MS`, `PORT`, `NODE_ENV`.
Secrets live only in `.env` (git-ignored) — never commit real values.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/INSTALL_AND_DEPLOYMENT.md](docs/INSTALL_AND_DEPLOYMENT.md) | install, build, run, reverse-proxy, updates |
| [docs/ADMIN_GUIDE.md](docs/ADMIN_GUIDE.md) | Office 4 platform administration |
| [docs/OWNER_GUIDE.md](docs/OWNER_GUIDE.md) | day-to-day business operation |
| [docs/ACCOUNTING_WORKFLOW.md](docs/ACCOUNTING_WORKFLOW.md) | double-entry flows, periods, reconciliation |
| [docs/API.md](docs/API.md) | REST surface, auth, roles, modules |
| [docs/BACKUP_AND_RECOVERY.md](docs/BACKUP_AND_RECOVERY.md) | backup, verification, restore drills |
| [docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md) | release gate, known limitations, residual risks |
| DEVELOPMENT_PROGRESS.md · TEST_RESULTS.md · SECURITY_NOTES.md · PROJECT_CONTEXT.md | phase-by-phase engineering record |

## Tests

`npm test` runs **305 tests across 25 files** (server API/integration + client),
covering accounting invariants, security, backup/restore, performance smokes,
PWA/offline, i18n parity, and every business module. See `TEST_RESULTS.md`.
