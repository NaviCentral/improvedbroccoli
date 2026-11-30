/**
 * The take's read-back ends its order in the store (Kenning's decision 46, the owner's decision of 2026-11-23), through the real ledger store: a filled, a partly
 * filled and a nothing-filled take each hand the tracker the step the feed's own update would give, and the row ends with the count that step carries, a later
 * feed update for the order changes nothing, an unreadable read (or the read of another order) records nothing, and the one-action Close is no longer refused
 * `in-flight` by a take that filled nothing. A take that filled (in full or in part) ends its row only once the private feed has delivered its fills (the owner's
 * decision of 2026-11-23): a background wait the page's answer does not wait for, up to `TAKE_FEED_FILL_WAIT_MS`. The real tracker queues a step and writes it asynchronously, behind the order's accepted step; here the stand-in
 * writes each step to the store as it is recorded, so the row's end is seen once the take answers. Synthetic data only.
 */
import type { TicketIntent } from '@improvedbroccoli/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOneActionClose } from '../gateway/one-action-close';
import type { PlaceResult } from '../gateway/gateway';
import type { KalshiOrder } from '../kalshi/orders';
import type { Market, MarketPosition, Positions } from '../kalshi/types';
import { LedgerStore } from '../ledger/ledger-store';
import { stepsFromFeed } from '../ledger/order-steps';
import { useTempDir } from '../test-support/temp-dir';
import { createTicketService, TAKE_FEED_FILL_WAIT_MS, type TicketServiceOptions } from './ticket-service';

const T = 'KXTEST-1';
const EV = 'KXTEST';
const KEY = '11111111-2222-4333-8444-555555555555';
const OID = 'oid-1';
const NOW = 1_800_000_000_000;
const DATE = '2027-01-15';
/** A far-side take: sell YES at the best bid (an ask on the YES book) against a held YES position. */
const TAKE: TicketIntent = { ticker: T, side: 'yes', action: 'sell', price: 4900, count: 200 };
const PLACED: PlaceResult = { kind: 'placed', orderKey: KEY, orderId: OID };

const tmp = useTempDir('improvedbroccoli-take-end-');
const opened: LedgerStore[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

const readOf = (status: 'resting' | 'canceled' | 'executed', fillCount: number): KalshiOrder => ({
  orderId: OID,
  clientOrderId: KEY,
  ticker: T,
  bookSide: 'ask',
  status,
  yesPrice: 4900,
  fillCount,
  remainingCount: 0,
  initialCount: 200,
});

/** The store holding the take as the gateway leaves it after the send: committed, then accepted. */
function storeWithTake(file = 'ledger.db'): LedgerStore {
  const store = LedgerStore.open(tmp.file(file), 'production');
  opened.push(store);
  store.commitOrder({
    orderKey: KEY,
    source: 'improvedbroccoli',
    subaccount: 0,
    ticker: T,
    eventTicker: EV,
    bookSide: 'ask',
    yesPrice: 4900,
    count: 200,
    immediateClose: false,
    maxCost: 1_000_000,
    maxFee: 10_000,
    localDate: DATE,
    atMs: NOW,
  });
  store.addOrderStep({ orderKey: KEY, kind: 'accepted', atMs: NOW + 1, orderId: OID });
  return store;
}

/** The ticket service over the store: its steps are written to the store as they are recorded (the real tracker queues them and writes them asynchronously); the read-back answers `seen`. */
function serviceOver(store: LedgerStore, seen: KalshiOrder | undefined, recorded: unknown[] = [], extra: Partial<TicketServiceOptions> = {}) {
  return createTicketService({
    gateway: { place: () => Promise.resolve(PLACED), cancel: () => Promise.resolve({ kind: 'canceled' }) },
    oneClose: { close: () => Promise.resolve({ kind: 'flat', fractionLeft: false }), putBack: () => Promise.resolve({ kind: 'none' }), offered: () => 0 },
    readOrder: () => Promise.resolve(seen),
    steps: {
      record: (steps) => {
        recorded.push(...steps);
        for (const s of steps) store.addOrderStep(s);
      },
    },
    market: () => Promise.resolve({ ticker: T, eventTicker: EV, priceRanges: [{ start: 1, end: 9999, step: 1 }] } as Market),
    feeOf: () => Promise.resolve(undefined),
    ledger: { dayCost: () => Promise.resolve(0), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve(store.openOrders()) },
    positions: () => Promise.resolve({ markets: [], events: [] }),
    account: () => 0,
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 4900, bestAsk: 5100 }),
    watchBook: () => () => {},
    onOrdersChanged: () => () => {},
    log: () => {},
    now: () => NOW + 2,
    localDate: () => DATE,
    // only the read-back's one-second wait fires (at once); a read's deadline never does
    setTimer: (fn, ms) => {
      if (ms === 1000) queueMicrotask(fn);
      return 0;
    },
    clearTimer: () => {},
    // by default the feed has delivered all of the read's fills by the time of the read-back
    feedFills: () => seen?.fillCount ?? 0,
    ...extra,
  });
}

/** The wait's 100 ms polls are held until a test lets one go (the read-back's one-second wait still fires at once); the polls set so far are counted. */
function manualPolls() {
  const waiting: Array<() => void> = [];
  let set = 0;
  return {
    setTimer: (fn: () => void, ms: number): unknown => {
      if (ms === 1000) queueMicrotask(fn);
      else if (ms === 100) {
        set++;
        waiting.push(fn);
      }
      return 0;
    },
    set: () => set,
    /** One poll's 100 ms pass. */
    tick: async (): Promise<void> => {
      for (const fn of waiting.splice(0)) fn();
      await new Promise<void>((r) => setImmediate(r));
    },
  };
}

/** The private feed's own update for the same order, as the tracker would turn it into a step. */
const feedStep = (status: 'canceled' | 'executed', fillCount: number) =>
  stepsFromFeed({ orderId: OID, clientOrderId: KEY, ticker: T, status, bookSide: 'ask', yesPrice: 4900, fillCount, remainingCount: 0, initialCount: 200 }, NOW + 5_000)[0]!;

describe('a take ends its order in the store with its read-back', () => {
  it.each([
    ['filled in full', readOf('executed', 200), 'executed', 1_010_000],
    ['partly filled', readOf('canceled', 100), 'canceled', 510_000],
    ['nothing filled', readOf('canceled', 0), 'canceled', 10_000],
  ] as const)('a take %s ends the row, once its step is written, with the figure the feed would give, and a later feed update changes nothing', async (_name, seen, state, expectedDayCost) => {
    const store = storeWithTake();
    expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY]);
    await serviceOver(store, seen).take(TAKE);
    expect(store.openOrders()).toEqual([]);
    expect(store.getOrder(KEY)?.state).toBe(state);
    const last = store.orderSteps(KEY).at(-1);
    expect(last).toMatchObject({ kind: state, orderId: OID });
    // the same as the feed's own update would leave in a store of its own: the state, the cost counted and the day's cost
    const reference = storeWithTake('reference.db');
    reference.addOrderStep(feedStep(seen.status === 'executed' ? 'executed' : 'canceled', seen.fillCount));
    expect(store.getOrder(KEY)).toEqual({ ...reference.getOrder(KEY), stateAtMs: NOW + 2 });
    expect(store.dayCost(DATE, 0)).toBe(reference.dayCost(DATE, 0));
    expect(store.dayCost(DATE, 0)).toBe(expectedDayCost);
    const rows = store.orderSteps(KEY).length;
    expect(store.addOrderStep(feedStep(seen.status === 'executed' ? 'executed' : 'canceled', seen.fillCount))).toBe('repeat');
    expect(store.orderSteps(KEY)).toHaveLength(rows);
  });

  it('records the step the feed would give, nothing more, after the feed delivered the fills', async () => {
    const recorded: unknown[] = [];
    await serviceOver(storeWithTake(), readOf('canceled', 100), recorded).take(TAKE);
    expect(recorded).toEqual([{ orderKey: KEY, kind: 'canceled', atMs: NOW + 2, orderId: OID, count: 100 }]);
  });

  it('records nothing when the read is unreadable or the order read is not the one placed: the row stays open for the lookup', async () => {
    const store = storeWithTake();
    for (const seen of [undefined, readOf('resting', 0), { ...readOf('executed', 200), orderId: 'other' }]) {
      // never a fill result, here or from another order's read: the placed order is unconfirmed
      expect(await serviceOver(store, seen).take(TAKE)).toEqual({ kind: 'unreadable', placed: true, limit: 4897 });
      expect(store.getOrder(KEY)?.state).toBe('accepted');
    }
    expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY]);
  });

  it('only a cancelled read with no fills is "nothing filled": an executed read with none, or with fewer fills than the order was placed for, is unreadable and records nothing', async () => {
    const store = storeWithTake();
    const recorded: unknown[] = [];
    for (const seen of [readOf('executed', 0), readOf('executed', 100)]) {
      expect(await serviceOver(store, seen, recorded).take(TAKE)).toEqual({ kind: 'unreadable', placed: true, limit: 4897 });
      expect(store.getOrder(KEY)?.state).toBe('accepted');
    }
    expect(recorded).toEqual([]);
    expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY]);
  });

  it('a read behind the feed records nothing (the feed has delivered more fills than the read shows), and the answer stays as the read says', async () => {
    for (const [seen, answer] of [
      [readOf('canceled', 0), { kind: 'none', limit: 4897 }],
      [readOf('canceled', 100), { kind: 'partial', filled: 100, left: 100, limit: 4897 }],
      [readOf('executed', 200), { kind: 'filled', filled: 200, left: 0, limit: 4897 }],
    ] as const) {
      const store = storeWithTake(`behind-${seen.fillCount}.db`);
      const recorded: unknown[] = [];
      const timer = manualPolls();
      expect(await serviceOver(store, seen, recorded, { feedFills: () => seen.fillCount + 50, setTimer: timer.setTimer }).take(TAKE)).toEqual(answer);
      await timer.tick();
      expect(recorded).toEqual([]);
      expect(store.getOrder(KEY)?.state).toBe('accepted');
      expect(timer.set()).toBe(0);
    }
  });

  it('a service stopped while the read-back waits between its reads reads no more', async () => {
    const store = storeWithTake();
    const readOrder = vi.fn(() => Promise.resolve(readOf('resting', 0)));
    let wake: (() => void) | undefined;
    const svc = serviceOver(store, undefined, [], {
      readOrder,
      setTimer: (fn, ms) => {
        if (ms === 1000) wake = fn;
        return 0;
      },
    });
    const taking = svc.take(TAKE);
    for (let i = 0; i < 50 && wake === undefined; i++) await new Promise<void>((r) => setImmediate(r));
    expect(wake).toBeDefined();
    expect(readOrder).toHaveBeenCalledTimes(1);
    svc.stop();
    wake!();
    expect(await taking).toEqual({ kind: 'unreadable', placed: true, limit: 4897 });
    expect(readOrder).toHaveBeenCalledTimes(1);
  });
});

describe("a take that filled waits for the private feed's fills before its end is recorded", () => {
  const POLLS = TAKE_FEED_FILL_WAIT_MS / 100;

  it('a full fill: the page is answered first, the row stays open until the feed has delivered all the fills, then it ends', async () => {
    const store = storeWithTake();
    const recorded: unknown[] = [];
    const timer = manualPolls();
    let heard = 0;
    const result = await serviceOver(store, readOf('executed', 200), recorded, { feedFills: () => heard, setTimer: timer.setTimer }).take(TAKE);
    // answered while the wait is still running
    expect(result).toEqual({ kind: 'filled', filled: 200, left: 0, limit: 4897 });
    expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY]);
    heard = 199;
    await timer.tick();
    expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY]);
    expect(recorded).toEqual([]);
    heard = 200;
    await timer.tick();
    expect(store.openOrders()).toEqual([]);
    expect(store.getOrder(KEY)?.state).toBe('executed');
    expect(recorded).toEqual([{ orderKey: KEY, kind: 'executed', atMs: NOW + 2, orderId: OID }]);
    // nothing more is polled once it ended
    const set = timer.set();
    await timer.tick();
    expect(timer.set()).toBe(set);
  });

  it("a part fill waits for its own partial count (not the whole order's), then ends with the count it carries", async () => {
    const store = storeWithTake();
    const timer = manualPolls();
    let heard = 0;
    const result = await serviceOver(store, readOf('canceled', 100), [], { feedFills: () => heard, setTimer: timer.setTimer }).take(TAKE);
    expect(result).toEqual({ kind: 'partial', filled: 100, left: 100, limit: 4897 });
    heard = 50;
    await timer.tick();
    expect(store.getOrder(KEY)?.state).toBe('accepted');
    heard = 100;
    await timer.tick();
    expect(store.getOrder(KEY)?.state).toBe('canceled');
    expect(store.dayCost(DATE, 0)).toBe(510_000);
  });

  it('fills already delivered before the read-back end it straight away, with no wait', async () => {
    const store = storeWithTake();
    const timer = manualPolls();
    await serviceOver(store, readOf('executed', 200), [], { feedFills: () => 200, setTimer: timer.setTimer }).take(TAKE);
    expect(store.openOrders()).toEqual([]);
    expect(timer.set()).toBe(0);
  });

  it('a wait that runs out records nothing, says one fixed phrase, and the row stays open', async () => {
    const store = storeWithTake();
    const recorded: unknown[] = [];
    const lines: string[] = [];
    const timer = manualPolls();
    let t = NOW + 2;
    await serviceOver(store, readOf('executed', 200), recorded, { feedFills: () => 199, setTimer: timer.setTimer, log: (l) => lines.push(l), now: () => t }).take(TAKE);
    expect(POLLS).toBe(100);
    for (let i = 0; i < POLLS; i++) {
      expect(lines).toEqual([]);
      t += 100; // the service's own clock: 100 ms between looks
      await timer.tick();
    }
    expect(timer.set()).toBe(POLLS);
    expect(lines).toEqual(["ticket: a take's fills were not heard from the feed in time; the feed or a lookup ends it"]);
    expect(recorded).toEqual([]);
    expect(store.getOrder(KEY)?.state).toBe('accepted');
    expect(store.openOrders().map((o) => o.orderKey)).toEqual([KEY]);
    // nothing polls after it gave up
    await timer.tick();
    expect(timer.set()).toBe(POLLS);
  });

  it('the wait is timed, not counted: a clock that jumps past the deadline gives up at the next look', async () => {
    const store = storeWithTake();
    const lines: string[] = [];
    const timer = manualPolls();
    let t = NOW + 2;
    await serviceOver(store, readOf('executed', 200), [], { feedFills: () => 0, setTimer: timer.setTimer, log: (l) => lines.push(l), now: () => t }).take(TAKE);
    t += TAKE_FEED_FILL_WAIT_MS;
    await timer.tick();
    expect(lines).toHaveLength(1);
    expect(timer.set()).toBe(1);
    expect(store.getOrder(KEY)?.state).toBe('accepted');
  });

  it('a timer that cannot be set (each sleep resolves at once) and a clock that stands still: the looks are capped, so the wait still ends', async () => {
    const store = storeWithTake();
    const lines: string[] = [];
    let looks = 0;
    const feedFills = (): number => {
      looks++;
      return 0;
    };
    const setTimer = (): unknown => {
      throw new Error('no timer');
    };
    await serviceOver(store, readOf('executed', 200), [], { feedFills, setTimer, log: (l) => lines.push(l), now: () => NOW + 2 }).take(TAKE);
    for (let i = 0; i < 300 && lines.length === 0; i++) await Promise.resolve();
    expect(lines).toEqual(["ticket: a take's fills were not heard from the feed in time; the feed or a lookup ends it"]);
    expect(looks).toBe(Math.ceil(TAKE_FEED_FILL_WAIT_MS / 100) + 1);
    expect(store.getOrder(KEY)?.state).toBe('accepted');
  });

  it('a nothing-filled take ends at once, looking at the feed only once (no wait)', async () => {
    const store = storeWithTake();
    const feedFills = vi.fn(() => 0);
    const timer = manualPolls();
    await serviceOver(store, readOf('canceled', 0), [], { feedFills, setTimer: timer.setTimer }).take(TAKE);
    expect(store.openOrders()).toEqual([]);
    expect(store.getOrder(KEY)?.state).toBe('canceled');
    expect(feedFills).toHaveBeenCalledTimes(1);
    expect(feedFills).toHaveBeenCalledWith(OID);
    expect(timer.set()).toBe(0);
  });

  it('a `feedFills` that throws counts as 0 (the wait goes on, then ends it once the feed has the fills)', async () => {
    const store = storeWithTake();
    const timer = manualPolls();
    let mode: 'throw' | 'full' = 'throw';
    const result = await serviceOver(store, readOf('executed', 200), [], {
      feedFills: () => {
        if (mode === 'throw') throw new Error('x');
        return 200;
      },
      setTimer: timer.setTimer,
    }).take(TAKE);
    expect(result).toEqual({ kind: 'filled', filled: 200, left: 0, limit: 4897 });
    await timer.tick();
    expect(store.getOrder(KEY)?.state).toBe('accepted');
    mode = 'full';
    await timer.tick();
    expect(store.getOrder(KEY)?.state).toBe('executed');
  });

  it('with no `feedFills` option a filled or part-filled take records nothing (the safe side)', async () => {
    for (const seen of [readOf('executed', 200), readOf('canceled', 100)]) {
      const store = storeWithTake(`nofeed-${seen.fillCount}.db`);
      const recorded: unknown[] = [];
      const timer = manualPolls();
      const result = await serviceOver(store, seen, recorded, { feedFills: undefined, setTimer: timer.setTimer }).take(TAKE);
      expect(result.kind).toBe(seen.fillCount === 200 ? 'filled' : 'partial');
      expect(recorded).toEqual([]);
      expect(store.getOrder(KEY)?.state).toBe('accepted');
      expect(timer.set()).toBe(0);
    }
  });

  it('a service stopped during the wait records nothing', async () => {
    const store = storeWithTake();
    const timer = manualPolls();
    let heard = 0;
    const svc = serviceOver(store, readOf('executed', 200), [], { feedFills: () => heard, setTimer: timer.setTimer });
    await svc.take(TAKE);
    svc.stop();
    heard = 200;
    await timer.tick();
    expect(store.getOrder(KEY)?.state).toBe('accepted');
  });
});

describe('the one-action Close after a far-side take', () => {
  const closeOver = (store: LedgerStore, place = vi.fn(() => Promise.resolve({ kind: 'not-placed', orderKey: 'close-key', code: 'x' } as PlaceResult))) =>
    createOneActionClose({
      gateway: { place, cancel: () => Promise.resolve({ kind: 'canceled' }) },
      market: () => Promise.resolve({ ticker: T, eventTicker: EV, status: 'active', lastPrice: 5000, priceRanges: [{ start: 1, end: 9999, step: 1 }] } as Market),
      account: () => 0,
      positions: () => Promise.resolve({ markets: [{ ticker: T, position: 100 } as MarketPosition], events: [] } as Positions),
      userDataTimestamp: () => Promise.resolve(NOW),
      lastFillMs: () => NOW - 1_000,
      restingOrders: () => Promise.resolve([]),
      readOrder: () => Promise.resolve(undefined),
      ledger: { openOrders: () => Promise.resolve(store.openOrders()), getOrder: (k) => Promise.resolve(store.getOrder(k)) },
      book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 5000, bestAsk: 5010 }),
      watchBook: () => () => {},
      log: () => {},
      sleep: () => Promise.resolve(),
      now: () => NOW,
    });

  it('is refused in-flight while the take is open, and no longer once its read-back has ended it nothing filled', async () => {
    const store = storeWithTake();
    // The store holds the take open and Kalshi's list never shows an immediate-or-cancel order: the Close reads it as an order in flight.
    expect(await closeOver(store).close(T)).toEqual({ kind: 'refused', reason: 'in-flight' });
    await serviceOver(store, readOf('canceled', 0)).take(TAKE);
    const place = vi.fn(() => Promise.resolve({ kind: 'not-placed', orderKey: 'close-key', code: 'x' } as PlaceResult));
    expect(await closeOver(store, place).close(T)).not.toEqual({ kind: 'refused', reason: 'in-flight' });
    // the Close got as far as its gateway's place: a throw turned into a refusal could not pass
    expect(place).toHaveBeenCalledTimes(1);
  });
});
