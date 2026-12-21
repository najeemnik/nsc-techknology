import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { OfflineQueue, type QueuedOperation } from '../src/offline.js';

/** In-memory StorageLike for deterministic queue tests. */
function memoryStorage(): { store: Map<string, string>; storage: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } } {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, v),
      removeItem: (k) => void store.delete(k),
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OfflineQueue (offline drafts, idempotency, retry safety)', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { onLine: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('enqueues drafts as pending with unique idempotency keys — never confirmed', () => {
    const { storage } = memoryStorage();
    const q = new OfflineQueue({ storage, fetchImpl: vi.fn() as unknown as typeof fetch });
    const op1 = q.enqueue('sale', { date: '2026-12-19', paymentMode: 'cash', lines: [] });
    const op2 = q.enqueue('sale', { date: '2026-12-19', paymentMode: 'cash', lines: [] });
    expect(op1.status).toBe('pending');
    expect(op2.status).toBe('pending');
    expect(op1.idempotencyKey.length).toBeGreaterThanOrEqual(8);
    expect(op1.idempotencyKey).not.toBe(op2.idempotencyKey);
    const counts = q.counts();
    expect(counts.pending).toBe(2);
    expect(counts.applied).toBe(0);
    // persisted raw — status survives reload
    const reloaded = new OfflineQueue({ storage, fetchImpl: vi.fn() as unknown as typeof fetch });
    expect(reloaded.list().every((o) => o.status === 'pending')).toBe(true);
  });

  it('marks applied only after an explicit server acknowledgement', async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { status: 'applied', replayed: false }));
    const q = new OfflineQueue({ storage, fetchImpl: fetchImpl as unknown as typeof fetch });
    q.enqueue('expense', { date: '2026-12-19', categoryId: 1, amount: '10', description: 'fuel' });

    const result = await q.flush();
    expect(result.applied).toBe(1);
    expect(q.list()[0].status).toBe('applied');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // the request carried the idempotency key
    const body = JSON.parse((fetchImpl.mock.calls[0][1] as { body: string }).body) as {
      idempotencyKey: string;
      opType: string;
    };
    expect(body.idempotencyKey).toBe(q.list()[0].idempotencyKey);
    expect(body.opType).toBe('expense');
  });

  it('keeps drafts pending on network failure and retries with the SAME key', async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(jsonResponse(200, { status: 'applied', replayed: false }));
    const q = new OfflineQueue({ storage, fetchImpl: fetchImpl as unknown as typeof fetch });
    const op = q.enqueue('sale', { date: '2026-12-19', paymentMode: 'cash', lines: [] });

    const first = await q.flush();
    expect(first.pending).toBe(1);
    expect(first.applied).toBe(0);
    expect(q.list()[0].status).toBe('pending'); // NOT confirmed
    expect(q.list()[0].attempts).toBe(1);

    const second = await q.flush();
    expect(second.applied).toBe(1);
    const firstKey = (fetchImpl.mock.calls[0][1] as { body: string });
    const secondKey = (fetchImpl.mock.calls[1][1] as { body: string });
    expect(JSON.parse(firstKey.body).idempotencyKey).toBe(op.idempotencyKey);
    expect(JSON.parse(secondKey.body).idempotencyKey).toBe(op.idempotencyKey); // retry safety
    expect(q.list()[0].status).toBe('applied');
    expect(q.list()[0].attempts).toBe(2);
  });

  it('surfaces conflicts as their own state and never retries them silently', async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(409, { error: 'sync_conflict' }));
    const q = new OfflineQueue({ storage, fetchImpl: fetchImpl as unknown as typeof fetch });
    q.enqueue('sale', { date: '2026-12-19', paymentMode: 'cash', lines: [] });

    const result = await q.flush();
    expect(result.conflict).toBe(1);
    expect(q.list()[0].status).toBe('conflict');
    expect(q.list()[0].error).toBe('sync_conflict');

    // second flush must not touch conflicts (needs human resolution)
    await q.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(q.list()[0].status).toBe('conflict');
  });

  it('records server-side failures as failed and allows controlled retry', async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(400, { error: 'invalid_date', status: 'failed' }))
      .mockResolvedValueOnce(jsonResponse(200, { status: 'applied', replayed: true }));
    const q = new OfflineQueue({ storage, fetchImpl: fetchImpl as unknown as typeof fetch });
    q.enqueue('sale', { date: 'bad', paymentMode: 'cash', lines: [] });

    const first = await q.flush();
    expect(first.failed).toBe(1);
    expect(q.list()[0].status).toBe('failed');
    expect(q.list()[0].error).toBe('invalid_date');

    const second = await q.flush(); // failed ops are retryable with the same key
    expect(second.replayed).toBe(1);
    expect(q.list()[0].status).toBe('applied');
  });

  it('does not send anything while offline (drafts stay queued)', async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi.fn();
    const q = new OfflineQueue({ storage, fetchImpl: fetchImpl as unknown as typeof fetch });
    q.enqueue('sale', { date: '2026-12-19', paymentMode: 'cash', lines: [] });

    vi.stubGlobal('navigator', { onLine: false });
    const result = await q.flush();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.pending).toBe(1);
    expect(q.list()[0].status).toBe('pending');
    expect(q.counts().applied).toBe(0);
  });

  it('keeps applied drafts visible until explicitly cleared (audit trail)', async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { status: 'applied', replayed: false }));
    const q = new OfflineQueue({ storage, fetchImpl: fetchImpl as unknown as typeof fetch });
    const op: QueuedOperation = q.enqueue('sale', { date: '2026-12-19', paymentMode: 'cash', lines: [] });
    await q.flush();
    expect(q.counts().applied).toBe(1);
    q.clearApplied();
    expect(q.list().some((o) => o.id === op.id)).toBe(false);
    expect(q.list()).toEqual([]);
  });
});
