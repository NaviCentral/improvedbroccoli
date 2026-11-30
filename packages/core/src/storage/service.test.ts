import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methodsFor, READER_METHODS, WRITER_METHODS, type StartOptions, type StorageClient, type StorageRole } from './rpc';
import { StorageService, type StorageEvent } from './service';

/** A stand-in worker: records which methods it was asked for, so routing can be checked. */
function harness(opts: { failWriterStarts?: number; failReaderStarts?: number } = {}) {
  const calls: { role: StorageRole | undefined; method: string }[] = [];
  const started: StorageRole[] = [];
  const closed: StorageRole[] = [];
  const deaths: Partial<Record<StorageRole, (e: Error) => void>> = {};
  const failures = { writer: opts.failWriterStarts ?? 0, reader: opts.failReaderStarts ?? 0 };
  const events: StorageEvent[] = [];
  const svc = new StorageService({
    workerPath: 'worker.cjs',
    dataDir: 'data',
    environment: 'production',
    onEvent: (e) => events.push(e),
    startClient: async (_w: string, _d: string, _e: unknown, o: StartOptions) => {
      const role = o.role!;
      if (failures[role] > 0) {
        failures[role]--;
        throw new Error(`${role} start failed`);
      }
      started.push(role);
      deaths[role] = o.onDeath;
      const api: Record<string, unknown> = {};
      for (const m of methodsFor(role)) api[m] = async () => (calls.push({ role, method: m }), `${role}:${m}`);
      const client = { api, close: async () => void closed.push(role) } as unknown as StorageClient;
      return { client, schemaVersion: 4 };
    },
  });
  return { svc, calls, started, closed, deaths, events };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

describe('StorageService', () => {
  it('sends every method to the worker that owns it: writes to the writer, reads to the reader', async () => {
    const h = harness();
    await h.svc.begin();
    await vi.advanceTimersByTimeAsync(0);
    for (const m of WRITER_METHODS) expect(await (h.svc.api as unknown as Record<string, () => Promise<string>>)[m]!()).toBe(`writer:${m}`);
    for (const m of READER_METHODS) expect(await (h.svc.api as unknown as Record<string, () => Promise<string>>)[m]!()).toBe(`reader:${m}`);
  });

  it('no method is on both lists, and an unknown name is not a method (so awaiting the proxy cannot hang)', () => {
    expect(WRITER_METHODS.filter((m) => (READER_METHODS as readonly string[]).includes(m))).toEqual([]);
    const h = harness();
    expect((h.svc.api as unknown as Record<string, unknown>).nope).toBeUndefined();
    expect((h.svc.api as unknown as Record<string, unknown>).then).toBeUndefined();
  });

  it('starts the reader only after the writer is up (the reader needs a migrated file)', async () => {
    const h = harness();
    expect(h.started).toEqual([]);
    await h.svc.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.started).toEqual(['writer', 'reader']);
  });

  it('while the writer cannot start, the reader is not started; once it comes up, the reader follows', async () => {
    const h = harness({ failWriterStarts: 1 });
    await h.svc.begin();
    expect(h.started).toEqual([]);
    expect(h.svc.isUp).toBe(false);
    await vi.advanceTimersByTimeAsync(1000); // the writer's first retry
    expect(h.started).toEqual(['writer', 'reader']);
    expect(h.svc.isUp).toBe(true);
  });

  it('is up only when both workers are, and says which one is down', async () => {
    const h = harness();
    await h.svc.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.svc.isUp).toBe(true);
    h.deaths.reader!(new Error('boom'));
    expect(h.svc.isUp).toBe(false);
    expect(h.svc.writer.isUp).toBe(true);
    await expect((h.svc.api as unknown as Record<string, () => Promise<unknown>>).getTrades!()).rejects.toThrow(/unavailable/);
    expect(await (h.svc.api as unknown as Record<string, () => Promise<unknown>>).putTrades!()).toBe('writer:putTrades'); // writes still work
    expect(h.events.find((e) => e.type === 'died')).toMatchObject({ role: 'reader' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.svc.isUp).toBe(true);
  });

  it('a restarted writer does not start a second reader', async () => {
    const h = harness();
    await h.svc.begin();
    await vi.advanceTimersByTimeAsync(0);
    h.deaths.writer!(new Error('boom'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.started).toEqual(['writer', 'reader', 'writer']);
  });

  it('either worker giving up is reported', async () => {
    const h = harness({ failReaderStarts: 99 });
    await h.svc.begin();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.svc.hasGivenUp).toBe(true);
    expect(h.svc.writer.hasGivenUp).toBe(false);
  });

  it('stop closes the reader first, then the writer, and starts no reader afterwards', async () => {
    const h = harness();
    await h.svc.begin();
    await vi.advanceTimersByTimeAsync(0);
    await h.svc.stop();
    expect(h.closed).toEqual(['reader', 'writer']);
    const h2 = harness();
    await h2.svc.stop();
    await h2.svc.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(h2.started).not.toContain('reader');
  });
});
