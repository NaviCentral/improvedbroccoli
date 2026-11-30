/**
 * The event ladder's mid rule, in one place for the core (the history bars) and the window (the live point). Prices are $0.0001
 * units; the sides are already free of Kalshi's empty-side placeholders (a $0 bid and a $1 ask are no price, so they come in as null).
 */

/** A lone bid at this or more pins the price near $1 (90%). */
export const LONE_BID_FLOOR = 9000;
/** A lone ask at this or less pins the price near $0 (10%). */
export const LONE_ASK_CAP = 1000;

const DOLLAR = 10_000;

/**
 * The mid of a quote: the middle of a two-sided one, or none when it is crossed (bid above ask); for a one-sided quote, halfway
 * between a lone bid of 90% or more and $1, or half a lone ask of 10% or less; otherwise none. Filling the empty side with $0 or $1
 * would draw a 1c bid with no ask as 50.5%, which no one offered.
 */
export function ladderMid(bid: number | null, ask: number | null): number | null {
  if (bid !== null && ask !== null) return bid > ask ? null : (bid + ask) / 2;
  if (bid !== null) return bid >= LONE_BID_FLOOR ? (bid + DOLLAR) / 2 : null;
  if (ask !== null) return ask <= LONE_ASK_CAP ? ask / 2 : null;
  return null;
}
