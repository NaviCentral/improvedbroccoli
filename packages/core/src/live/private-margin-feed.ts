/**
 * The margin (perps) private feed (the perps phase's step 3; docs/kalshi-facts.md, "The margin feed"): the account's `fill`, `user_orders`
 * and `order_group_updates` on Kalshi's margin connection. It is the event feed's `PrivateFeed`, with everything that makes that feed safe
 * (the address rule, the signed handshake, the backoff, the watchdog, the subscriptions confirmed before `live`, the missed-message
 * signals), given the margin host, the margin handshake's signed path and the margin readers (private-margin-messages.ts).
 *
 * - **The host** is the margin API's own (`wss://external-api-margin-ws.kalshi.com/trade-api/ws/v2/margin`). Kalshi's lower-latency user
 *   host serves `fill` and `user_orders` only, so one connection for all three stays on this one.
 * - **The signed path is unverified:** no page of Kalshi's gives it. By the general rule (the timestamp, `GET` and the path without its
 *   query) it is the URL's path, `/trade-api/ws/v2/margin`, as the event feed's is `/trade-api/ws/v2`. A production check settles it
 *   (docs/perps-checks.md).
 * - Like the event feed, nothing but counts and fixed phrases leaves it: no message text, no order, fill or group ID, no price.
 */
import { PrivateFeed, type PrivateFeedOptions } from './private-feed';
import { parseMarginPrivateMessage, type MarginFill, type MarginOrderUpdate } from './private-margin-messages';
import type { PrivateGroupUpdate } from './private-messages';

/** Kalshi's margin WebSocket (docs/kalshi-facts.md, "The margin feed", read 2026-11-27 and 2026-11-30). */
export const MARGIN_FEED_URL = 'wss://external-api-margin-ws.kalshi.com/trade-api/ws/v2/margin';
/** The path the margin handshake is signed for: unverified, the general rule's (see the header). */
export const MARGIN_SIGNED_PATH = '/trade-api/ws/v2/margin';

export type MarginPrivateFeed = PrivateFeed<MarginFill, MarginOrderUpdate, PrivateGroupUpdate>;

/** The event feed's options, with the margin feed's own address by default, and its signed path and readers fixed. */
export type MarginPrivateFeedOptions = Omit<PrivateFeedOptions<MarginFill, MarginOrderUpdate, PrivateGroupUpdate>, 'signedPath' | 'parse' | 'url'> & {
  /** Default `MARGIN_FEED_URL`; a test's fake on this PC otherwise (the address rule still applies). */
  url?: PrivateFeedOptions['url'];
};

export function createMarginPrivateFeed(o: MarginPrivateFeedOptions): MarginPrivateFeed {
  return new PrivateFeed<MarginFill, MarginOrderUpdate, PrivateGroupUpdate>({
    ...o,
    url: o.url ?? MARGIN_FEED_URL,
    signedPath: MARGIN_SIGNED_PATH,
    parse: parseMarginPrivateMessage,
  });
}
