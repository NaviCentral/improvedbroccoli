import type { TradingLockApi, TradingLockState } from '@improvedbroccoli/protocol';
import { followMain, type FocusSubscription } from './follow-main';

/** The marker's look: red while locked, amber while the page can't tell (display only: main holds the lock). */
export type LockTone = 'locked' | 'unknown';

export interface LockMarker {
  text: string;
  tone: LockTone;
}

/**
 * The LOCKED marker's words (docs/stopping.md, "The status markers"). It fails closed: only a state that says `locked === false` shows
 * nothing. A state that is not known (asked for and not yet answered, or main didn't answer) is LOCK STATUS UNKNOWN. An object that
 * isn't plainly unlocked (a `locked` that is true, or isn't a boolean) shows LOCKED, with SAVING while the change isn't on disk yet
 * (a `saving` of exactly true).
 */
export function lockMarker(state: TradingLockState | null): LockMarker | null {
  const s = typeof state === 'object' && state !== null ? state : null;
  if (!s) return { text: 'LOCK STATUS UNKNOWN', tone: 'unknown' };
  if ((s.locked as unknown) === false) return null;
  return { text: s.saving === true ? 'LOCKED · SAVING' : 'LOCKED', tone: 'locked' };
}

/** The trading lock from the bridge if it has both functions, else undefined: the page then shows LOCK STATUS UNKNOWN. */
export function usableTradingLock(candidate: unknown): TradingLockApi | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const k = candidate as Record<string, unknown>;
  for (const name of ['state', 'onState']) {
    if (typeof k[name] !== 'function') return undefined;
  }
  return candidate as TradingLockApi;
}

export interface TradingLockFollower {
  /** Stops listening, stops the timer and drops any answer still on its way. */
  stop(): void;
}

export type { FocusSubscription };

/** The first retry of an unknown state comes after this many ms; each later one waits twice as long, up to the cap. */
export const LOCK_RETRY_FIRST_MS = 1000;
export const LOCK_RETRY_CAP_MS = 30000;

/** A state the page can treat as known: an object whose `locked` is a boolean. Anything else is "unknown" and is read again. */
function isKnown(s: unknown): s is TradingLockState {
  return typeof s === 'object' && s !== null && typeof (s as { locked?: unknown }).locked === 'boolean';
}

/**
 * Follows the trading lock's state from main, as `followPause` follows the pause status (both through `followMain`): subscribes to
 * `onState` first, then reads `state()`. A change that arrives while a read is out wins (the read's answer is dropped). While the
 * state is unknown (a null, rejected, throwing or malformed read, or a subscribe that threw) the read is retried after 1 s,
 * doubling to 30 s; a read that answers unknown never replaces what the page already shows. A read also happens on every focus.
 * Nothing here throws out.
 */
export function followTradingLock(api: Pick<TradingLockApi, 'state' | 'onState'>, apply: (state: TradingLockState) => void, subscribeFocus?: FocusSubscription): TradingLockFollower {
  return followMain<TradingLockState>(api, apply, { isKnown, accepts: isKnown, firstMs: LOCK_RETRY_FIRST_MS, capMs: LOCK_RETRY_CAP_MS }, subscribeFocus);
}
