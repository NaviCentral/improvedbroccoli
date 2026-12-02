/**
 * The perps gateway's limits as pure functions (the perps phase's step 5b; decisions 30 and 34 to 37; docs/decisions.md). Guarded: they
 * decide whether a perps entry may go, and at what price a close goes. No I/O: the gateway reads Kalshi fresh at each entry and hands
 * the reads in; a judgement is a pass or the first limit it breaks, in the order below.
 *
 * - **Units,** as the order client's: prices and dollars in $0.000001 units, counts in 0.01-contract units. Every product is exact
 *   (`bigint`). A fee is rounded up to the next cent, order by order: event fees move in the account's cents with a rounding fee kept
 *   per order, and how perps fees round is unverified, so the cent is the worst case.
 * - **Reads it can't use** (a price, a count or a mark that isn't a whole number in range, a balance or a day's loss that isn't one)
 *   refuse `bad-reads`: nothing is judged from a number that could drop out of a sum.
 * - **An add** is judged against the intent's stop for the whole position: the gateway hands in the stop the position will carry once
 *   the add is sent (its live one, or the one that replaces it at once).
 * - **Worst case throughout** (decisions 35 and 42): the notional counts the whole position after the order at the higher of the order's
 *   price and the mark, and for a short take the best bid too, which it may sell to; the loss to the stop takes each part from its own price to the stop, never lets one part's gain offset another's
 *   loss, and adds taker fees on every entry still to fill, the position's fees so far, and the stop's exit. There is no allowance for a
 *   gap past the stop (decision 30: "if its stop fills"). A trailing stop's loss, per contract, is its trail plus how far the part's
 *   price is beyond the mark (a long's above it): its trail starts from the nearer of the two. A fill whose own mark lies further off
 *   than today's is the one thing not counted, at most about half the spread (the owner's 60a, decision 42).
 * - **The day** (decision 35): the fills of the PC's local day (`[dayStartMs, dayEndMs)` by each fill's own time) less their fees, plus
 *   that day's funding payments, every perps market's and every app's.
 * - **A bracket's stop** is beyond both the order's price and the mark (a long's below the lower of them): a stop the mark has already
 *   crossed would fire as soon as it is set, and its exit would be a close at once, not the loss counted here.
 * - **Kalshi's words** (`subaccountType`) are not judged here: where the position is, the app's subaccount, is the gateway's check after the fill (decision 50's 120a).
 */
import type { PerpFill, PerpFundingPayment } from '../kalshi/margin-account';

/** Decision 30's two markets. */
export const PERPS_MARKETS: readonly string[] = ['KXBTCPERP', 'KXETHPERP'];
/** Decision 30's limits, in $0.000001 units and counts. */
export const MAX_NOTIONAL = 150_000_000;
export const MAX_LOSS_TO_STOP = 10_000_000;
export const MAX_DAY_LOSS = 20_000_000;
export const MAX_MARGIN_BALANCE = 100_000_000;
export const MAX_RESTING_ORDERS = 2;
/** Decision 36: a take's limit at most 0.2% through the best opposite price, in basis points. */
export const TAKE_SLIPPAGE_BPS = 20;
/** Decision 37: a close at up to 1% through the best opposite price, in basis points. */
export const CLOSE_SLIPPAGE_BPS = 100;
/** A fee is rounded up to this, order by order: a cent (the header). */
export const FEE_ROUNDING = 10_000;

export type PerpSide = 'bid' | 'ask';

/** An entry's stop, as the intent gives it (decision 34). */
export type PerpStop =
  | { kind: 'bracket'; stopLossPrice: number; takeProfitPrice: number | null }
  | { kind: 'trailing'; trailAmount: number; trailBps?: undefined }
  | { kind: 'trailing'; trailBps: number; trailAmount?: undefined };

export interface PerpEntryIntent {
  ticker: string;
  /** `bid` opens or adds to a long; `ask` a short. */
  side: PerpSide;
  /** 0.01-contract units. */
  count: number;
  /** The limit, $0.000001 per contract. */
  price: number;
  /** A take goes immediate-or-cancel; otherwise the entry rests, post-only. */
  take: boolean;
  stop: PerpStop;
}

/** The market as the gateway read it, fresh. */
export interface PerpMarketView {
  ticker: string;
  active: boolean;
  /** $0.000001 units. */
  tickSize: number;
  /** 0.01-contract units. */
  minimumQuantity: number;
  fractional: boolean;
  /** The mark the stop is judged against: Kalshi's liquidation mark, $0.000001 units. */
  markPrice: number;
  /** The book's best prices, or null for an empty side. */
  bestBid: number | null;
  bestAsk: number | null;
}

/** A position in any perps market (`GET /margin/positions`), every subaccount's. */
export interface PerpPositionView {
  ticker: string;
  /** 0.01-contract units, signed. */
  position: number;
  entryPrice: number;
  /** Fees over the open position's life. */
  fees: number;
}

/** A resting perps order in any market, every app's and hand-placed. */
export interface PerpRestingView {
  ticker: string;
  side: PerpSide;
  price: number;
  /** What rests, 0.01-contract units. */
  remaining: number;
  /** Kalshi's order ID, when the read gives it: the gateway matches its own resting entries by it (the limits don't use it). */
  orderId?: string;
}

export interface PerpEntryReads {
  market: PerpMarketView;
  positions: readonly PerpPositionView[];
  resting: readonly PerpRestingView[];
  /** The market's taker fee rate, a fraction as exact decimal text (`"0.0012"`); undefined when Kalshi gave none. */
  takerRate: string | undefined;
  /** The day's loss so far (`dayLoss`), $0.000001 units; above 0 is a loss. */
  dayLoss: number;
  /** The account's settled margin funds; null when Kalshi left them out. */
  settledFunds: number | null;
}

export type PerpEntryRefusal =
  | 'bad-intent'
  | 'bad-reads'
  | 'not-a-perps-market'
  | 'market-not-active'
  | 'off-tick'
  | 'below-minimum'
  | 'fractional-count'
  | 'stop-wrong-side'
  | 'take-profit-wrong-side'
  | 'no-fee-rate'
  | 'opposite-position'
  | 'another-market-open'
  | 'too-many-resting'
  | 'over-notional'
  | 'over-loss-to-stop'
  | 'day-loss-reached'
  | 'balance-unreadable'
  | 'over-margin-balance'
  | 'nothing-to-fill'
  | 'over-slippage'
  | 'would-cross';

export type PerpEntryVerdict = { ok: true; notional: number; lossToStop: number } | { ok: false; refused: PerpEntryRefusal };

const isUnits = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const ceilDiv = (a: bigint, b: bigint): bigint => (a <= 0n ? 0n : (a + b - 1n) / b);

/** A fraction as exact decimal text (`"0.0012"`, `"-0.0001"`), as a numerator over a power of ten; null when it can't be read. */
export function rateOf(text: string | undefined): { num: bigint; den: bigint } | null {
  if (typeof text !== 'string' || !/^-?\d{1,6}(\.\d{1,12})?$/.test(text)) return null;
  const negative = text.startsWith('-');
  const [whole, frac = ''] = (negative ? text.slice(1) : text).split('.');
  const num = BigInt(`${whole}${frac}`);
  return { num: negative ? -num : num, den: 10n ** BigInt(frac.length) };
}

/** The dollar notional of `count` contracts at `price`, rounded up: `price × count / 100`. */
export function notionalOf(price: number, count: number): number {
  return Number(ceilDiv(BigInt(price) * BigInt(count), 100n));
}

/** A taker fee on one order's `notional` at `rate`, rounded up to the cent (`FEE_ROUNDING`); a rate below 0 (a rebate) counts as 0, the worst case. */
export function feeOf(notional: number, rate: { num: bigint; den: bigint }): number {
  if (rate.num <= 0n) return 0;
  const exact = ceilDiv(BigInt(notional) * rate.num, rate.den);
  const step = BigInt(FEE_ROUNDING);
  return Number(ceilDiv(exact, step) * step);
}

/** A trailing stop's distance at `price`, rounded up: its amount, or its basis points of `price`. */
export function trailAt(stop: Extract<PerpStop, { kind: 'trailing' }>, price: number): number {
  return stop.trailAmount !== undefined ? stop.trailAmount : Number(ceilDiv(BigInt(price) * BigInt(stop.trailBps), 10_000n));
}

/** The day's loss: the fills in `[dayStartMs, dayEndMs)` less their fees, plus that day's funding; above 0 is a loss. */
export function dayLoss(fills: readonly PerpFill[], funding: readonly PerpFundingPayment[], dayStartMs: number, dayEndMs: number): number {
  let loss = 0n;
  for (const f of fills) if (f.createdMs >= dayStartMs && f.createdMs < dayEndMs) loss += BigInt(f.fees) - BigInt(f.realizedPnl);
  for (const p of funding) if (p.fundingMs >= dayStartMs && p.fundingMs < dayEndMs) loss -= BigInt(p.amount);
  return Number(loss);
}

/** Whether `price` is a whole number of `tick`s. */
const onTick = (price: number, tick: number): boolean => tick > 0 && price % tick === 0;

/** A price `bps` basis points from `base`, `up` or down, kept on the tick grid on the near side (never past the limit). */
function priceThrough(base: number, bps: number, up: boolean, tick: number): number {
  const b = BigInt(base);
  const t = BigInt(tick);
  if (up) {
    const far = (b * BigInt(10_000 + bps)) / 10_000n;
    return Number((far / t) * t);
  }
  const far = ceilDiv(b * BigInt(10_000 - bps), 10_000n);
  return Number(ceilDiv(far, t) * t);
}

/** Whether the reads hold only numbers it can judge from: whole, in range, a book side null or a price. */
function readsUsable(reads: PerpEntryReads): boolean {
  const m = reads.market;
  if (typeof m !== 'object' || m === null) return false;
  if (!isUnits(m.tickSize, 1) || !isUnits(m.minimumQuantity, 1) || !isUnits(m.markPrice, 1)) return false;
  if ((m.bestBid !== null && !isUnits(m.bestBid, 1)) || (m.bestAsk !== null && !isUnits(m.bestAsk, 1))) return false;
  if (!Array.isArray(reads.positions) || !Array.isArray(reads.resting)) return false;
  for (const p of reads.positions) {
    if (typeof p.ticker !== 'string' || !Number.isSafeInteger(p.position) || !isUnits(p.entryPrice, p.position === 0 ? 0 : 1) || !Number.isSafeInteger(p.fees)) return false;
  }
  for (const o of reads.resting) {
    if (typeof o.ticker !== 'string' || (o.side !== 'bid' && o.side !== 'ask') || !isUnits(o.price, 1) || !isUnits(o.remaining, 1)) return false;
  }
  if (!Number.isSafeInteger(reads.dayLoss)) return false;
  return reads.settledFunds === null || Number.isSafeInteger(reads.settledFunds);
}

/**
 * Judges an entry or an add (decisions 30 and 34 to 36). The first limit it breaks, in this order: the intent's own shape; the reads;
 * the market (decision 30's two, active, the price on its tick, a count Kalshi takes); the stop's side; the fee rate; the day; the
 * margin balance; never-flip and one position; the resting orders; the notional; the loss to the stop; then the book (a take's
 * slippage limit, a resting entry that would cross).
 */
export function judgeEntry(intent: PerpEntryIntent, reads: PerpEntryReads): PerpEntryVerdict {
  const refuse = (refused: PerpEntryRefusal): PerpEntryVerdict => ({ ok: false, refused });
  const { market } = reads;
  if (typeof intent !== 'object' || intent === null) return refuse('bad-intent');
  if ((intent.side !== 'bid' && intent.side !== 'ask') || !isUnits(intent.count, 1) || !isUnits(intent.price, 1) || typeof intent.take !== 'boolean') return refuse('bad-intent');
  const stop = intent.stop;
  if (typeof stop !== 'object' || stop === null) return refuse('bad-intent');
  if (stop.kind === 'bracket') {
    if (!isUnits(stop.stopLossPrice, 1) || (stop.takeProfitPrice !== null && !isUnits(stop.takeProfitPrice, 1))) return refuse('bad-intent');
  } else if (stop.kind === 'trailing') {
    const byAmount = stop.trailAmount !== undefined;
    if (byAmount === (stop.trailBps !== undefined)) return refuse('bad-intent');
    if (byAmount ? !isUnits(stop.trailAmount, 1) : !(Number.isInteger(stop.trailBps) && stop.trailBps! >= 1 && stop.trailBps! <= 9999)) return refuse('bad-intent');
  } else {
    return refuse('bad-intent');
  }

  if (!readsUsable(reads)) return refuse('bad-reads');

  // The market.
  if (!PERPS_MARKETS.includes(intent.ticker) || market.ticker !== intent.ticker) return refuse('not-a-perps-market');
  if (market.active !== true) return refuse('market-not-active');
  if (!onTick(intent.price, market.tickSize)) return refuse('off-tick');
  if (stop.kind === 'bracket' && (!onTick(stop.stopLossPrice, market.tickSize) || (stop.takeProfitPrice !== null && !onTick(stop.takeProfitPrice, market.tickSize)))) return refuse('off-tick');
  if (stop.kind === 'trailing' && stop.trailAmount !== undefined && !onTick(stop.trailAmount, market.tickSize)) return refuse('off-tick');
  if (intent.count < market.minimumQuantity) return refuse('below-minimum');
  if (!market.fractional && intent.count % 100 !== 0) return refuse('fractional-count');

  // The stop's side: a long's stop below its price and its take-profit above, a short's the other way round; a long's trail short of
  // the lower of its price and the mark, so the stop stays above 0.
  const long = intent.side === 'bid';
  if (stop.kind === 'trailing' && long && trailAt(stop, intent.price) >= Math.min(intent.price, market.markPrice)) return refuse('stop-wrong-side');
  if (stop.kind === 'bracket') {
    // Beyond both the price and the mark: a stop the mark has crossed would fire as soon as it is set.
    if (long ? stop.stopLossPrice >= Math.min(intent.price, market.markPrice) : stop.stopLossPrice <= Math.max(intent.price, market.markPrice)) return refuse('stop-wrong-side');
    if (stop.takeProfitPrice !== null && (long ? stop.takeProfitPrice <= intent.price : stop.takeProfitPrice >= intent.price)) return refuse('take-profit-wrong-side');
  }
  const rate = rateOf(reads.takerRate);
  if (rate === null) return refuse('no-fee-rate');

  // The day and the margin balance, which no order changes.
  if (reads.dayLoss >= MAX_DAY_LOSS) return refuse('day-loss-reached');
  if (reads.settledFunds === null) return refuse('balance-unreadable');
  if (reads.settledFunds > MAX_MARGIN_BALANCE) return refuse('over-margin-balance');

  // Never-flip and one position: no entry against the market's position or its resting entries on the other side, and none while any
  // other perps market holds a position or a resting order.
  const signed = long ? 1 : -1;
  const here = reads.positions.filter((p) => p.ticker === intent.ticker && p.position !== 0);
  if (here.some((p) => Math.sign(p.position) !== signed)) return refuse('opposite-position');
  if (reads.resting.some((o) => o.ticker === intent.ticker && o.side !== intent.side)) return refuse('opposite-position');
  if (reads.positions.some((p) => p.ticker !== intent.ticker && p.position !== 0) || reads.resting.some((o) => o.ticker !== intent.ticker)) return refuse('another-market-open');
  if (!intent.take && reads.resting.length + 1 > MAX_RESTING_ORDERS) return refuse('too-many-resting');

  // The whole position after the order: what is held, what rests on its side, and this order.
  const sameSide = reads.resting.filter((o) => o.ticker === intent.ticker && o.side === intent.side);
  const parts: { price: number; count: number; filled: boolean; fees: number }[] = [
    ...here.map((p) => ({ price: p.entryPrice, count: Math.abs(p.position), filled: true, fees: p.fees })),
    ...sameSide.map((o) => ({ price: o.price, count: o.remaining, filled: false, fees: 0 })),
    { price: intent.price, count: intent.count, filled: false, fees: 0 },
  ];
  const total = parts.reduce((n, p) => n + p.count, 0);
  // A short take sells to the bids at or above its limit: the best bid may be higher than its price and the mark (decision 42).
  const shortTakeBid = intent.take && !long && market.bestBid !== null ? [market.bestBid] : [];
  const highest = Math.max(market.markPrice, ...parts.filter((p) => !p.filled).map((p) => p.price), ...shortTakeBid);
  const notional = notionalOf(highest, total);
  if (notional > MAX_NOTIONAL) return refuse('over-notional');

  // Per contract, each part's loss to the stop: a bracket's from the part's price to the stop-loss, never below 0 (one part's gain never
  // offsets another's loss); a trailing stop's trail plus how far the part's price is beyond the mark.
  const lossPer = (price: number): number => {
    if (stop.kind === 'bracket') return Math.max(0, long ? price - stop.stopLossPrice : stop.stopLossPrice - price);
    return trailAt(stop, Math.max(price, market.markPrice)) + Math.max(0, long ? price - market.markPrice : market.markPrice - price);
  };
  let loss = 0;
  for (const p of parts) {
    loss += notionalOf(lossPer(p.price), p.count);
    loss += p.filled ? Math.max(0, p.fees) : feeOf(notionalOf(p.price, p.count), rate);
  }
  // The stop's exit fee, at the highest price the exit can be: a bracket's stop-loss; a trailing stop's no higher than the highest part
  // (a long's) or that plus its trail (a short's).
  const exitPrice = stop.kind === 'bracket' ? stop.stopLossPrice : long ? highest : highest + trailAt(stop, highest);
  loss += feeOf(notionalOf(exitPrice, total), rate);
  if (loss > MAX_LOSS_TO_STOP) return refuse('over-loss-to-stop');

  // The book: a take within its slippage limit of the best opposite price; a resting entry that wouldn't cross.
  const opposite = long ? market.bestAsk : market.bestBid;
  if (intent.take) {
    if (opposite === null) return refuse('nothing-to-fill');
    const limit = priceThrough(opposite, TAKE_SLIPPAGE_BPS, long, market.tickSize);
    if (long ? intent.price > limit : intent.price < limit) return refuse('over-slippage');
  } else if (opposite !== null && (long ? intent.price >= opposite : intent.price <= opposite)) {
    return refuse('would-cross');
  }
  return { ok: true, notional, lossToStop: loss };
}

/**
 * A close's limit (decision 37): reduce-only immediate-or-cancel at up to 1% through the best opposite price, on the tick grid on the
 * near side. `side` is the close's own side (`ask` closes a long). Null when the opposite side is empty: no close can fill now.
 */
export function closeLimitPrice(side: PerpSide, market: Pick<PerpMarketView, 'tickSize' | 'bestBid' | 'bestAsk'>): number | null {
  const opposite = side === 'bid' ? market.bestAsk : market.bestBid;
  if (opposite === null || !isUnits(opposite, 1) || !isUnits(market.tickSize, 1)) return null;
  const limit = priceThrough(opposite, CLOSE_SLIPPAGE_BPS, side === 'bid', market.tickSize);
  return limit > 0 ? limit : null;
}
