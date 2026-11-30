/**
 * How long a market stays subscribed on the feed after its last watcher left, and so how long the hub keeps its quote and status
 * for a page that comes back. One number for both: if the hub's were the shorter, a page returning inside the feed's grace (which
 * sends no new initial ticker, the market being still subscribed) would find nothing.
 */
export const GRACE_MS = 30_000;

/**
 * The longest the hub waits before it looks again at a market's scheduled open or close. A timer cannot wait longer than about
 * 24 days, and one that runs through a sleep of the PC can come late; looking every minute bounds both.
 */
export const SCHEDULE_CHECK_MS = 60_000;

/**
 * How old a reply to a fresh read of an event or market may be on Kalshi's side: from 2026-11-12 Kalshi caches single event and
 * market reads for 5 seconds, so a reply can describe the market as it was before the request. A fresh
 * read speaks only for what arrived on the feed before its request time minus this.
 */
export const FRESH_READ_CACHE_MS = 5_000;

/**
 * How far from the second of receipt Kalshi's trade `ts` may be and still be believed: the recorder stores trades under these
 * windows (`tradeSecond`) and the hub's forming bars use them too.
 */
export const TRADE_FUTURE_WINDOW_S = 300;
export const TRADE_PAST_WINDOW_S = 30 * 86_400;
