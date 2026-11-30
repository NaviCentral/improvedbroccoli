/**
 * Each append is flushed to disk before it returns, and the file is closed after it. `node:fs/promises`' `open` is
 * wrapped so each handle's write, `sync` and `close` are recorded, in order, at their start and at their end; everything else is
 * the real thing. The write is recorded too: a `sync` before the write would flush nothing and still look like a flush. Each step
 * takes a little longer than the real one, so an `await` dropped from the code shows as a step that ends after the append has
 * resolved, or after the next step has begun.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProbabilitiesHistory } from './probabilities-history';
import { useTempDir } from '../test-support/temp-dir';

const calls = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const appendFile = handle.appendFile.bind(handle);
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 25));
    handle.appendFile = (async (...a: Parameters<typeof appendFile>) => {
      calls.order.push('write');
      await slow();
      await appendFile(...a);
      calls.order.push('write done');
    }) as typeof handle.appendFile;
    handle.sync = async () => {
      calls.order.push('sync');
      await slow();
      await sync();
      calls.order.push('sync done');
    };
    handle.close = async () => {
      calls.order.push('close');
      await slow();
      await close();
      calls.order.push('close done');
    };
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

const tmp = useTempDir('improvedbroccoli-histflush-');
beforeEach(async () => {
  calls.order.length = 0;
});

describe('the history file is flushed per append', () => {
  it('writes, syncs, then closes, each finishing before the next begins and before the append resolves', async () => {
    const one = ['write', 'write done', 'sync', 'sync done', 'close', 'close done'];
    const h = createProbabilitiesHistory({ dir: tmp.dir, setTimer: () => 0, clearTimer: () => undefined });
    await h.append([{ t: 1, event: 'KX-1', market: 'A', value: 1 }]);
    expect(calls.order).toEqual(one);
    await h.append([{ t: 2, event: 'KX-1', method: 'shin' }]);
    expect(calls.order).toEqual([...one, ...one]);
  });

  it('an append with nothing to write opens nothing', async () => {
    const h = createProbabilitiesHistory({ dir: tmp.dir, setTimer: () => 0, clearTimer: () => undefined });
    await h.append([]);
    await h.flush();
    expect(calls.order).toEqual([]);
  });
});
