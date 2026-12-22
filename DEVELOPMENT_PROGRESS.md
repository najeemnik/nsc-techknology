# DEVELOPMENT_PROGRESS — NiK Smart Count

## Phase 1 — Foundation (COMPLETE)

- [x] Architecture: TS monorepo-style layout — `client/` (React+Vite SPA), `server/` (Express API),
      `db/migrations/` (SQL migrations + `schema_migrations` runner), `server/tests/` (Vitest).
- [x] DB adapter with ACID transactions (`withTransaction`), WAL, FK enforcement.
- [x] Multi-tenant schema: tenants, users (role + tenant CHECK), sessions, password_resets,
      login_attempts, audit_logs.
- [x] Auth: scrypt hashing, server-side sessions (HttpOnly/SameSite cookie), session expiry,
      revocation on logout and on password reset, login rate limiting (5 fails / 15 min per email),
      audit trail for login/MFA/reset events.
- [x] Two portals: `/` Business Owner login (zero Office 4 links), `/office4/login` with mandatory
      TOTP MFA gate before any `/api/office4/*` route; role checks return 401/403 server-side.
- [x] Password recovery: request (generic response, no enumeration) + reset token (1h expiry,
      single-use, revokes sessions). Email delivery deferred (token logged server-side in Phase 1).
- [x] Owner panel `/owner` and Office 4 panel `/office4` — real tenant/session data only, no fake
      dashboard statistics; session-expiry handling returns user to login.
- [x] Design system in `client/src/styles.css` (tokens, components, light/dark, motion,
      responsive sidebar → mobile drawer).
- [x] i18n: en (default) / fa / ps, centralized resources, RTL `dir` switching, Intl formatting.
- [x] Security headers: CSP, X-Frame-Options DENY, nosniff, Referrer-Policy, no X-Powered-By.
- [x] Tests: `server/tests/foundation.test.ts` — 23 tests (see TEST_RESULTS.md).
- [x] Docs: PROJECT_CONTEXT.md, DEVELOPMENT_PROGRESS.md, TEST_RESULTS.md, SECURITY_NOTES.md.
- [x] Design refinement (post-upload): restyled to reference mockup (mint bg, white rounded shell,
      dark-teal icon rail, teal/yellow palette, pill controls); app logo wired into rail + login
      + favicon; creator logo credited on login screens; assets optimized (logo 207 KB, favicon 12 KB).

## Phase 1 Audit (2026-12-19) — verified against original requirements

Missing requirements found → fixed:
- `.env` was never loaded and `SESSION_SECRET` unused → `server/src/env.ts` loads `.env`
  (no new dependency); token hashes are now keyed HMAC-SHA256 with `SESSION_SECRET`
  (required in production).
- Design system lacked **Modals** → `Modal` component + overlay/dialog styles added.

Verified defects → fixed:
- Admin MFA could be bypassed when `mfa_enabled=0` → MFA now mandatory for all
  platform_admin logins; unenrolled admin gets 403 `mfa_not_enrolled`, no session created.
- `/api/auth/office4/mfa` had no brute-force lockout → reuses the 5-fail/15-min lockout;
  attempt timestamps now millisecond-precision so lockout is deterministic.
- Mobile drawer: `.scrim` existed in CSS but was never rendered and the drawer could not be
  closed → state-driven scrim + close on backdrop/nav click.
- Owner panel showed a meaningless "language = today's date" row and empty `created_at`
  → API returns `tenant.created_at`; bogus row removed.
- Password-reset requests left old tokens valid → new request invalidates prior unused tokens.
- Unknown-user logins skipped scrypt work (timing enumeration) → dummy-hash verification
  equalizes timing.
- SPA fallback served `index.html` for missing `/assets/*` (200 HTML) → now 404.
- Forgot-password toggle button was mislabeled in reset mode.

## Phase 2 — Office 4 Central Administration (COMPLETE)

- [x] **Dashboard** (`GET /api/office4/dashboard`): real DB-backed businesses (total/active/
      suspended), owners, active/disabled users, module registry + grant counts, recent
      administrative activities (audit log), failed logins (24h + recent), derived security
      alerts (lockouts, MFA/Office4 failures, suspended tenants, expired accounts), system
      health (uptime/Node/env/memory), database health (PRAGMA integrity_check, journal mode,
      size, migrations, tables), and charts from real aggregates (14-day registrations,
      14-day login attempts, users by role) with hand-rolled lightweight chart components.
- [x] **Business & user management**: create business + owner (one transaction, generated
      one-time password shown once), update/suspend (suspension revokes tenant sessions and
      blocks login), add users with **user-limit enforcement**, role/status/expiration editing
      (disabled/expired → sessions revoked, login blocked), secure admin-initiated password
      reset (generated password shown once, never stored/listed in plaintext), revoke
      sessions, login history (attempts + sessions), Office 4 admin self password change
      (current-password check, other sessions revoked). `tenants.user_limit`/`branch_limit`
      and `users.expires_at` added (migration 002).
- [x] **Module Control Center**: central registry of all 18 planned modules (registered
      `unavailable`, no fake functionality), per-business/per-role/per-user grants with
      enable, lock, hide, read-only, JSON feature restrictions, monthly usage limits, and
      expiration. Effective access = most specific scope wins (user > role > tenant).
      Backend enforcement: `requireModule()` middleware (503 unavailable / 403 disabled,
      readonly header), `consumeModuleUsage()` counter, dependency validation on enable
      (409 with missing deps). Exposed to businesses via `GET /api/owner/modules`.
      Historical records untouched when modules are disabled (gating only, never deletion).
- [x] **Design settings**: global design (app logo upload as capped data-URL, login
      background, primary/secondary colors, typography, default theme, sidebar style, border
      radius, animation preference, default language) + per-business logo; live preview
      panel before saving; applied at runtime via CSS variables (`client/src/design.ts`) on
      the login page and both panels; invalid colors/fonts/logos rejected server-side.
- [x] **General settings**: currency, exchange rates, time zone, date format, fiscal year,
      accounting policy, invoice numbering, tax config, print preferences, security
      policies, notification preferences — validated server-side, persisted in `settings`
      table, round-trip tested. Public endpoint `GET /api/settings/public` exposes design
      only (no secrets).
- [x] **Announcements**: `announcements` table + Office 4 CRUD/toggle interface (delivery
      lands in Phase 8 as specified).
- [x] Office 4 SPA: 6-page rail navigation (dashboard/businesses/users/modules/design/
      settings), responsive shell reused from Phase 1; i18n keys added in en/fa/ps.
- [x] Tests: `server/tests/office4.test.ts` (30 tests) — see TEST_RESULTS.md.

## Not Implemented (deliberately — future phases)

Accounting, purchases, sales, returns, inventory, inter-store trading, customers/suppliers,
cash/bank, expenses, employees, warranty/repair, PC Builder, reports/dashboards, invoices/PDF,
scheduled notifications, PWA/offline, Office 4 module-locking UI, tenant CRUD UI, email delivery.

## Next

Await Phase 2 instructions.

## Phase 3 — Accounting & Financial Engine (COMPLETE)

- [x] Migration `003_accounting.sql`: currencies (AFN/USD/EUR/PKR), per-tenant chart of
      accounts, fiscal periods, journal entries + lines, immutability triggers, registers,
      cash closings, bank reconciliations + items, partners, expense categories + expenses,
      FX rate history; finance modules flipped to `available`.
- [x] `server/src/decimal.ts`: BigInt scale-6 exact arithmetic (parse/add/sub/mul/div/cmp,
      half-up rounding, validation, formatting) — zero floats in money math.
- [x] `server/src/accounting.ts`: accounting defaults, open-period enforcement, `postJournal`
      (exact balance, FX, per-tenant entry numbers, atomic), `reverseJournal` (contra entry,
      no deletion), `closePeriod` (sequential lock + closing entry → 3300), FX lookup,
      default register helper.
- [x] `server/src/statements.ts`: trial balance, income statement, balance sheet, cash flow
      (opening + net = closing proof), AR/AP open items (FIFO), reconciliation flags.
- [x] Routers mounted at `/api/accounting` (owner/manager + `requireModule`):
      `accounting.ts` (chart, journal + reverse, periods + close, opening balances, statements,
      AR/AP, FX rates), `cash.ts` (registers, receipt/payment/transfer/deposit/withdrawal/
      exchange, daily closings + lock, reconciliation), `capital.ts` (partners, contributions,
      distributions, drawings), `expenses.ts` (categories, pending→approve→pay/reject,
      attachments capped at 10 × 60k data-URLs, kind-based classification).
- [x] New businesses get accounting defaults eagerly (hooked into
      `POST /api/office4/businesses`); lazy init on all accounting routes.
- [x] Tests: `server/tests/accounting.test.ts` (32 tests) — see TEST_RESULTS.md.
- [x] Docs updated (this file, PROJECT_CONTEXT, TEST_RESULTS, SECURITY_NOTES).

## Phase 3 Audit (2026-12-19) — verified against original requirements

Re-inspected the implementation (engine, statements, all four routers, migration + triggers)
rather than the completion report. Six defects were reproduced with failing tests, then fixed:
reversed-row immutability (migration `004_audit_fixes.sql`), account-deactivation guard for
all accounts with activity, strict journal `side` validation, AR/AP open items no longer
treated reversal contras as settlements, duplicate partner/register names → 409 instead of
500, and zero counted/statement balances accepted. Full suite: **100/100**; typecheck and
build clean; live spot-checks on :3000 passed. No missing Phase 3 requirements found;
statement UI remains deferred to Phase 7 by scope.

## Phase 4 — Products, Inventory, Purchases & Suppliers (COMPLETE)

- [x] Migration `005_products_purchases.sql`: product categories with dynamic `spec_schema`,
      products (brands/models/variants/barcodes/QR/images/condition/valuation method/
      serial tracking/min stock), suppliers (+contacts, price history), warehouses,
      stock levels/layers/movements, adjustments, transfers, counts, reservations,
      serial_numbers (partial unique index on active serials), purchase orders, purchases
      (+lines, eligible/ineligible expenses, attachments), goods receipts, supplier
      advances (account 1150).
- [x] `server/src/inventory.ts`: category-spec validation (snake_case keys), product CRUD
      with dynamic specs, brands/models/barcodes/QR/images (size+count caps), warehouses,
      stock levels with reserved/available, low-stock + slow-moving filters, value-
      conserving transfers (real `movementIds`), GL-backed adjustments (negative-stock
      guard), physical counts (snapshot → variance posting → lock), serial lifecycle
      (require → validate → retire-to-history / upsert-on-receipt), FIFO / weighted
      average / specific-ID valuation.
- [x] `server/src/purchases.ts`: cash/credit/partial purchases, PO → goods receive,
      landed-cost capitalization (remainder-to-last-line allocation), supplier payments
      (FIFO settlement), advances (issue/apply), price history, warranty, attachments,
      atomic stock + AP + cash + journal posting; `server/src/routes/suppliers.ts`
      profiles, contacts, purchase history, statement (services; UI stays deferred).
- [x] Routers mounted at `/api/inventory`, `/api/purchases`, `/api/suppliers` —
      `requireAuth` + `requireRole('owner','manager')` + `requireModule(...)`; Office 4
      module matrix now exposes 7 available modules; `statements.ts` AP open items know
      supplier advances (1150) and subledger accounts.
- [x] Tests: `purchases.test.ts` (14) + `inventory.test.ts` (13) covering every required
      scenario — see TEST_RESULTS.md. Full suite **127/127**, typecheck 0, build OK,
      `npm audit --omit=dev` 0 vulnerabilities (no new dependencies).
- [x] Phase 4 requirements audit (2026-12-19, brief re-read vs actual code): all required
      capabilities present (exact per-category spec fields, custody/consignment buckets,
      used-condition purchases, FX guard `fx_rate_required`, supplier history/statement/
      prices, PO → goods-received flow, FIFO/wavg/specific valuation, reservations,
      thresholds, slow-moving, authz + tenant scoping on all three routers). Three
      verified defects fixed with regression tests: foreign-currency advances dropped
      from supplier statement totals (live: `balance: -5700`); custody/consignment stock
      unissuable — `issueStock` hit `consumeLayers` on layer-less non-owned buckets
      (live:409 on return and transfer-out); suppliers/categories/warehouses PATCH
      applying valid fields before a later field's400 (live: name changed on a rejected
      payload). Live re-verify on :3000 green after fixes.
- [x] Phase 4 defects fixed (found by re-inspection + live smoke, each fixed then
      retested): missing `serial_numbers` migration object; `source_type`→`source`
      column naming; supplier code >20 chars; adjustment/count INSERTs missing
      `tenant_id`; `/stock/low` HAVING without GROUP BY; `written_off`→`retired` status;
      supplier advances counted as AP settlements; PO receive collapsing duplicate
      product lines; `GET /api/purchases/orders` shadowed by `/:id` (numeric guard +
      `next()`); transfer `movementIds:[0]` placeholder → real ids; **orphaned serials**
      (live-smoke finding): tracked-product purchases/adjustments/transfers now require
      exact serials with in-transaction validation, issues retire serials to inactive
      history so re-receipt works, positive adjustments upsert serial rows, and count
      variances on serialized products are rejected — regression test added.
- [x] Docs updated (this file, PROJECT_CONTEXT, TEST_RESULTS, SECURITY_NOTES).

## Not Implemented (deliberately — future phases)

Employees, warranty & repair **workflow** (warranty dates are stored on
serials/purchases/returns; no repair tickets yet), PC Builder, reports/dashboards UI
(statement **services** shipped in Phases 3–5: supplier, customer AR, shop statement,
quick-trading summary), invoices/PDF, scheduled notifications, PWA/offline, email
delivery, expense recurrence **scheduler** (interval is stored; no background job yet),
POS UI (barcode/keyboard/quick-entry form are Phase 7 — API affordances shipped in
Phase 5), shop management UI, multi-currency quick trades (functional-only by design).

## Next

Await Phase 6 instructions.

---

# Phase 5 — Sales, Returns & Quick Trading (2026-12-19)

- [x] Migration `006_sales_trading.sql` — customers, shops, sales/quotations/returns/
      quick_trades/customer payments tables, stock_reservations columns, stock_movements
      rebuild (new sale/return/trade kinds), journal_lines rebuild (party `'shop'`),
      accounts 1170/2150/2170 backfill, module availability for
      sales/returns/trading/customers. Applies automatically; verified on a fresh DB and
      over the existing Phase-4 database (posted journal rows preserved).
- [x] **Sales engine** — cash/credit/partial/installment, channel defaults, split
      register payments, tendered→change (covers `total − tradeIn`), trade-in receipt,
      pro-rata order discount, suspended drafts + complete/delete, quotations
      create/convert/cancel, idempotent `client_ref`, one balanced journal per sale,
      staff-safe results. POS `lookup` + `recent` endpoints (no cost exposure).
- [x] **Customer AR** — customer CRUD + statement (open items + advances), receipts with
      FIFO allocation, advances (2150) with apply-against-sales.
- [x] **Returns engine** — sales returns (credit note / cash refund / exchange) with
      cumulative caps, disposition→restock mapping (defective never sellable), warranty
      serial reactivation, exchanges nested in one transaction; purchase returns
      (AP debit note / cash refund) with per-line caps and serial retirement.
- [x] **Quick Trading engine** — all 11 types with automatic stock + accounting:
      Examples A/B/C verified (GP 2,500 → contribution 2,200 with expenses; custody =
      history only; commission via 4900 only), settlements never netted, shop statement
      (flows, pending custody, opening/closing 1170/2170, margins, commission),
      trading summary (contribution explicitly not net profit), exact-decimal totals.
- [x] Routers `routes/{customers,sales,returns,trading}.ts` mounted in `app.ts`
      (requireAuth + requireRole + requireModule + defaults middleware + audit).
- [x] Tests: **sales 19, returns 13, trading 12** — full suite **171/171**; office4
      expectations updated (11 modules, `pc_builder` 503 probe); typecheck 0; build OK.
- [x] Live smoke on :3000 — migration over existing data, shop/trade/journal/statement
      probes, guards (`serials_required`, `insufficient_stock`) behave.
- [x] Requirements audit fixes: tendered/trade-in rule, WALKIN-by-code seeding,
      sold-serial return guard, total-value receive, current-row-excluded pending
      guards, credit-positive payable statement, commission excluded from revenue,
      shops INSERT without nonexistent `notes` column, `p.sku`→`p.code`, no phantom
      `payments` table in sale detail.
- [x] Docs updated (this file, PROJECT_CONTEXT, TEST_RESULTS, SECURITY_NOTES).

## Phase 5 requirements audit (2026-12-19) — completed

- [x] Re-inspected the actual implementation (`routes/sales.ts`, `sales.ts`,
      `routes/customers.ts`, `routes/trading.ts`, `statements.ts`, `routes/returns.ts`,
      `purchases.ts`) against every Phase 5 requirement — not the completion report.
- [x] **Defect fixed — staff cost leak:** `stripSale` deleted `totalCost`/`grossProfit`/
      `marginPct` (keys only `GET /api/sales/:id` builds), but `postSale`,
      `loadSaleResult` (duplicate `client_ref` path) and `completeSuspendedSale` return
      `cogs` + `margin` → staff-role responses on `POST /api/sales`, `/:id/complete` and
      `quotations/:id/convert` carried functional purchase cost and margin.
      `stripSale` now deletes `cogs` + `margin`; the staff test asserts both are absent.
- [x] **Dead code removed:** `GET /api/trading/:id` executed an unused `listQuickTrades`
      (`const result` … `void result`) before its own inline row query.
- [x] **Exactness:** customer-statement `advanceBalance` summed `journal_lines.amount_func`
      with `Number()` floats → now an exact `decAdd`/`decSub` reduce (response is the
      exact decimal string).
- [x] **New tests executed (4):** USD credit sale at FX 70 (document-currency AR/revenue
      `20 USD`, `amountFunc 1400`, AFN COGS untouched, functional dr = cr proof, statement
      open item `1400.000000`); split payments across two registers (120 + 180 exact);
      tendered 500 / total 300 → change `200`, register receives only the total;
      suspended draft + trade-in completion (400 `trade_in_required` without re-supply,
      then cash `300 − 100 = 200`, both stock legs, balanced journal).
- [x] **Verified unchanged (no fix needed):** reservations fulfilled inside the sale
      transaction; sale returns require `sale_id` (404 without); defective/repairable/
      supplier-return never enter sellable stock (line-condition guard + restock mapping);
      open items and advances are exact-decimal; purchase returns cap cumulative quantities
      per referenced purchase line — `purchaseId` stays optional by design (unreferenced
      returns are bounded by the physical stock guard).
- [x] Full suite **175/175** (sales 19 → 23), typecheck 0, build OK.

## Phase 6 — Business Administration & Specialized Services (2026-12-19) — completed

- [x] **Migration `007_admin_services.sql`** — 10 tables (employees, salary_payments,
      salary_advances, salary_deductions, warranties, warranty_claims, repair_jobs,
      repair_parts, pc_builds, pc_build_items, customer_categories already existed;
      customer_prices extended) + modules `employees`, `warranty_repair`, `pc_builder`
      set available. **Migration `008_warranty_movements.sql`** — stock_movements CHECK
      rebuilt to admit `repair` and `warranty_replacement` movement kinds.
- [x] **Accounting:** SYSTEM_ACCOUNTS += `1510` Employee Advances, `2180` Accrued Payroll,
      `2190` Employee Withholdings; reuse of 6200/1010/1100/1200/4100/4200/5100/6700.
- [x] **Customer Management** (`routes/customers.ts`): email/currency/paymentTermsDays/
      category/notes on serialize + POST/PATCH (email format, paymentTerms 0–3650 days,
      category ≤60 chars); list `?category=` filter; GET `/:id/{sales,payments,installments,
      history,prices}` + POST `/:id/prices` (customer_prices upsert).
- [x] **Supplier Management:** GET `/api/suppliers/price-compare?productId=` — latest quote
      per supplier, `costFunc = unit_cost × fx`, sorted ascending, `best` first.
- [x] **Employees & Salaries** (`payroll.ts`, `routes/employees.ts`): profiles + role/
      permissions + performance (attributed sales → revenue + commission %); salary
      payments with bonuses/commissions/authorized deductions; advances (Dr1510/Cr1010);
      pay-now journal Dr6200 gross / Cr1510 recovery / Cr2190 withholding / Cr1010 net;
      **due-path accrual Dr6200 / Cr2180** then settle Dr2180 / Cr1010; client_ref
      idempotency; outstanding endpoint (due salaries + active advances).
- [x] **Warranty** (`warranty.ts`, `routes/warranty.ts`): serial cards with
      store/manufacturer/supplier types; auto store card per serial after a completed sale
      (product warranty months > 0); manufacturer card on purchase receipt (line terms);
      manual supplier coverage (dup → 409 `warranty_exists`); claims
      (`repair|replace|refused`) with claim counts and effective expiry (`expired`);
      replacement issues a spare serial (assertIssuable → issueStock `warranty_replacement`
      → sold), posts Dr6700/Cr1200, and opens a continuation card keeping the ORIGINAL
      expiry; supplier claims view `GET /api/warranties/suppliers/:id/claims`.
- [x] **Repairs** (`repairs.ts`, `routes/repairs.ts`): full workflow received → diagnosed →
      estimate → approved → repairing → testing → paid → delivered (+ cancel); required
      estimate/service-cost payloads per step; parts attached any time before payment
      (same product accumulates, unit price defaults to retail); **at the paid transition
      in ONE transaction**: FIFO parts issued (`kind='repair'`), balanced journal
      Dr cash/AR (service + parts) / Cr4200 / Cr4100 / Dr5100 / Cr1200; credit settlement
      books Dr1100 with `partyType customer`; LIST redacts serial/problem/specs/condition/
      diagnosis (`hasSensitiveDetails: true`) — detail endpoint (owner/manager only)
      returns them.
- [x] **PC Builder** (`pcbuilder.ts`, `routes/pcbuilder.ts` — mounted `/api/pc-builds`):
      quotations over inventory with slots cpu/motherboard/gpu/ram/storage/psu/case/
      cooling/accessory/service; totals = acquisition cost (purchase_price), sell
      subtotal, discount, assembly cost (service lines), total sell, gross margin;
      compatibility over `products.spec` (cpu socket ↔ motherboard, motherboard form
      factor ↔ case, PSU wattage ≥ ceil(TDP × 1.3)); conflicts block approval
      (409 `incompatible_components`), incomplete data → `unverified` warnings but
      approval allowed; approved builds convert through `postSale` (build → real sale,
      status `converted`, sale_id link); client_ref idempotent create; cancel from
      draft/approved.
- [x] **Defects found & fixed during testing:** sales default-price path rejected the
      `''` unitPrice that routes send when omitted (channel/customer/retail defaults
      never applied over the API) — now falls through to the default price; salary
      history SQL `tenant_id` ambiguity (500); missing due-path accrual journal;
      stock_movements CHECK missing the two Phase 6 movement kinds (008).
- [x] **Tests (5 new files, 34 tests):** customers 7, payroll 7, warranty 6, repairs 6,
      pcbuilder 8. Full suite **209/209** (14 files), typecheck 0.

## Phase 6 requirements audit (2026-12-19) — completed

- [x] Audited the shipped Phase 6 code against every original requirement bullet
      (customer/supplier/payroll/warranty/repairs/pc-builder + the ten required test
      areas), not the completion report.
- [x] **Missing requirement fixed — employee profile updates:** profiles, roles,
      permissions, salary amounts and commission rates were write-once (create + list
      only). Added `updateEmployee` in `payroll.ts` (validation mirrors create:
      code/name ≤ limits, `employee_exists` 409 excluding self, `commissionRate ≤ 1`,
      valid amounts, permissions array, active flag) and `PATCH /api/employees/:id`
      with audit `employees.employee_updated`; inactive employees remain editable
      (reactivation path).
- [x] **Incomplete functionality fixed — supplier warranty claims view:**
      `GET /api/warranties/suppliers/:id/claims` returned only warranty cards, no
      claims. It now also returns a `claims` array (claim rows joined to the
      supplier's warranties: serial, product, issue, resolution, supplierClaimed,
      status, notes).
- [x] Verified present and correct (no change): customer statement/installments/
      history/prices/credit-limit enforcement; supplier purchases+payments history,
      statement due-items, price-compare; salary accrual→settlement journals, advances,
      performance commissions; warranty auto-registration on both `postSale` and
      suspended-sale completion; repair workflow + LIST redaction; all ten PC Builder
      slots, compatibility rules and convert-to-sale; staff 403 on all four routers.
- [x] Full suite **210/210** (14 files; +1 payroll profile-update test, supplier-claims
      assertions extended), typecheck 0.

## Phase 7 — Dashboards, Reports, Invoices & Printing (2026-12-20) — completed

**Migration `009_reports_invoices.sql`** — flips `reports` + `invoices_pdf` modules to
`available` (16/18 shipped; only `notifications` + `pwa_offline` remain) and adds:

- `invoice_templates` — designer config JSON per tenant (one default, many named).
- `invoice_documents` — **DB-backed PDF storage**: original `pdf BLOB` bytes, metadata
  (doc_type, number, date, party, total, currency, paper_size, locale, byte_size) and a
  `template_snapshot` JSON frozen at generation time (historical fidelity).

**New engines:**

- `server/src/dashboard.ts` — owner dashboard from real records only (exact decimal
  folds, no SQLite SUM over TEXT): today's sales/purchases/gross profit/expenses,
  net profit (income statement), cash & bank, inventory value (valuation service),
  receivables/payables (open items), capital & drawings (ledger subtypes), low stock,
  overdue debts (party payment terms), pending inter-store trades & repairs, upcoming
  salaries/rent; plus `dashboardSeries` with daily/weekly/monthly/yearly buckets over
  a custom date range for interactive charts.
- `server/src/reports.ts` — 26-report registry (sales, purchases, returns, profit,
  income statement, balance sheet, trial balance, general ledger, cash flow, AR/AP
  aging, inventory valuation/movement, stock aging, best-selling, slow-moving,
  profit by product/category, employee sales, expenses, capital & drawings, partner
  statement, warranty, repair, inter-store trading, FX). Financial reports are built
  from the journal/statements services so they **reconcile with the ledger** by
  construction (asserted in tests: GL closing = trial-balance net; aging = open items
  = 1100/2100; inventory = 1200; income statement = balance-sheet current result).
- `server/src/pdf.ts` — shared PDF engine: paper sizes (A4/A3/A5/80mm/58mm/custom mm→pt),
  Vazirmatn RTL font registration (npm `vazirmatn`, SIL OFL), paginated tables with
  RTL font faces, hex colors, buffer/stream helpers.
- `server/src/invoices.ts` — invoice builders for sales/purchase invoices, quotations,
  credit notes, warranty cards, repair receipts and account statements; designer
  config sanitization (colors, columns, paper, margins, QR/barcode/signature toggles);
  idempotent `ensureDocument` (original bytes preserved unless explicitly forced);
  QR (qrcode) + Code128 (bwip-js); auto-print flag; live preview rendering.

**Routers** (mounted in `app.ts`): `/api/dashboard` (owner/manager + `reports` module),
`/api/reports` (json/xlsx/csv/pdf exports via xlsx lib), `/api/invoices`
(template CRUD, document list/download/meta, generate/reprint, live preview —
owner/manager manage, staff may download for reprint, tenant-scoped404 isolation).

**Sales hook** — `routes/sales.ts` auto-generates the invoice PDF after every
completed sale (POST /, POST /:id/complete, quotation convert); gated on the
`invoices_pdf` module, idempotent, and never fails the sale response.

**Settings** — `printPreferences` widened (A3/A5/80mm/58mm/custom) + new `autoPrint`
boolean (validated); `autoPrint` flows into generate responses so the browser can
open the print dialog automatically.

**UI (Phase 7 is the UI phase)** — `OwnerPanel.tsx` now has four tabs:
- **Dashboard**:12 KPI cards + pending/overdue/upcoming cards, quick actions
  (sale/purchase/return/expense/quick-trade inline forms writing to the real APIs),
  interactive SVG charts (LineChart/BarRowChart) with daily/weekly/monthly/yearly
  granularity + custom from/to range, low-stock table.
- **Reports**:26-report picker, date/account/currency filters, live table + totals,
  Excel/CSV/PDF export buttons (blob downloads).
- **Invoices**: document list with per-type filter, download + reprint (force
  regenerate), designer card (paper size, primary color, footer, QR/barcode/signature
  toggles, save-as-default template, live PDF preview in a new tab).
- `api.ts` gained typed dashboard/report/invoice methods + `downloadFile` helper;
 120 new i18n keys added to **en/fa/ps** (key-parity test green).

**Verification** — `npm run typecheck` (server+client)0; `npx vite build` ok;
**`npm test` →232/232 across16 files** (previous210 + `reports.test.ts`12 +
`invoices.test.ts`10); live preview (vite5173 → API3000) verified against the dev DB
with real records; stale duplicate API process from an earlier session was stopped.

## Phase 7 requirements audit (2026-12-21) — completed

Inspected the shipped implementation against the original Phase 7 requirements and
fixed only verified gaps:

1. **Debit notes were not implemented** (title existed, no builder → generate
   returned400). Added `buildDebitNote` rendering `purchase_returns` +
   `purchase_return_lines` (supplier party, original PO ref, reason, settlement),
   wired into generate + preview + the invoices UI list; end-to-end test added.
2. **"Print" export missing from reports** — added a Print button that opens a
   print-friendly window with the report table and triggers the browser print
   dialog (browser print limitation respected: user gesture required).
3. **Automatic print dialog was a dead flag** — `autoPrint` is now honored in the
   UI: reprint and quick-sale invoice flows open the print dialog via `printPdf`
   when `printPreferences.autoPrint` is enabled, otherwise they download.
4. **Designer "fonts" field missing** — added `fontFamily` (`auto`/`vazirmatn`/
   `helvetica`) to the invoice config (sanitized whitelist), renderer honors it
   over the locale default, designer UI select + template round-trip test.
5. **Report filters incomplete** — UI now exposes customer, supplier, warehouse,
   category and product selects (alongside date/currency/account) wired to the
   existing query params; server: warehouse filter added to sales + stock-aging,
   product/category filters added to slow-moving (verified missing via grep).
6. **General Ledger mixed-account running balance was misleading** — the balance
   column now only renders when a single `accountCode` filter is applied
   (tested: blank balance in the unfiltered view).
7. **Pashto PDF rendering was untested** — added ps test (FontFile2 embedded,
   Pashto title extracted in visual order).
8. **A3/A5 print layouts untested** — added MediaBox assertions (841.89pt /419.53pt)
   alongside the existing80mm/58mm/custom checks.

Re-verified: `npm run typecheck`0, `vite build` ok, **`npm test` →236/236 across
16 files** (+4 tests), live preview re-smoke-tested (dashboard/reports/invoices200).

---

## Phase 8 — Automation, Notifications, PWA & Developer Page (2026-12-19)

All18/18 modules now ship (notifications + pwa_offline flipped to `available`).

1. **Migration `010_automation_pwa.sql`** — `notifications` (global UNIQUE
   `dedupe_key`), `push_subscriptions`, `scheduler_state` (persistent per-job
   next-run), `sync_operations` (UNIQUE tenant+idempotency_key, payload_hash),
   `backup_runs`.
2. **Automation core** — `automation.ts` (typed config persisted via the
   settings service: reminder days/frequency/min amounts, rent window +
   morning/evening times, salary/supplier horizons, alert toggles,
   email/SMS/WhatsApp channel config), `scheduler.ts` (9 jobs — customer debts,
   **Thursday** debt summary, supplier, inter-store, low-stock, rent ×2,
   salary, alerts — all driven by `general.timeZone`), `notifications.ts`
   (in-app feed + Web Push via `web-push`/VAPID + authorized HTTPS provider
   channels with per-channel status), `bi.ts` (9 read-only endpoints with
   explicit `actual`/`estimate` labels + rule-based GET-only Business
   Assistant), `scheduler` ticker in `index.ts`.
3. **Routes** — `/api/notifications` (feed, read, push, VAPID), `/api/automation`
   (config/run/state, owner-only time-travel `run`), `/api/sync/operations`
   (idempotent offline replay →409 on hash conflict), `/api/about` (+LinkedIn
   PUT), `/api/bi/*`. Office-4 announcements now fan out to eligible users on
   create **and** re-activation (dedupe key = at-most-once per user).
4. **Client PWA** — `manifest.json` (truthful icon sizes from real PNGs,
   standalone), `sw.js` (offline shell, **network-only `/api/*`**, update/
   push/notificationclick/sync handlers), `pwa.ts` (registration + update
   toast + push subscribe), `offline.ts` OfflineQueue (pending→syncing→
   applied/conflict/failed, `crypto.randomUUID` idempotency keys, never marks
   applied before server ack), offline quick-sale draft path, offline & sync
   card + in-app notifications list, **About the Developer** tab (fifth nav
   item; Ahmad Najeem Nik / احمد نجیم نیک, three roles, Persian description,
   supplied `logo-creator.png`, LinkedIn empty until configured).
5. **i18n** — +33 keys ×3 (en=fa=ps,381 total, parity test green).

Defects found & fixed while implementing: several memory-driven schema guesses
corrected against real migrations (`sales.sale_date`/`payment_mode`,
`total_func − paid_func` outstanding, `stock_levels`/`stock_layers` instead of
`products.on_hand`, `quick_trades` line-per-row model, `sale_lines.cogs`,
`salary_payments.net`, `expense_categories` seeded 'rent'); global JSON error
handler added to `app.ts` (thrown domain errors were rendering as HTML).

Verification: `npm run typecheck`0 (server+client), `vite build` ok,
**`npm test` →272/272 across19 files**.

### Phase 8 audit (post-completion review, same day)

Requirements re-checked against the implementation (not the report). Fixes:
1. **Missing i18n key `error`** — `AboutTab` LinkedIn-save failure called
   `t('error')`, which fell back to the literal key in the UI → added the key
   to all three locales (en/fa/ps,382 keys, parity intact).
2. **iOS/iPadOS installability gap** — `index.html` had the apple web-app meta
   tags but no `apple-touch-icon` → added (`/logo-app.png`) so home-screen
   installs get a real icon instead of a page screenshot.
3. Dead scratch lines removed from `automation.test.ts` rentSetup.

Verified present (no change needed): scheduler ticker + persistent state,
Thursday summary + dedupe, rent −7d/twice-daily/stop-after-payment, salary,
all7 alert types, announcement fan-out incl. re-activation, business time-zone
driving, BI actual/estimate labels + GET-only assistant, sync idempotency/
409/role gates, sw.js network-only `/api` guard + update/push/sync handlers,
OfflineQueue states + same-key retries, offline draft non-confirmation, About
fixed facts + empty-until-configured LinkedIn, event wiring
(`pwa-update-ready`/`pwa-updated`/`sync-flush`), rent defaults08:00/17:00.

Re-verified: `npm test` **272/272 (19 files)**, typecheck0 (server+client),
`vite build` ok.

---

## Phase 9 — Final Quality Assurance & Production Readiness

**Functional audit.** Swept every module for non-functional placeholders
(no stub buttons/dead `TODO|FIXME`/empty handlers in `src`), verified each
API the UI calls exists and is role-gated (17 server module suites + client
suites green). Fixed the one placeholder-class defect found: the password
reset flow **logged the live reset token** (`auth.ts`) — now logs only that
a token was issued for a user.

**Accounting audit.** Confirmed existing coverage (trial-balance equality,
BS/cash-flow consistency, historical FX, drawings vs P&L, AR FIFO, period
closing + trigger immutability, rollback, custody history-only,
principal-vs-agent commission) and added a consolidated **release-gate
regression** `server/tests/release.test.ts`: purchase → credit sale →
payment → cash sale → credit-note return → approve/pay expense → quick
trade, asserting after **every** step: debits=credits, BS identity,
cash-flow reconciliation, GL AR/AP = open-items totals, GL inventory =
stock-layer value, net = revenue − expenses, gross ≠ net; then duplicate
`clientRef` posts once, a failed sale rolls back with zero rows, and the
closed period rejects sales and journal entries (409).

**Security audit (OWASP).** Fixed defects: reset-token logging; incomplete
`.env.example` (now documents `VAPID_*`, `BACKUP_*`, `SCHEDULER_TICK_MS`,
`DATABASE_PATH`); production guard on `npm run seed`
(`NODE_ENV=production` refuses unless `FORCE_DEMO_SEED=1`). Verified and
regression-tested: cookie flags (HttpOnly/SameSite=Lax/Secure), session
replacement at login (fixation), credential non-disclosure, parameterized
SQL (injection probes), JSON-only mutations (CSRF), cross-tenant document
IDOR →404, XSS round-trip as JSON, path traversal/secret non-disclosure,
audit trail of auth events, Office 4 MFA + lockouts (existing suites).
Upgraded **vitest3.2.7 →4.1.12** clearing2 critical +1 moderate dev-only
advisories; `npm audit` now reports only the `xlsx` advisory (no npm fix;
write-only usage — documented residual risk).

**Visual/responsive audit.** Compared `client/src/styles.css` + `design.ts`
against `docs/design-reference.jpg`: pale-mint surface, white rounded shell,
teal rail, yellow accent, pill controls all implemented as design tokens;
breakpoint (820px) drawer nav with RTL mirror, dark theme, reduced-motion
(+ in-app setting), table overflow wrappers, centered modals, responsive
SVG charts (`viewBox` + `width=100%` + aria labels), locale `lang/dir`
switching, Vazirmatn in PDFs. Added a global `:focus-visible` ring (keyboard
a11y). Print remains the dedicated print window/PDF path (documented).

**Performance.** New `server/tests/performance.test.ts`:1000-product
catalog listing/search/injection-probe/dashboard budgets;50 rapid POS sales
with post-burst stock + ledger invariants; sales/profit/inventory/trial-
balance reports + CSV export over200 documents — all inside generous
guards (no O(n²) regressions). Index review: date/party/layer indexes
present for the hot paths.

**Backup & recovery.** Built `server/src/backup.ts`: `VACUUM INTO` consistent
snapshots, AES-256-GCM encryption (`BACKUP_ENCRYPTION_KEY`, per-file salt+IV,
authenticated), sha256 + `quick_check` recorded, retention (keepDays ×
retainCount), history in `backup_runs`, failed runs → critical notification.
Owner-only API (`GET/POST /api/owner/backups`, `verify`, `restore`,
`PUT config`) with audit entries and path-traversal-safe file handling; the
restore drill writes `<file>.restored.db` and **hard-refuses the live
database path**. Scheduler job `backup` (daily, configurable time, runs once
from the primary tenant). Tests:8 including tamper detection, retention,
scheduled run, failed-backup alert, and a **real restore drill** proving the
live DB is untouched.

**Production prep.** Rewrote `README.md` (install/dev/prod/scripts/env);
created `docs/`: INSTALL_AND_DEPLOYMENT, ADMIN_GUIDE, OWNER_GUIDE,
ACCOUNTING_WORKFLOW, API, BACKUP_AND_RECOVERY, RELEASE_CHECKLIST (gate
table, known limitations, residual risks, pre-release checklist). Removed
production demo risk via seed guard; no debug output or fake statistics in
src (sweeps clean).

---

## Phase 9 audit (same day) — verified against original requirements

Inspected the shipped implementation (not the prior report) and fixed only
verified gaps:

1. **Documentation referenced UI that does not exist.** `docs/OWNER_GUIDE.md`
   and `docs/BACKUP_AND_RECOVERY.md` told operators to use
   "Owner panel → Backups", "Owner panel → Automation" and owner
   "Settings → General/Design" menus — the panel ships five tabs
   (Overview/Dashboard/Reports/Invoices/About) and settings/backups/automation
   are API-side. Guides rewritten to the real UI map; backups/automation
   documented as owner-only REST endpoints (with a curl restore example).
2. **Wrong liveness probe in the deploy guide** — claimed
   `GET /api/about` → 200 unauthenticated; live check showed `401` (About is
   auth-gated). Corrected to `GET /api/health`, with the 401 noted as by design;
   `docs/API.md` no longer labels `/api/about` public.
3. **Race-condition coverage added** — Phase 9 required concurrent-employee
   verification; an ad-hoc run passed (10 simultaneous cash sales, all 201,
   stock == posted sales, TB/BS balanced), so it was promoted into
   `performance.test.ts` as a permanent guard (+1 test →295).

Verified clean (no change needed): zero TODO/FIXME/placeholder handlers in
src; console output only operational (reset token never logged); client API
calls all resolve to real routes (55/55); every `t()` key exists in all three
locales (382 parity); report picker (26) and document types (8) exactly match
the server registries; quick-entry forms cover all five create APIs; Office 4
routers all require auth + platform_admin; upload caps/format tests present;
`npm audit` =1 high (`xlsx`, write-only, no npm fix — residual risk
documented); no committed DB/demo data, no fake statistics; seed refuses
production; owner-panel tables use overflow wrappers (key/value tables are
narrow by design); SPA + health + login smoke-tested against the built
production artifacts.

Re-verified at the Phase 9 checkpoint: `npm test` **295/295 across23 files**
   (superseded by Phase 10 → **298/298 ×25**), typecheck0 ×2,
`vite build` ok.


---

## Phase 10 — Final master audit (execution pass)

**Preview accounts (requirement 1 — completed first):** accounts are
generated from environment variables at seed time
(`SEED_OWNER_EMAIL`/`SEED_OWNER_PASSWORD`/`SEED_ADMIN_EMAIL`/
`SEED_ADMIN_PASSWORD` passed to `server/src/seed.ts`; the Office4 admin
also gets a one-time TOTP secret printed by the seed). No credential
exists in source, the seed keeps its production guard
(`FORCE_DEMO_SEED`), and the accounts live only in the preview
database — deleting the rows (or reseeding) disables them. Verified
live before issuing: owner login `POST /api/auth/owner/login` →200;
Office4 login → `mfaRequired` → `POST /api/auth/office4/mfa` with a
fresh TOTP →200; `/api/owner/modules` →18/18 enabled+allowed;
Office4 dashboard and businesses pages →200 through the preview URL.

**New test file `server/tests/master-e2e.test.ts` (+3 →298/298 ×25):**
1. *Scenario A–S full business day* — Office4 creates the business
   (fiscal year start set so the active period can close), owner runs
   capital → suppliers/customers → products → all purchase and sale
   modes → payments → returns/exchange → expense → drawings → capital
   contribution → FX advance at a historical rate → warehouse transfer
   → failed-transaction rollback → duplicate-submission guard → invoice
   PDF → reconciliation API → AR/AP/inventory GL ties → gross vs net →
   period close + `period_closed` enforcement → Office4 isolation
   (owner gets403 on every `/api/office4/*` route).
2. *Office4 control* — tenant-scope `sales` grant `enabled:false` is
   enforced **by the backend** (direct `POST /api/sales` →403/503
   `module_disabled`, existing journal/sale rows intact), re-enable
   restores access, session revoke kills the old cookie, password reset
   issues a working one-time password, business suspension blocks
   owner login, reactivation restores it.
3. *Quick-trading edges* — negative quantity/price refused; five
   concurrent trades produce no5xx, exact row counts, net-zero stock
   and a balanced trial balance.

**Live probes against the running preview (this pass):** foreign-origin
request → no CORS headers; `X-Frame-Options: DENY` + CSP + nosniff
present; mass-assignment body (`tenantId`, `active`, `id`) ignored;
no `res.redirect`/`child_process`/`eval`/`new Function` surface in
`server/src`; automation notification channels refuse non-HTTPS URLs.

**Live database checks on the preview file:** `integrity_check` ok,
zero FK violations, zero orphaned sale/journal/stock rows, zero
cross-tenant lines, zero unique-constraint violations, ledger
Σ(debit−credit)=0.

**Live exports:** invoice PDF (`%PDF-` magic, >500 B), sales CSV,
trial-balance XLSX all returned200 through the API.

**Static UI sweep (14 invariants):** table scroll wrappers,
focus-visible, reduced-motion,820px breakpoint, RTL selectors, rem
root sizing, dark tokens, aria labels, loading/empty/error states —
present. The four initial misses were check-scope artifacts, verified
by design: system font stack (Tahoma/system-ui cover Arabic scripts,
PDFs embed Vazirmatn from npm), buttons ≈47px / inputs ≈46px (≥44px
touch target, no `.btn-sm`), tables/modals carry their own overflow
rules, and printing happens in the generated document window
(`window.print()`, autoPrint flag) — the SPA itself is never printed.
No browser automation exists in this environment, so live visual
sweeps across viewports remain a documented limitation (the earlier
static UI audits stand).

**Final regression:** `npm test` **298/298 ×25**, typecheck0 ×2,
`npm run build` ok, `npm audit --omit=dev` unchanged (1 high — xlsx,
no fix available, write-only usage). **No `src/` changes in Phase 10**
— only the new test file and documentation.


---

## Post-Phase 10 — login simplification + test-stability fixes

- **Office 4 MFA is now flag-controlled** (`server/src/routes/auth.ts`):
  `needsMfa = role === 'platform_admin' && mfa_enabled === 1`. The seeded
  default (`1`) keeps the mandatory-TOTP behaviour covered by the existing
  suites; setting `mfa_enabled = 0` on an account yields a plain
  email+password Office 4 login (session created already verified, so no
  route behaviour changes). Docs updated (`ADMIN_GUIDE`, `API.md`).
  Preview account `admin4@preview.local` ships with MFA disabled; re-enable
  with `UPDATE users SET mfa_enabled = 1` (secret is still stored).
- **Timezone-flaky alert tests fixed** (3 tests): the alerts job uses the
  business time zone (default `Asia/Kabul`, UTC+4:30) while the tests
  stamped rows with the UTC clock — failures appeared only after 19:30 UTC.
  Row dates and job instants are now pinned to the same fixed timestamp.
- Regression: `npm test` **299/299 ×25**, typecheck0 ×2, run inside the
  previously failing time window.


---

## Session token fallback for embedded previews

The Arena preview panel embeds the app in a cross-site iframe; browsers
that block third-party cookies dropped the session after login ("Something
went wrong" / bounce-to-login). Fix without weakening production auth:

- `server/src/auth.ts`: `sessionTokenFrom()` (cookie **or**
  `Authorization: Bearer`) and `sessionTokenInBody()` (on when
  `NODE_ENV !== 'production'`, `SESSION_TOKEN_IN_BODY` overrides).
- `requireAuth`, `/api/auth/me`, `/api/auth/office4/mfa` accept the
  bearer token; login/MFA responses include `sessionToken` in
  non-production. Production keeps the audited HttpOnly-cookie-only flow.
- `client/src/api.ts`: stores the token (memory + `sessionStorage`,
  cleared on logout) and attaches it to every request; cookie clients
  unaffected.
- Verified live: login → bearer-only `me`/dashboard/businesses/overview
  all200 with **no cookie**; cookie flow still200. Suite **306/306 ×25**,
  typecheck0 ×2. Docs: `API.md`, `SECURITY_NOTES.md`.

## Login UI removed from the client (entry = dashboards)

User directive: no login screen anywhere, in either preview — the entry
page of both dashboards IS the entry page.

- `client/src/App.tsx`: `/`, `/office4/login` and `/forgot-password`
  login renders removed; stale login URLs redirect to the dashboards;
  unauthenticated loads show a neutral notice (`sessionNotice`, en/fa/ps)
  instead of a sign-in form; sign-out / session-expiry now reloads so the
  preview portal signs straight back in.
- Deleted `pages/LoginPage.tsx` and `pages/ForgotPassword.tsx`;
  `client/src/api.ts` drops `ownerLogin`/`office4Login`/`office4Mfa`/
  `forgotPassword`/`resetPassword` (server auth API unchanged);
  Office 4 Design drops the login-card live preview.
- Server untouched: login/MFA/forgot-password endpoints, `requireAuth`,
  sessions and rate limits all still enforce — no auth bypass; sessions
  are established by the preview portal's silent sign-in.
- Verified: typecheck server0 + client0; suite **306/306 ×25**; vite
  serves App with0 login references and deleted pages unreachable (SPA
  fallback only); portal landings → dashboards, watchdog present.

## AUTH_DISABLED=1 — temporary "login services offline" preview mode

User directive: take login services offline for now so the design and
features can be reviewed; leave everything restorable for later.

- `server/src/auth.ts`: `authDisabled()` switch + `syntheticAuth()` —
  first active user bound to the first tenant, forced `owner` role
  (virtual identity if the DB has no users yet).
- `requireAuth` admits the synthetic identity (no hashed-session lookup,
  no MFA gate); `requireRole` gates pass; `/api/auth/me` reports the
  synthetic identity.
- Login endpoints answer `404 auth_disabled`: owner login, Office 4
  login, Office 4 MFA, forgot-password, reset-password. Logout stays
  (harmless no-op revoke). Rate limiting is unreachable with those
  routes offline.
- `audit()` skips writes while the flag is set.
- Enabled only on the preview API process: `AUTH_DISABLED=1 npx tsx
  watch server/src/index.ts` — the flag is not committed; unset the
  variable to restore every service (code paths untouched, default
  enforcement unchanged and test-covered).
- Tests: new `server/tests/auth-disabled.test.ts` (+4) → **306/306 ×25**;
  typecheck server0 + client0.
- Live: no-cookie `/me`, owner overview, Office 4 dashboard, businesses
  all 200; owner/office4 login, MFA, forgot-password all 404
  `auth_disabled`; both portals boot straight into the dashboards.

## Dashboard design refresh (user-supplied reference mock)

User showed the target dashboard look: light-gray page, white rounded shell,
floating dark-navy icon rail, navy pill actions, pastel-pink accent, bold
navy headings.

- `client/src/styles.css`: full palette swap (page `#f4f5f7`, text/actions
  `#171c2a`, accent `#ffd9e0`, navy rail), shell container now light gray
  with a floating rounded navy rail (116px column, 14px inset, 26px
  radius), bold `h1/h2` (800), navy-tinted shadows/overlays/scrim;
  dark theme retuned (navy surfaces) with forced light accents `#9db1ff`
  so navy design colors stay readable; `sidebar-light`/`sidebar-dark`
  variants updated; `--on-primary` label token added.
- Design defaults aligned: server `DEFAULT_DESIGN` + Office4Design form
  defaults → primary `#171c2a`, secondary `#ffd9e0` (no stored design
  rows exist, so the live API immediately serves the new defaults);
  login-background picker default `#f4f5f7`; invoice print default color
  navy `#171c2a`.
- Verified: typecheck server0 + client0; suite **306/306 ×25**; live
  `GET /api/settings/public` returns the new colors; vite serves the new
  stylesheet (tokens + floating-rail rules present).

## Office 4 identity fix (open mode) + owner Modules screen

User feedback: the Office 4 preview "does not open" and the owner panel
showed too few modules.

- **Root cause:** with `AUTH_DISABLED=1` the synthetic identity was always
  `owner`, so the SPA's client-side Office 4 role check rendered the
  forbidden card on :5174. Fix: the preview portal now sends
  `x-preview-role` (`office4` → `platform_admin`, `owner` → `owner`) and
  `syntheticAuth(db, role)` selects a matching active user (fallback: any
  active user; the hint is ignored entirely while authentication is on).
- **Owner panel:** new read-only **Modules** tab (nav item + card grid)
  listing all 18 tenant modules with enabled/disabled badge, category and
  description, fed by `GET /api/owner/modules`.
- Tests: `auth-disabled.test.ts` +1 (hint honored; hint ignored + 401 when
  the flag is unset) → **306/306 ×25**; typecheck server0 + client0.
- Live: :5174 `/me` → `platform_admin` (admin4@preview.local), :5175
  `/me` → `owner`; Office 4 endpoints 200; owner modules 200 (18/18
  allowed); landings unchanged.

## Design pass 2 — reference look (dark page, tiles, pastel chips)

User re-sent the reference: dark navy outer page, light floating shell,
"What do you need?" tile grid with circular icon holders, pastel category
chips, black circle buttons, bold headings with gray subtitles — and
"modules still too few".

- `styles.css`: page background is now dark navy `#141824` (light shell
  floats with a deep shadow); pastel palette vars (yellow/pink/lavender/
  blue/mint/gray); new `.tile-grid`/`.tile`/`.tile-ic` (circular icon
  holders) and `.chip` pastel variants; `.icon-btn` became a navy circle
  (reference's black circle buttons); `.page-sub` gray lede.
- Shell: every page title now has a gray subtitle (`pageLede`).
- Owner panel: **Overview shows all 18 modules as reference-style tiles**
  (pastel icon per category, tap → Modules detail); Modules tab cards
  gained pastel circular icons; quick actions are pastel chips
  (sale/purchase/return/expense/trading color-coded).
- i18n: `pageLede`, `modulesLede` added ×3 locales; stale `foundationNote`
  text replaced ×3 (parity test green).
- Verified: typecheck client0 + server0; suite **306/306 ×25**; vite
  serves the new CSS/JSX/locales.
