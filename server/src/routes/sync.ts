import { Router } from 'express';
import { getDb, withTransaction } from '../db.js';
import { audit } from '../audit.js';
import { requireAuth, requireRole, type AuthedRequest } from '../middleware.js';
import { requireModule } from '../modules.js';
import { payloadHash } from '../notifications.js';
import { postSale } from '../sales.js';
import { createExpense } from './expenses.js';
import { AccountingError } from '../accounting.js';

export const syncRouter = Router();

function tenantIdOf(req: AuthedRequest): number {
  const t = req.auth?.tenantId;
  if (t == null) throw new AccountingError('tenant_required', 403);
  return t;
}

syncRouter.use(requireAuth, requireModule('pwa_offline'));

interface SyncRow {
  id: number;
  status: 'applied' | 'conflict' | 'failed';
  payload_hash: string;
  result: string | null;
  error: string | null;
}

/**
 * Controlled synchronization queue: offline drafts replay with an
 * idempotency key. Same key + same payload hash → the original result is
 * replayed (retry-safe, no double booking). Same key + different payload →
 * 409 sync_conflict (conflict detection) and nothing is applied.
 */
syncRouter.post('/operations', requireRole('owner', 'manager', 'staff'), async (req: AuthedRequest, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const idempotencyKey = b.idempotencyKey;
  const opType = b.opType;
  const clientId = b.clientId;
  const payload = b.payload;
  if (
    typeof idempotencyKey !== 'string' ||
    idempotencyKey.length < 8 ||
    idempotencyKey.length > 128 ||
    (opType !== 'sale' && opType !== 'expense') ||
    typeof clientId !== 'string' ||
    clientId.length < 1 ||
    clientId.length > 64 ||
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    throw new AccountingError('invalid_operation', 400);
  }
  const db = getDb();
  const tenantId = tenantIdOf(req);
  const userId = req.auth!.id;
  const hash = payloadHash(payload);

  const existing = db
    .prepare('SELECT id, status, payload_hash, result, error FROM sync_operations WHERE tenant_id = ? AND idempotency_key = ?')
    .get(tenantId, idempotencyKey) as SyncRow | undefined;

  if (existing) {
    if (existing.payload_hash !== hash) {
      return res.status(409).json({ error: 'sync_conflict', idempotencyKey, status: existing.status });
    }
    // replay: identical retry — never apply twice
    return res.json({
      replayed: true,
      status: existing.status,
      result: existing.result ? JSON.parse(existing.result) : null,
      error: existing.error,
    });
  }

  // role gate: staff may replay sales only (mirrors the sales route rules)
  if (opType === 'expense') {
    const role = db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role: string } | undefined;
    if (!role || (role.role !== 'owner' && role.role !== 'manager')) {
      throw new AccountingError('forbidden', 403);
    }
  }

  let result: unknown = null;
  let status: SyncRow['status'] = 'applied';
  let error: string | null = null;
  try {
    if (opType === 'sale') {
      // client-supplied offline drafts never carry server numbering or audit user
      const salePayload = {
        ...payload,
        tenantId,
        createdBy: userId,
        clientRef: `sync:${idempotencyKey}`,
      } as Parameters<typeof postSale>[1];
      result = postSale(db, salePayload);
    } else {
      result = { expenseId: createExpense(db, tenantId, userId, payload as Record<string, unknown>) };
    }
  } catch (err) {
    status = 'failed';
    error = err instanceof AccountingError ? err.message : err instanceof Error ? err.message : String(err);
  }

  const inserted = withTransaction((c) => {
    const info = c
      .prepare(
        `INSERT OR IGNORE INTO sync_operations
           (tenant_id, user_id, client_id, idempotency_key, op_type, payload_hash, payload, status, result, error, applied_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenantId,
        userId,
        clientId,
        idempotencyKey,
        opType,
        hash,
        JSON.stringify(payload),
        status,
        result === null ? null : JSON.stringify(result),
        error,
        status === 'applied' ? new Date().toISOString() : null,
      );
    if (info.changes === 0) return null; // raced with a concurrent replay
    audit(c, {
      tenantId,
      userId,
      action: `sync.op_${status}`,
      entity: 'sync_operation',
      entityId: Number(info.lastInsertRowid),
      details: { opType, clientId },
    });
    return Number(info.lastInsertRowid);
  });

  if (inserted === null) {
    const row = db
      .prepare('SELECT status, payload_hash, result, error FROM sync_operations WHERE tenant_id = ? AND idempotency_key = ?')
      .get(tenantId, idempotencyKey) as SyncRow | undefined;
    if (row && row.payload_hash === hash) {
      return res.json({ replayed: true, status: row.status, result: row.result ? JSON.parse(row.result) : null, error: row.error });
    }
    return res.status(409).json({ error: 'sync_conflict', idempotencyKey });
  }

  if (status === 'failed') {
    return res.status(400).json({ error: error ?? 'operation_failed', idempotencyKey, status });
  }
  return res.json({ replayed: false, status, result, idempotencyKey });
});

/** Own client's operation log (read-only, tenant + user scoped). */
syncRouter.get('/operations', (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT idempotency_key, op_type, client_id, status, error, created_at, applied_at
         FROM sync_operations
        WHERE tenant_id = ? AND user_id = ?
        ORDER BY id DESC LIMIT 200`,
    )
    .all(tenantIdOf(req), req.auth!.id);
  res.json({ operations: rows });
});
