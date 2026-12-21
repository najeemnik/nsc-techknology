import type { Db } from './db.js';

export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MINUTES = 15;

/** True when the account is temporarily locked due to repeated failed logins. */
export function isLoginLocked(db: Db, email: string): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS failures FROM login_attempts
       WHERE email = ? AND success = 0
         AND created_at >= datetime('now', ?)
         AND NOT EXISTS (
           SELECT 1 FROM login_attempts s
           WHERE s.email = login_attempts.email AND s.success = 1
             AND s.created_at >= login_attempts.created_at
         )`,
    )
    .get(email, `-${LOGIN_WINDOW_MINUTES} minutes`) as { failures: number };
  return row.failures >= LOGIN_MAX_FAILURES;
}

export function recordLoginAttempt(db: Db, email: string, ip: string | null, success: boolean): void {
  // Millisecond precision so a success in the same second as a failure does not
  // mask it in the lockout query (string-timestamp ordering stays correct).
  db.prepare(
    `INSERT INTO login_attempts (email, ip, success, created_at)
     VALUES (?, ?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))`,
  ).run(email, ip, success ? 1 : 0);
}
