/**
 * The far post-only orders' prices inside the price band (GUARDED: the production checks the cut-over needs place orders with them, Kenning's decisions 25
 * and 26; those checks are written later; the helper is carried from KaDesk's decision 41 point 4). Pure.
 *
 * A resting order has no price band any more (fluffyfiesta's decision 15 cut 3, fluffyfiesta's decision 28 point 3); the checks' far orders still sit near the book, within 10 cents
 * of its midpoint (the old band's edges), instead of at 1 to 5 and 98 to 99 cents:
 * - bids from the low edge up and asks from the high edge down, a cent apart, each a whole cent (a price on every tick grid) inside the band;
 * - every one at least a cent behind the best price on its side, so it rests behind the book's own orders and is unlikely to fill.
 *
 * The prices come from the same book the gateway judges (live-wiring.ts `bookForOrders`), read right before each order.
 */
import { FEED_SILENCE_LIMIT_MS, type GatewayBook } from './gateway';

/** 10 cents either side of the midpoint, in $0.0001 units: the old band's edges. */
const RESTING_BAND = 1_000;
const CENT = 100;
const LOWEST = 100;
const HIGHEST = 9_900;
/** The bids a check may place (four) and the asks (two). */
export const FAR_BIDS = 4;
export const FAR_ASKS = 2;

export type FarPrices =
  /** `bids` rise from the band's low edge; `asks` fall from its high edge. $0.0001 units. */
  | { kind: 'prices'; bids: number[]; asks: number[] }
  /** No book yet, or one that isn't live, reliable and heard from within 30 s: the checks wait for it. */
  | { kind: 'not-live' }
  /**
   * An empty side, a crossed or locked book, a spread too wide (over 12 cents) for every price to rest behind the best, or prices too near
   * $0 or $1 (a best bid under 5 cents, or a best ask over 97 cents) for the four bids or the two asks to fit behind them.
   */
  | { kind: 'unfit' };

const isPrice = (p: unknown): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p >= 1 && p <= 9_999;

/** The checks' prices from the market's book as it stands now. */
export function farPrices(book: GatewayBook | undefined): FarPrices {
  if (typeof book !== 'object' || book === null || book.feedLive !== true || book.reliable !== true) return { kind: 'not-live' };
  const silent = book.silentMs;
  if (typeof silent !== 'number' || !Number.isFinite(silent) || silent < 0 || silent > FEED_SILENCE_LIMIT_MS) return { kind: 'not-live' };
  const { bestBid: bid, bestAsk: ask } = book;
  if (!isPrice(bid) || !isPrice(ask) || bid >= ask) return { kind: 'unfit' };
  // The band's edges as whole cents inside it, from the doubled midpoint (exact when the midpoint falls between two ticks).
  const low = Math.max(LOWEST, Math.ceil((bid + ask - 2 * RESTING_BAND) / (2 * CENT)) * CENT);
  const high = Math.min(HIGHEST, Math.floor((bid + ask + 2 * RESTING_BAND) / (2 * CENT)) * CENT);
  const bids = Array.from({ length: FAR_BIDS }, (_, i) => low + i * CENT);
  const asks = Array.from({ length: FAR_ASKS }, (_, i) => high - i * CENT);
  if (low + (FAR_BIDS - 1) * CENT > bid - CENT || high - (FAR_ASKS - 1) * CENT < ask + CENT) return { kind: 'unfit' };
  return { kind: 'prices', bids, asks };
}

/** How many times, and how often, a check reads a book that is unfit for the moment again before it gives up (KaDesk's decision 46 point 7). */
export const FIT_TRIES = 60;
export const FIT_GAP_MS = 1000;
/** Said once while an unfit book is waited out. */
export const FIT_WAIT_LINE = "waiting: the market's book is unfit for the moment (an empty side, a wide spread, or prices near the ends)";

/** The line a check ends with when the book is unfit. */
export const UNFIT_LINE =
  "the market's book has an empty side, a spread too wide for the check's prices (12 cents at most), or prices too near the ends (a bid under 5 cents or an ask over 97 cents): choose another market";
