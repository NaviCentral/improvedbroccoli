import { describe, expect, it } from 'vitest';
import { createFloor, FAILED_HOLD_MS, FILL_DEBOUNCE_MS, HEARTBEAT_MS, LOG_KEPT, LOG_UNDER, logStopped, READY_POLL_MS, STOPPED_RETRY_MS } from './floor';
import type { FloorDeps } from './floor';
import { FLOOR_MICRO, ORDER_WAIT_MS } from './limits';
// StopReason and the topUp result are the contract's section 3 shapes (declared here so the test needs no mover).
type StopReason = 'shutdown' | 'latched' | 'locked' | 'production-off' | 'start-up-check' | 'group-tripped' | 'no-money-key' | 'journal-blocked';
type TopUp = { kind: 'sent' | 'none' } | { kind: 'refused'; reason: string };

const flush = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

function setup(over: { floors?: Record<number, number> } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const calls: number[] = [];
  const pending: Array<{ shard: number; resolve: (r: TopUp) => void; reject: (e: unknown) => void }> = [];
  const logs: string[] = [];
  const s = {
    ready: false,
    stopped: undefined as StopReason | undefined,
    stoppedThrows: false,
    readyThrows: false,
    syncThrow: false,
    /** When set, topUp answers at once with this (or throws it if it is an Error); when undefined, it waits to be settled. */
    answer: { kind: 'none' } as TopUp | Error | undefined,
  };
  const deps: FloorDeps = {
    mover: {
      topUp: (shard: number) => {
        calls.push(shard);
        if (s.syncThrow) throw new Error('sync');
        if (s.answer instanceof Error) return Promise.reject(s.answer);
        if (s.answer) return Promise.resolve(s.answer) as ReturnType<FloorDeps['mover']['topUp']>;
        return new Promise((resolve, reject) => pending.push({ shard, resolve: resolve as (r: TopUp) => void, reject }));
      },
    },
    limits: { floorMicro: over.floors ?? { ...FLOOR_MICRO }, orderWaitMs: ORDER_WAIT_MS },
    ready: () => {
      if (s.readyThrows) throw new Error('boom');
      return s.ready;
    },
    stopped: () => {
      if (s.stoppedThrows) throw new Error('not told yet');
      return s.stopped;
    },
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (t) => void timers.delete(t as number),
    log: (line) => void logs.push(line),
  };
  const advance = async (ms: number): Promise<void> => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
      await flush();
    }
    now = target;
    await flush();
  };
  return { floor: createFloor(deps), s, calls, pending, logs, timers, advance };
}

describe('floor: waiting for the core', () => {
  it('runs no top-up until ready() is true, polling it every second, then checks at once', async () => {
    const t = setup();
    t.floor.start();
    await flush();
    expect(t.floor.state()).toBe('waiting');
    await t.advance(READY_POLL_MS * 5);
    t.floor.kick();
    t.floor.onMoveEnded();
    t.floor.onFill();
    await t.advance(5_000);
    expect(t.calls).toEqual([]);
    t.s.ready = true;
    await t.advance(READY_POLL_MS - 1);
    expect(t.calls).toEqual([]);
    await t.advance(1);
    expect(t.calls).toEqual([2, 3]);
    expect(t.floor.state()).toBe('kept');
  });

  it('checks at once at start when already ready, and a throwing ready() counts as not ready', async () => {
    const t = setup();
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.calls).toEqual([2, 3]);

    const u = setup();
    u.s.ready = true;
    u.s.readyThrows = true;
    u.floor.start();
    await u.advance(5_000);
    expect(u.calls).toEqual([]);
    u.s.readyThrows = false;
    await u.advance(READY_POLL_MS);
    expect(u.calls).toEqual([2, 3]);
  });
});

describe('floor: when it checks', () => {
  it('after the first check, beats every 60 s', async () => {
    const t = setup();
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.calls).toHaveLength(2);
    await t.advance(HEARTBEAT_MS - 1);
    expect(t.calls).toHaveLength(2);
    await t.advance(1);
    expect(t.calls).toHaveLength(4);
    await t.advance(HEARTBEAT_MS);
    expect(t.calls).toHaveLength(6);
  });

  it('a fill checks once, a second later; many fills in that second are one check', async () => {
    const t = setup();
    t.s.ready = true;
    t.floor.start();
    await flush();
    t.calls.length = 0;
    t.floor.onFill();
    await t.advance(400);
    t.floor.onFill();
    await t.advance(400);
    t.floor.onFill();
    await t.advance(FILL_DEBOUNCE_MS - 800 - 1);
    expect(t.calls).toEqual([]);
    await t.advance(1);
    expect(t.calls).toEqual([2, 3]);
    t.floor.onFill();
    await t.advance(FILL_DEBOUNCE_MS);
    expect(t.calls).toEqual([2, 3, 2, 3]);
  });

  it('a move ending and a kick each check at once', async () => {
    const t = setup();
    t.s.ready = true;
    t.floor.start();
    await flush();
    t.calls.length = 0;
    t.floor.onMoveEnded();
    await flush();
    expect(t.calls).toEqual([2, 3]);
    t.floor.kick();
    await flush();
    expect(t.calls).toEqual([2, 3, 2, 3]);
  });

  it('checks only shards with a floor above 0, 2 then 3', async () => {
    const t = setup({ floors: { 0: 0, 2: 0, 3: 10_000_000 } });
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.calls).toEqual([3]);
    const u = setup({ floors: { 0: 0, 2: 0, 3: 0 } });
    u.s.ready = true;
    u.floor.start();
    await flush();
    expect(u.calls).toEqual([]);
    expect(u.floor.state()).toBe('kept');
  });
});

describe('floor: one at a time', () => {
  it('tops up the second shard only after the first resolves', async () => {
    const t = setup();
    t.s.answer = undefined;
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.calls).toEqual([2]);
    await t.advance(5_000);
    expect(t.calls).toEqual([2]);
    t.pending[0]!.resolve({ kind: 'none' });
    await flush();
    expect(t.calls).toEqual([2, 3]);
  });

  it('a check asked while one runs runs once more after it, however many were asked', async () => {
    const t = setup();
    t.s.answer = undefined;
    t.s.ready = true;
    t.floor.start();
    await flush();
    t.floor.kick();
    t.floor.onMoveEnded();
    t.floor.kick();
    await flush();
    expect(t.calls).toEqual([2]);
    t.pending[0]!.resolve({ kind: 'none' });
    await flush();
    t.pending[1]!.resolve({ kind: 'none' });
    await flush();
    expect(t.calls).toEqual([2, 3, 2]);
    t.pending[2]!.resolve({ kind: 'none' });
    await flush();
    t.pending[3]!.resolve({ kind: 'none' });
    await flush();
    expect(t.calls).toEqual([2, 3, 2, 3]);
    expect(t.pending).toHaveLength(4);
  });
});

describe('floor: stops', () => {
  it('runs no top-up while stopped, and resumes within a second of the stop clearing', async () => {
    const t = setup();
    t.s.stopped = 'production-off';
    t.s.ready = true;
    t.floor.start();
    await flush();
    t.floor.kick();
    t.floor.onMoveEnded();
    await t.advance(10_000);
    expect(t.calls).toEqual([]);
    expect(t.floor.state()).toBe('stopped');
    t.s.stopped = undefined;
    await t.advance(1_000);
    expect(t.calls).toEqual([2, 3]);
    expect(t.floor.state()).toBe('kept');
  });

  it('a throwing stopped() counts as stopped (latched), and resumes when it stops throwing', async () => {
    const t = setup();
    t.s.stoppedThrows = true;
    t.s.ready = true;
    t.floor.start();
    await t.advance(5_000);
    expect(t.calls).toEqual([]);
    expect(t.floor.state()).toBe('stopped');
    expect(t.logs).toEqual([logStopped('latched')]);
    t.s.stoppedThrows = false;
    await t.advance(1_000);
    expect(t.calls).toEqual([2, 3]);
  });

  it('asks stopped() before each shard: a stop between shard 2 and 3 holds shard 3', async () => {
    const t = setup();
    t.s.answer = undefined;
    t.s.ready = true;
    t.floor.start();
    await flush();
    t.s.stopped = 'latched';
    t.pending[0]!.resolve({ kind: 'none' });
    await flush();
    expect(t.calls).toEqual([2]);
    expect(t.floor.state()).toBe('stopped');
  });

  it.each(['locked', 'start-up-check'])('a refusal naming a stop reason (%s) is stopped, not under', async (reason) => {
    const t = setup();
    t.s.answer = { kind: 'refused', reason };
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.floor.state()).toBe('stopped');
    expect(t.logs).toEqual([logStopped(reason as StopReason)]);
  });

  it('a refusal naming a stop reason is tried again every second, like the floor own stop, and resumes when it clears', async () => {
    const t = setup();
    t.s.answer = { kind: 'refused', reason: 'journal-blocked' };
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.calls).toEqual([2]);
    await t.advance(STOPPED_RETRY_MS);
    expect(t.calls).toEqual([2, 2]);
    await t.advance(STOPPED_RETRY_MS);
    expect(t.calls).toEqual([2, 2, 2]);
    expect(t.floor.state()).toBe('stopped');
    t.s.answer = { kind: 'none' };
    await t.advance(STOPPED_RETRY_MS);
    expect(t.calls).toEqual([2, 2, 2, 2, 3]);
    expect(t.floor.state()).toBe('kept');
    await t.advance(10_000);
    expect(t.calls).toHaveLength(5); // no retry left running once it resumed
  });
});

describe('floor: failures and state', () => {
  it('a top-up that rejects or throws does not stop the loop: the other shard and the next check still run', async () => {
    const t = setup();
    t.s.answer = new Error('boom');
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.calls).toEqual([2, 3]);
    expect(t.floor.state()).toBe('under');
    t.s.answer = { kind: 'none' };
    await t.advance(HEARTBEAT_MS);
    expect(t.calls).toEqual([2, 3, 2, 3]);
    expect(t.floor.state()).toBe('kept');
  });

  it('a top-up that throws synchronously is survived too', async () => {
    const t = setup();
    t.s.syncThrow = true;
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.calls).toEqual([2, 3]);
    expect(t.floor.state()).toBe('under');
  });

  it('state: waiting, then kept, under (sent or refused), kept again', async () => {
    const t = setup();
    expect(t.floor.state()).toBe('waiting');
    t.s.ready = true;
    t.floor.start();
    await flush();
    expect(t.floor.state()).toBe('kept');
    t.s.answer = { kind: 'sent' };
    t.floor.kick();
    await flush();
    expect(t.floor.state()).toBe('under');
    t.s.answer = { kind: 'refused', reason: 'funding-limit' };
    t.floor.kick();
    await flush();
    expect(t.floor.state()).toBe('under');
    t.s.answer = { kind: 'none' };
    t.floor.kick();
    await flush();
    expect(t.floor.state()).toBe('kept');
  });

  it('logs only state changes, as fixed phrases', async () => {
    const t = setup();
    t.s.ready = true;
    t.floor.start();
    await flush();
    t.floor.kick();
    await flush();
    t.floor.kick();
    await flush();
    expect(t.logs).toEqual([LOG_KEPT]);
    t.s.answer = { kind: 'sent' };
    t.floor.kick();
    await flush();
    t.floor.kick();
    await flush();
    expect(t.logs).toEqual([LOG_KEPT, LOG_UNDER]);
    t.s.stopped = 'group-tripped';
    t.floor.kick();
    await flush();
    t.floor.kick();
    await flush();
    expect(t.logs).toEqual([LOG_KEPT, LOG_UNDER, logStopped('group-tripped')]);
    t.s.stopped = 'no-money-key';
    t.floor.kick();
    await flush();
    expect(t.logs.at(-1)).toBe(logStopped('no-money-key'));
    t.s.stopped = undefined;
    t.s.answer = { kind: 'none' };
    t.floor.kick();
    await flush();
    expect(t.logs.at(-1)).toBe(LOG_KEPT);
    for (const line of t.logs) expect(line).not.toMatch(/\d/);
  });
});

describe('floor: stop()', () => {
  it('clears every timer and no top-up runs after it', async () => {
    const t = setup();
    t.floor.start();
    await flush();
    expect(t.timers.size).toBe(1);
    t.s.ready = true;
    await t.advance(READY_POLL_MS);
    t.floor.onFill();
    t.s.stopped = 'locked';
    t.floor.kick();
    await flush();
    expect(t.timers.size).toBe(3);
    t.floor.stop();
    expect(t.timers.size).toBe(0);
    t.calls.length = 0;
    t.s.stopped = undefined;
    t.floor.kick();
    t.floor.onFill();
    t.floor.onMoveEnded();
    await t.advance(10 * HEARTBEAT_MS);
    expect(t.calls).toEqual([]);
    expect(t.timers.size).toBe(0);
  });

  it('a top-up in flight when stopped finishes without a second shard or a new check', async () => {
    const t = setup();
    t.s.answer = undefined;
    t.s.ready = true;
    t.floor.start();
    await flush();
    t.floor.kick();
    t.floor.stop();
    t.pending[0]!.resolve({ kind: 'sent' });
    await flush();
    await t.advance(10 * HEARTBEAT_MS);
    expect(t.calls).toEqual([2]);
    expect(t.logs).toEqual([]);
  });

  it('stop() before ready ends the polling', async () => {
    const t = setup();
    t.floor.start();
    t.floor.stop();
    t.s.ready = true;
    await t.advance(10_000);
    expect(t.calls).toEqual([]);
  });
});

describe("floor: the hold after a move Kalshi failed (decision 28, the owner's 18a)", () => {
  async function running() {
    const t = setup();
    t.s.ready = true;
    t.floor.start();
    await t.advance(0);
    t.calls.length = 0;
    return t;
  }

  it('asks the mover nothing for a minute, whatever asks for a check, keeps the state the last check left, and checks once when the hold ends', async () => {
    const t = await running();
    expect(t.floor.state()).toBe('kept');
    t.logs.length = 0;
    t.floor.onMoveFailed();
    t.floor.kick();
    t.floor.onMoveEnded();
    t.floor.onFill();
    await t.advance(FAILED_HOLD_MS - 1);
    expect(t.calls).toEqual([]);
    expect(t.floor.state()).toBe('kept'); // not "under": nothing was found short, the floor is only waiting
    expect(t.logs).toEqual([]);
    await t.advance(1);
    expect(t.calls).toEqual([2, 3]);
    expect(t.floor.state()).toBe('kept');
  });

  it('keeps a stopped state through the hold, and the check at its end looks again', async () => {
    const t = await running();
    t.s.answer = { kind: 'refused', reason: 'journal-blocked' }; // a stop only the mover reports
    t.floor.kick();
    await t.advance(0);
    expect(t.floor.state()).toBe('stopped');
    t.calls.length = 0;
    t.floor.onMoveFailed();
    await t.advance(STOPPED_RETRY_MS);
    expect(t.calls).toEqual([]);
    expect(t.floor.state()).toBe('stopped');
    t.s.answer = { kind: 'none' };
    await t.advance(FAILED_HOLD_MS);
    expect(t.calls).toEqual([2, 3]);
    expect(t.floor.state()).toBe('kept');
  });

  it('a hold that began before the floor was ready still holds its first check', async () => {
    const t = setup();
    t.floor.start();
    t.floor.onMoveFailed();
    t.s.ready = true;
    await t.advance(READY_POLL_MS);
    expect(t.calls).toEqual([]);
    await t.advance(FAILED_HOLD_MS - READY_POLL_MS);
    expect(t.calls).toEqual([2, 3]);
  });

  it('starts the hold again at another failed move', async () => {
    const t = await running();
    t.floor.onMoveFailed();
    await t.advance(FAILED_HOLD_MS / 2);
    t.floor.onMoveFailed();
    await t.advance(FAILED_HOLD_MS - 1);
    t.floor.kick();
    await t.advance(0);
    expect(t.calls).toEqual([]);
    await t.advance(1);
    expect(t.calls).toEqual([2, 3]);
  });

  it('still says stopped while moves are stopped during the hold', async () => {
    const t = await running();
    t.floor.onMoveFailed();
    t.s.stopped = 'latched';
    t.floor.kick();
    await t.advance(0);
    expect(t.floor.state()).toBe('stopped');
    expect(t.calls).toEqual([]);
  });

  it('a stopped floor runs nothing when the hold would have ended', async () => {
    const t = await running();
    t.floor.onMoveFailed();
    t.floor.stop();
    await t.advance(FAILED_HOLD_MS * 2);
    expect(t.calls).toEqual([]);
    expect(t.timers.size).toBe(0);
  });
});
