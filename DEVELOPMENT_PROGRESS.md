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

## Not Implemented (deliberately — future phases)

Accounting, purchases, sales, returns, inventory, inter-store trading, customers/suppliers,
cash/bank, expenses, employees, warranty/repair, PC Builder, reports/dashboards, invoices/PDF,
scheduled notifications, PWA/offline, Office 4 module-locking UI, tenant CRUD UI, email delivery.

## Next

Await Phase 2 instructions.
