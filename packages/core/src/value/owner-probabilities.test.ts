import { rmSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { eventually } from '../test-support/wait';
import { LOAD_RETRY_MS, ProbabilitiesError, createOwnerProbabilities } from './owner-probabilities';
import { HISTORY_FILE, HISTORY_RETRY_MS } from './probabilities-history';
import { MAX_PROBABILITIES_BYTES, PROBABILITIES_FILE, ProbabilitiesStore } from './probabilities-store';

/** Holds the open of probabilities.json's temporary file (the store's write) while a test has set `hold`; everything else is the real
 *  thing. `entered` says the write has reached the hold. */
const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null, entered: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open = async (...args: Parameters<typeof actual.open>) => {
    if (gate.hold && String(args[0]).endsWith('probabilities.json.tmp')) {
      gate.entered = true;
      await gate.hold;
    }
    return actual.open(...args);
  };
  return { ...actual, open, default: { ...actual, open } };
});

/** The history of the instance made last, so a test can make one of its calls fail. The real history is what runs. */
const hist = vi.hoisted(() => ({ last: null as null | { flush(): Promise<void> } }));
vi.mock('./probabilities-history', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./probabilities-history')>();
  return {
    ...actual,
    createProbabilitiesHistory: (...args: Parameters<typeof actual.createProbabilitiesHistory>) => {
      const made = actual.createProbabilitiesHistory(...args);
      hist.last = made;
      return made;
    },
  };
});

const tmp = useTempDir('improvedbroccoli-owner-');
/** Every instance a test made: a change is answered before its history line is on disk, so each is flushed before the folder goes. */
let made: Array<{ flush(): Promise<void> }>;
beforeEach(async () => {
  gate.hold = null;
  gate.entered = false;
  made = [];
});
afterEach(async () => {
  await Promise.all(made.map((p) => p.flush()));
});

const at = (name: string) => tmp.file(name);
const history = async () => (await readFile(at(HISTORY_FILE), 'utf8')).split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
const exists = (name: string) => readdir(tmp.dir).then((n) => n.includes(name));
const v = (marketTicker: string, value: number | null) => ({ marketTicker, value });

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
    fire(ms: number) {
      const found = [...armed].find(([, a]) => a.ms === ms);
      if (!found) throw new Error(`no timer of ${ms} ms`);
      armed.delete(found[0]);
      found[1].fn();
    },
  };
}

function make() {
  const t = fakeTimers();
  const log: string[] = [];
  let now = 1000;
  const p = createOwnerProbabilities({ dir: tmp.dir, log: (l) => log.push(l), nowSec: () => now++, setTimer: t.setTimer, clearTimer: t.clearTimer, readRetryMs: 1 });
  made.push(p);
  const told: Array<string | null> = [];
  p.onChange((e) => told.push(e));
  return { p, t, log, told };
}
async function ready(): Promise<ReturnType<typeof make>> {
  const m = make();
  m.p.start();
  await eventually(() => expect(m.p.state()).toBe('ready'));
  m.told.length = 0;
  return m;
}

describe('loading', () => {
  it('is loading until started, says so to the listeners when the read finishes, and has nothing before that', async () => {
    const { p, told } = make();
    expect(p.state()).toBe('loading');
    expect(p.get('KX-1')).toEqual({ method: 'power', values: new Map() });
    await expect(p.setValues('KX-1', [v('A', 1)])).rejects.toBeInstanceOf(ProbabilitiesError);
    await expect(p.setMethod('KX-1', 'shin')).rejects.toBeInstanceOf(ProbabilitiesError);
    // A file still being read is not one that could not be read: the refusal says so.
    const reading = { name: 'ProbabilitiesError', message: 'your probabilities are still being read; try again in a moment' };
    await expect(p.setValues('KX-1', [v('A', 1)])).rejects.toMatchObject(reading);
    await expect(p.setMethod('KX-1', 'shin')).rejects.toMatchObject(reading);
    p.start();
    p.start(); // a second start reads nothing more
    await eventually(() => expect(p.state()).toBe('ready'));
    expect(told).toEqual([null]);
    expect(p.notice()).toBeUndefined();
    expect(await exists(PROBABILITIES_FILE)).toBe(false); // reading writes nothing
  });

  it('reads what was saved before', async () => {
    await writeFile(at(PROBABILITIES_FILE), '{"v":1,"events":{"KX-1":{"method":"shin","markets":{"A":455}}}}', 'utf8');
    const { p } = await ready();
    expect(p.get('KX-1')).toEqual({ method: 'shin', values: new Map([['A', 455]]) });
    expect(p.get('KX-2')).toEqual({ method: 'power', values: new Map() });
  });

  it('a damaged file with no backup starts empty with a notice', async () => {
    await writeFile(at(PROBABILITIES_FILE), 'garbage', 'utf8');
    const { p } = await ready();
    expect(p.notice()).toBe('started-empty');
    expect(p.get('KX-1').values.size).toBe(0);
  });

  it('a file that cannot be read is failed, told once, tried again every 10 seconds, and ready when it can be read', async () => {
    await mkdir(at(PROBABILITIES_FILE)); // reading a folder fails with something other than "no such file"
    const { p, t, told } = make();
    p.start();
    await eventually(() => expect(p.state()).toBe('failed'));
    expect(told).toEqual([null]);
    // The owner's own refusal, in its words (the store would also fail on this file, but with its own phrase).
    const unreadable = { name: 'ProbabilitiesError', message: 'your probabilities could not be read, so nothing can be saved yet' };
    await expect(p.setValues('KX-1', [v('A', 1)])).rejects.toMatchObject(unreadable);
    await expect(p.setMethod('KX-1', 'shin')).rejects.toMatchObject(unreadable);
    expect([...t.armed.values()].map((a) => a.ms)).toEqual([LOAD_RETRY_MS]);

    t.fire(LOAD_RETRY_MS); // still unreadable: nothing new to tell, and the next try is armed
    await eventually(() => expect(t.armed.size).toBe(1));
    expect(p.state()).toBe('failed');
    expect(told).toEqual([null]);

    await rm(at(PROBABILITIES_FILE), { recursive: true });
    await writeFile(at(PROBABILITIES_FILE), '{"v":1,"events":{"KX-1":{"method":"power","markets":{"A":1}}}}', 'utf8');
    t.fire(LOAD_RETRY_MS);
    await eventually(() => expect(p.state()).toBe('ready'));
    expect(told).toEqual([null, null]);
    expect(p.get('KX-1').values.get('A')).toBe(1);
    expect(t.armed.size).toBe(0);
  });

  it('a timer that cannot be armed for the load retry does not reject the load: the views are told, and a change is refused', async () => {
    await mkdir(at(PROBABILITIES_FILE));
    const p = createOwnerProbabilities({
      dir: tmp.dir,
      log: () => undefined,
      nowSec: () => 1000,
      setTimer: () => {
        throw new Error('timer');
      },
      clearTimer: () => undefined,
      readRetryMs: 1,
    });
    made.push(p);
    const told: Array<string | null> = [];
    p.onChange((e) => told.push(e));
    p.start();
    await eventually(() => expect(told).toEqual([null]));
    expect(p.state()).toBe('failed');
    await expect(p.setValues('KX-1', [v('A', 1)])).rejects.toMatchObject({ name: 'ProbabilitiesError', message: 'your probabilities could not be read, so nothing can be saved yet' });
    p.stop();
  });

  it('retries every 10 seconds', () => {
    expect(LOAD_RETRY_MS).toBe(10_000);
  });

  it('a second start does not read again', async () => {
    const { p, told, log } = make();
    p.start();
    p.start();
    await eventually(() => expect(p.state()).toBe('ready'));
    await p.setValues('KX-1', [v('A', 1)]); // the store reads and writes one after the other, so a second read would be done by now
    expect(told.filter((e) => e === null)).toHaveLength(1);
    expect(log.filter((l) => l.startsWith('probabilities: read'))).toHaveLength(1);
  });

  it('stop while the first load is still in flight: when that load then fails it arms no retry', async () => {
    await mkdir(at(PROBABILITIES_FILE));
    const { p, t } = make();
    p.start(); // the read has begun and has not finished: nothing is awaited between start and stop
    expect(p.state()).toBe('loading');
    p.stop();
    await eventually(() => expect(p.state()).toBe('failed'));
    expect(t.armed.size).toBe(0);
  });

  it('stop cancels the retry of a failed load, and it can be called twice', async () => {
    await mkdir(at(PROBABILITIES_FILE));
    const { p, t } = make();
    p.start();
    await eventually(() => expect(t.armed.size).toBe(1));
    p.stop();
    p.stop();
    expect(t.armed.size).toBe(0);
  });
});

describe('changing values', () => {
  it('saves, tells the listeners which event changed, appends one line per changed market, and keeps it across a restart', async () => {
    const { p, told } = await ready();
    await p.setValues('KX-1', [v('A', 455), v('B', 300), v('C', null)]);
    expect(p.get('KX-1')).toEqual({ method: 'power', values: new Map([['A', 455], ['B', 300]]) });
    expect(told).toEqual(['KX-1']);
    await p.flush(); // a change is answered once its history lines are queued; flush waits for the file
    expect(await history()).toEqual([
      { v: 1, t: 1000, event: 'KX-1', market: 'A', value: 455 },
      { v: 1, t: 1000, event: 'KX-1', market: 'B', value: 300 },
    ]);
    await p.setValues('KX-1', [v('A', null), v('B', 300)]);
    await p.flush();
    expect((await history()).slice(2)).toEqual([{ v: 1, t: 1001, event: 'KX-1', market: 'A', value: null }]);

    const again = await ready();
    expect(again.p.get('KX-1')).toEqual({ method: 'power', values: new Map([['B', 300]]) });
  });

  it('a call that changes nothing saves nothing, appends nothing and tells nobody', async () => {
    const { p, told } = await ready();
    await p.setValues('KX-1', [v('A', null)]);
    await p.setMethod('KX-1', 'power');
    await p.setValues('KX-1', []);
    expect(await readdir(tmp.dir)).toEqual([]);
    expect(told).toEqual([]);
    await p.setValues('KX-1', [v('A', 5)]);
    await p.flush();
    const before = await readFile(at(PROBABILITIES_FILE), 'utf8');
    told.length = 0;
    await p.setValues('KX-1', [v('A', 5)]);
    expect(await readFile(at(PROBABILITIES_FILE), 'utf8')).toBe(before);
    await p.flush();
    expect(await history()).toHaveLength(1);
    expect(told).toEqual([]);
  });

  it('changes run one at a time, and the history keeps the order they were asked in', async () => {
    const { p } = await ready();
    await Promise.all([p.setValues('KX-1', [v('A', 1)]), p.setMethod('KX-1', 'shin'), p.setValues('KX-1', [v('A', 2)]), p.setValues('KX-2', [v('Z', 9)]), p.setMethod('KX-1', 'power')]);
    await p.flush();
    expect((await history()).map((l) => `${l.t}:${l.event}:${l.market ?? l.method}:${'value' in l ? l.value : ''}`)).toEqual([
      '1000:KX-1:A:1',
      '1001:KX-1:shin:',
      '1002:KX-1:A:2',
      '1003:KX-2:Z:9',
      '1004:KX-1:power:',
    ]);
    expect(p.get('KX-1')).toEqual({ method: 'power', values: new Map([['A', 2]]) });
  });

  it('what get returned earlier is not changed by a later change', async () => {
    const { p } = await ready();
    await p.setValues('KX-1', [v('A', 1)]);
    const earlier = p.get('KX-1');
    await p.setValues('KX-1', [v('A', 2), v('B', 3)]);
    expect(earlier.values).toEqual(new Map([['A', 1]]));
  });

  it('a refused value saves nothing and appends nothing', async () => {
    const { p, told } = await ready();
    await expect(p.setValues('KX-1', [v('A', 5), v('B', 1001)])).rejects.toBeInstanceOf(ProbabilitiesError);
    expect(await readdir(tmp.dir)).toEqual([]);
    expect(p.get('KX-1').values.size).toBe(0);
    expect(told).toEqual([]);
  });

  it('a file that is full refuses the change with its own message and leaves memory, file and history as they were', async () => {
    const head = '{"v":1,"events":{"FULL":{"method":"power","markets":{';
    const tail = '}}}}';
    const n = Math.floor((MAX_PROBABILITIES_BYTES - head.length - tail.length) / '"M000001":1,'.length);
    const text = head + Array.from({ length: n }, (_, i) => `"M${String(i).padStart(6, '0')}":1`).join(',') + tail;
    // Fill what is left with a longer event name, so there is no room for the 12 bytes of another market.
    const room = MAX_PROBABILITIES_BYTES - Buffer.byteLength(text);
    const full = text.replace('"FULL"', `"FULL${'x'.repeat(room)}"`);
    expect(Buffer.byteLength(full)).toBe(MAX_PROBABILITIES_BYTES);
    await writeFile(at(PROBABILITIES_FILE), full, 'utf8');
    const { p, told } = await ready();
    await expect(p.setValues('NEW-EVENT', [v('A', 1)])).rejects.toThrow(new ProbabilitiesError('the probabilities file is full'));
    await expect(p.setMethod('FULL'.padEnd(4 + room, 'x'), 'worst-case')).rejects.toThrow('the probabilities file is full');
    expect(p.get('NEW-EVENT').values.size).toBe(0);
    expect(await readFile(at(PROBABILITIES_FILE), 'utf8')).toBe(full);
    expect(await exists(HISTORY_FILE)).toBe(false);
    expect(told).toEqual([]);
  });

  it('a save that fails leaves no history line and no change in memory, and the next change still works', async () => {
    const { p, told } = await ready();
    await mkdir(at(`${PROBABILITIES_FILE}.tmp`)); // the store writes through this name: opening a folder fails
    await expect(p.setValues('KX-1', [v('A', 1)])).rejects.toThrow();
    await expect(p.setMethod('KX-1', 'shin')).rejects.toThrow();
    expect(p.get('KX-1')).toEqual({ method: 'power', values: new Map() });
    expect(await exists(HISTORY_FILE)).toBe(false);
    expect(told).toEqual([]);
    await rm(at(`${PROBABILITIES_FILE}.tmp`), { recursive: true });
    await p.setValues('KX-1', [v('A', 1)]);
    await p.flush();
    expect(await history()).toHaveLength(1);
  });

  it('a history file that refuses does not undo or fail the saved change; its lines follow once it works, in order', async () => {
    const { p, t } = await ready();
    await mkdir(at(HISTORY_FILE));
    await p.setValues('KX-1', [v('A', 1)]);
    await p.setMethod('KX-1', 'shin');
    expect(p.get('KX-1')).toEqual({ method: 'shin', values: new Map([['A', 1]]) });
    await eventually(() => expect(t.armed.size).toBe(1)); // the history's retry, armed once its file refused
    await rm(at(HISTORY_FILE), { recursive: true });
    t.fire(HISTORY_RETRY_MS);
    await p.flush();
    expect((await history()).map((l) => l.t)).toEqual([1000, 1001]);
  });
});

describe('changing the method', () => {
  it('saves it, appends one line, and gives the event that method', async () => {
    const { p, told } = await ready();
    await p.setMethod('KX-1', 'multiplicative');
    expect(p.get('KX-1')).toEqual({ method: 'multiplicative', values: new Map() });
    await p.flush();
    expect(await history()).toEqual([{ v: 1, t: 1000, event: 'KX-1', method: 'multiplicative' }]);
    expect(told).toEqual(['KX-1']);
    await p.setMethod('KX-1', 'multiplicative');
    await p.flush();
    expect(await history()).toHaveLength(1);
    await expect(p.setMethod('KX-1', 'median' as never)).rejects.toBeInstanceOf(ProbabilitiesError);
    expect(JSON.parse(await readFile(at(PROBABILITIES_FILE), 'utf8')).events['KX-1'].method).toBe('multiplicative');
  });
});

describe('flush, stop and logs', () => {
  it('flush waits for a change that is still being saved, then for its history line', async () => {
    const { p } = await ready();
    const order: string[] = [];
    // Neither is awaited before the check: a flush that did not wait would be done first, with no line in the file.
    const change = p.setValues('KX-1', [v('A', 1)]).then(() => order.push('change'));
    const flushed = p.flush().then(() => order.push('flush'));
    await flushed;
    expect(order).toEqual(['change', 'flush']);
    expect(await history()).toHaveLength(1);
    await change;
  });

  it('flush never rejects, even when nothing was started', async () => {
    const { p } = make();
    await expect(p.flush()).resolves.toBeUndefined();
  });

  it('stop cancels the history retry, and flush after it still makes the last try', async () => {
    const { p, t } = await ready();
    await mkdir(at(HISTORY_FILE));
    await p.setValues('KX-1', [v('A', 1)]);
    await eventually(() => expect(t.armed.size).toBe(1));
    p.stop();
    expect(t.armed.size).toBe(0);
    await rm(at(HISTORY_FILE), { recursive: true });
    await p.flush();
    expect(await history()).toHaveLength(1);
  });

  it('stop cannot be cut short by a timer that will not clear: it does not throw, the history is stopped, and flush still makes the last try', async () => {
    // The load retry's timer first: stop must get past the throwing clear (it is the one the owner's own code calls).
    await mkdir(at(PROBABILITIES_FILE));
    const failing = { t: fakeTimers() };
    const asked: unknown[] = [];
    const throwing = (h: unknown): void => {
      asked.push(h);
      throw new Error('clear');
    };
    const loadFailed = createOwnerProbabilities({ dir: tmp.dir, log: () => undefined, nowSec: () => 1000, setTimer: failing.t.setTimer, clearTimer: throwing, readRetryMs: 1 });
    made.push(loadFailed);
    loadFailed.start();
    await eventually(() => expect(failing.t.armed.size).toBe(1));
    expect(() => loadFailed.stop()).not.toThrow();
    expect(() => loadFailed.stop()).not.toThrow(); // idempotent
    expect(asked).toHaveLength(1);
    await expect(loadFailed.flush()).resolves.toBeUndefined();
    await rm(at(PROBABILITIES_FILE), { recursive: true });

    // Then the history's: its retry is asked to be cleared, stays stopped even though the clear threw, and the last try is made.
    const t = fakeTimers();
    let armedCount = 0;
    const handles: unknown[] = [];
    const p = createOwnerProbabilities({
      dir: tmp.dir,
      log: () => undefined,
      nowSec: () => 1000,
      setTimer: (fn, ms) => {
        armedCount++;
        return t.setTimer(fn, ms);
      },
      clearTimer: (h) => {
        handles.push(h);
        throw new Error('clear');
      },
      readRetryMs: 1,
    });
    made.push(p);
    p.start();
    await eventually(() => expect(p.state()).toBe('ready'));
    await mkdir(at(HISTORY_FILE));
    await p.setValues('KX-1', [v('A', 1)]);
    await eventually(() => expect(t.armed.size).toBe(1)); // the history's retry
    expect(armedCount).toBe(1);
    expect(() => p.stop()).not.toThrow();
    expect(handles).toEqual([1]); // asked to clear the history's retry, and the throw was absorbed
    await p.flush(); // the last try is refused too (the folder is still there): a stopped history arms no new retry
    expect(armedCount).toBe(1);
    await rm(at(HISTORY_FILE), { recursive: true });
    await p.flush();
    expect(await history()).toHaveLength(1);
  });

  it('flush gives the history its last try while a change is still saving: a probabilities.json write that stalls does not hold the earlier refused lines', async () => {
    const { p, log } = await ready();
    await mkdir(at(HISTORY_FILE));
    await p.setValues('KX-1', [v('A', 1)]);
    await p.setMethod('KX-1', 'shin');
    // Both lines have been refused (a change is answered before its line is tried), so they sit in the history's `waiting`.
    await eventually(() => expect(log).toContain('probabilities history: 2 lines could not be written, they will be tried again'));
    await rm(at(HISTORY_FILE), { recursive: true }); // it works again, but nothing has tried since (the retry timer is not fired)

    let release!: () => void;
    gate.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const change = p.setValues('KX-1', [v('B', 2)]); // its save is held; its history line does not exist yet
      await eventually(() => expect(gate.entered).toBe(true));
      p.stop();
      let flushed = false;
      const flushing = p.flush().then(() => {
        flushed = true;
      });
      // While the save is still held, the two lines the history refused earlier are written.
      await eventually(async () => expect((await history()).map((l) => l.t)).toEqual([1000, 1001]));
      expect(flushed).toBe(false); // the flush still waits for the change
      release();
      await change;
      await flushing;
      // The change's own line follows them, written by the flush's second try.
      expect((await history()).map((l) => l.t)).toEqual([1000, 1001, 1002]);
    } finally {
      release();
    }
  });

  it('flush runs the store and the history side by side: a store flush that stalls does not stop the history writing its lines', async () => {
    const { p, t } = await ready();
    await mkdir(at(HISTORY_FILE));
    await p.setValues('KX-1', [v('A', 1)]);
    await eventually(() => expect(t.armed.size).toBe(1)); // the line was refused
    await rm(at(HISTORY_FILE), { recursive: true });
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(ProbabilitiesStore.prototype, 'flush').mockReturnValue(stalled);
    try {
      let flushed = false;
      const flushing = p.flush().then(() => {
        flushed = true;
      });
      await eventually(async () => expect((await history()).map((l) => l.t)).toEqual([1000]));
      expect(flushed).toBe(false); // the flush still waits for the store as well
      release();
      await flushing;
      expect(flushed).toBe(true);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('flush does not reject when the store fails to flush, and the history still flushes its pending lines', async () => {
    const { p, t } = await ready();
    await mkdir(at(HISTORY_FILE));
    await p.setValues('KX-1', [v('A', 1)]);
    await eventually(() => expect(t.armed.size).toBe(1)); // the line was refused
    await rm(at(HISTORY_FILE), { recursive: true });
    const spy = vi.spyOn(ProbabilitiesStore.prototype, 'flush').mockRejectedValue(new Error('store'));
    try {
      await expect(p.flush()).resolves.toBeUndefined();
      expect((await history()).map((l) => l.t)).toEqual([1000]);
    } finally {
      spy.mockRestore();
    }
  });

  it('flush gives the history a last try behind the changes beside the store flush: a store flush that stalls does not hold the line a change queued while the flush waited', async () => {
    const t = fakeTimers();
    const log: string[] = [];
    let now = 1000;
    const p = createOwnerProbabilities({
      dir: tmp.dir,
      log: (l) => {
        log.push(l);
        // The history refused the change's line (a folder is in the way); the folder is gone before the history's next try.
        if (l.includes('could not be written')) rmSync(at(HISTORY_FILE), { recursive: true, force: true });
      },
      nowSec: () => now++,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      readRetryMs: 1,
    });
    made.push(p);
    p.start();
    await eventually(() => expect(p.state()).toBe('ready'));
    await mkdir(at(HISTORY_FILE));
    let release!: () => void;
    gate.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseStore!: () => void;
    const stalled = new Promise<void>((resolve) => {
      releaseStore = resolve;
    });
    const spy = vi.spyOn(ProbabilitiesStore.prototype, 'flush').mockReturnValue(stalled);
    try {
      const change = p.setValues('KX-1', [v('A', 1)]); // its save is held; its history line does not exist yet
      await eventually(() => expect(gate.entered).toBe(true));
      let flushed = false;
      const flushing = p.flush().then(() => {
        flushed = true;
      });
      release();
      await change; // its line is refused, and only a try made after that can write it (the retry timer is not fired)
      await eventually(async () => expect((await history()).map((l) => l.t)).toEqual([1000]));
      expect(log).toContain('probabilities history: 1 line could not be written, they will be tried again');
      expect(flushed).toBe(false); // the flush still waits for the store
      releaseStore();
      await flushing;
    } finally {
      release();
      releaseStore();
      spy.mockRestore();
    }
  });

  it.each([
    ['the first', 0],
    ['the second', 1],
  ])('flush does not reject when the %s of its two last tries of the history fails', async (_which, failing) => {
    const { p } = await ready();
    const real = hist.last!.flush.bind(hist.last);
    let calls = 0;
    const spy = vi.spyOn(hist.last!, 'flush').mockImplementation(() => (calls++ === failing ? Promise.reject(new Error('history')) : real()));
    try {
      await expect(p.flush()).resolves.toBeUndefined();
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('logs fixed phrases with counts, never an event, a market or a value', async () => {
    await mkdir(at(HISTORY_FILE));
    const { p, log } = await ready();
    await p.setValues('SECRETEVENT', [v('SECRETMARKET', 777)]);
    await p.setMethod('SECRETEVENT', 'shin');
    await expect(p.setValues('SECRETEVENT', [v('SECRETMARKET', 5000)])).rejects.toThrow();
    expect(log.length).toBeGreaterThan(0);
    for (const line of log) expect(line).not.toMatch(/SECRET|777/);
  });

  it('the time of a history line is whole seconds, the same for every line of one change', async () => {
    const p = createOwnerProbabilities({ dir: tmp.dir, log: () => undefined, nowSec: () => 1000.7, setTimer: () => 0, clearTimer: () => undefined, readRetryMs: 1 });
    made.push(p);
    p.start();
    await eventually(() => expect(p.state()).toBe('ready'));
    await p.setValues('KX-1', [v('A', 1), v('B', 2)]);
    await p.setMethod('KX-1', 'shin');
    await p.flush();
    expect((await history()).map((l) => l.t)).toEqual([1000, 1000, 1000]);
  });

  it('a logger that throws stops nothing', async () => {
    const p = createOwnerProbabilities({
      dir: tmp.dir,
      log: () => {
        throw new Error('logger');
      },
      nowSec: () => 1000,
      setTimer: () => 0,
      clearTimer: () => undefined,
      readRetryMs: 1,
    });
    made.push(p);
    p.start();
    await eventually(() => expect(p.state()).toBe('ready'));
    await p.setValues('KX-1', [v('A', 1)]);
    expect(p.get('KX-1').values.get('A')).toBe(1);
  });

  it('the listeners are told after memory holds the change', async () => {
    const { p } = await ready();
    const seen: Array<number | undefined> = [];
    p.onChange((e) => {
      if (e !== null) seen.push(p.get(e).values.get('A'));
    });
    await p.setValues('KX-1', [v('A', 7)]);
    expect(seen).toEqual([7]);
  });

  it('a flush asked for right after a change is behind it', async () => {
    const { p } = await ready();
    const change = p.setValues('KX-1', [v('A', 1)]);
    await p.flush();
    expect(await history()).toHaveLength(1);
    await change;
  });

  it('a listener that throws does not stop the change or the other listeners', async () => {
    const { p, told, log } = await ready();
    p.onChange(() => {
      throw new Error('boom');
    });
    await p.setValues('KX-1', [v('A', 1)]);
    expect(told).toEqual(['KX-1']);
    expect(log).toContain('probabilities: a listener failed');
  });

  it('a listener that was removed hears nothing more', async () => {
    const { p } = await ready();
    const heard: Array<string | null> = [];
    const off = p.onChange((e) => heard.push(e));
    await p.setMethod('KX-1', 'shin');
    off();
    await p.setMethod('KX-1', 'power');
    expect(heard).toEqual(['KX-1']);
  });
});
