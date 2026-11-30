/**
 * What the rest of the core sees of the owner's probabilities: the values and method of each event, kept in
 * memory once `probabilities.json` has been read, and the changes that save them and add to the history file.
 *
 * **The order of a change:** the store saves first; only a saved change reaches the history, so a refused save leaves no line for
 * something that never happened. The lines are queued in the turn the save returns, before any await, so a `flush` asked for
 * later is always behind them. Changes run one at a time.
 *
 * **When a change is answered:** once the store has saved and the history lines are queued, not once they are on disk. The history
 * has its own queue, its own retry and the shutdown `flush`, so a history file that is held (a virus scanner) delays only its own
 * lines: the saved change is answered, and no later change waits behind it.
 *
 * **Logs** are fixed phrases with counts: never an event, a market or a value.
 */
import type { FairMethod, OwnerProbability } from '@improvedbroccoli/protocol';
import { createProbabilitiesHistory, type HistoryChange } from './probabilities-history';
import { DEFAULT_METHOD, ProbabilitiesError, ProbabilitiesStore, type EventState } from './probabilities-store';

export { ProbabilitiesError };

/** What a change is told while the file is not `ready`. A file still being read is not one that couldn't be read, and the owner who
 *  sees "could not be read" during the first second after start would think their numbers were lost. */
export function notReadyMessage(state: 'loading' | 'failed' | 'ready'): string {
  return state === 'failed' ? 'your probabilities could not be read, so nothing can be saved yet' : 'your probabilities are still being read; try again in a moment';
}

/** How long to wait before reading a file that couldn't be read again. */
export const LOAD_RETRY_MS = 10_000;

export interface OwnerProbabilities {
  /** `loading` until the first read of probabilities.json finishes; `failed` while it can't be read (tried again every 10 s). */
  state(): 'loading' | 'ready' | 'failed';
  notice(): 'restored-from-backup' | 'started-empty' | undefined;
  /** The event's method (`power` when none was chosen) and its values by market ticker; empty while not `ready`. */
  get(eventTicker: string): { method: FairMethod; values: ReadonlyMap<string, number> };
  /** Told the event whose entry changed, or null when everything may have (the load finished or failed). */
  onChange(listener: (eventTicker: string | null) => void): () => void;
  /** Saves the values together (null clears one), then queues one history line per market whose value changed; resolves once the
   *  save has succeeded and the lines are queued (they may not be on disk yet; `flush` waits for that). Rejects with
   *  ProbabilitiesError when the file is full, or with the store's error when it can't be written; nothing is saved then. Rejects
   *  while not `ready`. A call that changes nothing writes nothing and appends nothing. */
  setValues(eventTicker: string, values: readonly OwnerProbability[]): Promise<void>;
  /** The same for the event's method; one history line when it changed. */
  setMethod(eventTicker: string, method: FairMethod): Promise<void>;
  start(): void; // starts the first load
  stop(): void; // stops the load retry and the history's retry timer; idempotent
  flush(): Promise<void>; // the changes asked for so far, the store's last save, and the history file's writes; never rejects
}

export interface OwnerProbabilitiesDeps {
  dir: string;
  log: (line: string) => void;
  nowSec: () => number;
  /** Injectable for tests; they default to `setTimeout` and `clearTimeout`, as the snapshot wiring's do. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Tests make the pause between a read's own tries short. */
  readRetryMs?: number;
}

export function createOwnerProbabilities(deps: OwnerProbabilitiesDeps): OwnerProbabilities {
  const log = (line: string): void => {
    try {
      deps.log(line);
    } catch {
      // a failing logger must not stop the probabilities
    }
  };
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const store = new ProbabilitiesStore({ dir: deps.dir, log, readRetryMs: deps.readRetryMs });
  const history = createProbabilitiesHistory({ dir: deps.dir, log, setTimer, clearTimer });

  let state: 'loading' | 'ready' | 'failed' = 'loading';
  let notice: 'restored-from-backup' | 'started-empty' | undefined;
  /** Events that have an entry. Each entry is replaced, never edited, so what `get` returned earlier stays as it was. */
  let events = new Map<string, EventState>();
  let started = false;
  let stopped = false;
  let loadTimer: unknown = null;
  /** Changes run one at a time. It never rejects. */
  let queue: Promise<void> = Promise.resolve();
  const listeners = new Set<(eventTicker: string | null) => void>();

  function emit(eventTicker: string | null): void {
    for (const listener of [...listeners]) {
      try {
        listener(eventTicker);
      } catch {
        log('probabilities: a listener failed');
      }
    }
  }

  async function load(): Promise<void> {
    try {
      const all = await store.all();
      events = all.events;
      notice = all.notice;
      state = 'ready';
      log(`probabilities: read, ${events.size} event${events.size === 1 ? '' : 's'}`);
    } catch {
      const first = state !== 'failed';
      state = 'failed';
      if (first) log('probabilities: the saved file could not be read, trying again');
      if (!stopped && loadTimer === null) {
        // A timer that can't be armed must not reject this unawaited load: the views are still told, and the next save's refusal
        // says the file couldn't be read.
        try {
          loadTimer = setTimer(() => {
            loadTimer = null;
            void load();
          }, LOAD_RETRY_MS);
        } catch {
          loadTimer = null;
        }
      }
      // Told once per change of state: a file that stays unreadable doesn't tell the views every 10 seconds.
      if (first) emit(null);
      return;
    }
    emit(null);
  }

  /** Runs one change in its turn. A change that fails doesn't stop the ones after it. */
  function enqueue(change: () => Promise<void>): Promise<void> {
    if (state !== 'ready') return Promise.reject(new ProbabilitiesError(notReadyMessage(state)));
    const run = queue.then(change);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * The part of a saved change that must follow the save in the same turn: the memory, the history's queue, the listeners. It does
   * not wait for the history file: the history's own queue and retry cover the write, and `flush` waits for it.
   */
  function applySaved(eventTicker: string, saved: EventState, lines: HistoryChange[]): void {
    if (saved.method === DEFAULT_METHOD && saved.values.size === 0) events.delete(eventTicker);
    else events.set(eventTicker, saved);
    void history.append(lines); // never rejects
    emit(eventTicker);
  }

  return {
    state: () => state,
    notice: () => (state === 'ready' ? notice : undefined),

    get(eventTicker) {
      const entry = state === 'ready' ? events.get(eventTicker) : undefined;
      return entry ?? { method: DEFAULT_METHOD, values: new Map() };
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setValues(eventTicker, values) {
      return enqueue(async () => {
        const saved = await store.setValues(eventTicker, values);
        if (saved.changes.length === 0) return;
        const t = Math.floor(deps.nowSec());
        applySaved(
          eventTicker,
          saved.state,
          saved.changes.map((c) => ({ t, event: eventTicker, market: c.marketTicker, value: c.value })),
        );
      });
    },

    setMethod(eventTicker, method) {
      return enqueue(async () => {
        const saved = await store.setMethod(eventTicker, method);
        if (!saved.changed) return;
        applySaved(eventTicker, saved.state, [{ t: Math.floor(deps.nowSec()), event: eventTicker, method }]);
      });
    },

    start() {
      if (started) return;
      started = true;
      void load();
    },

    stop() {
      stopped = true;
      const handle = loadTimer;
      loadTimer = null;
      if (handle !== null) {
        try {
          clearTimer(handle);
        } catch {
          // A timer that can't be cleared fires once more at worst (and finds `stopped`). It must not skip the history's stop, nor
          // the shutdown's flush that follows this call.
        }
      }
      history.stop();
    },

    async flush() {
      // Never rejects: a failure in any part must not stop the shutdown.
      const guarded = async (last: () => Promise<void>): Promise<void> => {
        try {
          await last();
        } catch {
          // never rejects
        }
      };
      // The history's last try starts at once, beside the wait for the change queue. A change that is still saving holds the queue,
      // and a probabilities.json write that stalls (a virus scanner has the file) holds that change; the lines the history refused
      // earlier must not wait behind it, because the shutdown's own time limit may cut in before the save finishes.
      const early = guarded(() => history.flush());
      await guarded(() => queue); // the changes asked for so far, with their history lines queued
      // Once more for the lines those changes queued, side by side with the store's last save so that a slow one holds up neither.
      await Promise.all([early, guarded(() => store.flush()), guarded(() => history.flush())]);
    },
  };
}
