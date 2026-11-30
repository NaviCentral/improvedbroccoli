/**
 * The account view (GUARDED: step 14, the account-wide orders and positions panel; docs/order-entry.md). One read loop shared by every
 * subscriber, over the trading account only (`account()`, read once at each read):
 * - **orders:** the store's open orders that are improvedbroccoli's own in the account (`source === 'improvedbroccoli'`, not ended), in any market, in the order the
 *   store gives them (oldest commit first), at most `ACCOUNT_ORDERS_MAX`; the ticket's units and YES terms, each with its ticker. The price and count
 *   are where Kalshi's resting list of the same read shows the order resting (its YES price and `remainingCount`: a move by amend, a part fill),
 *   found by order ID or else a client order ID equal to the order key, resting and in its market; when it isn't listed, the list can't be read, or
 *   the entry's price isn't a whole 1 to 9999 or its count a positive safe integer, the committed price and count. Side, action, key and state are the store's.
 * - **elsewhere:** Kalshi's own resting orders of the account (the store holds only today's, so Kalshi's list is the source; one whose
 *   `subaccount` is given and isn't the account is dropped) minus every order the store knows as improvedbroccoli's, open or ended (by order ID, or by a
 *   client order ID equal to an order key); newest created first, the first `ACCOUNT_ELSEWHERE_MAX`; `elsewhereCount` counts them all; read-only
 *   (no key); `count` is what remains to fill. Kalshi's list is read first and the store's orders after it, so an order committed in between is
 *   in the store's read. When the store's open orders can't be read nothing can be excluded, so the list is null rather than showing improvedbroccoli's
 *   own orders as foreign; the same when the store's ended orders can't be read (a just-cancelled order Kalshi's list still shows would read as
 *   placed elsewhere).
 * - **positions:** every non-zero position, by ticker, at most `ACCOUNT_POSITIONS_MAX`.
 * - **ended:** improvedbroccoli's orders of the account that ended since the PC's local midnight (the store's `endedOrdersSince`, asked for its maximum,
 *   `ACCOUNT_ENDED_READ`, and filtered here), newest end first, at most `ACCOUNT_ENDED_MAX`: executed is `filled`; canceled after a
 *   `cancel-asked` step is `canceled-by-improvedbroccoli`; canceled without one is `canceled` (Kalshi, the kill switch's sweep or Kalshi's site). A refused
 *   order is never listed.
 *
 * - **day:** the day's committed cost of the account (the ledger's `dayCost`) and the gateway's daily cap (`DAILY_CAP`), in micro-dollars, read as the
 *   gateway reads them: for the PC's local date, or the latest date any order counted against when that is later. The cap is shown as it is while the
 *   caps are lifted (the gateway skips it then; the ticket's preview shows it too). A part of its own (it needs the ledger): null when it can't be read.
 *
 * - **balance:** Kalshi's cash and portfolio value from the core's one balance read (`balance()`, given by the wiring; asked at each read), with when it was read: null for no
 *   good read, no key or a failed read. It is not a part of the read above: nothing is asked of Kalshi here, and it has no deadline or log line.
 *
 * A part whose prerequisite isn't ready when its read is made (`ready()`, which throwing counts as not ready: orders and ended orders need the
 * ledger, positions the read key, elsewhere both) is null without being asked, logged or counted as a failure, so its first failure once the
 * prerequisite is ready is logged as usual; `onReady` asks for a read as an order change does.
 *
 * Each part fails alone: its list is null (and `elsewhereCount` with `elsewhere`) and the others are shown; shaping a list is guarded on its own,
 * so a malformed element nulls only that list. A part whose earlier read hasn't settled (its deadline passed) isn't asked again: its list stays
 * null until that read settles, and the late answer is never used. Such a pending part is quiet like a skipped one (null, no line), but it neither
 * starts nor ends a failure streak: the earlier read's own outcome decides (elsewhere is quiet when any of its three parts is pending). Each part has a 12 s deadline (`ACCOUNT_READ_DEADLINE_MS`; two stages, so a read
 * takes 24 s at most, inside the window's 30 s silence watchdog); `stop()` and the last unsubscribe end the deadlines and a read still in flight
 * then starts no part. With no account every list is null and `account` is null. A read runs at
 * subscribe, every `ACCOUNT_POLL_MS` while anyone is subscribed, and `ACCOUNT_REFRESH_MS` and `ACCOUNT_LATE_REFRESH_MS` after an order change
 * (coalesced); never two at once (a request while one runs makes it run once more), and never closer than `ACCOUNT_MIN_GAP_MS` apart (a request
 * sooner waits for the gap, coalesced). Every completed read is pushed, changed or not: the window's silence watchdog and its "As of" come from
 * the pushes. A new subscriber gets the last view at once, if there is one, and a fresh read. Nothing throws: a push that throws is caught. Lines
 * are fixed phrases: never a ticker, a price, an ID or a key; a failure is said once per streak, with its reason in one of three fixed words:
 * `account: the <part> could not be read (<reason>)`, the reason `timed out` (its deadline passed), `refused` (it rejected or threw, or its
 * shaping threw) or `not a list` (it answered something that isn't an array). Elsewhere's reason is the first failed part's of its three reads
 * (resting orders, then orders, then ended orders), else its own shaping's. A change of reason within a streak isn't said again.
 */
import { ACCOUNT_ELSEWHERE_MAX, ACCOUNT_ENDED_MAX, ACCOUNT_ORDERS_MAX, ACCOUNT_POSITIONS_MAX } from '@improvedbroccoli/protocol';
import type { AccountEndedOrder, AccountOrder, AccountOtherOrder, AccountPosition, AccountView, FundingStatus } from '@improvedbroccoli/protocol';
import type { KalshiOrder } from '../kalshi/orders';
import type { MarketPosition } from '../kalshi/types';
import { DAILY_CAP } from '../gateway/gateway';
import { pcLocalDate, pcLocalMidnight } from '../ledger/order-reconciler';
import type { CommittedOrder, EndedOrder } from '../ledger/types';

export interface AccountViewOptions {
  ledger: {
    openOrders(): Promise<CommittedOrder[]>;
    endedOrdersSince(sinceMs: number, limit: number): Promise<EndedOrder[]>;
    /** The day's cost and the latest date any order counted against, as the gateway reads them; without both the day is null. */
    dayCost?(localDate: string, subaccount: number): Promise<number>;
    latestLocalDate?(): Promise<string | undefined>;
  };
  /** The trading account, asked at each read. Undefined (or a throw, or anything but an integer 0 to 63): no account, every list null. */
  account: () => number | undefined;
  /** Every position of the account; rejects when unreadable. */
  positions: (account: number) => Promise<MarketPosition[]>;
  /** Kalshi's resting orders of the account (all pages); rejects when unreadable. */
  restingOrders: (account: number) => Promise<KalshiOrder[]>;
  /** Called whenever the private feed hears a fill or an order update: the view is read again. Returns its release. */
  onOrdersChanged: (listener: () => void) => () => void;
  /** What is ready now: the ledger (its open and ended orders) and the read key (positions and Kalshi's resting list). Default: both ready. */
  ready?: () => { ledger: boolean; readKey: boolean };
  /** Called when the ledger becomes ready (again) and whenever the keys change: the view is read again (as a refresh). Returns its release. */
  onReady?: (listener: () => void) => () => void;
  /** The shard funding's status, asked at each read (a throw, or no function, is null: the funding line isn't shown). */
  funding?: () => FundingStatus | null;
  /** Called whenever the funding's status may have changed: the view is read again, as for an order change. Returns its release. */
  onFundingChanged?: (listener: () => void) => () => void;
  /**
   * Kalshi's balance for the account's figures, asked at each read: the cash and the portfolio value ($0.000001 units) of the core's one balance read, and when it was made.
   * Null for no good read, no key or a failed read; a throw, or no function, is null. It covers what that read covers (the primary account, across its shards), not one shard.
   */
  balance?: () => NonNullable<AccountView['balance']> | null;
  /** Holds the balance reads while anyone is subscribed (from the first subscribe to the last unsubscribe or `stop`), so the figures stay current; returns the release. */
  watchBalance?: () => () => void;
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
/**
 * How long one part's read may take before it counts as failed. A read has two stages (Kalshi's resting list, then the store's parts; the
 * positions run alongside), so one read takes at most twice this, 24 s: inside the window's 30 s silence watchdog.
 */
export const ACCOUNT_READ_DEADLINE_MS = 12_000;
/** The least time between the starts of two reads. */
export const ACCOUNT_MIN_GAP_MS = 1_500;
/** What the view asks the store for: the store's maximum, so other accounts' and other sources' orders can't crowd the account's out. */
export const ACCOUNT_ENDED_READ = 1_000;

const TIMED_OUT = Symbol('timed out');
/** Why a part could not be read: fixed words, said in the log line. */
type Why = 'timed out' | 'refused' | 'not a list';
/**
 * A part's outcome: its list; `skipped` (its prerequisite isn't ready: no line, and a streak ends); `quiet` (still pending from an earlier read, or
 * the view is stopped: no line, and the streak is left as it is); or `failed`, with the reason.
 */
type PartResult<T> = { kind: 'ok'; list: T[] } | { kind: 'skipped' } | { kind: 'quiet' } | { kind: 'failed'; why: Why };
/** The order states in which an order has ended: it is not shown as open. */
const ENDED = new Set<string>(['refused', 'canceled', 'executed']);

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
  const part = async <T>(name: string, needs: 'ledger' | 'readKey', read: () => Promise<T[]>): Promise<PartResult<T>> => {
    if (!live()) return { kind: 'quiet' }; // after `stop()` or the last unsubscribe a read in flight starts nothing more
    if (!readyNow()[needs]) return { kind: 'skipped' };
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
  /** What is ready now: both when `ready` isn't given; neither (and one line, once per streak) when it throws or answers something else. */
  const readyNow = (): { ledger: boolean; readKey: boolean } => {
    if (o.ready === undefined) return { ledger: true, readKey: true };
    let answer: { ledger: boolean; readKey: boolean } | undefined;
    try {
      const r: unknown = o.ready();
      const x = r as { ledger?: unknown; readKey?: unknown } | null | undefined;
      if (typeof r === 'object' && r !== null && typeof x?.ledger === 'boolean' && typeof x.readKey === 'boolean') {
        answer = { ledger: x.ledger, readKey: x.readKey };
      }
    } catch {
      answer = undefined;
    }
    if (answer === undefined) {
      if (!readyBad) {
        readyBad = true;
        log('account: what is ready could not be read');
      }
      return { ledger: false, readKey: false };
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

  /**
   * Each own order's entry in Kalshi's resting list of this read: resting, in the order's market, by its order ID, or else by a client order ID
   * equal to its key (an empty ID matches nothing; the first listed wins). An element that isn't an object is passed over. No list: none found.
   */
  const restingLookup = (resting: KalshiOrder[] | undefined): ((c: CommittedOrder) => KalshiOrder | undefined) => {
    if (resting === undefined) return () => undefined;
    const byId = new Map<string, KalshiOrder>();
    const byKey = new Map<string, KalshiOrder>();
    for (const k of resting) {
      if (typeof k !== 'object' || k === null || k.status !== 'resting') continue;
      if (typeof k.orderId === 'string' && k.orderId !== '' && !byId.has(k.orderId)) byId.set(k.orderId, k);
      if (typeof k.clientOrderId === 'string' && k.clientOrderId !== '' && !byKey.has(k.clientOrderId)) byKey.set(k.clientOrderId, k);
    }
    return (c) => {
      const byOrderId = typeof c.orderId === 'string' && c.orderId !== '' ? byId.get(c.orderId) : undefined;
      if (byOrderId !== undefined && byOrderId.ticker === c.ticker) return byOrderId;
      const byOrderKey = byKey.get(c.orderKey);
      return byOrderKey !== undefined && byOrderKey.ticker === c.ticker ? byOrderKey : undefined;
    };
  };

  /** Whether a listed entry can say where the order rests: a whole YES price from 1 to 9999 and a positive safe-integer count. */
  const usableListing = (k: KalshiOrder): boolean =>
    Number.isInteger(k.yesPrice) && k.yesPrice >= 1 && k.yesPrice <= 9_999 && Number.isSafeInteger(k.remainingCount) && k.remainingCount > 0;

  /**
   * One of improvedbroccoli's own open orders. Its price and count are where Kalshi lists it resting (the YES price and what rests, after a move by amend
   * or a part fill) when its entry is found and usable; else the committed ones. The side, action, key and state are the store's.
   */
  const toAccountOrder = (c: CommittedOrder, listed: KalshiOrder | undefined): AccountOrder => {
    const rests = listed !== undefined && usableListing(listed) ? listed : undefined;
    return {
      orderKey: c.orderKey,
      ticker: c.ticker,
      side: 'yes',
      action: c.bookSide === 'bid' ? 'buy' : 'sell',
      price: rests === undefined ? c.yesPrice : rests.yesPrice,
      count: rests === undefined ? c.count : rests.remainingCount,
      state: c.state,
    };
  };

  /** A resting order placed elsewhere, in YES terms, read-only: no key. `count` is what remains to fill. */
  const toOtherOrder = (k: KalshiOrder): AccountOtherOrder => ({
    ticker: k.ticker,
    side: 'yes',
    action: k.bookSide === 'bid' ? 'buy' : 'sell',
    price: k.yesPrice,
    count: k.remainingCount,
    state: k.status,
  });

  const toEndedOrder = (e: EndedOrder): AccountEndedOrder | undefined => {
    const c = e.order;
    if (c.state !== 'executed' && c.state !== 'canceled') return undefined;
    return {
      ticker: c.ticker,
      side: 'yes',
      action: c.bookSide === 'bid' ? 'buy' : 'sell',
      price: c.yesPrice,
      count: c.count,
      how: c.state === 'executed' ? 'filled' : e.cancelAsked ? 'canceled-by-improvedbroccoli' : 'canceled',
      endedAtMs: c.stateAtMs,
    };
  };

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

  /** The funding's status now: null when it isn't given or throws. */
  const fundingNow = (): FundingStatus | null => {
    try {
      return o.funding?.() ?? null;
    } catch {
      return null;
    }
  };

  /**
   * The account's day cost as the gateway reads it (its check 10): the date is the PC's, or the latest date any order counted against when later; the
   * cost must be a non-negative safe integer. Rejects when it can't be read (the part then fails as 'refused').
   */
  const readDayCost = async (account: number, atMs: number): Promise<number> => {
    const { dayCost, latestLocalDate } = o.ledger;
    if (dayCost === undefined || latestLocalDate === undefined) throw new Error('no day cost');
    const today = pcLocalDate(atMs);
    const latest = await latestLocalDate.call(o.ledger);
    const date = latest !== undefined && latest > today ? latest : today;
    const cost = await dayCost.call(o.ledger, date, account);
    if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost < 0) throw new Error('bad day cost');
    return cost;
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

  /** One read of the whole view. Never rejects, bar a clock that throws (the caller catches). */
  const readView = async (): Promise<AccountView> => {
    const readAtMs = now();
    const account = accountNow();
    if (account === undefined) {
      return { account: null, orders: null, elsewhere: null, elsewhereCount: null, positions: null, ended: null, readAtMs, funding: fundingNow(), day: null, balance: balanceNow() };
    }
    const sinceMs = ((): number | undefined => {
      try {
        return pcLocalMidnight(readAtMs);
      } catch {
        return undefined;
      }
    })();
    // Kalshi's resting list first, then the store's orders: an order committed in between is in the store's read. Positions run alongside.
    const positionsRead = part('positions', 'readKey', () => o.positions(account));
    const restingResult = await part('resting orders', 'readKey', () => o.restingOrders(account));
    const [storedResult, endedResult, dayResult] = await Promise.all([
      part('orders', 'ledger', () => o.ledger.openOrders()),
      sinceMs === undefined
        ? Promise.resolve<PartResult<EndedOrder>>({ kind: 'failed', why: 'refused' })
        : part('ended orders', 'ledger', () => o.ledger.endedOrdersSince(sinceMs, ACCOUNT_ENDED_READ)),
      // A ledger that gives no day reads (a fixture's) leaves the day null without a line, as a part that isn't ready.
      typeof o.ledger.dayCost === 'function' && typeof o.ledger.latestLocalDate === 'function'
        ? part('day cost', 'ledger', async () => [await readDayCost(account, readAtMs)])
        : Promise.resolve<PartResult<number>>({ kind: 'skipped' }),
    ]);
    const positionsResult = await positionsRead;
    const resting = restingResult.kind === 'ok' ? restingResult.list : undefined;
    const stored = storedResult.kind === 'ok' ? storedResult.list : undefined;
    const ended = endedResult.kind === 'ok' ? endedResult.list : undefined;
    const positions = positionsResult.kind === 'ok' ? positionsResult.list : undefined;

    // Where each own order rests now, from the same resting list; a list that can't be shaped finds none, so the orders show the committed values.
    const listedOf = shape(() => restingLookup(resting)) ?? ((): undefined => undefined);
    const orders =
      stored === undefined
        ? null
        : shape(() =>
            stored
              .filter((c) => c.subaccount === account && c.source === 'improvedbroccoli' && !ENDED.has(c.state))
              .slice(0, ACCOUNT_ORDERS_MAX)
              .map((c) => toAccountOrder(c, listedOf(c))),
          );

    let elsewhere: AccountOtherOrder[] | null = null;
    let elsewhereCount: number | null = null;
    // Without the store's open orders or its ended ones nothing can be excluded: a just-cancelled improvedbroccoli order that Kalshi's list still shows
    // would read as placed elsewhere.
    if (stored !== undefined && ended !== undefined && resting !== undefined) {
      const found = shape(() => {
        const ids = new Set<string>();
        const keys = new Set<string>();
        for (const c of [...stored, ...ended.map((e) => e.order)]) {
          if (c.source !== 'improvedbroccoli') continue;
          if (typeof c.orderId === 'string' && c.orderId !== '') ids.add(c.orderId);
          keys.add(c.orderKey);
        }
        const foreign = resting.filter(
          (k) =>
            k.status === 'resting' &&
            (k.subaccount === undefined || k.subaccount === account) &&
            !ids.has(k.orderId) &&
            !(k.clientOrderId !== '' && keys.has(k.clientOrderId)),
        );
        const newestFirst = [...foreign].sort((a, b) => (b.createdTimeMs ?? Number.NEGATIVE_INFINITY) - (a.createdTimeMs ?? Number.NEGATIVE_INFINITY));
        return { count: newestFirst.length, list: newestFirst.slice(0, ACCOUNT_ELSEWHERE_MAX).map(toOtherOrder) };
      });
      if (found !== null) {
        elsewhere = found.list;
        elsewhereCount = found.count;
      }
    }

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

    const dayCost = dayResult.kind === 'ok' ? dayResult.list[0] : undefined;
    const day = dayCost === undefined ? null : { costMicro: dayCost, capMicro: DAILY_CAP };

    const endedList =
      ended === undefined
        ? null
        : shape(() => {
            const list: AccountEndedOrder[] = [];
            for (const e of ended) {
              if (e.order.subaccount !== account || e.order.source !== 'improvedbroccoli') continue;
              const row = toEndedOrder(e);
              if (row !== undefined) list.push(row);
              if (list.length >= ACCOUNT_ENDED_MAX) break;
            }
            return list;
          });

    // A list left null because its prerequisite wasn't ready is no failure: nothing is logged, no streak starts, and a streak from before ends,
    // so the first failure once ready is logged. A part still pending from an earlier read (or after a stop) is quiet too, but leaves its streak
    // as it is: that earlier read's own outcome decides.
    const noteOne = (name: string, r: PartResult<unknown>, shaped: boolean): void => {
      if (r.kind === 'skipped') failed.delete(name);
      else if (r.kind === 'failed') note(name, r.why);
      else if (r.kind === 'ok') note(name, shaped ? undefined : 'refused');
    };
    noteOne('orders', storedResult, orders !== null);
    const three: PartResult<unknown>[] = [restingResult, storedResult, endedResult];
    if (three.some((r) => r.kind === 'skipped')) failed.delete('elsewhere');
    else if (!three.some((r) => r.kind === 'quiet')) {
      let why: Why | undefined;
      for (const r of three) {
        if (r.kind === 'failed') {
          why = r.why;
          break;
        }
      }
      note('elsewhere', why ?? (elsewhere !== null ? undefined : 'refused'));
    }
    noteOne('positions', positionsResult, positionList !== null);
    noteOne('ended orders', endedResult, endedList !== null);
    noteOne('day cost', dayResult, day !== null);
    return { account, orders, elsewhere, elsewhereCount, positions: positionList, ended: endedList, readAtMs, funding: fundingNow(), day, balance: balanceNow() };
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
  let offFunding: (() => void) | undefined;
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
      offFunding?.();
    } catch {
      // The listener is gone anyway.
    }
    offFunding = undefined;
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
        offFunding = o.onFundingChanged?.(onChange);
      } catch {
        offFunding = undefined;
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
