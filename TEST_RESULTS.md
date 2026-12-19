# TEST_RESULTS — NiK Smart Count

**Phase 1 run:** 2026-12-19 · `npm test` (Vitest, in-memory SQLite)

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

- Visual/responsive layouts (desktop/tablet/mobile) and LTR/RTL rendering — no browser
  automation available in this environment (Playwright browsers cannot be downloaded);
  RTL implemented via `dir` + logical CSS properties and code-reviewed only.
- Real email delivery for password reset (feature intentionally not built in Phase 1).
- PostgreSQL port (environment has no PostgreSQL server).

**Defects fixed during Phase 1:** base32 unsupported by Node Buffer (custom RFC 4648 codec +
`currentTotp` helper); TOTP test no longer duplicates crypto logic; session expiry in panels now
redirects to login; `require()` removed from ESM test.

**Design refinement run (logos + reference mockup):** typecheck + `vite build` + 23/23 tests PASSED;
live-server checks PASSED (favicon, `logo-app.png`, `logo-creator.png` served 200; bundle references
both logos; new palette present in built CSS). Visual appearance in a browser — NOT TESTED
(no browser automation available); code-reviewed against `docs/design-reference.jpg`.
