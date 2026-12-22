import { createHmac, randomBytes } from 'node:crypto';
import './env.js';
import { sessionSecret } from './env.js';
import type { Db } from './db.js';

export type Role = 'platform_admin' | 'owner' | 'manager' | 'staff';

export interface SessionUser {
  id: number;
  tenantId: number | null;
  email: string;
  role: Role;
  status: string;
  mfaEnabled: boolean;
}

export const SESSION_COOKIE = 'nsc_session';

/** Keyed hash (HMAC-SHA256 with SESSION_SECRET) so stored token hashes cannot be
 *  verified/compromised independently of the environment secret. */
export function hashToken(token: string): string {
  return createHmac('sha256', sessionSecret()).update(token).digest('hex');
}

/** Parse SQLite 'YYYY-MM-DD HH:MM:SS' (UTC) or ISO-8601 strings safely to epoch ms. */
export function parseDbDate(iso: string): number {
  const normalized = iso.includes('T') || iso.endsWith('Z') ? iso : iso.replace(' ', 'T') + 'Z';
  return Date.parse(normalized);
}

export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

export function sessionTtlHours(): number {
  return Number(process.env.SESSION_TTL_HOURS ?? 12);
}

export function createSession(
  db: Db,
  userId: number,
  opts: { ip?: string | null; userAgent?: string | null; mfaVerified?: boolean; ttlHours?: number } = {},
): string {
  const token = generateToken();
  const ttl = opts.ttlHours ?? sessionTtlHours();
  db.prepare(
    `INSERT INTO sessions (user_id, token_hash, mfa_verified, expires_at, ip, user_agent)
     VALUES (?, ?, ?, datetime('now', ?), ?, ?)`,
  ).run(
    userId,
    hashToken(token),
    opts.mfaVerified === false ? 0 : 1,
    `+${ttl} hours`,
    opts.ip ?? null,
    opts.userAgent ?? null,
  );
  return token;
}

export function findSessionUser(db: Db, token: string): (SessionUser & { sessionId: number; mfaVerified: boolean }) | null {
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.mfa_verified, s.expires_at, s.revoked_at,
              u.id AS user_id, u.tenant_id, u.email, u.role, u.status, u.mfa_enabled, u.expires_at AS user_expires
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(hashToken(token)) as
    | {
        session_id: number;
        mfa_verified: number;
        expires_at: string;
        revoked_at: string | null;
        user_id: number;
        tenant_id: number | null;
        email: string;
        role: Role;
        status: string;
        mfa_enabled: number;
        user_expires: string | null;
      }
    | undefined;
  if (!row) return null;
  if (row.revoked_at) return null;
  if (parseDbDate(row.expires_at) <= Date.now()) return null;
  if (row.status !== 'active') return null;
  // Expired accounts lose every session immediately.
  if (row.user_expires && parseDbDate(row.user_expires) <= Date.now()) return null;
  return {
    id: row.user_id,
    tenantId: row.tenant_id,
    email: row.email,
    role: row.role,
    status: row.status,
    mfaEnabled: row.mfa_enabled === 1,
    sessionId: row.session_id,
    mfaVerified: row.mfa_verified === 1,
  };
}

export function revokeSession(db: Db, sessionId: number): void {
  db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL`).run(sessionId);
}

export function revokeAllUserSessions(db: Db, userId: number): void {
  db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL`).run(userId);
}

export function revokeTenantSessions(db: Db, tenantId: number): void {
  db.prepare(
    `UPDATE sessions SET revoked_at = datetime('now')
     WHERE revoked_at IS NULL AND user_id IN (SELECT id FROM users WHERE tenant_id = ?)`,
  ).run(tenantId);
}

export function markMfaVerified(db: Db, sessionId: number): void {
  db.prepare(
    `UPDATE sessions SET mfa_verified = 1, expires_at = datetime('now', ?) WHERE id = ?`,
  ).run(`+${sessionTtlHours()} hours`, sessionId);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

/** Session token from the cookie, or an `Authorization: Bearer` header for
 * clients that cannot use cookies (embedded previews, API tooling). Both map
 * to the same hashed session lookup. */
export function sessionTokenFrom(headers: {
  cookie?: string | undefined;
  authorization?: string | undefined;
}): string | undefined {
  const fromCookie = parseCookies(headers.cookie)[SESSION_COOKIE];
  if (fromCookie) return fromCookie;
  const auth = headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const t = auth.slice(7).trim();
    return t.length > 0 ? t : undefined;
  }
  return undefined;
}

/** Whether login responses may carry the raw session token alongside the
 * HttpOnly cookie. On outside production (embedded previews and API clients
 * cannot read the cookie); set SESSION_TOKEN_IN_BODY=true/false to override. */
export function sessionTokenInBody(): boolean {
  const flag = process.env.SESSION_TOKEN_IN_BODY;
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

export function sessionCookie(token: string): string {
  const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${sessionTtlHours() * 3600}${secure}`;
}

export const CLEAR_COOKIE = `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;


/** TEMPORARY preview switch (AUTH_DISABLED=1): every login service is offline —
 *  login/MFA/reset endpoints answer 404, `requireAuth`/`requireRole` admit a
 *  synthetic identity instead of looking up hashed sessions, login rate limiting
 *  is unreachable, and audit writes are skipped — so the design and features can
 *  be reviewed without credentials. Unset the variable to restore everything;
 *  never set it in production. */
export function authDisabled(): boolean {
  return process.env.AUTH_DISABLED === '1';
}

/** Identity used while `authDisabled()`: the first active user bound to the
 *  first tenant (preview databases are single-tenant), forced to the `owner`
 *  role so tenant module/role gates resolve fully. Falls back to a virtual
 *  identity so an empty database still boots. */
export function syntheticAuth(
  db: Db,
  role: Role = 'owner',
): SessionUser & { sessionId: number; mfaVerified: boolean } {
  const u = (db
    .prepare(
      `SELECT id, tenant_id, email, status FROM users
       WHERE status = 'active' AND role = ? ORDER BY id LIMIT 1`,
    )
    .get(role) ??
    db
      .prepare(
        `SELECT id, tenant_id, email, status FROM users
         WHERE status = 'active' ORDER BY id LIMIT 1`,
      )
      .get()) as { id: number; tenant_id: number | null; email: string; status: string } | undefined;
  const t = db.prepare(`SELECT id FROM tenants ORDER BY id LIMIT 1`).get() as { id: number } | undefined;
  if (u) {
    return {
      sessionId: 0,
      mfaVerified: true,
      id: u.id,
      tenantId: u.tenant_id ?? t?.id ?? null,
      email: u.email,
      role,
      status: u.status,
      mfaEnabled: false,
    };
  }
  return {
    sessionId: 0,
    mfaVerified: true,
    id: 0,
    tenantId: t?.id ?? null,
    email: 'preview@local',
    role,
    status: 'active',
    mfaEnabled: false,
  };
}

/** Role hint injected by the preview portal while AUTH_DISABLED=1
 *  (`x-preview-role`); ignored entirely when authentication is on. */
export function previewRole(v: string | string[] | undefined): Role | undefined {
  const s = Array.isArray(v) ? v[0] : v;
  return s === 'platform_admin' || s === 'owner' ? s : undefined;
}
