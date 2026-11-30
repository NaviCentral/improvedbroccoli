import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BACKUP_EVERY_MS, DEFAULT_BACKUP_FIRST_DELAY_MS, LedgerBackups, type LedgerBackupsOptions } from './ledger-backup';
import type { DailyBackupResult } from './types';

// The daily backup schedule against a fake ledger and fake timers: everything here is synthetic.

const HOUR = 3_600_000;
const FIRST = 120_000;
const MADE = 'ledger: the daily backup is made';
const MADE_KEPT = 'ledger: the daily backup is made; older backups were kept, since the ledger may lack some of their rows';
const FAILED = 'ledger: the daily backup could not be made; trying again next hour';
const PATH_MARK = 'C:\\Users\\someone\\improvedbroccoli\\ledger-backup-2026-11-17.db';

class FakeLedger {
  ready = true;
  /** What the next call answers: a result, or an error (or anything else) to reject with. */
  answer: DailyBackupResult | { reject: unknown } = 'made';
  /** When set, a call waits for it before answering. */
  hold?: Promise<void>;
  backUpDaily = vi.fn(async (_nowMs: number): Promise<DailyBackupResult> => {
    if (this.hold) await this.hold;
    if (typeof this.answer === 'object') throw this.answer.reject;
    return this.answer;
  });
  isReady = vi.fn(() => this.ready);
}

let ledger: FakeLedger;
let lines: string[];
let clock: number;

function make(over: Partial<LedgerBackupsOptions> = {}): LedgerBackups {
  return new LedgerBackups({ ledger, log: (l) => lines.push(l), now: () => clock, ...over });
}

function holdLedger(): () => void {
  let release!: () => void;
  ledger.hold = new Promise<void>((res) => (release = res));
  return release;
}

beforeEach(() => {
  vi.useFakeTimers();
  ledger = new FakeLedger();
  lines = [];
  clock = 1_700_000_000_000;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('LedgerBackups schedule', () => {
  it('has the documented defaults', () => {
    expect(DEFAULT_BACKUP_FIRST_DELAY_MS).toBe(FIRST);
    expect(DEFAULT_BACKUP_EVERY_MS).toBe(HOUR);
  });

  it('checks nothing before the first delay, once at it, then every hour', async () => {
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST - 1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(3);
    b.stop();
  });

  it('does nothing before start', async () => {
    make();
    await vi.advanceTimersByTimeAsync(FIRST + 2 * HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    expect(lines).toEqual([]);
  });

  it('honours a custom first delay and a custom interval', async () => {
    const b = make({ firstDelayMs: 1_000, everyMs: 5_000 });
    b.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(3);
    b.stop();
  });

  it('asks once per check, with the value now() gave', async () => {
    const times = [1_000, 2_000, 3_000];
    let i = 0;
    const b = make({ now: () => times[i++] ?? 0, firstDelayMs: 10, everyMs: 10 });
    b.start();
    await vi.advanceTimersByTimeAsync(30);
    expect(ledger.backUpDaily.mock.calls).toEqual([[1_000], [2_000], [3_000]]);
    b.stop();
  });

  it("uses the system clock when no now() is given", async () => {
    vi.setSystemTime(1_765_000_000_123);
    const b = new LedgerBackups({ ledger, log: (l) => lines.push(l) });
    await b.runNow();
    expect(ledger.backUpDaily).toHaveBeenCalledWith(1_765_000_000_123);
  });

  it('runNow asks with the current now() value', async () => {
    clock = 42;
    const b = make();
    await b.runNow();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(ledger.backUpDaily).toHaveBeenCalledWith(42);
  });

  it('start twice sets one schedule, not two', async () => {
    const b = make();
    b.start();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    b.start(); // again after the interval is running
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(4);
    b.stop();
  });
});

describe('LedgerBackups lines', () => {
  it('says the fixed line when a backup is made', async () => {
    ledger.answer = 'made';
    await make().runNow();
    expect(lines).toEqual([MADE]);
  });

  it("says exactly the kept line, once, and not the made line, when the store answers 'made-kept'", async () => {
    ledger.answer = 'made-kept';
    await make().runNow();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([MADE_KEPT]);
    expect(lines).not.toContain(MADE);
    expect(lines).not.toContain(FAILED);
  });

  it("says the kept line again at each due check, and the made line once the answer is 'made'", async () => {
    ledger.answer = 'made-kept';
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(lines).toEqual([MADE_KEPT]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([MADE_KEPT, MADE_KEPT]);
    ledger.answer = 'made';
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(lines).toEqual([MADE_KEPT, MADE_KEPT, MADE]);
    b.stop();
  });

  it("says nothing more when a check after 'made-kept' answers 'not-due'", async () => {
    ledger.answer = 'made-kept';
    const b = make();
    await b.runNow();
    ledger.answer = 'not-due';
    await b.runNow();
    expect(lines).toEqual([MADE_KEPT]);
  });

  it("says nothing when a check in flight at stop answers 'made-kept'", async () => {
    ledger.answer = 'made-kept';
    const release = holdLedger();
    const b = make();
    const p = b.runNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    b.stop();
    release();
    await p;
    expect(lines).toEqual([]);
  });

  it('never puts a path, a file name or error text in the kept line', async () => {
    ledger.answer = 'made-kept';
    await make().runNow();
    expect(lines).toEqual([MADE_KEPT]);
    for (const l of lines) {
      expect(l).not.toContain('C:\\');
      expect(l).not.toContain('EBUSY');
      expect(l).not.toContain('.db');
      expect(l).not.toContain('Error');
      expect(l).not.toContain('made-kept');
    }
  });

  it("never lets a throwing log escape for 'made-kept'", async () => {
    ledger.answer = 'made-kept';
    const log = vi.fn(() => {
      throw new Error('the log is broken');
    });
    await expect(make({ log }).runNow()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('says nothing when no backup is due', async () => {
    ledger.answer = 'not-due';
    await make().runNow();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
  });

  it.each([
    ['the ledger could not write', new Error('the ledger could not write')],
    ['the ledger is unavailable', new Error('the ledger is unavailable')],
    ['the ledger did not answer', new Error('the ledger did not answer')],
    ['some other error', new Error('boom')],
    ['a string', 'the ledger could not write'],
    ['undefined', undefined],
    ['an object', { code: 'EBUSY' }],
    ['the not-ready text as a non-Error', 'the ledger is not ready'],
  ])('says the fixed failure line when the backup rejects with %s', async (_name, reason) => {
    ledger.answer = { reject: reason };
    await expect(make().runNow()).resolves.toBeUndefined();
    expect(lines).toEqual([FAILED]);
  });

  it('says nothing when the ledger is not ready (the rejection)', async () => {
    ledger.answer = { reject: new Error('the ledger is not ready') };
    await expect(make().runNow()).resolves.toBeUndefined();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
  });

  it('tries again the next hour after a failure', async () => {
    ledger.answer = { reject: new Error('the ledger could not write') };
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(lines).toEqual([FAILED]);
    ledger.answer = 'made';
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([FAILED, MADE]);
    b.stop();
  });

  it('never puts an error message, path or file name in a line', async () => {
    ledger.answer = { reject: new Error(`EBUSY: resource busy or locked, open '${PATH_MARK}'`) };
    await make().runNow();
    ledger.answer = { reject: PATH_MARK };
    await make().runNow();
    ledger.answer = 'made';
    await make().runNow();
    expect(lines).toEqual([FAILED, FAILED, MADE]);
    for (const l of lines) {
      expect(l).not.toContain('C:\\');
      expect(l).not.toContain('EBUSY');
      expect(l).not.toContain('.db');
    }
  });
});

describe('LedgerBackups readiness and throwing collaborators', () => {
  it('asks nothing and says nothing while the ledger is not ready', async () => {
    ledger.ready = false;
    await make().runNow();
    expect(ledger.isReady).toHaveBeenCalled();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    expect(lines).toEqual([]);
  });

  it('checks again at the next hour once the ledger is ready', async () => {
    ledger.ready = false;
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    ledger.ready = true;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([MADE]);
    b.stop();
  });

  it('asks nothing, says nothing and still resolves when isReady throws', async () => {
    ledger.isReady.mockImplementation(() => {
      throw new Error(PATH_MARK);
    });
    await expect(make().runNow()).resolves.toBeUndefined();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    expect(lines).toEqual([]);
  });

  it('asks nothing, says nothing and still resolves when now() throws', async () => {
    const b = make({
      now: () => {
        throw new Error(PATH_MARK);
      },
    });
    await expect(b.runNow()).resolves.toBeUndefined();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    expect(lines).toEqual([]);
  });

  it('keeps its schedule after a throwing isReady', async () => {
    let throwing = true;
    ledger.isReady.mockImplementation(() => {
      if (throwing) throw new Error('no');
      return true;
    });
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    throwing = false;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    b.stop();
  });

  it('never lets a throwing log escape, for a made backup or a failed one', async () => {
    const log = vi.fn(() => {
      throw new Error('the log is broken');
    });
    ledger.answer = 'made';
    await expect(make({ log }).runNow()).resolves.toBeUndefined();
    ledger.answer = { reject: new Error('the ledger could not write') };
    await expect(make({ log }).runNow()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('keeps its schedule after a throwing log, with no unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const b = make({ log: () => { throw new Error('the log is broken'); } });
      b.start();
      await vi.advanceTimersByTimeAsync(FIRST + HOUR);
      expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
      b.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('runNow never rejects, whatever the ledger does', async () => {
    const b = make();
    for (const reason of [new Error('x'), 'x', undefined, null, 7, new Error('the ledger is not ready')]) {
      ledger.answer = { reject: reason };
      await expect(b.runNow()).resolves.toBeUndefined();
    }
  });
});

describe('LedgerBackups one check at a time', () => {
  it('runNow while a check is in flight returns the same promise and makes no second call', async () => {
    const release = holdLedger();
    const b = make();
    const p1 = b.runNow();
    const p2 = b.runNow();
    expect(p2).toBe(p1);
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    release();
    await p1;
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([MADE]);
  });

  it('runs a new check once the one in flight has ended', async () => {
    const b = make();
    const p1 = b.runNow();
    await p1;
    const p2 = b.runNow();
    expect(p2).not.toBe(p1);
    await p2;
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
  });

  it('an hourly tick while the first check is still in flight makes no second call; the next check runs after it ends', async () => {
    const release = holdLedger();
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR); // the tick comes while the first is held
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(lines).toEqual([MADE]);
    ledger.hold = undefined;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([MADE, MADE]);
    b.stop();
  });

  it('a check that fails frees the slot for the next one', async () => {
    ledger.answer = { reject: new Error('the ledger did not answer') };
    const b = make();
    await b.runNow();
    ledger.answer = 'made';
    await b.runNow();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([FAILED, MADE]);
  });
});

describe('LedgerBackups stop', () => {
  it('stopped before the first delay: no call at all', async () => {
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST - 1);
    b.stop();
    await vi.advanceTimersByTimeAsync(FIRST + 3 * HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(0);
    expect(lines).toEqual([]);
  });

  it('stopped after the schedule is running: no more calls', async () => {
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST + HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    b.stop();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
  });

  it('stop without start does nothing', () => {
    expect(() => make().stop()).not.toThrow();
  });

  it('a check in flight at stop says nothing when it makes a backup', async () => {
    const release = holdLedger();
    const b = make();
    const p = b.runNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    b.stop();
    release();
    await p;
    expect(lines).toEqual([]);
  });

  it('a check in flight at stop says nothing when it fails', async () => {
    ledger.answer = { reject: new Error('the ledger could not write') };
    const release = holdLedger();
    const b = make();
    const p = b.runNow();
    await vi.advanceTimersByTimeAsync(0);
    b.stop();
    release();
    await expect(p).resolves.toBeUndefined();
    expect(lines).toEqual([]);
  });

  it('start after stop works again, with a fresh first delay', async () => {
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(lines).toEqual([MADE]);
    b.stop();
    lines.length = 0;
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST - 1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([MADE]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(3);
    b.stop();
  });

  it('a check started before stop stays silent, while one started after start speaks', async () => {
    const release = holdLedger();
    const b = make({ firstDelayMs: 10 });
    const old = b.runNow();
    await vi.advanceTimersByTimeAsync(0);
    b.stop();
    b.start();
    release();
    await old;
    expect(lines).toEqual([]);
    ledger.hold = undefined;
    await vi.advanceTimersByTimeAsync(10);
    expect(lines).toEqual([MADE]);
    b.stop();
  });

  it('runNow after stop resolves at once, asks nothing and says nothing; after start again it asks again', async () => {
    const b = make();
    b.start();
    b.stop();
    await expect(b.runNow()).resolves.toBeUndefined();
    expect(ledger.isReady).not.toHaveBeenCalled();
    expect(ledger.backUpDaily).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    b.start();
    await b.runNow();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([MADE]);
    b.stop();
    await b.runNow();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([MADE]);
  });

  it('runNow after a stop without any start asks nothing either', async () => {
    const b = make();
    b.stop();
    await expect(b.runNow()).resolves.toBeUndefined();
    expect(ledger.backUpDaily).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('runNow before any start asks the ledger and speaks', async () => {
    const b = make();
    await b.runNow();
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([MADE]);
  });

  it('a stop from inside the first check (isReady) leaves no hourly timer', async () => {
    const b = make();
    ledger.isReady.mockImplementation(() => {
      b.stop();
      return true;
    });
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    const asked = ledger.backUpDaily.mock.calls.length;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(asked);
    expect(lines).toEqual([]);
  });

  it('a stop from inside the first check (now) leaves no hourly timer', async () => {
    let b!: LedgerBackups;
    const now = vi.fn(() => {
      b.stop();
      return clock;
    });
    b = make({ now });
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(now).toHaveBeenCalledTimes(1);
    const asked = ledger.backUpDaily.mock.calls.length;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(now).toHaveBeenCalledTimes(1);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(asked);
    expect(lines).toEqual([]);
  });

  it('a stop after the first check, before any interval tick: the interval makes no call', async () => {
    const b = make();
    b.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([MADE]);
    b.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(ledger.isReady).toHaveBeenCalledTimes(1);
    expect(ledger.backUpDaily).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([MADE]);
  });
});
