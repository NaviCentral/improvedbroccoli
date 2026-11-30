/**
 * The core's copy of the kill switch's latch (docs/stopping.md, "The kill switch and the latch"; KaDesk's decisions 8 and 12 point 6).
 *
 * Main owns the latch: it saves it to its own file and sends it to the core in `init` and again in every `latch` message. While it is set the core
 * refuses every new order, closes included; cancels may still go. The order gateway (step 9 of KaDesk's decision 21) checks this state first, before anything
 * else. Nothing places orders yet, so nothing reads it yet.
 *
 * It fails closed: a value that is not exactly a boolean is read as "latched", at the start and on every change. The only way out of "latched" is
 * main sending exactly `false`; nothing in the core clears it by itself.
 */

/** The latch as the gateway reads it. */
export interface LatchState {
  /** Whether new orders are refused. */
  isLatched(): boolean;
  /**
   * Sets the state. Anything but a boolean latches (the type says boolean; the check is at run time because the value comes from a message).
   * The listeners are told only when the state changes.
   */
  set(latched: boolean): void;
  /** Calls the listener with the new state each time it changes. Returns the function that removes it. A listener that throws harms nothing. */
  onChange(listener: (latched: boolean) => void): () => void;
}

/**
 * What the gateway gets: the state without `set`. Only the core's control module changes the latch (from main's messages), so nothing that reads it
 * can clear it (docs/stopping.md: the only way out of "latched" is main sending `false`).
 */
export type LatchView = Pick<LatchState, 'isLatched' | 'onChange'>;

/** A new object with only the two read methods, so a cast back to the full state finds no `set` on it. */
export function latchView(state: LatchState): LatchView {
  return { isLatched: () => state.isLatched(), onChange: (listener) => state.onChange(listener) };
}

/** `initial` is `init`'s `latched`; anything but a boolean starts latched. */
export function createLatchState(initial: boolean): LatchState {
  const asLatch = (value: unknown): boolean => (typeof value === 'boolean' ? value : true);
  let latched = asLatch(initial);
  const listeners = new Set<(latched: boolean) => void>();
  return {
    isLatched: () => latched,
    set(next) {
      const value = asLatch(next);
      if (value === latched) return;
      latched = value;
      for (const listener of [...listeners]) {
        try {
          listener(value);
        } catch {
          // a failing listener must not stop the others, or leave the state half-changed
        }
      }
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
