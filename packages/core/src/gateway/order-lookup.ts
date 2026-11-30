/**
 * The order lookup (GUARDED: part of the order gateway's retry rule; step 9d-i, KaDesk's decision 45 points 2 to 4; docs/order-entry.md, "The order
 * ID and the retry rule").
 *
 * It looks up improvedbroccoli's own orders whose outcome is unknown, or that are committed with no later step, and hands each verdict to the gateway's
 * handlers: on Kalshi (`onFound`), not on Kalshi (`onAbsent`), or committed by this run and abandoned without a send (`onNeverSent`).
 * It writes nothing itself and sends nothing: the handlers (the gateway's) write the ledger's steps, and the only calls it makes are reads.
 *
 * `lookUpOnKalshi` is the one lookup (KaDesk's decision 45 point 3). An order counts as absent only when Kalshi's own clock, read from
 * `user_data_timestamp`, has passed the moment its outcome turned unknown (or the later `notBeforeMs`, after a failed handler) by the clock
 * offset and a margin (KaDesk's decision 21 point 4's), so that Kalshi's data has caught up with anything the order could have done; the orders are
 * then read from ten minutes before the commit (a PC clock stepped since the commit moves the start by as much), with the historical orders
 * too when the cutoff says some are there, and matched on the client order ID, ignoring case. Anything short of a clean read gives
 * `unsettled`, never `absent`: a failed or skipped page, too many pages, a clock not measured or off by more than `MAX_OFFSET_MS`, a
 * timestamp that failed or is behind, or two orders with the one client order ID. Both reads name the order's own stored subaccount (step 12b,
 * KaDesk's decision 57): an order whose outcome is unknown is settled where it was sent, whatever the trading account is now.
 *
 * `createOrderLookup` is the driver (KaDesk's decision 45 points 2 and 4): an order is looked up 2 s after its outcome turns unknown, again every
 * 10 s while one is unsettled, and every open order of improvedbroccoli's (on any account, 0 to 63) the store holds is taken up at start. A pass runs
 * one at a time. Before a handler is called the driver checks the order again (it isn't held, its row is still a candidate and, for a
 * verdict from Kalshi, unchanged), takes the key out of the set, and puts it back if the handler fails. A committed order of this run is
 * ended as not sent only when the gateway says it abandoned it (`abandoned`); one it committed and has not abandoned stays `sending` until
 * the gateway says its send returned (`sendFinished`), and is then looked up on Kalshi as any other (its moment the commit plus
 * `CREATE_LONGEST_MS`). The moment Kalshi must have caught up with is also moved to the gateway's time of the order's latest unknown
 * outcome (`notBefore`), since a resend's own unknown outcome writes no new store row; the larger of that and the last handler failure
 * is used, and a `notBefore` that throws keeps the key (under `held`). Its lines are fixed phrases with at most counts and fixed
 * reason names: never a key, a ticker, an ID, a price or an error's text.
 */
import type { CommittedOrder } from '../ledger/types';
import type { KalshiOrder, OrderClient, OrdersRead } from '../kalshi/orders';

/** A lookup 2 s after an outcome turns unknown. */
export const LOOKUP_AFTER_UNKNOWN_MS = 2_000;
/** Again every 10 s while one is unsettled. */
export const LOOKUP_EVERY_MS = 10_000;
/** KaDesk's decision 21 point 4's margin. */
export const CAUGHT_UP_MARGIN_MS = 2_000;
/** The list is read from this long before the commit: a PC clock stepped since the commit moves the start by as much. */
export const LIST_FROM_BEFORE_COMMIT_MS = 600_000;
/** A committed order's send, if any, reached Kalshi by its commit plus this. */
export const CREATE_LONGEST_MS = 30_000;
/** A clock offset above this (in either direction) is not trusted. */
export const MAX_OFFSET_MS = 5_000;
export const LOOKUP_PAGES = 5;
export const LOOKUP_PAGE_SIZE = 1000;
export const UNSETTLED_LINE_EVERY_MS = 60_000;

export type LookupVerdict =
  | { kind: 'found'; order: KalshiOrder }
  | { kind: 'absent' }
  | { kind: 'unsettled'; reason: 'clock-unknown' | 'timestamp-failed' | 'behind' | 'read-failed' | 'skipped' | 'too-many-pages' | 'ambiguous' };

export interface KalshiLookupDeps {
  orders: Pick<OrderClient, 'getOrders' | 'getHistoricalOrders' | 'historicalCutoff'>;
  /** Kalshi's `user_data_timestamp`, Unix ms. May reject. */
  userDataTimestamp: () => Promise<number>;
  /** Kalshi's clock less the PC's, in ms; undefined until measured. May throw (treat as undefined). */
  offsetMs: () => number | undefined;
}

export type LookupTarget = Pick<CommittedOrder, 'orderKey' | 'ticker' | 'state' | 'committedAtMs' | 'stateAtMs' | 'subaccount'>;

type Unsettled = Extract<LookupVerdict, { kind: 'unsettled' }>;
const unsettled = (reason: Unsettled['reason']): LookupVerdict => ({ kind: 'unsettled', reason });

/** A Kalshi account number: an integer 0 (the primary) to 63. */
const isAccount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 63;

/** Reads a list page by page (at most `LOOKUP_PAGES`), into `into` by order ID. A reason when the read is not clean. */
async function readPages(page: (cursor: string | undefined) => Promise<OrdersRead>, into: Map<string, KalshiOrder>, ticker: string | undefined): Promise<Unsettled['reason'] | undefined> {
  let cursor: string | undefined;
  for (let i = 0; i < LOOKUP_PAGES; i++) {
    let read: OrdersRead;
    try {
      read = await page(cursor);
    } catch {
      return 'read-failed';
    }
    if (read.kind !== 'ok') return 'read-failed';
    if (read.skipped > 0) return 'skipped';
    for (const order of read.orders) {
      if (ticker === undefined || order.ticker === ticker) into.set(order.orderId, order);
    }
    if (typeof read.cursor !== 'string' || read.cursor === '') return undefined;
    cursor = read.cursor;
  }
  return 'too-many-pages';
}

/**
 * Looks one order up on Kalshi (KaDesk's decision 45 point 3). Never throws and never rejects: a dep that throws or rejects gives 'unsettled'.
 * `notBeforeMs` (the PC's clock), when a finite number, moves the moment Kalshi's data must have caught up with to at least it.
 */
export async function lookUpOnKalshi(deps: KalshiLookupDeps, order: LookupTarget, notBeforeMs?: number): Promise<LookupVerdict> {
  try {
    let offset: number | undefined;
    try {
      offset = deps.offsetMs();
    } catch {
      offset = undefined;
    }
    if (typeof offset !== 'number' || !Number.isFinite(offset) || Math.abs(offset) > MAX_OFFSET_MS) return unsettled('clock-unknown');

    // The moment the outcome turned unknown, in the PC's clock (or later, after a failed handler).
    let moment = order.state === 'committed' ? order.committedAtMs + CREATE_LONGEST_MS : order.stateAtMs;
    if (typeof notBeforeMs === 'number' && Number.isFinite(notBeforeMs)) moment = Math.max(moment, notBeforeMs);
    const fromMs = order.committedAtMs + offset - LIST_FROM_BEFORE_COMMIT_MS; // Kalshi's clock
    if (!Number.isFinite(moment) || !Number.isFinite(fromMs)) return unsettled('clock-unknown');

    let asOf: number;
    try {
      asOf = await deps.userDataTimestamp();
    } catch {
      return unsettled('timestamp-failed');
    }
    if (typeof asOf !== 'number' || !Number.isFinite(asOf)) return unsettled('timestamp-failed');
    if (asOf < moment + offset + CAUGHT_UP_MARGIN_MS) return unsettled('behind');

    const minTs = Math.max(0, Math.floor(fromMs / 1000)); // Unix seconds, as the reconciler passes it
    const listed = new Map<string, KalshiOrder>();
    const ticker = order.ticker;
    const subaccount = order.subaccount; // the account the order was sent in, not the trading account of now
    if (!isAccount(subaccount)) return unsettled('read-failed');
    const first = await readPages((cursor) => deps.orders.getOrders({ ticker, minTs, limit: LOOKUP_PAGE_SIZE, subaccount, cursor }), listed, undefined);
    if (first !== undefined) return unsettled(first);

    let cutoff: Awaited<ReturnType<KalshiLookupDeps['orders']['historicalCutoff']>>;
    try {
      cutoff = await deps.orders.historicalCutoff();
    } catch {
      return unsettled('read-failed');
    }
    if (cutoff.kind !== 'ok') return unsettled('read-failed');
    if (cutoff.ordersUpdatedMs > fromMs) {
      const second = await readPages((cursor) => deps.orders.getHistoricalOrders({ ticker, minTs, limit: LOOKUP_PAGE_SIZE, subaccount, cursor }), listed, ticker);
      if (second !== undefined) return unsettled(second);
    }

    const wanted = order.orderKey.toLowerCase();
    const matches: KalshiOrder[] = [];
    for (const listedOrder of listed.values()) {
      if (listedOrder.clientOrderId.toLowerCase() === wanted) matches.push(listedOrder);
    }
    if (matches.length === 0) return { kind: 'absent' };
    const only = matches[0];
    if (matches.length === 1 && only !== undefined) return { kind: 'found', order: only };
    return unsettled('ambiguous');
  } catch {
    return unsettled('read-failed');
  }
}

export interface OrderLookupOptions extends KalshiLookupDeps {
  ledger: {
    getOrder(orderKey: string): Promise<CommittedOrder | undefined>;
    openOrders(): Promise<CommittedOrder[]>;
  };
  /** The order tracker still holds a step for this order: don't act on it this pass. */
  holds: (orderKey: string) => boolean;
  /** This run's gateway committed this order. */
  committedThisRun: (orderKey: string) => boolean;
  /** This run's gateway is done with this order without sending it (its commit failed and it returned a refusal). */
  abandoned: (orderKey: string) => boolean;
  /**
   * The PC's time (ms) of the order's latest unknown outcome, when the gateway knows one. A resend's own unknown outcome writes no new
   * store row, so `stateAtMs` stays at the first one: the lookup waits for Kalshi to pass the later of this and its own moment. A throw
   * keeps the key (counted under `held`); a value that is not a finite number is ignored.
   */
  notBefore?: (orderKey: string) => number | undefined;
  /** This run's gateway sent this order and the send returned, whatever its outcome. Absent, or a throw: false. */
  sendFinished?: (orderKey: string) => boolean;
  onFound: (order: CommittedOrder, found: KalshiOrder) => void | Promise<void>;
  onAbsent: (order: CommittedOrder) => void | Promise<void>;
  onNeverSent: (order: CommittedOrder) => void | Promise<void>;
  log: (line: string) => void;
  now?: () => number; // default Date.now
  setTimer?: (fn: () => void, ms: number) => unknown; // default setTimeout
  clearTimer?: (handle: unknown) => void; // default clearTimeout
}

export interface OrderLookup {
  /** An outcome just turned unknown: look the order up LOOKUP_AFTER_UNKNOWN_MS from now. */
  afterUnknown(orderKey: string): void;
  /** At start: takes every open order of improvedbroccoli's the store holds (see "Which orders") and runs a pass now. Never rejects. */
  scanOpen(): Promise<void>;
  /** How many orders wait to be settled. */
  pending(): number;
  /** Ends the lookup: no timer fires and no handler is called after it. Idempotent. */
  stop(): void;
}

const LINE_UNREADABLE = 'order lookup: the open orders could not be read; trying again';
const LINE_NEVER_SENT = 'order lookup: an order this run committed but never sent is ended as not sent';
const LINE_FOUND = 'order lookup: an order whose outcome was unknown is on Kalshi';
const LINE_ABSENT = 'order lookup: an order whose outcome was unknown is not on Kalshi';
const LINE_HANDLER_FAILED = 'order lookup: an order could not be settled; it is looked up again';

/** Why a key stays after a pass, in the order the unsettled line lists them. */
const REASON_ORDER = ['held', 'store', 'sending', 'clock-unknown', 'timestamp-failed', 'behind', 'read-failed', 'skipped', 'too-many-pages', 'ambiguous', 'handler'] as const;
type Reason = (typeof REASON_ORDER)[number];

/**
 * An order the lookup settles: improvedbroccoli's own, on any account (0 to 63: an unknown outcome is settled where the order was sent, even after the
 * trading account changed), with no Kalshi order ID, committed or of unknown outcome. An order with any other subaccount is not looked up.
 */
function isCandidate(order: CommittedOrder): boolean {
  return (
    order.source === 'improvedbroccoli' &&
    isAccount(order.subaccount) &&
    (order.orderId === undefined || order.orderId === '') &&
    (order.state === 'unknown' || order.state === 'committed')
  );
}

export function createOrderLookup(o: OrderLookupOptions): OrderLookup {
  const keys = new Set<string>();
  const handedAt = new Map<string, number>(); // key -> the PC's time its last handler failed
  const now = (): number => {
    try {
      return (o.now ?? Date.now)();
    } catch {
      return Date.now();
    }
  };
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number): unknown => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  });
  const clearTimer = o.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let stopped = false;
  let timer: unknown;
  let timerArmed = false;
  let timerDueAt = 0;
  let rescan = false; // the open orders could not be read: the next timer reads them again
  let current: Promise<void> | undefined; // the pass under way (and any due after it)
  let again = false; // another pass is due when the current one ends
  let lastSaid: number | undefined;

  const say = (line: string): void => {
    if (stopped) return;
    try {
      o.log(line);
    } catch {
      // a log that throws is not the lookup's concern
    }
  };

  const arm = (ms: number): void => {
    if (stopped) return;
    const dueAt = now() + ms;
    if (timerArmed) {
      if (timerDueAt <= dueAt) return; // one armed sooner stays
      try {
        clearTimer(timer);
      } catch {
        // the old timer is dropped either way
      }
      timerArmed = false;
    }
    timerDueAt = dueAt;
    timerArmed = true;
    try {
      timer = setTimer(() => {
        timerArmed = false;
        timer = undefined;
        if (stopped) return;
        if (rescan) void scan(true);
        else void runPass();
      }, ms);
    } catch {
      timerArmed = false;
    }
  };

  /** Drops a key silently. */
  const drop = (key: string): void => {
    keys.delete(key);
    handedAt.delete(key);
  };

  /** True when the tracker holds the order, or the check throws (the key is kept either way). */
  const heldNow = (key: string): boolean => {
    try {
      return o.holds(key);
    } catch {
      return true;
    }
  };

  /**
   * Re-checks the order right before a handler, then calls it. The key leaves the set before the handler runs and is put back (at the end)
   * if the handler throws or rejects, so an `afterUnknown(key)` from inside the handler survives its return. A reason when the key stays.
   */
  const hand = async (key: string, used: CommittedOrder, kind: 'found' | 'absent' | 'never-sent', found: KalshiOrder | undefined): Promise<Reason | undefined> => {
    if (stopped) return undefined;
    if (heldNow(key)) return 'held';
    let fresh: CommittedOrder | undefined;
    try {
      fresh = await o.ledger.getOrder(key);
    } catch {
      return 'store';
    }
    if (stopped) return undefined;
    if (fresh === undefined || !isCandidate(fresh)) {
      drop(key); // settled meanwhile
      return undefined;
    }
    // Changed meanwhile: looked up again next pass. A never-sent order must still be `committed` (its time may move with a repeated commit).
    if (fresh.state !== used.state) return undefined;
    if (kind !== 'never-sent' && fresh.stateAtMs !== used.stateAtMs) return undefined;
    // The tracker may have taken a step for it during the re-read: asked again here, with nothing awaited between this and the handler's call.
    if (heldNow(key)) return 'held';
    const row = fresh;
    keys.delete(key);
    try {
      if (kind === 'found') {
        if (found === undefined) throw new Error('no order found');
        await o.onFound(row, found);
      } else if (kind === 'absent') await o.onAbsent(row);
      else if (kind === 'never-sent') await o.onNeverSent(row);
    } catch {
      keys.add(key);
      handedAt.set(key, now());
      say(LINE_HANDLER_FAILED);
      return 'handler';
    }
    handedAt.delete(key);
    say(kind === 'found' ? LINE_FOUND : kind === 'absent' ? LINE_ABSENT : LINE_NEVER_SENT);
    return undefined;
  };

  /** Settles one key. A reason when it stays for a later pass; undefined when it is dropped, handed, changed meanwhile or the lookup stopped. */
  const settle = async (key: string): Promise<Reason | undefined> => {
    if (heldNow(key)) return 'held';
    let order: CommittedOrder | undefined;
    try {
      order = await o.ledger.getOrder(key);
    } catch {
      return 'store';
    }
    if (stopped) return undefined;
    if (order === undefined || !isCandidate(order)) {
      drop(key); // settled meanwhile
      return undefined;
    }

    if (order.state === 'committed') {
      let ours: boolean;
      try {
        ours = o.committedThisRun(key);
      } catch {
        return 'sending';
      }
      if (ours) {
        let gone: boolean;
        try {
          gone = o.abandoned(key);
        } catch {
          return 'sending';
        }
        if (gone) return await hand(key, order, 'never-sent', undefined);
        // Its send is about to begin or under way, unless the gateway says the send returned (whatever its outcome): then the store's
        // `committed` is all there is, and the order is looked up on Kalshi as any other (a step the tracker dropped would otherwise
        // leave it `sending` all run). A throw, or no `sendFinished`, counts as not finished.
        let finished = false;
        try {
          finished = o.sendFinished?.(key) === true;
        } catch {
          finished = false;
        }
        if (!finished) return 'sending';
      }
    }

    // The moment Kalshi's data must have caught up with: at least the later of the last handler failure and the gateway's time of the
    // order's latest unknown outcome (`notBefore`, which a resend moves without a new store row). Each counts only when a finite number.
    let notBeforeMs = handedAt.get(key);
    try {
      const gateway = o.notBefore?.(key);
      if (typeof gateway === 'number' && Number.isFinite(gateway) && (notBeforeMs === undefined || !Number.isFinite(notBeforeMs) || gateway > notBeforeMs)) {
        notBeforeMs = gateway;
      }
    } catch {
      return 'held';
    }

    const verdict = await lookUpOnKalshi(o, order, notBeforeMs);
    if (stopped) return undefined;
    if (verdict.kind === 'found') return await hand(key, order, 'found', verdict.order);
    if (verdict.kind === 'absent') return await hand(key, order, 'absent', undefined);
    return verdict.reason;
  };

  const pass = async (): Promise<void> => {
    const why = new Map<string, Reason>(); // the last reason each key stayed for
    for (const key of [...keys]) {
      if (stopped) return;
      let reason: Reason | undefined;
      try {
        reason = await settle(key);
      } catch {
        reason = undefined; // the key stays (no throw drops it)
      }
      if (stopped) return;
      if (reason !== undefined) why.set(key, reason);
    }
    if (stopped || keys.size === 0) return;
    arm(LOOKUP_EVERY_MS);
    const t = now();
    if (lastSaid === undefined || t - lastSaid >= UNSETTLED_LINE_EVERY_MS) {
      lastSaid = t;
      const counts = new Map<Reason, number>();
      for (const [key, reason] of why) {
        if (keys.has(key)) counts.set(reason, (counts.get(reason) ?? 0) + 1);
      }
      const parts: string[] = [];
      for (const reason of REASON_ORDER) {
        const n = counts.get(reason);
        if (n !== undefined && n > 0) parts.push(`${reason} ${n}`);
      }
      const because = parts.length > 0 ? ` (${parts.join(', ')})` : '';
      say(`order lookup: ${keys.size} order(s) not settled yet${because}; looked up again in 10 s`);
    }
  };

  /** Runs a pass, one at a time: asked while one is under way, it runs after it. Resolves when no pass is under way or due. */
  const runPass = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (current !== undefined) {
      again = true;
      return current;
    }
    const run = (async (): Promise<void> => {
      try {
        do {
          again = false;
          try {
            await pass();
          } catch {
            // a pass that fails is tried again by its timer
          }
        } while (again && !stopped);
      } finally {
        current = undefined;
      }
    })();
    current = run;
    return run;
  };

  /** Takes up the open orders, then runs a pass. `passAnyway` (the timer's rescan): the pass runs for the keys held even if the read failed. */
  const scan = async (passAnyway = false): Promise<void> => {
    if (stopped) return;
    try {
      const open = await o.ledger.openOrders();
      if (stopped) return;
      const found: string[] = [];
      for (const order of open) {
        if (isCandidate(order)) found.push(order.orderKey);
      }
      rescan = false;
      for (const key of found) keys.add(key);
    } catch {
      if (stopped) return;
      rescan = true;
      say(LINE_UNREADABLE);
      arm(LOOKUP_EVERY_MS);
      if (passAnyway) await runPass();
      return;
    }
    await runPass();
  };

  return {
    afterUnknown(orderKey: string): void {
      try {
        if (stopped) return;
        keys.add(orderKey);
        arm(LOOKUP_AFTER_UNKNOWN_MS);
      } catch {
        // never throws
      }
    },
    async scanOpen(): Promise<void> {
      try {
        await scan();
      } catch {
        // never rejects
      }
    },
    pending(): number {
      return keys.size;
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      if (timerArmed) {
        try {
          clearTimer(timer);
        } catch {
          // stopped either way
        }
      }
      timerArmed = false;
      timer = undefined;
    },
  };
}
