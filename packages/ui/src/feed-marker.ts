import type { CoreState, FeedState } from '@improvedbroccoli/protocol';

/**
 * The live feed marker among the status markers (docs/stopping.md, "The status markers"): LIVE, CONNECTING, RECONNECTING,
 * NO LIVE FEED or FEED REFUSED, in words that repeat what its colour says. It is display only: the core decides what is allowed.
 * The default is never LIVE: with no feed message from the current channel, or while the core is not ready, the marker is not LIVE.
 */

/** `live` is the one healthy tone; `wait` is in progress; `neutral` is "no feed"; `warn` is a feed that stopped under a ready core; `bad` is refused. */
export type FeedTone = 'live' | 'wait' | 'neutral' | 'warn' | 'bad';

export interface FeedMarker {
  text: string;
  tone: FeedTone;
  /** A short reason shown beside the words, when there is one. */
  reason?: string;
  /** What to do about it, shown after the reason, for the states where the owner can act. */
  hint?: string;
  /** The core's own words for the feed's state, for a tooltip. Only a ready core's current feed message gives one. */
  detail?: string;
}

/** The latest feed message the channel brought: the state and the core's own detail words. */
export interface FeedInfo {
  state: string;
  detail: string;
}

const FEED_STATES: readonly FeedState[] = ['no-key', 'connecting', 'live', 'reconnecting', 'auth-failed', 'stopped'];

export function isFeedState(value: unknown): value is FeedState {
  return typeof value === 'string' && (FEED_STATES as readonly string[]).includes(value);
}

/** The marker for one known feed state. An exhaustive switch: a state added to the protocol fails to compile here until it has words. */
function wordsFor(state: FeedState): FeedMarker {
  switch (state) {
    case 'live':
      return { text: 'LIVE', tone: 'live' };
    case 'connecting':
      return { text: 'CONNECTING', tone: 'wait' };
    case 'reconnecting':
      return { text: 'RECONNECTING', tone: 'wait' };
    case 'no-key':
      return { text: 'NO LIVE FEED', tone: 'neutral', reason: 'no read key' };
    case 'auth-failed':
      // The feed's own detail says it too when a key is refused: a clock that is off makes the signature fail.
      return { text: 'FEED REFUSED', tone: 'bad', reason: 'refused by Kalshi', hint: "check the PC's clock" };
    case 'stopped':
      // Amber, not grey: a ready core's feed stops at a shutdown, or when it refuses an address that isn't its environment's.
      return { text: 'NO LIVE FEED', tone: 'warn', reason: 'feed stopped' };
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
}

/**
 * What the feed marker shows, from the latest feed message of the current channel (`null` until it says) and the core's state
 * (`null` while main has not answered). Only a ready core's own feed message counts: while the core starts, restarts or stops, whatever
 * the feed last said is stale, so the marker is never LIVE then. A state this page does not know is NO LIVE FEED, never LIVE.
 */
export function feedMarker(feed: FeedInfo | null, coreState: CoreState | null | undefined): FeedMarker {
  switch (coreState) {
    case 'ready':
      break;
    case 'starting':
    case 'restarting':
    case null:
    case undefined:
      return { text: 'WAITING FOR THE CORE', tone: 'wait' };
    case 'gave-up':
      return { text: 'NO LIVE FEED', tone: 'neutral', reason: 'the core stopped' };
    case 'stopping':
      return { text: 'NO LIVE FEED', tone: 'neutral', reason: 'the core is stopping' };
    default:
      // A core state this page doesn't know: not live.
      return { text: 'NO LIVE FEED', tone: 'neutral', reason: 'unknown core state' };
  }
  if (!feed) return { text: 'NO LIVE FEED', tone: 'neutral', reason: 'no word from the core' };
  // From here the words are the ready core's own current feed message, so its detail may be shown.
  if (!isFeedState(feed.state)) return { text: 'NO LIVE FEED', tone: 'neutral', reason: 'unknown feed state', detail: feed.detail };
  return { ...wordsFor(feed.state), detail: feed.detail };
}
