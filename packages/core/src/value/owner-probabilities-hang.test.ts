/**
 * A history file that holds a write for a long time (a virus scanner has the file) must not hold the owner's changes. Only
 * writes to the history file are held, by wrapping `open` from `node:fs/promises`; the probabilities file and everything else is
 * the real thing.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { createOwnerProbabilities } from './owner-probabilities';
import { HISTORY_FILE } from './probabilities-history';

const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    if (String(args[0]).endsWith('probabilities-history.jsonl')) {
      const appendFile = handle.appendFile.bind(handle);
      handle.appendFile = (async (...a: Parameters<typeof appendFile>) => {
        if (gate.hold) await gate.hold;
        return appendFile(...a);
      }) as typeof handle.appendFile;
    }
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

const tmp = useTempDir('improvedbroccoli-owner-hang-');
beforeEach(() => {
  gate.hold = null;
});

describe('a history write that does not finish', () => {
  it('does not hold the changes or their answers, and flush still waits for the file', async () => {
    let release!: () => void;
    gate.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const p = createOwnerProbabilities({ dir: tmp.dir, log: () => undefined, nowSec: () => 1000, setTimer: () => 0, clearTimer: () => undefined, readRetryMs: 1 });
    p.start();
    await vi.waitFor(() => expect(p.state()).toBe('ready'));
    const told: Array<string | null> = [];
    p.onChange((e) => told.push(e));

    // Each is answered although the history's write is held; a test that waited on the history would time out here.
    await p.setValues('KX-1', [{ marketTicker: 'A', value: 100 }]);
    await p.setMethod('KX-1', 'shin');
    await p.setValues('KX-1', [{ marketTicker: 'B', value: 200 }]);
    expect(p.get('KX-1')).toEqual({ method: 'shin', values: new Map([['A', 100], ['B', 200]]) });
    expect(told).toEqual(['KX-1', 'KX-1', 'KX-1']);
    expect(JSON.parse(await readFile(tmp.file('probabilities.json'), 'utf8')).events['KX-1'].markets).toEqual({ A: 100, B: 200 });

    let flushed = false;
    const flushing = p.flush().then(() => {
      flushed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(flushed).toBe(false); // the shutdown waits for the file

    release();
    await flushing;
    const lines = (await readFile(tmp.file(HISTORY_FILE), 'utf8')).split('\n').filter((l) => l !== '');
    // All three changes, each line in the order it was asked for (a reversed or swapped order fails here).
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { v: 1, t: 1000, event: 'KX-1', market: 'A', value: 100 },
      { v: 1, t: 1000, event: 'KX-1', method: 'shin' },
      { v: 1, t: 1000, event: 'KX-1', market: 'B', value: 200 },
    ]);
  });
});
