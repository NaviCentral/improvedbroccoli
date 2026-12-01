/**
 * The never-flip guard after fills (GUARDED: part of the order gateway's never-flip rule; step 9d-iii, KaDesk's decision 45 point 7; docs/positions.md,
 * "Never flip a position"; docs/order-entry.md, "As built (step 9b-ii)").
 *
 * The gateway keeps the far side's orders (the asks for a YES position, the bids for a NO one) no larger than the position when an order is
 * placed. A fill that shrinks the position afterwards can leave those orders past it, so that one more fill would flip the position. This
 * watches for fills and, in a market where the far-side orders (resting and in flight, improvedbroccoli's and not) are larger than the position,
 * cancels improvedbroccoli's own far-side resting orders, newest first, until they fit. It cancels only improvedbroccoli's own orders, through the gateway's
 * cancel (which refuses any other), and places nothing: an order improvedbroccoli didn't place is never touched, and one line says so when such orders
 * alone keep the market over.
 *
 * A fill, or an order update with a fill, in a market where the store holds an open order of improvedbroccoli's is checked after a short debounce
 * (a burst of fills is one check). A start or reconnect of the private feed checks every such market once the order reconciler is ready.
 * One market is checked at a time. A check waits until Kalshi's portfolio has caught up with the fill floor (the gateway's own margin), reads
 * the event's positions, Kalshi's resting orders for the event (de-duplicated by order ID across the pages) and the store's open orders, and
 * skips while a press of the kill switch is under way (stopping: the sweep has improvedbroccoli's orders). A read, a page or a cancel that
 * doesn't come through is tried again later: never a guess. Its lines are fixed phrases with at most counts: never a key, a ticker, an ID, a price or an error's text. Nothing here throws.
 *
 * An excess made only by improvedbroccoli's own orders in flight (Kalshi's listed far-side orders alone fit the position) cancels nothing: an order
 * not yet listed never costs a resting one its place. The market is checked again in FLIP_RECHECK_MS, when the order in flight has listed
 * (and is then cancellable) or the order lookup has settled it. With the listed orders over as well, improvedbroccoli's own listed orders are
 * cancelled newest first (through the store's own key for each) until the total fits; if its orders in flight still keep it over, the market
 * is checked again, and the "placed elsewhere" line is said only when none of improvedbroccoli's orders (listed or in flight) is left there.
 *
 * Retries are bounded: a market counts its consecutive rounds that ended in a retry (a read that failed or wasn't whole, a cancel not
 * confirmed, an excess waiting on orders in flight); after FLIP_RETRIES of them in a row one line is said and the market is dropped until
 * the next fill or reconnect (which start the count afresh). A round that ends without a retry resets the count. After a start or
 * reconnect, an order reconciler that isn't ready within FLIP_READY_TRIES is said once and the markets are checked anyway (the guard's own
 * reads don't depend on it, and an order not yet settled never causes a cancel).
 *
 * It works in the trading account only (step 12b, KaDesk's decision 57): `account()` is asked at each check, and every read (the positions, Kalshi's
 * resting orders) and the store's improvedbroccoli-open-order filter name that account. With no account (undefined, a throw or anything but an integer
 * 0 to 63) nothing is checked that time and one line says so, until an account is read again.
 */
import type { CommittedOrder } from '../ledger/types';
import type { OrderClient, KalshiOrder } from '../kalshi/orders';
import type { Positions } from '../kalshi/types';
import { farSide } from './exposure';
import { FILL_MARGIN_MS, type CancelResult } from './gateway';

/** A fill's check waits this long, so a burst of fills is one check. */
export const FLIP_DEBOUNCE_MS = 500;
/** Kalshi's portfolio caught up with the fill floor: tried every second, up to 30 s. */
export const FLIP_CATCH_UP_TRIES = 30;
/** A cancel not confirmed, or a read that failed: the market is checked again. */
export const FLIP_RECHECK_MS = 5_000;
/** After a start or reconnect: wait for the order reconciler, every second, up to 60 s. */
export const FLIP_READY_TRIES = 60;
/** Kalshi's resting orders, 1000 a page, as the gateway reads them. */
export const FLIP_PAGES = 5;
/** A market's consecutive rounds that ended in a retry, before it is dropped until the next fill or reconnect. */
export const FLIP_RETRIES = 12;

const PAGE_LIMIT = 1000;
const EVERY_SECOND_MS = 1_000;

export interface FlipGuardOptions {
  /** The trading account's reads, as the gateway's `portfolio` option. */
  portfolio: { positions(eventTicker: string, subaccount: number): Promise<Positions>; userDataTimestamp(): Promise<number> };
  /**
   * The trading account (an integer 0 to 63), asked at each check. Undefined, a throw or anything else checks nothing that time: no order
   * can be placed without an account, and an order of another account is never the guard's to cancel.
   */
  account: () => number | undefined;
  orders: Pick<OrderClient, 'getOrders'>;
  ledger: { openOrders(): Promise<CommittedOrder[]> };
  /** The gateway's cancel (improvedbroccoli's own orders only; it refuses any other). */
  cancel: (orderKey: string) => Promise<CancelResult>;
  /** The fill floor the gateway uses (`lastFillMs`); throws while the fills aren't heard. */
  lastFillMs: () => number;
  /** Whether a press of the kill switch is under way (the core's stopping state; anything but a plain false is stopping). */
  stopping: () => boolean;
  /** Whether the order reconciler is ready (the gateway's `ordersChecked`). */
  ordersChecked: () => boolean;
  log: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface FlipGuard {
  /** A fill, or an order update with a fill, in this market: check it after FLIP_DEBOUNCE_MS. Never throws. */
  afterFill(ticker: string): void;
  /** The private feed started or reconnected: once the reconciler is ready, check every market where improvedbroccoli has a far-side order. */
  recheckAll(): void;
  stop(): void;
}

const LINE_GAVE_UP = "never-flip: Kalshi's portfolio did not catch up with a fill; the market is checked again at the next fill";
const LINE_ELSEWHERE = "never-flip: an order placed elsewhere keeps a position's closing orders past it; cancel it on Kalshi's site";
const LINE_STUCK = 'never-flip: a market could not be read or settled; it is checked again at the next fill';
const LINE_NOT_READY = 'never-flip: the order reconciler is not ready; checking anyway';
const lineCancelled =(n: number): string => `never-flip: ${n} of improvedbroccoli's orders cancelled after a fill, so no position can flip`;

const LINE_NO_ACCOUNT = 'never-flip: there is no trading account; nothing is checked until there is one';

/** An open order of improvedbroccoli's, on the trading account, in a state the guard looks at. */
function isOpenOfImprovedbroccoli(order: CommittedOrder, account: number): boolean {
  return (
    order.source === 'improvedbroccoli' &&
    order.subaccount === account &&
    (order.state === 'accepted' || order.state === 'cancel-asked' || order.state === 'unknown' || order.state === 'committed')
  );
}

export function createFlipGuard(o: FlipGuardOptions): FlipGuard {
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number): unknown => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  });
  const clearTimer = o.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let stopped = false;
  const timers = new Set<unknown>();
  const events = new Map<string, string>(); // market -> its event ticker, from the open order that named it
  const debouncing = new Set<string>(); // markets whose fill is being taken up (the store read, then the debounce)
  const retries = new Map<string, unknown>(); // market -> its pending timer for a later check
  const queued = new Set<string>(); // markets waiting in the queue (not the one being checked)
  const queue: string[] = [];
  const tries = new Map<string, number>(); // market -> failed catch-up tries since its last fill
  const rounds = new Map<string, number>(); // market -> consecutive rounds that ended in a retry
  const said = new Set<string>(); // markets whose "placed elsewhere" line has been said and not yet cleared
  let running = false;
  let readyWait: unknown;
  let readyWaiting = false;

  const say = (line: string): void => {
    if (stopped) return;
    try {
      o.log(line);
    } catch {
      // a log that throws is not the guard's concern
    }
  };

  let saidNoAccount = false; // the "no trading account" line is said once until an account is read again

  /** The trading account, or undefined (with its one line) when it is undefined, throws or is not an integer 0 to 63. */
  const accountNow = (): number | undefined => {
    let account: unknown;
    try {
      account = o.account();
    } catch {
      account = undefined;
    }
    if (typeof account === 'number' && Number.isInteger(account) && account >= 0 && account <= 63) {
      saidNoAccount = false;
      return account;
    }
    if (!saidNoAccount) {
      saidNoAccount = true;
      say(LINE_NO_ACCOUNT);
    }
    return undefined;
  };

  /** A timer that is forgotten when it fires and cleared at stop. Undefined when the timer could not be set. */
  const after = (ms: number, fn: () => void): unknown => {
    if (stopped) return undefined;
    let handle: unknown;
    try {
      handle = setTimer(() => {
        timers.delete(handle);
        if (stopped) return;
        try {
          fn();
        } catch {
          // never throws
        }
      }, ms);
    } catch {
      return undefined;
    }
    timers.add(handle);
    return handle;
  };

  const cancelTimer = (handle: unknown): void => {
    if (handle === undefined) return;
    timers.delete(handle);
    try {
      clearTimer(handle);
    } catch {
      // dropped either way
    }
  };

  /** `fresh`: a fill or a reconnect asked for it, so the market's rounds and catch-up tries start afresh; a retry's own timer is not fresh. */
  const enqueue = (ticker: string, eventTicker: string, fresh = false): void => {
    if (stopped) return;
    if (fresh) {
      rounds.delete(ticker);
      tries.delete(ticker);
    }
    events.set(ticker, eventTicker);
    const pending = retries.get(ticker);
    if (pending !== undefined) {
      cancelTimer(pending);
      retries.delete(ticker);
    }
    if (queued.has(ticker)) return;
    queued.add(ticker);
    queue.push(ticker);
    void pump();
  };

  /** The market is checked again later (replacing any later check already waiting). */
  const retryIn = (ticker: string, ms: number): void => {
    if (stopped) return;
    const pending = retries.get(ticker);
    if (pending !== undefined) cancelTimer(pending);
    const handle = after(ms, () => {
      retries.delete(ticker);
      const eventTicker = events.get(ticker);
      if (eventTicker !== undefined) enqueue(ticker, eventTicker);
    });
    if (handle !== undefined) retries.set(ticker, handle);
  };

  /** A round ended in a retry: the market is checked again in FLIP_RECHECK_MS, until FLIP_RETRIES of them in a row. */
  const retryRound = (ticker: string): void => {
    if (stopped) return;
    const n = (rounds.get(ticker) ?? 0) + 1;
    if (n >= FLIP_RETRIES) {
      rounds.delete(ticker);
      say(LINE_STUCK);
      return;
    }
    rounds.set(ticker, n);
    retryIn(ticker, FLIP_RECHECK_MS);
  };

  const isStopping = (): boolean => {
    try {
      return o.stopping() !== false;
    } catch {
      return true;
    }
  };

  /** Kalshi's resting orders for the event, page by page; undefined when the list can't be read whole. */
  const restingOrders = async (eventTicker: string, account: number): Promise<KalshiOrder[] | undefined> => {
    const out: KalshiOrder[] = [];
    const ids = new Set<string>(); // an order a page repeats counts once
    const seen = new Set<string>();
    let cursor = '';
    for (let page = 0; page < FLIP_PAGES; page++) {
      let read: Awaited<ReturnType<OrderClient['getOrders']>>;
      try {
        read = await o.orders.getOrders({
          eventTicker,
          status: 'resting',
          subaccount: account,
          limit: PAGE_LIMIT,
          ...(cursor === '' ? {} : { cursor }),
        });
      } catch {
        return undefined;
      }
      if (stopped) return undefined;
      if (typeof read !== 'object' || read === null || read.kind !== 'ok' || read.skipped > 0 || !Array.isArray(read.orders)) return undefined;
      for (const order of read.orders) {
        if (typeof order === 'object' && order !== null && typeof order.orderId === 'string') {
          if (ids.has(order.orderId)) continue;
          ids.add(order.orderId);
        }
        out.push(order);
      }
      if (typeof read.cursor !== 'string' || read.cursor === '') return out;
      if (seen.has(read.cursor)) return undefined; // it would page for ever
      seen.add(read.cursor);
      cursor = read.cursor;
    }
    return undefined; // more pages than the guard reads
  };

  /** The market's signed position from the event's positions, 0 when it isn't listed; undefined when the read can't be used. */
  const positionOf = (read: Positions, ticker: string): number | undefined => {
    if (typeof read !== 'object' || read === null || !Array.isArray(read.markets)) return undefined;
    let found = 0;
    let n = 0;
    for (const p of read.markets) {
      if (typeof p !== 'object' || p === null || typeof p.ticker !== 'string' || !Number.isSafeInteger(p.position)) return undefined;
      if (p.ticker === ticker) {
        found = p.position;
        n++;
      }
    }
    return n > 1 ? undefined : found;
  };

  /** Whether Kalshi's portfolio has caught up with the fill floor; false when anything can't be told. */
  const caughtUp = async (): Promise<boolean> => {
    let asOf: number;
    try {
      asOf = await o.portfolio.userDataTimestamp();
    } catch {
      return false;
    }
    if (stopped) return false;
    if (typeof asOf !== 'number' || !Number.isFinite(asOf)) return false;
    let floor: number;
    try {
      floor = o.lastFillMs();
    } catch {
      return false;
    }
    if (typeof floor !== 'number' || !Number.isFinite(floor)) return false;
    return asOf >= floor + FILL_MARGIN_MS;
  };

  /**
   * One round of a market's check: 'retry' when it should be tried again in FLIP_RECHECK_MS (counted), 'catching-up' when the catch-up's own
   * try is set up (not counted), 'done' otherwise (which resets the count). Never throws out of what it reads; the caller sets up the retry.
   */
  const checkOnce = async (ticker: string): Promise<'retry' | 'catching-up' | 'done'> => {
    const eventTicker = events.get(ticker);
    if (eventTicker === undefined) return 'done';

    // 0. The trading account, read once for this check: with none, nothing is checked (and no order can have been placed).
    const account = accountNow();
    if (account === undefined) return 'done';

    // 1. Stopping (a press of the kill switch under way): the sweep has improvedbroccoli's orders.
    if (isStopping()) return 'done';

    // 2. Caught up with the fills.
    if (!(await caughtUp())) {
      if (stopped) return 'done';
      const n = (tries.get(ticker) ?? 0) + 1;
      if (n >= FLIP_CATCH_UP_TRIES) {
        tries.delete(ticker);
        say(LINE_GAVE_UP);
        return 'done';
      }
      tries.set(ticker, n);
      retryIn(ticker, EVERY_SECOND_MS);
      return 'catching-up';
    }
    tries.delete(ticker);

    // 3. The reads.
    let position: number | undefined;
    try {
      position = positionOf(await o.portfolio.positions(eventTicker, account), ticker);
    } catch {
      position = undefined;
    }
    if (stopped) return 'done';
    if (position === undefined) return 'retry';
    const listed = await restingOrders(eventTicker, account);
    if (stopped) return 'done';
    if (listed === undefined) return 'retry';
    let open: CommittedOrder[];
    try {
      open = await o.ledger.openOrders();
    } catch {
      return 'retry';
    }
    if (stopped) return 'done';
    if (!Array.isArray(open)) return 'retry';

    // 4. The far side. A flat market has none.
    const far = farSide(position);
    if (far === undefined) {
      said.delete(ticker);
      return 'done';
    }
    const size = Math.abs(position);

    // 5. The far-side total: Kalshi's resting orders there, and improvedbroccoli's in flight (the store's, neither list shows).
    const inMarket = listed.filter((k) => k.ticker === ticker && k.bookSide === far);
    const listedIds = new Set<string>();
    const listedKeys = new Set<string>();
    for (const k of listed) {
      listedIds.add(k.orderId);
      if (typeof k.clientOrderId === 'string' && k.clientOrderId !== '') listedKeys.add(k.clientOrderId.toLowerCase());
    }
    let listedFar = 0; // Kalshi's listed far-side orders, improvedbroccoli's and not
    for (const k of inMarket) listedFar += k.remainingCount;
    let inFlight = 0; // improvedbroccoli's orders in flight on the far side
    const mine = new Map<string, { key: string; at: number }>(); // improvedbroccoli's orders, by lower-case key -> the store's own key and time
    for (const c of open) {
      if (c.source !== 'improvedbroccoli' || c.subaccount !== account) continue;
      mine.set(c.orderKey.toLowerCase(), { key: c.orderKey, at: c.committedAtMs });
      if (
        c.ticker === ticker &&
        c.bookSide === far &&
        !listedKeys.has(c.orderKey.toLowerCase()) &&
        (c.orderId === undefined || !listedIds.has(c.orderId))
      ) {
        inFlight += Math.max(c.count, c.largestCount);
      }
    }
    let total = listedFar + inFlight;
    if (total <= size) {
      said.delete(ticker);
      return 'done';
    }

    // The excess is only from improvedbroccoli's orders in flight: nothing is cancelled for an order not yet listed. It either lists (and is then
    // cancellable) or the order lookup settles it; the market is checked again.
    if (listedFar <= size) return 'retry';

    // 6. Over: improvedbroccoli's own far-side resting orders, newest first, one at a time, until the total fits or none is left.
    const own = inMarket
      .filter((k) => typeof k.clientOrderId === 'string' && mine.has(k.clientOrderId.toLowerCase()))
      .map((k) => {
        const m = mine.get(k.clientOrderId.toLowerCase()) as { key: string; at: number };
        return { key: m.key, remaining: k.remainingCount, at: m.at };
      })
      .sort((a, b) => b.at - a.at);
    let cancelled = 0;
    let unconfirmed = false;
    for (const order of own) {
      if (total <= size) break;
      let result: CancelResult;
      try {
        result = await o.cancel(order.key);
      } catch {
        result = { kind: 'not-confirmed' };
      }
      if (stopped) return 'done';
      if (result.kind === 'canceled') {
        cancelled++;
        total -= order.remaining;
      } else {
        unconfirmed = true;
        break;
      }
    }
    if (cancelled > 0) say(lineCancelled(cancelled));
    if (unconfirmed) return 'retry';

    // 7. Still over with none of improvedbroccoli's listed orders left to cancel: improvedbroccoli's orders in flight keep it over (checked again), or only
    // orders placed elsewhere do (said once).
    if (total > size) {
      if (inFlight > 0) return 'retry';
      if (!said.has(ticker)) {
        said.add(ticker);
        say(LINE_ELSEWHERE);
      }
    } else {
      said.delete(ticker);
    }
    return 'done';
  };

  /** One market's check, and the retry it ends in. Never throws. */
  const check = async (ticker: string): Promise<void> => {
    const outcome = await checkOnce(ticker);
    if (stopped) return;
    if (outcome === 'retry') retryRound(ticker);
    else if (outcome === 'done') rounds.delete(ticker);
  };

  /** The queue, one market's check at a time. */
  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (!stopped) {
        const ticker = queue.shift();
        if (ticker === undefined) break;
        queued.delete(ticker);
        try {
          await check(ticker);
        } catch {
          // a check that fails is tried again (a counted retry)
          retryRound(ticker);
        }
      }
    } finally {
      running = false;
    }
  }

  /** Takes up a fill: the market's event from the store's open order of improvedbroccoli's in it, then the debounce, then the queue. */
  const takeUp = (ticker: string): void => {
    void (async (): Promise<void> => {
      try {
        let open: CommittedOrder[];
        try {
          open = await o.ledger.openOrders();
        } catch {
          // the store could not be read: the fill is taken up again later
          debouncing.delete(ticker);
          if (!stopped) {
            after(FLIP_RECHECK_MS, () => {
              if (!debouncing.has(ticker)) {
                debouncing.add(ticker);
                takeUp(ticker);
              }
            });
          }
          return;
        }
        if (stopped) return;
        const account = accountNow();
        const order = account !== undefined && Array.isArray(open) ? open.find((c) => isOpenOfImprovedbroccoli(c, account) && c.ticker === ticker) : undefined;
        if (order === undefined) {
          debouncing.delete(ticker);
          return; // none of improvedbroccoli's here: nothing to do
        }
        const eventTicker = order.eventTicker;
        const handle = after(FLIP_DEBOUNCE_MS, () => {
          debouncing.delete(ticker);
          enqueue(ticker, eventTicker, true);
        });
        if (handle === undefined) debouncing.delete(ticker);
      } catch {
        // nothing rejects out of here; the next fill takes the market up again
        debouncing.delete(ticker);
      }
    })();
  };

  /** Waits for the order reconciler (every second, up to FLIP_READY_TRIES), then queues every market where the store holds an open order of improvedbroccoli's. */
  const waitThenRecheck = (attempt: number): void => {
    if (stopped) return;
    void (async (): Promise<void> => {
      try {
        let ready = false;
        try {
          ready = o.ordersChecked() === true;
        } catch {
          ready = false;
        }
        const last = attempt + 1 >= FLIP_READY_TRIES;
        if (!ready && !last) {
          readyWait = after(EVERY_SECOND_MS, () => waitThenRecheck(attempt + 1));
          return;
        }
        // Ready, or out of tries: the markets are checked anyway (the guard's reads don't depend on the reconciler).
        if (!ready) say(LINE_NOT_READY);
        let open: CommittedOrder[] | undefined;
        try {
          open = await o.ledger.openOrders();
        } catch {
          open = undefined; // the store could not be read
        }
        if (stopped) return;
        if (open !== undefined && Array.isArray(open)) {
          readyWaiting = false;
          readyWait = undefined;
          const markets = new Map<string, string>();
          const account = accountNow();
          if (account !== undefined) {
            for (const c of open) {
              if (isOpenOfImprovedbroccoli(c, account) && !markets.has(c.ticker)) markets.set(c.ticker, c.eventTicker);
            }
          }
          for (const [ticker, eventTicker] of markets) enqueue(ticker, eventTicker, true);
          return;
        }
        if (last) {
          readyWaiting = false;
          readyWait = undefined;
          return;
        }
        readyWait = after(EVERY_SECOND_MS, () => waitThenRecheck(attempt + 1));
      } catch {
        // nothing rejects out of here; the next start or reconnect begins again
        readyWaiting = false;
        readyWait = undefined;
      }
    })();
  };

  return {
    afterFill(ticker: string): void {
      try {
        if (stopped || typeof ticker !== 'string' || ticker === '') return;
        if (debouncing.has(ticker)) return; // its check is already on the way
        debouncing.add(ticker);
        takeUp(ticker);
      } catch {
        // never throws
      }
    },
    recheckAll(): void {
      try {
        if (stopped) return;
        if (readyWaiting) cancelTimer(readyWait); // a new start or reconnect begins the wait again
        readyWaiting = true;
        readyWait = undefined;
        waitThenRecheck(0);
      } catch {
        // never throws
      }
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      for (const handle of [...timers]) {
        try {
          clearTimer(handle);
        } catch {
          // stopped either way
        }
      }
      timers.clear();
      retries.clear();
      rounds.clear();
      debouncing.clear();
      queued.clear();
      queue.length = 0;
    },
  };
}
