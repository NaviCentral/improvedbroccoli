/**
 * The append is flushed to disk before it returns, and the file is closed after it: the snapshot can't be taken again.
 * `node:fs/promises`' `open` is wrapped so each handle's write, `sync` and `close` are recorded, in order; everything else is the real thing.
 * The write is recorded too: a `sync` before the write would flush nothing and still look like a flush.
 */
import type { TrackSnapshot } from '@improvedbroccoli/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SnapshotFile } from './snapshot-file';
import { useTempDir } from '../test-support/temp-dir';

// `syncGate`, when set, holds each `sync` until it settles; `done` records when a sync has finished (the real one, after the gate).
const calls = vi.hoisted(() => ({ order: [] as string[], done: [] as string[], syncGate: null as Promise<void> | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const appendFile = handle.appendFile.bind(handle);
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    handle.appendFile = (async (...a: Parameters<typeof appendFile>) => {
      calls.order.push('write');
      return appendFile(...a);
    }) as typeof handle.appendFile;
    handle.sync = async () => {
      calls.order.push('sync');
      if (calls.syncGate) await calls.syncGate;
      await sync();
      calls.done.push('synced');
    };
    handle.close = async () => {
      calls.order.push('close');
      return close();
    };
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

const tmp = useTempDir('improvedbroccoli-snapflush-');
beforeEach(async () => {
  calls.order.length = 0;
  calls.done.length = 0;
  calls.syncGate = null;
});

const NOW = 1_800_000_000;
const snap = (event: string): TrackSnapshot => ({
  v: 1,
  eventTicker: event,
  seriesTicker: 'KXSYN',
  horizonSec: 60,
  closeTs: NOW,
  takenTs: NOW - 60,
  requestedAtMs: (NOW - 60) * 1000,
  observed: true,
  notObservedReason: null,
  proof: { kind: 'proven' },
  method: 'power',
  markets: [],
  distribution: null,
});

describe('SnapshotFile.append', () => {
  it('writes the lines, flushes them to disk before it returns, and closes the file after each append', async () => {
    const f = new SnapshotFile({ dir: tmp.dir });
    await f.append([snap('KXSYN-1')]);
    expect(calls.order).toEqual(['write', 'sync', 'close']);
    await f.append([snap('KXSYN-2'), snap('KXSYN-3')]);
    expect(calls.order).toEqual(['write', 'sync', 'close', 'write', 'sync', 'close']);
  });

  it('does not return until the flush has finished: a sync that resolves later holds the append back', async () => {
    let release: () => void = () => undefined;
    calls.syncGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = new SnapshotFile({ dir: tmp.dir });
    const log: string[] = [];
    const appended = f.append([snap('KXSYN-1')]).then(() => log.push(`returned after ${calls.done.length} finished flushes`));
    // Wait until the flush has begun, then give a flush that was not awaited every chance to let the append return.
    for (let i = 0; i < 200 && !calls.order.includes('sync'); i++) await new Promise((r) => setTimeout(r, 5));
    expect(calls.order).toContain('sync');
    await new Promise((r) => setTimeout(r, 50));
    expect(log).toEqual([]); // the flush is still going, so the append is too
    release();
    await appended;
    expect(log).toEqual(['returned after 1 finished flushes']);
    expect(calls.order).toEqual(['write', 'sync', 'close']);
  });

  it('appends made at once go one at a time: each one is written, flushed and closed before the next begins', async () => {
    const f = new SnapshotFile({ dir: tmp.dir });
    await Promise.all([f.append([snap('KXSYN-1')]), f.append([snap('KXSYN-2')]), f.append([snap('KXSYN-3')])]);
    expect(calls.order).toEqual(['write', 'sync', 'close', 'write', 'sync', 'close', 'write', 'sync', 'close']);
  });
});
