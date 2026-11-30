/**
 * Shard funding, assembled: the object the gateway, the account view and the wiring use (Kenning's decision 42). It builds the shard-cash view's
 * users (the watch, the plan, the mover and the floor) from one set of dependencies, answers the gateway's two questions (`assess`
 * inside the turn, `moveFor` outside it) and gives the page its status. Guarded: this is the money path.
 *
 * - **Stops** (`stopped()`), asked by the mover at each of its points and by the floor: shutting down, the latch, the lock, the owner's
 *   production setting, a tripped group, the start-up check for a group tripped while closed not yet settled ('start-up-check', fluffyfiesta's decision 28
 *   point 6; after the trip, so the wait never hides a trip already seen), no money key or not the primary account. Anything that isn't a plain "not stopped" (a throw,
 *   "not told yet") counts as stopped; a throw anywhere is 'latched'. The journal's own block is the mover's.
 * - **`assess` never moves cash.** It says 'skip' (funding doesn't apply: no money key, not account 0, a shard improvedbroccoli doesn't fund,
 *   not started, or the shard's cash can't be read: the order then goes on with no move and Kalshi's own cash check stands, the
 *   owner's decision of 2026-11-23), 'enough' or 'short'. It no longer answers 'refused' (the type keeps it for the gateway). Never
 *   rejects.
 * - **`moveFor` never rejects** and counts an order as waiting from its start to its end, however it ends.
 * - **Kalshi's transfer flags** (`transfersActive`) are read fresh; only exactly-true flags, each index listed once, permit a move.
 * - Logs are fixed phrases (prefix `funding: `): never an amount, an ID or a key. Once `stop()` was called, funding's own lines stop (a cash read cut
 *   off by the shutdown must not say the cash can't be read).
 */
import type { FundingStatus } from '@improvedbroccoli/protocol';
import type { ExchangeStatus } from '../kalshi/client';
import { DAY_MAX_MICRO, floorOf, FUNDED_SHARDS, isFundedShard, type FundingLimits } from './limits';
import type { FundingStore } from './funding-store';
import type { TransferClient } from './transfer-client';
import type { ShardCash } from './shard-cash';
import { createMoveWatch } from './watch';
import { planMoves, type FundingRefusal } from './plan';
import { createMover, type StopReason } from './mover';
import { createFloor } from './floor';

/** What the gateway uses (`GatewayOptions.funding`). */
export interface GatewayFunding {
  /**
   * Inside the gateway's turn, after check 13, for a non-close, non-resend order. 'skip': funding doesn't apply (no money key, not the
   * primary account 0, a shard improvedbroccoli doesn't fund, or funding not started): the order goes on exactly as before funding existed.
   * 'enough': the shard's available cash (shard-cash's view, cached or read) covers `needMicro`. 'short': it doesn't. A cash view that
   * can't be read is also 'skip' (funding logs it once per change; Kalshi's own cash check stands). Never rejects.
   */
  assess(q: { exchangeIndex: number; account: number; needMicro: number }): Promise<{ kind: 'skip' | 'enough' | 'short' } | { kind: 'refused'; reason: FundingRefusal }>;
  /** Outside the turn: the mover's `forOrder` (and the funding line's "an order is waiting"). Never rejects. */
  moveFor(q: { exchangeIndex: number; account: number; needMicro: number; startedMono: number }): Promise<{ kind: 'moved' } | { kind: 'refused'; reason: FundingRefusal }>;
}

export interface FundingDeps {
  client: TransferClient;
  store: FundingStore;
  cash: ShardCash;
  limits: FundingLimits;
  /** The core's money key is held (accountKeys.moneyKey() !== undefined). A throw is false. */
  canMove(): boolean;
  /** The trading account; only 0 is funded. */
  account(): number | undefined;
  /** Each as the core was last told by main; anything but a plain false (true, not told yet, a throw) counts as set. */
  latched(): boolean;
  locked(): boolean;
  /** The start-up check for a group tripped while improvedbroccoli was closed (Kenning's decision 62) has settled; anything but exactly true (not
   *  settled, a throw) is not settled, and no cash moves until it is (fluffyfiesta's decision 27 point 1). */
  startUpSettled(): boolean;
  /** The order-group keeper's own trip; anything but a plain false counts as tripped. */
  groupTripped(): boolean;
  /** The owner's production-orders setting; anything but exactly true (not told, a throw) is off. */
  productionOn(): boolean;
  /** Whether the caps are lifted now (Kenning's decision 55's lift): the floors are none while they are (Kenning's decision 61). Absent, a throw or
   *  anything but exactly true: the floors hold. */
  capsLifted?(): boolean;
  shuttingDown(): boolean;
  /** Kalshi's exchange status, read fresh. Rejects when unreadable. */
  exchangeStatus(): Promise<ExchangeStatus>;
  now(): number;
  monoNow(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
  sleep(ms: number): Promise<void>;
  newId(): string;
  log(line: string): void;
}

export interface Funding extends GatewayFunding {
  /** Resolves the journal's unresolved moves (never blocking `start` itself), then starts the floor. */
  start(): void;
  /** A fill arrived: drop the cash views and tell the floor. */
  onFill(): void;
  /**
   * One of the core's own stops changed (the latch, the trading lock, the production setting or a tripped group): the floor checks now, so its
   * state line says so at once instead of at its next check. Nothing before `start()` or after `stop()`. Never throws.
   */
  onStopsChanged(): void;
  status(): FundingStatus;
  /** Called (debounced to at most one call per 250 ms) whenever status() may have changed. Returns the unsubscribe. */
  onChange(fn: () => void): () => void;
  /** Stops the floor, the watch and the client's queue. */
  stop(): void;
}

export const CHANGE_DEBOUNCE_MS = 250;
/** How long after Kalshi's transfer flag reads false for a shard other than 0 it is read once more. */
export const FLAG_RETRY_MS = 1_000;
/** Between two reads of a shard's cash that the funding line itself starts. */
export const VIEW_REFRESH_MS = 15_000;
/** An 'short' answer within this long after a move for an order on the same shard is the order's second pass. */
export const SECOND_PASS_MS = 60_000;

export const LOG_RESTART_CHECK_FAILED = 'funding: the restart check of pending moves failed';
export const LOG_START_FAILED = 'funding: the floor could not be started';
export const LOG_CASH_UNREADABLE = "funding: a shard's cash can't be read, so orders there go on with no move";
export const LOG_CASH_READABLE = "funding: a shard's cash can be read again";
export const LOG_MISMATCH_BLOCKED = 'funding: moves are blocked for today after a transfer that differs from the journal';
export const LOG_MISMATCH_BLOCK_FAILED = 'funding: a transfer that differs from the journal could not be recorded as a block';

type AssessResult = Awaited<ReturnType<GatewayFunding['assess']>>;
type MoveForResult = Awaited<ReturnType<GatewayFunding['moveFor']>>;

export function createFunding(deps: FundingDeps): Funding {
  // The limits as the plan, the mover, the floor and the status read them: the floors follow the caps' lift (Kenning's decision 61).
  const limits: FundingLimits = deps.capsLifted ? { ...deps.limits, capsLifted: () => deps.capsLifted!() } : deps.limits;
  let started = false;
  let ended = false;
  let statusRead = false;
  let statusReading = false;
  let orderWaits = 0;
  let notice: FundingStatus['notice'] = null;
  let movedToday: number | null = null;
  let movedReading = false;
  const lastOk = new Map<number, number>();
  const unreadable = new Set<number>();
  const viewReading = new Set<number>();
  const viewAsked = new Map<number, number>();
  const movedOrderAt = new Map<number, number>();
  const listeners = new Set<() => void>();
  let changeTimer: unknown;

  const log = (line: string): void => {
    if (ended) return;
    try {
      deps.log(line);
    } catch {
      /* logging never stops funding */
    }
  };

  // ---- change notices (debounced) ---------------------------------------------------------------------------------------------
  const fireChange = (): void => {
    changeTimer = undefined;
    if (ended) return;
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        /* a listener's failure is its own */
      }
    }
  };
  const changed = (): void => {
    if (ended || changeTimer !== undefined || listeners.size === 0) return;
    try {
      changeTimer = deps.setTimer(fireChange, CHANGE_DEBOUNCE_MS);
    } catch {
      changeTimer = undefined;
    }
  };

  // ---- the plain facts the core was told ---------------------------------------------------------------------------------------
  const moneyKey = (): boolean => {
    try {
      return deps.canMove() === true;
    } catch {
      return false;
    }
  };
  const account = (): number | undefined => {
    try {
      return deps.account();
    } catch {
      return undefined;
    }
  };
  /** Undefined when moves may be made; the reason otherwise. A throw is 'latched'. */
  const stopped = (): StopReason | undefined => {
    try {
      if (ended || deps.shuttingDown() === true) return 'shutdown';
      if (deps.latched() !== false) return 'latched';
      if (deps.locked() !== false) return 'locked';
      if (deps.productionOn() !== true) return 'production-off';
      // A trip already seen comes first: the wait's own word must not hide a trip the group chip shows (fluffyfiesta's decision 28 point 6).
      if (deps.groupTripped() !== false) return 'group-tripped';
      if (deps.startUpSettled() !== true) return 'start-up-check';
      if (!moneyKey() || deps.account() !== 0) return 'no-money-key';
      return undefined;
    } catch {
      return 'latched';
    }
  };
  const productionTold = (): boolean => {
    try {
      return typeof deps.productionOn() === 'boolean';
    } catch {
      return false;
    }
  };

  // ---- Kalshi's exchange status --------------------------------------------------------------------------------------------------
  const readStatus = async (): Promise<ExchangeStatus | undefined> => {
    try {
      const s = await deps.exchangeStatus();
      statusRead = true;
      return s;
    } catch {
      return undefined;
    }
  };
  const readStatusInBackground = (): void => {
    if (statusRead || statusReading || ended) return;
    statusReading = true;
    void readStatus().finally(() => {
      statusReading = false;
      changed();
    });
  };

  /** One reading of the flags: yes, no, or no because a shard other than 0 reads false (worth one more look). */
  const flags = async (from: number, to: number): Promise<'yes' | 'no' | 'again'> => {
    const s = await readStatus();
    if (s === undefined || s.transfersActive !== true || !Array.isArray(s.shards)) return 'no';
    let again = false;
    for (const index of [from, to]) {
      const entries = s.shards.filter((e) => e?.index === index);
      if (entries.length !== 1) return 'no';
      const flag = entries[0]!.transfersActive;
      if (flag === true) continue;
      if (flag === false && index !== 0) again = true;
      else return 'no';
    }
    return again ? 'again' : 'yes';
  };
  const transfersActive = async (from: number, to: number): Promise<boolean> => {
    try {
      const first = await flags(from, to);
      if (first !== 'again') return first === 'yes';
      await deps.sleep(FLAG_RETRY_MS);
      return (await flags(from, to)) === 'yes';
    } catch {
      return false;
    }
  };

  // ---- the parts -----------------------------------------------------------------------------------------------------------------
  // A transfer Kalshi shows that differs from the journal's entry (amount, source or destination): the journal can't be trusted for
  // today's total, so today's moves are blocked (persisted by the store, as a damaged journal's block is).
  const onMismatch = (): void => {
    void (async () => {
      try {
        await deps.store.blockDate(await deps.store.dateFor(deps.now()));
        deps.log(LOG_MISMATCH_BLOCKED); // audible even at shutdown: a block of the day's moves
      } catch {
        deps.log(LOG_MISMATCH_BLOCK_FAILED); // audible even at shutdown
      }
      refreshMoved();
      changed();
    })();
  };
  const watch = createMoveWatch({
    client: deps.client,
    store: deps.store,
    now: deps.now,
    monoNow: deps.monoNow,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    log: deps.log,
    onMismatch,
  });
  // The mover follows each move it sends; the funding line counts them, so a follow is a change.
  const moverWatch: typeof watch = {
    ...watch,
    follow: (id) => {
      watch.follow(id);
      changed();
    },
  };
  const mover = createMover({
    client: deps.client,
    store: deps.store,
    cash: deps.cash,
    watch: moverWatch,
    plan: (q) => planMoves({ cash: deps.cash, store: deps.store, limits, transfersActive, now: deps.now }, q),
    limits,
    stopped,
    now: deps.now,
    monoNow: deps.monoNow,
    sleep: deps.sleep,
    newId: deps.newId,
    log: deps.log,
  });
  const isReady = (): boolean => {
    try {
      return moneyKey() && account() === 0 && productionTold() && statusRead;
    } catch {
      return false;
    }
  };
  const floor = createFloor({
    mover,
    limits,
    ready: () => {
      const ready = isReady();
      if (!ready && moneyKey() && account() === 0) readStatusInBackground();
      return ready;
    },
    stopped,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    // The floor logs its state changes only: each is a change of the funding line (kept, under, stopped).
    log: (line) => {
      log(line);
      refreshMoved();
      changed();
    },
  });

  watch.onEnded((entry) => {
    try {
      deps.cash.invalidate(entry.from);
      deps.cash.invalidate(entry.to);
    } catch {
      /* the views age out on their own */
    }
    // A move Kalshi failed holds the floor's top-ups for a minute (decision 28, the owner's 18a); any other end is a check now.
    if (entry.state === 'failed') floor.onMoveFailed();
    else floor.onMoveEnded();
    refreshMoved();
    changed();
  });

  // ---- what the status shows, kept as last read -------------------------------------------------------------------------------
  function refreshMoved(): void {
    if (!started || ended || movedReading) return;
    movedReading = true;
    void (async () => {
      let next: number | null = null;
      try {
        next = await deps.store.todayMovedMicro(await deps.store.dateFor(deps.now()));
      } catch {
        next = null;
      }
      movedReading = false;
      if (next !== movedToday) {
        movedToday = next;
        changed();
      }
    })();
  }
  /** A shard's cash couldn't be read: its line figure goes (null), and the first failure after a good read is logged. */
  const noteUnreadable = (shard: number): void => {
    if (lastOk.delete(shard)) changed();
    if (!unreadable.has(shard)) {
      unreadable.add(shard);
      log(LOG_CASH_UNREADABLE);
    }
  };
  const noteRead = (shard: number, read: Awaited<ReturnType<ShardCash['available']>>): void => {
    if (read.kind !== 'ok') {
      noteUnreadable(shard);
      return;
    }
    if (unreadable.delete(shard)) log(LOG_CASH_READABLE);
    if (lastOk.get(shard) === read.availableMicro) return;
    lastOk.set(shard, read.availableMicro);
    changed();
  };
  /** A non-forcing look at a shard's cash for the funding line (the cash view caches it; at most one a VIEW_REFRESH_MS). */
  const refreshView = (shard: number): void => {
    if (viewReading.has(shard) || ended) return;
    const t = deps.monoNow();
    const asked = viewAsked.get(shard);
    if (asked !== undefined && t - asked < VIEW_REFRESH_MS) return;
    viewAsked.set(shard, t);
    viewReading.add(shard);
    void (async () => {
      try {
        noteRead(shard, await deps.cash.available(shard, { background: true }));
      } catch {
        noteUnreadable(shard);
      } finally {
        viewReading.delete(shard);
      }
    })();
  };
  const loadNotice = (): void => {
    void (async () => {
      try {
        notice = (await deps.store.restoreNotice()) ?? null;
      } catch {
        notice = null;
      }
      changed();
    })();
  };

  // ---- the gateway's two questions ----------------------------------------------------------------------------------------------
  const applies = (q: { exchangeIndex: number; account: number }): boolean =>
    started && !ended && moneyKey() && account() === 0 && q.account === 0 && isFundedShard(q.exchangeIndex);

  async function assess(q: { exchangeIndex: number; account: number; needMicro: number }): Promise<AssessResult> {
    try {
      if (!applies(q)) return { kind: 'skip' };
      let read: Awaited<ReturnType<ShardCash['available']>>;
      try {
        read = await deps.cash.available(q.exchangeIndex);
      } catch {
        noteUnreadable(q.exchangeIndex);
        return { kind: 'skip' };
      }
      noteRead(q.exchangeIndex, read);
      // An unreadable cash view: the order goes on with no move, and Kalshi's own cash check stands.
      if (read.kind !== 'ok') return { kind: 'skip' };
      if (read.availableMicro >= q.needMicro) return { kind: 'enough' };
      // A shortfall right after cash was moved for an order on this shard is the order's second pass: the floor looks again.
      const movedAt = movedOrderAt.get(q.exchangeIndex);
      if (movedAt !== undefined && deps.monoNow() - movedAt <= SECOND_PASS_MS) floor.kick();
      return { kind: 'short' };
    } catch {
      return { kind: 'skip' };
    }
  }

  async function moveFor(q: { exchangeIndex: number; account: number; needMicro: number; startedMono: number }): Promise<MoveForResult> {
    orderWaits++;
    changed();
    try {
      const r = await mover.forOrder({ shard: q.exchangeIndex, needMicro: q.needMicro, startedMono: q.startedMono });
      if (r.kind === 'moved') movedOrderAt.set(q.exchangeIndex, deps.monoNow());
      return r;
    } catch {
      // The mover doesn't reject; if it does, a move may have been sent: say the outcome is unknown.
      return { kind: 'refused', reason: 'funding-unknown' };
    } finally {
      orderWaits--;
      refreshMoved();
      changed();
    }
  }

  // ---- the page's status -----------------------------------------------------------------------------------------------------------
  function status(): FundingStatus {
    const active = started && !ended && moneyKey() && account() === 0;
    if (active) {
      for (const s of FUNDED_SHARDS) refreshView(s);
      refreshMoved();
    }
    const stop = stopped();
    let state: FundingStatus['state'];
    let stopReason: FundingStatus['stopReason'] = null;
    if (!moneyKey() || (account() !== undefined && account() !== 0)) state = 'off';
    else if (!started || !isReady()) state = 'waiting';
    else if (stop !== undefined) {
      state = 'stopped';
      stopReason = stop;
    } else {
      const f = floor.state();
      if (f === 'stopped') {
        // Our own stops are clear, so the floor's stop is the mover's: the journal lost its record of the day.
        state = 'stopped';
        stopReason = 'journal-blocked';
      } else state = f;
    }
    return {
      state,
      stopReason,
      inFlight: watch.following(),
      stuck: watch.stuck(),
      orderWaiting: orderWaits > 0,
      shards: FUNDED_SHARDS.map((s) => ({ exchangeIndex: s, availableMicro: lastOk.get(s) ?? null, floorMicro: floorOf(limits, s) })),
      movedTodayMicro: movedToday,
      dayMaxMicro: DAY_MAX_MICRO,
      notice,
    };
  }

  return {
    assess,
    moveFor,
    start(): void {
      if (started || ended) return;
      started = true;
      // No read without the money key and the primary account: a core that can't move cash reads nothing for funding (the floor's
      // `ready()` starts the read once both are held).
      if (moneyKey() && account() === 0) readStatusInBackground();
      loadNotice();
      refreshMoved();
      // This reads the local journal and follows earlier moves even without the money key: the day's total must stay true.
      void (async () => {
        try {
          try {
            await watch.resolveOnStart();
          } catch {
            log(LOG_RESTART_CHECK_FAILED);
          }
          if (!ended) floor.start();
          changed();
        } catch {
          log(LOG_START_FAILED);
        }
      })();
    },
    onFill(): void {
      try {
        deps.cash.invalidate();
      } catch {
        /* the views age out on their own */
      }
      floor.onFill();
    },
    onStopsChanged(): void {
      if (!started || ended) return;
      try {
        floor.kick();
      } catch {
        /* the floor never throws; it checks at its next turn anyway */
      }
    },
    status,
    onChange(fn: () => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    stop(): void {
      if (ended) return;
      ended = true;
      if (changeTimer !== undefined) {
        try {
          deps.clearTimer(changeTimer);
        } catch {
          /* nothing to clear */
        }
        changeTimer = undefined;
      }
      floor.stop();
      watch.stop();
      deps.client.stop();
    },
  };
}
