/**
 * The perps start-up (GUARDED: the money path; the perps phase's step 5d-3; decisions 39, 40 and 44; docs/perps-gateway.md, "5d-3: the
 * start and the margin group", "At start"). It cancels the app's resting perps entries left from an earlier run: the resting orders in
 * both perps markets that carry a margin order group of the app's (44's 78a: the app's own perps orders are those carrying it). Until it is
 * done, the entry part refuses entries (`starting`). Like the gateway it does no I/O of its own: step 5e wires it, and calls `run` once
 * the group is known and the trading key is held.
 *
 * - **In the app's perps subaccount** (decisions 49 and 50, the owner's 122a): each round asks `subaccount()`, the numbered perps
 *   subaccount (1 to 63) the app's perps trade in, and every read and cancel names it. With none (anything but 1 to 63), nothing is read
 *   or cancelled and the round isn't done, as with no group. Its groups stay as they are: an order in the app's subaccount carrying either
 *   is the app's.
 * - **A round** asks the app's groups (`groupIds()`) once: init's held margin group and the keeper's current one, which differ when the
 *   keeper replaced a group Kalshi no longer has (the old group's resting orders, if any, are still the app's: 78a). An ID that is empty
 *   or not text is no group; one usable ID is enough. With none (an empty list, not a list, or a look that throws) nothing is read or
 *   cancelled and the round isn't done. Then, in each of `PERPS_MARKETS`, it reads every page of the resting orders in the app's
 *   subaccount (`getOrders`, by cursor, `PAGE_LIMIT` a page, up to `MAX_PAGES` pages), and cancels each of the app's found (priority
 *   `cancel`, naming the subaccount), one after another, each once (an order a page repeats is one).
 * - **The app's** are the orders in the app's subaccount whose `orderGroupId` is any of the round's groups. A hand-placed order (no
 *   group, or one not the app's) is never cancelled (decision 39): Kalshi holds the group on each order, so one is never taken for the
 *   app's.
 * - **A read that isn't whole** makes the round not done: a failed read, one that throws or isn't a page, a page with `skipped > 0` (a
 *   missing order proves nothing), a cursor that repeats, a cursor still given after `MAX_PAGES` pages, or an order of the app's with no
 *   order ID. The app's orders it did find are still cancelled.
 * - **A cancel** counts as gone only when Kalshi answers `canceled`. A `not-found` proves nothing alone (the order client's rule: Kalshi's
 *   reads lag its writes), so it leaves the round not done, and the next round's read decides: an order gone is no longer listed. Anything
 *   else (refused, unknown, a throw) leaves the round not done too.
 * - **Done:** a round that read every page whole and found none of the app's, or cancelled all it found. `done()` turns true then, with
 *   one line, and nothing more runs. Otherwise another round follows, `ROUND_GAP_FIRST_MS` after the first, the gap doubling to
 *   `ROUND_GAP_MAX_MS`.
 * - **`stop()`** ends it: no read, cancel, timer, line or `done()` turning true after it (it is looked at before each read and each cancel,
 *   and after each answer).
 * - **Lines** are fixed phrases: never an order ID, a group, a price or a count. Nothing here throws.
 */
import type { MarginCancelOutcome, MarginOrderClient, MarginOrdersRead } from '../kalshi/orders-margin';
import { PERPS_MARKETS } from './limits';

/** The gap before the second round; it doubles each round after, up to `ROUND_GAP_MAX_MS`. */
export const ROUND_GAP_FIRST_MS = 1_000;
export const ROUND_GAP_MAX_MS = 30_000;
/** How many pages of one market's resting orders a round reads at most. */
export const MAX_PAGES = 20;
/** Each page's size: the order client's largest for the margin orders' list (Kalshi's is 10,000). */
const PAGE_LIMIT = 1000;

export interface PerpsStartUpOptions {
  orders: Pick<MarginOrderClient, 'getOrders' | 'cancel'>;
  /**
   * The app's margin groups, asked at each round: init's held margin group and the keeper's current one (step 5e). An entry undefined,
   * empty or not text is none; an order in any of the others is the app's.
   */
  groupIds: () => readonly (string | undefined)[];
  /** The app's perps subaccount (1 to 63; decision 50's 122a), asked at each round. Anything else is none: the round isn't done. */
  subaccount: () => number | undefined;
  log: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface PerpsStartUp {
  /** Begins the start-up cancel, once (later calls do nothing). Step 5e calls it once the group is known and the trading key is held. */
  run(): void;
  /** Whether it is done: every resting order of the app's in both perps markets cancelled or found gone. The entry part refuses entries until then. */
  done(): boolean;
  stop(): void;
}

/** A numbered perps subaccount: Kalshi numbers them 1 to 63 (0 is the primary). */
const isSubaccount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 63;

/** What a round came to; `stopped` when `stop()` came during it (nothing more is done). */
type RoundEnd = 'done' | 'not-done' | 'stopped';

export function createPerpsStartUp(o: PerpsStartUpOptions): PerpsStartUp {
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written harms nothing
    }
  };

  let ran = false;
  let finished = false;
  let stopped = false;
  let timer: unknown;
  let hasTimer = false;
  let gap = ROUND_GAP_FIRST_MS;

  /** The app's usable group IDs now; empty when there are none (a look that throws, or an answer that isn't a list, gives none). */
  const groupsNow = (): Set<string> => {
    const groups = new Set<string>();
    try {
      const ids: unknown = o.groupIds();
      if (!Array.isArray(ids)) return groups;
      for (const g of ids as unknown[]) if (typeof g === 'string' && g.length > 0) groups.add(g);
    } catch {
      groups.clear();
    }
    return groups;
  };

  /** One market's resting orders, every page: the app's go into `mine`. Whether the read was whole, or 'stopped'. */
  const readMarket = async (ticker: string, subaccount: number, groups: ReadonlySet<string>, mine: Set<string>): Promise<boolean | 'stopped'> => {
    const cursors = new Set<string>();
    let cursor = '';
    let whole = true;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (stopped) return 'stopped';
      let read: MarginOrdersRead | undefined;
      try {
        read = await o.orders.getOrders({ ticker, status: 'resting', limit: PAGE_LIMIT, ...(cursor === '' ? {} : { cursor }), subaccount });
      } catch {
        read = undefined;
      }
      if (stopped) return 'stopped';
      if (typeof read !== 'object' || read === null || read.kind !== 'ok' || !Array.isArray(read.orders) || typeof read.cursor !== 'string') {
        log('perps start-up: a read of the resting orders failed');
        return false;
      }
      if (read.skipped !== 0) {
        log('perps start-up: a page of the resting orders had an order it could not read');
        whole = false;
      }
      for (const x of read.orders as unknown[]) {
        if (typeof x !== 'object' || x === null) continue;
        const groupOf = (x as { orderGroupId?: unknown }).orderGroupId;
        if (typeof groupOf !== 'string' || !groups.has(groupOf)) continue;
        const orderId = (x as { orderId?: unknown }).orderId;
        if (typeof orderId === 'string' && orderId.length > 0) mine.add(orderId);
        else {
          log("perps start-up: an order of the app's had no order ID");
          whole = false;
        }
      }
      if (read.cursor === '') return whole;
      if (cursors.has(read.cursor)) {
        log('perps start-up: a cursor of the resting orders repeated');
        return false;
      }
      cursors.add(read.cursor);
      cursor = read.cursor;
    }
    log('perps start-up: the resting orders had more pages than a round reads');
    return false;
  };

  const round = async (): Promise<RoundEnd> => {
    const subaccount = o.subaccount();
    if (!isSubaccount(subaccount)) {
      log('perps start-up: no perps subaccount yet');
      return 'not-done';
    }
    const groups = groupsNow();
    if (groups.size === 0) {
      log('perps start-up: no margin group yet');
      return 'not-done';
    }
    const mine = new Set<string>();
    let whole = true;
    for (const ticker of PERPS_MARKETS) {
      const read = await readMarket(ticker, subaccount, groups, mine);
      if (read === 'stopped') return 'stopped';
      if (!read) whole = false;
    }
    let gone = true;
    for (const orderId of mine) {
      if (stopped) return 'stopped';
      let outcome: MarginCancelOutcome | undefined;
      try {
        outcome = await o.orders.cancel(orderId, { priority: 'cancel', subaccount });
      } catch {
        outcome = undefined;
      }
      if (stopped) return 'stopped';
      const kind = typeof outcome === 'object' && outcome !== null ? outcome.kind : undefined;
      if (kind === 'canceled') log("perps start-up: a resting order of the app's was cancelled");
      else if (kind === 'not-found') {
        log("perps start-up: a cancel found no order of the app's; the next round's read decides");
        gone = false;
      } else {
        log("perps start-up: a cancel of a resting order of the app's did not confirm");
        gone = false;
      }
    }
    return whole && gone ? 'done' : 'not-done';
  };

  const after = (end: RoundEnd): void => {
    if (stopped || end === 'stopped') return;
    if (end === 'done') {
      finished = true;
      log("perps start-up: done; no resting order of the app's is left");
      return;
    }
    const wait = gap;
    gap = Math.min(gap * 2, ROUND_GAP_MAX_MS);
    log('perps start-up: not done; another round follows');
    try {
      timer = setTimer(go, wait);
      hasTimer = true;
    } catch {
      log('perps start-up: the next round could not be timed');
    }
  };

  function go(): void {
    hasTimer = false;
    if (stopped || finished) return;
    void round().then(after, () => after('not-done'));
  }

  return {
    run() {
      if (ran || stopped) return;
      ran = true;
      go();
    },
    done: () => finished,
    stop() {
      stopped = true;
      if (!hasTimer) return;
      hasTimer = false;
      try {
        clearTimer(timer);
      } catch {
        // the timer's round finds the start-up stopped and does nothing
      }
    },
  };
}
