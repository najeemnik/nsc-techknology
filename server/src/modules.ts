import { getDb, type Db } from './db.js';

/** Central module registry + effective-access computation + backend enforcement. */

export type ModuleScope = 'tenant' | 'role' | 'user';

export interface ModuleRow {
  code: string;
  name: string;
  category: string;
  availability: 'available' | 'unavailable';
  dependencies: string;
  sort_order: number;
  description: string | null;
}

export interface GrantRow {
  id: number;
  module_code: string;
  scope: ModuleScope;
  tenant_id: number;
  role: string | null;
  user_id: number | null;
  enabled: number | null;
  locked: number | null;
  hidden: number | null;
  readonly: number | null;
  restrictions: string | null;
  usage_limit: number | null;
  expires_at: string | null;
  updated_at: string;
}

export interface EffectiveModule {
  code: string;
  name: string;
  category: string;
  description: string | null;
  availability: 'available' | 'unavailable';
  dependencies: string[];
  /** False while the module has not been built yet (all business modules as of Phase 2). */
  available: boolean;
  enabled: boolean;
  locked: boolean;
  hidden: boolean;
  readonly: boolean;
  restrictions: Record<string, unknown>;
  usageLimit: number | null;
  expiresAt: string | null;
  expired: boolean;
  /** Final verdict usable by the backend right now. */
  allowed: boolean;
  reason: 'ok' | 'unavailable' | 'disabled' | 'expired';
}

const DEFAULTS = { enabled: true, locked: false, hidden: false, readonly: false };

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isPast(iso: string | null): boolean {
  if (!iso) return false;
  const t = Date.parse(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  return Number.isNaN(t) ? false : t <= Date.now();
}

export function listModules(db: Db): ModuleRow[] {
  return db.prepare('SELECT * FROM modules ORDER BY sort_order').all() as unknown as ModuleRow[];
}

/** Overlay grants: tenant → role → user (most specific scope wins wholesale). */
export function effectiveModule(
  db: Db,
  tenantId: number,
  role: string | null,
  userId: number | null,
  code: string,
): EffectiveModule | null {
  const mod = db.prepare('SELECT * FROM modules WHERE code = ?').get(code) as ModuleRow | undefined;
  if (!mod) return null;

  const grants = db
    .prepare(
      `SELECT * FROM module_grants
       WHERE module_code = ? AND tenant_id = ?
         AND (scope = 'tenant' OR (scope = 'role' AND role = ?) OR (scope = 'user' AND user_id = ?))
       ORDER BY CASE scope WHEN 'tenant' THEN 0 WHEN 'role' THEN 1 ELSE 2 END`,
    )
    .all(code, tenantId, role, userId) as unknown as GrantRow[];

  let state = {
    ...DEFAULTS,
    restrictions: {} as Record<string, unknown>,
    usageLimit: null as number | null,
    expiresAt: null as string | null,
  };
  for (const g of grants) {
    state = {
      enabled: g.enabled === null ? state.enabled : g.enabled === 1,
      locked: g.locked === null ? state.locked : g.locked === 1,
      hidden: g.hidden === null ? state.hidden : g.hidden === 1,
      readonly: g.readonly === null ? state.readonly : g.readonly === 1,
      restrictions: g.restrictions ? parseJson<Record<string, unknown>>(g.restrictions, {}) : state.restrictions,
      usageLimit: g.usage_limit === null ? state.usageLimit : g.usage_limit,
      expiresAt: g.expires_at ?? state.expiresAt,
    };
  }

  const expired = isPast(state.expiresAt);
  const available = mod.availability === 'available';
  const reason: EffectiveModule['reason'] = !available
    ? 'unavailable'
    : expired
      ? 'expired'
      : state.enabled
        ? 'ok'
        : 'disabled';

  return {
    code: mod.code,
    name: mod.name,
    category: mod.category,
    description: mod.description,
    availability: mod.availability,
    dependencies: parseJson<string[]>(mod.dependencies, []),
    available,
    enabled: state.enabled && !expired,
    locked: state.locked,
    hidden: state.hidden,
    readonly: state.readonly,
    restrictions: state.restrictions,
    usageLimit: state.usageLimit,
    expiresAt: state.expiresAt,
    expired,
    allowed: available && state.enabled && !expired,
    reason,
  };
}

export function effectiveModules(
  db: Db,
  tenantId: number,
  role: string | null,
  userId: number | null,
): EffectiveModule[] {
  return listModules(db)
    .map((m) => effectiveModule(db, tenantId, role, userId, m.code))
    .filter((m): m is EffectiveModule => m !== null);
}

/** Express middleware: backend enforcement of module access for a session user. */
export function requireModule(code: string) {
  return (
    req: import('express').Request,
    res: import('express').Response,
    next: import('express').NextFunction,
  ): void => {
    const auth = (req as unknown as { auth?: { tenantId: number | null; role: string; id: number } }).auth;
    if (!auth || auth.tenantId === null) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const eff = effectiveModule(getDb(), auth.tenantId, auth.role, auth.id, code);
    if (!eff) {
      res.status(404).json({ error: 'module_not_found' });
      return;
    }
    if (eff.reason === 'unavailable') {
      res.status(503).json({ error: 'module_unavailable', module: code });
      return;
    }
    if (!eff.allowed) {
      res.status(403).json({ error: 'module_disabled', module: code, reason: eff.reason });
      return;
    }
    res.setHeader('X-Module-Readonly', eff.readonly ? '1' : '0');
    next();
  };
}

/** Consume one unit of a usage-limited module. Returns false when the limit is spent. */
export function consumeModuleUsage(
  db: Db,
  tenantId: number,
  role: string | null,
  userId: number | null,
  code: string,
): boolean {
  const eff = effectiveModule(db, tenantId, role, userId, code);
  if (!eff || !eff.allowed) return false;
  if (eff.usageLimit === null) return true;
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(count), 0) AS used FROM module_usage
       WHERE module_code = ? AND tenant_id = ? AND period = strftime('%Y-%m', 'now')`,
    )
    .get(code, tenantId) as { used: number };
  if (row.used >= eff.usageLimit) return false;
  db.prepare(
    `INSERT INTO module_usage (module_code, tenant_id, period, count) VALUES (?, ?, strftime('%Y-%m', 'now'), 1)
     ON CONFLICT(module_code, tenant_id, period) DO UPDATE SET count = count + 1`,
  ).run(code, tenantId);
  return true;
}

/** Enable validation: dependencies must be enabled (and unexpired) for the same tenant.
 *  Availability is intentionally not required so grants can be pre-configured before a
 *  module ships; the backend still blocks unavailable modules with 503 at access time. */
export function validateEnableDependencies(
  db: Db,
  tenantId: number,
  code: string,
  enable: boolean,
): { ok: true } | { ok: false; missing: string[] } {
  if (!enable) return { ok: true };
  const mod = db.prepare('SELECT dependencies FROM modules WHERE code = ?').get(code) as
    | { dependencies: string }
    | undefined;
  if (!mod) return { ok: false, missing: [code] };
  const deps = parseJson<string[]>(mod.dependencies, []);
  const missing = deps.filter((dep) => {
    const eff = effectiveModule(db, tenantId, null, null, dep);
    return !eff || !eff.enabled; // enabled excludes expired
  });
  return missing.length ? { ok: false, missing } : { ok: true };
}
