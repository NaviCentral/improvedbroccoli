// The fake core's checks (KaDesk's decision 62): the ticket preview's answers and the gateway's refusals, as the real core makes them, for what a fake market can
// hold (a quote, a live book, a status, a tick). Pure; not shipped; synthetic data only. Each rule cites its real file:
// - packages/core/src/ticket/ticket-service.ts (`previewInner`): the unavailable reasons and their order;
// - packages/core/src/gateway/gateway.ts (`checkAndCommit`, `DAILY_CAP`, `PER_ORDER_CAP`): the refusals and their order;
// - packages/core/src/gateway/price-band.ts (`slippageLimit`, `slippageBase`, `judgeSlippage`, `wouldCross`): a take's slippage limit (fluffyfiesta's decision 28; a
//   resting order has no band);
// - packages/core/src/ledger/order-cost.ts (`maxOrderCost`) and pricing/ticks.ts (`priceValidity`): the cost and the grid.
// Left out, because the fake core has nothing to judge them by: the lock, the alarm, the pauses, the clock, the order group, the exchange
// index, the fee read (`unpriced`), the identical-order rule, the exposure checks, the book's silence, the caps' lift and a native confirmation.
// A press of the kill switch under way (`stopping`, decisions 41 and 43) is judged: the fake desk's press sets it (CheckContext.stopping).
import type { FeedState, LiveBook, LiveMarketStatus, LiveQuote, MarketInfo, TicketIntent, TicketPreview, TicketSlippage } from '@improvedbroccoli/protocol';

/** One market as the fake core holds it now (fake-core.ts builds it). */
export interface FakeMarketState {
  info: MarketInfo;
  quote: LiveQuote;
  book: LiveBook | null;
  liveStatus: LiveMarketStatus | null;
}

export interface CheckContext {
  /** Null: the market is unknown. */
  market: FakeMarketState | null;
  /** The live feed's state now. */
  feed: FeedState;
  /** The trading account. */
  account: number | null;
  /** The day's cost so far, $0.000001 (open orders' costs plus filled orders' costs). */
  spent: number;
  /** The fee stand-in, $0.000001 per order. */
  fee: number;
  /** A press of the kill switch under way (gateway.ts check 2): every new order is refused `stopping`. Absent: none. */
  stopping?: boolean;
}

/** One contract an order, 0.01-contract units: `PER_ORDER_CAP` in gateway.ts. */
export const PER_ORDER_CAP = 100;
/** gateway.ts `DAILY_CAP`, $0.000001 units. */
const DAILY_CAP = 10_000_000;
const ONE_DOLLAR = 10_000;
const MIN_PRICE = 1;
const MAX_PRICE = 9_999;
/** What a whole contract pays in $0.000001 units per 0.01-contract unit (ticket-service.ts `PAYOUT_PER_UNIT`). */
const PAYOUT_PER_UNIT = 10_000;

type BookSide = 'bid' | 'ask';

const isPrice = (p: unknown): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p >= MIN_PRICE && p <= MAX_PRICE;

/** gateway.ts `DAILY_CAP`: $10 in every run. */
export function dayCapFor(): number {
  return DAILY_CAP;
}

/** orders-map.ts `toBookOrder`: a YES buy and a NO sell are bids on the YES book, a YES sell and a NO buy asks; the price in YES terms. */
function bookOrder(intent: TicketIntent): { bookSide: BookSide; yesPrice: number } {
  return {
    bookSide: (intent.side === 'yes') === (intent.action === 'buy') ? 'bid' : 'ask',
    yesPrice: intent.side === 'yes' ? intent.price : ONE_DOLLAR - intent.price,
  };
}

/** order-cost.ts `maxOrderCost`: the paid limit (a bid pays its price, an ask $1 less it) times the count. */
export function costOf(intent: TicketIntent): number {
  const { bookSide, yesPrice } = bookOrder(intent);
  return (bookSide === 'bid' ? yesPrice : ONE_DOLLAR - yesPrice) * intent.count;
}

/** The book's best YES bid and ask (null for an empty side or no book): the levels are best first. */
function bestOf(book: LiveBook | null): { bid: number | null; ask: number | null } {
  return { bid: book?.bids[0]?.price ?? null, ask: book?.asks[0]?.price ?? null };
}

/** ticks.ts `priceValidity` on a single tick: on the market's grid, strictly between $0 and $1. An unknown tick is no grid (`unknown`, refused). */
function onGrid(yesPrice: number, tickStep: number | null): boolean {
  if (tickStep === null || !Number.isSafeInteger(tickStep) || tickStep <= 0) return false;
  return isPrice(yesPrice) && yesPrice % tickStep === 0;
}

/** price-band.ts `wouldCross`: a bid at or above the best ask, an ask at or below the best bid; an empty opposing side is false. */
function crosses(bookSide: BookSide, yesPrice: number, bid: number | null, ask: number | null): boolean {
  if (!isPrice(yesPrice)) return false;
  if (bookSide === 'bid') return isPrice(ask) && yesPrice >= ask;
  return isPrice(bid) && yesPrice <= bid;
}

/**
 * price-band.ts `bookReadable`, check 11's book rule for every order: each side a price or empty, and the bid below the ask when both are there. False
 * for a side that is neither and for a crossed or locked book (the bid at or above the ask).
 */
function bookReadable(bid: number | null, ask: number | null): boolean {
  if ((bid !== null && !isPrice(bid)) || (ask !== null && !isPrice(ask))) return false;
  return bid === null || ask === null || bid < ask;
}

/** price-band.ts `SLIPPAGE_TICKS` (fluffyfiesta's decision 28): a take goes as a limit this many grid steps through the best opposite price. */
const SLIPPAGE_TICKS = 3;

/**
 * price-band.ts `slippageLimit` on the fake market's single tick: `SLIPPAGE_TICKS` grid prices through `best` (up for a bid, down for an ask), stopped at
 * the grid's ends (one step above $0, the last step below $1), so near them it is fewer ticks. Undefined when `best` is off the grid or the tick unknown.
 */
function slippageLimit(bookSide: BookSide, best: number, tickStep: number | null): number | undefined {
  if (tickStep === null || !onGrid(best, tickStep)) return undefined;
  const highest = Math.floor(MAX_PRICE / tickStep) * tickStep;
  return bookSide === 'ask' ? Math.max(tickStep, best - SLIPPAGE_TICKS * tickStep) : Math.min(highest, best + SLIPPAGE_TICKS * tickStep);
}

/** price-band.ts `slippageBase`: the better for the owner of the shown YES price and the best opposite price (the lower for a bid, the higher for an ask). */
function slippageBase(bookSide: BookSide, shown: number, bid: number | null, ask: number | null): number | undefined {
  const opposite = bookSide === 'bid' ? ask : bid;
  if (!isPrice(shown) || !isPrice(opposite)) return undefined;
  return bookSide === 'bid' ? Math.min(shown, opposite) : Math.max(shown, opposite);
}

/**
 * price-band.ts `judgeSlippage` (check 11 for a take), in its order: the order's price and the book (`unreadable`: a side that isn't a price, a crossed
 * or locked book), the opposite side (`nothing-to-fill`), the grid (`off-grid`), the limit (`slippage`); `ok` at the limit or on its passive side.
 */
type SlippageVerdict = 'ok' | 'slippage' | 'nothing-to-fill' | 'off-grid' | 'unreadable';
function judgeSlippage(bookSide: BookSide, yesPrice: number, bid: number | null, ask: number | null, tickStep: number | null): SlippageVerdict {
  if (!isPrice(yesPrice)) return 'unreadable';
  if (!bookReadable(bid, ask)) return 'unreadable';
  const opposite = bookSide === 'ask' ? bid : ask;
  if (opposite === null) return 'nothing-to-fill';
  const limit = slippageLimit(bookSide, opposite, tickStep);
  if (limit === undefined) return 'off-grid';
  return (bookSide === 'ask' ? yesPrice >= limit : yesPrice <= limit) ? 'ok' : 'slippage';
}

/**
 * ticket-band.ts `takeLimit`, the take's price at the press (fluffyfiesta's decision 28): `SLIPPAGE_TICKS` grid steps through `slippageBase` (the shown price or the best
 * opposite price, the better for the owner), so never more than 3 ticks through either; in YES terms and the order side's own. Its refusals, in its order:
 * a book side that isn't a price, a crossed or locked book (`book-not-live`); the opposite side empty (`nothing-to-fill`); the price shown or a base off
 * the grid (`off-grid`).
 */
type TakeLimit = { kind: 'limit'; price: number } | { kind: 'book-not-live' | 'nothing-to-fill' | 'off-grid' };
function takeLimit(intent: TicketIntent, market: FakeMarketState): TakeLimit {
  const { bookSide, yesPrice } = bookOrder(intent);
  const { bid, ask } = bestOf(market.book);
  if ((bid !== null && !isPrice(bid)) || (ask !== null && !isPrice(ask))) return { kind: 'book-not-live' };
  if (bid !== null && ask !== null && bid >= ask) return { kind: 'book-not-live' };
  if ((bookSide === 'bid' ? ask : bid) === null) return { kind: 'nothing-to-fill' };
  // The price shown on the grid, as the preview judges it first: the press refuses what the preview refuses.
  if (!onGrid(yesPrice, market.info.tickStep)) return { kind: 'off-grid' };
  const base = slippageBase(bookSide, yesPrice, bid, ask);
  const limit = base === undefined ? undefined : slippageLimit(bookSide, base, market.info.tickStep);
  if (limit === undefined) return { kind: 'off-grid' };
  return { kind: 'limit', price: intent.side === 'yes' ? limit : ONE_DOLLAR - limit };
}

/** ticket-band.ts `takeSlippageView`: the take's limit as the preview gives it, nothing to fill, or `unreadable` (the book or the grid). */
export function slippageOf(intent: TicketIntent, market: FakeMarketState): TicketSlippage {
  const limit = takeLimit(intent, market);
  if (limit.kind === 'limit') return { kind: 'limit', price: limit.price };
  return limit.kind === 'nothing-to-fill' ? { kind: 'nothing-to-fill' } : { kind: 'unreadable' };
}

/**
 * The market's status as the checks judge it: the fresh REST read's (`info.status`) only, as ticket-service.ts `previewInner` and the gateway's market read
 * do. The live lifecycle word (`liveStatus`) is for the window's display and is never judged here.
 */
function statusOf(m: FakeMarketState): string {
  return m.info.status;
}

/** Whether the book can be traded on: ticket-service.ts line ~293 (`feedLive`, `reliable`) and the unsynced or unavailable book. */
function bookIsLive(m: FakeMarketState, feed: FeedState): boolean {
  const b = m.book;
  return b !== null && feed === 'live' && b.reliable && b.synced && !b.unavailable;
}

/**
 * ticket-service.ts `previewInner`: the same unavailable reasons in the same order, else the figures. A resting order has no band (fluffyfiesta's decision 28). `take`
 * previews a take (Kenning's decision 46): its slippage limit (`slippageOf`), and its cost and fee priced at that limit when there is one.
 */
export function previewOf(intent: TicketIntent, ctx: CheckContext, take = false): TicketPreview {
  const unavailable = (reason: string): TicketPreview => ({ kind: 'unavailable', reason });
  const market = ctx.market;
  if (market === null) return unavailable('market-unreadable');
  if (statusOf(market) !== 'active') return unavailable('market-not-active');
  if (!onGrid(bookOrder(intent).yesPrice, market.info.tickStep)) return unavailable('off-grid');
  if (intent.count > PER_ORDER_CAP) return unavailable('over-per-order-cap');
  if (ctx.account === null) return unavailable('no-subaccount');
  const slippage = take ? slippageOf(intent, market) : undefined;
  const order = slippage?.kind === 'limit' ? { ...intent, price: slippage.price } : intent;
  const maxCost = costOf(order);
  const maxFee = ctx.fee;
  const before = ctx.spent;
  const after = before + maxCost + maxFee;
  if (!bookIsLive(market, ctx.feed)) return unavailable('no-live-book');
  const { bid, ask } = bestOf(market.book);
  // Judged at the intent's own price, the one the window showed (ticket-service.ts `previewInner`), not at a take's limit.
  const shown = bookOrder(intent);
  const payout = intent.count * PAYOUT_PER_UNIT;
  const dayCap = dayCapFor();
  return {
    kind: 'ok',
    maxCost,
    maxFee,
    dayCostBefore: before,
    dayCostAfter: after,
    dayCap,
    overCap: after > dayCap,
    wouldCross: crosses(shown.bookSide, shown.yesPrice, bid, ask),
    ...(slippage === undefined ? {} : { slippage }),
    payoff: { kind: 'value', payout, profitIfRight: payout - maxCost - maxFee, maxLoss: maxCost + maxFee },
  };
}

/**
 * gateway.ts `checkAndCommit`'s refusal, in its order, for what the fake holds: `no-subaccount` (1), `stopping` (2), the book guard (8: `book-not-live`, which an unknown
 * market and an unheard one get too), `market-not-active`, `off-grid` (9), `per-order-cap`, `daily-cap` (10: spent + maxCost + maxFee over the cap),
 * `book-not-live` (11: `bookReadable`), then `would-cross` (13), only while `postOnly` is on: as the gateway, only an explicit `false` turns it off, and a
 * resting order sent without it that crosses is placed and fills at once (fluffyfiesta's decision 28 point 4). A resting order has no band (fluffyfiesta's decision 28). Null: the order
 * would be placed.
 *
 * A take (Kenning's decision 46) is first priced at the press, before the gateway, as ticket-service.ts `takePriceOf` does: no live book is `book-not-live`,
 * then `takeLimit`'s refusals; nothing is sent. It then goes to the gateway at its limit: the caps judge the limit's cost; check 11 is `judgeSlippage`
 * (`slippage`, `nothing-to-fill`, `off-grid`, and `unreadable` as `book-not-live`); and at 13 the crossing test is inverted: a take that does not cross is
 * `not-crossing`, and one that crosses is never `would-cross`.
 */
export function placeRefusal(intent: TicketIntent, ctx: CheckContext, take = false, postOnly = true): string | null {
  const market = ctx.market;
  let order = intent;
  if (take) {
    // The press: the live book first (a market never heard of included), then the limit counted on it.
    if (market === null || !bookIsLive(market, ctx.feed)) return 'book-not-live';
    const limit = takeLimit(intent, market);
    if (limit.kind !== 'limit') return limit.kind;
    order = { ...intent, price: limit.price };
  }
  if (ctx.account === null) return 'no-subaccount';
  // 2. A press of the kill switch under way, right after the account (gateway.ts): every new order, takes and moves included.
  if (ctx.stopping === true) return 'stopping';
  // The ticket always watches the book first (ticket-service.ts), which makes its entry at once, so a book never heard of (or a ticker the feed knows
  // nothing of) is simply unreliable: `book-not-live`. The gateway's book guard runs before its market read (gateway.ts).
  if (market === null || market.book === null) return 'book-not-live';
  if (!bookIsLive(market, ctx.feed)) return 'book-not-live';
  if (statusOf(market) !== 'active') return 'market-not-active';
  // The order's own price on the grid (a take's limit is on it by construction).
  const { bookSide, yesPrice } = bookOrder(order);
  if (!onGrid(yesPrice, market.info.tickStep)) return 'off-grid';
  if (order.count > PER_ORDER_CAP) return 'per-order-cap';
  if (ctx.spent + costOf(order) + ctx.fee > dayCapFor()) return 'daily-cap';
  const { bid, ask } = bestOf(market.book);
  if (take) {
    const verdict = judgeSlippage(bookSide, yesPrice, bid, ask, market.info.tickStep);
    if (verdict === 'unreadable') return 'book-not-live';
    if (verdict !== 'ok') return verdict;
  } else if (!bookReadable(bid, ask)) {
    // A resting order has no band, but check 11 still fails closed on a book that can't be read, or is crossed or locked.
    return 'book-not-live';
  }
  const crossing = crosses(bookSide, yesPrice, bid, ask);
  if (take) return crossing ? null : 'not-crossing';
  if (crossing && postOnly !== false) return 'would-cross';
  return null;
}
