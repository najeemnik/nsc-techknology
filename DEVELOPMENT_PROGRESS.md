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

## Not Implemented (deliberately — future phases)

Accounting, purchases, sales, returns, inventory, inter-store trading, customers/suppliers,
cash/bank, expenses, employees, warranty/repair, PC Builder, reports/dashboards, invoices/PDF,
scheduled notifications, PWA/offline, Office 4 module-locking UI, tenant CRUD UI, email delivery.

## Next

Await Phase 2 instructions.
