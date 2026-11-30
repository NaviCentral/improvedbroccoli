/**
 * The two account reads Kelly needs: Kalshi's portfolio value, read once for
 * the whole core, and whether the owner holds anything in an event, read for each event view that is open. Both use the read key at
 * the background priority, so the owner's own reads still come first, and both live in memory only.
 *
 * **What a state means:** `reading` is a read in flight that has not answered yet; `read` is a good answer; `failed` is that the
 * latest read failed; `no-key` is that there is no read key, and no request is made. A later read in flight leaves the state as it
 * was (a number being refreshed stays `read` until the answer comes), so the page does not flicker.
 *
 * **A failed read keeps the last good value and its time,** with the state `failed`, so the page can say "as of ..., the last read
 * failed". The value is for display only: nothing may treat it as current while the state is not `read` (Kelly withholds on
 * `failed`: never a stale number as current). `no-key` clears both, since without the key there is nothing to show.
 *
 * **The stale-answer rule:** every read has a number, and an answer is used only if it is still the newest one and the event is
 * still watched. A read that is overtaken (the key was removed, swapped or added while it was in flight, a Refresh started a newer
 * one, or a later tick found no key) or whose event view closed is dropped, and nothing waits for its request to settle.
 *
 * **The read key:** `view()` and `positions()` say `no-key` whenever there is no read key, whatever a slot holds, so
 * nothing read under a removed key stands. `keyChanged()` is how the core says the key was added, swapped or removed: every read in
 * flight is overtaken, and without a key every slot is `no-key` at once, while with one every slot is `reading` (cleared) and fresh
 * reads start now.
 *
 * **No old number stands as current:** the balance is read again every 60 s while it is not `read` (a failed read, no
 * key, or none answered yet), and every 5 minutes once it is. A view that opens when the last good balance is 5 minutes old or more
 * shows the balance as `reading` (cleared) until the new read answers; a younger one is not read again, and the balance is read
 * again when it turns 5 minutes old, counted from its last good read: the first timer waits the time that is left, the
 * later ones the full interval. A Refresh always starts fresh reads, overtaking any in flight, and says how each ended; it
 * finishes as soon as its answer is known, which is when the newest read answers, or at once when that read was overtaken and
 * nothing newer is in flight (the key was removed, the view closed, or the core stopped), and it reports the state of the view it
 * read, as `view()` says it. The reads the timers start may still share one in flight.
 *
 * **A fill is told by `onFill()`:** the positions lag a fill by a second or two, so the balance and every watched event's positions are read
 * again `FILL_READ_DELAY_MS` after the last fill (a burst of fills makes one read, as each fill restarts the wait), and once more
 * `FILL_READ_AGAIN_MS` later in case the first answer still showed the old positions. These reads are fresh ones (overtaking any in
 * flight, whose answer may predate the fill), so the stale-answer rule holds; the state stays as it was until the answer comes. Nothing
 * is read when no event is watched, and `onFill()` never throws.
 *
 * **Logs** are fixed phrases with counts: never an event, a value or the error's text. A failing balance read is logged once,
 * when it becomes `failed`, not at each retry while it keeps failing; a failing positions read is logged each time.
 */
import type { AccountReadState } from '@improvedbroccoli/protocol';
import { holdsAny } from '../kalshi/parse';
import type { ReadAuth } from '../kalshi/client';
import { Priority } from '../kalshi/rate-limiter';
import type { Positions } from '../kalshi/types';

/** What the one balance read keeps: Kalshi's portfolio value, and the cash when the client gave it (null otherwise), $0.000001 units. */
export interface BalanceFigures {
  portfolio: number;
  cash: number | null;
}

export interface AccountRead<T> {
  state: AccountReadState;
  /** The last good read's value, kept while the state is `failed` for display only; null before a good read and under `no-key`. */
  value: T | null;
  /** When the last good read answered, Unix seconds; null before one and under `no-key`. */
  readAt: number | null;
}

/**
 * The balance read as the account view shows it: the cash and the portfolio value in $0.000001 units and the read's time in Unix ms, only from a good read
 * (`read`, with both figures): null for `failed` (the old value is never a stale figure standing in), `reading`, `no-key` and a cash the client didn't give.
 */
export function balanceFigures(r: AccountRead<BalanceFigures> | undefined, nowSec: number): { cashMicro: number; portfolioMicro: number; readAtMs: number } | null {
  if (r === undefined || r.state !== 'read' || r.value === null || r.value.cash === null || r.readAt === null) return null;
  if (!(nowSec - r.readAt <= BALANCE_SHOW_MAX_SEC)) return null; // never an old figure standing as current
  return { cashMicro: r.value.cash, portfolioMicro: r.value.portfolio, readAtMs: r.readAt * 1000 };
}

/** How a Refresh ended: the state of the balance and of the event's positions. */
export interface AccountRefreshResult {
  portfolio: AccountReadState;
  positions: AccountReadState;
}

export interface AccountReads {
  /** Kalshi's portfolio value (money units), from the one balance read the core makes. */
  portfolio(): AccountRead<number>;
  /**
   * The same balance read's cash and portfolio value, state and time (the account tab's figures). What the read covers: `GET /portfolio/balance` with no
   * subaccount or exchange index, so Kalshi's figure for the primary account across its shards (the client's own wording), not one shard's and not a sum made here;
   * it is the read key's, not the trading account's subaccount. Read while an event view is open (see `watch`) or the Account tab's view is (see `watchBalance`).
   * A failed read keeps the old value here, with the state `failed`.
   */
  balance?(): AccountRead<BalanceFigures>;
  /** The Account tab's view is open: the balance reads run as while an event is watched (and after a fill). The returned function stops it (idempotent). */
  watchBalance?(): () => void;
  /** Whether the owner holds anything in this event (`holdsAny`), from its positions reads. */
  positions(eventTicker: string): AccountRead<boolean>;
  /** An event view is open: starts its positions reads (now, then every 60 s) and, while any event is watched, the balance reads (now unless a good one under 5 min old stands, then every 60 s until it reads and every 5 min after). The returned function stops watching (idempotent); the last watch ending stops the balance timer. */
  watch(eventTicker: string): () => void;
  /**
   * Reads the balance and this event's positions again now, overtaking any read in flight (the old answer is dropped, never joined
   * by this module; but the Kalshi client shares one balance call in flight per key, so the refresh can join a balance request that
   * started before it, for example before a fill, and stamp that answer with the refresh's time: accepted, the window being one
   * request plus up to 1 s of call spacing),
   * and resolves once the newest read of each has answered (each may have failed), or at once when that read was overtaken and
   * nothing newer is in flight, with the states `portfolio()` and `positions(eventTicker)` then report (the positions state is that
   * of the view the refresh read, even if it closed and reopened meanwhile). An event nobody watches is not read, and its state is
   * as `positions` says.
   */
  refresh(eventTicker: string): Promise<AccountRefreshResult>;
  /** The private feed delivered a fill: the balance and the watched events' positions are read again soon (see "A fill is told by `onFill()`"). Never throws. */
  onFill(): void;
  /** The read key was added, swapped or removed: reads in flight are overtaken, every slot is cleared to `no-key` or `reading`, and with a key fresh reads start now. */
  keyChanged(): void;
  /** Told the event whose positions changed state or value, or null when the portfolio value did. */
  onChange(listener: (eventTicker: string | null) => void): () => void;
  stop(): void;
}

/** How often an open event's positions are read again. */
export const POSITIONS_INTERVAL_MS = 60_000;
/** How often the balance is read again while any event view is open. */
export const BALANCE_INTERVAL_MS = 5 * 60_000;
/** The oldest balance the Account tab shows: the read interval and a minute more (the owner's choice, 2026-11-24): older, it shows none. */
export const BALANCE_SHOW_MAX_SEC = BALANCE_INTERVAL_MS / 1000 + 60;

/** How long after the last fill the balance and positions are read again (Kalshi's positions lag a fill by a second or two). */
export const FILL_READ_DELAY_MS = 1_500;
/** How long after that read the next one is made, in case the first still showed the old positions. */
export const FILL_READ_AGAIN_MS = 5_000;

export interface AccountReadsDeps {
  client: {
    balance(auth: ReadAuth, priority?: Priority): Promise<{ portfolioValue: number; balance?: number }>;
    positions(auth: ReadAuth, q: { eventTicker: string }, priority?: Priority): Promise<Positions>;
  };
  /** The read key as the signed reads take it; null or undefined without a usable one. Asked at every read, so a removed key is seen. */
  readAuth: () => ReadAuth | null | undefined;
  nowSec: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (line: string) => void;
}

/** One thing that is read: its latest answer, the read in flight and the number that tells a stale answer. */
interface Slot<T> {
  state: AccountReadState;
  value: T | null;
  readAt: number | null;
  inFlight: Promise<void> | null;
  /** Numbers the reads started; an answer counts only if it still carries the latest. */
  gen: number;
  /** Set when nobody watches any more, so a late answer is dropped. */
  dead: boolean;
  /** Told whenever `inFlight` changes, so a Refresh waiting on an old read looks again at once. */
  waiters: Set<() => void>;
  notify: () => void;
}

function isFigures(v: unknown): v is BalanceFigures {
  return typeof v === 'object' && v !== null && 'portfolio' in v && 'cash' in v;
}

function newSlot<T>(notify: () => void): Slot<T> {
  return { state: 'reading', value: null, readAt: null, inFlight: null, gen: 0, dead: false, waiters: new Set(), notify };
}

interface EventEntry {
  slot: Slot<boolean>;
  watchers: number;
  timer: unknown;
}

export function createAccountReads(deps: AccountReadsDeps): AccountReads {
  const { client, readAuth, nowSec } = deps;
  /** A logger that throws must not break a read: the read's promise is only ever started with `void`, so a rejection would be unhandled. */
  const log = (line: string): void => {
    try {
      deps.log?.(line);
    } catch {
      // nothing to do: the state is right either way
    }
  };
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const handle = setTimeout(fn, ms);
      // A timer for a read must not keep the process alive.
      if (typeof handle === 'object' && handle !== null && 'unref' in handle) (handle as { unref(): void }).unref();
      return handle;
    });
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let stopped = false;
  const listeners = new Set<(eventTicker: string | null) => void>();
  const events = new Map<string, EventEntry>();
  let watchedEvents = 0;
  /** The Account tab's view's watches of the balance alone (`watchBalance`). */
  let balanceWatchers = 0;
  /** Whether the balance is read: an event is watched, or the Account tab's view is. */
  const balanceWanted = (): boolean => watchedEvents > 0 || balanceWatchers > 0;
  let balanceTimer: unknown = null;
  /** Whether the armed balance timer waits the `read` interval (not the shorter one), so a change of the balance's state can tell whether it waits the right kind of wait; the exact time does not matter. */
  let balanceTimerRead = false;

  const emit = (eventTicker: string | null): void => {
    for (const listener of [...listeners]) {
      try {
        listener(eventTicker);
      } catch {
        // A listener that throws must not stop the others or break a read.
        log('account reads: a listener threw');
      }
    }
  };

  const balanceSlot: Slot<BalanceFigures> = newSlot<BalanceFigures>(() => {
    retimeBalance();
    emit(null);
  });

  /** Sets the read in flight and wakes whoever waits on the old one. */
  const setInFlight = <T>(slot: Slot<T>, run: Promise<void> | null): void => {
    slot.inFlight = run;
    const waiting = [...slot.waiters];
    slot.waiters.clear();
    for (const wake of waiting) wake();
  };

  /**
   * Sets a slot's answer and tells the listeners when its state, value or read time changed. A new time counts: a
   * read that finds the same balance or positions must still move the "read HH:MM" the grid shows, or it stays older than the truth.
   * A notification costs one rebuild of the event views it names (the listener bumps their version): a positions read names its own
   * event, once a minute, and the balance reads, every 5 minutes once it reads, name all open views. A repeated failure keeps the
   * same state, value and time, so it doesn't notify: only the first failure and a recovery do. So this is a rebuild a minute at
   * most per view.
   */
  const apply = <T>(slot: Slot<T>, state: AccountReadState, value: T | null, readAt: number | null): void => {
    const sameValue = slot.value === value || (isFigures(slot.value) && isFigures(value) && slot.value.portfolio === value.portfolio && slot.value.cash === value.cash);
    const changed = slot.state !== state || !sameValue || slot.readAt !== readAt;
    slot.state = state;
    slot.value = value;
    slot.readAt = readAt;
    if (changed) slot.notify();
  };

  /**
   * Starts a read of one slot, or shares the one in flight (a timer's read may; a `fresh` one, from a Refresh, never does and
   * overtakes it instead). The key is asked first: without one the state is `no-key`, any read in flight is overtaken (its answer
   * will be dropped) and no request is made.
   */
  const read = <T>(
    slot: Slot<T>,
    fetch: (auth: ReadAuth) => Promise<T>,
    what: string,
    fresh = false,
    logOnce = false,
  ): Promise<void> => {
    if (stopped || slot.dead) return Promise.resolve();
    const auth = readAuth();
    if (!auth) {
      slot.gen++;
      setInFlight(slot, null);
      apply(slot, 'no-key', null, null);
      return Promise.resolve();
    }
    if (!fresh && slot.inFlight) return slot.inFlight;
    const gen = ++slot.gen;
    // A key that came back after `no-key` starts again from "not answered yet".
    if (slot.state === 'no-key') apply(slot, 'reading', null, null);
    const current = (): boolean => !stopped && !slot.dead && slot.gen === gen;
    /** Sets the answer. The state is set before anyone is told, so a throw from telling (a timer that can't be set) leaves the answer right; it is only logged. */
    const answer = (state: AccountReadState, value: T | null, readAt: number | null): void => {
      try {
        apply(slot, state, value, readAt);
      } catch {
        log(`account reads: telling of the ${what} read failed`);
      }
    };
    const run = (async (): Promise<void> => {
      let value: T;
      try {
        value = await fetch(auth);
      } catch {
        if (!current()) return;
        if (!readAuth()) {
          answer('no-key', null, null);
        } else {
          // A read that keeps failing is logged once when asked, when its state becomes `failed`.
          if (!(logOnce && slot.state === 'failed')) log(`account reads: the ${what} read failed`);
          answer('failed', slot.value, slot.readAt);
        }
        return;
      }
      // Outside the `try`: a fault in applying a good answer is not a failed read.
      if (!current()) return;
      answer('read', value, nowSec());
    })();
    setInFlight(slot, run);
    // Registered before the caller can await `run`, so a caller that reads again right after it sees the slot free.
    void run.then(() => {
      if (slot.inFlight === run) setInFlight(slot, null);
    });
    return run;
  };

  const readBalance = (fresh = false): Promise<void> =>
    read(
      balanceSlot,
      async (auth) => {
        const b = await client.balance(auth, Priority.Background);
        return { portfolio: b.portfolioValue, cash: b.balance ?? null };
      },
      'balance',
      fresh,
      true,
    );

  const readPositions = (eventTicker: string, entry: EventEntry, fresh = false): Promise<void> =>
    read(entry.slot, async (auth) => holdsAny(await client.positions(auth, { eventTicker }, Priority.Background)), 'positions', fresh);

  /** The balance is read again every 60 s until it reads, and every 5 minutes once it does. */
  const balanceDelay = (): number => (balanceSlot.state === 'read' ? BALANCE_INTERVAL_MS : POSITIONS_INTERVAL_MS);

  /** Arms the one balance timer: the first wait of a view that opened on a good balance is the time left, every other the interval its state asks. */
  const armBalance = (firstMs?: number): void => {
    balanceTimerRead = balanceSlot.state === 'read';
    balanceTimer = setTimer(() => {
      balanceTimer = null;
      if (stopped || !balanceWanted()) return;
      void readBalance();
      armBalance();
    }, firstMs ?? balanceDelay());
  };

  /** The one balance timer is set again when the balance's state changed the kind of wait it should have (a read that failed, or that answered after failing); a shortened first wait is the right kind and stays. */
  function retimeBalance(): void {
    if (balanceTimer === null || balanceTimerRead === (balanceSlot.state === 'read')) return;
    clearTimer(balanceTimer);
    armBalance();
  }

  const startBalance = (): void => {
    // Read now when there is no good, recent answer; a view that closes and reopens within the interval doesn't ask again.
    const age = balanceSlot.readAt === null ? null : nowSec() - balanceSlot.readAt;
    const fresh = balanceSlot.state === 'read' && age !== null && age < BALANCE_INTERVAL_MS / 1000;
    // A last good balance that old no longer stands as current: it shows as being read until the new answer.
    if (age !== null && age >= BALANCE_INTERVAL_MS / 1000) apply(balanceSlot, 'reading', null, null);
    if (!fresh) void readBalance();
    // A good balance turns 5 minutes old at its read time plus the interval, not a full interval after the view opened.
    armBalance(fresh && age !== null ? Math.min(BALANCE_INTERVAL_MS, Math.max(0, BALANCE_INTERVAL_MS - age * 1000)) : undefined);
  };

  /** The timers of the reads after a fill: the first, and the one more after it. */
  let fillTimer: unknown = null;
  let fillAgainTimer: unknown = null;
  const clearFillTimers = (): void => {
    if (fillTimer !== null) clearTimer(fillTimer);
    if (fillAgainTimer !== null) clearTimer(fillAgainTimer);
    fillTimer = null;
    fillAgainTimer = null;
  };
  /** A fresh read of the balance and of every watched event's positions, overtaking any in flight (its answer may predate the fill). */
  const readAfterFill = (): void => {
    if (stopped || !balanceWanted()) return;
    void readBalance(true);
    for (const [eventTicker, entry] of events) void readPositions(eventTicker, entry, true);
  };

  const stopBalance = (): void => {
    if (balanceTimer !== null) clearTimer(balanceTimer);
    balanceTimer = null;
  };

  const armPositions = (eventTicker: string, entry: EventEntry): void => {
    entry.timer = setTimer(() => {
      entry.timer = null;
      if (stopped || entry.slot.dead) return;
      void readPositions(eventTicker, entry);
      armPositions(eventTicker, entry);
    }, POSITIONS_INTERVAL_MS);
  };

  const unwatchEvent = (eventTicker: string): void => {
    const entry = events.get(eventTicker);
    if (!entry) return;
    entry.watchers--;
    if (entry.watchers > 0) return;
    entry.slot.dead = true;
    setInFlight(entry.slot, null);
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = null;
    events.delete(eventTicker);
    watchedEvents--;
    if (!balanceWanted()) {
      stopBalance();
      clearFillTimers();
    }
  };

  /** A slot's answer as the page sees it; without a read key every slot is `no-key`, whatever it holds. */
  const view = <T>(slot: Slot<T>): AccountRead<T> => {
    if (!readAuth()) return { state: 'no-key', value: null, readAt: null };
    return { state: slot.state, value: slot.value, readAt: slot.readAt };
  };

  const positionsOf = (eventTicker: string): AccountRead<boolean> => {
    const entry = events.get(eventTicker);
    // An event nobody watches has had no read, which is not a read that is running.
    return entry ? view(entry.slot) : { state: readAuth() ? 'reading' : 'no-key', value: null, readAt: null };
  };

  /**
   * Resolves once the slot's answer is known: the newest read has settled, following a newer read that overtook the one waited for.
   * It stops at once when the read it waits for is overtaken and nothing newer is in flight (the key was removed),
   * when the slot is dead (its view closed) or when the core stopped, without waiting for the old request to settle. A promise that
   * has settled and is still in the slot is not waited for again.
   */
  const answered = async (slot: Slot<unknown>): Promise<void> => {
    while (!stopped && !slot.dead && slot.inFlight) {
      const waited = slot.inFlight;
      let wake: () => void = () => {};
      const changed = new Promise<void>((resolve) => {
        wake = resolve;
        slot.waiters.add(resolve);
      });
      await Promise.race([waited, changed]);
      slot.waiters.delete(wake);
      if (slot.inFlight === waited) return;
    }
  };

  return {
    portfolio: () => {
      const v = view(balanceSlot);
      return { state: v.state, value: v.value === null ? null : v.value.portfolio, readAt: v.readAt };
    },

    balance: () => view(balanceSlot),

    positions: positionsOf,

    keyChanged() {
      if (stopped) return;
      const hasKey = Boolean(readAuth());
      const slots: Slot<unknown>[] = [balanceSlot, ...[...events.values()].map((e) => e.slot)];
      // Overtaken first, so no answer that is still in flight can stand under the new key, or under none.
      for (const slot of slots) {
        slot.gen++;
        setInFlight(slot, null);
      }
      for (const slot of slots) apply(slot, hasKey ? 'reading' : 'no-key', null, null);
      if (!hasKey) return;
      if (balanceWanted()) void readBalance();
      for (const [eventTicker, entry] of events) void readPositions(eventTicker, entry);
    },

    watch(eventTicker) {
      if (stopped) return () => {};
      let entry = events.get(eventTicker);
      const first = !entry;
      if (!entry) {
        entry = { slot: newSlot<boolean>(() => emit(eventTicker)), watchers: 0, timer: null };
        events.set(eventTicker, entry);
        watchedEvents++;
      }
      entry.watchers++;
      let watching = true;
      if (first) {
        void readPositions(eventTicker, entry);
        armPositions(eventTicker, entry);
        if (watchedEvents === 1 && balanceWatchers === 0) startBalance();
      }
      return () => {
        if (!watching) return;
        watching = false;
        unwatchEvent(eventTicker);
      };
    },

    watchBalance() {
      if (stopped) return () => {};
      balanceWatchers++;
      if (balanceWatchers === 1 && watchedEvents === 0) startBalance();
      let watching = true;
      return () => {
        if (!watching || stopped) return;
        watching = false;
        balanceWatchers--;
        if (!balanceWanted()) {
          stopBalance();
          clearFillTimers();
        }
      };
    },

    onFill() {
      try {
        if (stopped || !balanceWanted()) return;
        // Each fill restarts the wait, so a burst makes one read (and one more after it).
        clearFillTimers();
        fillTimer = setTimer(() => {
          fillTimer = null;
          try {
            readAfterFill();
            if (stopped || !balanceWanted()) return;
            fillAgainTimer = setTimer(() => {
              fillAgainTimer = null;
              try {
                readAfterFill();
              } catch {
                log('account reads: the read after a fill failed');
              }
            }, FILL_READ_AGAIN_MS);
          } catch {
            log('account reads: the read after a fill failed');
          }
        }, FILL_READ_DELAY_MS);
      } catch {
        log('account reads: a fill could not be told');
      }
    },

    async refresh(eventTicker) {
      // Only a watched event has a view to show the answer, so an unwatched one is not read and leaves nothing behind.
      const entry = events.get(eventTicker);
      void readBalance(true);
      if (entry) void readPositions(eventTicker, entry, true);
      await Promise.all([answered(balanceSlot), entry ? answered(entry.slot) : Promise.resolve()]);
      // The slot that was read, even if its view closed and reopened meanwhile; an event not watched at the start is as `positions` says.
      return { portfolio: view(balanceSlot).state, positions: entry ? view(entry.slot).state : positionsOf(eventTicker).state };
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    stop() {
      if (stopped) return;
      stopped = true;
      stopBalance();
      clearFillTimers();
      for (const entry of events.values()) {
        entry.slot.dead = true;
        setInFlight(entry.slot, null);
        if (entry.timer !== null) clearTimer(entry.timer);
        entry.timer = null;
      }
      events.clear();
      watchedEvents = 0;
      balanceWatchers = 0;
      balanceSlot.dead = true;
      setInFlight(balanceSlot, null);
      listeners.clear();
    },
  };
}
