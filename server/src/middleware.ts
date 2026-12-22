import type { NextFunction, Request, Response } from 'express';
import { getDb } from './db.js';
import {
  authDisabled,
  findSessionUser,
  previewRole,
  sessionTokenFrom,
  syntheticAuth,
  type Role,
  type SessionUser,
} from './auth.js';

export interface AuthedRequest extends Request {
  auth?: SessionUser & { sessionId: number; mfaVerified: boolean };
}

export function clientIp(req: Request): string | null {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress ?? null;
}

/** Server-side session authentication. Rejects missing/expired/revoked sessions. */
export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  // TEMPORARY (AUTH_DISABLED=1): no session lookup — admit the synthetic identity.
  if (authDisabled()) {
    req.auth = syntheticAuth(getDb(), previewRole(req.headers['x-preview-role']) ?? 'owner');
    next();
    return;
  }
  const token = sessionTokenFrom(req.headers);
  if (!token) {
    res.status(401).json({ error: 'unauthenticated' });
    return;
  }
  const user = findSessionUser(getDb(), token);
  if (!user) {
    res.status(401).json({ error: 'unauthenticated' });
    return;
  }
  // Platform admins must complete MFA before any protected route is usable.
  if (user.role === 'platform_admin' && !user.mfaVerified) {
    res.status(401).json({ error: 'mfa_required' });
    return;
  }
  req.auth = user;
  next();
}

/** Role gate. Business users can never reach Office 4 routes (403, not just hidden UI). */
export function requireRole(...roles: Role[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'unauthenticated' });
      return;
    }
    // TEMPORARY (AUTH_DISABLED=1): role gates are offline.
    if (authDisabled()) {
      next();
      return;
    }
    if (!roles.includes(req.auth.role)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    next();
  };
}

/** Security headers for every response. */
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'");
  next();
}
