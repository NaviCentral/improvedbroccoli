import type { TradingLockState } from '@improvedbroccoli/protocol';
import type { TradingLockStore } from './trading-lock';

/**
 * Main's one trading lock, in memory (docs/stopping.md, "The trading lock"; KaDesk's D43 point 4): what the page and the tray are told comes from
 * here. It starts locked, and is unlocked only by a start-up load that says exactly `locked: false` with no notice, or by the owner's
 * unlock once "unlocked" is saved. A lock is never lost to a slower step: it is set in memory at once, then saved, and a save that fails
 * is retried in the background (1 s, doubling to 30 s) until it is saved, or an unlock's save succeeds, or `stop`.
 *
 * Changes run one at a time, in the order asked. A change that a later ask has replaced does not touch the file: a lock or an unlock
 * that a later call overtook is skipped, so the file ends in the last asked state, saved. An unlock asked while a lock is not saved yet
 * saves "unlocked" (and stops the lock's retry) only if that save succeeds; if it fails, memory stays locked and the lock's retry goes on.
 */
export interface TradingLockHolder {
  /** Loads the saved lock; until it has, and if the load throws, the lock is set. A notice logs a fixed line. Never throws. */
  loadAtStart(): Promise<void>;
  /** The state now: { locked, saving }. */
  state(): TradingLockState;
  /** Locks now, in memory at once (listeners told), then saved; a save that fails is retried (1 s, doubling to 30 s) until saved, `saving` true meanwhile. Never throws. */
  lock(): void;
  /**
   * Unlocks only once "unlocked" is saved: answers true then (listeners told); false and still locked when the save fails (logged), and
   * false when a later `lock()` or `unlock()` overtook it (the state is then what the later call asked). Never throws.
   */
  unlock(): Promise<boolean>;
  /** Every change of the state; returns the way to stop listening. A listener that throws harms nothing. */
  onChange(listener: (state: TradingLockState) => void): () => void;
  /** Stops the retry timer. */
  stop(): void;
  /**
   * At quit, after `stop()`: when the lock is set in memory and not saved yet (a save failed and waits for a retry, or one is under way),
   * the store's `lockSync()` writes it at once, so the next start reads locked. Otherwise nothing. An unlock in progress is left alone
   * (memory is still locked then, and a lock saved at quit is the safe side). Synchronous, idempotent, never throws.
   */
  flushOnQuit(): void;
}

export const TRADING_LOCK_RETRY_FIRST_MS = 1000;
export const TRADING_LOCK_RETRY_MAX_MS = 30000;

export function createTradingLockHolder(o: {
  store: TradingLockStore;
  log: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}): TradingLockHolder {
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

  let locked = true;
  /** A lock in memory whose save has not succeeded yet. */
  let lockUnsaved = false;
  /** Bumped by every `lock()` and `unlock()`: a change whose number is no longer the latest was overtaken. */
  let askSeq = 0;
  let stopped = false;
  let loading: Promise<void> | undefined;
  const listeners = new Set<(state: TradingLockState) => void>();
  let lastTold: TradingLockState = { locked: true, saving: false };

  // The one-at-a-time chain: every store call runs inside it.
  let chain: Promise<unknown> = Promise.resolve();
  const run = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  };

  // The background retry of a lock's save, told apart by `retryId` so a stale timer can't revive a stopped loop.
  let retrying = false;
  let retryId = 0;
  let delay = TRADING_LOCK_RETRY_FIRST_MS;
  let timer: unknown;
  let hasTimer = false;

  const state = (): TradingLockState => ({ locked, saving: lockUnsaved });

  /** Tells the listeners when the state is not what they were last told; a listener that throws harms nothing. */
  const emit = (): void => {
    const now = state();
    if (now.locked === lastTold.locked && now.saving === lastTold.saving) return;
    lastTold = now;
    for (const listener of [...listeners]) {
      try {
        listener({ ...now });
      } catch {
        log('trading lock: a listener failed');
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
    delay = TRADING_LOCK_RETRY_FIRST_MS;
    if (hasTimer) {
      hasTimer = false;
      try {
        clearTimer(timer);
      } catch {
        // a timer that can't be cleared is stale by its id
      }
    }
  };

  /** The lock is in the file: nothing is waiting any more. */
  const lockSaved = (): void => {
    lockUnsaved = false;
    stopRetry();
    emit();
  };

  const arm = (id: number): void => {
    const wait = delay;
    delay = Math.min(delay * 2, TRADING_LOCK_RETRY_MAX_MS);
    hasTimer = true;
    timer = setTimer(() => {
      if (id !== retryId) return;
      hasTimer = false;
      void run(async () => {
        if (id !== retryId) return;
        if (!lockUnsaved) {
          stopRetry();
          return;
        }
        if (await save(true)) {
          lockSaved();
          log('trading lock: the lock is saved');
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

  return {
    loadAtStart() {
      if (loading) return loading;
      loading = run(async () => {
        let read: unknown;
        try {
          read = await store.load();
        } catch {
          log('trading lock: the saved lock could not be loaded; starting locked');
          return;
        }
        const r = read as { locked?: unknown; notice?: unknown } | null;
        if (r?.notice === 'unreadable') log('trading lock: the saved lock could not be read; starting locked');
        else if (r?.notice === 'damaged') log('trading lock: the saved lock is damaged; starting locked');
        else if (r?.notice === 'missing') log('trading lock: no saved lock; starting unlocked');
        // a missing file reads unlocked: it goes on; any other notice starts locked
        if (r?.notice !== undefined && r.notice !== 'missing') return;
        if (r?.locked !== false) {
          if (r?.locked === true) log('trading lock: loaded locked');
          return;
        }
        // a lock() or unlock() asked before or during the load decides, not the file
        if (askSeq !== 0) {
          log('trading lock: a change was asked during the load; it stands');
          return;
        }
        locked = false;
        log('trading lock: loaded unlocked');
        emit();
      }).catch(() => undefined);
      return loading;
    },

    state,

    lock() {
      try {
        const mine = ++askSeq;
        locked = true;
        lockUnsaved = true;
        log('trading lock: locked');
        emit();
        void run(async () => {
          if (mine !== askSeq) return; // overtaken: the later call decides what is saved
          if (await save(true)) {
            lockSaved();
            return;
          }
          log('trading lock: the lock could not be saved yet; trying again');
          startRetry();
        });
      } catch {
        // never throws
      }
    },

    async unlock() {
      try {
        const mine = ++askSeq;
        return await run(async () => {
          if (mine !== askSeq) return false; // overtaken: nothing is saved for it
          if (!(await save(false))) {
            log('trading lock: the unlock could not be saved; still locked');
            if (lockUnsaved) startRetry();
            return false;
          }
          if (mine !== askSeq) return false; // a lock() came during the save: it stays locked and its own save follows
          lockUnsaved = false;
          stopRetry();
          locked = false;
          log('trading lock: unlocked');
          emit();
          return true;
        });
      } catch {
        return false;
      }
    },

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    stop() {
      stopped = true;
      stopRetry();
    },

    flushOnQuit() {
      try {
        if (!locked || !lockUnsaved) return;
        log(store.lockSync() === true ? 'trading lock: saved at quit' : 'trading lock: could not be saved at quit');
      } catch {
        log('trading lock: could not be saved at quit');
      }
    },
  };
}
