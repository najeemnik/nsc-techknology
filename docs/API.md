# REST API

Base URL: same origin as the app — `/api/...`. All responses are JSON
(`Content-Type: application/json`) unless noted (PDF/xlsx/csv streams).

## Authentication

- `POST /api/auth/owner/login` `{email, password}` → sets `nsc_session`
  cookie (**HttpOnly, SameSite=Lax, Secure when `COOKIE_SECURE=true`**,
  Max-Age = session TTL). Business portal: owner/manager/staff.
- `POST /api/auth/office4/login` → same; `platform_admin` **requires a
  second step when MFA is enabled** (`mfa_enabled = 1`, the default):
  `POST /api/auth/office4/mfa` `{code}` (TOTP). With MFA disabled the
  response is `{user}` directly.
- `GET /api/auth/me` → current user (401 if no/invalid session).
- `POST /api/auth/logout` → revokes the session and clears the cookie.
- `POST /api/auth/forgot-password` `{email}` → always `{ok:true}`
  (no account enumeration); token is single-use, 1-hour expiry, delivered
  through the configured operator channel — **never logged**.
- `POST /api/auth/reset-password` `{token, password}` → revokes all sessions.
- **Cookieless fallback**: outside production, login/MFA responses also
  return `sessionToken`; clients that cannot keep cookies (embedded
  previews, scripts) send it as `Authorization: Bearer <token>` on every
  request (`/api/auth/*` and all guarded routes accept it). With
  `NODE_ENV=production` the token is omitted from bodies unless
  `SESSION_TOKEN_IN_BODY=true`; the HttpOnly cookie stays the primary
  mechanism everywhere.

Sessions: random token per login, stored **HMAC-SHA256-hashed** (keyed by
`SESSION_SECRET`), TTL (`SESSION_TTL_HOURS`), individually revocable,
expiry-enforced. Failed logins are rate-limited per email
(`429 too_many_attempts`); Office 4 MFA has its own lock after 5 errors.

## Conventions

- Roles: `owner` ⊃ `manager` ⊃ `staff`; platform routes require
  `platform_admin` (+ MFA when enabled for the account). Wrong role →
  `403 {error:'forbidden'}`; no session
  → `401 {error:'unauthenticated'}`.
- Modules: disabled → `403 module_disabled`, provisioning → `503
  module_unavailable`.
- Errors: `{ "error": "<code>" }` with proper status (400 validation, 404
  not_found, 409 conflicts/duplicates/period_closed, 429 rate limit,
  500 `internal_error` — never a stack trace).
- Money amounts are **strings** with scale-6 decimals; dates `YYYY-MM-DD`.
- Mutations require `Content-Type: application/json` (form posts are
  ignored by the parser → validation error), which pairs with `SameSite=Lax`
  for CSRF defence.
- Idempotency: sales, payments, returns, trades accept `clientRef`; replay
  returns the original document (`duplicate: true`) instead of double-posting.

## Route map (prefix → module)

| Prefix | Contents |
| --- | --- |
| `/api/auth` | login, MFA, logout, me, password reset |
| `/api/dashboard` | owner dashboard KPIs + series |
| `/api/inventory` | products, categories/brands, stock, warehouses, serials, transfers, counts |
| `/api/sales` | sales CRUD, POS sale, payments, quotations |
| `/api/purchases` | purchases, supplier bills, payments |
| `/api/customers`, `/api/suppliers` | master data, statements, payments |
| `/api/returns` | sales returns (credit note/refund), purchase returns (debit note) |
| `/api/repairs` | repair jobs lifecycle |
| `/api/warranties` | warranty registration, claims, cards |
| `/api/trading` | shops, quick trades (buy_resell/sell/custody), statements |
| `/api/pc-builds` | PC builder quotes |
| `/api/employees`, `/api/payroll` | employees, salaries, payments |
| `/api/accounting` | journal, opening, partners, registers, movements, closings, expenses, drawings, capital, periods, statements, reconciliation, fx, attachments |
| `/api/reports` | `?report=<name>&format=json\|xlsx\|csv\|pdf` (list: `GET /api/reports/names`) |
| `/api/invoices` | templates, generate/reprint, document download (`/documents/:docType/:docRef`), preview |
| `/api/settings` | general + design settings (owner) |
| `/api/owner` | overview, design, modules, **backups** (owner-only) |
| `/api/notifications` | feed, read/unread, preferences, push subscribe |
| `/api/automation` | config, state, manual `run` (owner; time-travel `at`) |
| `/api/sync` | offline queue: `POST /api/sync/operations` `{idempotencyKey≥8, opType, clientId, payload}` → applied/`sync_conflict`/replay |
| `/api/bi` | business insights + GET-only rule-based assistant |
| `/api/about` | app/developer info (auth required — shown in the panel's About tab) |
| `/api/office4` | platform admin: overview, businesses, users, announcements, modules, settings, login history (MFA required) |

## Backups (owner only)

- `GET /api/owner/backups` → config, history, encryption status
- `POST /api/owner/backups` → create now (201 + metadata)
- `POST /api/owner/backups/verify` `{file, sha256}` → integrity result
- `POST /api/owner/backups/restore` `{file}` → restore drill into a new file
  (never the live database)
- `PUT /api/owner/backups/config` `{enabled?, time?, keepDays?, retainCount?}`

## Streaming / binary

- `GET /api/invoices/documents/:docType/:docRef` → `application/pdf`
  (tenant-scoped; 404 across tenants, 401 anonymous)
- `GET /api/reports/?...&format=xlsx|csv|pdf` → attachment streams
- `GET /api/invoices/preview/...` → PDF preview for templates

## Security headers (all responses)

`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, CSP
(`default-src 'self'` … no inline script), `Referrer-Policy`,
`Cross-Origin-Opener-Policy`. Unknown API routes → JSON 404.

## Rate limits & abuse controls

- Login/MFA: lockout window per email (`too_many_attempts`).
- Uploads: size cap + strict format validation for attachments.
- SQL is prepared-statement only; filters are parameterized.
- Cross-tenant access is tested per module (IDOR returns 401/404, never data).

*Generated for the Phase 9 release; every behaviour above is covered by the
automated suite (`npm test`, 301 tests).*
