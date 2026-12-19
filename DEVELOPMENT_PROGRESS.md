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

## Not Implemented (deliberately — future phases)

Purchases, sales, returns, inventory valuation (stock ledger), customers/suppliers CRUD
(partners table exists for AR/AP tagging), employees, warranty/repair, PC Builder,
reports/dashboards UI (statement **services** shipped in Phase 3), invoices/PDF, scheduled
notifications, PWA/offline, email delivery, expense recurrence **scheduler** (interval is
stored; no background job yet).

## Next

Await Phase 4 instructions.
