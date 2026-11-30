/**
 * The ticket service (GUARDED: the order ticket and its summary; step ticket-i, KaDesk's decision 47; docs/order-entry.md, "What the ticket and its
 * summary show"). It answers the window's ticket requests in the core: the summary's figures (`preview`), the order (`place`, through the
 * gateway), the cancel, the one-action Close and its put-back, and the market's position and improvedbroccoli's resting orders (`subscribe`). The
 * window only shows what it returns: every money figure is worked out here, with the gateway's own arithmetic.
 *
 * - **preview:** a fresh read of the market (it must be the market asked for); one that isn't `active` is unavailable, and so is
 *   a price off the market's grid (`off-grid`, the gateway's check 9) and a count over the per-order cap (`over-per-order-cap`). The book side and YES price come from `toBookOrder`; the
 *   maximum cost and fee as the gateway counts them (`maxOrderCost`, and `maxOrderFee` with the largest fee multiplier in force from now on:
 *   unpriced is unavailable). The date is the gateway's (the PC's date, or the latest date any order counts against when that is later),
 *   and the day's cost before, after (before plus the maximum cost and fee) and the cap come with it; `overCap` is after over the cap (the
 *   gateway would refuse `daily-cap`). While the caps are lifted (KaDesk's decision 59, `capsLiftedUntil`) the per-order cap is 100 contracts (KaDesk's decision 61) and `overCap` is false,
 *   and the preview carries the lift's end. `wouldCross` is judged on the core's own live book (no book, not live, not reliable or not heard
 *   from within the gateway's silence limit is unavailable: the summary can't say). A resting order has no band (fluffyfiesta's decision 15, cut 3). A take's
 *   preview carries its slippage limit (ticket-band.ts, `takeLimit`, worked out as the press works it out, on that same book and the market's
 *   grid), and its cost, fee, day's cost after and payoff are counted at the limit; with no limit (nothing to fill, or a book or grid that
 *   can't be read) they stay at the price shown, and Take is off. The payoff (payout, profit if right, maximum
 *   loss) is shown only for a market that passes the $1-payout test, otherwise withheld with the test's fixed reason; it is worked out
 *   as if the order opens a position (the cost figures are the gateway's counting), which ticket-ii labels. The market's book is
 *   watched for the preview's length.
 * - **place:** the gateway is handed exactly `{ ticker, side, action, price, count }`: a resting order, never a close, a press, a
 *   confirmation refusal or a closing-only mark, whatever a caller put on the intent. `postOnly: false` goes with it only when the place
 *   is told exactly `false` (the ticket's toggle, fluffyfiesta's decision 15 cut 4): absent, `true` or anything else adds no `postOnly` key, which the
 *   gateway reads as post-only. The book is watched for the place's length (the gateway refuses a market whose book isn't watched).
 * - **take:** priced at the press (fluffyfiesta's decisions 26 point 3 and 28): the market's grid read fresh and the core's live book read last, the take's
 *   slippage limit (`takeLimit`) from the price the window showed; the gateway is handed `{ ticker, side, action, price, count, take: true }`
 *   with the price at the limit in the order side's own terms, and every outcome past that point carries the limit it was handed (`limit`: the window
 *   states it, not the preview's, which the book may have moved from). No live book (`book-not-live`), an unreadable, crossed or locked book
 *   (`book-not-live`), an empty opposite side (`nothing-to-fill`), no grid to count on (`off-grid`: a market read that fails, times out or is
 *   another market's included), a malformed intent (`malformed`) or a stop during the market read (`stopped`) refuses before the gateway: nothing is sent.
 * - **cancel:** the gateway's cancel. **amend:** the gateway's move of a resting order (fluffyfiesta's decisions 26 point 2 and 29 point 1), handed exactly
 *   `{ orderKey, price, count }`, the price the YES price (fluffyfiesta's decision 30); a gateway without one refuses it (`amend-off`), and a throw or an answer it
 *   doesn't know is `unknown`, never `amended`.
 *   **close:** the one-action Close, sent by the owner's one press of Close (fluffyfiesta's decision 15, cut 1: no second press). **putBack:** the put-back of the closing orders the last Close cancelled.
 * - **subscribe:** the market's position (the market's event from a market read, cached), improvedbroccoli's own open orders in it, how many
 *   other open orders the store holds in it (`others`) with the newest 20 of them listed (the store's order, oldest of those first), read-only and with no key (`elsewhere`), and how
 *   many closing orders are kept to put back: pushed at once (the orders as
 *   soon as the store answers, with the last known position or null, and again when the position arrives and differs), again 300 ms
 *   and 2 s after an order change names this market (or none: Kalshi's portfolio lags a fill by a second or two), and every 5 s;
 *   never two reads at once; stopped by the returned function and by `stop()`. A state whose orders can't be read is not pushed (the
 *   window keeps the last one); a position that can't be read is `null`.
 * - **stop:** ends every subscription; later calls are refused (`stopped`).
 *
 * None of them throws or rejects: a failure is a fixed reason. Lines are fixed phrases: never a ticker, a price, an ID or a key.
 */
import { TICKET_ELSEWHERE_MAX } from '@improvedbroccoli/protocol';
import type {
  TicketAmendResult,
  TicketCancelResult,
  TicketCloseResult,
  TicketIntent,
  TicketOrder,
  TicketOtherOrder,
  TicketPlaceResult,
  TicketPreview,
  TicketPutBackResult,
  TicketState,
  TicketTakeResult,
} from '@improvedbroccoli/protocol';
import { DAILY_CAP, FEED_SILENCE_LIMIT_MS, LIFTED_PER_ORDER_CAP, PER_ORDER_CAP, type AmendResult, type Gateway, type GatewayBook, type PlaceResult } from '../gateway/gateway';
import { CLOSE_READBACK_TRIES, type OneActionClose, type OneActionCloseResult, type PutBackResult } from '../gateway/one-action-close';
import { wouldCross } from '../gateway/price-band';
import type { Market, Positions } from '../kalshi/types';
import type { KalshiOrder } from '../kalshi/orders';
import { toBookOrder } from '../kalshi/orders-map';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import type { MarketFee } from '../ledger/order-fee';
import { pcLocalDate } from '../ledger/order-reconciler';
import { stepsFromOrderRead } from '../ledger/order-steps';
import type { CommittedOrder, OrderStepInput } from '../ledger/types';
import { payoutTest } from '../pricing/payout';
import { priceValidity } from '../pricing/ticks';
import { takeLimit, takeSlippageView, type TakeLimit } from './ticket-band';

export interface TicketServiceOptions {
  /** The gateway's place and cancel, and its move (fluffyfiesta's decision 29 point 1). Without `amend`, every move is refused `amend-off`. */
  gateway: Pick<Gateway, 'place' | 'cancel'> & Partial<Pick<Gateway, 'amend'>>;
  oneClose: Pick<OneActionClose, 'close' | 'putBack' | 'offered'>;
  /**
   * One order read back from Kalshi by its client order ID (the Close's read-back, `one-action-close.ts`): the take reads its outcome with it. Absent, a
   * failure or an order still resting leaves the take's fill `unreadable`.
   */
  readOrder?: (ticker: string, clientOrderId: string, subaccount: number) => Promise<KalshiOrder | undefined>;
  /**
   * The order tracker the gateway and the private feed write through (Kenning's decision 46): a take's read-back that ends the order (filled, or ended with some or none filled:
   * an immediate-or-cancel order can't rest) is recorded as the step the feed's own update would give; the tracker queues it and writes it asynchronously behind
   * the order's accepted step, and the store ends the row once it is written. Absent, the feed or the reconciler ends it as before.
   * A take that filled nothing is recorded at once; one that filled in full or in part is recorded only once `feedFills` shows the private feed has delivered
   * this order's fills (the owner's decision of 2026-11-23), so the gateway's never-flip check can't judge an order against a position that lacks this take's fill
   * while the take no longer counts as open. Until then the take stays counted (the safe side).
   */
  steps?: { record(steps: readonly OrderStepInput[]): void };
  /**
   * The 0.01-contract units the private feed has delivered for one Kalshi order ID (its fills, or its updates' fill count, whichever is larger). Never relied on
   * not to throw: a throw counts as 0. Absent, a filled or partly filled take's end is never recorded here (the feed or a lookup ends it).
   */
  feedFills?: (orderId: string) => number;
  /** A fresh read of the market (event, status, fee fields, payout fields). Rejects when unreadable. */
  market: (ticker: string) => Promise<Market>;
  feeOf: (ticker: string) => Promise<MarketFee | undefined>;
  ledger: { dayCost(localDate: string, subaccount: number): Promise<number>; latestLocalDate(): Promise<string | undefined>; openOrders(): Promise<CommittedOrder[]> };
  /** The positions of one account (the trading account, `account()`) in one event; rejects when unreadable. */
  positions: (eventTicker: string, subaccount: number) => Promise<Positions>;
  /**
   * The trading account (KaDesk's decision 57), asked at each use: the market's position is read for it, and the store's open orders shown are its own
   * (`subaccount === account`). Undefined (or a throw, or anything but an integer 0 to 63): no position is read and no stored order matches.
   */
  account: () => number | undefined;
  /**
   * The caps' 24-hour lift (KaDesk's decision 59 points 5 to 7), asked at each preview: the Unix ms the lift ends at, or null when the caps hold.
   * Absent, a throw, anything but a finite number after now, is null (the caps hold). While lifted the preview's per-order cap is 100 contracts (KaDesk's decision 61)
   * and it reports no cap breach, and carries the end of the lift so the window can say so; the gateway's own lift decides the order.
   */
  capsLiftedUntil?: () => number | null;
  /** The market's live book (the gateway's view), undefined when not watched; and a watch on it (returns its release). */
  book: (ticker: string) => GatewayBook | undefined;
  watchBook: (ticker: string) => () => void;
  /** Called whenever the private feed hears a fill or an order update (with the market's ticker when known): the state is read again. */
  onOrdersChanged: (listener: (ticker: string | undefined) => void) => () => void;
  log: (line: string) => void;
  now?: () => number;
  localDate?: (ms: number) => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface TicketService {
  /** `take` previews a take (Kenning's decision 46): with its slippage limit, and its cost and fee counted at it. */
  preview(intent: TicketIntent, take?: boolean): Promise<TicketPreview>;
  /** `postOnly` is the ticket's toggle (fluffyfiesta's decision 15, cut 4): only exactly `false` sends the order without post-only; anything else is post-only. */
  place(intent: TicketIntent, postOnly?: boolean): Promise<TicketPlaceResult>;
  /** The take order (Kenning's decision 46), sent by the owner's one press of Take (fluffyfiesta's decision 15, cut 1) at its slippage limit (fluffyfiesta's decisions 26 point 3 and 28). */
  take(intent: TicketIntent): Promise<TicketTakeResult>;
  cancel(orderKey: string): Promise<TicketCancelResult>;
  /** Moves one of improvedbroccoli's own resting orders to its new YES `price` and the `count` that should rest after it (fluffyfiesta's decisions 26 point 2, 29 point 1 and 30). */
  amend(orderKey: string, price: number, count: number): Promise<TicketAmendResult>;
  /** The one-action Close, sent by the owner's one press of Close (fluffyfiesta's decision 15, cut 1). */
  close(ticker: string): Promise<TicketCloseResult>;
  putBack(ticker: string): Promise<TicketPutBackResult>;
  /** The market's state now and at every change (and every 5 s), until the returned function is called. */
  subscribe(ticker: string, push: (state: TicketState) => void): () => void;
  stop(): void;
}

/** How long a read the service makes may take before it counts as failed (the gateway's own deadline). */
export const TICKET_READ_DEADLINE_MS = 20_000;
/** A subscription reads again this long after an order change names its market. */
export const TICKET_REFRESH_MS = 300;
/** A subscription reads again this often, whatever happens. */
export const TICKET_POLL_MS = 5_000;
/** How long a filled or partly filled take waits, in the background, for the private feed to deliver its fills before its end is recorded. */
export const TAKE_FEED_FILL_WAIT_MS = 10_000;
/** How often that wait looks. */
const TAKE_FEED_FILL_POLL_MS = 100;
/** One dollar in $0.000001 units (money.ts), per contract; a count of 0.01 contracts pays this over 100. */
const PAYOUT_PER_UNIT = 10_000;

const TIMED_OUT = Symbol('timed out');

/** A subscription reads once more this long after an order change: Kalshi's portfolio lags a fill by a second or two. */
export const TICKET_LATE_REFRESH_MS = 2_000;

/** A book heard from within the gateway's silence limit (the gateway's own test). */
const heardLately = (ms: unknown): boolean => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= FEED_SILENCE_LIMIT_MS;

/** The order states in which an order has ended: it is not shown as open. */
const ENDED = new Set<string>(['refused', 'canceled', 'executed']);

export function createTicketService(o: TicketServiceOptions): TicketService {
  const now = o.now ?? Date.now;
  const localDate = o.localDate ?? pcLocalDate;
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  let stopped = false;
  const stoppers = new Set<() => void>();
  /** The market's event, from a market read: it does not change. */
  const events = new Map<string, string>();

  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // A line that can't be written changes nothing.
    }
  };

  /** A read with a deadline: its answer, or `TIMED_OUT`; a rejection stays a rejection. A late answer is ignored. */
  const within = <T>(read: () => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
    new Promise<T | typeof TIMED_OUT>((resolve, reject) => {
      let done = false;
      let timer: unknown;
      try {
        timer = setTimer(() => {
          if (done) return;
          done = true;
          resolve(TIMED_OUT);
        }, ms);
      } catch {
        // No timer: the read goes without a deadline.
      }
      const finish = (): void => {
        done = true;
        try {
          if (timer !== undefined) clearTimer(timer);
        } catch {
          // Nothing to clear.
        }
      };
      let started: Promise<T>;
      try {
        started = read();
      } catch (e) {
        finish();
        reject(e);
        return;
      }
      started.then(
        (v) => {
          if (done) return;
          finish();
          resolve(v);
        },
        (e: unknown) => {
          if (done) return;
          finish();
          reject(e);
        },
      );
    });

  /** The release of a watch on the market's book, or undefined when it can't be taken. */
  const watch = (ticker: string): (() => void) | undefined => {
    try {
      const release = o.watchBook(ticker);
      return typeof release === 'function' ? release : () => undefined;
    } catch {
      return undefined;
    }
  };
  const release = (r: () => void): void => {
    try {
      r();
    } catch {
      // A release that fails changes nothing here.
    }
  };

  /** The core's live book for the market (the gateway's view) when it is live, reliable and heard from within the gateway's silence limit; undefined otherwise, and on a throw. */
  const liveBook = (ticker: string): GatewayBook | undefined => {
    try {
      const book = o.book(ticker);
      return typeof book === 'object' && book !== null && book.feedLive === true && book.reliable === true && heardLately(book.silentMs) ? book : undefined;
    } catch {
      return undefined;
    }
  };

  // ---- preview ------------------------------------------------------------------------------------------------

  const unavailable = (reason: string): TicketPreview => ({ kind: 'unavailable', reason });

  /** The end of the caps' lift when it is on at `atMs`; undefined otherwise (absent, a throw, not a safe integer, or already over: the caps hold). */
  const liftedUntilAt = (atMs: number): number | undefined => {
    try {
      const until: unknown = o.capsLiftedUntil?.();
      return typeof until === 'number' && Number.isSafeInteger(until) && until > atMs ? until : undefined;
    } catch {
      return undefined;
    }
  };

  const previewInner = async (intent: TicketIntent, take: boolean): Promise<TicketPreview> => {
    const ticker = intent.ticker;
    let market: Market | typeof TIMED_OUT;
    try {
      market = await within(() => o.market(ticker), TICKET_READ_DEADLINE_MS);
    } catch {
      return unavailable('market-unreadable');
    }
    if (market === TIMED_OUT || typeof market !== 'object' || market === null) return unavailable('market-unreadable');
    // The market read must be the market asked for, as the gateway and the Close check.
    if (market.ticker !== ticker) return unavailable('market-unreadable');
    if (market.status !== 'active') return unavailable('market-not-active');
    // The order group for the market's exchange index (or its absence) is the gateway's decision (Kenning's decision 39): the preview doesn't hold the groups.

    let bookSide: 'bid' | 'ask';
    let yesPrice: number;
    let maxCost: number;
    try {
      ({ bookSide, yesPrice } = toBookOrder({ side: intent.side, action: intent.action, price: intent.price }));
      maxCost = maxOrderCost(bookSide, yesPrice, intent.count);
    } catch {
      return unavailable('bad-order');
    }
    // The gateway's own shape checks (check 9: the YES price on the market's grid, unknown bands refuse; then the per-order cap).
    if (priceValidity(yesPrice, Array.isArray(market.priceRanges) ? market.priceRanges : null) !== 'valid') return unavailable('off-grid');
    // The lift, read once for this preview: while it holds, the per-order cap is the lifted one (100 contracts, KaDesk's decision 61) and there is no other cap breach.
    const atMs = now();
    const liftedUntil = liftedUntilAt(atMs);
    if (intent.count > (liftedUntil === undefined ? PER_ORDER_CAP : LIFTED_PER_ORDER_CAP)) return unavailable('over-per-order-cap');

    let multiplier: ReturnType<MarketFee['largestSince']>;
    try {
      const fee = await within(() => o.feeOf(ticker), TICKET_READ_DEADLINE_MS);
      multiplier = fee === TIMED_OUT || fee === undefined ? undefined : fee.largestSince(atMs);
    } catch {
      multiplier = undefined;
    }
    if (multiplier === undefined) return unavailable('unpriced');
    let maxFee: number | undefined;
    try {
      maxFee = maxOrderFee(multiplier, bookSide, yesPrice, intent.count);
    } catch {
      return unavailable('bad-order');
    }
    if (maxFee === undefined) return unavailable('unpriced');

    // The date the gateway would count the order against: the PC's, or the latest date any order counted against when that is later.
    // The day's cost is the trading account's own (the owner's choice of 2026-11-21): with no valid account there is no day's cost to show.
    const account = accountNow();
    if (account === undefined) return unavailable('no-subaccount');
    let before: number;
    try {
      const today = localDate(atMs);
      const latest = await within(() => o.ledger.latestLocalDate(), TICKET_READ_DEADLINE_MS);
      if (latest === TIMED_OUT) return unavailable('day-unreadable');
      const date = latest !== undefined && latest > today ? latest : today;
      const day = await within(() => o.ledger.dayCost(date, account), TICKET_READ_DEADLINE_MS);
      if (day === TIMED_OUT || !Number.isSafeInteger(day) || day < 0) return unavailable('day-unreadable');
      before = day;
    } catch {
      return unavailable('day-unreadable');
    }
    // Judged on the core's own live book, as late as it can be: a book that isn't live, reliable and watched can't say.
    const book = liveBook(ticker);
    if (book === undefined) return unavailable('no-live-book');
    const cross = wouldCross({ bookSide, yesPrice, bestBid: book.bestBid, bestAsk: book.bestAsk });
    // A take's slippage limit, worked out as the press works it out, on the same book and market (a resting order has no band: fluffyfiesta's decision 15, cut 3).
    const limit: TakeLimit | undefined = take
      ? takeLimit({ side: intent.side, bookSide, shown: yesPrice, bestBid: book.bestBid, bestAsk: book.bestAsk, priceRanges: market.priceRanges })
      : undefined;
    // A take is sent at its limit, so its cost and fee are counted there (with no limit Take is off, and they stay at the price shown).
    if (limit?.kind === 'limit') {
      let atLimit: number | undefined;
      try {
        maxCost = maxOrderCost(bookSide, limit.yesPrice, intent.count);
        atLimit = maxOrderFee(multiplier, bookSide, limit.yesPrice, intent.count);
      } catch {
        return unavailable('bad-order');
      }
      if (atLimit === undefined) return unavailable('unpriced');
      maxFee = atLimit;
    }
    const after = before + maxCost + maxFee;
    if (!Number.isSafeInteger(after)) return unavailable('bad-order');
    const slippage = limit === undefined ? {} : { slippage: takeSlippageView(limit) };

    let payoff: Extract<TicketPreview, { kind: 'ok' }>['payoff'];
    try {
      const test = payoutTest(market, []);
      if (test.result.kind === 'pays-one-dollar') {
        const payout = intent.count * PAYOUT_PER_UNIT;
        payoff = { kind: 'value', payout, profitIfRight: payout - maxCost - maxFee, maxLoss: maxCost + maxFee };
      } else {
        payoff = { kind: 'withheld', reason: test.result.kind === 'fraction' ? 'not-one-dollar' : 'payout-unknown' };
      }
    } catch {
      payoff = { kind: 'withheld', reason: 'payout-unknown' };
    }

    const dayCap = DAILY_CAP;
    if (liftedUntil !== undefined) {
      return { kind: 'ok', maxCost, maxFee, dayCostBefore: before, dayCostAfter: after, dayCap, overCap: false, capsLiftedUntil: liftedUntil, wouldCross: cross, ...slippage, payoff };
    }
    return { kind: 'ok', maxCost, maxFee, dayCostBefore: before, dayCostAfter: after, dayCap, overCap: after > dayCap, wouldCross: cross, ...slippage, payoff };
  };

  const preview = async (intent: TicketIntent, take = false): Promise<TicketPreview> => {
    if (stopped) return unavailable('stopped');
    const r = watch(intent.ticker);
    if (r === undefined) return unavailable('no-live-book');
    try {
      return await previewInner(intent, take === true);
    } catch {
      log('ticket: preview failed');
      return unavailable('failed');
    } finally {
      release(r);
    }
  };

  // ---- place and cancel -----------------------------------------------------------------------------------------

  /** An unknown result with Kalshi's code on it when that is a plain lowercase word, as the window shows codes; the outcome stays unknown. */
  const withCode = <T extends { kind: 'unknown' }>(u: T, code: unknown): T & { code?: string } =>
    typeof code === 'string' && /^[a-z][a-z_-]{0,39}$/.test(code) ? { ...u, code } : u;

  const place = async (intent: TicketIntent, postOnly?: boolean): Promise<TicketPlaceResult> => {
    if (stopped) return { kind: 'refused', reason: 'stopped' };
    const r = watch(intent.ticker);
    if (r === undefined) return { kind: 'refused', reason: 'book-not-watched' };
    try {
      // Exactly the five fields of a resting order: nothing a caller adds (a close, a press, a flag) goes on. Post-only is dropped only when
      // told exactly `false` (fluffyfiesta's decision 15, cut 4); anything else adds no key, which the gateway reads as post-only (fail closed).
      const result: PlaceResult = await o.gateway.place({
        ticker: intent.ticker,
        side: intent.side,
        action: intent.action,
        price: intent.price,
        count: intent.count,
        ...(postOnly === false ? { postOnly: false } : {}),
      });
      switch (result.kind) {
        case 'placed':
          return { kind: 'placed' };
        case 'refused':
          return { kind: 'refused', reason: result.reason };
        case 'not-placed':
          return { kind: 'not-placed', code: result.code };
        default:
          // The gateway's code (Kalshi's refusal that doesn't prove nothing was placed) goes with it when it is a plain lowercase word (Kenning's decision 40).
          return withCode({ kind: 'unknown' }, result.code);
      }
    } catch {
      // Whether it was placed can't be said: unknown, never refused.
      log('ticket: place outcome unknown');
      return { kind: 'unknown' };
    } finally {
      release(r);
    }
  };

  /** Waits `ms` on the service's own timer; a timer that can't be set waits not at all. */
  const sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      try {
        setTimer(resolve, ms);
      } catch {
        resolve();
      }
    });

  /** The take's order read back until it isn't resting (the Close's read-back, one second apart): the order once it has ended; undefined when that can't be told. */
  const takenOf = async (ticker: string, clientOrderId: string): Promise<KalshiOrder | undefined> => {
    const account = accountNow();
    if (account === undefined || o.readOrder === undefined) return undefined;
    for (let i = 0; i < CLOSE_READBACK_TRIES; i++) {
      if (stopped) return undefined;
      if (i > 0) {
        await sleep(1000);
        if (stopped) return undefined;
      }
      let seen: KalshiOrder | undefined;
      try {
        seen = await within(() => (o.readOrder as NonNullable<typeof o.readOrder>)(ticker, clientOrderId, account), TICKET_READ_DEADLINE_MS).then((v) => (v === TIMED_OUT ? undefined : v));
      } catch {
        seen = undefined;
      }
      if (typeof seen === 'object' && seen !== null && seen.status !== 'resting') return seen;
    }
    return undefined;
  };

  /** The units the private feed delivered for the order; a missing option, a throw or anything but a count is 0. */
  const feedFillsOf = (orderId: string): number => {
    if (o.feedFills === undefined) return 0;
    try {
      const n = o.feedFills(orderId);
      return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  };

  /**
   * Records the end of a take that filled (in full or in part) once the private feed has delivered its fills (`feedFills` reaches the read's count), looking
   * every 100 ms until `TAKE_FEED_FILL_WAIT_MS` have passed on the service's clock, in the background (the page's answer is not delayed). A wait that runs out
   * records nothing: the feed or a lookup ends it, and so when the feed has delivered more fills than the read shows (the read is behind). Never throws; logs
   * fixed phrases only.
   */
  const endWhenFeedHeard = async (placed: { orderKey: string; orderId: string }, seen: KalshiOrder): Promise<void> => {
    try {
      if (o.steps === undefined || o.feedFills === undefined) return;
      // timed: the wait ends at a deadline on the service's own clock, looking every 100 ms; the looks are capped too, so a sleep that resolves at once
      // (a timer that can't be set) can't spin the core until the deadline
      const deadline = now() + TAKE_FEED_FILL_WAIT_MS;
      const maxLooks = Math.ceil(TAKE_FEED_FILL_WAIT_MS / TAKE_FEED_FILL_POLL_MS) + 1;
      for (let looks = 1; ; looks++) {
        if (stopped) return;
        const heard = feedFillsOf(placed.orderId);
        // a feed ahead of the read: the read is behind it, so nothing is recorded (the feed or a lookup ends it)
        if (heard > seen.fillCount) return;
        if (heard === seen.fillCount) {
          endInStore(placed, seen);
          return;
        }
        if (now() >= deadline || looks >= maxLooks) break;
        await sleep(TAKE_FEED_FILL_POLL_MS);
      }
      log("ticket: a take's fills were not heard from the feed in time; the feed or a lookup ends it");
    } catch {
      // nothing here may reach the page; the row stays open for the feed or the lookup
    }
  };

  /**
   * Hands the end of a take the read-back saw to the tracker (Kenning's decision 46), which queues the step and writes it asynchronously. Never throws; an order that isn't
   * the one placed records nothing. Called at once for a take that filled nothing, and by `endWhenFeedHeard` for one that filled.
   */
  const endInStore = (placed: { orderKey: string; orderId: string }, seen: KalshiOrder): void => {
    if (o.steps === undefined || seen.orderId !== placed.orderId) return;
    try {
      o.steps.record(stepsFromOrderRead(placed.orderKey, seen, now()));
    } catch {
      log('ticket: the end of a take could not be handed to the tracker');
    }
  };

  /**
   * The take's price at the press (fluffyfiesta's decisions 26 point 3 and 28): its slippage limit (`takeLimit`) from the price the window showed, on the market's grid
   * read fresh (as the preview reads it) and the core's live book read last, in the order side's own terms; or the refusal that sends nothing. Never throws.
   */
  const takePriceOf = async (intent: TicketIntent): Promise<{ price: number } | { refuse: string }> => {
    let bookSide: 'bid' | 'ask';
    let yesPrice: number;
    try {
      ({ bookSide, yesPrice } = toBookOrder({ side: intent.side, action: intent.action, price: intent.price }));
    } catch {
      return { refuse: 'malformed' };
    }
    // A read that fails, times out or isn't the market asked for leaves no grid to count on: `off-grid`.
    let priceRanges: unknown;
    try {
      const market = await within(() => o.market(intent.ticker), TICKET_READ_DEADLINE_MS);
      priceRanges = market !== TIMED_OUT && typeof market === 'object' && market !== null && market.ticker === intent.ticker ? market.priceRanges : undefined;
    } catch {
      priceRanges = undefined;
    }
    if (stopped) return { refuse: 'stopped' };
    const book = liveBook(intent.ticker);
    if (book === undefined) return { refuse: 'book-not-live' };
    const limit = takeLimit({ side: intent.side, bookSide, shown: yesPrice, bestBid: book.bestBid, bestAsk: book.bestAsk, priceRanges });
    return limit.kind === 'limit' ? { price: limit.price } : { refuse: limit.kind };
  };

  const take = async (intent: TicketIntent): Promise<TicketTakeResult> => {
    if (stopped) return { kind: 'refused', reason: 'stopped' };
    const r = watch(intent.ticker);
    if (r === undefined) return { kind: 'refused', reason: 'book-not-watched' };
    // The price handed to the gateway: every outcome past this point carries it as `limit`, so the window states the bound the order went with,
    // not the preview's (the book may have moved between the two). Undefined until the take is priced: a refusal before then sends nothing.
    let limit: number | undefined;
    try {
      const priced = await takePriceOf(intent);
      if ('refuse' in priced) return { kind: 'refused', reason: priced.refuse };
      limit = priced.price;
      // The five fields with the price at the take's limit, and the take: nothing a caller adds goes on (one press of Take sends it, fluffyfiesta's decision 15, cut 1;
      // nothing asks, cut 2).
      const result: PlaceResult = await o.gateway.place({
        ticker: intent.ticker,
        side: intent.side,
        action: intent.action,
        price: limit,
        count: intent.count,
        take: true,
      });
      switch (result.kind) {
        case 'refused':
          // The gateway refused it: nothing was sent, so no limit is claimed.
          return { kind: 'refused', reason: result.reason };
        case 'not-placed':
          return { kind: 'not-placed', code: result.code, limit };
        case 'placed': {
          // Placed is "accepted", not "filled": the order is read back, as the Close's is.
          const seen = await takenOf(intent.ticker, result.orderKey);
          const filled = seen !== undefined && Number.isSafeInteger(seen.fillCount) && seen.fillCount >= 0 ? seen.fillCount : undefined;
          // An order read back that isn't the one placed is unconfirmed, as in the Close's read-back: never a fill result from another order.
          if (seen === undefined || seen.orderId !== result.orderId || filled === undefined || filled > intent.count) return { kind: 'unreadable', placed: true, limit };
          // "Nothing filled" is a cancelled order with no fills. An executed order with none, or with fewer than it was placed for, contradicts itself: unreadable.
          if (seen.status === 'executed' && (filled === 0 || filled < seen.initialCount)) return { kind: 'unreadable', placed: true, limit };
          // A final answer (it can't rest: filled, partly filled or nothing filled) hands the order's end to the tracker, the step the feed's own update gives
          // (the same tracker, the same step: a later feed update for it is a repeat and changes nothing). The tracker queues the step and writes it
          // asynchronously, behind the order's accepted step, so the store ends the row once the queued step is written. Nothing filled: recorded at once. Filled
          // in full or in part: recorded only once the private feed has delivered this order's fills (a background wait of up to `TAKE_FEED_FILL_WAIT_MS`; the
          // answer to the page is not delayed), so the never-flip check can't see a position without this take's fill while the take no longer counts as open;
          // if the wait runs out, nothing is recorded and the feed or a lookup ends it. Unreadable records nothing: the lookup settles it.
          // A read behind the feed (the feed has delivered more fills than the read shows) records nothing, here and below; the answer to the page stays as the read says.
          if (filled === 0) {
            if (feedFillsOf(result.orderId) <= filled) endInStore(result, seen);
            return { kind: 'none', limit };
          }
          void endWhenFeedHeard(result, seen);
          return { kind: filled === intent.count ? 'filled' : 'partial', filled, left: intent.count - filled, limit };
        }
        default:
          return withCode({ kind: 'unknown', limit }, result.code);
      }
    } catch {
      // Whether it was placed can't be said: unknown, never refused. A take of unknown outcome is never resent. It carries the limit once the take was
      // priced (the gateway may have sent it at that price).
      log('ticket: take outcome unknown');
      return limit === undefined ? { kind: 'unknown' } : { kind: 'unknown', limit };
    } finally {
      release(r);
    }
  };

  const cancel = async (orderKey: string): Promise<TicketCancelResult> => {
    if (stopped) return { kind: 'not-sent', reason: 'stopped' };
    try {
      const result = await o.gateway.cancel(orderKey);
      if (result.kind === 'canceled') return { kind: 'canceled' };
      if (result.kind === 'not-sent') return { kind: 'not-sent', reason: result.reason };
      return { kind: 'not-confirmed' };
    } catch {
      return { kind: 'not-confirmed' };
    }
  };

  /** A count the gateway gave with a move, in 0.01-contract units: a safe integer of 0 or more, or null (absent or unreadable: unknown, never 0). */
  const countOrNull = (n: unknown): number | null => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);

  /** The market of one of the store's open orders, by its key, or undefined when it isn't one or the store can't be read in time. */
  const marketOfOrder = async (orderKey: string): Promise<string | undefined> => {
    try {
      const open = await within(() => o.ledger.openOrders(), TICKET_READ_DEADLINE_MS);
      if (open === TIMED_OUT || !Array.isArray(open)) return undefined;
      const order = open.find((c) => c.orderKey === orderKey);
      return typeof order?.ticker === 'string' ? order.ticker : undefined;
    } catch {
      return undefined;
    }
  };

  const amend = async (orderKey: string, price: number, count: number): Promise<TicketAmendResult> => {
    if (stopped) return { kind: 'refused', reason: 'stopped' };
    if (typeof o.gateway.amend !== 'function') return { kind: 'refused', reason: 'amend-off' };
    // The order's book is watched for the move's length, as for a place (the gateway refuses a market whose book isn't watched). The market is
    // the store's, found by the key, and only chooses the watch: the gateway reads the stored order itself, so an order not found here goes on
    // to the gateway's own refusal, and a market that isn't the order's leaves its book unwatched (`book-not-watched`, fail closed).
    const ticker = await marketOfOrder(orderKey);
    const r = ticker === undefined ? undefined : watch(ticker);
    if (ticker !== undefined && r === undefined) return { kind: 'refused', reason: 'book-not-watched' };
    try {
      // Exactly the three fields, the price the YES price (fluffyfiesta's decision 30): the order's market and book side are the stored order's, never the window's.
      const result: AmendResult = await o.gateway.amend({ orderKey, price, count });
      // Each answer is read field by field; one whose fields aren't the kind's (or a kind it doesn't know) is unknown, never amended.
      switch (result?.kind) {
        case 'amended':
          return { kind: 'amended', filled: countOrNull(result.filledByAmend), left: countOrNull(result.remainingCount) };
        case 'refused':
          return typeof result.reason === 'string' ? { kind: 'refused', reason: result.reason } : { kind: 'unknown' };
        case 'not-amended':
          return typeof result.code === 'string' ? { kind: 'not-amended', code: result.code } : { kind: 'unknown' };
        case 'unknown':
          // Its code goes with it when it is a plain lowercase word, as the place's (Kenning's decision 40).
          return withCode({ kind: 'unknown' }, result.code);
        default:
          log('ticket: amend outcome unknown');
          return { kind: 'unknown' };
      }
    } catch {
      // Whether it was moved can't be said: unknown, never refused.
      log('ticket: amend outcome unknown');
      return { kind: 'unknown' };
    } finally {
      if (r !== undefined) release(r);
    }
  };

  // ---- close and put-back -----------------------------------------------------------------------------------------

  const offeredNow = (ticker: string): number => {
    try {
      const n = o.oneClose.offered(ticker);
      return Number.isSafeInteger(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  };

  /** Fails closed: a result this doesn't recognise, or a close whose outcome can't be told, is `unknown` (it may have gone), never `placed`. */
  const mapClose = (r: OneActionCloseResult, ticker: string): TicketCloseResult => {
    switch (r.kind) {
      case 'refused':
        return { kind: 'refused', reason: r.reason };
      case 'flat':
        return { kind: 'flat', fractionLeft: r.fractionLeft };
      case 'blocked':
        return { kind: 'blocked' };
      case 'not-placed':
        if (r.result.kind === 'refused') return { kind: 'not-placed', reason: r.result.reason, putBack: r.putBack };
        if (r.result.kind === 'not-placed') return { kind: 'not-placed', reason: r.result.code, putBack: r.putBack };
        // An unknown outcome (or anything else): the close may have gone and filled.
        return withCode({ kind: 'unknown', putBack: r.putBack }, r.result.kind === 'unknown' ? r.result.code : undefined);
      case 'placed':
        return { kind: 'placed', filled: r.filled ?? null, left: r.left ?? null, fractionLeft: r.fractionLeft, putBack: r.putBack };
      default:
        return { kind: 'unknown', putBack: offeredNow(ticker) };
    }
  };

  const close = async (ticker: string): Promise<TicketCloseResult> => {
    if (stopped) return { kind: 'refused', reason: 'stopped' };
    try {
      // One press of Close brought the request here (fluffyfiesta's decision 15, cut 1): the one-action Close takes no press.
      return mapClose(await o.oneClose.close(ticker), ticker);
    } catch {
      // Whether the close went can't be said: unknown, never not-placed.
      log('ticket: close outcome unknown');
      return { kind: 'unknown', putBack: offeredNow(ticker) };
    }
  };

  const mapPutBack = (r: PutBackResult): TicketPutBackResult => {
    if (r.kind === 'none') return { kind: 'none' };
    if (r.kind === 'refused') return { kind: 'refused', reason: r.reason };
    let placed = 0;
    let refused = 0;
    let unknown = 0;
    for (const x of r.results) {
      if (x.kind === 'placed') placed++;
      else if (x.kind === 'refused' || x.kind === 'not-placed') refused++;
      else unknown++; // An unknown outcome (or one not recognised): the order may rest.
    }
    return { kind: 'done', placed, refused, dropped: r.dropped, unknown };
  };

  const putBack = async (ticker: string): Promise<TicketPutBackResult> => {
    if (stopped) return { kind: 'refused', reason: 'stopped' };
    try {
      return mapPutBack(await o.oneClose.putBack(ticker));
    } catch {
      log('ticket: put-back outcome unknown');
      return { kind: 'refused', reason: 'unknown' };
    }
  };

  // ---- the market's state -------------------------------------------------------------------------------------------

  /** The market's signed position from the event's positions, 0 when it isn't listed; null when the read can't be used. */
  const positionOf = (read: unknown, ticker: string): number | null => {
    const r = read as Positions;
    if (typeof r !== 'object' || r === null || !Array.isArray(r.markets)) return null;
    let found = 0;
    let n = 0;
    for (const p of r.markets) {
      if (typeof p !== 'object' || p === null || typeof p.ticker !== 'string' || !Number.isSafeInteger(p.position)) return null;
      if (p.ticker === ticker) {
        found = p.position;
        n++;
      }
    }
    return n > 1 ? null : found;
  };

  /** The trading account now, or undefined when none is set (a throw, or anything but an integer 0 to 63, is none). */
  const accountNow = (): number | undefined => {
    try {
      const a: unknown = o.account();
      return typeof a === 'number' && Number.isInteger(a) && a >= 0 && a <= 63 ? a : undefined;
    } catch {
      return undefined;
    }
  };

  const readPosition = async (ticker: string): Promise<number | null> => {
    try {
      const account = accountNow();
      if (account === undefined) return null;
      let event = events.get(ticker);
      if (event === undefined) {
        const m = await within(() => o.market(ticker), TICKET_READ_DEADLINE_MS);
        if (m === TIMED_OUT || typeof m !== 'object' || m === null || m.ticker !== ticker || typeof m.eventTicker !== 'string' || m.eventTicker === '') return null;
        event = m.eventTicker;
        events.set(ticker, event);
      }
      const eventTicker = event;
      const read = await within(() => o.positions(eventTicker, account), TICKET_READ_DEADLINE_MS);
      return read === TIMED_OUT ? null : positionOf(read, ticker);
    } catch {
      return null;
    }
  };

  // `count` is the store's count: a `CommittedOrder` carries nothing about fills, so the remaining count (what can still fill) can't be
  // worked out here; the figure is the order's size and price as committed (a move, fluffyfiesta's decision 29 point 1, changes neither here: plan step 6).
  const toTicketOrder = (c: CommittedOrder): TicketOrder => ({
    orderKey: c.orderKey,
    side: 'yes',
    action: c.bookSide === 'bid' ? 'buy' : 'sell',
    price: c.yesPrice,
    count: c.count,
    state: c.state,
  });

  /** An order placed elsewhere, shown read-only: as `toTicketOrder` but with no key, so nothing in the window can name it to cancel it. */
  const toOtherOrder = (c: CommittedOrder): TicketOtherOrder => ({
    side: 'yes',
    action: c.bookSide === 'bid' ? 'buy' : 'sell',
    price: c.yesPrice,
    count: c.count,
    state: c.state,
  });

  /**
   * The store's open orders in the market, the trading account's (none when no account is set): improvedbroccoli's own, in YES terms, how many others there are (placed
   * elsewhere: they count toward the caps and can block the Close), and the newest few of those (the store lists oldest first), listed without keys. Undefined when the
   * store can't be read.
   */
  const readOrders = async (ticker: string): Promise<{ orders: TicketOrder[]; others: number; elsewhere: TicketOtherOrder[] } | undefined> => {
    try {
      const all = await within(() => o.ledger.openOrders(), TICKET_READ_DEADLINE_MS);
      if (all === TIMED_OUT || !Array.isArray(all)) return undefined;
      const account = accountNow();
      const here = all.filter((c) => account !== undefined && c.subaccount === account && c.ticker === ticker && !ENDED.has(c.state));
      const elsewhere = here.filter((c) => c.source !== 'improvedbroccoli');
      return {
        orders: here.filter((c) => c.source === 'improvedbroccoli').map(toTicketOrder),
        others: elsewhere.length,
        elsewhere: elsewhere.slice(-TICKET_ELSEWHERE_MAX).map(toOtherOrder),
      };
    } catch {
      return undefined;
    }
  };

  const subscribe = (ticker: string, push: (state: TicketState) => void): (() => void) => {
    if (stopped) return () => undefined;
    let active = true;
    let reading = false;
    let again = false;
    let failedLogged = false;
    let refreshTimer: unknown;
    let refreshArmed = false;
    let lateTimer: unknown;
    let pollTimer: unknown;
    let off: (() => void) | undefined;
    /** The position last read (null before the first read, and when it couldn't be read). */
    let lastPosition: number | null = null;

    const pushState = (orders: TicketOrder[], others: number, elsewhere: TicketOtherOrder[], position: number | null): void => {
      try {
        push({ position, orders, others, elsewhere, offered: offeredNow(ticker) });
      } catch {
        log('ticket: the state could not be pushed');
      }
    };

    const read = async (): Promise<void> => {
      reading = true;
      try {
        do {
          again = false;
          // Both reads start together; the orders are pushed as soon as the store answers (with the last known position), so a slow
          // positions read never holds back the order list, and the state is pushed again when the position arrives and differs.
          const ordersRead = readOrders(ticker);
          const positionRead = readPosition(ticker);
          const stored = await ordersRead;
          if (!active) return;
          const pushedPosition = lastPosition;
          if (stored === undefined) {
            if (!failedLogged) log('ticket: the market state could not be read');
            failedLogged = true;
          } else {
            failedLogged = false;
            pushState(stored.orders, stored.others, stored.elsewhere, lastPosition);
          }
          // Still one read at a time: the next waits for the position too.
          const position = await positionRead;
          if (!active) return;
          lastPosition = position;
          if (stored !== undefined && position !== pushedPosition) {
            pushState(stored.orders, stored.others, stored.elsewhere, position);
          }
        } while (again && active);
      } finally {
        reading = false;
      }
    };

    /** One read at a time: a request while one runs makes it run once more when it ends. */
    const trigger = (): void => {
      if (!active) return;
      if (reading) {
        again = true;
        return;
      }
      void read();
    };

    const armPoll = (): void => {
      try {
        pollTimer = setTimer(() => {
          pollTimer = undefined;
          if (!active) return;
          armPoll();
          trigger();
        }, TICKET_POLL_MS);
      } catch {
        pollTimer = undefined;
      }
    };

    const end = (): void => {
      if (!active) return;
      active = false;
      stoppers.delete(end);
      try {
        if (refreshTimer !== undefined) clearTimer(refreshTimer);
        if (lateTimer !== undefined) clearTimer(lateTimer);
        if (pollTimer !== undefined) clearTimer(pollTimer);
      } catch {
        // Nothing left to clear.
      }
      refreshTimer = undefined;
      lateTimer = undefined;
      pollTimer = undefined;
      refreshArmed = false;
      try {
        off?.();
      } catch {
        // The listener is gone anyway.
      }
      off = undefined;
    };
    stoppers.add(end);

    try {
      off = o.onOrdersChanged((t) => {
        if (!active || (t !== undefined && t !== ticker)) return;
        // Kalshi's portfolio lags a fill by a second or two: once more 2 s after the latest change (a new change starts the 2 s again).
        try {
          if (lateTimer !== undefined) clearTimer(lateTimer);
          lateTimer = setTimer(() => {
            lateTimer = undefined;
            trigger();
          }, TICKET_LATE_REFRESH_MS);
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
          }, TICKET_REFRESH_MS);
        } catch {
          refreshArmed = false;
          trigger();
        }
      });
    } catch {
      off = undefined;
    }
    armPoll();
    trigger();
    return end;
  };

  const stop = (): void => {
    stopped = true;
    for (const end of [...stoppers]) end();
  };

  return { preview, place, take, cancel, amend, close, putBack, subscribe, stop };
}
