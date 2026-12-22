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
  **Reference:** user-supplied dashboard mock (2026-12-22) — light-gray page background,
  white rounded app shell with a floating dark-navy icon rail (narrow, icon-only nav),
  navy primary `#171c2a`, pastel-pink accent `#ffd9e0`, soft white cards with large
  radii, navy pill buttons/inputs/badges, bold navy headings; dark theme uses forced
  light accents (`#9db1ff`) for readability.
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

## Phase 4 Decisions — Products, Inventory, Purchases & Suppliers

- **No separate accounting engine:** every Phase 4 money movement posts through the Phase 3
  `postJournal` (exact BigInt scale-6 decimals, open-period enforcement, per-tenant entry
  numbers, immutability triggers). Inventory value lives in account 1200; tests assert
  GL 1200 = stock-ledger value after each flow.
- **Single schema (migration `005_products_purchases.sql`):** product_categories (+
  `spec_schema`), products (+ brands/models/variants/barcodes/QR/images/condition/
  valuation_method/track_serials/min_stock), suppliers (+contacts, price history),
  warehouses, stock_levels/stock_layers/stock_movements, stock_adjustments (+lines),
  stock_transfers (+lines), stock_counts (+lines), stock_reservations, serial_numbers,
  purchase_orders, purchases (+lines/expenses/attachments), goods_receipts, supplier
  advances (account 1150).
- **Dynamic forms by category:** `spec_schema` is a JSON list of `{key,label,type,required}`
  with **snake_case keys** (`battery_health`, `serial_number`, `ddr_generation`, …) — the
  client renders forms from the schema; the server validates product `spec` against it
  (unknown key / missing required → 400 `invalid_spec`). Six default categories (laptop,
  gpu, ram, storage, cpu, accessory) + the default warehouse are seeded idempotently by
  `ensureInventoryDefaults`.
- **Serial discipline (Phase 4 audit fix, 2026-12-19):** for `track_serials` products every
  quantity movement must name its units. Purchases, adjustments and transfers require
  `serials` with exact length (`serials_required` / `serial_qty_mismatch`), validated
  inside the transaction (exists + `in_stock` + this product + this warehouse →
  `serial_not_found` / `serial_not_in_stock` / `serial_wrong_warehouse`). Issues retire the
  row to **inactive history** (`status='retired'`, `active=0` — the partial unique index
  covers only `active = 1`, so a written-off serial may legitimately re-enter as a fresh
  active row); receipts **upsert** (reactivate a dormant row or INSERT with warehouse/
  condition/ownership/cost/source — never a silent no-op). Physical counts reject any
  nonzero variance on serialized products (`serial_count_requires_adjustment` — count lines
  carry no serials, so discrepancies must go through adjustments); zero-variance
  confirmation counts remain allowed. Duplicate **active** serial → 409 `serial_duplicate`,
  backed by the DB partial unique index.
- **Landed cost:** eligible acquisition expenses (freight/customs/loading/insurance/other)
  allocate to purchase lines (remainder to the last line) and capitalize into stock value —
  20,000 + 500 + 200 = 20,700 AFN is the tested example; ineligible expenses post to the
  P&L. Purchase posting is one transaction: stock layers/levels + supplier balance (2100) +
  cash/register + journal entry, rolled back as a whole.
- **Valuation:** FIFO layers (default), weighted average, or specific-ID (serial `cost`)
  per product; transfers conserve value exactly; non-owned stock (custody/consignment) is
  always valued at 0 and never touches 1200.
- **Supplier advances:** account **1150** (asset); issuance Dr1150 / Cr cash, application
  Dr2100 / Cr1150 — excluded from AP open items so advances never mask invoice balances.
- **Route authorization:** `/api/inventory`, `/api/purchases`, `/api/suppliers` each use
  `requireAuth` + `requireRole('owner','manager')` + `requireModule(<code>)`; validation
  failures are stable snake_case codes with 400/404/409 statuses.
- **Purchase attachments:** ≤10 items, each a `data:image/…;base64` URL ≤60,000 chars with
  a non-empty name ≤100 chars (same convention as expense attachments); remote URLs are
  rejected and never fetched.
- **Phase 4 requirements audit (2026-12-19) — three verified defects fixed:**
  (1) the supplier statement converts **foreign-currency advances** to functional at
  their payment-date FX rate (they used to vanish from `advances.total` while their
  applied share still counted → negative balances); (2) non-owned (**custody/consignment**)
  stock no longer routes through `consumeLayers` — it has no cost layers, so returns and
  transfers out used to409 `insufficient_stock`; non-owned issues now leave at value 0
  and never touch account 1200; (3) **suppliers/categories/warehouses PATCH** validate
  the whole payload before applying anything, so a later field's 400 can no longer leave
  earlier fields changed. Regression tests added (suite 123 → **127/127**).

## Phase 5 — Sales, Returns & Quick Trading (2026-12-19)

- **Migration `006_sales_trading.sql`:** customers, shops, sales + sale_lines,
  customer_payments (+ FIFO allocations), quotations + lines, sales_returns
  (+lines with `disposition` sellable|open_box|used|defective|repairable|supplier_return
  + `restock_condition`), purchase_returns (+lines), quick_trades (11 `trade_type`s,
  stored derived figures, `settlement_status`), stock_reservations `+customer_id/sale_id`,
  **stock_movements rebuild** (adds `sale/return/trade_*` kinds), **journal_lines rebuild**
  (adds party `'shop'`), account backfill **1170 / 2150 / 2170**, module availability for
  `sales|returns|trading|customers`. Each file runs once (`schema_migrations`).
- **Sales engine (`server/src/sales.ts`):** cash/credit/partial/installment, retail vs
  wholesale channel, split payments per register, tendered→change (cash may cover only
  `total − tradeIn`), trade-in receipt (Dr1200), order discount pro-rata into revenue,
  suspended drafts (no stock/journal until `POST /:id/complete`), idempotent `client_ref`,
  **one journal per sale** (Dr registers + Dr1200 trade-in + Dr1100 AR residual /
  Cr4100+Cr4200 revenue + Dr5100/Cr1200 COGS), `paid_func` stored functional.
  Walk-in customer (`WALKIN`) is seeded lazily — guarded by code, not "any customer exists".
- **Customer AR:** payments Dr register / Cr1100 with FIFO `allocateToSales`; advances
  Dr register / Cr2150 with `applyCustomerAdvance` (Dr2150/Cr1100 per sale); statements =
  AR open items (kind `ar` → customers) + 2150 balances.
- **Returns (`postSaleReturn` / `postPurchaseReturn`):** cumulative qty caps per
  sale/purchase line (409 `return_exceeds_sold` / `return_exceeds_purchased`), disposition
  → restock mapping where **defective/repairable/supplier_return never re-enter sellable
  stock**, warranty returns reactivate sold serials (`restoreSerials`), exchanges post the
  replacement sale inside the **same transaction**, purchase returns settle via AP debit
  note or cash refund at carrying value; returned serials retire to inactive history.
- **Quick Trading (`server/src/trading.ts`):** all 11 types in one atomic document —
  buy/credit+resell (Dr1200/Cr2170 + full sale legs), custody/consignment (value 0,
  **history only** — Example B), commission sale & agent direct-delivery (Cr4900 only,
  never Cr4100 — Example C, `below_owner_price` guard), supply out/return (1170 party
  shop), direct delivery principal/agent, inter-store exchange (both sides), settlements
  (Dr2170/Cr1010 or Dr1010/Cr1170 — directions never netted). `direct_expenses` posts
  Dr6900/Cr1010; **contribution = margin − expenses** is stored/reported, never an account
  and never called net profit. Pending custody/consignment/supply guards exclude the
  current row. Money math is exact: SQLite `SUM()` on TEXT decimals is never used —
  totals reduce in JS with `decAdd`.
- **Visibility:** `/api/sales` + `/api/customers` = owner/manager/**staff** (staff responses
  strip `totalCost`/`grossProfit`/`cogs`); `/api/returns` + `/api/trading` = owner+manager;
  each router also runs `requireModule`, `ensureAccountingDefaults` and
  `ensureInventoryDefaults`. POS helpers: `GET /api/sales/pos/lookup` (barcode|serial|q,
  channel default price, stock, **no cost**) and `/pos/recent` (last customers + top
  products 30d). `purchase-cost/profit visibility restricted to authorized users`.
- **Phase 5 requirements audit:** tendered-vs-trade-in rule (`tendered ≥ total − tradeIn`),
  `ensureCustomersDefaults` seeded by WALKIN code, serial-return guard accepts only
  `sold` serials, `receiveOwned` passes **total** value to `receiveStock` (per-unit only to
  serial rows), pending guards exclude the current trade row, shop-statement payable is
  credit-positive, commission rows excluded from headline revenue.
- **Phase 5 audit fixes (2026-12-19):** `stripSale` now strips `cogs` + `margin` (staff
  POST leak — it previously deleted only GET-detail keys `totalCost`/`grossProfit`);
  `GET /api/trading/:id` dead `listQuickTrades`/`void result` removed;
  customer-statement `advanceBalance` is an exact `decAdd`/`decSub` reduce over
  `journal_lines.amount_func` (no float sums). New executed tests: multi-currency sale at
  FX (document vs functional legs + statement), split payments across two registers,
  tendered → change, suspended draft + trade-in completion.

- **Phase 6 — Business Administration & Specialized Services (2026-12-19):**
  migrations 007 + 008 (10 admin/service tables, 3 modules available, movement-kind
  CHECK extended with `repair`/`warranty_replacement`); accounts 1510/2180/2190 added.
  Engines: `payroll.ts` (salaries, advances, accrual→settlement, performance),
  `warranty.ts` (serial cards, auto post-sale/purchase registration, claims,
  replacement with continuation expiry), `repairs.ts` (8-state workflow, parts
  consumption + revenue journal at paid, sensitive-data redaction), `pcbuilder.ts`
  (inventory quotations, spec compatibility with unverified/conflict states, convert
  to sale). Routes: employees, warranties, repairs, pc-builds; customers/suppliers
  extended (history endpoints, categories, price overrides, price-compare).
  Tests: 5 new files / 34 tests → full suite **209/209**, typecheck 0.
  Defects fixed en route: sales default-price `''` fall-through, salary history SQL
  ambiguity, missing due-path accrual, movement-kind CHECK (008).
  Audit pass: added `PATCH /api/employees/:id` (profiles were write-once) and made
  `/api/warranties/suppliers/:id/claims` return actual claims; suite 210/210.
  Next: Phase 7 — UI/forms/visual verification against these APIs.

## Phase 7 — Dashboards, Reports, Invoices & Printing (2026-12-20)

- **Modules**: `reports` + `invoices_pdf` flipped to available in `009` (16/18 shipped;
  remaining unavailable: `notifications`, `pwa_offline`).
- **Reconciliation rule**: every financial report derives from `statements.ts` /
  posted journals (`openItems`, `trialBalance`, `incomeStatement`, `balanceSheet`,
  `cashFlow`, `valuationReport`) — report totals must equal ledger balances; tests
  assert GL↔trial-balance, aging↔open items, valuation↔1200, IS↔balance-sheet.
- **Exact decimals**: no SQLite SUM/REAL over TEXT money — all folds use
  `decAdd/decSub/decMul`; `profit-by-product`/`best-selling` re-fold rows exactly
  after grouping; FX-currency sales are excluded from functional revenue with a
  `meta` note (no ratio rounding drift).
- **RTL**: do NOT pre-reverse Persian strings — fontkit/pdfkit emit visual order
  (probe-verified). RTL assertions compare space-stripped extraction and must avoid
  لا ligatures (lam-alef extracts as a joined form).
- **Paper sizes**: A4595.28×841.89, A3, A5,80mm=226.77pt wide,58mm=164.41pt wide,
  custom = mm×72/25.4; MediaBox asserted in tests.
- **Invoice identity**: unique `(tenant, doc_type, doc_ref)` — one stored document
  per record; number/date frozen at first generation; `template_snapshot` records the
  design used; `force` re-render updates bytes + snapshot but keeps the original number.
- **Sales hook**: completed sales auto-generate invoices (POST /, /:id/complete,
  quotation convert) — module-gated, idempotent, errors logged never surfaced.
- **capital_events is never written by the app** — capital/drawings/partner reports
  read party-tagged journal lines and `source_module IN (capital, distribution, drawings)`.
- **UI**: OwnerPanel tabs (dashboard/reports/invoices) + inline quick-action forms
  hitting real APIs; charts are SVG (`charts.tsx`, no chart lib); exports via blob
  downloads; i18n key parity enforced (120 new keys ×3 locales).
- **Dev preview**: vite dev (`allowedHosts: true`) proxies `/api` → API on3000;
  seed credentials `owner@demo.local` / `ChangeMe123!` (and `admin@office4.local`).

## Phase 7 audit fixes (2026-12-21)

- Debit notes = documents over **purchase returns** (`DBN-` + return_no; the app
  has no other debit-note entity) — supplier-side counterpart of credit notes.
- `fontFamily` designer value: `auto` (locale-driven, default) | `vazirmatn`
  (forces RTL face) | `helvetica` (forces Latin) — sanitized whitelist.
- Reports print export = print-friendly HTML window + `window.print()` (user
  gesture); invoice auto-print = `printPdf` on reprint/quick-sale when
  `printPreferences.autoPrint` is true.
- General Ledger `balance` column is only computed for a single-account query.
- Added report filters: UI customer/supplier/warehouse/category/product selects;
  server warehouse (sales, stock-aging) + product/category (slow-moving).

---

## Phase 8 context (2026-12-19)

- **Modules**: all18/18 available — `notifications` + `pwa_offline` now ship
  (migration010). Office-4 announcement delivery is complete (fan-out on
  publish/re-activation, dedupe per user).
- **Automation config**: stored under tenant setting key `automation`
  (validated by `sanitizeAutomation`); business time zone from `general.timeZone`
  (default `Asia/Kabul`); scheduler state in `scheduler_state` (persistent,
  restart-safe), manual runs via `POST /api/automation/run {job?, at?}`
  (owner, time-travel for tests); production ticker every5min
  (`SCHEDULER_TICK_MS`, `0` disables).
- **Jobs**: `customer_debts` (daily/weekly/thursday + min amount),
  `debt_summary_thursday` (summary time, dow=4), `supplier_reminders`,
  `interstore_reminders`, `low_stock`, `rent_morning`/`rent_evening`
  (due−7d window, default08:00/17:00, stops when a paid rent expense exists),
  `salary_reminders`, `alerts` (warranty, repairs, slow-moving, unusual
  expense ≥3×30d avg, below-cost via `sale_lines.cogs`, failed backups,
  ≥3 failed logins/day/email).
- **Outstanding balances** everywhere = `total_func − paid_func` (the same
  figure `customers.ts` reports); stock = `stock_levels` (+`stock_layers`
  value); quick trades are one row per line (`settlement_status`, `trade_date`).
- **BI**: `/api/bi/{profitability,turnover,dead-stock,purchasing,
  supplier-prices,trends,cashflow,risk,expense-anomalies}` — every item
  carries `kind: actual|estimate`; `/api/bi/assistant` GET-only rule-based
  (`readOnly: true`), no AI provider.
- **Sync**: `POST /api/sync/operations {idempotencyKey≥8, opType sale|expense,
  clientId, payload}` → `{replayed, status, result}`; conflict →409
  `sync_conflict`. Client queue: `client/src/offline.ts` (OfflineQueue).
- **PWA assets**: `client/public/{manifest.json, sw.js, logo-app.png(512×341),
  favicon.png(96×64), logo-creator.png(420×496)}`; registration in
  `main.tsx`; About tab is the fifth/final Owner-Panel nav item; version
  read from root `package.json` (`0.1.0`).
- **i18n**:381 keys ×3 (en=fa=ps), +33 Phase-8 keys.

---

## Phase 9 — Release checkpoint (final)

- **Product**: NiK Smart Count — Simple Store Management System
  **Developer: Ahmad Najeem Nik** · version `0.1.0` (root `package.json`).
- **Gate**: **READY FOR RELEASE** — all gate criteria verified; residual
  risks listed in `docs/RELEASE_CHECKLIST.md` (no fabricated zeros).
- **Tests**: **306/306 across25 files** (incl. Phase10 master-e2e + optional-MFA login + cookieless session fallback + release-gate accounting
  invariants, security regression, backup/restore drill, performance smokes);
  typecheck0 ×2; `vite build` ok; i18n382 keys ×3 parity.
- **New this phase**: `server/src/backup.ts` (encrypted snapshots, verify,
  restore drill, retention), owner backup API + `backup` scheduler job,
  reset-token log fix, seed production guard, complete `.env.example`,
  `docs/` production set (install/deploy, admin, owner, accounting, API,
  backup & recovery, release checklist), README rewritten.
- **Dependencies**: vitest4.1.12 (advisories cleared); `npm audit` =1 high
  (`xlsx`, no fix, write-only usage — documented).
- **Persistence**: SQLite WAL (`DATABASE_PATH`), migrations001→010, backup
  history in `backup_runs`, restore verified against a separate file.
- **Branch**: work continues on `arena/2bfbeb17-nsc-techknology`.

### Phase 9 audit addendum
- Doc/UI mismatches fixed (owner guide, backup guide, API doc, deploy
  liveness probe); concurrent-sales regression added → **295/295**; Phase10 master E2E (A–S, Office4 control, trading edges) → **298/298**.
- Known scope (unchanged): management screens for inventory/customers/
  repairs/warranty/payroll/ledger/automation/backups are API-driven — the
  panel ships Overview/Dashboard/Reports/Invoices/About quick-entry flows;
  guides now state this explicitly.

- **Login UI removed (client):** no sign-in/forgot-password screens in
  either preview; the entry page of both is the dashboard (owner `/owner`,
  Office 4 `/office4/dashboard`) via the portal's silent sign-in;
  `/office4/login` and `/forgot-password` redirect to the dashboards;
  sign-out/session-expiry reloads straight back in. Server auth API and
  enforcement untouched (suite **306/306 ×25** after the change).

- **AUTH_DISABLED=1 (temporary):** the preview API currently runs with
  login services offline — login/MFA/reset endpoints 404,
  `requireAuth`/`requireRole` admit a synthetic first-tenant `owner`
  identity, audit writes skipped — so the design and features can be
  reviewed without credentials. Unset the variable to restore all
  services (code paths intact, default enforcement test-covered).
  Suite **306/306 ×25**.

- **Open-mode identity per portal:** preview portals send `x-preview-role`
  so Office 4 gets a `platform_admin` synthetic identity (fixes the
  forbidden-card on :5174) while the owner portal keeps `owner`; the hint
  is ignored when authentication is on. Owner panel gained a read-only
  **Modules** tab listing all 18 tenant modules. Suite **306/306 ×25**.

- **Design pass 2 (reference look):** dark navy page `#141824` with a
  floating light shell, reference-style module tile grid (circular pastel
  icons) showing all 18 modules on the owner Overview, pastel chips for
  quick actions, navy circle icon buttons, gray subtitles under page
  titles (i18n `pageLede`/`modulesLede` ×3). Suite **306/306 ×25**.
