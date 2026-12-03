/**
 * The account view (step 14, the read-only account panel; read-only since decision 53, which also made every order the account's: nothing here
 * places or cancels, and no order is told apart by what placed it). One read loop shared by every subscriber, over the trading account only
 * (`account()`, read once at each read):
 * - **orders:** Kalshi's resting orders of the account (its own list is the source; an order whose `subaccount` is given and isn't the account is
 *   dropped, and so is one not resting), newest created first, the first `ACCOUNT_ORDERS_MAX`; `ordersCount` counts them all. Each carries
 *   Kalshi's order ID, its ticker, $0.0001 YES prices and 0.01-contract counts; `count` is what remains to fill.
 * - **positions:** every non-zero position, by ticker, at most `ACCOUNT_POSITIONS_MAX`.
 * - **balance:** Kalshi's cash and portfolio value from the core's one balance read (`balance()`, given by the wiring; asked at each read), with when it was read: null for no
 *   good read, no key or a failed read. It is not a part of the read above: nothing is asked of Kalshi here, and it has no deadline or log line.
 * - **the perps account** (the chart-first window's step 3b; Kalshi's margin account, every subaccount's, `perps()`, asked at each read): three more
 *   parts, `perps positions` (every non-zero position, by ticker then subaccount, at most `ACCOUNT_POSITIONS_MAX`), `perps orders` (the resting
 *   orders with something left to fill, newest created first, the first `ACCOUNT_ORDERS_MAX`, all counted) and `perps balance` (each subaccount's
 *   `account_equity`, summed). While `perps()` gives no reads (the core's perps client isn't built) they are skipped, as with no read key.
 *
 * A part whose prerequisite isn't ready when its read is made (`ready()`, which throwing counts as not ready: every part needs the read key) is
 * null without being asked, logged or counted as a failure, so its first failure once the prerequisite is ready is logged as usual; `onReady`
 * asks for a read as an order change does.
 *
 * Each part fails alone: its list is null (and `ordersCount` with `orders`) and the other is shown; shaping a list is guarded on its own, so a
 * malformed element nulls only that list. A part whose earlier read hasn't settled (its deadline passed) isn't asked again: its list stays null
 * until that read settles, and the late answer is never used. Such a pending part is quiet like a skipped one (null, no line), but it neither
 * starts nor ends a failure streak: the earlier read's own outcome decides. Each part has a 12 s deadline (`ACCOUNT_READ_DEADLINE_MS`; the
 * parts run alongside, so a read takes 12 s at most, inside the window's 30 s silence watchdog); `stop()` and the last unsubscribe end the
 * deadlines. With no account every list is null and `account` is null. A read runs at subscribe, every `ACCOUNT_POLL_MS` while anyone is
 * subscribed, and `ACCOUNT_REFRESH_MS` and `ACCOUNT_LATE_REFRESH_MS` after an order change (coalesced); never two at once (a request while one
 * runs makes it run once more), and never closer than `ACCOUNT_MIN_GAP_MS` apart (a request sooner waits for the gap, coalesced). Every completed
 * read is pushed, changed or not: the window's silence watchdog and its "As of" come from the pushes. A new subscriber gets the last view at
 * once, if there is one, and a fresh read. Nothing throws: a push that throws is caught. Lines are fixed phrases: never a ticker, a price, an ID
 * or a key; a failure is said once per streak, with its reason in one of three fixed words: `account: the <part> could not be read (<reason>)`,
 * the reason `timed out` (its deadline passed), `refused` (it rejected or threw, or its shaping threw) or `not a list` (it answered something
 * that isn't an array). A change of reason within a streak isn't said again.
 */
import { ACCOUNT_ORDERS_MAX, ACCOUNT_POSITIONS_MAX } from '@improvedbroccoli/protocol';
import type { AccountOrder, AccountPerpOrder, AccountPerpPosition, AccountPosition, AccountView } from '@improvedbroccoli/protocol';
import type { PerpPosition, PerpRestingOrder, PerpSubaccountBalance } from '../kalshi/margin-account';
import type { KalshiOrder } from '../kalshi/orders';
import type { MarketPosition } from '../kalshi/types';

/** The perps account's reads, every subaccount's; each rejects when unreadable. */
export interface PerpsAccountReads {
  positions(): Promise<PerpPosition[]>;
  restingOrders(): Promise<PerpRestingOrder[]>;
  balances(): Promise<PerpSubaccountBalance[]>;
}

export interface AccountViewOptions {
  /** The trading account, asked at each read. Undefined (or a throw, or anything but an integer 0 to 63): no account, every list null. */
  account: () => number | undefined;
  /** Every position of the account; rejects when unreadable. */
  positions: (account: number) => Promise<MarketPosition[]>;
  /** Kalshi's resting orders of the account (all pages); rejects when unreadable. */
  restingOrders: (account: number) => Promise<KalshiOrder[]>;
  /** Called whenever the private feed hears a fill or an order update: the view is read again. Returns its release. */
  onOrdersChanged: (listener: () => void) => () => void;
  /** What is ready now: the read key (both parts need it). Default: ready. */
  ready?: () => { readKey: boolean };
  /** Called whenever the keys change: the view is read again (as a refresh). Returns its release. */
  onReady?: (listener: () => void) => () => void;
  /**
   * Kalshi's balance for the account's figures, asked at each read: the cash and the portfolio value ($0.000001 units) of the core's one balance read, and when it was made.
   * Null for no good read, no key or a failed read; a throw, or no function, is null. It covers what that read covers (the primary account, across its shards), not one shard.
   */
  balance?: () => NonNullable<AccountView['balance']> | null;
  /** Holds the balance reads while anyone is subscribed (from the first subscribe to the last unsubscribe or `stop`), so the figures stay current; returns the release. */
  watchBalance?: () => () => void;
  /** The perps account's reads, asked at each read: undefined (or a throw, or no function) while there are none, when its parts are skipped. */
  perps?: () => PerpsAccountReads | undefined;
  now?: () => number;
  /** A clock that doesn't jump (milliseconds), for the gap between reads. Default `performance.now`. */
  tick?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Fixed phrases only: no tickers, IDs or keys. */
  log: (line: string) => void;
}

export interface AccountViewService {
  /** The view now (the last one at once, if any) and after every read, until the returned function is called. */
  subscribe(push: (view: AccountView) => void): () => void;
  /** Ends every subscription and timer; later subscribes push nothing. */
  stop(): void;
}

/** A read runs this often while anyone is subscribed, whatever happens. */
export const ACCOUNT_POLL_MS = 10_000;
/** A read runs this long after an order change. */
export const ACCOUNT_REFRESH_MS = 300;
/** A read runs once more this long after the latest order change: Kalshi's portfolio lags a fill by a second or two. */
export const ACCOUNT_LATE_REFRESH_MS = 2_000;
/** How long one part's read may take before it counts as failed. The parts run alongside, so one read takes at most this: inside the window's 30 s silence watchdog. */
export const ACCOUNT_READ_DEADLINE_MS = 12_000;
/** The least time between the starts of two reads. */
export const ACCOUNT_MIN_GAP_MS = 1_500;

const TIMED_OUT = Symbol('timed out');
/** Why a part could not be read: fixed words, said in the log line. */
type Why = 'timed out' | 'refused' | 'not a list';
/**
 * A part's outcome: its list; `skipped` (its prerequisite isn't ready: no line, and a streak ends); `quiet` (still pending from an earlier read, or
 * the view is stopped: no line, and the streak is left as it is); or `failed`, with the reason.
 */
type PartResult<T> = { kind: 'ok'; list: T[] } | { kind: 'skipped' } | { kind: 'quiet' } | { kind: 'failed'; why: Why };

interface Subscriber {
  push: (view: AccountView) => void;
}

export function createAccountView(o: AccountViewOptions): AccountViewService {
  const now = o.now ?? Date.now;
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  let stopped = false;
  const subscribers = new Set<Subscriber>();

  /** The steady clock's reading, or undefined when it can't be read (then no gap is kept). */
  const tickNow = (): number | undefined => {
    try {
      const t = (o.tick ?? ((): number => performance.now()))();
      return typeof t === 'number' && Number.isFinite(t) ? t : undefined;
    } catch {
      return undefined;
    }
  };

  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // A line that can't be written changes nothing.
    }
  };

  const clear = (t: unknown): void => {
    try {
      if (t !== undefined) clearTimer(t);
    } catch {
      // Nothing left to clear.
    }
  };

  /** The deadlines running now, each as the way to end it at once (`stop()` and the last unsubscribe end them, so no timer outlives them). */
  const deadlines = new Set<() => void>();

  /** A started read with a deadline: its answer, or `TIMED_OUT`; a rejection stays a rejection. A late answer is ignored. */
  const within = <T>(started: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
    new Promise<T | typeof TIMED_OUT>((resolve, reject) => {
      let done = false;
      let timer: unknown;
      const expire = (): void => {
        if (done) return;
        done = true;
        deadlines.delete(expire);
        clear(timer);
        resolve(TIMED_OUT);
      };
      try {
        timer = setTimer(expire, ms);
        deadlines.add(expire);
      } catch {
        // No timer: the read goes without a deadline.
      }
      started.then(
        (v) => {
          if (done) return;
          done = true;
          deadlines.delete(expire);
          clear(timer);
          resolve(v);
        },
        (e) => {
          if (done) return;
          done = true;
          deadlines.delete(expire);
          clear(timer);
          reject(e);
        },
      );
    });

  /** The parts whose read has started and not settled (a deadline passing doesn't settle it): such a part isn't asked again. */
  const pending = new Set<string>();

  /** How many times `wind()` has ended the deadlines: a deadline ended that way isn't a timeout, so it is told apart from one. */
  let winds = 0;

  /** The part's outcome: its answer, or why there is none (not ready, still pending from before, timed out, rejected or not an array). */
  const part = async <T>(name: string, read: () => Promise<T[]>): Promise<PartResult<T>> => {
    if (!live()) return { kind: 'quiet' }; // after `stop()` or the last unsubscribe a read in flight starts nothing more
    if (!readyNow().readKey) return { kind: 'skipped' };
    if (pending.has(name)) return { kind: 'quiet' };
    let started: Promise<T[]>;
    try {
      started = Promise.resolve(read());
    } catch {
      return { kind: 'failed', why: 'refused' };
    }
    pending.add(name);
    const release = (): void => {
      pending.delete(name);
    };
    started.then(release, release);
    const windsBefore = winds;
    try {
      const v = await within(started, ACCOUNT_READ_DEADLINE_MS);
      if (v === TIMED_OUT && winds !== windsBefore) return { kind: 'quiet' }; // ended by stop() or the last unsubscribe, not by the clock
      if (v === TIMED_OUT) return { kind: 'failed', why: 'timed out' };
      return Array.isArray(v) ? { kind: 'ok', list: v } : { kind: 'failed', why: 'not a list' };
    } catch {
      return { kind: 'failed', why: 'refused' };
    }
  };

  /** Whether the latest `ready()` answer couldn't be read, so that is logged once per streak, not at every part's read. */
  let readyBad = false;
  /** What is ready now: ready when `ready` isn't given; not ready (and one line, once per streak) when it throws or answers something else. */
  const readyNow = (): { readKey: boolean } => {
    if (o.ready === undefined) return { readKey: true };
    let answer: { readKey: boolean } | undefined;
    try {
      const r: unknown = o.ready();
      const x = r as { readKey?: unknown } | null | undefined;
      if (typeof r === 'object' && r !== null && typeof x?.readKey === 'boolean') answer = { readKey: x.readKey };
    } catch {
      answer = undefined;
    }
    if (answer === undefined) {
      if (!readyBad) {
        readyBad = true;
        log('account: what is ready could not be read');
      }
      return { readKey: false };
    }
    readyBad = false;
    return answer;
  };

  const accountNow = (): number | undefined => {
    try {
      const a: unknown = o.account();
      return typeof a === 'number' && Number.isInteger(a) && a >= 0 && a <= 63 ? a : undefined;
    } catch {
      return undefined;
    }
  };

  /** One of the account's resting orders, in YES terms, with Kalshi's order ID. `count` is what remains to fill. */
  const toAccountOrder = (k: KalshiOrder): AccountOrder => ({
    orderId: k.orderId,
    ticker: k.ticker,
    side: 'yes',
    action: k.bookSide === 'bid' ? 'buy' : 'sell',
    price: k.yesPrice,
    count: k.remainingCount,
    state: k.status,
  });

  const tickerOrder = (a: { ticker: string }, b: { ticker: string }): number => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0);

  /** Which parts failed on the latest read, so a failure is logged once per streak, not at every read (with the streak's first reason). */
  const failed = new Set<string>();
  const note = (name: string, why: Why | undefined): void => {
    if (why === undefined) {
      failed.delete(name);
      return;
    }
    if (failed.has(name)) return;
    failed.add(name);
    log(`account: the ${name} could not be read (${why})`);
  };

  /** One list's shaping: null when it throws (a malformed element), so only that list fails. */
  const shape = <T>(f: () => T): T | null => {
    try {
      return f();
    } catch {
      return null;
    }
  };

  /** The balance now: null when it isn't given, throws or isn't a pair of safe integers (a figure that can't be read is never shown as a stale or zero one). */
  const balanceNow = (): AccountView['balance'] => {
    try {
      const b = o.balance?.();
      if (b === null || b === undefined) return null;
      if (!Number.isSafeInteger(b.cashMicro) || !Number.isSafeInteger(b.portfolioMicro) || !Number.isFinite(b.readAtMs)) return null;
      return { cashMicro: b.cashMicro, portfolioMicro: b.portfolioMicro, readAtMs: b.readAtMs };
    } catch {
      return null;
    }
  };

  /** The perps account's reads now, or undefined when there are none (or `perps` throws). */
  const perpsNow = (): PerpsAccountReads | undefined => {
    try {
      return o.perps?.();
    } catch {
      return undefined;
    }
  };

  const SKIPPED: Promise<PartResult<never>> = Promise.resolve({ kind: 'skipped' });

  /** A resting perps order as the view carries it: a bid buys, an ask sells; `count` is what rests. */
  const toPerpOrder = (k: PerpRestingOrder): AccountPerpOrder => ({ orderId: k.orderId, ticker: k.ticker, action: k.side === 'bid' ? 'buy' : 'sell', price: k.price, count: k.remainingCount });

  /** The positions by ticker, then by subaccount. */
  const perpOrder = (a: AccountPerpPosition, b: AccountPerpPosition): number => tickerOrder(a, b) || a.subaccount - b.subaccount;

  /** The subaccounts' equity summed; a sum that isn't a safe integer throws (so the figure is null, never a wrong one). */
  const equityOf = (list: PerpSubaccountBalance[]): number => {
    let sum = 0;
    for (const b of list) sum += b.accountEquity;
    if (!Number.isSafeInteger(sum)) throw new RangeError('perps equity');
    return sum;
  };

  /** One read of the whole view. Never rejects, bar a clock that throws (the caller catches). */
  const readView = async (): Promise<AccountView> => {
    const readAtMs = now();
    const account = accountNow();
    if (account === undefined) {
      return { account: null, orders: null, ordersCount: null, positions: null, readAtMs, balance: balanceNow(), perpPositions: null, perpOrders: null, perpOrdersCount: null, perpEquity: null };
    }
    const perps = perpsNow();
    // The parts run alongside.
    const [restingResult, positionsResult, perpPositionsResult, perpOrdersResult, perpBalanceResult] = await Promise.all([
      part('orders', () => o.restingOrders(account)),
      part('positions', () => o.positions(account)),
      perps === undefined ? SKIPPED : part('perps positions', () => perps.positions()),
      perps === undefined ? SKIPPED : part('perps orders', () => perps.restingOrders()),
      perps === undefined ? SKIPPED : part('perps balance', () => perps.balances()),
    ]);
    const resting = restingResult.kind === 'ok' ? restingResult.list : undefined;
    const positions = positionsResult.kind === 'ok' ? positionsResult.list : undefined;

    const found =
      resting === undefined
        ? null
        : shape(() => {
            const ofAccount = resting.filter((k) => k.status === 'resting' && (k.subaccount === undefined || k.subaccount === account));
            const newestFirst = [...ofAccount].sort(
              (a, b) => (b.createdTimeMs ?? Number.NEGATIVE_INFINITY) - (a.createdTimeMs ?? Number.NEGATIVE_INFINITY),
            );
            return { count: newestFirst.length, list: newestFirst.slice(0, ACCOUNT_ORDERS_MAX).map(toAccountOrder) };
          });
    const orders = found === null ? null : found.list;
    const ordersCount = found === null ? null : found.count;

    const positionList =
      positions === undefined
        ? null
        : shape(() =>
            positions
              .filter((p) => p.position !== 0)
              .map((p): AccountPosition => ({ ticker: p.ticker, position: p.position, marketExposure: p.marketExposure }))
              .sort(tickerOrder)
              .slice(0, ACCOUNT_POSITIONS_MAX),
          );

    // A list left null because its prerequisite wasn't ready is no failure: nothing is logged, no streak starts, and a streak from before ends,
    // so the first failure once ready is logged. A part still pending from an earlier read (or after a stop) is quiet too, but leaves its streak
    // as it is: that earlier read's own outcome decides.
    const noteOne = (name: string, r: PartResult<unknown>, shaped: boolean): void => {
      if (r.kind === 'skipped') failed.delete(name);
      else if (r.kind === 'failed') note(name, r.why);
      else if (r.kind === 'ok') note(name, shaped ? undefined : 'refused');
    };
    const perpPositions =
      perpPositionsResult.kind !== 'ok'
        ? null
        : shape(() =>
            perpPositionsResult.list
              .filter((p) => p.position !== 0)
              .map((p): AccountPerpPosition => ({ ticker: p.ticker, subaccount: p.subaccount, position: p.position, entryPrice: p.entryPrice, unrealizedPnl: p.unrealizedPnl }))
              .sort(perpOrder)
              .slice(0, ACCOUNT_POSITIONS_MAX),
          );
    const perpFound =
      perpOrdersResult.kind !== 'ok'
        ? null
        : shape(() => {
            const newestFirst = perpOrdersResult.list
              .filter((k) => k.remainingCount > 0)
              .sort((a, b) => (b.createdMs ?? Number.NEGATIVE_INFINITY) - (a.createdMs ?? Number.NEGATIVE_INFINITY));
            return { count: newestFirst.length, list: newestFirst.slice(0, ACCOUNT_ORDERS_MAX).map(toPerpOrder) };
          });
    const perpEquity = perpBalanceResult.kind !== 'ok' ? null : shape(() => equityOf(perpBalanceResult.list));

    noteOne('orders', restingResult, orders !== null);
    noteOne('positions', positionsResult, positionList !== null);
    noteOne('perps positions', perpPositionsResult, perpPositions !== null);
    noteOne('perps orders', perpOrdersResult, perpFound !== null);
    noteOne('perps balance', perpBalanceResult, perpEquity !== null);
    return {
      account,
      orders,
      ordersCount,
      positions: positionList,
      readAtMs,
      balance: balanceNow(),
      perpPositions,
      perpOrders: perpFound === null ? null : perpFound.list,
      perpOrdersCount: perpFound === null ? null : perpFound.count,
      perpEquity,
    };
  };

  let lastView: AccountView | undefined;
  let reading = false;
  let again = false;
  let viewFailed = false;
  let lastStartTick: number | undefined;
  let gapTimer: unknown;
  let refreshTimer: unknown;
  let refreshArmed = false;
  let lateTimer: unknown;
  let pollTimer: unknown;
  let off: (() => void) | undefined;
  let offReady: (() => void) | undefined;
  let offBalance: (() => void) | undefined;

  const live = (): boolean => !stopped && subscribers.size > 0;

  const pushTo = (s: Subscriber, view: AccountView): void => {
    try {
      s.push(view);
    } catch {
      log('account: the view could not be pushed');
    }
  };

  /** One read, pushed to everyone whether or not it changed. When it ends, a request made meanwhile runs once more (after the gap). */
  const read = async (): Promise<void> => {
    reading = true;
    lastStartTick = tickNow();
    try {
      let view: AccountView | undefined;
      try {
        view = await readView();
        viewFailed = false;
      } catch {
        if (!viewFailed) log('account: the view could not be read');
        viewFailed = true;
      }
      if (view !== undefined && live()) {
        lastView = view;
        for (const s of [...subscribers]) pushTo(s, view);
      }
    } finally {
      reading = false;
      if (again) {
        again = false;
        trigger();
      }
    }
  };

  /** One read at a time, `ACCOUNT_MIN_GAP_MS` apart at least: a request while one runs, or too soon, makes it run once, when it can. */
  const trigger = (): void => {
    if (!live()) return;
    if (reading) {
      again = true;
      return;
    }
    if (gapTimer !== undefined) return;
    const t = tickNow();
    const wait = t === undefined || lastStartTick === undefined ? 0 : lastStartTick + ACCOUNT_MIN_GAP_MS - t;
    if (wait > 0) {
      try {
        gapTimer = setTimer(() => {
          gapTimer = undefined;
          trigger();
        }, Math.ceil(wait));
        return;
      } catch {
        gapTimer = undefined;
        // No timer: the read goes now.
      }
    }
    void read();
  };

  const armPoll = (): void => {
    try {
      pollTimer = setTimer(() => {
        pollTimer = undefined;
        if (!live()) return;
        armPoll();
        trigger();
      }, ACCOUNT_POLL_MS);
    } catch {
      pollTimer = undefined;
    }
  };

  const onChange = (): void => {
    if (!live()) return;
    // Once more 2 s after the latest change (a new change starts the 2 s again).
    try {
      clear(lateTimer);
      lateTimer = setTimer(() => {
        lateTimer = undefined;
        trigger();
      }, ACCOUNT_LATE_REFRESH_MS);
    } catch {
      lateTimer = undefined;
    }
    if (refreshArmed) return;
    try {
      refreshArmed = true;
      refreshTimer = setTimer(() => {
        refreshArmed = false;
        refreshTimer = undefined;
        trigger();
      }, ACCOUNT_REFRESH_MS);
    } catch {
      refreshArmed = false;
      trigger();
    }
  };

  /** Ends the timers and the listener (when the last subscriber leaves, and at `stop`). */
  const wind = (): void => {
    clear(refreshTimer);
    clear(lateTimer);
    clear(pollTimer);
    clear(gapTimer);
    winds += 1;
    for (const expire of [...deadlines]) expire();
    refreshTimer = undefined;
    lateTimer = undefined;
    pollTimer = undefined;
    gapTimer = undefined;
    refreshArmed = false;
    try {
      off?.();
    } catch {
      // The listener is gone anyway.
    }
    off = undefined;
    try {
      offReady?.();
    } catch {
      // The listener is gone anyway.
    }
    offReady = undefined;
    try {
      offBalance?.();
    } catch {
      // The hold is gone anyway.
    }
    offBalance = undefined;
    lastView = undefined;
  };

  const subscribe = (push: (view: AccountView) => void): (() => void) => {
    if (stopped) return () => undefined;
    const sub: Subscriber = { push };
    const first = subscribers.size === 0;
    subscribers.add(sub);
    if (first) {
      try {
        off = o.onOrdersChanged(onChange);
      } catch {
        off = undefined;
      }
      try {
        offReady = o.onReady?.(onChange);
      } catch {
        offReady = undefined;
      }
      try {
        offBalance = o.watchBalance?.();
      } catch {
        offBalance = undefined;
      }
      armPoll();
    }
    if (lastView !== undefined) pushTo(sub, lastView);
    trigger();
    return () => {
      if (!subscribers.delete(sub)) return;
      if (subscribers.size === 0) wind();
    };
  };

  const stop = (): void => {
    stopped = true;
    subscribers.clear();
    wind();
  };

  return { subscribe, stop };
}
