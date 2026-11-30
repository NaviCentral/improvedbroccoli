import type { KeyStatus, KeysApi } from '@improvedbroccoli/protocol';

export interface KeyStatusFollower {
  /** Stops listening and drops any answer still on its way. */
  stop(): void;
  /** Reads the status again (and subscribes again if the first subscribe failed). Never rejects. */
  recheck(): Promise<void>;
}

/**
 * Follows the keys' status: subscribes to `onChange`, then reads `status()` once and again on `recheck()`. `apply` is called with
 * every status the page should show.
 *
 * - A change that arrives while a read is out wins: the read's answer is dropped.
 * - If subscribing fails (throws), no `status()` answer is accepted, because later changes would never arrive and the page would show
 *   a status it can't keep current: it stays unknown until a `recheck()` manages to subscribe.
 * - A rejected or throwing read, or a `null` answer (main didn't accept the request), leaves the status as it was.
 */
export function followKeyStatus(keys: KeysApi, apply: (status: KeyStatus) => void): KeyStatusFollower {
  let live = true;
  let changes = 0;
  let subscribed = false;
  let off: (() => void) | undefined;

  const subscribe = () => {
    if (subscribed) return;
    try {
      const stop = keys.onChange((s) => {
        changes += 1;
        if (live) apply(s);
      });
      off = typeof stop === 'function' ? stop : undefined;
      subscribed = true;
    } catch {
      off = undefined;
      subscribed = false;
    }
  };

  const read = async (): Promise<void> => {
    if (!live) return;
    subscribe();
    if (!subscribed) return;
    const before = changes;
    try {
      const s = await keys.status();
      if (live && subscribed && changes === before && s) apply(s);
    } catch {
      // Failed: leave the status as it was rather than invent one.
    }
  };

  void read();

  return {
    stop() {
      live = false;
      if (off) {
        try {
          off();
        } catch {
          // Nothing more to do.
        }
      }
      off = undefined;
    },
    recheck: read,
  };
}
