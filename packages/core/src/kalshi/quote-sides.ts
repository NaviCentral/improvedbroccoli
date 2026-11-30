/**
 * Quote sides as a page should see them. Kalshi shows an empty book as a $0 bid and a $1 ask (some answers use a $0 ask too), and
 * those are not prices anyone offered, so they become null. Prices are $0.0001 units. One rule for the bars' bid and ask, and
 * later for the ladder and the track record's snapshot.
 */
const ONE_DOLLAR = 10_000;

/** A bid, or null for an empty side: a bid at or below $0 is none. */
export const bidOf = (price: number | null): number | null => (price === null || price <= 0 ? null : price);
/** An ask, or null for an empty side: an ask at or below $0, or at $1 or more, is none. */
export const askOf = (price: number | null): number | null => (price === null || price <= 0 || price >= ONE_DOLLAR ? null : price);
