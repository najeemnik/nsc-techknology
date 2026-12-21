import type { Db } from './db.js';

export interface AuditEntry {
  tenantId?: number | null;
  userId?: number | null;
  action: string;
  entity?: string | null;
  entityId?: number | null;
  details?: unknown;
  ip?: string | null;
}

/** Append an audit record. Call inside the same transaction as the action it describes. */
export function audit(db: Db, entry: AuditEntry): void {
  db.prepare(
    `INSERT INTO audit_logs (tenant_id, user_id, action, entity, entity_id, details, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.tenantId ?? null,
    entry.userId ?? null,
    entry.action,
    entry.entity ?? null,
    entry.entityId ?? null,
    entry.details === undefined ? null : JSON.stringify(entry.details),
    entry.ip ?? null,
  );
}
