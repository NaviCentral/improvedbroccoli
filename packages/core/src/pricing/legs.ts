/**
 * What a set of legs costs to buy, and what closing them now would bring.
 *
 * A leg is always a buy: of YES (an ask clicked) or of NO (a bid clicked), at the live book or at a price the owner typed ("what
 * if"). Legs on the same market and side with the same price source combine into one order, which gets one fee bound.
 * A live order walks the side's asks best first, as the expected value does (`purchaseCost`); a typed one costs its quantity times
 * the typed price, plus one fee bound at that price. Every cost is an upper bound.
 *
 * The gates, in order; the first to fail withholds the whole result, naming the leg it is about (`leg`, an index in `legs`), or
 * null for the fee and for a total past a safe integer:
 *   1. each leg's form (a positive safe-integer quantity, and typed price if any), and each order's combined quantity safe;
 *   2. each leg's market exists;
 *   3. the $1 test over all the legs' markets (it names the first leg whose market gives the reason);
 *   4. the fee;
 *   5. each order in turn: status `active`; then a live order needs a usable book and enough size, and a typed one a price valid
 *      on the market's steps (a NO price checked as the YES price 10000 - p) and a cost within a safe integer.
 * A bad quantity or price is "invalid input", never a throw; so is a fee bound that throws.
 *
 * Close now sells each market and side once: the orders of a group (live or typed) join one walk of the side's bids
 * (`sideBids`), with one fee bound, after fees: proceeds less the fee bound of the levels sold into. A book that isn't usable
 * gives "price unusable" (checked before the walk), bids that don't reach the combined size "not enough size", and a figure past
 * a safe integer "invalid input". A close-now failure withholds only `closeNow`.
 *
 * Units: prices in $0.0001 (`DOLLAR` = 10000), quantities in 0.01 contracts, money in $0.000001. Every figure is an exact integer.
 * Pure: everything is passed in.
 */
import type { PriceRange } from '../kalshi/types';
import type { Level } from '../live/order-book';
import { feeBound, purchaseCost, type Fee } from './fees';
import { priceValidity } from './ticks';
import { payoutWithheld, type Valued, type WithheldReason } from './types';
import { priceUsable, sideAsks, sideBids, type MarketState, type Side } from './value';

export interface Leg {
  ticker: string;
  /** A leg is always a buy: of YES (an ask clicked) or of NO (a bid clicked). */
  side: Side;
  /** 0.01 contracts, a positive safe integer. */
  quantity: number;
  /** "What if": a typed price in price units, or null to walk the live book. */
  price: number | null;
}

export interface LegMarket extends MarketState {
  /** The market's tick bands, for checking a typed price; null when not known. */
  priceBands: readonly PriceRange[] | null;
}

export interface LegsInput {
  legs: readonly Leg[];
  /** By ticker. */
  markets: ReadonlyMap<string, LegMarket>;
  fee: Valued<Fee>;
  /** The fee bound's grid, money units (`CENT_GRID`). */
  grid: number;
}

export interface OrderCost {
  ticker: string;
  side: Side;
  quantity: number;
  typedPrice: number | null;
  /** Money units before fees. */
  price: number;
  /** Money units. */
  feeBound: number;
  /** price + feeBound. */
  cost: number;
}

/** Selling every order now at the bids: `value` = proceeds − feeBound, money units. */
export interface CloseNow {
  proceeds: number;
  feeBound: number;
  value: number;
}

export interface LegsCost {
  /** In the order of their first leg. */
  orders: OrderCost[];
  /** Σ order costs. */
  cost: number;
  closeNow: Valued<CloseNow>;
}

/** The result: the figures, or why they are withheld and which leg that is about (`leg`, an index in `input.legs`; null for the fee or a total). */
export type LegsResult = { kind: 'value'; value: LegsCost } | { kind: 'withheld'; reason: WithheldReason; leg: number | null };

/** $1 in price units. */
const DOLLAR = 10_000;

const value = <T>(v: T): { kind: 'value'; value: T } => ({ kind: 'value', value: v });
const withheld = (reason: WithheldReason, leg: number | null): { kind: 'withheld'; reason: WithheldReason; leg: number | null } => ({
  kind: 'withheld',
  reason,
  leg,
});
const withheldCloseNow = (reason: WithheldReason): { kind: 'withheld'; reason: WithheldReason } => ({ kind: 'withheld', reason });

const isCount = (n: number): boolean => Number.isSafeInteger(n) && n > 0;

interface Order {
  ticker: string;
  side: Side;
  quantity: number;
  typedPrice: number | null;
  /** The index of the order's first leg. */
  leg: number;
}

/** Legs on the same ticker and side with the same price source (live, or the same typed price) become one order, in the order of their first leg. Quantities are not yet checked to be safe. */
function combine(legs: readonly Leg[]): Order[] {
  const orders = new Map<string, Order>();
  legs.forEach((leg, index) => {
    const key = JSON.stringify([leg.ticker, leg.side, leg.price]);
    const existing = orders.get(key);
    if (existing === undefined) orders.set(key, { ticker: leg.ticker, side: leg.side, quantity: leg.quantity, typedPrice: leg.price, leg: index });
    else existing.quantity += leg.quantity;
  });
  return [...orders.values()];
}

/** What buying the legs costs, and what closing them now brings, or why neither shows and which leg that is about. */
export function legsCost(input: LegsInput): LegsResult {
  // 1. Each leg's form, then each order's combined quantity.
  for (let i = 0; i < input.legs.length; i++) {
    const leg = input.legs[i]!;
    if (!isCount(leg.quantity) || (leg.price !== null && !isCount(leg.price))) return withheld('input-invalid', i);
  }
  const orders = combine(input.legs);
  for (const order of orders) if (!Number.isSafeInteger(order.quantity)) return withheld('input-invalid', order.leg);

  // 2. Each leg's market exists.
  for (let i = 0; i < input.legs.length; i++) {
    if (!input.markets.has(input.legs[i]!.ticker)) return withheld('input-invalid', i);
  }

  // 3. The $1 test over the distinct markets of the legs; it names the first leg whose market gives the reason.
  const payout = payoutWithheld([...new Set(input.legs.map((l) => l.ticker))].map((t) => input.markets.get(t)!.payout));
  if (payout !== null) {
    const leg = input.legs.findIndex((l) => payoutWithheld([input.markets.get(l.ticker)!.payout]) === payout);
    return withheld(payout, leg);
  }

  // 4. The fee.
  if (input.fee.kind === 'withheld') return withheld(input.fee.reason, null);
  const multiplier = input.fee.value.multiplier;

  // 5. Each order in turn.
  const costs: OrderCost[] = [];
  for (const order of orders) {
    const market = input.markets.get(order.ticker)!;
    if (market.status !== 'active') return withheld('price-unusable', order.leg);

    if (order.typedPrice === null) {
      if (!priceUsable(market)) return withheld('price-unusable', order.leg);
      let bought: ReturnType<typeof purchaseCost>;
      try {
        bought = purchaseCost(sideAsks(market.book, order.side), order.quantity, multiplier, input.grid);
      } catch {
        return withheld('input-invalid', order.leg);
      }
      if (bought === null) return withheld('not-enough-size', order.leg);
      costs.push({ ticker: order.ticker, side: order.side, quantity: order.quantity, typedPrice: null, price: bought.price, feeBound: bought.feeBound, cost: bought.cost });
    } else {
      // A NO price is checked as the YES price it stands for: the market's price steps are in YES terms.
      const validity = priceValidity(order.side === 'yes' ? order.typedPrice : DOLLAR - order.typedPrice, market.priceBands);
      if (validity === 'invalid') return withheld('input-invalid', order.leg);
      if (validity === 'unknown') return withheld('price-unusable', order.leg);
      const price = order.quantity * order.typedPrice;
      if (!Number.isSafeInteger(price)) return withheld('input-invalid', order.leg);
      let bound: number;
      try {
        bound = feeBound([{ price: order.typedPrice, qty: order.quantity }], multiplier, input.grid);
      } catch {
        return withheld('input-invalid', order.leg);
      }
      const cost = price + bound;
      if (!Number.isSafeInteger(cost)) return withheld('input-invalid', order.leg);
      costs.push({ ticker: order.ticker, side: order.side, quantity: order.quantity, typedPrice: order.typedPrice, price, feeBound: bound, cost });
    }
  }

  const cost = costs.reduce((sum, o) => sum + o.cost, 0);
  if (!Number.isSafeInteger(cost)) return withheld('input-invalid', null);

  return value({ orders: costs, cost, closeNow: closeNow(orders, input.markets, multiplier, input.grid) });
}

/** The bids (best first: highest price) a sale of `quantity` takes, or null when they don't reach it. `walkBook` is for asks, ascending. */
function walkBids(bids: readonly Level[], quantity: number): Level[] | null {
  const taken: Level[] = [];
  let left = quantity;
  for (const level of bids) {
    if (left === 0) break;
    const take = Math.min(left, level.qty);
    taken.push({ price: level.price, qty: take });
    left -= take;
  }
  return left === 0 ? taken : null;
}

/**
 * Every market and side sold once at the side's bids (the orders of a group, live or typed: one walk, one fee bound): withheld on
 * the first group whose book isn't usable (checked before the walk), whose bids don't reach the combined quantity, or whose
 * figures pass a safe integer.
 */
function closeNow(orders: readonly Order[], markets: ReadonlyMap<string, LegMarket>, multiplier: Fee['multiplier'], grid: number): Valued<CloseNow> {
  const groups = new Map<string, { ticker: string; side: Side; quantity: number }>();
  for (const order of orders) {
    const key = JSON.stringify([order.ticker, order.side]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { ticker: order.ticker, side: order.side, quantity: order.quantity });
    else group.quantity += order.quantity;
  }

  let proceeds = 0;
  let bound = 0;
  for (const group of groups.values()) {
    const market = markets.get(group.ticker)!;
    if (!priceUsable(market)) return withheldCloseNow('price-unusable');
    if (!Number.isSafeInteger(group.quantity)) return withheldCloseNow('input-invalid');
    const levels = walkBids(sideBids(market.book, group.side), group.quantity);
    if (levels === null) return withheldCloseNow('not-enough-size');
    proceeds += levels.reduce((sum, l) => sum + l.qty * l.price, 0);
    try {
      bound += feeBound(levels, multiplier, grid);
    } catch {
      return withheldCloseNow('input-invalid');
    }
  }
  if (!Number.isSafeInteger(proceeds) || !Number.isSafeInteger(bound)) return withheldCloseNow('input-invalid');
  return value({ proceeds, feeBound: bound, value: proceeds - bound });
}

