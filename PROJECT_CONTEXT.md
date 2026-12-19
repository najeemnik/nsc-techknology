# PROJECT_CONTEXT — NiK Smart Count

**Application:** NiK Smart Count — Simple Store Management System (حسابی هوشمند نیک — سیستم اداره ساده دوکان)
**Developer:** Ahmad Najeem Nik — احمد نجیم نیک
**Target:** Computer/laptop/electronics retailers in Afghanistan; later other retail verticals.

## Locked Decisions

- **Stack:** TypeScript everywhere. React 19 + Vite client, Express 5 API, Node 22 runtime.
- **Database:** ACID relational, parameterized SQL, migration files in `db/migrations/`. The
  `server/src/db.ts` adapter currently runs on Node's built-in SQLite (`node:sqlite`) because this
  environment has no PostgreSQL server; the schema is written in dialect-neutral SQL so it ports to
  PostgreSQL with a driver swap in `db.ts` + dialect touch-ups. No LocalStorage financial data —
  LocalStorage is used only for UI preferences (language, theme).
- **Multi-tenancy:** `tenants` table; every business user row carries `tenant_id`; platform
  (Office 4) users have `tenant_id IS NULL` enforced by CHECK. All business queries are
  tenant-scoped server-side; the API never accepts a tenant id from the client.
- **Auth:** scrypt password hashing, server-side sessions (HttpOnly cookie, HMAC-SHA256 token
  hashes keyed by `SESSION_SECRET` from `.env` via `server/src/env.ts`), TOTP MFA (RFC 6238,
  dependency-free) mandatory for Office 4 admins before any protected route — admins without an
  enrolled secret cannot log in, and MFA codes share the login lockout.
- **Two portals:** Business Owner login at `/` (no link to Office 4 anywhere in its UI);
  Office 4 login at `/office4/login`. Enforcement is server-side: role checks return 401/403,
  hiding the URL is explicitly not the control.
- **Transactions:** `withTransaction()` — BEGIN IMMEDIATE / COMMIT / ROLLBACK; audit rows are
  written in the same transaction as the action they describe (`server/src/audit.ts`).
- **i18n:** English default, Persian/Dari and Pashto RTL; centralized JSON resources
  (`client/src/locales/`), `dir` applied on `<html>`, instant switching, `Intl` formatting.
- **Design system:** single stylesheet `client/src/styles.css` — tokens (color/typography/spacing/
  radius/shadow/motion), light+dark themes, buttons, inputs, cards, tables, badges, sidebar,
  mobile drawer nav, loading/error states, `prefers-reduced-motion` support.
  **Reference:** `docs/design-reference.jpg` — pale-mint page background, white rounded app shell,
  dark-teal icon rail (narrow, icon-only nav), teal primary `#2e9e7f`, yellow accent `#f4d14f`,
  soft white cards with large radii, pill buttons/inputs/badges, bold headings.
- **Logos:** `client/public/logo-app.png` (app brand — rail/sidebar, login, favicon
  `favicon.png`), `client/public/logo-creator.png` (creator credit on login screens).
  Originals uploaded by the user; resized/optimized copies are what ship.

## Phase 2 Decisions

- **Module registry:** `modules` (18 planned business modules, all `unavailable` until
  built — never fake functionality) + `module_grants` (scope `tenant|role|user`, flags
  enabled/locked/hidden/readonly, JSON restrictions, `usage_limit`, `expires_at`).
  Effective = most specific scope wins wholesale; `requireModule()` middleware +
  `consumeModuleUsage()` are the backend enforcement points for Phase 3+ routers.
  Dependency graph validated on enable (409 `missing_dependencies`).
- **Settings:** `settings` table (scope `global|tenant`, JSON value). Keys: `design`,
  `general`. Global design applies to login + all panels; tenant scope stores
  `businessLogo` only. Client applies design via CSS variables (`client/src/design.ts`),
  honoring user-saved theme/language choices over configured defaults.
- **Password provisioning:** admin-created/reset passwords are server-generated, returned
  once (`oneTimePassword`), never stored or re-displayed; revoke-sessions on reset.
- **Accounts:** `tenants.user_limit` (enforced on user creation), `tenants.branch_limit`
  (stored; enforced when branches arrive), `users.expires_at` (enforced at login + session).
- **Announcements:** records + Office 4 CRUD now; delivery/notification pipeline is Phase 8.

## Environment Notes

- No PostgreSQL, no outbound package hosts other than npm registry; no browser automation
  (Playwright browsers cannot be downloaded) — visual/responsive checks are manual.
- Dev: `npm run dev` (API :3000, Vite :5173 proxying `/api`).
- Seed: `npm run seed` (demo tenant, owner, Office 4 admin with TOTP secret printed once).
- Tests: `npm test` (Vitest, in-memory DB, `server/tests/`).

## Phase Plan

Nine sequential phases (master brief). Accounting, purchases, sales, and all business modules are
out of scope until their phase instructions arrive. Phase 1 = foundation only.
