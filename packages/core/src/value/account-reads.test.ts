import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReadAuth } from '../kalshi/client';
import { Priority } from '../kalshi/rate-limiter';
import type { MarketPosition, Positions } from '../kalshi/types';
import { flushFake } from '../test-support/wait';
import { BALANCE_INTERVAL_MS, BALANCE_SHOW_MAX_SEC, balanceFigures, FILL_READ_AGAIN_MS, FILL_READ_DELAY_MS, POSITIONS_INTERVAL_MS, createAccountReads } from './account-reads';

const AUTH = { signer: {}, keyId: 'synthetic' } as unknown as ReadAuth;

function positions(...held: number[]): Positions {
  return { markets: held.map((position) => ({ ticker: 'T', exchangeIndex: 0, position }) as unknown as MarketPosition), events: [] };
}

interface Pending<T> {
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

/** A client whose reads stay open until the test answers them, so what happens in between can be checked. */
function setup(opts: { key?: boolean } = {}) {
  let key: ReadAuth | null = opts.key === false ? null : AUTH;
  let now = 1_000_000;
  const balanceCalls: { auth: ReadAuth; priority?: Priority; p: Pending<{ portfolioValue: number }> }[] = [];
  const positionCalls: { auth: ReadAuth; event: string; priority?: Priority; p: Pending<Positions> }[] = [];
  const client = {
    balance: vi.fn((auth: ReadAuth, priority?: Priority) => {
      return new Promise<{ portfolioValue: number }>((resolve, reject) => balanceCalls.push({ auth, priority, p: { resolve, reject } }));
    }),
    positions: vi.fn((auth: ReadAuth, q: { eventTicker: string }, priority?: Priority) => {
      return new Promise<Positions>((resolve, reject) => positionCalls.push({ auth, event: q.eventTicker, priority, p: { resolve, reject } }));
    }),
  };
  const log = vi.fn();
  const reads = createAccountReads({ client, readAuth: () => key, nowSec: () => now, log });
  const changes: (string | null)[] = [];
  reads.onChange((e) => changes.push(e));
  return {
    reads,
    client,
    log,
    changes,
    balanceCalls,
    positionCalls,
    setKey: (k: ReadAuth | null) => {
      key = k;
    },
    setNow: (n: number) => {
      now = n;
    },
  };
}

/** Lets the answers that were just given reach the reads. */
const settle = flushFake;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('what is read, and how', () => {
  it('reads at the background priority and starts both reads when an event view opens', async () => {
    const t = setup();
    t.reads.watch('EV1');
    await settle();
    expect(t.balanceCalls).toHaveLength(1);
    expect(t.positionCalls).toHaveLength(1);
    expect(t.balanceCalls[0]!.priority).toBe(Priority.Background);
    expect(t.positionCalls[0]!.priority).toBe(Priority.Background);
    expect(t.positionCalls[0]!.event).toBe('EV1');
    expect(t.balanceCalls[0]!.auth).toBe(AUTH);
    expect(t.positionCalls[0]!.auth).toBe(AUTH);
    t.reads.stop();
  });

  it('is reading until the first answer, then read with the value and the time', async () => {
    const t = setup();
    t.reads.watch('EV1');
    expect(t.reads.portfolio()).toEqual({ state: 'reading', value: null, readAt: null });
    expect(t.reads.positions('EV1')).toEqual({ state: 'reading', value: null, readAt: null });
    t.setNow(1_000_005);
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 12_340_000 });
    t.positionCalls[0]!.p.resolve(positions(0, 150));
    await settle();
    expect(t.reads.portfolio()).toEqual({ state: 'read', value: 12_340_000, readAt: 1_000_005 });
    expect(t.reads.positions('EV1')).toEqual({ state: 'read', value: true, readAt: 1_000_005 });
    t.reads.stop();
  });

  it('keeps the cash with the portfolio value from the same read, and shows it only while the state is read', async () => {
    const t = setup();
    t.reads.watch('EV1');
    const good = { portfolioValue: 5_000_000, balance: 2_000_000 };
    t.balanceCalls[0]!.p.resolve(good);
    await settle();
    expect(balanceFigures(t.reads.balance?.(), 1_000_000)).toEqual({ cashMicro: 2_000_000, portfolioMicro: 5_000_000, readAtMs: 1_000_000_000 });
    expect(balanceFigures(t.reads.balance?.(), 1_000_000 + BALANCE_SHOW_MAX_SEC + 1)).toBeNull(); // too old to stand as current
    t.reads.refresh('EV1').catch(() => undefined);
    t.balanceCalls[1]!.p.reject(new Error('down'));
    await settle();
    expect(t.reads.balance?.().state).toBe('failed');
    expect(balanceFigures(t.reads.balance?.(), 1_000_000)).toBeNull();
    t.reads.stop();
  });

  it("reads the balance for the Account tab's view with no event watched, and stops when it lets go", async () => {
    const t = setup();
    const release = t.reads.watchBalance!();
    expect(t.balanceCalls).toHaveLength(1);
    t.balanceCalls[0]!.p.reject(new Error('down'));
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS);
    expect(t.balanceCalls.length).toBeGreaterThan(1); // read again while held
    const held = t.balanceCalls.length;
    release();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS * 2);
    expect(t.balanceCalls).toHaveLength(held); // let go: no more reads
    t.reads.stop();
  });

  it('says nothing is held when every position is zero or there are none', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions(0, 0));
    await settle();
    expect(t.reads.positions('EV1').value).toBe(false);
    t.reads.stop();
  });

  it('keeps each event on its own', async () => {
    const t = setup();
    t.reads.watch('A');
    t.reads.watch('B');
    expect(t.positionCalls.map((c) => c.event)).toEqual(['A', 'B']);
    t.positionCalls[0]!.p.resolve(positions(100));
    t.positionCalls[1]!.p.resolve(positions());
    await settle();
    expect(t.reads.positions('A').value).toBe(true);
    expect(t.reads.positions('B').value).toBe(false);
    // One balance read serves both views.
    expect(t.balanceCalls).toHaveLength(1);
    t.reads.stop();
  });

  it('is not reading for an event nobody watches', () => {
    const t = setup();
    expect(t.reads.positions('NONE')).toEqual({ state: 'reading', value: null, readAt: null });
    expect(t.client.positions).not.toHaveBeenCalled();
    t.reads.stop();
  });
});

describe('without a read key', () => {
  it('is no-key and makes no request', async () => {
    const t = setup({ key: false });
    t.reads.watch('EV1');
    await settle();
    expect(t.client.balance).not.toHaveBeenCalled();
    expect(t.client.positions).not.toHaveBeenCalled();
    expect(t.reads.portfolio()).toEqual({ state: 'no-key', value: null, readAt: null });
    expect(t.reads.positions('EV1')).toEqual({ state: 'no-key', value: null, readAt: null });
    expect(t.reads.positions('OTHER').state).toBe('no-key');
    t.reads.stop();
  });

  it('shows no-key at once for a read that has not answered when the key is removed', () => {
    const t = setup();
    t.reads.watch('EV1');
    t.setKey(null);
    expect(t.reads.portfolio()).toEqual({ state: 'no-key', value: null, readAt: null });
    expect(t.reads.positions('EV1')).toEqual({ state: 'no-key', value: null, readAt: null });
    t.reads.stop();
  });

  it('starts reading once the key is there at the next timer', async () => {
    const t = setup({ key: false });
    t.reads.watch('EV1');
    t.setKey(AUTH);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    expect(t.client.positions).toHaveBeenCalledTimes(1);
    expect(t.reads.positions('EV1').state).toBe('reading');
    t.positionCalls[0]!.p.resolve(positions(5));
    await settle();
    expect(t.reads.positions('EV1')).toMatchObject({ state: 'read', value: true });
    t.reads.stop();
  });

  it('turns a read that throws because the key was removed into no-key, not failed', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.setKey(null);
    t.positionCalls[0]!.p.reject(new Error('no key'));
    t.balanceCalls[0]!.p.reject(new Error('no key'));
    await settle();
    expect(t.reads.positions('EV1').state).toBe('no-key');
    expect(t.reads.portfolio().state).toBe('no-key');
    expect(t.log).not.toHaveBeenCalled();
    t.reads.stop();
  });

  it('clears a good value when a later read throws because the key was removed', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions(5));
    await settle();
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    t.setKey(null);
    t.positionCalls[1]!.p.reject(new Error('no key'));
    await settle();
    expect(t.reads.positions('EV1')).toEqual({ state: 'no-key', value: null, readAt: null });
    t.setKey(AUTH); // the slot itself holds no-key and no value, not just the view
    expect(t.reads.positions('EV1')).toEqual({ state: 'no-key', value: null, readAt: null });
    t.reads.stop();
  });

  it('clears a good value when the key is removed, and drops the answer of a read it overtook', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions(5));
    await settle();
    expect(t.reads.positions('EV1').value).toBe(true);

    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS); // a read goes out
    expect(t.positionCalls).toHaveLength(2);
    t.setKey(null);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS); // the next tick finds no key
    expect(t.reads.positions('EV1')).toEqual({ state: 'no-key', value: null, readAt: null });
    t.setKey(AUTH); // the slot itself holds no-key and no value, not just the view
    expect(t.reads.positions('EV1')).toEqual({ state: 'no-key', value: null, readAt: null });
    t.setKey(null);
    // The first read answers late, after the key went away: it must not bring the number back.
    t.positionCalls[1]!.p.resolve(positions(9));
    await settle();
    expect(t.reads.positions('EV1').state).toBe('no-key');
    t.reads.stop();
  });
});

describe('a key that goes and comes back', () => {
  it('starts a new read, drops the answer of the old one, and keeps the new read in flight until it answers', async () => {
    const t = setup();
    t.reads.watch('EV1'); // read A stays open
    t.setKey(null);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS); // the tick finds no key: A is overtaken
    expect(t.reads.positions('EV1').state).toBe('no-key');
    t.setKey(AUTH);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS); // a new read B, not A shared
    expect(t.positionCalls).toHaveLength(2);
    t.positionCalls[0]!.p.resolve(positions(9)); // A answers late
    await settle();
    expect(t.reads.positions('EV1')).toEqual({ state: 'reading', value: null, readAt: null });
    // A ending must not free the slot of B: the next tick shares B instead of reading again.
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    expect(t.positionCalls).toHaveLength(2);
    t.positionCalls[1]!.p.resolve(positions());
    await settle();
    expect(t.reads.positions('EV1')).toMatchObject({ state: 'read', value: false });
    t.reads.stop();
  });

  it('drops a failure that arrives after the read was overtaken, after its view closed or after stop', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.setKey(null);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS); // positions read overtaken
    t.setKey(AUTH);
    t.positionCalls[0]!.p.reject(new Error('late'));
    await settle();
    expect(t.reads.positions('EV1').state).toBe('no-key');
    expect(t.log).not.toHaveBeenCalled();

    const u = setup();
    const unwatch = u.reads.watch('EV1');
    unwatch();
    u.positionCalls[0]!.p.reject(new Error('late'));
    await settle();
    expect(u.changes).toEqual([]);
    expect(u.log).not.toHaveBeenCalled();

    const w = setup();
    w.reads.watch('EV1');
    w.reads.stop();
    w.balanceCalls[0]!.p.reject(new Error('late'));
    w.positionCalls[0]!.p.reject(new Error('late'));
    await settle();
    expect(w.reads.portfolio().state).toBe('reading');
    expect(w.changes).toEqual([]);
    expect(w.log).not.toHaveBeenCalled();
    t.reads.stop();
    u.reads.stop();
  });
});

describe('a failed read', () => {
  it('says failed and keeps the last good value only with its time', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.setNow(1_000_010);
    t.positionCalls[0]!.p.resolve(positions(5));
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 7_000_000 });
    await settle();

    t.setNow(1_000_070);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    t.positionCalls[1]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.positions('EV1')).toEqual({ state: 'failed', value: true, readAt: 1_000_010 });
    // The balance wasn't read again yet, so it is untouched.
    expect(t.reads.portfolio().state).toBe('read');
    t.reads.stop();
  });

  it('is failed with nothing to show when the first read fails', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.portfolio()).toEqual({ state: 'failed', value: null, readAt: null });
    t.reads.stop();
  });

  it('is read again after the next good answer', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.positions('EV1').state).toBe('failed');
    t.setNow(1_000_100);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    t.positionCalls[1]!.p.resolve(positions());
    await settle();
    expect(t.reads.positions('EV1')).toEqual({ state: 'read', value: false, readAt: 1_000_100 });
    t.reads.stop();
  });

  it('logs a fixed phrase with no ticker, value or error text', async () => {
    const t = setup();
    t.reads.watch('SECRET-EVENT-1');
    t.positionCalls[0]!.p.reject(new Error('secret detail 999'));
    t.balanceCalls[0]!.p.reject(new Error('secret detail 999'));
    await settle();
    expect(t.log).toHaveBeenCalledTimes(2);
    for (const [line] of t.log.mock.calls) {
      expect(line).not.toMatch(/SECRET|999|secret/);
    }
    t.reads.stop();
  });

  it('logs a balance that keeps failing once, and again after it has read in between', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.reject(new Error('boom'));
    await settle();
    expect(t.log).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    t.balanceCalls[1]!.p.reject(new Error('boom')); // still failing: the retry is not logged
    await settle();
    expect(t.reads.portfolio().state).toBe('failed');
    expect(t.log).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    t.balanceCalls[2]!.p.resolve({ portfolioValue: 1 });
    await settle();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS);
    t.balanceCalls[3]!.p.reject(new Error('boom')); // failing again after a good read: logged
    await settle();
    expect(t.log).toHaveBeenCalledTimes(2);
    t.reads.stop();
  });

  it('logs a positions read that keeps failing at each failure', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.reject(new Error('boom'));
    await settle();
    expect(t.log).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    t.positionCalls[1]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.positions('EV1').state).toBe('failed');
    expect(t.log).toHaveBeenCalledTimes(2);
    t.reads.stop();
  });

  it('keeps the previous state while a later read is in flight', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions(5));
    await settle();
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    expect(t.positionCalls).toHaveLength(2);
    expect(t.reads.positions('EV1').state).toBe('read');
    t.reads.stop();
  });
});

describe('overlapping and stale reads', () => {
  it('starts fresh reads for overlapping refreshes, drops the older answers and waits for the newest', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions());
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();

    let doneA = false;
    let doneB = false;
    const a = t.reads.refresh('EV1').then((r) => {
      doneA = true;
      return r;
    });
    const b = t.reads.refresh('EV1').then((r) => {
      doneB = true;
      return r;
    });
    expect(t.balanceCalls).toHaveLength(3);
    expect(t.positionCalls).toHaveLength(3);
    // The first refresh's reads answer first, and are the older ones.
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 2 });
    t.positionCalls[1]!.p.resolve(positions(3));
    await settle();
    expect(t.reads.portfolio().value).toBe(1);
    expect(t.reads.positions('EV1').value).toBe(false);
    expect(doneA).toBe(false);
    expect(doneB).toBe(false);
    t.balanceCalls[2]!.p.resolve({ portfolioValue: 3 });
    t.positionCalls[2]!.p.resolve(positions());
    const [ra, rb] = await Promise.all([a, b]);
    expect(t.reads.portfolio().value).toBe(3);
    expect(t.reads.positions('EV1').value).toBe(false);
    expect(ra).toEqual({ portfolio: 'read', positions: 'read' });
    expect(rb).toEqual({ portfolio: 'read', positions: 'read' });
    t.reads.stop();
  });

  it('a refresh overtakes a timer read in flight: the old answer is dropped and the new one used', async () => {
    const t = setup();
    t.reads.watch('EV1'); // the first balance read stays open
    t.positionCalls[0]!.p.resolve(positions());
    await settle();
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS); // a positions read goes out on the timer
    expect(t.positionCalls).toHaveLength(2);
    expect(t.balanceCalls).toHaveLength(1);

    let done = false;
    const r = t.reads.refresh('EV1').then((res) => {
      done = true;
      return res;
    });
    expect(t.positionCalls).toHaveLength(3);
    expect(t.balanceCalls).toHaveLength(2);
    // The reads in flight before the refresh answer late, with numbers that must not be used.
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 111 });
    t.positionCalls[1]!.p.resolve(positions(9));
    await settle();
    expect(t.reads.portfolio()).toEqual({ state: 'reading', value: null, readAt: null });
    expect(t.reads.positions('EV1')).toMatchObject({ state: 'read', value: false });
    expect(done).toBe(false);
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 222 });
    t.positionCalls[2]!.p.resolve(positions());
    expect(await r).toEqual({ portfolio: 'read', positions: 'read' });
    expect(t.reads.portfolio().value).toBe(222);
    expect(t.reads.positions('EV1').value).toBe(false);
    t.reads.stop();
  });

  it('does not start a timer read while one is in flight', async () => {
    const t = setup();
    t.reads.watch('EV1'); // the first positions read is never answered
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS * 2);
    expect(t.positionCalls).toHaveLength(1);
    t.reads.stop();
  });

  it('resolves a refresh once both answered, even when one failed', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions());
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    let done = false;
    const r = t.reads.refresh('EV1').then(() => {
      done = true;
    });
    t.balanceCalls[1]!.p.reject(new Error('boom'));
    await settle();
    expect(done).toBe(false);
    t.positionCalls[1]!.p.resolve(positions());
    await r;
    expect(t.reads.portfolio().state).toBe('failed');
    expect(t.reads.positions('EV1').state).toBe('read');
    t.reads.stop();
  });

  it('refreshing an event nobody watches reads only the balance, and says its positions are not being read', async () => {
    const t = setup();
    const r = t.reads.refresh('NONE');
    expect(t.positionCalls).toHaveLength(0);
    expect(t.balanceCalls).toHaveLength(1);
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 4 });
    expect(await r).toEqual({ portfolio: 'read', positions: 'reading' });
    expect(t.reads.portfolio().value).toBe(4);
    t.reads.stop();
  });

  it('resolves a refresh with how each read ended: failed, read, and no-key', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions());
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();

    const r = t.reads.refresh('EV1');
    t.balanceCalls[1]!.p.reject(new Error('boom'));
    t.positionCalls[1]!.p.resolve(positions(2));
    expect(await r).toEqual({ portfolio: 'failed', positions: 'read' });

    const r2 = t.reads.refresh('EV1');
    t.balanceCalls[2]!.p.resolve({ portfolioValue: 5 });
    t.positionCalls[2]!.p.reject(new Error('boom'));
    expect(await r2).toEqual({ portfolio: 'read', positions: 'failed' });

    t.setKey(null);
    expect(await t.reads.refresh('EV1')).toEqual({ portfolio: 'no-key', positions: 'no-key' });
    expect(t.balanceCalls).toHaveLength(3); // no request without a key
    t.reads.stop();
  });

  it('drops an answer that arrives after its view closed, and starts again clean when it reopens', async () => {
    const t = setup();
    const unwatch = t.reads.watch('EV1');
    unwatch();
    t.positionCalls[0]!.p.resolve(positions(5));
    await settle();
    expect(t.reads.positions('EV1').state).toBe('reading');
    expect(t.changes).not.toContain('EV1');

    t.reads.watch('EV1');
    expect(t.positionCalls).toHaveLength(2);
    // The old read's answer does not stand in for the new one.
    expect(t.reads.positions('EV1')).toEqual({ state: 'reading', value: null, readAt: null });
    t.reads.stop();
  });
});

const AUTH2 = { signer: {}, keyId: 'synthetic-2' } as unknown as ReadAuth;

describe('a change of the read key', () => {
  it('drops the good answer of a read in flight when the key was removed, leaving no-key', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.setKey(null);
    t.reads.keyChanged();
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 5 });
    t.positionCalls[0]!.p.resolve(positions(1));
    await settle();
    t.setKey(AUTH); // with the key back, what the slots hold shows through
    expect(t.reads.portfolio()).toEqual({ state: 'no-key', value: null, readAt: null });
    expect(t.reads.positions('EV1')).toEqual({ state: 'no-key', value: null, readAt: null });
    t.reads.stop();
  });

  it('turns every slot to no-key at once when the key is removed between reads, and tells the listeners', async () => {
    const t = setup();
    t.reads.watch('A');
    t.reads.watch('B');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 5 });
    t.positionCalls[0]!.p.resolve(positions(1));
    t.positionCalls[1]!.p.resolve(positions());
    await settle();
    t.changes.length = 0;

    t.setKey(null);
    t.reads.keyChanged();
    expect(t.changes).toHaveLength(3);
    expect(t.changes).toContain(null);
    expect(t.changes).toContain('A');
    expect(t.changes).toContain('B');
    t.setKey(AUTH); // the slots themselves hold no-key, not just the view
    for (const read of [t.reads.portfolio(), t.reads.positions('A'), t.reads.positions('B')]) {
      expect(read).toEqual({ state: 'no-key', value: null, readAt: null });
    }
    t.reads.stop();
  });

  it('says nothing and starts nothing for slots that already say no-key', () => {
    const t = setup({ key: false });
    t.reads.watch('EV1');
    t.changes.length = 0;
    t.reads.keyChanged();
    expect(t.changes).toEqual([]);
    expect(t.client.balance).not.toHaveBeenCalled();
    expect(t.client.positions).not.toHaveBeenCalled();
    t.reads.stop();
  });

  it('drops the answer of a read started under the old key when the key was swapped, and reads again with the new one', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions(1));
    await settle();
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS); // a positions read under the old key goes out
    expect(t.positionCalls).toHaveLength(2);

    t.setKey(AUTH2);
    t.reads.keyChanged();
    // Everything is cleared and read again now, with the new key.
    expect(t.reads.positions('EV1')).toEqual({ state: 'reading', value: null, readAt: null });
    expect(t.reads.portfolio()).toEqual({ state: 'reading', value: null, readAt: null });
    expect(t.balanceCalls).toHaveLength(2);
    expect(t.positionCalls).toHaveLength(3);
    expect(t.balanceCalls[1]!.auth).toBe(AUTH2);
    expect(t.positionCalls[2]!.auth).toBe(AUTH2);

    // The old key's answers arrive late and are not used.
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 111 });
    t.positionCalls[1]!.p.resolve(positions(9));
    await settle();
    expect(t.reads.portfolio().state).toBe('reading');
    expect(t.reads.positions('EV1').state).toBe('reading');

    t.setNow(1_000_050);
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 222 });
    t.positionCalls[2]!.p.resolve(positions());
    await settle();
    expect(t.reads.portfolio()).toEqual({ state: 'read', value: 222, readAt: 1_000_050 });
    expect(t.reads.positions('EV1')).toEqual({ state: 'read', value: false, readAt: 1_000_050 });
    t.reads.stop();
  });

  it('starts the reads now when a key is added: the balance for any watched event and the positions of each', async () => {
    const t = setup({ key: false });
    t.reads.watch('A');
    t.reads.watch('B');
    expect(t.client.balance).not.toHaveBeenCalled();
    expect(t.reads.portfolio().state).toBe('no-key');

    t.setKey(AUTH);
    t.reads.keyChanged();
    expect(t.balanceCalls).toHaveLength(1);
    expect(t.positionCalls.map((c) => c.event)).toEqual(['A', 'B']);
    expect(t.reads.portfolio().state).toBe('reading');
    expect(t.reads.positions('A').state).toBe('reading');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 3 });
    t.positionCalls[0]!.p.resolve(positions(1));
    t.positionCalls[1]!.p.resolve(positions());
    await settle();
    expect(t.reads.portfolio()).toMatchObject({ state: 'read', value: 3 });
    expect(t.reads.positions('A')).toMatchObject({ state: 'read', value: true });
    expect(t.reads.positions('B')).toMatchObject({ state: 'read', value: false });
    t.reads.stop();
  });

  it('reads no balance and no positions when a key is added and nothing is watched', () => {
    const t = setup({ key: false });
    t.reads.keyChanged();
    t.setKey(AUTH);
    t.reads.keyChanged();
    expect(t.client.balance).not.toHaveBeenCalled();
    expect(t.client.positions).not.toHaveBeenCalled();
    expect(t.reads.portfolio().state).toBe('reading');
    t.reads.stop();
  });

  it('does nothing after stop', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 5 });
    await settle();
    t.reads.stop();
    t.setKey(AUTH2);
    t.reads.keyChanged();
    expect(t.client.balance).toHaveBeenCalledTimes(1);
    expect(t.client.positions).toHaveBeenCalledTimes(1);
    expect(t.reads.portfolio()).toMatchObject({ state: 'read', value: 5 }); // not cleared
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the balance timer single, and waits 5 minutes again once the new key has answered', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    t.setKey(AUTH2);
    t.reads.keyChanged();
    expect(vi.getTimerCount()).toBe(2); // the positions timer and the one balance timer
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 2 });
    await settle();
    expect(vi.getTimerCount()).toBe(2);
    t.client.balance.mockClear();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS - 1);
    expect(t.client.balance).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.client.balance).toHaveBeenCalledTimes(1);
    t.reads.stop();
  });
});

describe('what the view says without a read key', () => {
  it('says no-key for a slot in any state, with no tick and no change of key in between', async () => {
    const t = setup();
    t.reads.watch('A'); // reading
    t.reads.watch('B');
    t.positionCalls[1]!.p.resolve(positions(4)); // read
    t.balanceCalls[0]!.p.reject(new Error('boom')); // failed
    await settle();
    expect(t.reads.portfolio().state).toBe('failed');
    expect(t.reads.positions('B')).toMatchObject({ state: 'read', value: true });
    expect(t.reads.positions('A').state).toBe('reading');

    t.setKey(null);
    const none = { state: 'no-key', value: null, readAt: null };
    expect(t.reads.portfolio()).toEqual(none);
    expect(t.reads.positions('A')).toEqual(none);
    expect(t.reads.positions('B')).toEqual(none);
    expect(t.reads.positions('UNWATCHED')).toEqual(none);
    t.reads.stop();
  });

  it('says no-key for a read that has not answered the moment the key goes, before any tick', () => {
    const t = setup();
    t.reads.watch('EV1');
    expect(t.reads.portfolio().state).toBe('reading');
    t.setKey(null);
    expect(t.reads.portfolio().state).toBe('no-key');
    expect(t.reads.positions('EV1').state).toBe('no-key');
    expect(t.client.balance).toHaveBeenCalledTimes(1); // nothing was asked to find that out
    t.reads.stop();
  });
});

describe('the balance is tried again until it reads', () => {
  it('retries a failed first read every 60 s, and goes back to every 5 minutes once it has read', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.portfolio().state).toBe('failed');
    expect(vi.getTimerCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS - 1);
    expect(t.client.balance).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.client.balance).toHaveBeenCalledTimes(2);
    t.balanceCalls[1]!.p.reject(new Error('boom'));
    await settle();
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    expect(t.client.balance).toHaveBeenCalledTimes(3); // still failing: again at 60 s

    t.balanceCalls[2]!.p.resolve({ portfolioValue: 8 });
    await settle();
    expect(t.reads.portfolio()).toMatchObject({ state: 'read', value: 8 });
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS - 1);
    expect(t.client.balance).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.client.balance).toHaveBeenCalledTimes(4);
    t.reads.stop();
  });

  it('goes back to 60 s when a later read fails, keeping one timer', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 8 });
    await settle();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS); // the 5 min read
    expect(t.client.balance).toHaveBeenCalledTimes(2);
    t.balanceCalls[1]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.portfolio().state).toBe('failed');
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    expect(t.client.balance).toHaveBeenCalledTimes(3);
    t.reads.stop();
  });

  it('does not move the 5 minute wait when a later read answers with a new value, and sets no timer when no view is open', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS); // the 5 min read goes out
    expect(t.client.balance).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100_000);
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 2 }); // a new value, the state still read
    await settle();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS - 100_000 - 1);
    expect(t.client.balance).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.client.balance).toHaveBeenCalledTimes(3);
    un();

    // An answer that arrives after the last view closed arms nothing.
    t.balanceCalls[2]!.p.resolve({ portfolioValue: 3 });
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    t.reads.stop();
  });

  it('keeps asking every 60 s while the first read has not answered, sharing it', async () => {
    const t = setup();
    t.reads.watch('EV1');
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS * 3);
    expect(t.client.balance).toHaveBeenCalledTimes(1);
    t.reads.stop();
  });

  it('starts at no-key without a key and recovers on a key change', async () => {
    const t = setup({ key: false });
    t.reads.watch('EV1');
    expect(t.reads.portfolio()).toEqual({ state: 'no-key', value: null, readAt: null });
    t.setKey(AUTH);
    t.reads.keyChanged();
    expect(t.balanceCalls).toHaveLength(1);
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 6 });
    await settle();
    expect(t.reads.portfolio()).toMatchObject({ state: 'read', value: 6 });
    t.reads.stop();
  });

  it('starts at no-key without a key and recovers by itself at the 60 s retry when the key comes back unannounced', async () => {
    const t = setup({ key: false });
    t.reads.watch('EV1');
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS); // no key: the tick asks nothing
    expect(t.client.balance).not.toHaveBeenCalled();
    t.setKey(AUTH);
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    expect(t.client.balance).toHaveBeenCalledTimes(1);
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 6 });
    await settle();
    expect(t.reads.portfolio()).toMatchObject({ state: 'read', value: 6 });
    t.reads.stop();
  });

  it('shows a balance 5 minutes old or more as being read, with no old value, until a reopened view has the new one', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.setNow(1_000_005);
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 7 });
    await settle();
    un();

    t.setNow(1_000_005 + BALANCE_INTERVAL_MS / 1000 - 1); // under 5 minutes: it still stands, and is not read again
    const un2 = t.reads.watch('EV1');
    expect(t.reads.portfolio()).toEqual({ state: 'read', value: 7, readAt: 1_000_005 });
    expect(t.client.balance).toHaveBeenCalledTimes(1);
    un2();

    t.setNow(1_000_005 + BALANCE_INTERVAL_MS / 1000); // 5 minutes: it is cleared before the read
    t.changes.length = 0;
    t.reads.watch('EV1');
    expect(t.reads.portfolio()).toEqual({ state: 'reading', value: null, readAt: null });
    expect(t.changes).toContain(null);
    expect(t.balanceCalls).toHaveLength(2);
    t.setNow(1_000_400);
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 9 });
    await settle();
    expect(t.reads.portfolio()).toEqual({ state: 'read', value: 9, readAt: 1_000_400 });
    t.reads.stop();
  });

  it('shows an old balance whose later read failed as being read too, not as the old value', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 7 });
    await settle();
    t.setNow(1_000_100);
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS);
    t.balanceCalls[1]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.portfolio()).toEqual({ state: 'failed', value: 7, readAt: 1_000_000 });
    un();
    t.setNow(1_000_000 + BALANCE_INTERVAL_MS / 1000);
    t.reads.watch('EV1');
    expect(t.reads.portfolio()).toEqual({ state: 'reading', value: null, readAt: null });
    t.reads.stop();
  });
});

describe('timers', () => {
  it('reads positions every 60 s and the balance every 5 min while watched', async () => {
    const t = setup();
    t.reads.watch('EV1');
    const answer = async () => {
      for (const c of t.balanceCalls.splice(0)) c.p.resolve({ portfolioValue: 1 });
      for (const c of t.positionCalls.splice(0)) c.p.resolve(positions());
      await settle();
    };
    await answer();
    t.client.balance.mockClear();
    t.client.positions.mockClear();

    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
      await answer();
    }
    expect(t.client.positions).toHaveBeenCalledTimes(10);
    expect(t.client.balance).toHaveBeenCalledTimes(2); // at 5 and at 10 minutes
    expect(POSITIONS_INTERVAL_MS).toBe(60_000);
    expect(BALANCE_INTERVAL_MS).toBe(300_000);
    t.reads.stop();
  });

  it('starts the balance read once for several events, and stops its timer when the last watch ends', async () => {
    const t = setup();
    const a = t.reads.watch('A');
    const b = t.reads.watch('B');
    expect(t.client.balance).toHaveBeenCalledTimes(1);
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    a();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS);
    expect(t.client.balance).toHaveBeenCalledTimes(2); // B is still watched
    b();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS * 3);
    expect(t.client.balance).toHaveBeenCalledTimes(2);
    expect(t.client.positions).toHaveBeenCalledTimes(2); // each event's first read, never answered, so its timer ticks share it
    t.reads.stop();
  });

  it('stops watching once however often the function is called, and keeps an event watched twice running', async () => {
    const t = setup();
    const first = t.reads.watch('EV1');
    const second = t.reads.watch('EV1');
    expect(t.client.positions).toHaveBeenCalledTimes(1);
    first();
    first(); // would end the second watch too if it counted twice
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    expect(t.client.positions).toHaveBeenCalledTimes(1); // the first read is still unanswered, but the timer ran
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    second();
    expect(vi.getTimerCount()).toBe(0);
    t.reads.stop();
  });

  it('does not read the balance again on reopening within its interval, and does after it', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    un();
    t.setNow(1_000_100);
    t.reads.watch('EV1');
    expect(t.client.balance).toHaveBeenCalledTimes(1);
    t.reads.stop();

    const u = setup();
    const un2 = u.reads.watch('EV1');
    u.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    un2();
    u.setNow(1_000_000 + BALANCE_INTERVAL_MS / 1000 + 1);
    u.reads.watch('EV1');
    expect(u.client.balance).toHaveBeenCalledTimes(2);
    u.reads.stop();
  });

  it('reads the balance again on reopening when its last read failed', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.reject(new Error('boom'));
    await settle();
    un();
    t.reads.watch('EV1');
    expect(t.client.balance).toHaveBeenCalledTimes(2);
    expect(t.reads.portfolio().state).toBe('failed'); // nothing old to clear: it stays failed until the new read answers
    t.reads.stop();
  });

  it('reads the balance again on reopening when its last read failed after a good one', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    t.positionCalls[0]!.p.resolve(positions());
    await settle();
    const r = t.reads.refresh('EV1');
    t.balanceCalls[1]!.p.reject(new Error('boom'));
    t.positionCalls[1]!.p.resolve(positions());
    await r;
    expect(t.reads.portfolio()).toEqual({ state: 'failed', value: 1, readAt: 1_000_000 });
    un();
    t.setNow(1_000_100);
    t.reads.watch('EV1');
    expect(t.client.balance).toHaveBeenCalledTimes(3);
    t.reads.stop();
  });

  it('counts the interval from the last good read: 299 s is recent, 300 s is not', async () => {
    for (const [after, calls] of [[299, 1], [300, 2]] as const) {
      const t = setup();
      const un = t.reads.watch('EV1');
      t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
      await settle();
      un();
      t.setNow(1_000_000 + after);
      t.reads.watch('EV1');
      expect(t.client.balance).toHaveBeenCalledTimes(calls);
      t.reads.stop();
    }
  });

  it('reads nothing and arms nothing when a timer fires although it was cleared', async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const client = { balance: vi.fn(async () => ({ portfolioValue: 1 })), positions: vi.fn(async () => positions()) };
    const reads = createAccountReads({
      client,
      readAuth: () => AUTH,
      nowSec: () => 1,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => {}, // a clear that does not stop the timer
    });
    const un = reads.watch('EV1');
    un(); // the view closed
    for (const tm of timers.splice(0)) tm.fn();
    expect(client.balance).toHaveBeenCalledTimes(1);
    expect(client.positions).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(0);

    reads.watch('EV2');
    reads.stop(); // the core stopped
    for (const tm of timers.splice(0)) tm.fn();
    expect(client.balance).toHaveBeenCalledTimes(1); // EV2's watch shared the balance read in flight, which had not answered yet
    expect(client.positions).toHaveBeenCalledTimes(2);
    expect(timers).toHaveLength(0);
  });

  it('does not let its own timers keep the process alive, and clears them with clearTimeout', async () => {
    const unref = vi.fn();
    const handles: { unref: () => void }[] = [];
    const cleared: unknown[] = [];
    vi.stubGlobal('setTimeout', () => {
      const handle = { unref };
      handles.push(handle);
      return handle;
    });
    vi.stubGlobal('clearTimeout', (h: unknown) => cleared.push(h));
    const reads = createAccountReads({ client: { balance: async () => ({ portfolioValue: 1 }), positions: async () => positions() }, readAuth: () => AUTH, nowSec: () => 1 });
    const un = reads.watch('EV1');
    expect(handles).toHaveLength(2);
    expect(unref).toHaveBeenCalledTimes(2);
    un();
    expect(cleared).toEqual(handles);
    reads.stop();
  });

  it('uses the timers it is given', async () => {
    const calls: { fn: () => void; ms: number }[] = [];
    const cleared: unknown[] = [];
    const reads = createAccountReads({
      client: { balance: async () => ({ portfolioValue: 1 }), positions: async () => positions() },
      readAuth: () => AUTH,
      nowSec: () => 1,
      setTimer: (fn, ms) => {
        calls.push({ fn, ms });
        return calls.length;
      },
      clearTimer: (h) => cleared.push(h),
    });
    const un = reads.watch('EV1');
    // The balance has not answered yet, so it is tried again every 60 s.
    expect(calls.map((c) => c.ms)).toEqual([POSITIONS_INTERVAL_MS, POSITIONS_INTERVAL_MS]);
    await settle(); // it answers: its timer is set again, to wait the 5 minutes
    expect(calls.map((c) => c.ms)).toEqual([POSITIONS_INTERVAL_MS, POSITIONS_INTERVAL_MS, BALANCE_INTERVAL_MS]);
    expect(cleared).toEqual([2]);
    un();
    expect(cleared).toHaveLength(3);
    reads.stop();
    expect(cleared).toHaveLength(3); // nothing is cleared twice
  });
});

describe('the balance read when it turns 5 minutes old', () => {
  const balanceCount = (t: ReturnType<typeof setup>) => t.client.balance.mock.calls.length;

  it('reads a balance 299 s old when it turns 300 s, 1,000 ms after a reopen, then 5 minutes later', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    un();
    t.setNow(1_000_299);
    t.reads.watch('EV1');
    expect(balanceCount(t)).toBe(1); // 299 s old: it stands, nothing is read at the reopen
    await vi.advanceTimersByTimeAsync(999);
    expect(balanceCount(t)).toBe(1);
    await vi.advanceTimersByTimeAsync(1); // the balance is 300 s old
    expect(balanceCount(t)).toBe(2);

    t.setNow(1_000_300);
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 2 });
    await settle();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS - 1);
    expect(balanceCount(t)).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(balanceCount(t)).toBe(3);
    t.reads.stop();
  });

  it('waits 60 s, not a shortened wait, on a reopen when the balance failed after a good read', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS); // the 5 min read
    t.balanceCalls[1]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.portfolio()).toEqual({ state: 'failed', value: 1, readAt: 1_000_000 });
    un();
    t.setNow(1_000_100); // 100 s old: not stale, but not read either, so it is not recent
    t.reads.watch('EV1');
    expect(balanceCount(t)).toBe(3);
    t.balanceCalls[2]!.p.reject(new Error('boom'));
    await settle();
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS - 1);
    expect(balanceCount(t)).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(balanceCount(t)).toBe(4);
    t.reads.stop();
  });

  it('waits at most the interval when the clock went backwards before the last good read', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    un();
    t.setNow(999_900); // 100 s before the read: the age is negative
    t.reads.watch('EV1');
    expect(balanceCount(t)).toBe(1);
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS - 1);
    expect(balanceCount(t)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(balanceCount(t)).toBe(2);
    t.reads.stop();
  });

  it('moves the balance timer from 5 minutes to 60 s when the key change clears a good balance', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle(); // read: the timer waits 5 minutes
    t.setKey(AUTH2);
    t.reads.keyChanged(); // reading: the timer waits 60 s from now
    expect(balanceCount(t)).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    t.balanceCalls[1]!.p.reject(new Error('boom')); // failed: the same kind of wait, left where it is
    await settle();
    await vi.advanceTimersByTimeAsync(30_000 - 1);
    expect(balanceCount(t)).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(balanceCount(t)).toBe(3);
    t.reads.stop();
  });

  it('is not pushed later by a second event view opened while the first is open', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    await settle();
    await vi.advanceTimersByTimeAsync(240_000);
    t.setNow(1_000_240); // the balance is 4 minutes old
    t.reads.watch('EV2');
    expect(balanceCount(t)).toBe(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(balanceCount(t)).toBe(1);
    await vi.advanceTimersByTimeAsync(1); // 5 minutes after its read
    expect(balanceCount(t)).toBe(2);
    t.reads.stop();
  });

  it('keeps the shortened first wait when the balance answers a different number meanwhile', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    t.positionCalls[0]!.p.resolve(positions());
    await settle();
    un();
    t.setNow(1_000_299);
    t.reads.watch('EV1'); // waits 1,000 ms for the balance's 300 s
    const refreshed = t.reads.refresh('EV1');
    expect(balanceCount(t)).toBe(2);
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 2 }); // a different number, the state still read
    t.positionCalls[t.positionCalls.length - 1]!.p.resolve(positions());
    await refreshed;
    expect(t.reads.portfolio()).toMatchObject({ state: 'read', value: 2 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(balanceCount(t)).toBe(3); // the read was not moved to a full 5 minutes away
    t.reads.stop();
  });
});

describe('no stray balance timer after the last view closes', () => {
  it('sets none when the view closed and the 5 minute read in flight then fails', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    t.positionCalls[0]!.p.resolve(positions());
    await settle();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS);
    expect(t.balanceCalls).toHaveLength(2); // the timer's read is in flight
    un();
    t.balanceCalls[1]!.p.reject(new Error('boom'));
    await settle();
    expect(t.reads.portfolio().state).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
    t.reads.stop();
  });

  it('sets none when the view closed and the 60 s retry in flight then answers', async () => {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.reject(new Error('boom'));
    await settle();
    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    expect(t.balanceCalls).toHaveLength(2); // the timer's read is in flight
    un();
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 1 });
    await settle();
    expect(t.reads.portfolio().state).toBe('read');
    expect(vi.getTimerCount()).toBe(0);
    t.reads.stop();
  });
});

describe('a refresh across a key change or a closed view', () => {
  async function answered() {
    const t = setup();
    const un = t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 1 });
    t.positionCalls[0]!.p.resolve(positions(1));
    await settle();
    return { t, un };
  }

  it('resolves with no-key for both when the key is removed, without waiting for the old requests', async () => {
    const { t } = await answered();
    let result: unknown = null;
    void t.reads.refresh('EV1').then((r) => {
      result = r;
    });
    expect(t.balanceCalls).toHaveLength(2); // both Refresh requests stay unanswered
    expect(t.positionCalls).toHaveLength(2);
    t.setKey(null);
    t.reads.keyChanged();
    await settle();
    expect(result).toEqual({ portfolio: 'no-key', positions: 'no-key' });
    t.reads.stop();
  });

  it('resolves after the new key reads when the key is swapped, with their states, and tells the listeners', async () => {
    const { t } = await answered();
    let result: unknown = null;
    void t.reads.refresh('EV1').then((r) => {
      result = r;
    });
    t.changes.length = 0;
    t.setKey(AUTH2);
    t.reads.keyChanged();
    expect(t.changes).toContain(null);
    expect(t.changes).toContain('EV1');
    expect(t.balanceCalls).toHaveLength(3);
    expect(t.positionCalls).toHaveLength(3);
    await settle();
    expect(result).toBeNull(); // the new key's reads have not answered yet

    t.balanceCalls[2]!.p.resolve({ portfolioValue: 5 });
    t.positionCalls[2]!.p.reject(new Error('boom'));
    await settle();
    expect(result).toEqual({ portfolio: 'read', positions: 'failed' });
    t.reads.stop();
  });

  it('reports no-key for both when the key is removed without a change of key and the requests then answer', async () => {
    const { t } = await answered();
    const r = t.reads.refresh('EV1');
    t.setKey(null);
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 2 });
    t.positionCalls[1]!.p.resolve(positions(1)); // the slot itself holds read, the view says no-key
    expect(await r).toEqual({ portfolio: 'no-key', positions: 'no-key' });
    t.reads.stop();
  });

  it('reports an event nobody watches as no-key when there is no key', async () => {
    const t = setup({ key: false });
    expect(await t.reads.refresh('NONE')).toEqual({ portfolio: 'no-key', positions: 'no-key' });
    expect(t.client.balance).not.toHaveBeenCalled();
    t.reads.stop();
  });

  it('wakes a Refresh when a newer Refresh replaces the read it waits for, whose request never answers', async () => {
    const { t } = await answered();
    let a: unknown = null;
    let b: unknown = null;
    void t.reads.refresh('EV1').then((r) => {
      a = r;
    });
    void t.reads.refresh('EV1').then((r) => {
      b = r;
    });
    expect(t.balanceCalls).toHaveLength(3);
    expect(t.positionCalls).toHaveLength(3);
    t.balanceCalls[2]!.p.resolve({ portfolioValue: 3 }); // the first Refresh's requests never answer
    t.positionCalls[2]!.p.resolve(positions());
    await settle();
    expect(a).toEqual({ portfolio: 'read', positions: 'read' });
    expect(b).toEqual({ portfolio: 'read', positions: 'read' });
    t.reads.stop();
  });

  it('resolves when its event view closes, without waiting for the old request, with the state of the view it read', async () => {
    const { t, un } = await answered();
    let result: unknown = null;
    void t.reads.refresh('EV1').then((r) => {
      result = r;
    });
    un(); // the positions request of the Refresh stays unanswered
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 2 });
    await settle();
    expect(result).toEqual({ portfolio: 'read', positions: 'read' });
    t.reads.stop();
  });
});

describe('telling listeners', () => {
  it('names the event whose positions changed, null for the portfolio, and not for a repeat', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 5 });
    t.positionCalls[0]!.p.resolve(positions(1));
    await settle();
    expect(t.changes).toHaveLength(2);
    expect(t.changes).toContain(null);
    expect(t.changes).toContain('EV1');
    t.changes.length = 0;

    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    t.positionCalls[1]!.p.resolve(positions(2)); // still held, answered at the same second: nothing changed
    await settle();
    expect(t.changes).toEqual([]);

    await vi.advanceTimersByTimeAsync(POSITIONS_INTERVAL_MS);
    t.positionCalls[2]!.p.resolve(positions(0)); // no longer held
    await settle();
    expect(t.changes).toEqual(['EV1']);
    t.reads.stop();
  });

  it('tells of a read with the same value but a new time, so the shown read time moves', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 5 });
    t.positionCalls[0]!.p.resolve(positions(1));
    await settle();
    t.changes.length = 0;

    t.setNow(1_000_030);
    const refreshed = t.reads.refresh('EV1');
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 5 }); // the same balance
    t.positionCalls[1]!.p.resolve(positions(2)); // still held
    await refreshed;
    expect(t.changes).toHaveLength(2);
    expect(t.changes).toContain(null);
    expect(t.changes).toContain('EV1');
    expect(t.reads.portfolio()).toEqual({ state: 'read', value: 5, readAt: 1_000_030 });
    expect(t.reads.positions('EV1')).toEqual({ state: 'read', value: true, readAt: 1_000_030 });
    t.reads.stop();
  });

  it('tells of a state change to failed, and a listener that throws does not stop the others', async () => {
    const t = setup();
    const heard: (string | null)[] = [];
    t.reads.onChange(() => {
      throw new Error('bad listener');
    });
    t.reads.onChange((e) => heard.push(e));
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.reject(new Error('boom'));
    await settle();
    expect(heard).toEqual(['EV1']);
    expect(t.log).toHaveBeenCalledTimes(2); // the failed read, and the listener that threw
    expect(t.reads.positions('EV1').state).toBe('failed');
    t.reads.stop();
  });

  it('survives a logger that throws, with the read states right and no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const balanceCalls: Pending<{ portfolioValue: number }>[] = [];
      const positionCalls: Pending<Positions>[] = [];
      const reads = createAccountReads({
        client: {
          balance: () => new Promise((resolve, reject) => balanceCalls.push({ resolve, reject })),
          positions: () => new Promise((resolve, reject) => positionCalls.push({ resolve, reject })),
        },
        readAuth: () => AUTH,
        nowSec: () => 1_000_000,
        log: () => {
          throw new Error('bad logger');
        },
      });
      reads.onChange(() => {
        throw new Error('bad listener'); // logged too, through the same logger
      });
      reads.watch('EV1');
      balanceCalls[0]!.reject(new Error('boom'));
      positionCalls[0]!.reject(new Error('boom'));
      await settle();
      await settle();
      expect(reads.portfolio().state).toBe('failed');
      expect(reads.positions('EV1').state).toBe('failed');
      // A later good answer still lands, and a refresh still resolves.
      const refreshed = reads.refresh('EV1');
      balanceCalls[1]!.resolve({ portfolioValue: 5 });
      positionCalls[1]!.resolve(positions(1));
      expect(await refreshed).toEqual({ portfolio: 'read', positions: 'read' });
      await settle();
      expect(unhandled).toEqual([]);
      reads.stop();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('keeps a good read as read when telling of it throws (a timer that cannot be set), with no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const balanceCalls: Pending<{ portfolioValue: number }>[] = [];
      let timersSet = 0;
      const log = vi.fn();
      const reads = createAccountReads({
        client: {
          balance: () => new Promise((resolve, reject) => balanceCalls.push({ resolve, reject })),
          positions: () => new Promise<Positions>(() => {}),
        },
        readAuth: () => AUTH,
        nowSec: () => 1_000_005,
        // The two timers of the view open fine; the one set when the balance has answered (the wait of 5 minutes) throws.
        setTimer: () => {
          timersSet++;
          if (timersSet > 2) throw new Error('no timer');
          return timersSet;
        },
        clearTimer: () => {},
        log,
      });
      reads.watch('EV1');
      balanceCalls[0]!.resolve({ portfolioValue: 7_000_000 });
      await settle();
      await settle();
      expect(timersSet).toBe(3);
      expect(reads.portfolio()).toEqual({ state: 'read', value: 7_000_000, readAt: 1_000_005 });
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalledWith('account reads: the balance read failed');
      expect(unhandled).toEqual([]);
      reads.stop();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('stops telling a listener that unsubscribed', async () => {
    const t = setup();
    const heard: (string | null)[] = [];
    const off = t.reads.onChange((e) => heard.push(e));
    off();
    t.reads.watch('EV1');
    t.positionCalls[0]!.p.resolve(positions(1));
    await settle();
    expect(heard).toEqual([]);
    t.reads.stop();
  });
});

describe('stop', () => {
  it('clears every timer, drops late answers, and starts no read after it', async () => {
    const t = setup();
    t.reads.watch('A');
    t.reads.watch('B');
    t.reads.stop();
    expect(vi.getTimerCount()).toBe(0);
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 9 });
    t.positionCalls[0]!.p.resolve(positions(1));
    await settle();
    expect(t.reads.portfolio().state).toBe('reading');
    expect(t.changes).toEqual([]);

    const calls = t.client.balance.mock.calls.length + t.client.positions.mock.calls.length;
    await t.reads.refresh('A');
    const unwatch = t.reads.watch('C');
    expect(vi.getTimerCount()).toBe(0); // a watch after stop arms nothing
    unwatch();
    await vi.advanceTimersByTimeAsync(BALANCE_INTERVAL_MS * 2);
    expect(t.client.balance.mock.calls.length + t.client.positions.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves a Refresh in flight without waiting for either request to answer', async () => {
    const t = setup();
    t.reads.watch('EV1');
    let done = false;
    void t.reads.refresh('EV1').then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false); // both requests are open
    t.reads.stop();
    await settle();
    expect(done).toBe(true);
  });

  it('lets a watch that was open at stop end without harm, and keeps nothing for its event', async () => {
    const t = setup();
    const unwatch = t.reads.watch('A');
    t.positionCalls[0]!.p.resolve(positions(1));
    await settle();
    t.reads.stop();
    expect(t.reads.positions('A')).toEqual({ state: 'reading', value: null, readAt: null }); // nothing is kept for an event
    expect(() => unwatch()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is idempotent', () => {
    const t = setup();
    t.reads.watch('A');
    t.reads.stop();
    expect(() => t.reads.stop()).not.toThrow();
  });
});

describe('a fill', () => {
  /** An event that was read and holds a position, with the balance read too: the state the owner sees before the fill. */
  async function holding() {
    const t = setup();
    t.reads.watch('EV1');
    t.balanceCalls[0]!.p.resolve({ portfolioValue: 5_000_000 });
    t.positionCalls[0]!.p.resolve(positions(100));
    await settle();
    expect(t.reads.positions('EV1').value).toBe(true);
    return t;
  }

  it('makes a new positions and balance read within the coalescing delay, and an answer that follows replaces the old holdsAny', async () => {
    const t = await holding();
    t.reads.onFill();
    expect(t.client.positions).toHaveBeenCalledTimes(1); // not at once: Kalshi's positions lag the fill
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS);
    expect(t.client.positions).toHaveBeenCalledTimes(2);
    expect(t.client.balance).toHaveBeenCalledTimes(2);
    expect(t.positionCalls[1]!.event).toBe('EV1');
    expect(t.positionCalls[1]!.priority).toBe(Priority.Background);
    // Until the answer comes, the old one stands as read (no flicker), then the flat answer replaces it.
    expect(t.reads.positions('EV1')).toMatchObject({ state: 'read', value: true });
    t.setNow(1_000_002);
    t.positionCalls[1]!.p.resolve(positions(0));
    t.balanceCalls[1]!.p.resolve({ portfolioValue: 5_500_000 });
    await settle();
    expect(t.reads.positions('EV1')).toEqual({ state: 'read', value: false, readAt: 1_000_002 });
    expect(t.reads.portfolio()).toMatchObject({ state: 'read', value: 5_500_000 });
    expect(t.changes.at(-1)).toBeNull();
    t.reads.stop();
  });

  it('makes one read for a burst of fills, and one more after it', async () => {
    const t = await holding();
    t.reads.onFill();
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS - 100);
    t.reads.onFill(); // each fill restarts the wait
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS - 100);
    t.reads.onFill();
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS - 100);
    expect(t.client.positions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.client.positions).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(FILL_READ_AGAIN_MS);
    expect(t.client.positions).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(FILL_READ_AGAIN_MS);
    expect(t.client.positions).toHaveBeenCalledTimes(3);
    t.reads.stop();
  });

  it('drops the answer of a read that was in flight before the fill', async () => {
    const t = setup();
    t.reads.watch('EV1');
    t.reads.onFill();
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS);
    expect(t.positionCalls).toHaveLength(2);
    t.positionCalls[0]!.p.resolve(positions(100)); // the old read, from before the fill
    await settle();
    expect(t.reads.positions('EV1').state).toBe('reading');
    t.positionCalls[1]!.p.resolve(positions(0));
    await settle();
    expect(t.reads.positions('EV1')).toMatchObject({ state: 'read', value: false });
    t.reads.stop();
  });

  it('reads nothing when no event is watched, after the last view closes, or once stopped; with no key it says no-key and makes no request', async () => {
    const t = setup();
    t.reads.onFill();
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS + FILL_READ_AGAIN_MS);
    expect(t.client.positions).not.toHaveBeenCalled();
    expect(t.client.balance).not.toHaveBeenCalled();
    const stopWatching = t.reads.watch('EV1');
    t.reads.onFill();
    stopWatching();
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS + FILL_READ_AGAIN_MS);
    expect(t.client.positions).toHaveBeenCalledTimes(1);
    t.reads.watch('EV2');
    t.reads.onFill();
    t.reads.stop();
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS + FILL_READ_AGAIN_MS);
    expect(t.client.positions).toHaveBeenCalledTimes(2); // only the two opening reads
    t.reads.onFill(); // never throws once stopped
    const u = setup({ key: false });
    u.reads.watch('EV1');
    u.reads.onFill();
    await vi.advanceTimersByTimeAsync(FILL_READ_DELAY_MS);
    expect(u.client.positions).not.toHaveBeenCalled();
    expect(u.reads.positions('EV1').state).toBe('no-key');
    u.reads.stop();
  });
});
