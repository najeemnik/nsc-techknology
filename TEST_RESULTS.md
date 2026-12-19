# TEST_RESULTS — NiK Smart Count

**Phase 2 run:** 2026-12-19 · `npm test` — **68/68 PASSED**
(26 Phase-1 server tests + 30 Office 4 tests + 12 client i18n/RTL tests via jsdom).
Typecheck (server+client) PASSED, `vite build` PASSED.

**Phase 2 additions (`server/tests/office4.test.ts`):**
- Admin permissions: 401 (no session) / 403 (business session) across all Office 4 routes;
  401 `mfa_required` for unverified MFA sessions.
- Account creation: business + owner with generated one-time password (owner can log in),
  duplicate email/slug rejected, **user limit enforced**, suspension revokes sessions and
  blocks re-login, account expiration blocks login, disabling a user revokes sessions.
- Password management: admin reset → one-time password shown once, old password dead,
  sessions revoked, **no plaintext/hash of the password in any response or DB column**;
  admin self password change (wrong current → 401; old password dead; current session kept);
  login history and revoke-sessions endpoints.
- Module restrictions: 18-module registry all `unavailable` (no fake functionality),
  dependency validation on enable (409 → re-enable → success), scope precedence
  user > role > tenant, lock/hide/readonly/restrictions/usage-limit/expiry honored,
  `consumeModuleUsage` limit (2 consumed, 3rd refused), `requireModule` middleware
  (503 unavailable / 403 disabled / passes + readonly header / platform admin → 403),
  grant removal reverts defaults, `GET /api/owner/modules` effective access.
- Direct API access & tenant isolation: office4 routes blocked for business sessions;
  per-tenant business logo isolated between tenants (own logo only, global colors shared).
- Settings persistence: general round-trip across app re-instantiation; invalid values
  rejected with field errors; public endpoint exposes design only.
- Design changes: valid changes persist to public endpoint; invalid colors/fonts/wrong-type
  logos rejected (400); oversized payloads rejected by body limit (413) with validator cap
  (400) as defense in depth.
- Dashboard: real metrics, `integrity: ok`, ≥2 migrations, 14-day chart series, failed-login
  count, activities with actor, security alerts present.
- Announcements: create/list/update/delete + invalid input rejected (400).

**Phase 1 audit run:** 38/38 PASSED (26 server + 12 client) — see below.

**Audit additions:** mandatory-admin-MFA rejection (`mfa_not_enrolled`), MFA lockout after
5 wrong codes (correct code rejected with 429 while locked), reset-request invalidates prior
token, `tenant.created_at` present in owner overview, client i18n key-parity (en/fa/ps),
LTR/RTL `dir` switching, language persistence, localized number/date formatting.

**Phase 1 original run:** 2026-12-19 · `npm test` (Vitest, in-memory SQLite)

## Automated — PASSED (23/23)

| Area | Tests |
|---|---|
| Migrations | table creation, idempotent re-run |
| Password hashing | verify/reject, per-hash salt, strength rules |
| TOTP | current-code accept, wrong/format reject |
| Login/logout | valid session, invalid credentials 401, logout revocation |
| Brute force | 5 failures → 429 even with correct password |
| Office 4 isolation | owner creds rejected on Office 4 login; admin creds rejected on Owner login; no session 401; business session 403; MFA-unverified session blocked (401 `mfa_required`); wrong TOTP 401; correct TOTP → Office 4 data |
| Cross-tenant | tenant-1 user sees only tenant-1; tenant-2 sees tenant-2 |
| Sessions | expired session 401; password reset revokes sessions; reset token single-use |
| Roles | staff can use owner API; audit rows written for logins |
| Security headers | nosniff / DENY / CSP present, no X-Powered-By; API 404 JSON; reset request non-enumerable |

Typecheck: `tsc` server + client configs — PASSED.
Build: `vite build` — PASSED.

## Manual API smoke (live server, curl) — PASSED

Health, owner login/me/overview, Office 4 overview 401 (no session) / 403 (owner session) /
401 `mfa_required` (admin pre-MFA) / 200 (post-MFA), admin 403 on owner API, logout revocation,
rate-limit lockout, SPA fallback routes, security headers.

## NOT TESTED

- Visual rendering of responsive layouts (desktop/tablet/mobile) and visual LTR/RTL layout —
  no browser automation available in this environment (Playwright browsers cannot be
  downloaded). Direction switching, translation completeness, and formatting ARE executed by
  jsdom tests; actual pixel layout remains code-reviewed only.
- Real email delivery for password reset (feature intentionally not built in Phase 1).
- PostgreSQL port (environment has no PostgreSQL server; no package sources reachable).

**Defects fixed during Phase 1 + audit:** base32 unsupported by Node Buffer (custom RFC 4648
codec + `currentTotp` helper); TOTP test no longer duplicates crypto logic; session expiry in
panels now redirects to login; `require()` removed from ESM test; plus the audit list in
DEVELOPMENT_PROGRESS.md (MFA bypass, MFA lockout, env/SESSION_SECRET, scrim, panel rows,
reset-token hygiene, timing equalization, asset 404, toggle label).

**Design refinement run (logos + reference mockup):** typecheck + `vite build` + 23/23 tests PASSED;
live-server checks PASSED (favicon, `logo-app.png`, `logo-creator.png` served 200; bundle references
both logos; new palette present in built CSS). Visual appearance in a browser — NOT TESTED
(no browser automation available); code-reviewed against `docs/design-reference.jpg`.
