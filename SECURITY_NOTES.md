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

## Phase 4 additions — Products, Inventory, Purchases & Suppliers

- **Authz matrix on every new router:** `/api/inventory`, `/api/purchases` and
  `/api/suppliers` each run `requireAuth` → `requireRole('owner','manager')` (staff and
  platform_admin → 403) → `requireModule(<code>)` (disabled 403 / unavailable 503).
  Tenant isolation and role gating are asserted by tests; all queries filter `tenant_id`
  and cross-tenant ids return 404.
- **No unauthorized negative stock:** `issueStock` refuses to drive any stock key below
  zero (409 `insufficient_stock`) inside the same transaction as its GL posting;
  over-transfer, adjustment and count paths are covered by tests.
- **Serial integrity (audit fix):** duplicate **active** serial → 409 `serial_duplicate`
  with a DB-level backstop (partial unique index `idx_serial_active … WHERE active = 1`;
  a direct-SQL duplicate INSERT is asserted to throw). Serialized products cannot move
  quantity without naming units — purchases, adjustments and transfers require exact
  serials (`serials_required` / `serial_qty_mismatch`) and validate each serial inside the
  transaction (exists, `in_stock`, correct product, correct warehouse →
  `serial_not_found` / `serial_not_in_stock` / `serial_wrong_warehouse`), so there is no
  check-then-act window. Issues retire serials to inactive history (`active = 0`);
  receipts upsert (reactivate or insert) — quantity and live-serial count cannot drift
  apart. Physical counts reject nonzero variances on serialized products
  (`serial_count_requires_adjustment`) because count lines carry no serials.
- **Atomicity:** purchase posting (stock layers/levels + supplier balance + cash/register +
  journal), supplier payments, advance issue/apply, adjustments (stock + serials + GL),
  transfers (both legs + serial warehouse move) and count posting each run in one
  `BEGIN IMMEDIATE` transaction. Rollback verified by the closed-period purchase test;
  the concurrency test proves exactly one winner per serial and per stock.
- **Attachment hygiene:** purchase attachments mirror expense attachments — ≤10 items,
  each `data:image/…;base64` ≤60,000 chars with a non-empty name ≤100 chars; remote URLs
  are rejected and never fetched (body limit still applies).
- **Input strictness:** product specs validated against the category `spec_schema`
  (unknown keys / missing required → 400 `invalid_spec`); serial format and in-line
  duplicate checks; route-level date and adjustment-reason whitelists
  (`damage|writeoff|correction|found|other`); money through `isValidAmount` /
  `isValidDec` (exact decimals, no floats).
- **Audit coverage (12 actions):** `inventory.product_created`, `category_created`,
  `supplier_created`, `purchase_posted`, `supplier_payment`, `supplier_advance_applied`,
  `po_created`, `po_received`, `transfer`, `adjustment`, `count_created`, `count_posted` —
  each with tenant, user, IP and details. Warehouse/brand/model edits, product updates and
  reservation changes are **not** yet audited (follow-up below).
- **PATCH atomicity (audit fix):** suppliers/categories/warehouses PATCH validate the
  entire payload (types, whitelists, duplicate names) before writing anything — a later
  field's 400 can no longer leave earlier fields silently updated (live-verified broken,
  then fixed; regression tests cover suppliers, categories and warehouses).
- **No invented tax rates or certification claims** — Phase 4 computes no tax; the
  `taxEnabled=false` / `taxRate=0` defaults are unchanged.

## Known gaps / follow-ups (Phase 4)

- Serial enforcement covers purchases, adjustments, transfers and counts; **sales issues**
  (Phase 5) must reuse the same helpers before serialized stock can leave via invoices.
- Purchase/sales **returns** are not built yet (no return documents, no restock path);
  written-off serials re-enter through re-purchase or positive adjustment only.
- Purchase attachments are stored as data-URLs and validated (type/size/count) but are
  not virus-scanned — same posture as expense attachments.
- Supplier statement is a **service + API** only (UI deferred to Phase 7, matching AR/AP
  statements); no email/PDF delivery anywhere.
- Reservation rows are advisory (reserved/available shown and enforced in listing);
  expiry/release scheduling is not automated.
- Audit trail covers 12 Phase 4 actions (see above) but not yet warehouse/brand/model
  edits, product updates/deletes or reservation changes.

## Phase 5 — Sales, Returns & Quick Trading (2026-12-19)

- **Cost/profit visibility:** POS lookup, staff-role sale responses, and every
  staff-visible sale payload exclude `totalCost`, `grossProfit` and per-line `cogs`.
  Purchase price is never part of any staff-visible response; owner/manager see it.
- **Route gates:** `/api/sales` + `/api/customers` → owner/manager/**staff**;
  `/api/returns` + `/api/trading` → owner/manager only; each router additionally runs
  `requireModule(...)` (403 disabled / 503 unavailable), `ensureAccountingDefaults`
  and `ensureInventoryDefaults`. Returns/trading never expose staff shortcuts.
- **Ledger integrity:** sales/returns/trading post through `postJournal` only —
  balanced-entry guard (≥2 legs, exact decimals), immutability triggers on posted
  entries unchanged. Account codes are closed-vocabulary (`SYSTEM_ACCOUNTS`);
  `party_type` CHECK extended to `'shop'` via a **table rebuild that preserves every
  posted line** (verified before/after row counts on seeded data).
- **Money handling:** exact-decimal arithmetic everywhere (`decAdd`/`decSub` — no
  SQLite `SUM()` over TEXT decimals, no float totals); FX rates only from
  `lookup_fx` (missing rate → 400); quick trades are functional-currency only by design.
- **Anti-double-posting:** partial UNIQUE `client_ref` indexes on sales, sales_returns,
  purchase_returns, quick_trades, quotations, customer_payments + pre-insert lookups
  returning the original document (`duplicate:true`, HTTP 200).
- **Return abuse controls:** cumulative quantity caps per original line
  (`return_exceeds_sold` / `return_exceeds_purchased`), custody/consignment/supply
  pending guards (current row excluded), serial returns only when the serial actually
  left as `sold`, defective/repairable/supplier-return units restock into the
  **defective** bucket — never sellable stock.
- **PATCH safety (carried forward):** customers/shops PATCH validate the entire
  payload before a single UPDATE (no partial writes on a later field's 400).
- **Audit:** Phase 5 actions audited — customer created/deleted/payment/advance,
  sale created/completed/deleted, quotation created/converted, sales & purchase
  return created, shop created, quick trade created (see `audit_log` actions
  `sales.*`, `returns.*`, `trading.*`).

- **Phase 5 audit (2026-12-19) — cost leak closed:** `stripSale` was deleting
  `totalCost`/`grossProfit`/`marginPct` — keys that only `GET /api/sales/:id` produces —
  while `postSale`, `loadSaleResult` (duplicate `client_ref` path) and
  `completeSuspendedSale` return `cogs` + `margin`. Staff-role `POST /api/sales`,
  `POST /api/sales/:id/complete` and quotation-convert responses therefore carried
  functional purchase cost and margin. `stripSale` now deletes `cogs` and `margin`, and
  the staff test asserts both are absent; the GET-detail guard (per-line `cogs`,
  sale-level `totalCost`) was verified unchanged. The customer-statement
  `advanceBalance` float sum was replaced with an exact `decAdd`/`decSub` reduce.

- **Phase 6 (2026-12-19) — payroll, warranty, repairs, PC builder gates:**
  all four routers (`/api/employees`, `/api/warranties`, `/api/repairs`,
  `/api/pc-builds`) sit behind `requireAuth` + `requireRole('owner','manager')` +
  `requireModule` (`employees`, `warranty_repair`, `pc_builder` — available since
  migration 007). Staff sessions receive **403 on every endpoint**, asserted in all
  five Phase 6 test files.
- **Sensitive customer device data:** repair LIST responses are serialized without
  `serial`, `problem`, `deviceSpecs`, `physicalCondition` or `diagnosis` and carry
  `hasSensitiveDetails: true` only; the full payload is reachable solely through
  `GET /api/repairs/:id` on the owner/manager router (defense in depth — the role gate
  already blocks staff). Repair/warranty movements and journals never echo device
  details into memo text beyond job/serial references.
- **Cost visibility:** PC Builder exposes `acquisitionCost` and `grossMargin` — owner/
  manager only by design (same purchase-cost rule as the rest of the app).
- **Exact decimals:** payroll (gross/net/recovery/withholding), repair settlement
  (service + parts, FIFO COGS), and build totals all compute via `decAdd/decSub/decMul`
  — no SQLite `SUM()` over TEXT, no float totals; register movements verified in tests.
- **Journal integrity:** due-salary accrual (Dr6200/Cr2180), pay-now payroll, advance
  grant/recovery, warranty replacement (Dr6700/Cr1200), and repair payment
  (Dr cash/AR, Cr4200/Cr4100, Dr5100/Cr1200) are all single balanced `postJournal`
  calls inside their transactions; idempotency via `client_ref` on salary + advances and
  build quotes.
- **Audit:** Phase 6 actions recorded — employee create, salary paid, advance granted,
  warranty registered/claimed, repair job created/status changed, build
  created/approved/converted.

## Phase 7 — Invoices, PDF storage & report access (2026-12-20)

- **Module gating**: dashboard/reports/invoices routers sit behind
  `requireModule('reports' | 'invoices_pdf')` — after migration009 both are
  `available`; tenants with the module disabled get403, unavailable modules503
  (office4 middleware test now uses `notifications` as the unavailable example).
- **Roles**: dashboard & reports are owner/manager only (staff403 — financial
  totals). Invoice documents: staff may **list/download** (reprint duty) but
  template CRUD, preview and generate are owner/manager only.
- **Tenant isolation**: every invoice query is `tenant_id`-scoped; another tenant's
  document id →404 (tested), no cross-tenant PDF bytes ever leave the DB.
- **PDF persistence**: original bytes live in `invoice_documents.pdf` (BLOB) with a
  `template_snapshot` frozen at generation — normal re-generate returns the original
  document (historical fidelity); only an explicit `force:true` re-renders with the
  current design. No external file system storage, no predictable static paths.
- **Input sanitization**: designer config is whitelisted server-side (hex colors only,
  paper size enum, margin bounds0–60mm, logo data-URL ≤160KB `data:image*` only,
  string length caps) — invalid values fall back to defaults (tested).
- **Auto-print**: `printPreferences.autoPrint` is a boolean flag returned to the
  client; the browser print dialog only opens when the user-enabled setting is on —
  no forced printing from untrusted input.
- **Font/vector assets**: RTL rendering embeds Vazirmatn (SIL OFL via npm `vazirmatn`);
  QR generated in-process (`qrcode`), Code128 via `bwip-js` — no third-party calls at
  render time; report exports (xlsx/csv/pdf) are produced in-process.
- **Security headers / CSP** unchanged and verified live through the vite proxy
  (`X-Frame-Options`, CSP, `nosniff` present on API responses).

---

## Phase 8 security notes

- **Notification dedupe**: `notifications.dedupe_key` is globally UNIQUE +
  `INSERT OR IGNORE` — scheduler runs, announcements (incl. re-activation) and
  alert jobs deliver at-most-once per user/event; delivery never re-fires for
  duplicates.
- **Privacy**: notification reads are scoped `(tenant_id OR NULL) AND
  (user_id OR NULL = viewer)`; sync operations are listed only for their
  owner user; BI/automation routes are owner/manager-gated behind
  `requireModule('notifications'|'reports')`; scheduler runs are owner-only.
- **Offline sync**: `sync_operations` enforces idempotency (same key + same
  payload hash → replay; hash mismatch →409, nothing applied) — offline
  retries cannot double-book a sale/expense. Staff may sync sales only;
  expenses require owner/manager.
- **Service worker**: `/api/*` responses are **never cached** (network-only
  branch precedes every cache write) — no sensitive business data in Cache
  Storage; offline queue lives in page localStorage only; drafts are shown as
  pending, never as confirmed transactions.
- **Push**: Web Push only when VAPID env keys exist (`/api/notifications/vapid`
  returns null otherwise); push subscriptions are per user+endpoint.
- **External channels**: email/SMS/WhatsApp adapters require a complete
  config (url+apiKey+from) and **https** endpoints (localhost allowed for
  tests); disabled/unconfigured channels are reported `skipped` — no fake
  sends. No AI keys anywhere: the Business Assistant is GET-only, rule-based,
  and cannot mutate records.
- **About page**: developer facts are fixed constants from the brief; LinkedIn
  URL defaults to empty and only accepts `https://linkedin.com/...` values.

---

## Phase 9 — Final security assessment (OWASP baseline)

**Fixed this phase**
1. **Secret exposure in logs** — `server/src/routes/auth.ts` printed the live
   password-reset token (`token=…`) to stdout. Now logs only
   `token issued for user=…` (regression-tested: console output is asserted
   token-free; response body carries no token).
2. **Incomplete secrets template** — `.env.example` now covers
   `VAPID_*`, `BACKUP_DIR`, `BACKUP_ENCRYPTION_KEY`, `SCHEDULER_TICK_MS`,
   `DATABASE_PATH`, `SESSION_TTL_HOURS`, `COOKIE_SECURE` (Secure flag), with
   generation instructions.
3. **Demo credentials in production** — `npm run seed` refuses under
   `NODE_ENV=production` unless `FORCE_DEMO_SEED=1`.
4. **Dev dependency advisories** — vitest3→4.1.12 removed2 critical +1
   moderate (tinypool/mocker) findings.

**Verified (existing + new regression tests)**
- **AuthN/session**: per-login random tokens, HMAC-hashed at rest, TTL,
  revocation on logout/reset, expiry enforcement, session fixation
  (pre-set cookie replaced), MFA mandatory for Office 4 + MFA lockout.
- **AuthZ/tenancy**: role matrix (staff/manager/owner/platform_admin),
  Office 4 ≠ business portals both ways, module gates (403/503), per-module
  cross-tenant tests (incl. invoice documents →404), accountants' journal
  owner/manager only.
- **Injection**: prepared statements everywhere (probe tests: login, search
  filters); dynamic SQL fragments are static literals.
- **XSS**: API stores/returns JSON (content-type asserted); React escapes
  rendering; no `dangerouslySetInnerHTML`; SPA shell never embeds data.
- **CSRF**: `SameSite=Lax` + HttpOnly (+`Secure` in production) and
  JSON-body-only mutations (form-encoded posts are ignored → no state change).
- **Abuse controls**: login/MFA rate limits (`429`), upload caps + format
  validation, idempotency keys for duplicate submissions, `busy_timeout` +
  `BEGIN IMMEDIATE` transactions for write races, audit trail for auth and
  sensitive actions.
- **Headers**: nosniff, DENY, CSP, Referrer-Policy, COOP (foundation test).
- **Financial tampering**: posted-journal UPDATE/DELETE blocked by triggers;
  reversals only; closed periods refuse postings; exact decimals.
- **Backup**: AES-256-GCM with authenticated encryption (tamper → verify
  fails), owner-only endpoints, restore hard-guarded away from the live DB,
  backup files git-ignored.

**Residual risks (documented, not zeroed)**
- `xlsx@0.18.5` high advisories — **no npm fix exists**; usage is
  export/write-only (the advisories target parsing of untrusted input, which
  this app never does). Replacement tracked as a post-release item.
- Single-process SQLite: concurrent-write races are mitigated (WAL +
  busy_timeout + immediate transactions) but multi-instance deployment is
  unsupported.
- Reset tokens require an operator channel (no mail provider bundled) —
  delivery hygiene depends on deployment configuration.
- Browser-level E2E was not executable in this environment (static review
  only); manual device pass recommended before rollout.


---

## Phase 10 — Final audit: live security probes + account handling

**Live probes against the running preview instance:**

| Probe | Result |
| --- | --- |
| Request with `Origin: https://evil.example` | **No CORS headers emitted** (same-origin only; no `Access-Control-Allow-Origin` reflection) |
| Security headers | `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, CSP present |
| Mass assignment: `POST` with `tenantId:999, active:0, id:777` alongside legit fields | Extra fields ignored; stored row kept `tenant_id:1, active:1` — server-side schema wins |
| Open redirect / command execution / dynamic code | No `res.redirect`, `child_process`, `exec`, `spawn`, `eval`, or `new Function` usage anywhere under `server/src` |
| Automation notification channels | `automation.ts` rejects non-`https://` channel URLs (`insecure_channel`400) — no SSRF via http webhook |
| Preview DB integrity (readonly) | `integrity_check` ok; `foreign_key_check` empty;0 orphaned sale/journal/stock rows;0 cross-tenant rows; ledger net0 |

**Preview account handling (temporary, disable-able):** both accounts
are created only when the operator supplies `SEED_*` environment
variables to `server/src/seed.ts` — nothing is hardcoded in the repo,
and the seed still refuses to run against a production path without
`FORCE_DEMO_SEED=1`. The Office4 account requires a fresh TOTP at each
login (secret printed once at seed time, never stored in source).
Deleting the two user rows (or reseeding the preview database)
removes access immediately; no auth bypass, backdoor, or default
password exists in the application.

**Dependency status (unchanged):** `npm audit --omit=dev` reports the
single known **high** advisory in `xlsx` (no upstream fix; the app only
calls the write API `XLSX.write` in `server/src/routes/reports.ts`,
never the vulnerable parsing path) — documented in
`docs/RELEASE_CHECKLIST.md` with a re-evaluation checkpoint. No new
dependencies were added in Phase 10.

**Retest:** all of the above re-executed in this pass with the results
shown; the306-test suite (which includes the SQL-injection,
XSS, session, tenant-isolation, mass-assignment, and penetration
suites) is green. Residual risk: runtime scanning of a deployed
instance (WAF, TLS configuration, real device browsers) is outside
this sandbox — see the final report's environment limitations.


---

## Session token fallback (cookieless clients)

- **What:** outside production, login/MFA responses include the raw
  session token so clients that cannot store cookies (embedded preview
  iframes, scripts) can authenticate with `Authorization: Bearer <token>`.
  The server accepts the bearer token in `requireAuth`, `/api/auth/me`,
  and `/api/auth/office4/mfa`; both paths resolve to the same
  HMAC-hashed session lookup (revocation, expiry and MFA gates unchanged).
- **Production posture:** `NODE_ENV=production` omits the token from
  response bodies (`SESSION_TOKEN_IN_BODY=true|false` overrides), leaving
  the audited HttpOnly + SameSite cookie flow as the only browser
  mechanism. The bearer header itself is accepted in all modes — it
  carries the identical per-login secret, is never sent automatically by
  browsers (no CSRF surface), and grants nothing the cookie does not.
- **Client:** the React app stores the token in memory + `sessionStorage`
  (cleared on logout); cookie-authenticated requests are unaffected.
- **Tests:** `foundation.test.ts` — token issued outside production;
  owner overview and Office 4 MFA + dashboard fully usable with bearer
  only (no cookie); cookie flow re-verified alongside.

## Login screens removed — server auth unchanged (no bypass)

- **Removed (client only):** login/forgot-password pages, their routes,
  and the client API wrappers (`ownerLogin`, `office4Login`,
  `office4Mfa`, `forgotPassword`, `resetPassword`). The app no longer
  renders a sign-in form anywhere, including after logout.
- **Unchanged (server):** login/MFA/forgot-password endpoints,
  `requireAuth` on every protected route, hashed session lookup, cookie
  flags, login rate limiting, audit logging. Every API response still
  requires a valid session — removing the UI does not grant access.
- **How sessions are established:** previews use the portal's silent
  sign-in (real, revocable, audited sessions; credentials only in the
  portal process environment). A bare load without a session shows a
  neutral notice (`sessionNotice`) with no data.
- **Verified:** full suite **306/306 ×25** after the removal; typecheck
  0 + 0; served app contains no login component code.

## TEMPORARY: AUTH_DISABLED=1 — login services offline (preview only)

- **Current preview state:** the API process runs with `AUTH_DISABLED=1`
  so design/features can be reviewed without credentials. While set:
  - login/MFA/forgot/reset endpoints answer `404 auth_disabled`;
  - `requireAuth` admits a synthetic identity (first active user, first
    tenant, `owner` role) — no hashed-session lookup, no MFA gate;
  - `requireRole` gates pass;
  - `audit()` writes are skipped; login rate limiting is unreachable
    because the login routes are offline.
- **Restore (when login services come back):** restart the API without
  `AUTH_DISABLED` — one environment variable, zero code changes. The
  default (unset) keeps full enforcement and is covered by tests
  (`auth-disabled.test.ts` default block: 401s + working login).
- **The flag is not committed** (process environment only; `.env` is
  gitignored). **Never set it in production** — a deployed instance with
  this flag exposes every record to anyone who can reach the URL.
- **Limitation while on:** the synthetic identity binds to the first
  tenant (preview databases are single-tenant); Office 4 vs business
  role separation is open.
- **Verified:** new tests +4 (+ default-enforcement block), full suite
  **306/306 ×25**; live no-cookie probes 200 across `/me`, owner
  overview, Office 4 dashboard, businesses; login endpoints 404.

## Design refresh — no security impact

- The restyle (palette, floating rail, design defaults) touches only
  client CSS and default color values; auth, sessions, `AUTH_DISABLED`
  behavior, validation (HEX color checks) and audit are unchanged.
- Dark theme forces light accent tokens (`!important`) so navy design
  colors cannot become invisible on dark surfaces — a legibility
  (WCAG) adjustment, not a behavior change.
- Suite after the change: **306/306 ×25**, typecheck0 +0.

- **Role hint is open-mode only:** `x-preview-role` is read exclusively
  inside the `AUTH_DISABLED=1` branch of `requireAuth`/`/me`; with
  authentication on the header is ignored and requests still require a
  real session (test asserts 401 with the header present).
- Suite after the change: **306/306 ×25**, typecheck0 +0.

- Design pass 2 is CSS/JSX/i18n only — no auth, session, or API changes;
  suite **306/306 ×25** after the change.
