# Administrator Guide — Office 4

Office 4 is the platform-administration portal at **`/office4`** (business
users cannot open it; business owners cannot log into it).

## Signing in

- Account role: `platform_admin` (created by `npm run seed` as
  `admin@office4.local`, or provisioned by another platform admin).
- **MFA is enabled by default** (`mfa_enabled = 1`): TOTP (Google
  Authenticator/Authy). The seed prints the secret and `otpauth://` URL
  **once** — enroll immediately. While enabled, a platform admin without an
  enrolled TOTP cannot create a session (`mfa_not_enrolled`), login needs
  the `POST /api/auth/office4/mfa` step, and verification locks after 5
  wrong codes. Set `mfa_enabled = 0` on the account to allow password-only
  Office 4 sign-in.
- Failed logins are rate-limited (`too_many_attempts`), and every attempt is
  written to `audit_logs`.

## What an admin can do

| Area | Endpoint prefix | Purpose |
| --- | --- | --- |
| Overview | `GET /api/office4/overview` | platform KPIs |
| Businesses | `/api/office4/businesses` | create/inspect/edit tenants (stores), activate/suspend |
| Business users | `POST /api/office4/businesses/:id/users` | create owner/manager/staff accounts for a tenant |
| Platform users | `/api/office4/users` | list, edit, **reset password**, **revoke sessions**, view login history |
| Announcements | `/api/office4/announcements` | publish/withdraw notices shown in tenants' notification feeds |
| Modules | `/api/office4/modules` | enable/disable product modules per business |
| Settings | `GET /api/office4/settings` | platform-level settings |
| Account | `POST /api/office4/me/password` | change own password |

All Office 4 routes require a `platform_admin` session — and, when MFA is
enabled for the account, one that passed the MFA challenge; business
sessions receive `403 forbidden` even if the route path is known (verified
by tests — the API is not merely hidden).

## Module gating

Each business has an effective module set (`effectiveModules`). Disabling a
module:

- hides it in that tenant's UI, and
- returns **403 (`module_disabled`)** when disabled, **503
  (`module_unavailable`)** while it is being provisioned — from that tenant's
  API only; other tenants are unaffected.

## Security operations

- **Revoke sessions** for a user after password changes or suspected
  compromise (sessions are HMAC-hashed at rest and individually revocable).
- **Login history** per user supports investigations; suspicious-login
  alerts (≥3 failures/day) surface in tenant notification feeds.
- Suspend a business (`PATCH /api/office4/businesses/:id`) to block its
  logins without deleting data.

## Recommended admin practices

1. Long unique password + TOTP; store recovery codes offline.
2. Never share the Office 4 account; create separate platform admins if a
   second operator is needed.
3. Review `audit_logs` (entity `auth.*`, `office4.*`) weekly.
4. Announcements are broadcast to all tenants — write them plainly and
   withdraw stale ones.
