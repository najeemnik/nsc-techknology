/**
 * Controlled synchronization queue for offline transaction drafts.
 *
 * Rules enforced here (and verified by tests):
 *  - every operation carries a client-generated idempotency key (retry-safe:
 *    the server replays the original result instead of applying twice);
 *  - a draft is NEVER marked "applied/confirmed" until the server
 *    acknowledges it with an explicit applied status;
 *  - conflicts (same key, different payload) and failures are surfaced as
 *    their own states and never silently dropped;
 *  - queue contents live in localStorage only (no service-worker caching of
 *    sensitive data).
 */

export type SyncStatus = 'pending' | 'syncing' | 'applied' | 'conflict' | 'failed';

export interface QueuedOperation {
  id: string;
  idempotencyKey: string;
  opType: 'sale' | 'expense';
  payload: Record<string, unknown>;
  status: SyncStatus;
  attempts: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface FlushResult {
  applied: number;
  replayed: number;
  conflict: number;
  failed: number;
  pending: number;
}

const QUEUE_KEY = 'nsync.queue.v1';

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function defaultStorage(): StorageLike {
  try {
    if (typeof localStorage !== 'undefined') {
      const probe = '__nsync_probe__';
      localStorage.setItem(probe, '1');
      localStorage.removeItem(probe);
      return localStorage;
    }
  } catch {
    /* private mode / disabled storage → memory fallback */
  }
  return memoryStorage();
}

function uuid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  return `nsync-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface OfflineQueueOptions {
  storage?: StorageLike;
  fetchImpl?: typeof fetch;
  endpoint?: string;
}

export class OfflineQueue {
  private storage: StorageLike;
  private fetchImpl: typeof fetch;
  private endpoint: string;

  constructor(opts: OfflineQueueOptions = {}) {
    this.storage = opts.storage ?? defaultStorage();
    this.fetchImpl = opts.fetchImpl ?? ((...args) => fetch(...args));
    this.endpoint = opts.endpoint ?? '/api/sync/operations';
  }

  private read(): QueuedOperation[] {
    try {
      const raw = this.storage.getItem(QUEUE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as QueuedOperation[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private write(items: QueuedOperation[]): void {
    this.storage.setItem(QUEUE_KEY, JSON.stringify(items));
  }

  list(): QueuedOperation[] {
    return this.read();
  }

  counts(): Record<SyncStatus, number> {
    const out: Record<SyncStatus, number> = { pending: 0, syncing: 0, applied: 0, conflict: 0, failed: 0 };
    for (const op of this.read()) out[op.status] += 1;
    return out;
  }

  /** Store an offline draft. Status starts `pending` — never `applied`. */
  enqueue(opType: 'sale' | 'expense', payload: Record<string, unknown>): QueuedOperation {
    const now = new Date().toISOString();
    const op: QueuedOperation = {
      id: uuid(),
      idempotencyKey: uuid(),
      opType,
      payload,
      status: 'pending',
      attempts: 0,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    const items = this.read();
    items.push(op);
    this.write(items);
    return op;
  }

  /** Remove a finished (applied) or discarded operation from the queue. */
  remove(id: string): void {
    this.write(this.read().filter((o) => o.id !== id));
  }

  clearApplied(): void {
    this.write(this.read().filter((o) => o.status !== 'applied'));
  }

  /**
   * Flush eligible drafts to the server. Safe to call repeatedly and
   * concurrently: every attempt reuses the same idempotency key, so the
   * server replays instead of double-applying; network errors leave the
   * operation pending for the next attempt.
   */
  async flush(): Promise<FlushResult> {
    const result: FlushResult = { applied: 0, replayed: 0, conflict: 0, failed: 0, pending: 0 };
    const items = this.read();
    for (const op of items) {
      if (op.status !== 'pending' && op.status !== 'failed') continue;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        result.pending += 1;
        continue;
      }
      op.status = 'syncing';
      op.attempts += 1;
      op.updatedAt = new Date().toISOString();
      this.write(items);
      try {
        const res = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idempotencyKey: op.idempotencyKey,
            opType: op.opType,
            clientId: 'web-offline-queue',
            payload: op.payload,
          }),
        });
        if (res.status === 409) {
          op.status = 'conflict';
          op.error = 'sync_conflict';
          result.conflict += 1;
        } else if (res.ok) {
          const body = (await res.json()) as { status?: string; replayed?: boolean };
          if (body.status === 'applied') {
            op.status = 'applied'; // only now is the draft confirmed
            op.error = null;
            if (body.replayed) result.replayed += 1;
            else result.applied += 1;
          } else {
            op.status = 'failed';
            op.error = body.status ?? 'not_applied';
            result.failed += 1;
          }
        } else {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          op.status = 'failed';
          op.error = body.error ?? `http_${res.status}`;
          result.failed += 1;
        }
      } catch (err) {
        // network failure → stays pending, same key on retry (retry safety)
        op.status = 'pending';
        op.error = err instanceof Error ? err.message : 'network_error';
        result.pending += 1;
      }
      op.updatedAt = new Date().toISOString();
      this.write(items);
    }
    return result;
  }
}

/** App-wide singleton used by the UI. */
export const offlineQueue = new OfflineQueue();
