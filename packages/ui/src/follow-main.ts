/** What a follower needs from the bridge: a read and a subscription to changes. */
export interface MainSource<T> {
  state(): Promise<unknown>;
  onState(listener: (state: T) => void): unknown;
}

export interface MainFollowerOptions<T> {
  /** True for a value the page can treat as known: a known value stops the retries. Anything else is read again. */
  isKnown: (value: unknown) => boolean;
  /** True for a read's answer the page may show (a known value, or one the page shows as "can't tell"). Null and malformed answers are never shown. */
  accepts: (value: unknown) => value is T;
  /** The first retry comes after this many ms; each later one waits twice as long, up to the cap. */
  firstMs: number;
  capMs: number;
}

export interface MainFollower {
  /** Stops listening, stops the timer and drops any answer still on its way. */
  stop(): void;
}

/** A way to hear that the window got focus: calls `onFocus` each time and returns the way to stop. */
export type FocusSubscription = (onFocus: () => void) => () => void;

/**
 * Follows a status held by main: subscribes to `onState` first, then reads `state()`. A change that arrives while a read is out wins
 * (the read's answer is dropped), and so does an older read when a newer one is out. While the status isn't known (nothing yet, or a
 * null, rejected, throwing or malformed read, or a subscribe that threw) the read is retried after `firstMs`, doubling to `capMs`; the
 * retry is armed before a read is awaited, so a read that never settles still gets retried. A read also happens on every focus.
 * Nothing here throws out.
 */
export function followMain<T>(
  source: MainSource<T>,
  apply: (value: T) => void,
  options: MainFollowerOptions<T>,
  subscribeFocus?: FocusSubscription,
): MainFollower {
  const { isKnown, accepts, firstMs, capMs } = options;
  let live = true;
  let changes = 0;
  let reads = 0;
  let subscribed = false;
  let current: T | null = null;
  let off: (() => void) | undefined;
  let offFocus: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = firstMs;

  const show = (s: T) => {
    current = s;
    if (isKnown(s)) {
      delay = firstMs;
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
    delay = Math.min(delay * 2, capMs);
    timer = setTimeout(() => {
      timer = undefined;
      void read();
    }, wait);
  };

  const subscribe = () => {
    if (subscribed) return;
    try {
      const stop = source.onState((s) => {
        changes += 1;
        if (live) {
          show(s);
          if (!isKnown(s)) scheduleRetry();
        }
      });
      off = typeof stop === 'function' ? (stop as () => void) : undefined;
      subscribed = true;
    } catch {
      off = undefined;
      subscribed = false;
    }
  };

  const read = async (): Promise<void> => {
    if (!live) return;
    subscribe();
    if (!subscribed) {
      scheduleRetry();
      return;
    }
    const mine = (reads += 1);
    const before = changes;
    // Armed before the await: a read that never settles is still retried.
    scheduleRetry();
    try {
      const s = await source.state();
      if (live && subscribed && mine === reads && changes === before && accepts(s)) show(s);
    } catch {
      // Failed: the status stays as it was.
    }
    if (live) scheduleRetry();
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
  };
}
