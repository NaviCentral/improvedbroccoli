import { describe, expect, it } from 'vitest';
import type { MoveEntry, MovePatch } from './funding-store';
import { LOOKUP_EVERY_MS, LOOKUP_WINDOW_MS, STUCK_NOTICE_MS } from './limits';
import type { FindOutcome, TransferRecord, TransferStatusRead } from './transfer-client';
import {
  LOG_ACCEPTED,
  LOG_COMPLETED,
  LOG_FAILED,
  LOG_LOOKUP_SLOW,
  LOG_LOST,
  LOG_MISMATCH,
  LOG_PENDING,
  LOG_READ_FAILED,
  LOG_TOOK,
  LOG_UNKNOWN,
  LOG_WRITE_FAILED,
  createMoveWatch,
  type Settled,
} from './watch';

const BASE_WALL = 1_700_000_000_000;
const ID = 'c1c1c1c1-0000-4000-8000-000000000001';
const TID = 'transfer-aaa';

const entry = (o: Partial<MoveEntry> = {}): MoveEntry => ({
  clientTransferId: ID,
  from: 0,
  to: 2,
  amountMicro: 5_432_100,
  localDate: '2026-11-23',
  requestedAtMs: BASE_WALL,
  why: 'order',
  state: 'accepted',
  transferId: TID,
  ...o,
});

const record = (status: TransferRecord['status'], transferId = TID): TransferRecord => ({
  transferId,
  clientTransferId: ID,
  sourceShard: 0,
  destinationShard: 2,
  amountMicro: 5_432_100,
  status,
});
const pending: TransferStatusRead = { kind: 'pending', transfer: record('pending') };
const done: TransferStatusRead = { kind: 'complete', transfer: record('complete') };
const notFound: TransferStatusRead = { kind: 'not-found' };
const failedRead: TransferStatusRead = { kind: 'failed-read', code: 'no-answer' };
const foundPending: FindOutcome = { kind: 'found', transfer: record('pending', 'transfer-bbb') };
const foundComplete: FindOutcome = { kind: 'found', transfer: record('complete', 'transfer-bbb') };
const failed: TransferStatusRead = { kind: 'failed', transfer: record('failed') };
const foundFailed: FindOutcome = { kind: 'found', transfer: record('failed', 'transfer-bbb') };
const missingWhole: FindOutcome = { kind: 'not-found', complete: true };
const missingPart: FindOutcome = { kind: 'not-found', complete: false };

/** The watch with a virtual clock, fake timers, a scripted client and an in-memory journal. */
function harness(entries: MoveEntry[] = [entry()]) {
  let mono = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 1;
  const store = new Map(entries.map((e) => [e.clientTransferId, { ...e }]));
  const updates: Array<{ id: string; patch: MovePatch }> = [];
  const logs: string[] = [];
  const ended: MoveEntry[] = [];
  const h = {
    statusAt: [] as number[],
    findAt: [] as number[],
    status: (_mono: number): TransferStatusRead => pending,
    find: (_mono: number): FindOutcome => missingWhole,
    failUpdates: 0,
    failGets: 0,
    failUnresolved: 0,
    logThrows: false,
    mismatchThrows: false,
  };
  const mismatches: MoveEntry[] = [];
  const client = {
    status: async (_transferId: string) => {
      h.statusAt.push(mono);
      return h.status(mono);
    },
    findByClientId: async (_id: string) => {
      h.findAt.push(mono);
      return h.find(mono);
    },
  };
  const storeFake = {
    get: async (id: string) => {
      if (h.failGets > 0) {
        h.failGets -= 1;
        throw new Error('read');
      }
      const e = store.get(id);
      return e && { ...e };
    },
    update: async (id: string, patch: MovePatch) => {
      if (h.failUpdates > 0) {
        h.failUpdates -= 1;
        throw new Error('write');
      }
      const e = store.get(id);
      if (!e) throw new Error('none');
      updates.push({ id, patch });
      Object.assign(e, patch);
      return { ...e };
    },
    unresolved: async () => {
      if (h.failUnresolved > 0) {
        h.failUnresolved -= 1;
        throw new Error('read');
      }
      return [...store.values()].filter((e) => ['intended', 'accepted', 'unknown'].includes(e.state)).map((e) => ({ ...e }));
    },
  };
  const watch = createMoveWatch({
    client,
    store: storeFake,
    now: () => BASE_WALL + mono,
    monoNow: () => mono,
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: mono + ms, fn });
      return id;
    },
    clearTimer: (t) => void timers.delete(t as number),
    log: (l) => {
      logs.push(l);
      if (h.logThrows) throw new Error('log');
    },
    onMismatch: (e) => {
      mismatches.push(e);
      if (h.mismatchThrows) throw new Error('listener');
    },
  });
  watch.onEnded((e) => ended.push(e));
  const flush = () => new Promise<void>((r) => setImmediate(r));
  const advance = async (ms: number) => {
    const target = mono + ms;
    for (;;) {
      await flush();
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      timers.delete(due[0]);
      mono = due[1].at;
      due[1].fn();
    }
    mono = target;
    await flush();
  };
  return { ...h, h, watch, client, store, updates, logs, ended, mismatches, advance, flush, activeTimers: () => timers.size, state: (id = ID) => store.get(id)?.state };
}

/** Tracks a promise's result without awaiting it. */
function track<T>(p: Promise<T>) {
  const t: { done: boolean; value?: T } = { done: false };
  void p.then((v) => {
    t.done = true;
    t.value = v;
  });
  return t;
}

describe('following an accepted move by its status', () => {
  it('polls it to complete, writes complete with the time, resolves settled and calls onEnded once', async () => {
    const t = harness();
    let reads = 0;
    t.h.status = () => (++reads < 3 ? pending : done);
    t.watch.follow(ID);
    const settled = track(t.watch.settled(ID));
    await t.advance(2000);
    expect(t.state()).toBe('complete');
    expect(t.updates).toEqual([{ id: ID, patch: { state: 'complete', completeAtMs: BASE_WALL + 900 } }]);
    expect(settled).toEqual({ done: true, value: 'complete' });
    expect(t.ended.map((e) => e.state)).toEqual(['complete']);
    expect(t.watch.following()).toBe(0);
    // The latency line: requested at BASE_WALL, complete 900 ms later (the production check reads it to set the order's wait).
    expect(t.logs).toEqual([LOG_COMPLETED, `${LOG_TOOK} 0.9 s from its request to complete`]);
    const calls = t.statusAt.length;
    await t.advance(60_000);
    expect(t.statusAt.length).toBe(calls); // nothing more is read once it ended
    expect(t.ended).toHaveLength(1);
  });

  it('polls every 300 ms for 3 s, every second for the next 60 s, then every 15 s, never ending while pending', async () => {
    const t = harness();
    t.watch.follow(ID);
    await t.advance(200_000);
    expect(t.statusAt.slice(0, 10)).toEqual([300, 600, 900, 1200, 1500, 1800, 2100, 2400, 2700, 3000]);
    expect(t.statusAt.slice(10, 13)).toEqual([4000, 5000, 6000]);
    expect(t.statusAt).toContain(63_000);
    expect(t.statusAt.slice(t.statusAt.indexOf(63_000))).toEqual([63_000, 78_000, 93_000, 108_000, 123_000, 138_000, 153_000, 168_000, 183_000, 198_000]);
    expect(t.watch.following()).toBe(1);
    expect(t.state()).toBe('accepted');
  });

  it('settled with a deadline resolves timeout and the watch goes on to the end', async () => {
    const t = harness();
    t.h.status = (m) => (m >= 20_000 ? done : pending);
    t.watch.follow(ID);
    const first = track(t.watch.settled(ID, 10_000));
    await t.advance(9999);
    expect(first.done).toBe(false);
    await t.advance(1);
    expect(first).toEqual({ done: true, value: 'timeout' });
    expect(t.watch.following()).toBe(1);
    const second = track(t.watch.settled(ID, 60_000));
    await t.advance(10_001);
    expect(second).toEqual({ done: true, value: 'complete' });
    expect(t.state()).toBe('complete');
  });

  it('a deadline already past resolves timeout after one look at the journal; a final entry still resolves by its state', async () => {
    const t = harness([entry({ clientTransferId: 'p' }), entry({ clientTransferId: 'c', state: 'complete', completeAtMs: 5 })]);
    expect(await t.watch.settled('p', -5)).toBe('timeout');
    expect(await t.watch.settled('c', -5)).toBe('complete');
  });

  it('a failed read changes nothing and polling goes on', async () => {
    const t = harness();
    t.h.status = (m) => (m < 3000 ? failedRead : done);
    t.watch.follow(ID);
    await t.advance(2999);
    expect(t.state()).toBe('accepted');
    expect(t.statusAt.length).toBeGreaterThanOrEqual(9);
    await t.advance(2000);
    expect(t.state()).toBe('complete');
  });
});

describe("a transfer Kalshi failed (decision 28)", () => {
  it('a status read of failed ends the move failed: written once, logged, settled failed, told to onEnded, and never read again', async () => {
    const t = harness();
    let reads = 0;
    t.h.status = () => (++reads < 3 ? pending : failed);
    t.watch.follow(ID);
    const settled = track(t.watch.settled(ID));
    await t.advance(2000);
    expect(t.updates).toEqual([{ id: ID, patch: { state: 'failed' } }]);
    expect(t.state()).toBe('failed');
    expect(settled).toEqual({ done: true, value: 'failed' });
    expect(t.ended.map((e) => e.state)).toEqual(['failed']);
    expect(t.logs).toEqual([LOG_FAILED]);
    expect(t.watch.following()).toBe(0);
    expect(t.watch.stuck()).toBe(false);
    const calls = t.statusAt.length;
    await t.advance(120_000);
    expect(t.statusAt.length).toBe(calls);
    expect(t.ended).toHaveLength(1);
  });

  it('a lookup that finds it failed ends an intended or unknown move failed, with its id, and no status poll', async () => {
    for (const state of ['intended', 'unknown'] as const) {
      const t = harness([entry({ state, transferId: undefined })]);
      t.h.find = () => foundFailed;
      t.watch.follow(ID);
      const settled = track(t.watch.settled(ID));
      await t.advance(5000);
      expect(t.updates).toEqual([{ id: ID, patch: { state: 'failed', transferId: 'transfer-bbb' } }]);
      expect(settled).toEqual({ done: true, value: 'failed' });
      expect(t.statusAt).toEqual([]);
      expect(t.findAt).toEqual([0]);
      expect(t.ended.map((e) => e.state)).toEqual(['failed']);
      expect(t.logs).toEqual([LOG_UNKNOWN, LOG_FAILED]);
    }
  });

  it('a failed write is tried again at the next tick, and the move ends failed once it is written', async () => {
    const t = harness();
    t.h.status = () => failed;
    t.h.failUpdates = 1;
    t.watch.follow(ID);
    await t.advance(2000);
    expect(t.logs).toContain(LOG_WRITE_FAILED);
    expect(t.state()).toBe('failed');
    expect(t.ended).toHaveLength(1);
  });

  it('a failed transfer that differs from the journal is reported, and the move still ends failed', async () => {
    const t = harness();
    t.h.status = () => ({ kind: 'failed', transfer: { ...record('failed'), amountMicro: 1 } });
    t.watch.follow(ID);
    await t.advance(300);
    expect(t.mismatches).toEqual([entry()]);
    expect(t.state()).toBe('failed');
    expect(t.ended).toHaveLength(1);
  });
});

describe('a not-found for an accepted id', () => {
  it('is read again 3 times, 1 s apart, before the entry becomes unknown and goes to the lookup', async () => {
    const t = harness();
    t.h.status = () => notFound;
    t.h.find = () => foundPending;
    t.watch.follow(ID);
    await t.advance(3299);
    expect(t.statusAt).toEqual([300, 1300, 2300]);
    expect(t.state()).toBe('accepted');
    expect(t.findAt).toEqual([]);
    await t.advance(1);
    expect(t.statusAt).toEqual([300, 1300, 2300, 3300]);
    expect(t.updates[0]).toEqual({ id: ID, patch: { state: 'unknown' } });
    await t.advance(0);
    expect(t.findAt).toEqual([3300]); // the lookup starts at once
    expect(t.logs).toContain(LOG_UNKNOWN);
    expect(t.state()).toBe('accepted'); // found: accepted again, with the id it was found under
    expect(t.updates[1]).toEqual({ id: ID, patch: { state: 'accepted', transferId: 'transfer-bbb' } });
  });

  it('a read that finds it in between starts the count again', async () => {
    const t = harness();
    const script = [notFound, notFound, pending, notFound, notFound, notFound];
    t.h.status = () => script.shift() ?? pending;
    t.watch.follow(ID);
    await t.advance(20_000);
    expect(t.updates).toEqual([]);
    expect(t.state()).toBe('accepted');
  });
});

describe('the lookup of an intended or unknown move', () => {
  it('finds it accepted with its id, then polls its status to complete', async () => {
    const t = harness([entry({ state: 'unknown', transferId: undefined })]);
    t.h.find = () => foundPending;
    t.h.status = (m) => (m >= 700 ? done : pending);
    t.watch.follow(ID);
    await t.advance(0);
    expect(t.findAt).toEqual([0]);
    expect(t.updates[0]).toEqual({ id: ID, patch: { state: 'accepted', transferId: 'transfer-bbb' } });
    expect(t.logs).toContain(LOG_ACCEPTED);
    await t.advance(1000);
    expect(t.statusAt).toEqual([300, 600, 900]);
    expect(t.state()).toBe('complete');
    expect(t.ended).toHaveLength(1);
    expect(t.findAt).toEqual([0]); // looked up once, not again
  });

  it('finds it complete at once: complete with its id and time, no status poll', async () => {
    const t = harness([entry({ state: 'intended', transferId: undefined })]);
    t.h.find = () => foundComplete;
    t.watch.follow(ID);
    const settled = track(t.watch.settled(ID));
    await t.advance(5000);
    expect(t.updates).toEqual([{ id: ID, patch: { state: 'complete', transferId: 'transfer-bbb', completeAtMs: BASE_WALL } }]);
    expect(settled).toEqual({ done: true, value: 'complete' });
    expect(t.statusAt).toEqual([]);
    expect(t.ended).toHaveLength(1);
  });

  it('looks every LOOKUP_EVERY_MS and becomes lost at the window end; settled says lost; it is never looked at again', async () => {
    const t = harness([entry({ state: 'intended', transferId: undefined })]);
    t.h.find = () => missingWhole;
    t.watch.follow(ID);
    const settled = track(t.watch.settled(ID));
    await t.advance(LOOKUP_WINDOW_MS - 1);
    expect(t.state()).toBe('intended');
    expect(settled.done).toBe(false);
    expect(t.findAt.slice(0, 3)).toEqual([0, LOOKUP_EVERY_MS, 2 * LOOKUP_EVERY_MS]);
    await t.advance(1);
    expect(t.state()).toBe('lost');
    expect(settled).toEqual({ done: true, value: 'lost' });
    expect(t.findAt).toHaveLength(LOOKUP_WINDOW_MS / LOOKUP_EVERY_MS + 1);
    expect(t.ended.map((e) => e.state)).toEqual(['lost']);
    expect(t.logs).toContain(LOG_LOST);
    await t.advance(300_000);
    expect(t.findAt).toHaveLength(LOOKUP_WINDOW_MS / LOOKUP_EVERY_MS + 1);
    expect(t.statusAt).toEqual([]);
    expect(t.watch.following()).toBe(0);
  });

  it('a not-found that did not read the whole list, or a failed read, is not a look: it is not lost until a whole look finds nothing', async () => {
    const t = harness([entry({ state: 'unknown', transferId: undefined })]);
    t.h.find = (m) => (m < 70_000 ? missingPart : m < 100_000 ? { kind: 'failed-read', code: 'no-answer' } : missingWhole);
    t.watch.follow(ID);
    await t.advance(104_999);
    expect(t.state()).toBe('unknown');
    expect(t.watch.following()).toBe(1);
    await t.advance(1);
    expect(t.state()).toBe('lost'); // the first look past the window (every 15 s) that reads the whole list
  });

  it('past the window a lookup that cannot read the whole list backs off to every 15 s, with one fixed-phrase log', async () => {
    const t = harness([entry({ state: 'unknown', transferId: undefined })]);
    t.h.find = () => missingPart;
    t.watch.follow(ID);
    await t.advance(LOOKUP_WINDOW_MS + 60_000);
    expect(t.findAt.filter((m) => m <= LOOKUP_WINDOW_MS)).toHaveLength(LOOKUP_WINDOW_MS / LOOKUP_EVERY_MS + 1);
    expect(t.findAt.filter((m) => m > LOOKUP_WINDOW_MS)).toEqual([75_000, 90_000, 105_000, 120_000]);
    expect(t.logs.filter((l) => l === LOG_LOOKUP_SLOW)).toHaveLength(1);
    expect(t.state()).toBe('unknown');
    t.h.find = () => foundPending; // still found when it appears
    await t.advance(15_000);
    expect(t.state()).toBe('accepted');
  });

  it('a transfer that appears late, after the window began, is still found (accepted)', async () => {
    const t = harness([entry({ state: 'unknown', transferId: undefined })]);
    t.h.find = (m) => (m >= 40_000 ? foundPending : missingWhole);
    t.watch.follow(ID);
    await t.advance(40_000);
    expect(t.state()).toBe('accepted');
  });

  it('a lost entry is not followed again, and the watch has no way to send a move', async () => {
    const t = harness([entry({ state: 'lost', transferId: undefined })]);
    t.watch.follow(ID);
    expect(await t.watch.settled(ID)).toBe('lost');
    await t.advance(120_000);
    expect(t.findAt).toEqual([]);
    expect(t.statusAt).toEqual([]);
    expect(t.ended).toEqual([]);
    expect(Object.keys(t.client).sort()).toEqual(['findByClientId', 'status']);
    expect(Object.keys(t.watch)).not.toContain('move');
  });
});

describe('resolveOnStart', () => {
  it('follows every unresolved entry and resolves once each is complete, lost or pending with a known id', async () => {
    const A = entry({ clientTransferId: 'A', transferId: 'tA' }); // accepted with an id: nothing to wait for
    const B = entry({ clientTransferId: 'B', state: 'intended', transferId: undefined }); // found accepted at once
    const C = entry({ clientTransferId: 'C', state: 'unknown', transferId: undefined }); // lost at the window's end
    const t = harness([A, B, C]);
    // B and C are told apart by the id the client is asked about.
    t.client.findByClientId = async (id: string) => {
      return id === 'B' ? foundPending : missingWhole;
    };
    const p = track(t.watch.resolveOnStart());
    await t.advance(0);
    expect(p.done).toBe(false); // C is still being looked up
    expect(t.state('B')).toBe('accepted');
    await t.advance(LOOKUP_WINDOW_MS - 1);
    expect(p.done).toBe(false);
    await t.advance(1);
    expect(t.state('C')).toBe('lost');
    expect(p.done).toBe(true);
    expect(t.watch.following()).toBe(2); // A and B are still pending and followed
  });

  it('resolves at once when every entry is accepted with its id, and with nothing unresolved', async () => {
    const t = harness([entry({ clientTransferId: 'A', transferId: 'tA' })]);
    await t.watch.resolveOnStart();
    expect(t.watch.following()).toBe(1);
    const none = harness([entry({ state: 'complete', completeAtMs: 1 })]);
    await none.watch.resolveOnStart();
    expect(none.watch.following()).toBe(0);
  });

  it('does not wait past the lookup window for a move whose list cannot be read (it goes on in the background)', async () => {
    const t = harness([entry({ state: 'unknown', transferId: undefined })]);
    t.h.find = () => missingPart;
    const p = track(t.watch.resolveOnStart());
    await t.advance(LOOKUP_WINDOW_MS - 1);
    expect(p.done).toBe(false);
    await t.advance(1);
    expect(p.done).toBe(true);
    expect(t.watch.following()).toBe(1);
    expect(t.state()).toBe('unknown');
  });

  it('an entry that is not in the journal when it is followed does not keep resolveOnStart waiting', async () => {
    const t = harness([entry({ state: 'intended', transferId: undefined })]);
    const p = track(t.watch.resolveOnStart());
    t.store.delete(ID); // gone between the unresolved list and the follow
    await t.advance(0);
    expect(p.done).toBe(true);
    expect(t.watch.following()).toBe(0);
  });

  it('an unreadable journal is tried again, not given up', async () => {
    const t = harness([entry({ state: 'intended', transferId: undefined })]);
    t.h.find = () => foundPending;
    t.h.failUnresolved = 1;
    const p = track(t.watch.resolveOnStart());
    await t.advance(999);
    expect(p.done).toBe(false);
    expect(t.logs).toContain(LOG_READ_FAILED);
    await t.advance(1);
    expect(p.done).toBe(true);
    expect(t.state()).toBe('accepted');
  });
});

describe('follow', () => {
  it('is idempotent per id: one stream of reads, one entry followed', async () => {
    const once = harness();
    once.watch.follow(ID);
    await once.advance(10_000);
    const twice = harness();
    twice.watch.follow(ID);
    twice.watch.follow(ID);
    await twice.advance(5000);
    twice.watch.follow(ID);
    expect(twice.watch.following()).toBe(1);
    await twice.advance(5000);
    expect(twice.statusAt).toEqual(once.statusAt);
  });

  it('an id not in the journal is dropped, and an ended entry followed again ends nothing twice', async () => {
    const t = harness();
    t.watch.follow('nothing');
    await t.advance(0);
    expect(t.watch.following()).toBe(0);
    t.h.status = () => done;
    t.watch.follow(ID);
    await t.advance(400);
    t.watch.follow(ID);
    await t.advance(5000);
    expect(t.ended).toHaveLength(1);
    expect(t.statusAt).toHaveLength(1);
  });
});

describe('a journal that cannot be written', () => {
  it('is tried again on the next tick and the entry is never ended in memory first', async () => {
    const t = harness();
    t.h.status = () => done;
    t.h.failUpdates = 2;
    t.watch.follow(ID);
    const settled = track(t.watch.settled(ID));
    await t.advance(300);
    expect(t.state()).toBe('accepted');
    expect(t.watch.following()).toBe(1);
    expect(t.ended).toEqual([]);
    expect(settled.done).toBe(false);
    await t.advance(1000); // second try fails too
    expect(t.state()).toBe('accepted');
    expect(t.ended).toEqual([]);
    expect(settled.done).toBe(false);
    await t.advance(1000); // third try writes
    expect(t.state()).toBe('complete');
    expect(t.ended).toHaveLength(1);
    expect(settled).toEqual({ done: true, value: 'complete' });
    expect(t.logs.filter((l) => l === LOG_WRITE_FAILED)).toHaveLength(2);
  });

  it('a lost verdict that could not be written is not final either, and the unknown mark is tried again', async () => {
    const t = harness([entry({ state: 'intended', transferId: undefined })]);
    t.h.find = () => missingWhole;
    t.h.failUpdates = 1;
    t.watch.follow(ID);
    await t.advance(LOOKUP_WINDOW_MS);
    expect(t.state()).toBe('intended');
    expect(t.watch.following()).toBe(1);
    expect(t.ended).toEqual([]);
    await t.advance(1000);
    expect(t.state()).toBe('lost');
    expect(t.ended).toHaveLength(1);
  });

  it('when the entry became final meanwhile (written by someone else), it ends quietly: settled resolves, onEnded is not called', async () => {
    const t = harness();
    t.h.status = () => done;
    t.h.failUpdates = 1;
    t.watch.follow(ID);
    const settled = track(t.watch.settled(ID));
    await t.advance(300);
    Object.assign(t.store.get(ID)!, { state: 'complete', completeAtMs: 77 });
    await t.advance(1000);
    expect(settled).toEqual({ done: true, value: 'complete' });
    expect(t.ended).toEqual([]);
    expect(t.watch.following()).toBe(0);
  });

  it('a journal read that fails when following starts is tried again', async () => {
    const t = harness();
    t.h.failGets = 1;
    t.h.status = () => done;
    t.watch.follow(ID);
    await t.advance(1300);
    expect(t.logs).toContain(LOG_READ_FAILED);
    expect(t.state()).toBe('complete');
  });
});

describe('settled by the journal', () => {
  it('resolves complete for a complete entry, lost for a lost or a refused one, failed for a failed one', async () => {
    const t = harness([
      entry({ clientTransferId: 'a', state: 'complete', completeAtMs: 1 }),
      entry({ clientTransferId: 'b', state: 'lost' }),
      entry({ clientTransferId: 'c', state: 'refused', code: 'invalid_parameters' }),
      entry({ clientTransferId: 'd', state: 'failed' }),
    ]);
    const got: Settled[] = [await t.watch.settled('a'), await t.watch.settled('b'), await t.watch.settled('c'), await t.watch.settled('d')];
    expect(got).toEqual(['complete', 'lost', 'lost', 'failed']);
  });

  it('a failed entry followed is over at once: no read of Kalshi, and no end told again', async () => {
    const t = harness([entry({ state: 'failed' })]);
    t.watch.follow(ID);
    await t.advance(60_000);
    expect(t.statusAt).toEqual([]);
    expect(t.findAt).toEqual([]);
    expect(t.ended).toEqual([]);
    expect(t.watch.following()).toBe(0);
  });

  it('the deadline timer is cleared once it resolves', async () => {
    const t = harness([entry({ state: 'complete', completeAtMs: 1 })]);
    await t.watch.settled(ID, 50_000);
    expect(t.activeTimers()).toBe(0);
  });
});

describe('stop', () => {
  it('clears every timer, answers the waiting settled with timeout, and reads nothing more', async () => {
    const t = harness([entry(), entry({ clientTransferId: 'u', state: 'unknown', transferId: undefined })]);
    t.watch.follow(ID);
    t.watch.follow('u');
    const waiting = track(t.watch.settled(ID, 100_000));
    await t.advance(1000);
    expect(t.activeTimers()).toBeGreaterThan(0);
    t.watch.stop();
    expect(t.activeTimers()).toBe(0);
    await t.flush();
    expect(waiting).toEqual({ done: true, value: 'timeout' });
    const reads = [t.statusAt.length, t.findAt.length];
    await t.advance(200_000);
    expect([t.statusAt.length, t.findAt.length]).toEqual(reads);
    expect(t.activeTimers()).toBe(0);
    expect(await t.watch.settled(ID)).toBe('timeout');
  });

  it('a read still in flight when it stops writes nothing and starts no timer', async () => {
    const t = harness();
    let release!: () => void;
    t.client.status = async () => {
      await new Promise<void>((r) => (release = r));
      return done;
    };
    t.watch.follow(ID);
    await t.advance(300);
    t.watch.stop();
    release();
    await t.flush();
    expect(t.updates).toEqual([]);
    expect(t.activeTimers()).toBe(0);
  });
});

describe('stuck', () => {
  it('is true once an accepted move has been pending longer than STUCK_NOTICE_MS, and false when it ends', async () => {
    const t = harness();
    t.watch.follow(ID);
    await t.advance(STUCK_NOTICE_MS - 60_000);
    expect(t.watch.stuck()).toBe(false);
    await t.advance(120_000);
    expect(t.watch.stuck()).toBe(true);
    expect(t.logs.filter((l) => l === LOG_PENDING)).toHaveLength(1);
    t.h.status = () => done;
    await t.advance(20_000);
    expect(t.watch.stuck()).toBe(false);
  });

  it('counts from the journal time of the request after a restart, and not for a move being looked up', async () => {
    const t = harness([entry({ requestedAtMs: BASE_WALL - STUCK_NOTICE_MS - 1 })]);
    t.watch.follow(ID);
    await t.advance(0);
    expect(t.watch.stuck()).toBe(true);
    const u = harness([entry({ state: 'unknown', transferId: undefined, requestedAtMs: BASE_WALL - STUCK_NOTICE_MS - 1 })]);
    u.watch.follow(ID);
    await u.advance(0);
    expect(u.watch.stuck()).toBe(false);
  });
});

describe('a transfer that differs from the journal', () => {
  it('a status read that shows another amount, source or destination is reported once, logged, and still followed to complete', async () => {
    const t = harness();
    t.h.status = (m) => (m < 1000 ? { kind: 'pending', transfer: { ...record('pending'), amountMicro: 9_000_000 } } : { kind: 'complete', transfer: { ...record('complete'), destinationShard: 3 } });
    t.watch.follow(ID);
    await t.advance(2000);
    expect(t.mismatches).toEqual([entry()]);
    expect(t.logs.filter((l) => l === LOG_MISMATCH)).toHaveLength(1);
    expect(t.state()).toBe('complete');
    expect(t.ended).toHaveLength(1);
  });

  it('a lookup that finds it with another source is reported and the move goes on as accepted', async () => {
    const t = harness([entry({ state: 'unknown', transferId: undefined })]);
    t.h.find = () => ({ kind: 'found', transfer: { ...record('pending', 'transfer-bbb'), sourceShard: 3 } });
    t.watch.follow(ID);
    await t.advance(0);
    expect(t.mismatches).toHaveLength(1);
    expect(t.mismatches[0]!.clientTransferId).toBe(ID);
    expect(t.state()).toBe('accepted');
  });

  it('a transfer that matches reports nothing, and a listener that throws changes nothing', async () => {
    const ok = harness();
    ok.h.status = () => done;
    ok.watch.follow(ID);
    await ok.advance(300);
    expect(ok.mismatches).toEqual([]);
    expect(ok.logs).not.toContain(LOG_MISMATCH);

    const bad = harness();
    bad.h.mismatchThrows = true;
    bad.h.status = () => ({ kind: 'complete', transfer: { ...record('complete'), amountMicro: 1 } });
    bad.watch.follow(ID);
    await bad.advance(300);
    expect(bad.mismatches).toHaveLength(1);
    expect(bad.state()).toBe('complete');
    expect(bad.ended).toHaveLength(1);
  });
});

describe('a log that throws', () => {
  it('never keeps a move from ending: the entry is written, finished and announced', async () => {
    const t = harness();
    t.h.logThrows = true;
    t.h.status = () => done;
    t.watch.follow(ID);
    const settled = track(t.watch.settled(ID));
    await t.advance(300);
    expect(t.state()).toBe('complete');
    expect(settled).toEqual({ done: true, value: 'complete' });
    expect(t.ended).toHaveLength(1);
    expect(t.watch.following()).toBe(0);
  });
});

describe('onEnded and the log', () => {
  it('a listener that throws changes nothing; every listener hears the entry as it ended', async () => {
    const t = harness();
    t.h.status = () => done;
    const heard: MoveEntry[] = [];
    t.watch.onEnded(() => {
      throw new Error('listener');
    });
    t.watch.onEnded((e) => heard.push(e));
    t.watch.follow(ID);
    await t.advance(300);
    expect(t.state()).toBe('complete');
    expect(heard).toEqual([{ ...entry(), state: 'complete', completeAtMs: BASE_WALL + 300 }]);
  });

  it('log lines are fixed phrases: no id, amount, transfer id or shard', async () => {
    const t = harness([entry(), entry({ clientTransferId: 'zz-second', state: 'intended', transferId: undefined, amountMicro: 7_654_300 })]);
    const script = [notFound, notFound, notFound, notFound];
    t.client.status = async () => {
      t.statusAt.push(0);
      return script.shift() ?? done;
    };
    t.client.findByClientId = async (id: string) => (id === ID ? foundPending : missingWhole);
    t.h.failUpdates = 1;
    t.watch.follow(ID);
    t.watch.follow('zz-second');
    await t.advance(LOOKUP_WINDOW_MS + 20_000);
    expect(t.logs.length).toBeGreaterThan(3);
    const allowed = new Set([LOG_ACCEPTED, LOG_COMPLETED, LOG_LOOKUP_SLOW, LOG_LOST, LOG_MISMATCH, LOG_PENDING, LOG_READ_FAILED, LOG_UNKNOWN, LOG_WRITE_FAILED]);
    for (const line of t.logs) {
      expect(allowed.has(line) || /^funding: a move took \d+\.\d s from its request to complete$/.test(line)).toBe(true);
      expect(line.startsWith('funding: ')).toBe(true);
      expect(line).not.toMatch(/c1c1|transfer-|zz-second|5432100|7654300|\d{4,}/);
    }
  });
});
