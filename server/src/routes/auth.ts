import { Router } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import {
  authDisabled,
  createSession,
  findSessionUser,
  previewRole,
  generateToken,
  hashToken,
  markMfaVerified,
  parseDbDate,
  revokeAllUserSessions,
  revokeSession,
  sessionCookie,
  sessionTokenFrom,
  sessionTokenInBody,
  syntheticAuth,
  CLEAR_COOKIE,
  type Role,
} from '../auth.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from '../password.js';
import { isLoginLocked, recordLoginAttempt } from '../ratelimit.js';
import { verifyTotp } from '../totp.js';
import { clientIp, requireAuth, type AuthedRequest } from '../middleware.js';

interface UserRow {
  id: number;
  tenant_id: number | null;
  email: string;
  password_hash: string;
  role: Role;
  status: string;
  mfa_secret: string | null;
  mfa_enabled: number;
  expires_at: string | null;
}

function findUserByEmail(email: string): UserRow | undefined {
  return getDb().prepare('SELECT * FROM users WHERE email = ?').get(email) as UserRow | undefined;
}

function publicUser(u: { id: number; tenantId: number | null; email: string; role: Role; mfaEnabled: boolean }) {
  return { id: u.id, tenantId: u.tenantId, email: u.email, role: u.role, mfaEnabled: u.mfaEnabled };
}

/** Burned once at module load so unknown-user logins cost the same scrypt work. */
const DUMMY_PASSWORD_HASH = hashPassword('dummy-timing-equalizer-1');

function attemptLogin(
  res: import('express').Response,
  email: string,
  password: string,
  portal: 'owner' | 'office4',
  ip: string | null,
  userAgent: string | undefined,
): void {
  const db = getDb();
  if (isLoginLocked(db, email)) {
    res.status(429).json({ error: 'too_many_attempts' });
    return;
  }
  const user = findUserByEmail(email);
  // Business portal accepts owner/manager/staff; Office 4 accepts platform_admin only.
  const roleOk =
    portal === 'office4'
      ? user?.role === 'platform_admin'
      : user !== undefined && user.role !== 'platform_admin';
  // Always run a scrypt verification (dummy hash for unknown users) so response
  // timing does not reveal whether an account exists.
  const passwordOk = user
    ? verifyPassword(password, user.password_hash)
    : (verifyPassword(password, DUMMY_PASSWORD_HASH), false);
  if (!user || !roleOk || user.status !== 'active' || !passwordOk) {
    withTransaction((c) => {
      recordLoginAttempt(c, email, ip, false);
      audit(c, {
        tenantId: user?.tenant_id ?? null,
        userId: user?.id ?? null,
        action: `auth.login_failed.${portal}`,
        ip,
        details: { email },
      });
    });
    res.status(401).json({ error: 'invalid_credentials' });
    return;
  }
  // Suspended tenant blocks business users.
  if (user.tenant_id !== null) {
    const tenant = db.prepare('SELECT status FROM tenants WHERE id = ?').get(user.tenant_id) as
      | { status: string }
      | undefined;
    if (!tenant || tenant.status !== 'active') {
      res.status(403).json({ error: 'tenant_suspended' });
      return;
    }
  }
  // Account expiration dates are enforced at login.
  if (user.expires_at && parseDbDate(user.expires_at) <= Date.now()) {
    withTransaction((c) =>
      audit(c, { tenantId: user.tenant_id, userId: user.id, action: `auth.login_expired.${portal}`, ip }),
    );
    res.status(403).json({ error: 'account_expired' });
    return;
  }
  // Administrative MFA applies when it is enabled for the account
  // (mfa_enabled = 1, the seeded default): TOTP must be enrolled and the
  // session must pass the challenge. Accounts with MFA disabled sign in
  // with email + password only.
  const needsMfa = user.role === 'platform_admin' && user.mfa_enabled === 1;
  if (needsMfa && !user.mfa_secret) {
    withTransaction((c) =>
      audit(c, {
        tenantId: null,
        userId: user.id,
        action: 'auth.login_mfa_missing',
        ip,
        details: { email },
      }),
    );
    res.status(403).json({ error: 'mfa_not_enrolled' });
    return;
  }
  const token = withTransaction((c) => {
    recordLoginAttempt(c, email, ip, true);
    audit(c, {
      tenantId: user.tenant_id,
      userId: user.id,
      action: `auth.login_success.${portal}`,
      ip,
    });
    return createSession(c, user.id, { ip, userAgent, mfaVerified: !needsMfa, ttlHours: needsMfa ? 0.1 : undefined });
  });
  res.setHeader('Set-Cookie', sessionCookie(token));
  // Non-production responses also carry the raw token so cookieless clients
  // (embedded previews, API tooling) can authenticate via Authorization.
  const tokenBody = sessionTokenInBody() ? { sessionToken: token } : {};
  if (needsMfa) {
    res.json({ mfaRequired: true, ...tokenBody });
    return;
  }
  res.json({
    user: publicUser({ ...user, tenantId: user.tenant_id, mfaEnabled: user.mfa_enabled === 1 }),
    ...tokenBody,
  });
}

export const authRouter = Router();

authRouter.post('/owner/login', (req, res) => {
  // TEMPORARY (AUTH_DISABLED=1): login services offline — restore by unsetting.
  if (authDisabled()) {
    res.status(404).json({ error: 'auth_disabled' });
    return;
  }
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    res.status(400).json({ error: 'invalid_request' });
    return;
  }
  attemptLogin(res, email.trim().toLowerCase(), password, 'owner', clientIp(req), req.headers['user-agent']);
});

authRouter.post('/office4/login', (req, res) => {
  // TEMPORARY (AUTH_DISABLED=1): login services offline.
  if (authDisabled()) {
    res.status(404).json({ error: 'auth_disabled' });
    return;
  }
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    res.status(400).json({ error: 'invalid_request' });
    return;
  }
  attemptLogin(res, email.trim().toLowerCase(), password, 'office4', clientIp(req), req.headers['user-agent']);
});

authRouter.post('/office4/mfa', (req, res) => {
  // TEMPORARY (AUTH_DISABLED=1): login services offline.
  if (authDisabled()) {
    res.status(404).json({ error: 'auth_disabled' });
    return;
  }
  const { code } = req.body ?? {};
  const token = sessionTokenFrom(req.headers);
  const session = token ? findSessionUser(getDb(), token) : null;
  if (!session || session.role !== 'platform_admin' || session.mfaVerified) {
    res.status(401).json({ error: 'unauthenticated' });
    return;
  }
  const db = getDb();
  // Same lockout as password login: 6-digit codes must not be guessable online.
  if (isLoginLocked(db, session.email)) {
    res.status(429).json({ error: 'too_many_attempts' });
    return;
  }
  const user = findUserByEmail(session.email);
  if (!user?.mfa_secret || typeof code !== 'string' || !verifyTotp(user.mfa_secret, code)) {
    withTransaction((c) => {
      recordLoginAttempt(c, session.email, clientIp(req), false);
      audit(c, { userId: session.id, action: 'auth.mfa_failed', ip: clientIp(req) });
    });
    res.status(401).json({ error: 'invalid_mfa_code' });
    return;
  }
  withTransaction((c) => {
    recordLoginAttempt(c, session.email, clientIp(req), true);
    markMfaVerified(c, session.sessionId);
    audit(c, { userId: session.id, action: 'auth.mfa_success', ip: clientIp(req) });
  });
  res.json({
    user: publicUser({ ...session, mfaEnabled: true }),
    ...(token && sessionTokenInBody() ? { sessionToken: token } : {}),
  });
});

authRouter.post('/logout', requireAuth, (req: AuthedRequest, res) => {
  withTransaction((c) => {
    revokeSession(c, req.auth!.sessionId);
    audit(c, { tenantId: req.auth!.tenantId, userId: req.auth!.id, action: 'auth.logout', ip: clientIp(req) });
  });
  res.setHeader('Set-Cookie', CLEAR_COOKIE);
  res.json({ ok: true });
});

authRouter.get('/me', (req, res) => {
  // TEMPORARY (AUTH_DISABLED=1): no session lookup — report the synthetic identity.
  if (authDisabled()) {
    const s = syntheticAuth(getDb(), previewRole(req.headers['x-preview-role']) ?? 'owner');
    res.json({ user: publicUser(s), mfaVerified: true });
    return;
  }
  const token = sessionTokenFrom(req.headers);
  const session = token ? findSessionUser(getDb(), token) : null;
  if (!session) {
    res.status(401).json({ error: 'unauthenticated' });
    return;
  }
  res.json({ user: publicUser(session), mfaVerified: session.mfaVerified });
});

authRouter.post('/forgot-password', (req, res) => {
  // TEMPORARY (AUTH_DISABLED=1): login services offline.
  if (authDisabled()) {
    res.status(404).json({ error: 'auth_disabled' });
    return;
  }
  const { email } = req.body ?? {};
  // Always respond generically to prevent account enumeration.
  if (typeof email === 'string') {
    const normalized = email.trim().toLowerCase();
    const user = findUserByEmail(normalized);
    if (user && user.status === 'active') {
      const token = generateToken();
      withTransaction((c) => {
        // Only the newest reset token stays valid: invalidate previous unused ones.
        c.prepare(
          `UPDATE password_resets SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL`,
        ).run(user.id);
        c.prepare(
          `INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, datetime('now', '+1 hour'))`,
        ).run(user.id, hashToken(token));
        audit(c, { tenantId: user.tenant_id, userId: user.id, action: 'auth.password_reset_requested', ip: clientIp(req) });
      });
      // No email service in Phase 1: the token is delivered through the
      // configured operator channel. NEVER log the token itself — log files
      // are shared and a leaked token would allow account takeover.
      console.log(`[password-reset] token issued for user=${normalized} (deliver via configured channel)`);
    }
  }
  res.json({ ok: true });
});

authRouter.post('/reset-password', (req, res) => {
  // TEMPORARY (AUTH_DISABLED=1): login services offline.
  if (authDisabled()) {
    res.status(404).json({ error: 'auth_disabled' });
    return;
  }
  const { token, password } = req.body ?? {};
  if (typeof token !== 'string' || typeof password !== 'string') {
    res.status(400).json({ error: 'invalid_request' });
    return;
  }
  const strengthError = validatePasswordStrength(password);
  if (strengthError) {
    res.status(400).json({ error: 'weak_password', message: strengthError });
    return;
  }
  const row = getDb()
    .prepare(
      `SELECT id, user_id, expires_at, used_at FROM password_resets WHERE token_hash = ?`,
    )
    .get(hashToken(token)) as { id: number; user_id: number; expires_at: string; used_at: string | null } | undefined;
  if (!row || row.used_at || new Date(row.expires_at.replace(' ', 'T') + 'Z').getTime() <= Date.now()) {
    res.status(400).json({ error: 'invalid_or_expired_token' });
    return;
  }
  withTransaction((c) => {
    c.prepare('UPDATE users SET password_hash = ?, updated_at = datetime(\'now\') WHERE id = ?').run(
      hashPassword(password),
      row.user_id,
    );
    c.prepare(`UPDATE password_resets SET used_at = datetime('now') WHERE id = ?`).run(row.id);
    revokeAllUserSessions(c, row.user_id);
    audit(c, { userId: row.user_id, action: 'auth.password_reset_completed', ip: clientIp(req) });
  });
  res.json({ ok: true });
});
