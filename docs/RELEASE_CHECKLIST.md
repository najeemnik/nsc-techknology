# Release Checklist, Known Limitations & Residual Risks

**Product:** NiK Smart Count — Simple Store Management System
**Developer:** Ahmad Najeem Nik

## Release gate (Phase 9 — final)

| Criterion | Status | Evidence |
| --- | --- | --- |
| Core workflows functional (POS, inventory, purchases, customers, returns, repairs, warranties, trading, payroll, reports, invoices, settings) | ✅ PASS | 306/306 tests across 25 files (`npm test`), incl. per-module suites + Phase 10 master E2E |
| Accounting reconciliation tests pass (debits = credits, BS identity, AR/AP ↔ GL, inventory value ↔ GL, gross vs net) | ✅ PASS | `release.test.ts` invariants after every workflow step; `accounting.test.ts`, `reports.test.ts` |
| No unresolved critical/high security defects in application code | ✅ PASS | Phase 9 OWASP review + `security.test.ts`; secrets logging fixed, cookie/session hardening verified |
| Permissions + tenant isolation verified | ✅ PASS | role gates (staff/manager/owner/platform_admin), Office 4 MFA, cross-tenant tests in foundation/accounting/reports/security |
| Database persistence verified | ✅ PASS | file-backed SQLite (WAL), migrations 001→010, all suites run against migrated DBs |
| Responsive layouts verified (desktop→mobile, LTR/RTL, light/dark, reduced motion) | ✅ PASS (static) | `styles.css` breakpoints/theme/RTL + `design.ts` tokens vs `docs/design-reference.jpg`; **no live-browser automation available in this environment** (see limitations) |
| Backup restoration verified | ✅ PASS | `backup.test.ts` restore drill into a separate file, live DB untouched; tamper detection, retention, scheduling tested |
| Required test results documented | ✅ PASS | `TEST_RESULTS.md` (306/306) |

**Gate decision: READY FOR RELEASE** — with the residual risks below, which
are documented, mitigated where possible, and do not block a controlled
production deployment.

## Test summary

- Total: **306 passed / 0 failed / 0 skipped** (vitest4.1.12, sequential)
- Server: 21 API/integration files; Client: 2 (i18n parity, offline queue)
- Not executed in this environment: real-browser E2E, real Web Push
  delivery, TLS termination, multi-process load testing (see limitations)

## Known limitations

1. **Single-process deployment.** The server is designed for one Node process
   (SQLite WAL + in-process scheduler). Horizontal scaling / multiple app
   instances against one database file is not supported.
2. **No email/SMS delivery.** Password-reset tokens and notifications are
   in-app (and logged for operators without a channel config); HTTP channel
   config exists for webhooks but no provider credentials ship by default.
3. **Static visual verification only.** Layout/theme/RTL checks were done by
   code inspection and build output — no headless browser was available for
   pixel-level screenshots or PWA install prompts.
4. **Print = dedicated print window / PDF**, not `@media print` on app pages.
   Browser Ctrl+P on app screens is not styled.
5. **`xlsx` export dependency.** `xlsx@0.18.5` carries known advisories with
   no fixed npm release (see residual risks).
6. **Demo data is opt-in** (`npm run seed`); production seeding is refused
   unless `FORCE_DEMO_SEED=1`.
7. **Fiscal periods are created per fiscal year on first posting**; closing is
   strictly sequential (period N-1 before N).

## Residual risks (honest disclosure)

| Risk | Severity | Status / mitigation |
| --- | --- | --- |
| `xlsx` npm advisories (prototype pollution / ReDoS) | High (advisory) | **No fix exists on npm.** The library is used **write-only** (export); the app never parses untracked xlsx input, which is the attack vector. Track for replacement with a maintained exporter. |
| Backup encryption key custody | High if lost | Encrypted snapshots cannot be decrypted without `BACKUP_ENCRYPTION_KEY`; store it with your `.env` backup, separate from the backup files. |
| No automated browser E2E | Medium | Mitigated by API-level coverage of every workflow + static responsive review; recommend a manual device pass before first rollout. |
| Single SQLite writer | Medium (scale) | Fine for the target (small/medium store, tens of thousands of documents); busy_timeout=5s + transactions; revisit if concurrent write load grows. |
| Push notifications depend on VAPID keys + browser permission | Low | PWA works fully without push; notifications degrade to in-app feed. |
| Rate limiting is per-IP window based | Low | Behind a reverse proxy set `trust proxy` so limits key on real client IPs. |
| Session cookie `Secure` requires HTTPS | Medium if misconfigured | `.env.example` sets `COOKIE_SECURE=true` for production; deploy behind TLS. |
| Dependency updates | Low | `npm audit`: 1 high (xlsx, no fix, write-only use). Dev-only vitest advisories resolved by upgrading to vitest 4.1.12. Re-run `npm audit` before each release. |

## Pre-release checklist

- [ ] `npm ci && npm run typecheck && npm test` — all green
- [ ] `npm run build` succeeds; `NODE_ENV=production npm start` serves the app
- [ ] `.env` created from `.env.example`: `SESSION_SECRET` (≥16 random),
      `COOKIE_SECURE=true`, `BACKUP_ENCRYPTION_KEY`, `VAPID_*` generated
- [ ] Reverse proxy enforces HTTPS; `PORT` not exposed publicly
- [ ] `npm run migrate` applied; **do not** run `npm run seed` in production
- [ ] First manual backup created + verified + restore drill run
      (docs/BACKUP_AND_RECOVERY.md)
- [ ] Demo/test data removed from the database (fresh production DB
      recommended — never copy a dev database)
- [ ] Owner account + Office 4 admin (MFA) created with strong unique
      passwords; seed credentials never reused
- [ ] Fiscal periods + chart of accounts confirmed for the business
- [ ] Device pass: desktop / tablet / mobile, en LTR + fa/ps RTL,
      light/dark, keyboard focus, reduced motion
- [ ] Test suite results attached to the release record (TEST_RESULTS.md)
