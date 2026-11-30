import type { Environment, ProductionOrdersState } from '@improvedbroccoli/protocol';
import type { ProductionOrdersStore } from './production-orders';

/**
 * Main's one production-orders setting, in memory (KaDesk's decision 51 point 3; fluffyfiesta's decision 15, cut 6, for the start; docs/stopping.md): what the page, the tray and the core are told comes
 * from here. It is the switch that turns production orders on (Kenning's decision 38), and it fails closed. Before `load()` has finished it is off.
 *
 * The start (fluffyfiesta's decision 15, cut 6: production orders stay on across restarts once the owner turns them on): `load()` reads the saved setting back
 * and starts on only when all of these hold:
 *  - the store's read is clean (no notice) and says exactly `on: true`;
 *  - this is a production run;
 *  - no `turnOff()` came before or during the load (the owner's off decides, not the file);
 *  - the app isn't quitting (`stop()` hasn't come).
 * Anything else starts off: no file, a file that can't be read, a damaged one (not JSON, another version, an extra key, `on` not a boolean), a
 * saved off, or a read that isn't exactly true. A start writes nothing and logs one fixed line that says which it is. A start that is on writes no
 * audit row (the state loaded at start is not a row, main-audit.ts; the row of the owner's turn-on that saved it was written then).
 *
 * After the start, it is turned on only
 *  - in a production run, and
 *  - after `confirm()` answers exactly `true` (main's is a yes: the page has asked the owner already, Kenning's decision 55), and
 *  - once "on" is saved (a failed save stays off), and
 *  - when no `turnOff()` came meanwhile.
 * The kill switch's latch is held apart (latch-holder.ts) and stops every order whatever this setting says; the gateway reads this setting fresh at each order.
 *
 * `turnOff()` applies at once in memory, then is saved, so the next start reads off; a save that fails is retried in the background (1 s, doubling to 30 s) until it is
 * saved or `stop()`. Saving is shown as `saving: true` meanwhile. A turn-on whose "on" could not be saved is treated the same way: the failed
 * write may have left the file (or its temporary file) saying on, or may land later, so the holder counts an off as unsaved and retries it
 * (and `flushOnQuit()` covers the quit), and a new turn-on is refused until that off is saved, so it never overwrites a pending off's
 * temporary file. At quit, `flushOnQuit()` writes the unsaved off with the store's `offSync()`, so the file is not left saying on. In a run that
 * isn't production the setting is always off and the file is never written (`load()` reads it there, and a saved on is not kept; the file is
 * shared by the runs of one profile, and a run that isn't production must not change what a production run reads).
 *
 * An off whose save can't write the temporary file deletes the file instead (the store's, production-orders.ts, in `offSync()` and in every
 * save of an off, the background retry's included), so the next start reads it missing, which is off. What is left, and accepted:
 *  - both the off's write and the delete fail (every retry and the quit's `offSync()` included), or the app is killed before either lands:
 *    the next start reads on. This is the trade-off the trading lock already accepts for a lock that isn't saved;
 *  - a turn-on answered `not-saved` whose rename lands later, followed by a crash before the off is saved: the next start reads on too,
 *    which is what the owner asked for with that turn-on.
 *
 * Changes to the file run one at a time, in the order asked. Audit rows (`audit`) and log lines are fixed phrases only.
 */
export interface ProductionOrdersHolder {
  /** Reads the saved setting back: on only from a clean saved on in a production run with no turn-off asked and no quit begun, off otherwise (see above). Writes nothing; one fixed line says which. Never throws. */
  load(): Promise<void>;
  /** The state now: { on, saving }. */
  state(): ProductionOrdersState;
  /** Every change of the state; returns the way to stop listening. A listener that throws harms nothing. */
  onChange(listener: (state: ProductionOrdersState) => void): () => void;
  /**
   * Asks to turn production orders on. Answers
   * - `on`: now on (it was saved); also when it was on already (nothing is asked then);
   * - `not-allowed`: not a production run, `load()` hasn't finished, or the app is quitting (`stop()` was called);
   * - `busy`: another turn-on is waiting for the owner's answer or its save;
   * - `not-asked`: the box could not be shown, or answered anything but a boolean;
   * - `cancelled`: the owner said no, or a `turnOff()` came meanwhile;
   * - `not-saved`: the save failed (it stays off, and an off is saved in the background meanwhile), or an earlier off is not saved yet.
   * Never throws; a turn-on that ends still off writes one audit row.
   */
  turnOn(): Promise<'on' | 'cancelled' | 'not-allowed' | 'not-saved' | 'busy' | 'not-asked'>;
  /** Turns off at once in memory (listeners told), then saves: `off` once saved, `not-saved` when the save failed (still off in memory, retried). Never throws. */
  turnOff(): Promise<'off' | 'not-saved'>;
  /** Stops the retry timer. */
  stop(): void;
  /** At quit, after `stop()`: when an off is in memory and not saved yet, the store's `offSync()` writes it at once. Otherwise nothing. Synchronous, never throws. */
  flushOnQuit(): void;
}

/** A row for the audit log (main-audit.ts adds it); the kinds are the ledger's existing ones. */
export interface ProductionOrdersAuditRow {
  kind: 'lock' | 'unlock';
  outcome: 'locked' | 'unlocked' | 'refused';
  code: 'production-orders' | 'production-orders-not-on';
}

export interface ProductionOrdersHolderDeps {
  /** The run's environment: the setting can be on only in `production`. */
  environment: Environment;
  /** Whether this is a simulated run (the store's file is named for it; the holder itself doesn't use it). */
  synthetic: boolean;
  store: ProductionOrdersStore;
  /** The native box: true only when the owner chose to turn production orders on. Main supplies it. */
  confirm: () => Promise<boolean>;
  log: (line: string) => void;
  audit?: (row: ProductionOrdersAuditRow) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export const PRODUCTION_ORDERS_RETRY_FIRST_MS = 1000;
export const PRODUCTION_ORDERS_RETRY_MAX_MS = 30000;

export function createProductionOrdersHolder(o: ProductionOrdersHolderDeps): ProductionOrdersHolder {
  const { store } = o;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  /** A logger that throws must not change anything. */
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // nothing to do
    }
  };
  /** An audit that throws must not change anything. */
  const audit = (row: ProductionOrdersAuditRow): void => {
    try {
      o.audit?.(row);
    } catch {
      // nothing to do
    }
  };
  const isProduction = (): boolean => o.environment === 'production';
  /** Why a turn-on isn't allowed (a fixed phrase), or undefined when it is. */
  const notAllowed = (): string | undefined => {
    if (!isProduction()) return 'not a production run';
    return undefined;
  };

  let on = false;
  /** An off in memory whose save has not succeeded yet. */
  let offUnsaved = false;
  /** Bumped by every `turnOff()`: a turn-on or a save whose number is no longer the latest was overtaken. */
  let offSeq = 0;
  /** `load()` has finished (whatever it read). */
  let loaded = false;
  /** A turn-on is waiting for the owner's answer or its save. */
  let asking = false;
  let stopped = false;
  let loading: Promise<void> | undefined;
  const listeners = new Set<(state: ProductionOrdersState) => void>();
  let lastTold: ProductionOrdersState = { on: false, saving: false };

  // The one-at-a-time chain: every store call runs inside it.
  let chain: Promise<unknown> = Promise.resolve();
  const run = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  };

  // The background retry of an off's save, told apart by `retryId` so a stale timer can't revive a stopped loop.
  let retrying = false;
  let retryId = 0;
  let delay = PRODUCTION_ORDERS_RETRY_FIRST_MS;
  let timer: unknown;
  let hasTimer = false;

  const state = (): ProductionOrdersState => ({ on, saving: offUnsaved });

  /** Tells the listeners when the state is not what they were last told; a listener that throws harms nothing. */
  const emit = (): void => {
    const now = state();
    if (now.on === lastTold.on && now.saving === lastTold.saving) return;
    lastTold = now;
    for (const listener of [...listeners]) {
      try {
        listener({ ...now });
      } catch {
        log('[main] production orders: a listener failed');
      }
    }
  };

  /** One call to the store; true only when it answered exactly `true`. Never throws. */
  const save = async (value: boolean): Promise<boolean> => {
    try {
      return (await store.save(value)) === true;
    } catch {
      return false;
    }
  };

  const stopRetry = (): void => {
    retrying = false;
    retryId++;
    delay = PRODUCTION_ORDERS_RETRY_FIRST_MS;
    if (hasTimer) {
      hasTimer = false;
      try {
        clearTimer(timer);
      } catch {
        // a timer that can't be cleared is stale by its id
      }
    }
  };

  /** The off is in the file: nothing is waiting any more. */
  const offSaved = (): void => {
    offUnsaved = false;
    stopRetry();
    emit();
  };

  const arm = (id: number): void => {
    const wait = delay;
    delay = Math.min(delay * 2, PRODUCTION_ORDERS_RETRY_MAX_MS);
    hasTimer = true;
    timer = setTimer(() => {
      if (id !== retryId) return;
      hasTimer = false;
      void run(async () => {
        if (id !== retryId) return;
        if (!offUnsaved) {
          stopRetry();
          return;
        }
        if (await save(false)) {
          offSaved();
          log('[main] production orders: the off is saved');
          return;
        }
        if (id === retryId) arm(id);
      });
    }, wait);
  };

  const startRetry = (): void => {
    if (retrying || stopped) return;
    retrying = true;
    arm(retryId);
  };

  /** A turn-on that ended still off: one fixed line and one audit row. */
  const refused = <R extends 'cancelled' | 'not-allowed' | 'not-saved' | 'busy' | 'not-asked'>(result: R, reason: string): R => {
    log(`[main] production orders: turn-on refused (${reason})`);
    audit({ kind: 'unlock', outcome: 'refused', code: 'production-orders-not-on' });
    return result;
  };

  /** The fixed line for a read that starts off (a missing, unreadable or damaged file, a saved off, or a read that isn't a plain setting). */
  const startOffLine = (r: { on?: unknown; notice?: unknown } | null): string => {
    if (r?.notice === 'unreadable') return '[main] production orders: the saved setting could not be read; starting off';
    if (r?.notice === 'missing') return '[main] production orders: no saved setting; starting off';
    if (r?.notice === undefined && r?.on === false) return '[main] production orders: the saved setting is off; starting off';
    return '[main] production orders: the saved setting is damaged; starting off';
  };

  async function turnOffNow(): Promise<'off' | 'not-saved'> {
    const mine = ++offSeq;
    const was = on;
    on = false;
    // In a run that isn't production nothing was ever on, and the shared file is left alone.
    if (!isProduction()) {
      emit();
      return 'off';
    }
    offUnsaved = true;
    log('[main] production orders: off');
    if (was) audit({ kind: 'lock', outcome: 'locked', code: 'production-orders' });
    emit();
    return run(async () => {
      if (mine !== offSeq) return 'off'; // overtaken: the later turn-off saves
      if (await save(false)) {
        offSaved();
        return 'off';
      }
      log('[main] production orders: could not be saved');
      startRetry();
      return 'not-saved';
    });
  }

  return {
    load() {
      if (loading) return loading;
      loading = run(async () => {
        try {
          let read: unknown;
          try {
            read = await store.load();
          } catch {
            log('[main] production orders: the saved setting could not be loaded; starting off');
            return;
          }
          const r = read as { on?: unknown; notice?: unknown } | null;
          // Only a clean read of exactly `on: true` can start on; anything else starts off, says which, and there is nothing to undo.
          if (r?.notice !== undefined || r?.on !== true) {
            log(startOffLine(r));
            return;
          }
          // a turnOff() asked before or during the load decides, not the file (its own save already writes off)
          if (offSeq !== 0) {
            log('[main] production orders: a change was asked during the load; it stands');
            return;
          }
          // A run that isn't production is never on, and leaves the shared file alone.
          if (!isProduction()) {
            log('[main] production orders: a saved on is not kept: not a production run; starting off');
            return;
          }
          if (stopped) {
            log('[main] production orders: a saved on is not kept: the app is quitting; starting off');
            return;
          }
          on = true;
          log('[main] production orders: the saved setting is on; starting on');
          emit();
        } finally {
          loaded = true;
        }
      }).catch(() => undefined);
      return loading;
    },

    state,

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async turnOn() {
      try {
        if (on) return 'on';
        if (!loaded) return refused('not-allowed', 'not loaded yet');
        if (stopped) return refused('not-allowed', 'the app is quitting');
        const why = notAllowed();
        if (why !== undefined) return refused('not-allowed', why);
        // An off that isn't saved yet owns the temporary file: a turn-on's write must not overwrite it (the off is retried until it is saved).
        if (offUnsaved) return refused('not-saved', 'an earlier off is not saved yet');
        if (asking) return refused('busy', 'another turn-on is waiting');
        asking = true;
        try {
          const before = offSeq;
          let answer: unknown;
          try {
            answer = await o.confirm();
          } catch {
            return refused('not-asked', 'the box could not be shown');
          }
          if (answer === false) return refused('cancelled', 'cancelled (or the box was not shown)');
          if (answer !== true) return refused('not-asked', 'the box gave no answer');
          if (before !== offSeq) return refused('cancelled', 'turned off meanwhile');
          return await run(async () => {
            if (before !== offSeq) return refused('cancelled', 'turned off meanwhile');
            if (stopped) return refused('not-allowed', 'the app is quitting');
            if (!(await save(true))) {
              log('[main] production orders: could not be saved');
              // The failed write may have left the temporary file saying on, or a rename that hung may land later: nothing says the file is off,
              // so an off is saved now, in the background and at quit.
              offUnsaved = true;
              emit();
              startRetry();
              return refused('not-saved', 'not saved');
            }
            if (before !== offSeq) return refused('cancelled', 'turned off meanwhile'); // a turnOff() came during the save: it stays off, and its own save follows
            offUnsaved = false;
            stopRetry();
            on = true;
            log('[main] production orders: on');
            audit({ kind: 'unlock', outcome: 'unlocked', code: 'production-orders' });
            emit();
            return 'on' as const;
          });
        } finally {
          asking = false;
        }
      } catch {
        return 'not-allowed';
      }
    },

    async turnOff() {
      try {
        return await turnOffNow();
      } catch {
        return 'not-saved';
      }
    },

    stop() {
      stopped = true;
      stopRetry();
    },

    flushOnQuit() {
      try {
        if (on || !offUnsaved) return;
        log(store.offSync() === true ? '[main] production orders: off saved at quit' : '[main] production orders: could not be saved at quit');
      } catch {
        log('[main] production orders: could not be saved at quit');
      }
    },
  };
}
