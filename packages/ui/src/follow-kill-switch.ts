import type { KillSwitchApi, KillSwitchState } from '@improvedbroccoli/protocol';
import type { FocusSubscription } from './follow-main';

export interface KillSwitchFollower {
  /** Stops listening, stops the timers and drops any answer still on its way. */
  stop(): void;
  /** Reads the state again (and subscribes again if the first subscribe failed). Never rejects. Resolves to the state as known afterwards (null: unknown). */
  refresh(): Promise<KillSwitchState | null>;
}

/** The first retry of an unknown state comes after this many ms; each later one waits twice as long, up to the cap. */
export const RETRY_FIRST_MS = 1000;
export const RETRY_CAP_MS = 30000;

/** A state the page can show as a known one: an object whose `latched` is a boolean. Anything else is "unknown". */
function isKnown(s: unknown): s is KillSwitchState {
  return typeof s === 'object' && s !== null && typeof (s as { latched?: unknown }).latched === 'boolean';
}

/**
 * Follows the kill switch's state from main: subscribes to `onState` first, then reads `state()`. `apply` is called with every state
 * the page should show.
 *
 * - A change that arrives while a read is out wins: the read's answer is dropped. Only the newest read's answer is accepted.
 * - While the state is unknown (a null, rejected, throwing or malformed read, a read that never settles, or a subscribe that threw), the
 *   read is retried: after 1 s, then doubling to 30 s, until a state is known. The retry is armed before a read is awaited, so a read
 *   that never settles still gets retried. A read that answers unknown never replaces what the page already shows.
 * - A read also happens on every focus the caller reports, and on `refresh()` (after a press or a re-arm settles).
 * - If subscribing throws, no `state()` answer is accepted (later changes would never arrive), so the state stays unknown until a
 *   retry or a refresh manages to subscribe.
 * - Nothing here throws out: a throwing `state`, `onState`, `apply` or focus subscription leaves the state as it was.
 */
export function followKillSwitch(api: KillSwitchApi, apply: (state: KillSwitchState) => void, subscribeFocus?: FocusSubscription): KillSwitchFollower {
  let live = true;
  let changes = 0;
  let reads = 0;
  let subscribed = false;
  let current: KillSwitchState | null = null;
  let off: (() => void) | undefined;
  let offFocus: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = RETRY_FIRST_MS;

  const show = (s: KillSwitchState) => {
    current = s;
    if (isKnown(s)) {
      delay = RETRY_FIRST_MS;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }
    try {
      apply(s);
    } catch {
      // The page's own handler failed: nothing more to do here.
    }
  };

  const scheduleRetry = () => {
    if (!live || isKnown(current) || timer !== undefined) return;
    const wait = delay;
    delay = Math.min(delay * 2, RETRY_CAP_MS);
    timer = setTimeout(() => {
      timer = undefined;
      void read();
    }, wait);
  };

  const subscribe = () => {
    if (subscribed) return;
    try {
      const stop = api.onState((s) => {
        changes += 1;
        if (live) {
          show(s);
          if (!isKnown(s)) scheduleRetry();
        }
      });
      off = typeof stop === 'function' ? stop : undefined;
      subscribed = true;
    } catch {
      off = undefined;
      subscribed = false;
    }
  };

  const read = async (): Promise<KillSwitchState | null> => {
    if (!live) return current;
    subscribe();
    if (!subscribed) {
      scheduleRetry();
      return current;
    }
    const mine = (reads += 1);
    const before = changes;
    // Armed before the await: a read that never settles is still retried (a known state arms nothing).
    scheduleRetry();
    try {
      const s = await api.state();
      if (live && subscribed && mine === reads && changes === before && isKnown(s)) show(s);
    } catch {
      // Failed: the state stays as it was.
    }
    if (live) scheduleRetry();
    return current;
  };

  if (subscribeFocus) {
    try {
      const stop = subscribeFocus(() => {
        void read();
      });
      offFocus = typeof stop === 'function' ? stop : undefined;
    } catch {
      offFocus = undefined;
    }
  }

  void read();

  return {
    stop() {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      for (const f of [off, offFocus]) {
        if (!f) continue;
        try {
          f();
        } catch {
          // Nothing more to do.
        }
      }
      off = undefined;
      offFocus = undefined;
    },
    refresh: read,
  };
}
