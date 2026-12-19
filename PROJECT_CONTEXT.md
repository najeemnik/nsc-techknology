# PROJECT_CONTEXT — NiK Smart Count

**Application:** NiK Smart Count — Simple Store Management System (حسابی هوشمند نیک — سیستم اداره ساده دوکان)
**Developer:** Ahmad Najeem Nik — احمد نجیم نیک
**Target:** Computer/laptop/electronics retailers in Afghanistan; later other retail verticals.

## Locked Decisions

- **Stack:** TypeScript everywhere. React 19 + Vite client, Express 5 API, Node 22 runtime.
- **Database:** ACID relational, parameterized SQL, migration files in `db/migrations/`. The
  `server/src/db.ts` adapter currently runs on Node's built-in SQLite (`node:sqlite`) because this
  environment has no PostgreSQL server; the schema is written in dialect-neutral SQL so it ports to
  PostgreSQL with a driver swap in `db.ts` + dialect touch-ups. No LocalStorage financial data —
  LocalStorage is used only for UI preferences (language, theme).
- **Multi-tenancy:** `tenants` table; every business user row carries `tenant_id`; platform
  (Office 4) users have `tenant_id IS NULL` enforced by CHECK. All business queries are
  tenant-scoped server-side; the API never accepts a tenant id from the client.
- **Auth:** scrypt password hashing, server-side sessions (HttpOnly cookie, HMAC-SHA256 token
  hashes keyed by `SESSION_SECRET` from `.env` via `server/src/env.ts`), TOTP MFA (RFC 6238,
  dependency-free) mandatory for Office 4 admins before any protected route — admins without an
  enrolled secret cannot log in, and MFA codes share the login lockout.
- **Two portals:** Business Owner login at `/` (no link to Office 4 anywhere in its UI);
  Office 4 login at `/office4/login`. Enforcement is server-side: role checks return 401/403,
  hiding the URL is explicitly not the control.
- **Transactions:** `withTransaction()` — BEGIN IMMEDIATE / COMMIT / ROLLBACK; audit rows are
  written in the same transaction as the action they describe (`server/src/audit.ts`).
- **i18n:** English default, Persian/Dari and Pashto RTL; centralized JSON resources
  (`client/src/locales/`), `dir` applied on `<html>`, instant switching, `Intl` formatting.
- **Design system:** single stylesheet `client/src/styles.css` — tokens (color/typography/spacing/
  radius/shadow/motion), light+dark themes, buttons, inputs, cards, tables, badges, sidebar,
  mobile drawer nav, loading/error states, `prefers-reduced-motion` support.
  **Reference:** `docs/design-reference.jpg` — pale-mint page background, white rounded app shell,
  dark-teal icon rail (narrow, icon-only nav), teal primary `#2e9e7f`, yellow accent `#f4d14f`,
  soft white cards with large radii, pill buttons/inputs/badges, bold headings.
- **Logos:** `client/public/logo-app.png` (app brand — rail/sidebar, login, favicon
  `favicon.png`), `client/public/logo-creator.png` (creator credit on login screens).
  Originals uploaded by the user; resized/optimized copies are what ship.

## Phase 2 Decisions

- **Module registry:** `modules` (18 planned business modules, all `unavailable` until
  built — never fake functionality) + `module_grants` (scope `tenant|role|user`, flags
  enabled/locked/hidden/readonly, JSON restrictions, `usage_limit`, `expires_at`).
  Effective = most specific scope wins wholesale; `requireModule()` middleware +
  `consumeModuleUsage()` are the backend enforcement points for Phase 3+ routers.
  Dependency graph validated on enable (409 `missing_dependencies`).
- **Settings:** `settings` table (scope `global|tenant`, JSON value). Keys: `design`,
  `general`. Global design applies to login + all panels; tenant scope stores
  `businessLogo` only. Client applies design via CSS variables (`client/src/design.ts`),
  honoring user-saved theme/language choices over configured defaults.
- **Password provisioning:** admin-created/reset passwords are server-generated, returned
  once (`oneTimePassword`), never stored or re-displayed; revoke-sessions on reset.
- **Accounts:** `tenants.user_limit` (enforced on user creation), `tenants.branch_limit`
  (stored; enforced when branches arrive), `users.expires_at` (enforced at login + session).
- **Announcements:** records + Office 4 CRUD now; delivery/notification pipeline is Phase 8.

## Environment Notes

- No PostgreSQL, no outbound package hosts other than npm registry; no browser automation
  (Playwright browsers cannot be downloaded) — visual/responsive checks are manual.
- Dev: `npm run dev` (API :3000, Vite :5173 proxying `/api`).
- Seed: `npm run seed` (demo tenant, owner, Office 4 admin with TOTP secret printed once).
- Tests: `npm test` (Vitest, in-memory DB, `server/tests/`).

## Phase Plan

Nine sequential phases (master brief). Accounting, purchases, sales, and all business modules are
out of scope until their phase instructions arrive. Phase 1 = foundation only.

## Phase 3 Decisions — Accounting & Financial Engine

- **Exact money math:** amounts stored as TEXT decimal strings; all arithmetic in
  `server/src/decimal.ts` (BigInt, scale 6, half-up rounding). No floating point anywhere in
  financial code paths. `isValidAmount` = positive ≤6dp; `isValidDec` also accepts negatives.
- **Double-entry core:** `server/src/accounting.ts` — `postJournal` validates (amounts, accounts,
  open period, exact `decCmp(sum debits, sum credits) === 0`) before writing; entry_no is
  per-tenant MAX+1 inside the transaction. `reverseJournal` posts a contra entry and flips
  status → `reversed` + `reversed_by`; `reversal_of` links the contra back to the original.
- **Immutability:** SQLite triggers block UPDATE/DELETE of posted/reversed `journal_entries` and
  their lines (`posted_entry_immutable`). Only status → `reversed` is permitted on an update.
  Reversal/adjustment is the only correction path; no permanent deletion.
- **Fiscal periods:** monthly from `settings.general.fiscalYearStart` (default 01-01),
  auto-created for the active fiscal year; `closePeriod` requires earlier periods closed first,
  posts a closing entry (P&L period activity → 3300 Retained Earnings) then locks the period.
  Posting into a closed period → 409 `period_closed`.
- **Currencies:** functional currency = global general setting (default AFN). Every journal line
  keeps original `amount` + `currency` + `fx_rate` (historical, per-tenant `fx_rates` with
  date-scoped lookup) and derived `amount_func` (balance basis). Currency exchange ties both
  legs exactly (target-amount mismatch vs functional currency → 400 `exchange_rate_mismatch`).
- **Module gating:** migration 003 flips `accounting`, `cash_bank`, `expenses`,
  `capital_drawings` to `available`; each Phase 3 router uses `requireModule(<code>)` behind
  `requireAuth` + `requireRole('owner','manager')` (staff/admin → 403; unavailable → 503;
  tenant-disabled → 403 `module_disabled`).
- **Defaults:** `ensureAccountingDefaults` is idempotent (fast-path when chart exists) — eager on
  `POST /api/office4/businesses` (inside the creation transaction) and lazy on every accounting
  route. Seeds the system chart (1010–6900), default Cash on Hand register, 8 expense
  categories, and the current year's periods.
- **Drawings vs expenses:** drawings post Dr 3200 / Cr cash (never an expense, never in the
  income statement); expense kinds: `operating` (category account), `capital` → Dr 1500 Fixed
  Assets (cash flow = investing), `inventory` → Dr 1200. Expense lifecycle:
  pending → approve (Dr expense / Cr 2100 AP) → pay (Dr AP / Cr register); reject from pending.
  Approve/pay auto-approve path posts both legs atomically.
- **Cash flow buckets** by source module: capital/drawings/distribution = financing, capex =
  investing, transfers excluded (opening + netChange === closing always), reversals inherit the
  original entry's classification via `reversal_of`; everything else operating.
- **AR/AP open items:** party-tagged journal lines (customer debit / supplier credit) with FIFO
  settlement allocation across receipts/payments/journal entries.
- **Statement services** (`server/src/statements.ts`): trial balance, income statement, balance
  sheet (throws if out of balance), cash flow, AR/AP open items, plus a machine-checkable
  `GET /api/accounting/statement-reconciliation`. UI deferred to Phase 7.
- **No invented tax rates or certification claims**; tax/legal settings remain the configurable
  general-settings fields from Phase 2 (`taxEnabled: false`, `taxRate: 0` defaults).
- **Audit amendments (2026-12-19):** migration `004_audit_fixes.sql` makes `reversed` journal
  rows fully immutable (only the posted → reversed transition is permitted); accounts with
  journal activity can never be deactivated (403 `account_in_use`); journal `side` is strictly
  validated; AR/AP open items ignore reversal entries entirely (`reversal_of IS NULL`) so a
  void never touches unrelated open documents; duplicate partner/register names → 409
  `name_taken`; cash counts and statement balances accept `0` (never negatives).
