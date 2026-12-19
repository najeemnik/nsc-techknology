# SECURITY_NOTES — NiK Smart Count

Phase 1 baseline. Not a claim of being vulnerability-free; independent review recommended.

## Implemented controls

- **Secrets:** `.env` is loaded at startup (`server/src/env.ts`, no dependency); secrets come
  from environment variables only (`.env.example`). `SESSION_SECRET` keys all session/reset
  token hashes (HMAC-SHA256) and is mandatory in production (≥16 chars).
- **Password storage:** scrypt (N=16384, r=8, p=1), 16-byte random salt per hash, constant-time
  compare; unknown-user logins run against a dummy hash to equalize timing (no account
  enumeration via response time). Strength policy: ≥8 chars, letter + digit.
- **Sessions:** opaque 256-bit random token; only keyed HMAC hash stored; HttpOnly + SameSite=Lax
  cookie (Secure via `COOKIE_SECURE=true`); server-side expiry (`SESSION_TTL_HOURS`) and revocation
  (logout, password reset revokes all user sessions).
- **Login hardening:** 5 failed attempts / 15 min per email → lockout (429) even for correct
  password; every attempt recorded (`login_attempts`, millisecond timestamps); failures audited.
- **MFA hardening:** MFA is mandatory for every platform_admin login — an admin without an
  enrolled TOTP secret gets 403 `mfa_not_enrolled` and no session is created; MFA verification
  shares the same 5-failure lockout (429), so 6-digit codes cannot be guessed online.
- **Account enumeration:** password-reset endpoint always returns the same generic response.
- **Reset tokens:** 32-byte random, SHA-256 stored, 1-hour expiry, single-use, session revoking.
  Phase 1 logs the token server-side only (no email provider yet).
- **MFA:** RFC 6238 TOTP implemented in-repo (no dependency); Office 4 admins must pass MFA before
  *any* Office 4 route; unverified sessions get 401 `mfa_required`; wrong codes audited.
- **Portal separation:** Office 4 routes require session + `platform_admin` role (401/403 server
  side); Owner login rejects `platform_admin` credentials; Owner login page contains no Office 4
  link; URL obscurity is not relied upon.
- **Tenant isolation:** tenant id taken only from the session user; CHECK constraint pins
  `platform_admin` to `tenant_id IS NULL`; all business queries scoped by session tenant.
- **API hygiene:** JSON 404 for unknown API routes; body limit 64 KB; no `X-Powered-By`;
  CSP (`default-src 'self'`), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: same-origin`.
- **Audit logging:** login success/failure, MFA, logout, password reset events with user/tenant/IP;
  written inside the same transaction as the action.
- **Secrets:** environment variables (`.env.example` provided); seed credentials must be changed
  after first use.

## Phase 2 additions

- **Module enforcement:** business feature access is decided server-side by
  `requireModule()` (effective state from registry + tenant/role/user grants, most specific
  scope wins): unavailable → 503, disabled/expired → 403, read-only surfaced via header.
  Usage limits enforced by `consumeModuleUsage()` counters (monthly, per tenant).
  Disabling a module gates access only — historical records are never deleted.
- **Provisioned passwords:** Office 4-generated passwords are returned exactly once
  (creation/reset) and never persisted or echoed elsewhere; DB stores only scrypt hashes;
  API list/detail responses never include `password_hash`. Existing sessions are revoked on
  every admin reset.
- **Account expiration:** `users.expires_at` enforced at login and at every session
  validation; expired/disabled accounts lose sessions immediately.
- **Business suspension:** suspending a tenant revokes all its sessions and blocks login.
- **Admin password self-change:** requires current password; all *other* sessions revoked.
- **Settings validation:** design/general settings validated server-side (hex colors,
  whitelisted fonts, enum values, ranges, timezone via Intl, JSON structure); logo uploads
  restricted to png/jpeg/webp data-URLs with a size cap plus a 64 KB body limit;
  `GET /api/settings/public` returns design only — no general/security settings, no secrets.
- **Module dependency validation:** enabling a module requires its dependencies enabled for
  that tenant (409 with the missing list), preventing invalid configurations.

## Known gaps / follow-ups

- No email/SMS delivery for reset or notifications (Phase-appropriate; wire a provider later).
- No HTTPS termination in-app (deploy behind TLS; set `COOKIE_SECURE=true`).
- Rate limiting is per-email (no global per-IP cap yet) — acceptable for Phase 1, revisit.
- TOTP secrets are generated server-side and shown once at seed; a secret-provisioning UI for
  Office 4 is future work.
- Dependency audit: `npm install` reported 0 vulnerabilities at install time; re-run periodically.
