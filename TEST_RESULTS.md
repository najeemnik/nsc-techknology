# TEST_RESULTS — NiK Smart Count

**Phase 4 requirements audit (2026-12-19) — brief re-read vs code:3 verified defects,
each fixed then retested; suite now `npm test` — **127/127 PASSED** (inventory 11→13,
purchases 12→14).** Typecheck 0, `vite build` OK, `npm audit --omit=dev` 0 vulnerabilities.
1. **Foreign-currency advances vanished from the supplier statement (accounting error,
   live-confirmed):** `advances.total` summed only functional-currency advances while
   `applied` counted every advance's functional applied share — a100 USD advance applied
   against AFN invoices returned `total5000 / applied10700 / balance -5700`. Fixed:
   convert each advance at its payment-date FX rate (the same rate used when it was
   posted); the live statement now reports `total12000 / applied10700 / balance1300`.
2. **Custody/consignment stock could never leave (broken feature, live-confirmed):**
   non-owned receipts create no cost layers, but `issueStock` routed them into
   `consumeLayers`, so every custody return adjustment and custody transfer-out failed
   with409 `insufficient_stock` despite sufficient quantity. Fixed: non-owned issues
   skip layer consumption and leave at value0 (never touching account1200); live retest
   — return -2 →201 (`entryId: null`), transfer →201 `movementIds [16,17]`.
3. **PATCH partial application (API integrity, live-confirmed):** suppliers/categories/
   warehouses PATCH applied earlier valid fields before a later field failed validation
   (a `{name, paymentTermsDays:-1}` payload returned400 but had already renamed the
   supplier). Fixed: validate the entire payload first, then apply once (warehouses in
   one transaction with the default-warehouse flip); live retest —400 with the name
   untouched.

Regression tests added: `inventory.test.ts` → `tracks custody stock separately: receive,
return and transfer with zero GL value` and `does not apply PATCH fields when a later
field in the same payload is invalid` (categories + warehouses); `purchases.test.ts` →
`converts foreign-currency advances to functional in the statement (never negative)` and
`does not apply supplier PATCH fields when a later field is invalid`.

**Phase 4 run:** 2026-12-19 · `npm test` — **123/123 PASSED**
(26 foundation + 30 Office 4 + 32 accounting + **11 inventory** + **12 purchases** +
12 client i18n/RTL). Typecheck (server+client) PASSED, `vite build` PASSED,
`npm audit --omit=dev` — 0 vulnerabilities (Phase 4 added **no new dependencies**).

**Phase 4 serial-integrity audit (2026-12-19) — one defect confirmed by live smoke plus
two latent gaps of the same class; each fixed with the regression test written first:**
1. **Orphaned serials (confirmed in live smoke)** — a negative adjustment on a
   `track_serials` product without `serials` decremented quantity to 0 while the serial row
   stayed `in_stock` forever, and the still-active row then blocked re-receiving that
   serial. Fixed: tracked products must name every unit on purchases, adjustments and
   transfers (`serials_required` / `serial_qty_mismatch`), validated inside the transaction
   (exists + `in_stock` + this product + this warehouse → `serial_not_found` /
   `serial_not_in_stock` / `serial_wrong_warehouse`); issues retire the row to inactive
   history (`status='retired'`, `active=0`), so a written-off serial re-enters later as a
   fresh active row instead of being permanently blacklisted.
2. **Positive adjustments silently dropped new serials** — `markSerials` was UPDATE-only,
   so a "found" unit's serial row was never created (qty and serials diverged in the other
   direction). Fixed: receipts upsert — reactivate a dormant row or INSERT one with
   warehouse/condition/ownership/cost/source.
3. **Count variances moved serialized quantity without naming units** — count lines carry
   no serials. Fixed: any nonzero variance on a serialized product is rejected
   (`serial_count_requires_adjustment` at count creation **and** at posting); zero-variance
   confirmation counts remain allowed, discrepancies must go through adjustments.

Regression test: `inventory.test.ts` → `requires and validates serials on serialized stock
movements (no orphaned serials)` — purchase/adjustment/count/transfer guards, write-off →
retire → re-receive → duplicate-active 409, serial follows its transfer, stock qty = live
serial count at every step. Live retest on :3000: all guards returned the expected codes,
re-receiving a written-off serial succeeded, TB 218,400 = 218,400 and
BS 53,800 = 53,800 after the whole sequence.

**Phase 3 run:** 2026-12-19 · `npm test` — **100/100 PASSED**
(26 foundation + 30 Office 4 + **32 accounting** + 12 client i18n/RTL).
Typecheck (server+client) PASSED, `vite build` PASSED,
`npm audit --omit=dev` — 0 vulnerabilities (Phase 3 added **no new dependencies**).

**Phase 3 audit (2026-12-19) —6 verified defects found by re-inspecting the implementation
against its requirements; each reproduced with a failing test first, then fixed:**
1. **Reversed journal rows were editable** — `trg_je_block_update` only guarded
   `OLD.status='posted'`, so a `reversed` entry could be UPDATEd (including flipping
   `status` back to `'posted'`). Fixed by migration `004_audit_fixes.sql`: the trigger now
   covers `posted|reversed` and permits only the posted → reversed transition with all other
   fields unchanged. Regression test attempts direct SQL tampering on the reversed original.
2. **Non-system accounts with journal activity could be deactivated** — statements/trial
   balance filter `active = 1`, so archiving a used account made
   `statement-reconciliation` throw `balance_sheet_out_of_balance` (500). Fixed: the
   in-use guard now applies to **all** accounts (403 `account_in_use`; system accounts keep
   their `system_account_in_use` code); unused accounts still toggle.
3. **Invalid journal `side` silently coerced to `debit`** — a balanced entry with
   `side: "banana"` posted 201. Fixed: `resolveLines` rejects anything other than
   `debit|credit` with 400 `invalid_side`.
4. **Reversing one AR invoice closed a different open invoice** — reversal contra lines
   carried party tags and participated in FIFO as settlements. Fixed: `openItems` excludes
   reversal entries (`reversal_of IS NULL`) from both tagged items and settlements;
   reversed originals were already excluded by status, so voided documents net to zero
   while unrelated open items stay open.
5. **Duplicate partner/register names crashed with 500** (UNIQUE violations). Fixed:
   pre-checks return 409 `name_taken` on create and on partner rename.
6. **Zero balances were rejected as invalid** — `counted: "0"` (empty cash box) and
   `statementBalance: "0"` returned 400 because `isValidAmount` excludes zero. Fixed:
   both now accept zero via `isValidDec` + non-negative check (negatives still rejected).

Audit regression tests: `server/tests/accounting.test.ts` → `describe('audit regressions
(Phase 3 audit)')` (6 tests). Result after fixes: **100/100 green**, typecheck clean,
build OK; live API spot-checks (invalid side 400, duplicate name 409, zero count 201,
reconciliation still balanced) passed against a real server on :3000.

**Phase 3 additions (`server/tests/accounting.test.ts`,26 tests — all required tests):**
- **Debit = credit:** balanced post → 201 + trial-balance equality; unbalanced → 422
  `unbalanced:`; single-line → 400 `min_two_lines`; zero/negative → 400 `invalid_amount`.
- **Decimal precision:** 0.1 + 0.2 = `0.3` exactly (never float drift); 6 decimal places
  preserved; >6dp rejected at the API.
- **Capital contributions:** opening capital → partner capital account (3101), ownership sum
  >100% → 409, additional contribution updates balance, distribution = Dr 3300 / Cr partner.
- **Owner withdrawals:** Dr 3200 / Cr cash; income statement and expense list untouched
  (never an expense); equity reduced on the balance sheet; financing outflow in cash flow.
- **Expense classification & workflow:** pending → approve (Dr expense / Cr AP) → pay
  (Dr AP / Cr cash); capex kind → Dr 1500 Fixed Assets, excluded from income statement,
  cash-flow investing −200; reject posts nothing; re-approve → 409; attachments: valid data-URL
  accepted, remote URL → 400, >60k → 400.
- **Cash transfers:** transfer/deposit/withdrawal move money with total-cash invariant;
  receipts/payments post to the register; daily closing variance (counted − computed) + lock
  (re-lock/re-close → 409 `closing_locked`); reconciliation: exact match → 201, mismatch → 400
  `recon_out_of_balance`, outstanding deposit ties the statement, history listed.
- **Foreign currency:** posting without a rate → 400 `fx_rate_required`; functional-currency
  rate rejected; USD purchase keeps original `amount`/`currency`/`fx_rate` with exact
  `amount_func` (100 × 70.50 = 7050); exchange in both directions with wrong AFN target → 400
  `exchange_rate_mismatch`; books stay balanced.
- **Reversals:** contra entry created, original `status=reversed` + `reversedBy`, contra carries
  `reversalOf`; account balances net to 0; double reversal → 409; **DB triggers** reject direct
  SQL UPDATE/DELETE of posted rows (`posted_entry_immutable`).
- **Closed periods:** out-of-order close → 409 `previous_period_not_closed`; closing entry moves
  P&L → 3300; posting and expense approval inside a closed period → 409 `period_closed`;
  double close → 409.
- **Statement reconciliation:** scenario (opening balances + tagged AR settled FIFO to 0 +
  supplier AP settled to 0 + expense + drawings + capital + transfer) → trial balance equal,
  balance-sheet identity, cash flow opening + net = closing, income statement totals exact.
- **Atomic rollback:** expense payment with a payment date in a closed period → 409 with **zero
  partial entries** (accrual rolled back), expense remains `pending`, books still balance.
- **Unauthorized access:** no session → 401; staff and platform_admin → 403 (manager allowed);
  cross-tenant: no journal visibility, reversal → 404 `entry_not_found`, per-tenant entry
  numbering (both tenants start at 1); module disabled → 403 `module_disabled`, unavailable →
  503 `module_unavailable`, `cash_bank` disabled does not block `accounting`.
- **Defaults:** a new Office 4 business gets the system chart (20 accounts), default cash
  register, ≥12 open fiscal periods, ≥8 expense categories.

**Phase 3 defects found & fixed during Test→Fix→Retest:**
migration `registers.created_by` missing; schema drift between 003 and route code
(expense_categories/expenses/partners/cash_closings/bank_reconciliations/reconciliation_items/
fx_rates aligned to the released code before commit); default register `created_by=0` FK
violation → NULL; `withTransaction` lacked a nesting guard (reversal→post double-BEGIN) → depth
join; `sumOf` used `isValidAmount` (skipped negatives) → balance-sheet 500s → `isValidDec` now
accepts `-`; `isValidDec` regex rejected negatives; `cashFlow` selected non-existent
`accounts.register_id` → 500; opening-only-first counted only non-opening entries → now blocks
any subsequent entry; partner percent validation rejected `0` → `isValidDec`; `reversal_of` was
never set on contra entries → `postJournal.reversalOf` + test; cash-flow reversals now inherit
the original entry's classification; Office 4 registry/dashboard tests updated for the 4
newly-available finance modules.

**Phase 3 live API smoke (real server on :3000, fresh seeded DB):** owner login; chart
(20 accounts, AFN); 12 open periods; balanced journal 201 / unbalanced 422;
`statement-reconciliation` → TB balanced 97000 = 97000, BS balanced 68800, CF reconciles with
opening 0 + net 61700 = closing 61700; drawings + reversal → financing nets to zero for the pair
(reversal inherits classification); expense pay 201; partner/capital/distribution 201; FX rate +
USD purchase 201; bank transfer 201; daily closing variance; close-period ordering 409; double
reversal 409; anonymous 401; owner → Office 4 403 — all as expected.

**Not tested:** visual/responsive behavior of any Phase 3 UI — **NOT TESTED** (no Phase 3 UI was
built; statement interfaces are explicitly deferred to Phase 7, and no browser automation is
available in this environment).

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

## Phase 4 — required-scenario coverage (`purchases.test.ts` 12 + `inventory.test.ts` 11)

| Required scenario | Test(s) |
|---|---|
| Cash purchase | cash purchase updates inventory, cash and the ledger atomically (AP stays zero) |
| Credit purchase | credit purchase creates AP with due date; supplier payment settles it |
| Partial purchase | partial purchase splits cash and AP, then a supplier payment closes the balance |
| Landed cost | computes landed cost exactly: 20,000 goods + 500 transport + 200 other = 20,700 inventory; capitalizes eligible costs and expenses ineligible ones to the P&L |
| Inventory valuation | FIFO, weighted average and specific identification (inventory); GL 1200 = stock value proven through purchase → payment (purchases integration) |
| Warehouse transfers | transfers stock between warehouses, conserving value and preventing over-transfer; serials follow the stock |
| Duplicate serials | prevents duplicate active serial numbers (API 409 + direct-SQL backstop expects the partial unique index to throw) |
| Stock adjustments | posts authorized stock adjustments with GL entries and blocks negative stock; serialized-movement regression (serials_required / wrong-warehouse / retire → re-receive) |
| Supplier balances | tracks supplier balances across multiple invoices and FIFO payments; advance payments recorded as an asset and applied to purchases |
| Accounting integration | keeps the whole ledger consistent through purchase → payment; supplier price history; PO → goods received → invoice atomically |
| Concurrent operations | handles concurrent operations: sequential numbering, one winner per serial and per stock |
| Transaction rollback | rolls back the entire purchase when the accounting leg fails (closed period) |
| Physical counts | snapshot, variance posting, lock, double-post 409; serialized variance gate |
| Products/dynamic forms | category schemas seeded and specs validated (snake_case keys); brands/models/variants/barcodes/QR; image size+count caps |
| Reservations/thresholds | respects reservations, minimum thresholds and slow-moving stock |
| Multi-tenant/roles | isolates tenants and enforces roles/module gating on inventory routes |

**Live API smoke (Phase 4, server on :3000, curl):** login → category/spec create →
supplier → credit purchase 20,700 (landed 700 split) → valuation 20,700 → AP 20,700 →
payment → AP 10,700 `partial` → advance 5,000 + apply → transfers with real movement ids →
duplicate serial 409 → adjustments/counts → invalid_spec → **serial-integrity retest
(all guards + re-receipt)** → TB/BS balanced after every operation.

---

## Phase 5 — Sales, Returns & Quick Trading (2026-12-19)

**Suite: `npm test` → 9 files, 171/171 passing** (foundation 26, office4 30,
accounting 32, inventory 13, purchases 14, **sales 19, returns 13, trading 12**,
i18n 12). `npm run typecheck` 0 errors; `npm run build` OK. office4 expectations
updated for the four new available modules (shipped list 11, dashboard `total − 11`,
requireModule-503 now `pc_builder`).

| Required scenario | Test(s) |
|---|---|
| All sales types | sales: cash / credit / partial / installment suites (stock, register, journal, due date, AR FIFO) |
| Wholesale + retail pricing, discounts, trade-ins, service sales | POS lookup defaults (no cost leak), pro-rata order discount, trade-in receipt + journal, 4200 service revenue |
| Suspended sales + quotations | draft changes nothing → complete posts once (re-complete 409), delete draft, quote convert exactly-once + cancel |
| Customer receipts / advances / credit balances | FIFO receipt closes AR; advance → 2150 credit balance → `advances/apply` → AR closed, remainder stays |
| Duplicate submissions | `client_ref` idempotency on sale, sales return, purchase return, quick trade (200 + `duplicate:true`, single stock/journal effect) |
| Simultaneous serial-number sales | two parallel POSTs same serial → exactly `{201, 409}`; tracked sales require exact serials |
| Financial rollback | mixed-serial failure leaves stock, cash and journal untouched |
| Staff cost visibility | staff sees no `totalCost`/`grossProfit`/`cogs`; owner does |
| Returns full/partial, caps | credit note restores sellable stock + reverses revenue/COGS; cash refund moves register; cumulative cap 409 `return_exceeds_sold` |
| Exchanges | return + replacement sale in one tx; AR nets (400 − 400 + 350 = 350) |
| Defective classification | defective return lands in `defective` bucket, never `new`/`used` |
| Warranty returns | sold serial reactivates to `in_stock` and resells |
| Purchase returns | AP debit note (carrying value), cash refund, per-line cap 409, returned serial retired + sibling still sellable |
| Commission accounting (Example C) | consign 10 → sell 10 → Cr4900 2,500 only (no Cr4100), payable 20,000, statement `commissionIncome`, over-consignment 409, `below_owner_price` 400 |
| Temporary custody (Example B) | borrow/return move no money or journal (`entryId:null`), pending custody tracked, over-return 409 |
| Accounting Example A | rev 22,500 / COGS 20,000 / GP 2,500 / cash 22,500 / 2170 payable 20,000 / stock 0; with 300 expenses → contribution **2,200** (reported, not an account) |
| Partial settlements | settlement trades drop 2170/1170 stepwise (20,000 → 8,000; 1,500 → 0), directions never netted |
| Supply, direct delivery, exchange | FIFO cogs, return caps at sale price, principal vs agent legs, two-sided exchange stock/ledger |
| Inter-shop statements | products received/supplied/returned, pending custody, opening/closing 1170+2170, margins, commission |
| Workload >100 tx/day | 120 rapid quick-trades in one day: all posted, stock nets 0, cash +18,000, summary 120/18,000/12,000/6,000, every trading journal balanced |
| Accounting reconciliation | mixed return sequence: all journal entries balance (dr = cr), AR matches statement, stock conditions correct |

**Live API smoke (Phase 5, server on :3000):** migration 006 applied over the existing
Phase-4 database (journal_lines rebuild preserved posted rows; `party 'shop'` check live;
1170/2150/2170 present; modules available) → login → shop create → quick trade posts with
balanced legs `[1200 Dr200, 5100 Dr200, 4100 Cr300, 2170 Cr200, 1010 Dr300, 1200 Cr200]`
→ summary/statement/POS endpoints respond → serialized trade correctly409
`serials_required`, re-sale after full issue correctly 409 `insufficient_stock`.

## Phase 5 requirements audit (2026-12-19)

| Check | Result |
|---|---|
| Staff POST cost leak (`cogs`/`margin` on create/complete/convert) | **fixed** — `stripSale` deletes `cogs` + `margin`; regression asserted in `staff can sell but never sees cost or profit` |
| Dead lines in `GET /api/trading/:id` | **removed** — unused `listQuickTrades` result + `void result` |
| Statement `advanceBalance` float sum | **fixed** — exact `decAdd`/`decSub` reduce over `journal_lines.amount_func` |
| USD credit sale at FX rate 70 (NEW) | doc-currency AR/revenue `20 USD` with `amountFunc 1400`, AFN COGS `200`, functional dr = cr, statement open item `1400.000000` |
| Split payments across two registers (NEW) | `120 + 180` exact, both register balances move, journal balanced |
| Tendered 500 / total 300 (NEW) | change `200`, register +300 only, cash leg `Dr1010 300` |
| Suspended draft + trade-in (NEW) | draft posts nothing; complete without trade-in → 400 `trade_in_required`; completion issues stock, receives the trade-in unit, cash +200, journal balanced |
| Full suite after audit | **175/175** — foundation 26, office4 30, accounting 32, inventory 13, purchases 14, sales 23, returns 13, trading 12, i18n 12; typecheck 0; build OK |

## Phase 6 — Business Administration & Specialized Services (2026-12-19)

| Area | Result |
|---|---|
| Customer balances & purchase/payment history | **pass** — credit sale + receipt: history rows, statement balance = open items (`600`), FIFO-applied receipt |
| Customer credit limits | **pass** — first sale allowed, second over limit → **409 `credit_limit_exceeded`**, receipt frees headroom |
| Customer installments & due dates | **pass** — schedule with due dates, outstanding per row, overdue flag false for future dues |
| Customer categories & contact fields | **pass** — POST/PATCH validate email / paymentTermsDays / category; `?category=` filter |
| Customer-specific prices | **pass** — override beats channel default (`2 × 450 = 900`, not 1000); GET/POST `/:id/prices` upsert |
| Supplier price comparison & statement | **pass** — latest quote per supplier, `costFunc` sorted asc with `best`; dueItems schedule balance `600` |
| Salary payments (pay now) | **pass** — Dr6200/Cr1010, register −5000, history row `paid`, balanced |
| Salary accrual & settlement | **pass** — due path Dr6200/Cr2180, outstanding `3000`, settle Dr2180/Cr1010 register −3000, double-pay → 409 |
| Bonuses / commissions / deductions / advance recovery | **pass** — gross 4800 (4000+500+300), advance 1000 recovered from Dr1510, withholding 100 → Cr2190, net 3700 cash out, deduction details persisted |
| Salary idempotency | **pass** — same client_ref → 200 duplicate, single row + single journal |
| Employee performance | **pass** — attributed sale → revenue `600`, commission 10% = `60` |
| Staff permissions (payroll/warranty/repairs/pc-builder) | **pass** — every endpoint 403 for `staff` sessions |
| Warranty activation (post-sale) | **pass** — auto store card per serial (12-month terms, expiry +12 months), no card without terms |
| Warranty manufacturer/supplier tracking | **pass** — card on purchase receipt (line terms), manual supplier coverage, dup → 409 `warranty_exists`, supplier claims view |
| Warranty claims & replacements | **pass** — claim bumps claim count; expired → 409 `warranty_not_active`; replacement issues spare serial (stock → sold), Dr6700/Cr1200, continuation card keeps ORIGINAL expiry, replaced card terminal |
| Repair workflow & sensitive data | **pass** — full state machine + invalid transitions 409; LIST omits serial/problem/specs/condition, detail returns them |
| Repair inventory consumption | **pass** — stock 2 → 0 at paid, `kind='repair'` movement −2, parts editable only pre-payment (409 after) |
| Repair revenue & accounting | **pass** — ONE journal: Dr1010 260 / Cr4200 100 / Cr4100 160 / Dr5100 100 / Cr1200 100, dr = cr, register +260; credit settlement Dr1100 with party customer, no cash line |
| PC Builder calculations | **pass** — acquisition `520`, subtotal `870`, discount `150`, assembly `80`, total `720`, margin `200`; discount > subtotal → 400; invalid slot → 400 |
| PC Builder compatibility | **pass** — complete specs → `verified` + approve; socket/case/PSU conflicts → `unverified` + `conflict` marker + approve **409 `incompatible_components`**; missing specs → warnings only, approval allowed (warn-allow-approve) |
| PC Builder → real sale | **pass** — convert 201: sale `950` (= totalSell), build `converted` + saleId, sales list + journal present, second convert → 409 |
| PC Builder lifecycle & idempotency | **pass** — status filter, cancel terminal, approve/cancel on cancelled → 409, repeated client_ref returns same build |
| Defects fixed this phase | default-price `''` fall-through (sales), salary history ambiguous `tenant_id`, missing due-path accrual journal, stock_movements CHECK (008) |
| **Full suite** | **209/209** — foundation 26, office4 30, accounting 32, inventory 13, purchases 14, sales 23, returns 13, trading 12, customers 7, payroll 7, warranty 6, repairs 6, pcbuilder 8, i18n 12; typecheck 0 |

## Phase 6 audit (2026-12-19)

| Check | Result |
|---|---|
| Employee profile update (NEW) | PATCH updates role/permissions/baseSalary/commissionRate/phone/jobTitle, deactivate→reactivate, duplicate name → 409 `employee_exists`, rate `2` → 400 `invalid_rate`, unknown id → 404, staff → 403 |
| Supplier warranty claims view (NEW) | `GET /api/warranties/suppliers/:id/claims` now returns `claims` alongside `warranties`: serial, product, issue, resolution, `supplierClaimed: true`, status |
| Requirement sweep | all Phase 6 bullets re-verified against code (customers, suppliers, payroll, warranty, repairs, pc-builder); no other gaps found |
| Full suite after audit | **210/210** — foundation 26, office4 30, accounting 32, inventory 13, purchases 14, sales 23, returns 13, trading 12, customers 7, payroll 8, warranty 6, repairs 6, pcbuilder 8, i18n 12; typecheck 0 |

## Phase 7 — Dashboards, Reports, Invoices & Printing (2026-12-20)

**Full suite: `npm test` →232/232 passing across16 files** (typecheck server+client0,
`vite build` ok).

New files:

- `server/tests/reports.test.ts` (12):
  - dashboard totals from real records (today sales1600/purchases5000/GP600, payables5000,
    cash1600, receivables800, inventory3500, overdue=AR, low stock, pending repairs,
    upcoming rent via future-dated expense);
  - **ledger reconciliation**: dashboard balances == trial-balance nets (1100/2100/1200);
    GL closing == trial-balance net for account1100; AR aging total == open items ==
    dashboard receivables; income-statement net == balance-sheet current result;
    balance sheet balances (assets == liabilities+equity);
  - chart series daily buckets exact (sales1600/GP600/purchases5000 on today) + monthly variant;
  - permissions: staff403, tenant isolation (second tenant all zeros);
  - sales/purchases/returns/expenses/profit reports with real documents (return via
    returnable-lines endpoint, expense approve → functional total200, GP600 after return);
  - inventory valuation3980 / movement / stock aging3980 / best-selling qty3 /
    slow-moving idle≥90d / profit-by-product revenue2400−cogs1500=900;
  - capital & partner reports from party-tagged journals (contribution10000);
  - employee-sales revenue2400; trading/warranty/fx reports respond with real rows;
  - exports: xlsx (PK zip, content-length>500), csv (title+row values), pdf (%PDF-);
  - validation: staff403, unknown report404, bad format400, ≥24 report names.
- `server/tests/invoices.test.ts` (10):
  - completed sale auto-generates invoice (DB row: number INV-000001, total1600,
    byteSize, templateSnapshot; PDF bytes == `LENGTH(pdf)`; reprint idempotent —
    identical bytes; template redesign does NOT touch the original document);
  - purchase invoice / quotation / credit note (visual-order extraction) / account
    statement / repair receipt generation + download;
  - warranty card generated for serial product sale (extracted text contains
    `WARRANTY CARD` + serial);
  - **RTL**: fa invoice embeds `FontFile2`; extracted text contains visual order
    `فروشفاکتور` and NOT logical `فاکتورفروش` (space-stripped compare);
  - **thermal dimensions**:80mm → MediaBox `226.77`pt,58mm → `164.40`pt,
    custom100mm → `283.46`pt; paper_size metadata updates on forced regeneration;
  - designer: valid config saved (primaryColor #112233, A5), invalid color/paper
    sanitized to defaults, live preview returns a PDF with the requested MediaBox;
  - autoPrint: false by default → true after `printPreferences.autoPrint` persisted;
  - permissions: staff list/download200, templates/generate403, other-tenant document404,
    unauthenticated401; unsupported doc type/ref400, missing document404.

Regression: `office4.test.ts` updated for the module flip (shipped=16, unavailable
example now `notifications`, `total - 16`).

## Phase 7 audit (2026-12-21)

**Full suite: `npm test` →236/236 across16 files** (typecheck server+client0,
`vite build` ok). New coverage on top of the Phase7 suite:

- `invoices.test.ts` →13 tests: **debit note** end-to-end (purchase → purchase
  return → DBN document + PDF text `DEBIT NOTE` + supplier name + document index);
  **Pashto (ps) rendering** (FontFile2 + visual-order title `فاکتورفروختد`,
  logical order absent); **A3/A5 MediaBox** (841.89 /419.53) beside the existing
  A4/80mm/58mm/custom checks; designer `fontFamily` round-trip; unknown-ref
  handling updated (debit_note missing record →404, malformed ref →400).
- `reports.test.ts` →13 tests: **GL balance blank without account filter**
  (mixed-account view no longer shows a meaningless running balance);
  **warehouse filter** on stock-aging (default warehouse keeps3980, unknown →0 rows);
  **product filter** on slow-moving (idle product isolated, recently-sold →0 rows).

---

## Phase 8 test results (2026-12-19) — **272/272 across19 files**

- `automation.test.ts` →15 tests: config validation (bad time/days/frequency,
  incomplete + insecure channel config), **Thursday summary + rerun dedupe**,
  debt minimum-amount gate, low-stock per-day dedupe, **rent window (−7d),
  twice-daily delivery, stop-after-payment**, salary before-deadline + stop
  when paid, suspicious-login (≥3 fails/day) and below-cost alerts, **Office-4
  announcement fan-out + re-activation dedupe**, tenant/user privacy
  (cross-tenant + cross-user isolation), delivery channels (local provider
  hit, disabled → skipped, duplicate → no re-send), BI actual/estimate labels +
  assistant GET-only/read-only/no-mutation, staff →403.
- `pwa.test.ts` →14 tests: manifest standalone + **declared icon sizes match
  real PNG headers** + ≥144px install icon, index.html viewport/theme-color/
  manifest/apple tags, **sw.js never caches `/api/*`** (guard precedes any
  cache write), shell precache + SKIP_WAITING/push/click/sync handlers,
  sync **replay (single sale, identical result)**, **409 conflict applies
  nothing**, failed-op replay = one record, malformed-key/type →400, staff
  sales-only (expense →403), operation log privacy, module gate503,
  About endpoint facts + LinkedIn validation/persistence.
- `client/tests/offline.test.ts` →7 tests: enqueue pending + unique keys,
  applied only after explicit ack, network failure keeps pending and **retries
  with the same idempotency key**, conflict surfaced and not auto-retried,
  failed → controlled retry, offline → no requests (drafts stay queued),
  applied audit trail until cleared.
- `office4.test.ts` updated: shipped list =18/18 (notifications, pwa_offline),
  dashboard unavailable count = total−18,503 guard test now flips a module to
  `unavailable` temporarily instead of relying on a not-yet-shipped module.
- Unchanged suites (invoices13, reports13, trading14, purchases14, …) all green.

### Phase 8 audit re-run (same day)
`npm test` → **272/272 across19 files** after audit fixes (missing `error`
i18n key ×3, `apple-touch-icon`, test dead-code cleanup); typecheck0
(server+client); `vite build` ok. No test files were skipped — every required
Phase-8 category (schedules, Thursday, rent cancellation, salary, duplicate
prevention, PWA installation metadata, offline drafts, synchronization, retry
safety, mobile compatibility, data privacy) has an executed test.

---

## Phase 9 — Final test results

**Full suite:306 passed /0 failed /0 skipped across25 files** (vitest
**4.1.12**, sequential, `npm test`). Typecheck0 (server + client);
`vite build` ok.

New files (22 tests):

| File | Tests | Covers |
| --- | --- | --- |
| `server/tests/release.test.ts` |2 | end-to-end financial workflow with per-step invariants (TB/BS/CF, AR↔GL, AP↔GL, inventory↔layers, gross vs net), duplicate idempotency, rollback, closed-period lock, staff role gates |
| `server/tests/security.test.ts` |9 | credential non-exposure, session fixation + cookie flags, SQLi probes (auth + filters + tenant scoping), reset-token log hygiene, CSRF JSON-only mutations, invoice-document IDOR, XSS JSON round-trip, path traversal/secret non-disclosure, audit trail |
| `server/tests/backup.test.ts` |8 | encrypted manual backup + history + audit, owner-only access, verify (clean/tampered/traversal), **restore drill (live DB untouched)**, retention, config validation, scheduled `backup` job, failed-backup critical alert |
| `server/tests/performance.test.ts` |4 |1000-product catalog search budgets,50-sale POS burst + invariants, multi-report + CSV export over200 documents, **10 concurrent sales race** |

Re-run after every Phase-9 change; final state above is the release record.
All prior suites unchanged: accounting33, foundation27, office430, sales24,
customers, inventory, invoices, purchases, payroll, pcbuilder, reports14,
repairs, returns14, trading14, warranty, automation15, pwa14, sync/offline
(client7), i18n12.

**Not executed here (environment limits, honest note):** real-browser E2E /
device screenshots, live Web Push delivery, TLS termination, multi-process
load tests. Static + API-level substitutes are documented in
`docs/RELEASE_CHECKLIST.md`.

### Phase 9 audit re-run (same day)
`npm test` → **298/298 across25 files** after the audit (added the
concurrent-sales race test to `performance.test.ts`, now4 tests); typecheck0
(server+client); `vite build` ok. No test files were skipped. Executed
beyond the suite: live production-artifact smoke (`/api/health`200, SPA200,
auth-gated `/api/about`401, invalid login401 JSON) and a one-off ad-hoc
concurrency probe before it was committed as a test.


---

## Phase 10 — Final master audit: end-to-end simulation (new)

New file `server/tests/master-e2e.test.ts` (+3 tests, grouped in one file,
reusing the office4/totp/app test infrastructure):

| Test | Covers | Result |
| --- | --- | --- |
| `master E2E → scenario A–S` | Office4 creates business → owner login (18/18 modules) → opening capital → cash/credit/partial purchases → cash/credit/partial/installment sales → customer payment → purchase return (AP) → sales return (credit note) → product exchange → supplier payment → expense approve+pay → drawings → partner capital contribution → USD register + historical FX advance (70×100=7000 AFN) → warehouse transfer (value conserved) → failed oversell rollback (journal count unchanged) → duplicate `clientRef` posts once (201 then200) → invoice PDF (magic + length) → reconciliation API (TB/BS balanced, cash flow reconciles) → AR=GL1100, AP=−GL2100, GL1200=layer value → gross≠net (COGS + expense) → period close then `period_closed`409 for sale and journal → Office4 routes 403 for owner → DB row counts | PASS (641ms) |
| `Office4 control` | stock via purchase → sale OK → Office4 disables `sales` (tenant-scope grant) → **direct API sale blocked (403/503 `module_disabled`)** while journal/sales rows stay intact → re-enable → sale OK → revoke sessions (old cookie 401) → password reset issues one-time password → login with it → suspend business (owner login refused) → reactivate | PASS (385ms) |
| `quick trading edges` | negative quantity and negative unitCost refused (4xx, never5xx) → five concurrent `buy_resell` trades (distinct `clientRef`) → statuses ∈ {201,400,409} (no5xx) → stock net0 (bought+sold inside each trade) → TB/BS balanced → `quick_trades` count equals successful posts | PASS (271ms) |

**Phase 10 final regression:** `npm test` → **298/298 across25 files**
(vitest 4.1.12, sequential), typecheck0 ×2, `npm run build` ok,
i18n 12/12 within the suite. `npm audit --omit=dev`: **1 high — `xlsx`
(known, no fix published; write-only usage documented in
`docs/RELEASE_CHECKLIST.md`)** — unchanged from Phase 9.

**Defects found in Phase 10:** no application defects;3 test-harness
corrections during authoring (seed pointed at the unserved `preview.db`
instead of the live `nsc.db`; grant PUT returns200 not201; lock-test sale
needed purchased stock). Fixed before the run above; nothing in `src/`
changed this phase.


---

## Post-Phase 10 — optional Office 4 MFA + timezone-stable alert tests

| Change | Tests | Result |
| --- | --- | --- |
| Office 4 login now honours `mfa_enabled`: `needsMfa = platform_admin && mfa_enabled === 1` (seeded default stays `1`; preview account set to `0` for password-only sign-in) | `foundation.test.ts` +1 (`allows password-only Office 4 login when MFA is disabled for the account`); the `mfa_not_enrolled` hardening test now keeps `mfa_enabled = 1` so coverage is unchanged | PASS |
| Fixed day-boundary flakiness: the alerts job compares rows to the **Asia/Kabul** business date while three tests stamped rows with the **UTC** clock — they failed only between 19:30–24:00 UTC | `automation.test.ts` ×2 (suspicious-login, below-cost) and `backup.test.ts` ×1 (failed backup) now pin both the row dates and the job `at` to one fixed instant | PASS (verified inside the previously failing window) |

**Final:** `npm test` → **299/299 across25 files**, typecheck server0 + client0.


---

## Session token fallback (cookieless clients)

| Change | Tests | Result |
| --- | --- | --- |
| Login/MFA responses include `sessionToken` outside production; `requireAuth`, `/me` and `/office4/mfa` accept `Authorization: Bearer` alongside the cookie (same hashed-session lookup) | `foundation.test.ts` +2: owner overview with bearer only; Office 4 MFA + dashboard with bearer only (cookie flow re-asserted) | PASS |

**Final:** `npm test` → **306/306 across25 files**, typecheck server0 + client0.

## Post login-UI removal regression

| Change | Verification | Result |
| --- | --- | --- |
| Login pages/routes/components removed from the client (server auth API untouched) | Full suite `DATABASE_PATH=':memory:' COOKIE_SECURE='false' npx vitest run` → **306/306 across 25 files** | PASS |
| Typecheck after removal (App, api.ts, Office4Design, locales) | `tsc -p tsconfig.client.json` + `tsc -p tsconfig.server.json` → **0 + 0 errors** | PASS |
| No login code reachable in the served app | vite `/src/App.tsx` → 0 `LoginPage`/`ForgotPassword` refs; deleted page URLs serve only the SPA shell (no component) | PASS |
| Entry pages are the dashboards (portal landings + watchdog injection) | office4 `/office4/login` → landing start `/office4/dashboard`; owner `/` → landing start `/owner`; cookie'd loads return SPA HTML with `data-preview-watchdog` | PASS |

**Final:** `npm test` → **306/306 across 25 files**, typecheck server0 + client0.

## AUTH_DISABLED=1 preview mode (login services offline)

| Change | Tests | Result |
| --- | --- | --- |
| Under `AUTH_DISABLED=1`: session-less `/me` + owner + Office 4 routes → 200; owner/office4 login, MFA, forgot/reset → 404 `auth_disabled`; audit writes skipped; logout still 200 | new `server/tests/auth-disabled.test.ts` +4 | PASS |
| Default (flag unset) still enforces authentication: session-less owner overview + Office 4 dashboard → 401, owner login → 200 | same file | PASS |
| Full regression after the change | `DATABASE_PATH=':memory:' COOKIE_SECURE='false' npx vitest run` → **306/306 across 25 files**; typecheck server0 + client0 | PASS |
| Live preview (API restarted with the flag) | no-cookie me/overview/dashboard/businesses = 200; all login endpoints = 404 `auth_disabled`; portals land on the dashboards | PASS |

**Final:** `npm test` → **306/306 across 25 files**, typecheck server0 + client0.

## Design refresh regression

| Change | Verification | Result |
| --- | --- | --- |
| Palette/shell/sidebar restyle + design defaults (client CSS, `DEFAULT_DESIGN`, Office4Design, invoice print color) | full suite `DATABASE_PATH=':memory:' COOKIE_SECURE='false' npx vitest run` → **306/306 across 25 files**; typecheck server0 + client0 | PASS |
| New defaults served to clients | live `GET /api/settings/public` → `primaryColor #171c2a`, `secondaryColor #ffd9e0` | PASS |
| New stylesheet served by the dev server | `GET /src/styles.css` → new tokens (`#f4f5f7`, `#171c2a`, `#ffd9e0`, `--on-primary`), floating-rail rules (`margin: 14px`, `116px` column) present | PASS |

**Final:** `npm test` → **306/306 across 25 files**, typecheck server0 + client0.

## Office 4 identity fix + owner Modules tab

| Change | Tests | Result |
| --- | --- | --- |
| Preview portal role hint (`x-preview-role`) honored under `AUTH_DISABLED=1`; ignored (401) when the flag is unset | `auth-disabled.test.ts` +1 | PASS |
| Owner panel Modules tab (client) — full regression | `npx vitest run` → **306/306 across 25 files**; typecheck server0 + client0 | PASS |
| Live per-portal identity | :5174 `/me` → platform_admin (admin4@preview.local); :5175 `/me` → owner; office4 dashboard/modules/businesses 200; owner overview/modules 200 (18/18 allowed) | PASS |

**Final:** `npm test` → **306/306 across 25 files**, typecheck server0 + client0.

## Design pass 2 regression

| Change | Verification | Result |
| --- | --- | --- |
| Reference look (dark page, tiles, pastel chips, circle buttons, subtitles) + 18-module tile grid on Overview | full suite → **306/306 across 25 files**; typecheck server0 + client0 | PASS |
| New i18n keys in all three locales (parity + no-empty rules) | `client/tests/i18n.test.ts` 12/12 | PASS |
| New assets served live | vite `/src/styles.css` (dark bg, tile/chip/pastel rules), `OwnerPanel.tsx` (tile grid), `ui.tsx` (subtitle), locales ×3 | PASS |

**Final:** `npm test` → **306/306 across 25 files**, typecheck server0 + client0.
