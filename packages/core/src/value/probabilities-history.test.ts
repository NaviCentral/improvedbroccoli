import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HISTORY_FILE, HISTORY_RETRY_MS, createProbabilitiesHistory, historyLineText, type HistoryChange } from './probabilities-history';
import { useTempDir } from '../test-support/temp-dir';

const tmp = useTempDir('improvedbroccoli-hist-');

const historyPath = () => tmp.file(HISTORY_FILE);
const text = () => readFile(historyPath(), 'utf8');
const lines = async () => (await text()).split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>);

/** Timers that run only when the test says so. */
function fakeTimers() {
  const armed = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  return {
    armed,
    setTimer: (fn: () => void, ms: number) => {
      armed.set(next, { fn, ms });
      return next++;
    },
    clearTimer: (h: unknown) => {
      armed.delete(h as number);
    },
    fire() {
      const [first] = [...armed];
      if (!first) throw new Error('no timer armed');
      armed.delete(first[0]);
      first[1].fn();
    },
  };
}
const make = (t = fakeTimers(), log: string[] = []) => ({ t, log, h: createProbabilitiesHistory({ dir: tmp.dir, log: (l) => log.push(l), setTimer: t.setTimer, clearTimer: t.clearTimer }) });
const value = (n: number, market = 'A', v: number | null = n): HistoryChange => ({ t: n, event: 'KX-1', market, value: v });

describe('the history line', () => {
  it('is one JSON line: version, time, event, then the market and value or the method', () => {
    expect(historyLineText({ t: 1760000000, event: 'KX-1', market: 'KX-1-A', value: 455 })).toBe('{"v":1,"t":1760000000,"event":"KX-1","market":"KX-1-A","value":455}\n');
    expect(historyLineText({ t: 1760000000, event: 'KX-1', market: 'KX-1-A', value: null })).toBe('{"v":1,"t":1760000000,"event":"KX-1","market":"KX-1-A","value":null}\n');
    expect(historyLineText({ t: 5, event: 'KX-1', method: 'shin' })).toBe('{"v":1,"t":5,"event":"KX-1","method":"shin"}\n');
  });
});

describe('the history file', () => {
  it('makes the file when the first line comes, and adds each later line after the earlier ones', async () => {
    const { h } = make();
    await h.append([value(1), value(2)]);
    await h.append([{ t: 3, event: 'KX-1', method: 'shin' }]);
    await h.append([]);
    expect((await lines()).map((l) => l.t)).toEqual([1, 2, 3]);
    expect((await lines())[2]).toEqual({ v: 1, t: 3, event: 'KX-1', method: 'shin' });
  });

  it('is called probabilities-history.jsonl, and retries once a minute', () => {
    expect(HISTORY_FILE).toBe('probabilities-history.jsonl');
    expect(HISTORY_RETRY_MS).toBe(60_000);
  });

  it('makes the folder, and the folders above it, when they are missing', async () => {
    const deep = tmp.file('a', 'b');
    const t = fakeTimers();
    const h = createProbabilitiesHistory({ dir: deep, setTimer: t.setTimer, clearTimer: t.clearTimer });
    await h.append([value(1)]);
    expect((await readFile(path.join(deep, HISTORY_FILE), 'utf8')).split('\n').filter((l) => l !== '')).toHaveLength(1);
  });

  it('writes exactly the lines, each ending in one newline, also when several come in one append or after a refusal', async () => {
    const { h } = make();
    await mkdir(historyPath(), { recursive: true });
    await h.append([value(1), value(2)]);
    await rm(historyPath(), { recursive: true });
    await h.append([value(3), { t: 4, event: 'KX-1', method: 'shin' }]);
    expect(await text()).toBe([value(1), value(2), value(3), { t: 4, event: 'KX-1', method: 'shin' } as HistoryChange].map(historyLineText).join(''));
  });

  it('never rewrites: what was there before stays, byte for byte', async () => {
    await mkdir(tmp.dir, { recursive: true });
    await writeFile(historyPath(), '{"v":1,"t":0,"event":"OLD","market":"M","value":1}\n', 'utf8');
    const { h } = make();
    await h.append([value(1)]);
    expect((await text()).startsWith('{"v":1,"t":0,"event":"OLD","market":"M","value":1}\n')).toBe(true);
    expect(await lines()).toHaveLength(2);
  });

  it('puts a newline first when the last line was cut short, so only the torn line is lost', async () => {
    await writeFile(historyPath(), '{"v":1,"t":0,"event":"OL', 'utf8');
    const { h } = make();
    await h.append([value(1)]);
    const all = (await text()).split('\n');
    expect(all[0]).toBe('{"v":1,"t":0,"event":"OL');
    expect(JSON.parse(all[1]!)).toMatchObject({ t: 1 });
  });

  it('adds no extra newline after a complete last line', async () => {
    const { h } = make();
    await h.append([value(1)]);
    await h.append([value(2)]);
    expect((await text()).split('\n')).toHaveLength(3); // two lines and the empty piece after the last newline
  });

  it('appends made together run one at a time, in the order asked', async () => {
    const { h } = make();
    await Promise.all(Array.from({ length: 20 }, (_, i) => h.append([value(i), value(i, 'B')])));
    const got = (await lines()).map((l) => `${l.t}${l.market}`);
    expect(got).toEqual(Array.from({ length: 20 }, (_, i) => [`${i}A`, `${i}B`]).flat());
  });
});

describe('an append the disk refuses', () => {
  // A folder where the file should be makes opening it fail; removing the folder lets the next try work.
  const block = () => mkdir(historyPath(), { recursive: true });
  const unblock = () => rm(historyPath(), { recursive: true, force: true });

  it('is kept, never rejects, and is tried again once a minute', async () => {
    const { h, t, log } = make();
    await block();
    await expect(h.append([value(1)])).resolves.toBeUndefined();
    expect(log).toEqual(['probabilities history: 1 line could not be written, they will be tried again']);
    expect([...t.armed.values()].map((a) => a.ms)).toEqual([HISTORY_RETRY_MS]);
    t.fire();
    await h.flush();
    expect(t.armed.size).toBe(1); // still refused: armed again
    await unblock();
    t.fire();
    await h.flush();
    expect((await lines()).map((l) => l.t)).toEqual([1]);
    expect(t.armed.size).toBe(0);
  });

  it('the retry, when its timer fires, writes the kept lines by itself', async () => {
    const { h, t } = make();
    await block();
    await h.append([value(1)]);
    await unblock();
    t.fire();
    await vi.waitFor(async () => expect((await lines()).map((l) => l.t)).toEqual([1]));
    await h.flush();
  });

  it('keeps the lines in order, and the next append writes them first', async () => {
    const { h, t } = make();
    await block();
    await h.append([value(1), value(2)]);
    await h.append([value(3)]);
    await unblock();
    await h.append([value(4)]);
    expect((await lines()).map((l) => l.t)).toEqual([1, 2, 3, 4]);
    expect(t.armed.size).toBe(0); // the retry timer is no longer needed
  });

  it('flush makes one last try and writes what was kept', async () => {
    const { h, t } = make();
    await block();
    await h.append([value(1)]);
    await unblock();
    await h.flush();
    expect((await lines()).map((l) => l.t)).toEqual([1]);
    expect(t.armed.size).toBe(0);
  });

  it('stop cancels the retry and keeps it from being armed again; flush still tries once', async () => {
    const { h, t } = make();
    await block();
    await h.append([value(1)]);
    expect(t.armed.size).toBe(1);
    h.stop();
    h.stop();
    expect(t.armed.size).toBe(0);
    await h.append([value(2)]); // refused again
    expect(t.armed.size).toBe(0);
    await unblock();
    await h.flush();
    expect((await lines()).map((l) => l.t)).toEqual([1, 2]);
  });

  it('arms the retry again after an append that worked cleared it', async () => {
    const { h, t } = make();
    await block();
    await h.append([value(1)]);
    expect(t.armed.size).toBe(1);
    await unblock();
    await h.append([value(2)]);
    expect(t.armed.size).toBe(0);
    await rm(historyPath()); // the lines written so far go; the next append is refused again
    await block();
    await h.append([value(3)]);
    expect(t.armed.size).toBe(1);
    await unblock();
    await h.flush();
    expect((await lines()).map((l) => l.t)).toEqual([3]);
  });

  it('a logger that throws loses no line and does not make the append reject', async () => {
    const t = fakeTimers();
    const h = createProbabilitiesHistory({
      dir: tmp.dir,
      log: () => {
        throw new Error('logger');
      },
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    await block();
    await expect(h.append([value(1)])).resolves.toBeUndefined();
    expect(t.armed.size).toBe(1);
    await unblock();
    await h.flush();
    expect((await lines()).map((l) => l.t)).toEqual([1]);
  });

  it('after stop, the final flush says the lines could not be written, not that they will be tried again', async () => {
    const { h, t, log } = make();
    await block();
    await h.append([value(1)]);
    h.stop();
    await h.flush();
    expect(t.armed.size).toBe(0);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatch(/tried again/);
    expect(log[1]).toMatch(/1 line could not be written/);
    expect(log[1]).not.toMatch(/tried again/);
    await unblock();
    await h.flush();
    expect((await lines()).map((l) => l.t)).toEqual([1]);
  });

  it('a timer that throws when armed keeps the lines, and the appends and flush after it still run and never reject', async () => {
    const log: string[] = [];
    const h = createProbabilitiesHistory({
      dir: tmp.dir,
      log: (l) => log.push(l),
      setTimer: () => {
        throw new Error('timer');
      },
      clearTimer: () => undefined,
    });
    await block();
    await expect(h.append([value(1)])).resolves.toBeUndefined();
    // The refusal is still said, and without the promise of another try: no timer is armed.
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/1 line could not be written/);
    expect(log[0]).not.toMatch(/tried again/);
    await expect(h.append([value(2)])).resolves.toBeUndefined();
    await unblock();
    await expect(h.append([value(3)])).resolves.toBeUndefined();
    await expect(h.flush()).resolves.toBeUndefined();
    expect((await lines()).map((l) => l.t)).toEqual([1, 2, 3]);
  });

  it('a timer that cannot be cleared does not reject anything, and stop does not throw', async () => {
    const t = fakeTimers();
    const h = createProbabilitiesHistory({
      dir: tmp.dir,
      setTimer: t.setTimer,
      clearTimer: () => {
        throw new Error('clear');
      },
    });
    await block();
    await h.append([value(1)]);
    expect(t.armed.size).toBe(1);
    await unblock();
    await expect(h.append([value(2)])).resolves.toBeUndefined(); // writes, then tries to clear the timer
    await expect(h.append([value(3)])).resolves.toBeUndefined();
    await expect(h.flush()).resolves.toBeUndefined();
    expect(() => h.stop()).not.toThrow();
    expect((await lines()).map((l) => l.t)).toEqual([1, 2, 3]);
  });

  it('stop does not throw when the armed retry cannot be cleared, and keeps the retry from being armed again', async () => {
    const t = fakeTimers();
    const h = createProbabilitiesHistory({
      dir: tmp.dir,
      setTimer: t.setTimer,
      clearTimer: () => {
        throw new Error('clear');
      },
    });
    await block();
    await h.append([value(1)]);
    expect(t.armed.size).toBe(1);
    expect(() => h.stop()).not.toThrow();
    await h.append([value(2)]); // refused again: after stop nothing arms a retry
    expect(t.armed.size).toBe(1);
    await unblock();
    await h.flush();
    expect((await lines()).map((l) => l.t)).toEqual([1, 2]);
  });

  it('a flush asked for right after an append is behind it', async () => {
    const { h } = make();
    const appended = h.append([value(1), value(2)]);
    await h.flush();
    expect((await lines()).map((l) => l.t)).toEqual([1, 2]);
    await appended;
  });

  it('a refusal does not stop the appends after it', async () => {
    const { h } = make();
    await block();
    const first = h.append([value(1)]);
    await first;
    await unblock();
    await h.append([value(2)]);
    expect((await lines()).map((l) => l.t)).toEqual([1, 2]);
  });
});
