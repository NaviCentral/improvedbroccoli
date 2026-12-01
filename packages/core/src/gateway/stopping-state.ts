/**
 * The core's stopping state: whether a press of the kill switch is under way (decisions 41 and 43; docs/latch-removal.md, "5c-2 as designed").
 *
 * Main's kill switch owns the press. It sets this state with `kill` and clears it with `kill-over` (decision 43); there is no latch and no
 * re-arm, and nothing is saved: the state starts `false`. While it is set the core refuses every new order, closes included; cancels still
 * go. The order gateway looks at it first, before anything else, and again right before the commit and the send.
 *
 * It fails closed: a value that is not exactly a boolean is read as "stopping", at the start and on every change. The only way out of
 * "stopping" is a plain `false`; nothing in the core clears it by itself.
 */

/** The stopping state as the core's control module keeps it. */
export interface StoppingState {
  /** Whether new orders are refused: a press of the kill switch is under way. */
  isStopping(): boolean;
  /**
   * Sets the state. Anything but a boolean counts as stopping (the type says boolean; the check is at run time because the value comes from a
   * message). The listeners are told only when the state changes.
   */
  set(on: boolean): void;
  /** Calls the listener with the new state each time it changes. Returns the function that removes it. A listener that throws harms nothing. */
  onChange(listener: (on: boolean) => void): () => void;
}

/**
 * What the readers get (the gateway among them): the state without `set`. Only the core's control module changes it (from main's `kill` and
 * `kill-over`), so nothing that reads it can clear it.
 */
export type StoppingView = Pick<StoppingState, 'isStopping' | 'onChange'>;

/** A new object with only the two read methods, so a cast back to the full state finds no `set` on it. */
export function stoppingView(state: StoppingState): StoppingView {
  return { isStopping: () => state.isStopping(), onChange: (listener) => state.onChange(listener) };
}

/** `initial` is the state to start from (the core starts at `false`); anything but a boolean starts stopping. */
export function createStoppingState(initial: boolean): StoppingState {
  const asStopping = (value: unknown): boolean => (typeof value === 'boolean' ? value : true);
  let stopping = asStopping(initial);
  const listeners = new Set<(on: boolean) => void>();
  return {
    isStopping: () => stopping,
    set(next) {
      const value = asStopping(next);
      if (value === stopping) return;
      stopping = value;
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
