/**
 * How improvedbroccoli's order intent becomes Kalshi's V2 order fields (docs/order-entry.md). Pure: no I/O, no clock.
 *
 * Kalshi's V2 order calls (`/portfolio/events/orders`) have a `side` of `bid` or `ask` on the YES book only: `bid` buys YES, `ask`
 * sells YES. There is no yes/no side and no action. So an intent on the NO side is the opposite order on the YES book at the
 * complement price: buying NO at q is an `ask` on YES at 1 - q, and selling NO at q is a `bid` on YES at 1 - q.
 *
 * This mapping follows Kalshi's V2 docs (YES book only), verified on 2026-11-17. How an `ask` with no YES held opens a NO position is
 * unverified until a production check shows it (Kenning's decisions 25 and 26).
 *
 * Units are money.ts's: prices in $0.0001 (1 to 9999), counts in 0.01 contracts. The texts Kalshi wants are fixed-point strings,
 * made here by integer arithmetic only, never floats.
 */

export type OrderSide = 'yes' | 'no';
export type OrderAction = 'buy' | 'sell';
export type BookSide = 'bid' | 'ask';

/** One dollar in $0.0001 units. */
const ONE_DOLLAR = 10_000;

function isPriceUnits(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= ONE_DOLLAR - 1;
}

/** improvedbroccoli's intent (a side, an action, and that side's own price in $0.0001 units) as a V2 order on the YES book. */
export function toBookOrder(o: { side: OrderSide; action: OrderAction; price: number }): { bookSide: BookSide; yesPrice: number } {
  if (!isPriceUnits(o.price)) throw new RangeError(`the price ${String(o.price)} is not an integer from 1 to 9999`);
  if (o.side !== 'yes' && o.side !== 'no') throw new RangeError(`the side ${String(o.side)} is not yes or no`);
  if (o.action !== 'buy' && o.action !== 'sell') throw new RangeError(`the action ${String(o.action)} is not buy or sell`);
  const yesPrice = o.side === 'yes' ? o.price : ONE_DOLLAR - o.price;
  // buy yes: bid. sell yes: ask. buy no: ask. sell no: bid.
  const bookSide: BookSide = (o.side === 'yes') === (o.action === 'buy') ? 'bid' : 'ask';
  return { bookSide, yesPrice };
}

/** $0.0001 units as Kalshi's fixed-point dollars: 5600 -> "0.5600". Throws a RangeError unless an integer from 1 to 9999. */
export function priceText(units: number): string {
  if (!isPriceUnits(units)) throw new RangeError(`the price ${String(units)} is not an integer from 1 to 9999`);
  return `0.${String(units).padStart(4, '0')}`;
}

/** 0.01-contract units as Kalshi's fixed-point count: 100 -> "1.00", 1 -> "0.01". Throws a RangeError unless a positive safe integer. */
export function countText(units: number): string {
  if (typeof units !== 'number' || !Number.isSafeInteger(units) || units < 1) {
    throw new RangeError(`the count ${String(units)} is not a positive safe integer`);
  }
  const hundredths = units % 100;
  const whole = (units - hundredths) / 100; // exact: the difference is a multiple of 100
  return `${whole}.${String(hundredths).padStart(2, '0')}`;
}
