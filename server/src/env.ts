import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Load `.env` into process.env without overriding variables already set.
 *  Secrets are read from environment variables only (see .env.example). */
function loadEnv(): void {
  const file = join(process.cwd(), '.env');
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();

/** Secret used to key session/reset token hashes. Required in production. */
export function sessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length >= 16) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET (min 16 chars) must be set in production');
  }
  if (secret) return secret; // short dev value: accepted outside production
  return 'nik-dev-only-session-secret';
}
