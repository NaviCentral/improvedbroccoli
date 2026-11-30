import type { PauseApi, PauseStatus } from '@improvedbroccoli/protocol';
import { followMain, type FocusSubscription } from './follow-main';

/** The marker's look: amber for a trading pause, red for an exchange pause (display only: main holds the status). */
export type PauseTone = 'trading' | 'exchange';

export interface PauseMarkerText {
  text: string;
  tone: PauseTone;
}

/**
 * The pause marker's words (docs/stopping.md, "The status markers"; KaDesk's D43 point 5): TRADING PAUSED while Kalshi's trading pause is on,
 * EXCHANGE PAUSED while the exchange is paused. Nothing for `none`, and nothing for a status that can't be read (`unknown`, null or
 * anything else): the gateway reads the pause at each order anyway.
 */
export function pauseMarker(status: PauseStatus | null): PauseMarkerText | null {
  if (status === 'trading') return { text: 'TRADING PAUSED', tone: 'trading' };
  if (status === 'exchange') return { text: 'EXCHANGE PAUSED', tone: 'exchange' };
  return null;
}

/** The pause status from the bridge if it has both functions, else undefined: the page then shows nothing. */
export function usablePause(candidate: unknown): PauseApi | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const k = candidate as Record<string, unknown>;
  for (const name of ['state', 'onState']) {
    if (typeof k[name] !== 'function') return undefined;
  }
  return candidate as PauseApi;
}

export interface PauseFollower {
  /** Stops listening, stops the timer and drops any answer still on its way. */
  stop(): void;
}

/** A way to hear that the window got focus: calls `onFocus` each time and returns the way to stop. */
export type PauseFocusSubscription = FocusSubscription;

/** The first retry of an unknown status comes after this many ms; each later one waits twice as long, up to the cap. */
export const PAUSE_RETRY_FIRST_MS = 1000;
export const PAUSE_RETRY_CAP_MS = 30000;

/** A status the page can treat as known: one of `none`, `trading` or `exchange`. Anything else (`unknown` included) is read again. */
function isKnown(s: unknown): s is PauseStatus {
  return s === 'none' || s === 'trading' || s === 'exchange';
}

/** An answer the page may show: any of the four words. A shown `unknown` clears a pause the page can no longer vouch for. */
function accepts(s: unknown): s is PauseStatus {
  return isKnown(s) || s === 'unknown';
}

/**
 * Follows the pause status from main, as `followTradingLock` follows the lock (both through `followMain`): subscribes to `onState`
 * first, then reads `state()`. A change that arrives while a read is out wins (the read's answer is dropped). While the status isn't
 * known (nothing yet, `unknown`, or a null, rejected, throwing or malformed read, or a subscribe that threw) the read is retried
 * after 1 s, doubling to 30 s. A read that answers one of the four words is shown (`unknown` too, so a lost `unknown` broadcast
 * can't leave a stale pause up); a null, rejection or malformed answer never replaces what the page shows. A read also happens on
 * every focus. Nothing here throws out.
 */
export function followPause(api: PauseApi, apply: (status: PauseStatus) => void, subscribeFocus?: PauseFocusSubscription): PauseFollower {
  return followMain<PauseStatus>(api, apply, { isKnown, accepts, firstMs: PAUSE_RETRY_FIRST_MS, capMs: PAUSE_RETRY_CAP_MS }, subscribeFocus);
}
