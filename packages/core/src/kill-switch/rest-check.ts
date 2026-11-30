/**
 * The re-arm's "only once nothing rests" (GUARDED: the kill switch; step 8b-ii, KaDesk's decisions 30 point 4, 32 point 3 and 33; docs/stopping.md, "As built
 * (step 8b-ii)"). Main asks it after the owner's confirmation and before it resets the order groups; the core answers from Kalshi's own list.
 *
 * - **What rests** is what Kalshi lists as resting now: `GET /portfolio/orders?status=resting`, every subaccount (left out, Kalshi lists them all),
 *   every page, read fresh at each check. Kalshi's docs say a resting order is always in that list (verified on docs.kalshi.com, 2026-11-18). Whether
 *   leaving out `exchange_index` covers every shard isn't stated (unverified, 2026-11-18). An order the list carries with another status doesn't rest.
 * - **improvedbroccoli's own** (KaDesk's decision 30 point 4): a listed order that carries one of the order groups main holds (the request's), or that is one of the
 *   store's open orders placed by improvedbroccoli (source `improvedbroccoli`), matched by its client order ID (the store's key) or its Kalshi order ID. Every order of
 *   improvedbroccoli's that can rest carries its group (an immediate close is immediate-or-cancel and never rests), so the group alone finds them; the store's
 *   orders are the second way. Orders placed elsewhere never count, and an order the store holds as open but Kalshi doesn't list as resting doesn't
 *   hold the re-arm back, an order whose outcome is unknown included (KaDesk's decision 33 point 1).
 * - **The check can't be made** (KaDesk's decision 32 point 3), and the answer is `unchecked`, when: the store isn't ready or its open orders can't be read;
 *   a page fails, holds an order that can't be read (it could be improvedbroccoli's), repeats a cursor, or the pages pass `maxPages`; the request's groups
 *   aren't a list of group IDs; the order client or the store isn't there; or the check takes longer than `deadlineMs` (20 s; main waits 30 s).
 * - **A simulated run** answers `none` (KaDesk's decision 33 point 3): its order client sends nothing, so no order of improvedbroccoli's can rest there.
 * - **The first page that shows one of improvedbroccoli's orders resting ends the check** as `rests` (the count is of the pages read so far), so a later page
 *   that fails can't turn a known `rests` into `unchecked`.
 *
 * The store is read before Kalshi's list, so an order the store held as open when the check began is matched against the list read after it.
 * An order placed outside improvedbroccoli (another app, another group) is outside it: the store never holds it and its group isn't main's. A read the deadline has given up on goes on inside the order client (its retries; it takes no signal), and
 * its answer is dropped: it only reads, and the order client bounds it. Lines are fixed phrases; the only number is a count. Never throws.
 */
import type { RestCheckOutcome } from '@improvedbroccoli/protocol';
import type { KalshiOrder, OrderClient, OrdersRead } from '../kalshi/orders';
import type { CommittedOrder } from '../ledger/types';

/** What the check reads of the ledger service. */
export interface RestCheckLedger {
  isReady(): boolean;
  openOrders(): Promise<CommittedOrder[]>;
}

export interface RestCheckOptions {
  /** True in a simulated run: the answer is `none` without a read. */
  synthetic: boolean;
  /** The order client (only its list), or undefined when the core has none. */
  orders: Pick<OrderClient, 'getOrders'> | undefined;
  /** The ledger service, or undefined when the core has none. */
  ledger: RestCheckLedger | undefined;
  /** The order groups main holds, as the request carried them (checked here). */
  groups: unknown;
  log: (line: string) => void;
  /** Pages of up to 1,000 orders read at most (default 20). */
  maxPages?: number;
  /** The check's own deadline (default 20 s), within main's wait of 30 s. */
  deadlineMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export const REST_CHECK_MAX_PAGES = 20;
export const REST_CHECK_PAGE_LIMIT = 1000;
export const REST_CHECK_DEADLINE_MS = 20_000;
/** A group ID as the order client checks one. */
const GROUP_ID = /^[A-Za-z0-9_-]{1,200}$/;
/** The most groups a request may carry (main holds one or two). */
const MAX_GROUPS = 100;

const PREFIX = 're-arm check: ';
const NONE = `${PREFIX}none of improvedbroccoli's orders rests on Kalshi`;
const SIMULATED = `${PREFIX}a simulated run sends no order, so none of improvedbroccoli's orders rests`;
const unchecked = (why: string): string => `${PREFIX}could not be made (${why})`;

/** The groups of a request: a list of group IDs, else undefined (fail closed). */
function groupsOf(v: unknown): Set<string> | undefined {
  if (!Array.isArray(v) || v.length > MAX_GROUPS) return undefined;
  const out = new Set<string>();
  for (const g of v as unknown[]) {
    if (typeof g !== 'string' || !GROUP_ID.test(g)) return undefined;
    out.add(g);
  }
  return out;
}

/** Answers one re-arm check. Never rejects. */
export async function checkNothingRests(o: RestCheckOptions): Promise<RestCheckOutcome> {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; the answer stands
    }
  };
  if (o.synthetic === true) {
    log(SIMULATED);
    return 'none';
  }
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));

  let timer: unknown;
  let hasTimer = false;
  let late = false;
  const deadline = new Promise<RestCheckOutcome>((resolve) => {
    try {
      timer = setTimer(() => {
        late = true;
        log(unchecked('it took too long'));
        resolve('unchecked');
      }, o.deadlineMs ?? REST_CHECK_DEADLINE_MS);
      hasTimer = true;
    } catch {
      // without a deadline main's own wait still bounds the re-arm
    }
  });
  try {
    return await Promise.race([deadline, run(o, log, () => late)]);
  } finally {
    if (hasTimer) {
      try {
        clearTimer(timer);
      } catch {
        // a deadline that fires later finds the answer given
      }
    }
  }
}

/** The check itself. Once `late()`, its lines stop: the deadline has answered. */
async function run(o: RestCheckOptions, log: (line: string) => void, late: () => boolean): Promise<RestCheckOutcome> {
  const fail = (why: string): RestCheckOutcome => {
    if (!late()) log(unchecked(why));
    return 'unchecked';
  };
  try {
    const groups = groupsOf(o.groups);
    if (groups === undefined) return fail("main's order groups could not be read");
    const orders = o.orders;
    const ledger = o.ledger;
    if (orders === undefined) return fail('the order client is not available');
    if (ledger === undefined || ledger.isReady() !== true) return fail('the store is not ready');

    // The store first: its open orders of improvedbroccoli's, by key and by Kalshi order ID.
    let open: CommittedOrder[];
    try {
      open = await ledger.openOrders();
    } catch {
      return fail("the store's open orders could not be read");
    }
    if (!Array.isArray(open)) return fail("the store's open orders could not be read");
    const keys = new Set<string>();
    const ids = new Set<string>();
    for (const held of open) {
      if (held.source !== 'improvedbroccoli') continue;
      keys.add(held.orderKey);
      if (held.orderId !== undefined) ids.add(held.orderId);
    }

    // Then Kalshi's resting orders, every page.
    const isImprovedbroccolis = (order: KalshiOrder): boolean =>
      (order.orderGroupId !== undefined && groups.has(order.orderGroupId)) || keys.has(order.clientOrderId) || ids.has(order.orderId);
    const resting = new Set<string>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    const maxPages = o.maxPages ?? REST_CHECK_MAX_PAGES;
    for (let page = 0; ; page++) {
      if (page >= maxPages) return fail('Kalshi lists more resting orders than improvedbroccoli reads');
      let read: OrdersRead;
      try {
        read = await orders.getOrders({ status: 'resting', cursor, limit: REST_CHECK_PAGE_LIMIT });
      } catch {
        return fail("Kalshi's resting orders could not be read");
      }
      if (late()) return 'unchecked';
      if (read.kind !== 'ok') return fail("Kalshi's resting orders could not be read");
      if (read.skipped > 0) return fail('an order Kalshi lists could not be read');
      for (const order of read.orders) if (order.status === 'resting' && isImprovedbroccolis(order)) resting.add(order.orderId);
      if (resting.size > 0) break; // one is enough to refuse: a later page can't change that
      if (read.cursor === '') break;
      if (seen.has(read.cursor)) return fail("Kalshi's list repeated a page");
      seen.add(read.cursor);
      cursor = read.cursor;
    }
    if (late()) return 'unchecked';
    if (resting.size > 0) {
      log(`${PREFIX}${resting.size} of improvedbroccoli's orders rest on Kalshi`);
      return 'rests';
    }
    log(NONE);
    return 'none';
  } catch {
    return fail('it failed');
  }
}
