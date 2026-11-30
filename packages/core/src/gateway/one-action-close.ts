/**
 * The one-action Close (GUARDED: it cancels improvedbroccoli's orders, sends an order that fills at once and puts orders back; step 9e-iii, KaDesk's decision 46
 * point 6; docs/positions.md, "The immediate close"; docs/order-entry.md, "As built (step 9e-iii)").
 *
 * One market's whole position, closed at once, on the owner's one press of Close (fluffyfiesta's decision 15, cut 1: no extra press). It does nothing a guard of the gateway's would refuse, and
 * nothing here decides what is allowed: every order, the cancels and the close, goes through the gateway, which judges them from its own fresh
 * reads. This module is the sequence around them:
 *
 *  0. The trading account (step 12b, KaDesk's decision 57) is asked once for each Close and once for each put-back, before anything else: with none
 *     (undefined, a throw, or anything but an integer 0 to 63) the action is refused `no-subaccount`, nothing read, cancelled or sent, the
 *     offers kept. Every read below names that account, and improvedbroccoli's own orders are the store's rows of that account.
 *  1. One Close or put-back at a time (they share one flag); no press is needed (fluffyfiesta's decision 15, cut 1); the market's book is watched for the action's length.
 *  2. The reads, once Kalshi's portfolio has caught up with the fill floor (as the gateway and the never-flip guard wait): the market (after
 *     the wait, not before), Kalshi's resting orders in the market, the store's open orders and, last, the event's positions; then the fill
 *     floor is checked again against the as-of time the wait found (a fill between the reads can only make the check stricter: it is then
 *     unreadable). Anything that can't be read, a portfolio that never catches up, a fill floor that can't be known: `refused 'unreadable'`,
 *     nothing done. Every read has a 20 s deadline (as the gateway's): one that doesn't answer is unreadable, a cancel not answered is not
 *     confirmed. A place has 60 s: one not answered by then is unknown.
 *  3. A flat market: nothing to do.
 *  4. What can be checked before any cancel, so a Close that can't go cancels nothing: the market is `active` (`not-active`), and the close's
 *     price can be worked out (`no-price`): the book watched, live, reliable, heard from lately, each side a price or empty and not crossed or
 *     locked, the best opposite price present and on the market's grid, and the grid readable.
 *  5. The far side (the asks for a YES position, the bids for a NO one). An order there that improvedbroccoli didn't place (no store row of improvedbroccoli's
 *     matches it, by client order ID or by order ID) blocks the Close: nothing is cancelled or sent, and the owner cancels it on Kalshi's site.
 *     A improvedbroccoli order there still in flight (a store row not yet listed; an immediate close never counts: it never rests) refuses it, to be
 *     tried again in a moment. A listed order whose store row is improvedbroccoli's and ended `canceled` is Kalshi's list lagging: it counts as improvedbroccoli's,
 *     already cancelled, and is waited for, not cancelled again.
 *  6. improvedbroccoli's own far-side resting orders are cancelled through the gateway, one after another; the first cancel that is not answered
 *     `canceled` stops the cancelling. The Close then waits, up to 10 s, for Kalshi's own list to show none of them (the gateway's never-flip
 *     counts what Kalshi lists). Each order cancelled, or gone from the list, is read back from Kalshi: only an ended order counts. A
 *     cancelled one is kept as an offer for what remained of it (its initial count less its fills), an executed one is not offered, and one
 *     that can't be read back is not offered (if its cancel was not answered `canceled`, that is not confirmed). Not confirmed: refused,
 *     nothing sent, what was read back kept.
 *  7. After the wait the position is read again (caught up) and the close is sized from it, and the market is read again, for the price: its
 *     grid, with the book as it is then. A failed re-read refuses (`unreadable`, `no-price`), and so does a book or grid that no longer gives a
 *     price (`no-price`): the cancelled orders are kept to put back.
 *  8. The close: the position's whole contracts (a fraction is left to Kalshi's site and said), on the far side, as an immediate close,
 *     through `gateway.place`, at the slippage limit (fluffyfiesta's decision 26 point 3; fluffyfiesta's decision 28 points 1 and 2): `SLIPPAGE_TICKS` (3) steps of the
 *     market's own grid through the best opposite price (down from the best bid for a YES position, up from the best ask for a NO one), fewer
 *     where the grid ends first. No centre and no last trade are looked at. It has no per-order cap: what it can sell is bounded by
 *     `reduce_only` and never-flip. A book that moved past the limit by the gateway's own read is refused there (the offer kept).
 *  9. The answer. A close that wasn't placed keeps the offer. One that was placed is read back for its fills, and the position is read again;
 *     the offer is kept only if the close filled nothing and the position read again is known and is the position it was before the close
 *     (signed: the same size on the other side is a change).
 *
 * An offer lives 10 minutes from when it was kept, and belongs to the trading account its Close cancelled the order in: a put-back in another
 * account (the account changed in between) drops it, sends nothing for it and counts it in `dropped`. `putBack` places the kept orders again, each a new order through the whole gateway (no
 * close, no press), and it never opens or flips a position, because the gateway itself refuses each order that isn't a close by its own fresh
 * read: every put-back intent carries `closingOnly` (flat, or not on the position's far side: `not-a-close`; never-flip as for any resting
 * order). What it does here only keeps that refusal rare, and is never what makes it safe:
 *  - the Close's own reads first (the list and the store first, the position last, the fill floor checked again), the offers' age checked again
 *    after them and again right before each order is placed;
 *  - Kalshi's list lagging a confirmed cancel (a listed far-side order whose improvedbroccoli row ended `canceled`) is `unreadable`, the offers kept,
 *    rather than counting an order that is gone and dropping an offer for good;
 *  - the position is read again (caught up) right before each placement: an offer is placed only if the position is on its side and the far
 *    side's orders (Kalshi's listed, improvedbroccoli's in flight, the ones placed so far in this put-back) with this one stay within its size, as the
 *    gateway's never-flip counts them (the store's open rows of improvedbroccoli's that Kalshi doesn't list, an immediate close too, at its full count).
 *    An offer is rounded down to whole contracts (the gateway refuses a fraction `malformed` for ever) and dropped when that gives 0. One that
 *    doesn't fit even against Kalshi's listed orders and the ones placed here is dropped; one that fits them but not once improvedbroccoli's orders in
 *    flight are added is kept, and the put-back stops (try again in a moment: an order in flight may end). A position that can't be read
 *    again stops the put-back with the rest kept.
 * An offer whose answer was `refused` (except `not-a-close`: the gateway's fresh read says it no longer closes the position, so it is
 * dropped) or `not-placed` is kept, and one that was `placed` or `unknown` is dropped. While a put-back runs, `offered` counts the offers it
 * still has.
 *
 * Nothing here throws or rejects. Its lines are fixed phrases with at most counts: never a ticker, a price, an ID, a key or an error's text.
 */
import type { KalshiOrder } from '../kalshi/orders';
import type { BookSide } from '../kalshi/orders-map';
import type { Market, Positions } from '../kalshi/types';
import type { CommittedOrder } from '../ledger/types';
import { farSide } from './exposure';
import { FEED_SILENCE_LIMIT_MS, FILL_MARGIN_MS, READ_DEADLINE_MS, type Gateway, type GatewayBook, type PlaceResult } from './gateway';
import { slippageLimit } from './price-band';

/** Kalshi's portfolio caught up with the fill floor: tried every second, up to 30 tries. */
export const CLOSE_CATCH_UP_TRIES = 30;
/** The cancels are confirmed by Kalshi's own list within this long (KaDesk's decision 46 point 6). */
export const CLOSE_CANCEL_WAIT_MS = 10_000;
/** The close's order is read back this many times, a second apart, until it isn't resting. */
export const CLOSE_READBACK_TRIES = 5;
/** An order kept to put back lives this long from when it was kept. */
export const CLOSE_OFFER_LIFE_MS = 600_000;

/** A place's deadline, kept at its old 60 s; no order here reaches shard funding (a close is immediate, a put-back `closingOnly`: the gateway skips both). */
const PLACE_DEADLINE_MS = 60_000;
const EVERY_SECOND_MS = 1_000;
const WHOLE_CONTRACT = 100;
const MIN_PRICE = 1;
const MAX_PRICE = 9_999;

export interface OneActionCloseOptions {
  gateway: Pick<Gateway, 'place' | 'cancel'>;
  /** A fresh read of the market: its event, status and price grid. Rejects when it can't be read. */
  market: (ticker: string) => Promise<Market>;
  /**
   * The trading account (an integer 0 to 63), asked once for each Close and once for each put-back. Undefined, a throw or anything else
   * refuses `no-subaccount` before anything is read, cancelled or sent: no order can be placed without an account.
   */
  account: () => number | undefined;
  /** The given account's positions in one event; rejects when unreadable. */
  positions: (eventTicker: string, subaccount: number) => Promise<Positions>;
  /** Kalshi's user_data_timestamp, Unix ms; rejects when unreadable. */
  userDataTimestamp: () => Promise<number>;
  /** The fill floor the gateway uses (the core's): undefined before any fill; a throw means it can't be known (nothing goes). */
  lastFillMs: () => number | undefined;
  /** Kalshi's resting orders in one market, in the given account, every page; undefined when the list can't be read whole. */
  restingOrders: (ticker: string, subaccount: number) => Promise<KalshiOrder[] | undefined>;
  /** One order read back from Kalshi by its client order ID, in its market and the given account (any status); undefined when not found or unreadable. */
  readOrder: (ticker: string, clientOrderId: string, subaccount: number) => Promise<KalshiOrder | undefined>;
  ledger: { openOrders(): Promise<CommittedOrder[]>; getOrder(orderKey: string): Promise<CommittedOrder | undefined> };
  /** The market's live book (the gateway's), and a watch on it for the action's length (returns its release). */
  book: (ticker: string) => GatewayBook | undefined;
  watchBook: (ticker: string) => () => void;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type OneActionCloseResult =
  | { kind: 'refused'; reason: 'busy' | 'stopped' | 'unreadable' | 'in-flight' | 'cancels-not-confirmed' | 'no-price' | 'not-active' | 'no-subaccount' }
  /** Nothing to close: the market is flat, or only a fraction of a contract is held (`fractionLeft`: left to Kalshi's site, and said). */
  | { kind: 'flat'; fractionLeft: boolean }
  /** An order improvedbroccoli didn't place rests on the far side: the owner cancels it on Kalshi's site. Nothing was cancelled or sent. */
  | { kind: 'blocked' }
  /** The gateway refused the close, or it was not placed: improvedbroccoli's cancelled closing orders are kept to put back (`putBack` of them). */
  | { kind: 'not-placed'; result: PlaceResult; putBack: number }
  /** The close was placed. `filled` and `left` in 0.01-contract units, undefined when they couldn't be read; `putBack` > 0 only if it filled nothing. */
  | { kind: 'placed'; orderKey: string; filled: number | undefined; left: number | undefined; fractionLeft: boolean; putBack: number };

/** `refused` leaves the offers kept. `done`: `results` are the orders sent through the gateway; `dropped` the offers not sent (too old, kept in another account, or not fitting the position). */
export type PutBackResult =
  | { kind: 'none' }
  | { kind: 'refused'; reason: 'busy' | 'stopped' | 'unreadable' | 'no-subaccount' }
  | { kind: 'done'; results: PlaceResult[]; dropped: number };

export interface OneActionClose {
  /** One market's whole position, closed at once (KaDesk's decision 46 point 6), on the owner's one press of Close (fluffyfiesta's decision 15, cut 1: no extra press). */
  close(ticker: string): Promise<OneActionCloseResult>;
  /** Places again, each as a new order through the whole gateway, the closing orders the last Close of this market cancelled and couldn't replace; never opens or flips a position. */
  putBack(ticker: string): Promise<PutBackResult>;
  /** How many orders are kept to put back for a market. */
  offered(ticker: string): number;
  stop(): void;
}

/** A closing order of improvedbroccoli's that a Close cancelled: kept to put back. */
interface Offer {
  bookSide: BookSide;
  /** $0.0001, YES terms. */
  yesPrice: number;
  /** 0.01-contract units. */
  count: number;
  /** When it was kept, `now()` ms. */
  keptAtMs: number;
  /** The trading account of the Close that cancelled it: a put-back in another account drops it, never sends it. */
  account: number;
}

/** A listed order that is improvedbroccoli's own, with the store's key for it. */
interface Own {
  key: string;
  orderId: string;
  /** The client order ID as Kalshi lists it, and lower case. */
  clientId: string;
  clientKey: string;
  bookSide: BookSide;
  yesPrice: number;
  /** Its store row says `canceled`: Kalshi's list lags. It is waited for, never cancelled again, never offered. */
  lagging: boolean;
  /** The gateway was asked to cancel it. */
  asked: boolean;
  /** The gateway answered `canceled`. */
  answered: boolean;
}

const isPrice = (p: unknown): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p >= MIN_PRICE && p <= MAX_PRICE;
const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
/** A Kalshi account number: an integer 0 (the primary) to 63. */
const isAccount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 63;

/** A count of contracts as plain text: 1.5 for 150. */
const contracts = (n: number): string => String(Math.round(n) / 100);

const LINE_BLOCKED = "close: an order improvedbroccoli didn't place closes this position too; cancel it on Kalshi's site, then close again";
const LINE_IN_FLIGHT = 'close: a closing order of improvedbroccoli is still being placed; try again in a moment';
const LINE_UNREADABLE = 'close: the market, its position or its orders could not be read; nothing was done';
const LINE_NOT_ACTIVE = 'close: the market is not open for trading; nothing was done';
const LINE_NO_PRICE = 'close: no price to close at; nothing was sent';
const LINE_NO_ACCOUNT = 'close: there is no trading account; nothing was done';
const LINE_STOPPED = 'close: stopped; nothing more was sent';
const LINE_CHANGED = 'close: the close filled nothing, but the position changed; the cancelled closing orders were dropped';
const LINE_UNCONFIRMED = 'close: the close filled nothing, but the position could not be read again; the cancelled closing orders were dropped';
const LINE_BACK_IN_FLIGHT = 'close: a closing order of improvedbroccoli is still being placed; the cancelled closing orders are kept; try again in a moment';
const LINE_BACK_UNREADABLE ='close: the position or the orders could not be read; the cancelled closing orders are kept';
const lineUnknown = (n: number): string =>
  `close: the close's outcome is not known; check the position before putting ${n} cancelled closing orders back`;
const lineCancelled = (n: number): string => `close: ${n} of improvedbroccoli's closing orders cancelled or ended`;
const lineNotConfirmed = (n: number): string => `close: the cancels were not confirmed in time; nothing was sent; ${n} cancelled orders can be put back`;
const lineNoReadBack = (n: number): string => `close: ${n} cancelled closing orders could not be read back and are not kept`;
const lineFraction = (n: number): string => `close: ${contracts(n)} of a contract is left; close it on Kalshi's site`;
const lineNotPlaced = (n: number): string =>
  n > 0 ? `close: the close was not placed; ${n} cancelled closing orders can be put back` : 'close: the close was not placed';
const lineFilledAll = 'close: the close filled the whole position';
const lineFilledPart = (filled: number, left: number): string => `close: the close filled ${contracts(filled)} contracts; ${contracts(left)} left`;
const lineFilledNone = (n: number): string => `close: the close filled nothing; ${n} cancelled closing orders can be put back`;
const lineFilledUnknown = 'close: the close was placed; its fills could not be read';
const lineBack = (placed: number, total: number): string => `close: ${placed} of ${total} orders put back`;
const lineStale = (n: number): string => `close: ${n} cancelled closing orders were kept too long and were dropped`;
const lineNotFitting = (n: number): string => `close: ${n} cancelled closing orders did not fit the position and were dropped`;

/** A read with a deadline: its answer, or `TIMED_OUT` (its late answer is ignored). A rejection or a throw rejects. */
const TIMED_OUT = Symbol('timed out');
const within = <T>(read: () => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
  new Promise<T | typeof TIMED_OUT>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): boolean => {
      if (done) return false;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      return true;
    };
    timer = setTimeout(() => {
      if (finish()) resolve(TIMED_OUT);
    }, ms);
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(read());
    } catch (e) {
      if (finish()) reject(e);
      return;
    }
    pending.then(
      (v) => {
        if (finish()) resolve(v);
      },
      (e: unknown) => {
        if (finish()) reject(e);
      },
    );
  });

/** What a dependency that failed (a rejection, a throw or a deadline) gives. */
const FAILED = Symbol('failed');
const attempt = async <T>(read: () => Promise<T>, deadlineMs: number = READ_DEADLINE_MS): Promise<T | typeof FAILED> => {
  try {
    const v = await within(read, deadlineMs);
    return v === TIMED_OUT ? FAILED : v;
  } catch {
    return FAILED;
  }
};

/** Whether a feed's silence is a time it may have (as the gateway's). */
const heardLately = (ms: unknown): boolean => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= FEED_SILENCE_LIMIT_MS;

export function createOneActionClose(o: OneActionCloseOptions): OneActionClose {
  const sleep =
    o.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        (t as { unref?: () => void }).unref?.();
      }));
  const now = o.now ?? ((): number => Date.now());
  let stopped = false;
  /** One Close or put-back at a time. */
  let running = false;
  const offers = new Map<string, Offer[]>();
  /** The offers a put-back has taken and not yet dealt with, by market (so `offered` doesn't read 0 while it runs). */
  const putting = new Map<string, Offer[]>();

  const say = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a log that throws is not the Close's concern
    }
  };

  /** The trading account, asked once for an action; undefined when it is undefined, throws or is not an integer 0 to 63. */
  const accountNow = (): number | undefined => {
    try {
      const a: unknown = o.account();
      return isAccount(a) ? a : undefined;
    } catch {
      return undefined;
    }
  };

  const nowMs = (): number => {
    try {
      const t = now();
      return typeof t === 'number' ? t : Number.NaN;
    } catch {
      return Number.NaN;
    }
  };

  const wait = async (ms: number): Promise<void> => {
    try {
      await sleep(ms);
    } catch {
      // a sleep that fails ends early: the loops are bounded by their tries
    }
  };

  const addOffers = (ticker: string, add: Offer[]): void => {
    if (add.length === 0) return;
    offers.set(ticker, [...(offers.get(ticker) ?? []), ...add]);
  };

  /** Drops the offers kept too long (one whose age can't be told counts as too old); the number dropped, with a line. */
  const prune = (ticker: string): number => {
    // (the offers a put-back has taken are not in `offers`: it checks their age itself, right before each is placed)
    const kept = offers.get(ticker);
    if (kept === undefined) return 0;
    const t = nowMs();
    const fresh = kept.filter((x) => t - x.keptAtMs <= CLOSE_OFFER_LIFE_MS);
    const dropped = kept.length - fresh.length;
    if (dropped === 0) return 0;
    if (fresh.length === 0) offers.delete(ticker);
    else offers.set(ticker, fresh);
    say(lineStale(dropped));
    return dropped;
  };

  const offeredCount = (ticker: string): number => {
    prune(ticker);
    return (offers.get(ticker)?.length ?? 0) + (putting.get(ticker)?.length ?? 0);
  };

  /** The market's signed position from the event's positions, 0 when it isn't listed; undefined when the read can't be used. */
  const positionOf = (read: unknown, ticker: string): number | undefined => {
    const r = read as Positions;
    if (typeof r !== 'object' || r === null || !Array.isArray(r.markets)) return undefined;
    let found = 0;
    let n = 0;
    for (const p of r.markets) {
      if (typeof p !== 'object' || p === null || typeof p.ticker !== 'string' || !Number.isSafeInteger(p.position)) return undefined;
      if (p.ticker === ticker) {
        found = p.position;
        n++;
      }
    }
    return n > 1 ? undefined : found;
  };

  /**
   * Whether Kalshi's portfolio, as of `asOf`, covers the fill floor now: true with no fill yet; false when the floor can't be known or has
   * passed the as-of time (a fill since).
   */
  const covers = (asOf: number): boolean => {
    let floor: number | undefined;
    try {
      floor = o.lastFillMs();
    } catch {
      return false;
    }
    if (floor === undefined) return true;
    if (typeof floor !== 'number' || !Number.isFinite(floor)) return false;
    return asOf >= floor + FILL_MARGIN_MS;
  };

  /** Kalshi's as-of time once its portfolio has caught up with the fill floor, within CLOSE_CATCH_UP_TRIES; undefined when anything can't be told. */
  const caughtUp = async (): Promise<number | undefined> => {
    for (let i = 0; i < CLOSE_CATCH_UP_TRIES; i++) {
      if (stopped) return undefined;
      const asOf = await attempt(() => o.userDataTimestamp());
      if (asOf === FAILED) return undefined;
      let floor: number | undefined;
      try {
        floor = o.lastFillMs();
      } catch {
        return undefined;
      }
      if (typeof asOf !== 'number' || !Number.isFinite(asOf)) return undefined;
      if (floor !== undefined && (typeof floor !== 'number' || !Number.isFinite(floor))) return undefined;
      if (floor === undefined || asOf >= floor + FILL_MARGIN_MS) return asOf;
      if (i < CLOSE_CATCH_UP_TRIES - 1) await wait(EVERY_SECOND_MS);
    }
    return undefined;
  };

  /** The event's positions as the market's signed position, with the fill floor checked again after the read; undefined when anything can't be read or a fill came since `asOf`. */
  const positionAt = async (eventTicker: string, ticker: string, asOf: number, account: number): Promise<number | undefined> => {
    const read = await attempt(() => o.positions(eventTicker, account));
    if (read === FAILED) return undefined;
    const position = positionOf(read, ticker);
    return position !== undefined && covers(asOf) ? position : undefined;
  };

  /** The event's positions, caught up, as the market's signed position; undefined when anything can't be read. */
  const readPosition = async (eventTicker: string, ticker: string, account: number): Promise<number | undefined> => {
    const asOf = await caughtUp();
    return asOf === undefined ? undefined : positionAt(eventTicker, ticker, asOf, account);
  };

  /** A market read that is usable: it is the one asked for, with its event. */
  const readMarket = async (ticker: string): Promise<Market | undefined> => {
    const read = await attempt(() => o.market(ticker));
    if (read === FAILED || typeof read !== 'object' || read === null) return undefined;
    if (read.ticker !== ticker || typeof read.eventTicker !== 'string' || read.eventTicker === '') return undefined;
    return read;
  };

  /** Kalshi's resting orders in the market, each checked to be a usable order; undefined when the list can't be used. */
  const listResting = async (ticker: string, account: number): Promise<KalshiOrder[] | undefined> => {
    const read = await attempt(() => o.restingOrders(ticker, account));
    if (read === FAILED || !Array.isArray(read)) return undefined;
    const out: KalshiOrder[] = [];
    const ids = new Set<string>();
    for (const k of read) {
      if (
        typeof k !== 'object' ||
        k === null ||
        typeof k.orderId !== 'string' ||
        typeof k.clientOrderId !== 'string' ||
        typeof k.ticker !== 'string' ||
        (k.bookSide !== 'bid' && k.bookSide !== 'ask') ||
        !isPrice(k.yesPrice) ||
        !isCount(k.remainingCount)
      ) {
        return undefined;
      }
      if (ids.has(k.orderId)) continue;
      ids.add(k.orderId);
      if (k.ticker === ticker && k.status === 'resting') out.push(k);
    }
    return out;
  };

  const readOpen = async (): Promise<CommittedOrder[] | undefined> => {
    const read = await attempt(() => o.ledger.openOrders());
    return read === FAILED || !Array.isArray(read) ? undefined : read;
  };

  type World =
    | { kind: 'ok'; market: Market; eventTicker: string; position: number; listed: KalshiOrder[]; open: CommittedOrder[] }
    | { kind: 'stopped' }
    | { kind: 'unreadable' };

  /**
   * The Close's reads, once Kalshi's portfolio has caught up with the fill floor: the market, Kalshi's resting list, the store's open orders
   * and, last, the event's positions, with the fill floor checked again against the as-of time. The position is the newest read, so a fill
   * between the reads can only make the judgement stricter (the position shows it, or the floor check refuses): the listed orders are never
   * judged against a position older than themselves.
   */
  const readWorld = async (ticker: string, account: number): Promise<World> => {
    const asOf = await caughtUp();
    if (asOf === undefined) return stopped ? { kind: 'stopped' } : { kind: 'unreadable' };
    const market = await readMarket(ticker);
    const listed = market === undefined ? undefined : await listResting(ticker, account);
    const open = listed === undefined ? undefined : await readOpen();
    const position = market === undefined || open === undefined ? undefined : await positionAt(market.eventTicker, ticker, asOf, account);
    if (market === undefined || listed === undefined || open === undefined || position === undefined) return { kind: 'unreadable' };
    if (stopped) return { kind: 'stopped' };
    return { kind: 'ok', market, eventTicker: market.eventTicker, position, listed, open };
  };

  /** Whether an order of improvedbroccoli's (by the store's row) is the listed one: by client order ID (either case) or by order ID. */
  const sameOrder = (row: CommittedOrder, listed: { orderId: string; clientKey: string }): boolean =>
    row.orderKey.toLowerCase() === listed.clientKey || (row.orderId !== undefined && row.orderId === listed.orderId);

  const isRow = (c: unknown): c is CommittedOrder => typeof c === 'object' && c !== null && typeof (c as CommittedOrder).orderKey === 'string';

  /**
   * A listed order's store row when it is improvedbroccoli's, the trading account's, in this market, ended `canceled` and the listed order itself: Kalshi's
   * list lagging after a confirmed cancel. Looked up by the client order ID as listed, then in lower case. Undefined when there is none (or the
   * store can't be read: the order is then a stranger's).
   */
  const findCanceledRow = async (ticker: string, k: KalshiOrder, account: number): Promise<CommittedOrder | undefined> => {
    const entry = { orderId: k.orderId, clientKey: k.clientOrderId.toLowerCase() };
    for (const id of new Set([k.clientOrderId, entry.clientKey])) {
      const found = await attempt(() => o.ledger.getOrder(id));
      if (found !== FAILED && isRow(found)) {
        return found.source === 'improvedbroccoli' && found.subaccount === account && found.ticker === ticker && found.state === 'canceled' && sameOrder(found, entry) ? found : undefined;
      }
    }
    return undefined;
  };

  /** The intent for an order on the YES book, in YES terms. */
  const intentFor = (ticker: string, bookSide: BookSide, price: number, count: number, close: boolean): Record<string, unknown> => ({
    ticker,
    side: 'yes',
    action: bookSide === 'ask' ? 'sell' : 'buy',
    price,
    count,
    ...(close ? { close: true } : {}),
  });

  /**
   * The intent for an order put back: a new order through the whole gateway, with no close and no press. `closingOnly` has the gateway refuse
   * it from its own fresh position read when the market is flat or the order isn't on the position's far side (it never opens or flips a
   * position).
   */
  const putBackIntent = (ticker: string, offer: Offer): Record<string, unknown> => ({
    ...intentFor(ticker, offer.bookSide, offer.yesPrice, offer.count, false),
    closingOnly: true,
  });

  /** A place with its deadline (`PLACE_DEADLINE_MS`): an order not answered by then is unknown. */
  const placeSafely = async (intent: Record<string, unknown>): Promise<PlaceResult> => {
    const result = await attempt(() => o.gateway.place(intent), PLACE_DEADLINE_MS);
    if (result !== FAILED && typeof result === 'object' && result !== null && typeof result.kind === 'string') return result;
    return { kind: 'unknown', orderKey: '' };
  };

  /**
   * The close's YES price: the slippage limit (fluffyfiesta's decision 26 point 3; fluffyfiesta's decision 28 points 1 and 2), `SLIPPAGE_TICKS` steps of the market's own grid
   * through the best opposite price (down from the best bid for a sell on the asks' side, up from the best ask for a buy on the bids' side),
   * fewer where the grid ends first. The book must be watched, live, reliable and heard from lately, each side a price or empty, not crossed or
   * locked, with the opposite side present; the grid must be readable with the best opposite price on it. No centre and no last trade are looked
   * at. Undefined with no price.
   */
  const closePrice = (ticker: string, far: BookSide, market: Market): number | undefined => {
    try {
      const book: GatewayBook | undefined = o.book(ticker);
      if (typeof book !== 'object' || book === null) return undefined;
      if (book.feedLive !== true || book.reliable !== true || !heardLately(book.silentMs)) return undefined;
      const { bestBid: bid, bestAsk: ask } = book;
      if ((bid !== null && !isPrice(bid)) || (ask !== null && !isPrice(ask))) return undefined; // a side that is neither a price nor empty
      if (bid !== null && ask !== null && bid >= ask) return undefined; // crossed or locked
      const opposite = far === 'ask' ? bid : ask;
      if (opposite === null) return undefined; // empty: an immediate-or-cancel order would fill nothing
      const limit = slippageLimit({ bookSide: far, best: opposite, priceRanges: market.priceRanges });
      return isPrice(limit) ? limit : undefined;
    } catch {
      return undefined;
    }
  };

  /** One order read back until it isn't resting: its fill count, or undefined when that can't be told (or the action was stopped). */
  const filledOf = async (ticker: string, clientOrderId: string, account: number): Promise<number | undefined> => {
    for (let i = 0; i < CLOSE_READBACK_TRIES; i++) {
      if (stopped) return undefined;
      if (i > 0) await wait(EVERY_SECOND_MS);
      if (stopped) return undefined;
      const seen = await attempt(() => o.readOrder(ticker, clientOrderId, account));
      if (seen !== FAILED && typeof seen === 'object' && seen !== null && seen.status !== 'resting') {
        return isCount(seen.fillCount) ? seen.fillCount : undefined;
      }
    }
    return undefined;
  };

  type Ended = { kind: 'canceled'; remaining: number } | { kind: 'executed' } | { kind: 'unconfirmed' };

  /** A cancelled order read back from Kalshi: only an ended one counts. A cancelled one has what remained of it (its initial count less its fills). */
  const readEnded = async (ticker: string, order: Own, account: number): Promise<Ended> => {
    const seen = await attempt(() => o.readOrder(ticker, order.clientId, account));
    if (seen === FAILED || typeof seen !== 'object' || seen === null || seen.orderId !== order.orderId) return { kind: 'unconfirmed' };
    if (seen.status === 'executed') return { kind: 'executed' };
    if (seen.status !== 'canceled') return { kind: 'unconfirmed' };
    if (!isCount(seen.initialCount) || !isCount(seen.fillCount) || seen.fillCount > seen.initialCount) return { kind: 'unconfirmed' };
    return { kind: 'canceled', remaining: seen.initialCount - seen.fillCount };
  };

  /**
   * Waits, up to CLOSE_CANCEL_WAIT_MS (or for one read only, with `patient` false), for Kalshi's resting list to show none of `own`. `still` is
   * what the last read that could be used showed of them (all of them when none could be read).
   */
  const untilGone = async (ticker: string, own: readonly Own[], patient: boolean, account: number): Promise<{ ok: boolean; still: Set<string> }> => {
    const started = nowMs();
    let still = new Set<string>(own.map((x) => x.orderId));
    // The first read is at once; then one a second, within the wait (at most one more than the seconds in it, however the clock goes).
    const reads = patient ? Math.floor(CLOSE_CANCEL_WAIT_MS / EVERY_SECOND_MS) + 1 : 1;
    for (let i = 0; i < reads; i++) {
      if (stopped) return { ok: false, still };
      const list = await listResting(ticker, account);
      if (list !== undefined) {
        const left = new Set<string>();
        for (const x of own) {
          if (list.some((k) => k.orderId === x.orderId || k.clientOrderId.toLowerCase() === x.clientKey)) left.add(x.orderId);
        }
        still = left;
        if (left.size === 0) return { ok: true, still };
      }
      if (i === reads - 1 || nowMs() - started >= CLOSE_CANCEL_WAIT_MS) break;
      await wait(EVERY_SECOND_MS);
    }
    return { ok: false, still };
  };

  /** The whole contracts of a position's size, and the fraction left over. */
  const sizeOf = (position: number): { size: number; count: number; fraction: number } => {
    const size = Math.abs(position);
    const count = size - (size % WHOLE_CONTRACT);
    return { size, count, fraction: size - count };
  };

  const run = async (ticker: string, account: number): Promise<OneActionCloseResult> => {
    // 2. The reads.
    const world = await readWorld(ticker, account);
    if (world.kind === 'stopped') return { kind: 'refused', reason: 'stopped' };
    if (world.kind === 'unreadable') {
      say(LINE_UNREADABLE);
      return { kind: 'refused', reason: 'unreadable' };
    }
    const { market, eventTicker, position, listed, open } = world;

    // 3. Flat: nothing to do.
    const far = farSide(position);
    if (far === undefined) {
      offers.delete(ticker); // nothing left to close: closing orders put back now would open a position
      return { kind: 'flat', fractionLeft: false };
    }
    let sized = sizeOf(position);
    /** The signed position the close is sized from (the answer compares the position read after it with this). */
    let basis = position;
    if (sized.count === 0) {
      // Less than one whole contract: the gateway takes whole contracts only, so there is nothing improvedbroccoli can close.
      say(lineFraction(sized.fraction));
      return { kind: 'flat', fractionLeft: true };
    }

    // 5. The far side. improvedbroccoli's own orders there are the store's open rows of improvedbroccoli's, on the trading account.
    const mine = open.filter((c) => isRow(c) && c.source === 'improvedbroccoli' && c.subaccount === account);
    const farListed = listed.filter((k) => k.bookSide === far);
    const own: Own[] = [];
    let outside = false;
    for (const k of farListed) {
      const entry = { orderId: k.orderId, clientKey: k.clientOrderId.toLowerCase() };
      let row: CommittedOrder | undefined = mine.find((c) => sameOrder(c, entry));
      let lagging = false;
      if (row === undefined) {
        // Not open in the store: a row of improvedbroccoli's that ended `canceled` is Kalshi's list lagging after a confirmed cancel, not a stranger's order.
        row = await findCanceledRow(ticker, k, account);
        lagging = row !== undefined;
      }
      if (row === undefined) {
        outside = true;
        continue;
      }
      own.push({ key: row.orderKey, orderId: k.orderId, clientId: k.clientOrderId, clientKey: entry.clientKey, bookSide: k.bookSide, yesPrice: k.yesPrice, lagging, asked: false, answered: false });
    }
    if (outside) {
      say(LINE_BLOCKED);
      return { kind: 'blocked' };
    }
    // An immediate close never rests, so it is never in flight on the far side (the gateway's never-flip leaves it out too).
    const inFlight = mine.some(
      (c) =>
        c.ticker === ticker &&
        c.bookSide === far &&
        c.immediateClose !== true &&
        !farListed.some((k) => sameOrder(c, { orderId: k.orderId, clientKey: k.clientOrderId.toLowerCase() })),
    );
    if (inFlight) {
      say(LINE_IN_FLIGHT);
      return { kind: 'refused', reason: 'in-flight' };
    }

    // 4. What can be checked before any cancel: the market is open, and the book and the grid give a price (with none, nothing is cancelled).
    if (market.status !== 'active') {
      say(LINE_NOT_ACTIVE);
      return { kind: 'refused', reason: 'not-active' };
    }
    if (closePrice(ticker, far, market) === undefined) {
      say(LINE_NO_PRICE);
      return { kind: 'refused', reason: 'no-price' };
    }

    // 6. improvedbroccoli's own far-side resting orders are cancelled through the gateway; the first that isn't answered `canceled` stops the cancelling.
    for (const order of own) {
      if (order.lagging) continue;
      if (stopped) {
        say(LINE_STOPPED);
        return { kind: 'refused', reason: 'stopped' };
      }
      order.asked = true;
      const answer = await attempt(() => o.gateway.cancel(order.key));
      if (answer !== FAILED && typeof answer === 'object' && answer !== null && answer.kind === 'canceled') {
        order.answered = true;
      } else {
        break; // the rest are left alone: the Close can't go on, and the ones asked are read back below
      }
    }
    if (own.length > 0) {
      const askedOrders = own.filter((x) => x.asked);
      const notAsked = own.some((x) => !x.lagging && !x.asked);
      const gone = await untilGone(ticker, own, !notAsked, account);
      let confirmed = gone.ok && !notAsked;
      let lost = 0;
      // Each order cancelled, or gone from the list, is read back: only an ended order counts.
      for (const order of askedOrders) {
        if (stopped) break;
        if (!order.answered && gone.still.has(order.orderId)) {
          confirmed = false; // not answered `canceled`, and Kalshi's list still has it
          continue;
        }
        const ended = await readEnded(ticker, order, account);
        if (ended.kind === 'canceled') {
          if (ended.remaining > 0) addOffers(ticker, [{ bookSide: order.bookSide, yesPrice: order.yesPrice, count: ended.remaining, keptAtMs: nowMs(), account }]);
        } else if (ended.kind === 'unconfirmed') {
          if (order.answered) lost++;
          else confirmed = false;
        }
      }
      if (stopped) {
        say(LINE_STOPPED);
        return { kind: 'refused', reason: 'stopped' };
      }
      if (lost > 0) say(lineNoReadBack(lost));
      if (!confirmed) {
        say(lineNotConfirmed(offeredCount(ticker)));
        return { kind: 'refused', reason: 'cancels-not-confirmed' };
      }
      if (askedOrders.length > 0) say(lineCancelled(askedOrders.length));

      // 7. Size and price from fresh reads after the wait.
      const after = await readPosition(eventTicker, ticker, account);
      if (after === undefined) {
        if (stopped) return { kind: 'refused', reason: 'stopped' };
        say(LINE_UNREADABLE);
        return { kind: 'refused', reason: 'unreadable' };
      }
      const farAfter = farSide(after);
      if (farAfter === undefined) {
        offers.delete(ticker);
        return { kind: 'flat', fractionLeft: false };
      }
      if (farAfter !== far) {
        say(LINE_UNREADABLE); // the position changed side under the Close: it is not sent
        return { kind: 'refused', reason: 'unreadable' };
      }
      sized = sizeOf(after);
      basis = after;
      if (sized.count === 0) {
        say(lineFraction(sized.fraction));
        return { kind: 'flat', fractionLeft: true };
      }
    }
    if (stopped) {
      say(LINE_STOPPED);
      return { kind: 'refused', reason: 'stopped' };
    }

    // 8. The close, its price from the market read again after a wait. A book or grid that lost its price since step 4 refuses `no-price`
    // here, after the cancels: what they cancelled is kept to put back.
    const fresh = own.length > 0 ? await readMarket(ticker) : market;
    if (fresh === undefined) {
      say(LINE_NO_PRICE);
      return { kind: 'refused', reason: 'no-price' };
    }
    if (fresh.status !== 'active') {
      say(LINE_NOT_ACTIVE);
      return { kind: 'refused', reason: 'not-active' };
    }
    const price = closePrice(ticker, far, fresh);
    if (price === undefined) {
      say(LINE_NO_PRICE);
      return { kind: 'refused', reason: 'no-price' };
    }
    const { count, fraction } = sized;
    const result = await placeSafely(intentFor(ticker, far, price, count, true));

    // 9. The answer.
    if (result.kind !== 'placed') {
      const n = offeredCount(ticker);
      say(result.kind === 'unknown' ? lineUnknown(n) : lineNotPlaced(n));
      return { kind: 'not-placed', result, putBack: n };
    }
    if (fraction > 0) say(lineFraction(fraction));
    const filled = await filledOf(ticker, result.orderKey, account);
    const readAgain = await readPosition(eventTicker, ticker, account);
    const left = readAgain === undefined ? undefined : Math.abs(readAgain);
    let putBack = 0;
    // Kept only if the signed position is the one it was before the close: the same size on the other side is a change, not "filled nothing".
    if (filled === 0 && readAgain === basis) {
      putBack = offeredCount(ticker);
      say(lineFilledNone(putBack));
    } else {
      offers.delete(ticker);
      if (filled === 0) say(left === undefined ? LINE_UNCONFIRMED : LINE_CHANGED);
      else if (filled === undefined) say(lineFilledUnknown);
      else if (left === 0) say(lineFilledAll);
      else if (left !== undefined) say(lineFilledPart(filled, left));
      else say(lineFilledUnknown);
    }
    return { kind: 'placed', orderKey: result.orderKey, filled, left, fractionLeft: fraction > 0, putBack };
  };

  /** Runs `body` as the one action at a time, with the market's book watched for its length: `busy` while another runs, `unwatched` when the watch throws. The flag is always cleared. */
  const alone = async <T>(ticker: string, busy: T, unwatched: T, body: () => Promise<T>): Promise<T> => {
    if (running) return busy;
    running = true;
    let release: (() => void) | undefined;
    try {
      try {
        release = o.watchBook(ticker);
      } catch {
        return unwatched;
      }
      return await body();
    } finally {
      running = false;
      try {
        if (typeof release === 'function') release();
      } catch {
        // released either way
      }
    }
  };

  /**
   * The kept orders placed again. The gateway refuses each one that isn't a close by its own fresh read (`closingOnly`), so this never opens or
   * flips a position; what is done here only keeps that refusal rare: the Close's own reads first (the list and the store before the
   * position), then the offers' age again, and, right before each order, the position again: an offer is placed only if the position is still
   * on its side and, with the far side's orders as the gateway's never-flip counts them (Kalshi's listed ones, improvedbroccoli's in flight with the
   * immediate closes among them at their full count, the ones placed so far here), it stays within the position's size. `stale` is how many
   * offers were dropped for their age just before.
   */
  const putBackRun = async (ticker: string, stale: number, account: number): Promise<PutBackResult> => {
    if ((offers.get(ticker)?.length ?? 0) === 0) return { kind: 'none' };
    const world = await readWorld(ticker, account);
    if (world.kind === 'stopped') return { kind: 'refused', reason: 'stopped' };
    if (world.kind === 'unreadable') {
      say(LINE_BACK_UNREADABLE);
      return { kind: 'refused', reason: 'unreadable' };
    }
    const { eventTicker, position, listed, open } = world;
    const far = farSide(position);
    // The far side's orders now: Kalshi's listed ones, and improvedbroccoli's in flight (the store's open rows of improvedbroccoli's that Kalshi doesn't list yet; an
    // immediate close counts as any order). An offer that fits against the listed ones alone but not with the ones in flight is not dropped: the
    // put-back stops with the offers kept, because an order in flight (the Close's own immediate close that filled nothing, say) may end.
    let listedTotal = 0;
    for (const k of listed) if (k.bookSide === far) listedTotal += k.remainingCount;
    let inFlightTotal = 0;
    for (const c of open) {
      if (!isRow(c)) {
        say(LINE_BACK_UNREADABLE);
        return { kind: 'refused', reason: 'unreadable' };
      }
      if (c.source !== 'improvedbroccoli' || c.ticker !== ticker || c.subaccount !== account || c.bookSide !== far) continue;
      if (listed.some((k) => sameOrder(c, { orderId: k.orderId, clientKey: k.clientOrderId.toLowerCase() }))) continue;
      const n = isCount(c.largestCount) && isCount(c.count) ? Math.max(c.count, c.largestCount) : undefined;
      if (n === undefined) {
        say(LINE_BACK_UNREADABLE);
        return { kind: 'refused', reason: 'unreadable' };
      }
      inFlightTotal += n;
    }
    /** What this put-back has placed so far (an order that may be placed counts). */
    let placedTotal = 0;
    // A listed far-side order that is not open in the store but ended `canceled` there is Kalshi's list lagging a confirmed cancel: counting it
    // would drop an offer for good for an order that is gone, so the put-back waits (unreadable, the offers kept).
    for (const k of listed) {
      if (k.bookSide !== far) continue;
      const entry = { orderId: k.orderId, clientKey: k.clientOrderId.toLowerCase() };
      if (open.some((c) => c.source === 'improvedbroccoli' && c.subaccount === account && sameOrder(c, entry))) continue;
      if ((await findCanceledRow(ticker, k, account)) !== undefined) {
        say(LINE_BACK_UNREADABLE);
        return { kind: 'refused', reason: 'unreadable' };
      }
    }
    // The reads took time: the offers' age is looked at again, and the offers are taken. From here an order may go: only those refused or not
    // placed (and any a stop or an unreadable position left) are kept again.
    const lateStale = prune(ticker);
    const taken = offers.get(ticker) ?? [];
    offers.delete(ticker);
    if (taken.length === 0) return stale + lateStale > 0 ? { kind: 'done', results: [], dropped: stale + lateStale } : { kind: 'none' };
    const results: PlaceResult[] = [];
    const remaining: Offer[] = [];
    let notFitting = 0;
    let aged = 0;
    try {
      for (let i = 0; i < taken.length; i++) {
        const offer = taken[i] as Offer;
        putting.set(ticker, taken.slice(i));
        if (stopped) {
          remaining.push(...taken.slice(i));
          break;
        }
        if (far === undefined) {
          notFitting += taken.length - i; // flat: every offer left would open a position
          break;
        }
        // An offer kept in another account (the trading account changed since its Close) is dropped, never placed here.
        if (offer.account !== account) {
          notFitting++;
          continue;
        }
        // The age, right before the order.
        if (!(nowMs() - offer.keptAtMs <= CLOSE_OFFER_LIFE_MS)) {
          aged++;
          continue;
        }
        // The position again (caught up) right before the order: flat, or on the other side, drops every offer left.
        const again = await readPosition(eventTicker, ticker, account);
        if (again === undefined) {
          remaining.push(...taken.slice(i));
          if (!stopped) say(LINE_BACK_UNREADABLE);
          break;
        }
        if (farSide(again) !== far) {
          notFitting += taken.length - i;
          break;
        }
        // Whole contracts only (the gateway refuses a fraction `malformed` for ever): the offer is rounded down, and dropped when that gives 0.
        const whole = isCount(offer.count) ? offer.count - (offer.count % WHOLE_CONTRACT) : 0;
        if (offer.bookSide !== far || whole === 0 || listedTotal + placedTotal + whole > Math.abs(again)) {
          notFitting++;
          continue;
        }
        if (listedTotal + placedTotal + inFlightTotal + whole > Math.abs(again)) {
          // It fits Kalshi's listed orders, not once improvedbroccoli's orders in flight are added: they may end, so it is kept and the put-back stops.
          remaining.push(...taken.slice(i));
          say(LINE_BACK_IN_FLIGHT);
          break;
        }
        const answer = await placeSafely(putBackIntent(ticker, { ...offer, count: whole }));
        results.push(answer);
        if (answer.kind === 'placed' || answer.kind === 'unknown') {
          // An order that may be placed counts on the far side.
          placedTotal += whole;
        } else if (answer.kind === 'refused' && answer.reason === 'not-a-close') {
          notFitting++; // the gateway's own fresh read says it no longer closes the position: dropped
        } else {
          remaining.push(offer); // refused otherwise or not placed: kept, still offered
        }
      }
    } finally {
      putting.delete(ticker);
      if (remaining.length > 0) offers.set(ticker, remaining);
    }
    if (results.length > 0) say(lineBack(results.filter((r) => r.kind === 'placed').length, results.length));
    if (aged > 0) say(lineStale(aged));
    if (notFitting > 0) say(lineNotFitting(notFitting));
    return { kind: 'done', results, dropped: stale + lateStale + aged + notFitting };
  };

  return {
    async close(ticker: string): Promise<OneActionCloseResult> {
      try {
        if (running) return { kind: 'refused', reason: 'busy' };
        if (stopped) return { kind: 'refused', reason: 'stopped' };
        if (typeof ticker !== 'string' || ticker === '') {
          say(LINE_UNREADABLE);
          return { kind: 'refused', reason: 'unreadable' };
        }
        // The trading account, once for this Close: with none, nothing is read, cancelled or sent.
        const account = accountNow();
        if (account === undefined) {
          say(LINE_NO_ACCOUNT);
          return { kind: 'refused', reason: 'no-subaccount' };
        }
        const unreadable: OneActionCloseResult = { kind: 'refused', reason: 'unreadable' };
        const out = await alone<OneActionCloseResult>(ticker, { kind: 'refused', reason: 'busy' }, unreadable, () => run(ticker, account));
        if (out === unreadable) say(LINE_UNREADABLE);
        return out;
      } catch {
        // nothing rejects out of a Close; whatever was cancelled is already kept in its offer
        say(LINE_UNREADABLE);
        return { kind: 'refused', reason: 'unreadable' };
      }
    },

    async putBack(ticker: string): Promise<PutBackResult> {
      try {
        if (stopped) return { kind: 'refused', reason: 'stopped' };
        if (running) return { kind: 'refused', reason: 'busy' };
        if (typeof ticker !== 'string' || ticker === '') return { kind: 'none' };
        const stale = prune(ticker);
        if ((offers.get(ticker)?.length ?? 0) === 0) return { kind: 'none' };
        // The trading account, once for this put-back: with none, nothing is read or sent and the offers are kept.
        const account = accountNow();
        if (account === undefined) {
          say(LINE_NO_ACCOUNT);
          return { kind: 'refused', reason: 'no-subaccount' };
        }
        const unwatched: PutBackResult = { kind: 'refused', reason: 'unreadable' };
        const out = await alone<PutBackResult>(ticker, { kind: 'refused', reason: 'busy' }, unwatched, () => putBackRun(ticker, stale, account));
        if (out === unwatched) say(LINE_BACK_UNREADABLE);
        return out;
      } catch {
        // nothing rejects out of a put-back; what was taken out of the offer was being placed, so it is not offered again
        return { kind: 'refused', reason: 'unreadable' };
      }
    },

    offered(ticker: string): number {
      try {
        return offeredCount(ticker);
      } catch {
        return 0;
      }
    },

    stop(): void {
      stopped = true;
    },
  };
}
