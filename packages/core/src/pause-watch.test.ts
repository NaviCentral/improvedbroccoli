import { describe, expect, it, vi } from 'vitest';
import type { PauseStatus } from '@improvedbroccoli/protocol';
import type { ExchangeStatus } from './kalshi/client';
import { createPauseWatch, FAILS_TO_UNKNOWN, PAUSE_READ_EVERY_MS, type PauseWatch } from './pause-watch';

const CANT_READ = "pause watch: Kalshi's status can't be read; the marker shows nothing";

function status(exchangeActive: boolean, tradingActive: boolean): ExchangeStatus {
  return { exchangeActive, tradingActive, shards: [] };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** An answer handed in with a fresh sequence, as the gateway does at an order. */
function see(watch: PauseWatch, s: ExchangeStatus | undefined): void {
  watch.observe(s, watch.begin());
}

/** A one-shot timer the test fires by hand. */
function manualTimers() {
  let next = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const delays: number[] = [];
  return {
    delays,
    pending,
    setTimer: (fn: () => void, ms: number): unknown => {
      const id = next++;
      pending.set(id, { fn, ms });
      delays.push(ms);
      return id;
    },
    clearTimer: (t: unknown): void => {
      pending.delete(t as number);
    },
    fire(): void {
      const entries = [...pending.entries()];
      expect(entries.length).toBeGreaterThan(0);
      const [id, t] = entries[0]!;
      pending.delete(id);
      t.fn();
    },
  };
}

function setup(read: () => Promise<ExchangeStatus>, tell?: (s: PauseStatus) => void) {
  const told: PauseStatus[] = [];
  const timers = manualTimers();
  const logs: string[] = [];
  const watch = createPauseWatch({
    read,
    tell: (s) => {
      told.push(s);
      tell?.(s);
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: (l) => logs.push(l),
  });
  return { watch, told, timers, logs };
}

const unusedRead = (): Promise<ExchangeStatus> => Promise.reject(new Error('unused'));

describe('the mapping', () => {
  const cases: [string, unknown, PauseStatus][] = [
    ['undefined', undefined, 'unknown'],
    ['null', null, 'unknown'],
    ['a string', 'active', 'unknown'],
    ['a number', 1, 'unknown'],
    ['both active', status(true, true), 'none'],
    ['exchange paused', status(false, true), 'exchange'],
    ['exchange and trading paused', status(false, false), 'exchange'],
    ['trading paused', status(true, false), 'trading'],
    ['exchangeActive not exactly true', { exchangeActive: 1, tradingActive: true, shards: [] }, 'exchange'],
    ['exchangeActive missing', { tradingActive: true, shards: [] }, 'exchange'],
    ['tradingActive not exactly true', { exchangeActive: true, tradingActive: 'true', shards: [] }, 'trading'],
    ['tradingActive missing', { exchangeActive: true, shards: [] }, 'trading'],
    ['an empty object', {}, 'exchange'],
    [
      'a shard paused (the gateway judges shards)',
      { exchangeActive: true, tradingActive: true, shards: [{ index: 0, exchangeActive: false, tradingActive: false }] },
      'none',
    ],
  ];
  for (const [name, input, expected] of cases) {
    it(`${name} means ${expected}`, () => {
      const { watch, told } = setup(unusedRead);
      watch.observe(input as ExchangeStatus | undefined, watch.begin());
      expect(told).toEqual([expected]);
    });
  }
});

describe('tells', () => {
  it('tells the first status, then only changes', () => {
    const { watch, told } = setup(unusedRead);
    see(watch, status(true, true));
    see(watch, status(true, true));
    see(watch, status(true, false));
    see(watch, status(true, false));
    see(watch, status(false, false));
    see(watch, status(false, true));
    see(watch, status(true, true));
    expect(told).toEqual(['none', 'trading', 'exchange', 'none']);
  });

  it('tells unknown the first time when the first read failed, and says nothing in the log', () => {
    const { watch, told, logs } = setup(unusedRead);
    see(watch, undefined);
    see(watch, undefined);
    expect(told).toEqual(['unknown']);
    expect(logs).toEqual([]);
  });

  it('a throwing tell harms nothing: the watch goes on and tells the next change', () => {
    let calls = 0;
    const { watch, told, logs } = setup(unusedRead, () => {
      calls += 1;
      if (calls === 1) throw new Error('listener broke');
    });
    expect(() => see(watch, status(true, true))).not.toThrow();
    see(watch, status(true, false));
    expect(told).toEqual(['none', 'trading']);
    expect(logs).toEqual(['pause watch: the listener failed']);
  });
});

describe('a tell that throws is not remembered', () => {
  it('is tried again at the next answer that means the same', () => {
    let calls = 0;
    const { watch, told, logs } = setup(unusedRead, () => {
      calls += 1;
      if (calls === 1) throw new Error('listener broke');
    });
    see(watch, status(true, true)); // the tell throws
    see(watch, status(true, true)); // same meaning: tried again, and it succeeds
    see(watch, status(true, true)); // now remembered: nothing more
    expect(told).toEqual(['none', 'none']);
    expect(logs).toEqual(['pause watch: the listener failed']);
  });

  it('a different answer after the failed tell tells that one instead', () => {
    let calls = 0;
    const { watch, told } = setup(unusedRead, () => {
      calls += 1;
      if (calls === 1) throw new Error('listener broke');
    });
    see(watch, status(true, true)); // throws
    see(watch, status(false, true));
    see(watch, status(false, true));
    expect(told).toEqual(['none', 'exchange']);
  });

  it('a failed tell of a change back to what the listener already holds is not retried', () => {
    const { watch, told } = setup(unusedRead, (s) => {
      if (s === 'trading') throw new Error('listener broke');
    });
    see(watch, status(true, true)); // none, told
    see(watch, status(true, false)); // trading: throws, not remembered
    see(watch, status(true, true)); // none again: the listener still holds none, so nothing to tell
    expect(told).toEqual(['none', 'trading']);
  });

  it('a failed tell of unknown is retried at the next failed read, and the log line is said once the tell returns', () => {
    let throwOnUnknown = true;
    const { watch, told, logs } = setup(unusedRead, (s) => {
      if (s === 'unknown' && throwOnUnknown) throw new Error('listener broke');
    });
    see(watch, status(true, true));
    for (let i = 0; i < FAILS_TO_UNKNOWN; i++) see(watch, undefined); // the third tell throws
    expect(told).toEqual(['none', 'unknown']);
    expect(logs).toEqual(['pause watch: the listener failed']);
    throwOnUnknown = false;
    see(watch, undefined); // retried
    expect(told).toEqual(['none', 'unknown', 'unknown']);
    expect(logs).toEqual(['pause watch: the listener failed', CANT_READ]);
    see(watch, undefined);
    expect(told).toEqual(['none', 'unknown', 'unknown']);
  });
});

describe('the sequence', () => {
  it('begin gives increasing integers, and the watch own reads take theirs from the same count', async () => {
    const { watch } = setup(async () => status(true, true));
    expect(watch.begin()).toBe(0);
    watch.start(); // its read takes 1
    await flush();
    expect(watch.begin()).toBe(2);
    watch.stop();
  });

  it('ignores an answer older than one already applied', () => {
    const { watch, told } = setup(unusedRead);
    const older = watch.begin();
    const newer = watch.begin();
    watch.observe(status(true, false), newer);
    watch.observe(status(true, true), older); // slow read, arrives late
    expect(told).toEqual(['trading']);
    // and it does not disturb what comes next
    watch.observe(status(true, true), watch.begin());
    expect(told).toEqual(['trading', 'none']);
  });

  it('ignores a late failed read too, so it does not count in the streak', () => {
    const { watch, told } = setup(unusedRead);
    const stale = [watch.begin(), watch.begin(), watch.begin()];
    watch.observe(status(true, false), watch.begin());
    for (const s of stale) watch.observe(undefined, s);
    expect(told).toEqual(['trading']);
    // two real failures still keep the pause: the stale ones were not counted
    see(watch, undefined);
    see(watch, undefined);
    expect(told).toEqual(['trading']);
  });

  it('ignores an answer with the same sequence as one applied', () => {
    const { watch, told } = setup(unusedRead);
    const seq = watch.begin();
    watch.observe(status(true, true), seq);
    watch.observe(status(true, false), seq);
    expect(told).toEqual(['none']);
  });

  it('ignores a sequence that is not a safe integer, and it does not move the applied one', () => {
    const { watch, told } = setup(unusedRead);
    const bad: number[] = [NaN, Infinity, -Infinity, 1.5, 2 ** 53, -1, -5];
    for (const seq of bad) watch.observe(status(true, false), seq);
    watch.observe(status(true, false), '3' as unknown as number);
    watch.observe(status(true, false), undefined as unknown as number);
    expect(told).toEqual([]);
    // a huge but unsafe sequence did not block later reads
    watch.observe(status(true, true), watch.begin());
    expect(told).toEqual(['none']);
  });

  it('the watch own read answering after a newer answer from the gateway is ignored', async () => {
    let resolve!: (s: ExchangeStatus) => void;
    const read = vi.fn(() => new Promise<ExchangeStatus>((res) => (resolve = res)));
    const { watch, told } = setup(read);
    watch.start(); // its read begins first (sequence 0)
    see(watch, status(true, false)); // the gateway's read begins later and answers first
    resolve(status(true, true)); // the own read answers late with an older view
    await flush();
    expect(told).toEqual(['trading']);
    watch.stop();
  });

  it('the gateway read answering after the watch own newer read is ignored', async () => {
    const { watch, told } = setup(async () => status(true, true));
    const gateway = watch.begin(); // begins first, answers last
    watch.start();
    await flush();
    expect(told).toEqual(['none']);
    watch.observe(status(true, false), gateway);
    expect(told).toEqual(['none']);
    watch.stop();
  });
});

describe('failed reads', () => {
  it('tells unknown at once when nothing is known yet', () => {
    const { watch, told } = setup(unusedRead);
    see(watch, undefined);
    expect(told).toEqual(['unknown']);
  });

  it('FAILS_TO_UNKNOWN is 3', () => {
    expect(FAILS_TO_UNKNOWN).toBe(3);
  });

  for (const [name, known] of [
    ['none', status(true, true)],
    ['trading', status(true, false)],
    ['exchange', status(false, true)],
  ] as const) {
    it(`keeps a known pause (${name}) through 1 and 2 failures, and the 3rd tells unknown, with the log line`, () => {
      const { watch, told, logs } = setup(unusedRead);
      see(watch, known);
      const first = told.slice();
      expect(first).toHaveLength(1);
      see(watch, undefined);
      expect(told).toEqual(first);
      see(watch, undefined);
      expect(told).toEqual(first);
      expect(logs).toEqual([]);
      see(watch, undefined);
      expect(told).toEqual([...first, 'unknown']);
      expect(logs).toEqual([CANT_READ]);
    });
  }

  it('counts a malformed status as a failed read', () => {
    const { watch, told } = setup(unusedRead);
    see(watch, status(true, false));
    watch.observe('active' as unknown as ExchangeStatus, watch.begin());
    watch.observe(null as unknown as ExchangeStatus, watch.begin());
    expect(told).toEqual(['trading']);
    watch.observe(1 as unknown as ExchangeStatus, watch.begin());
    expect(told).toEqual(['trading', 'unknown']);
  });

  it('a good read resets the streak', () => {
    const { watch, told, logs } = setup(unusedRead);
    see(watch, status(true, false));
    see(watch, undefined);
    see(watch, undefined);
    see(watch, status(true, false)); // good, the same pause: resets
    see(watch, undefined);
    see(watch, undefined);
    expect(told).toEqual(['trading']);
    expect(logs).toEqual([]);
    see(watch, undefined); // the third in a row since the good read
    expect(told).toEqual(['trading', 'unknown']);
    expect(logs).toEqual([CANT_READ]);
  });

  it('a good read after failures that shows a different pause tells it at once', () => {
    const { watch, told } = setup(unusedRead);
    see(watch, status(true, false));
    see(watch, undefined);
    see(watch, undefined);
    see(watch, status(true, true));
    expect(told).toEqual(['trading', 'none']);
  });

  it('more failures after unknown tell nothing more, and a good read recovers', () => {
    const { watch, told, logs } = setup(unusedRead);
    see(watch, status(true, true));
    for (let i = 0; i < 6; i++) see(watch, undefined);
    expect(told).toEqual(['none', 'unknown']);
    expect(logs).toEqual([CANT_READ]);
    see(watch, status(true, true));
    expect(told).toEqual(['none', 'unknown', 'none']);
  });

  it('says the log line once per known-to-unknown, not at the first unknown or on repeats', () => {
    const { watch, logs } = setup(unusedRead);
    see(watch, undefined); // unknown from the start: no line
    see(watch, undefined);
    see(watch, status(true, true));
    for (let i = 0; i < 3; i++) see(watch, undefined); // known to unknown: line
    for (let i = 0; i < 3; i++) see(watch, undefined); // repeats: none
    expect(logs).toEqual([CANT_READ]);
    see(watch, status(true, false));
    for (let i = 0; i < 3; i++) see(watch, undefined); // again
    expect(logs).toEqual([CANT_READ, CANT_READ]);
  });

  it('the watch own failed reads follow the same rule', async () => {
    let n = 0;
    const read = (): Promise<ExchangeStatus> => {
      n += 1;
      if (n === 1) return Promise.resolve(status(true, false));
      return Promise.reject(new Error('network'));
    };
    const { watch, told, timers, logs } = setup(read);
    watch.start();
    await flush();
    expect(told).toEqual(['trading']);
    timers.fire();
    await flush();
    timers.fire();
    await flush();
    expect(told).toEqual(['trading']);
    timers.fire();
    await flush();
    expect(told).toEqual(['trading', 'unknown']);
    expect(logs).toEqual([CANT_READ]);
    watch.stop();
  });
});

describe('the timer', () => {
  it('reads at once, then every PAUSE_READ_EVERY_MS', async () => {
    expect(PAUSE_READ_EVERY_MS).toBe(60_000);
    const read = vi.fn(async () => status(true, true));
    const { watch, told, timers } = setup(read);
    watch.start();
    expect(read).toHaveBeenCalledTimes(1);
    await flush();
    expect(told).toEqual(['none']);
    expect(timers.delays).toEqual([60_000]);
    timers.fire();
    expect(read).toHaveBeenCalledTimes(2);
    await flush();
    timers.fire();
    expect(read).toHaveBeenCalledTimes(3);
    expect(timers.delays).toEqual([60_000, 60_000, 60_000]);
    watch.stop();
  });

  it('uses everyMs when given', () => {
    const timers = manualTimers();
    const watch = createPauseWatch({ read: async () => status(true, true), tell: () => {}, everyMs: 5_000, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    watch.start();
    expect(timers.delays).toEqual([5_000]);
    watch.stop();
  });

  it('tells a change the timer finds', async () => {
    let current = status(true, true);
    const { watch, told, timers } = setup(async () => current);
    watch.start();
    await flush();
    current = status(true, false);
    timers.fire();
    await flush();
    current = status(true, false);
    timers.fire();
    await flush();
    current = status(true, true);
    timers.fire();
    await flush();
    expect(told).toEqual(['none', 'trading', 'none']);
    watch.stop();
  });

  it('skips a tick while a read is out', async () => {
    const resolvers: ((s: ExchangeStatus) => void)[] = [];
    const read = vi.fn(() => new Promise<ExchangeStatus>((res) => resolvers.push(res)));
    const { watch, told, timers } = setup(read);
    watch.start();
    expect(read).toHaveBeenCalledTimes(1);
    timers.fire();
    timers.fire();
    expect(read).toHaveBeenCalledTimes(1);
    resolvers[0]!(status(true, true));
    await flush();
    expect(told).toEqual(['none']);
    timers.fire();
    expect(read).toHaveBeenCalledTimes(2);
    resolvers[1]!(status(false, true));
    await flush();
    expect(told).toEqual(['none', 'exchange']);
    watch.stop();
  });

  it('a read that rejects tells unknown at once when nothing is known, and the next read recovers', async () => {
    const reads: (() => Promise<ExchangeStatus>)[] = [
      () => Promise.reject(new Error('network')),
      async () => status(true, true),
    ];
    const { watch, told, timers, logs } = setup(() => reads.shift()!());
    watch.start();
    await flush();
    expect(told).toEqual(['unknown']);
    expect(logs).toEqual([]);
    timers.fire();
    await flush();
    expect(told).toEqual(['unknown', 'none']);
    watch.stop();
  });

  it('a read that throws at once tells unknown when nothing is known, and the timer goes on', async () => {
    let n = 0;
    const read = (): Promise<ExchangeStatus> => {
      n += 1;
      if (n === 1) throw new Error('sync');
      return Promise.resolve(status(true, true));
    };
    const { watch, told, timers } = setup(read);
    watch.start();
    await flush();
    expect(told).toEqual(['unknown']);
    timers.fire();
    await flush();
    expect(told).toEqual(['unknown', 'none']);
    watch.stop();
  });
});

describe('observe from outside', () => {
  it('mixes with the timer: the latest status wins and a repeat tells nothing', async () => {
    let current = status(true, true);
    const { watch, told, timers } = setup(async () => current);
    watch.start();
    await flush();
    expect(told).toEqual(['none']);
    // the gateway reads a trading pause at an order
    see(watch, status(true, false));
    expect(told).toEqual(['none', 'trading']);
    // the timer's own (newer) read still sees none: it changes back
    timers.fire();
    await flush();
    expect(told).toEqual(['none', 'trading', 'none']);
    // the gateway's read failed: the known pause stands through one failure
    see(watch, undefined);
    expect(told).toEqual(['none', 'trading', 'none']);
    // the timer finds the same thing the gateway saw: no repeat
    current = status(false, true);
    see(watch, status(false, true));
    timers.fire();
    await flush();
    expect(told).toEqual(['none', 'trading', 'none', 'exchange']);
    watch.stop();
  });

  it('works before start', () => {
    const { watch, told, timers } = setup(async () => status(true, true));
    see(watch, status(true, false));
    expect(told).toEqual(['trading']);
    expect(timers.pending.size).toBe(0);
  });
});

describe('stop', () => {
  it('stops the reads and clears the timer', async () => {
    const read = vi.fn(async () => status(true, true));
    const { watch, timers } = setup(read);
    watch.start();
    await flush();
    expect(timers.pending.size).toBe(1);
    watch.stop();
    expect(timers.pending.size).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('ignores a read that answers late, and an observe after it', async () => {
    let resolve!: (s: ExchangeStatus) => void;
    const read = vi.fn(() => new Promise<ExchangeStatus>((res) => (resolve = res)));
    const { watch, told } = setup(read);
    watch.start();
    watch.stop();
    resolve(status(true, true));
    await flush();
    see(watch, status(false, false));
    expect(told).toEqual([]);
  });

  it('ignores a read that fails late', async () => {
    let reject!: (e: Error) => void;
    const read = vi.fn(() => new Promise<ExchangeStatus>((_, rej) => (reject = rej)));
    const { watch, told } = setup(read);
    watch.start();
    watch.stop();
    reject(new Error('late'));
    await flush();
    expect(told).toEqual([]);
  });

  it('is idempotent, and safe before start', () => {
    const { watch } = setup(async () => status(true, true));
    expect(() => {
      watch.stop();
      watch.stop();
    }).not.toThrow();
  });

  it('a tick that fires after stop reads nothing', async () => {
    const read = vi.fn(async () => status(true, true));
    const timers = manualTimers();
    const watch = createPauseWatch({ read, tell: () => {}, setTimer: timers.setTimer, clearTimer: () => {} });
    watch.start();
    await flush();
    const tick = [...timers.pending.values()][0]!.fn;
    watch.stop();
    tick();
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('start twice', () => {
  it('reads once at once and keeps one timer', async () => {
    const read = vi.fn(async () => status(true, true));
    const { watch, timers } = setup(read);
    watch.start();
    watch.start();
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(timers.pending.size).toBe(1);
    expect(timers.delays).toEqual([60_000]);
    watch.stop();
  });
});

describe('a log or a status that breaks', () => {
  it('a status that cannot be taken is logged, and the watch goes on', () => {
    const { watch, told, logs } = setup(unusedRead);
    const broken = {
      get exchangeActive(): boolean {
        throw new Error('getter');
      },
    } as unknown as ExchangeStatus;
    expect(() => watch.observe(broken, watch.begin())).not.toThrow();
    expect(told).toEqual([]);
    expect(logs).toEqual(['pause watch: a status could not be taken']);
    see(watch, status(true, true));
    expect(told).toEqual(['none']);
  });

  it('a log that throws is not caught by the watch, so it harms nothing: not a failing tell, not a broken status', () => {
    const told: PauseStatus[] = [];
    let failTell = true;
    const watch = createPauseWatch({
      read: unusedRead,
      tell: (s) => {
        if (failTell) throw new Error('listener broke');
        told.push(s);
      },
      log: () => {
        throw new Error('log broke');
      },
    });
    expect(() => watch.observe(status(true, true), watch.begin())).not.toThrow();
    const broken = {
      get exchangeActive(): boolean {
        throw new Error('getter');
      },
    } as unknown as ExchangeStatus;
    expect(() => watch.observe(broken, watch.begin())).not.toThrow();
    failTell = false;
    watch.observe(status(true, true), watch.begin());
    expect(told).toEqual(['none']);
  });
});

describe('restart and a second stop', () => {
  it('a start after a stop takes statuses from outside again', () => {
    const { watch, told } = setup(async () => status(true, true));
    watch.start();
    watch.stop();
    see(watch, status(true, false));
    expect(told).toEqual([]);
    watch.start();
    see(watch, status(true, false));
    expect(told).toEqual(['trading']);
    watch.stop();
  });

  it('a start after a stop with a read still out reads at once', () => {
    const read = vi.fn(() => new Promise<ExchangeStatus>(() => {}));
    const { watch } = setup(read);
    watch.start();
    expect(read).toHaveBeenCalledTimes(1);
    watch.stop();
    watch.start();
    expect(read).toHaveBeenCalledTimes(2);
    watch.stop();
  });

  it('a second stop does not clear the timer again', async () => {
    const timers = manualTimers();
    const cleared: unknown[] = [];
    const watch = createPauseWatch({
      read: async () => status(true, true),
      tell: () => {},
      setTimer: timers.setTimer,
      clearTimer: (t) => {
        cleared.push(t);
        timers.clearTimer(t);
      },
    });
    watch.start();
    await flush();
    watch.stop();
    watch.stop();
    expect(cleared).toHaveLength(1);
  });

  it('a tick that fires after stop schedules no new timer', async () => {
    const { watch, timers } = setup(async () => status(true, true));
    watch.start();
    await flush();
    const tick = [...timers.pending.values()][0]!.fn;
    watch.stop();
    expect(timers.pending.size).toBe(0);
    tick();
    await flush();
    expect(timers.pending.size).toBe(0);
    expect(timers.delays).toEqual([60_000]);
  });
});

describe('default timers', () => {
  it('unreferences the timer it sets, so it never keeps the process alive', () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => ({ unref })) as unknown as typeof setTimeout);
    try {
      const watch = createPauseWatch({ read: async () => status(true, true), tell: () => {} });
      watch.start();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalledTimes(1);
      watch.stop();
    } finally {
      spy.mockRestore();
    }
  });

  it('uses unreferenced setTimeout and reads on the real clock', async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async () => status(true, true));
      const told: PauseStatus[] = [];
      const watch = createPauseWatch({ read, tell: (s) => told.push(s), everyMs: 1_000 });
      watch.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(read).toHaveBeenCalledTimes(4);
      watch.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read).toHaveBeenCalledTimes(4);
      expect(told).toEqual(['none']);
    } finally {
      vi.useRealTimers();
    }
  });
});
