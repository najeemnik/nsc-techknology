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

## Phase 3 additions — Accounting & Financial Engine

- **Financial authz matrix (server-side, every route):** active session required (401) →
  role `owner|manager` (staff **and** platform_admin → 403) → module enabled for that tenant
  (`module_disabled` 403 / `module_unavailable` 503). Hiding UI is never the control.
- **Tenant scoping in every query:** journal entries, reversals, registers, partners, expenses,
  closings, reconciliations and FX rates all filter `tenant_id`; cross-tenant reversal →
  404 `entry_not_found`; entry numbering is per-tenant (no cross-tenant information leak).
- **Posted-data immutability (DB-enforced):** triggers abort UPDATE/DELETE on `posted`/`reversed`
  journal entries and their lines; the only permitted state change is `posted → reversed` by an
  explicit, audited reversal that creates a contra entry (migration `004_audit_fixes.sql`
  closed the gap where reversed rows were still editable, including un-reversing them).
  Tests attempt direct SQL tampering and expect `posted_entry_immutable`. No permanent
  deletion path exists in the API.
- **Account archival guard:** an account with any journal activity cannot be deactivated
  (403 `account_in_use` / `system_account_in_use`), keeping trial balance, income statement
  and balance sheet computable; deactivation only ever affects future postings.
- **Atomicity:** journal posting, reversal, expense approve/pay (two legs), distributions,
  cash movements, and business-creation + accounting defaults each run in one transaction;
  rollback verified by test (failed payment leg leaves zero partial rows).
- **Exact decimals:** money math is BigInt scale-6 (`server/src/decimal.ts`); balance is proven
  with exact comparison before insert — no floating point in financial code paths.
- **FX history:** per-tenant rate history keyed (currency, date); posting uses the rate in
  effect on the transaction date; original amount/currency/rate preserved on every line;
  functional-currency rates rejected; exchange legs tie exactly (mismatch → 400).
- **Expense attachments:** must be `data:image/...;base64`, ≤60,000 chars each (under the 64 kb
  body limit), ≤10 per expense; remote URLs are rejected and never fetched.
- **No invented tax:** `taxEnabled=false`, `taxRate=0` defaults unchanged; no tax amounts are
  computed and no certification/regulatory claims appear anywhere in the product.
- **Input strictness (audit):** journal `side` must be exactly `debit|credit` (no silent
  coercion), duplicate partner/register names return 409 instead of a 500, and balances that
  may legitimately be zero (cash count, bank statement) accept `0` while still rejecting
  negatives. Reversal contra lines are excluded from AR/AP open-item FIFO so voiding one
  document cannot close another.
- **Audit coverage:** account created, journal posted/reversed, period closed, opening balances,
  FX rate set, register created, receipt/payment/transfer/deposit/withdrawal/exchange, cash
  closing + lock, reconciliation, partner/contribution/distribution/drawing, expense
  created/approved/paid/rejected/attachment — all with tenant, user, IP, and details.

## Known gaps / follow-ups (Phase 3)

- Functional currency is a **global** setting shared by all tenants; per-tenant currency is a
  future enhancement (schema already stores per-line currency).
- Expense recurring intervals are persisted but no scheduler generates future occurrences yet.
- Cash-count variances are recorded (opening/computed/counted/variance) but never auto-posted
  to the GL — an approval flow is deferred.
- Reconciliation items store optional journal-line references; per-line `reconciled` flags are
  not maintained.
- Realized FX gain/loss on settlement differences is deferred to the sales/purchase phases;
  exchange itself ties both legs exactly.
