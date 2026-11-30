/**
 * The cash a shard has free to trade with: `available(s) = cash(s) - holds(s) - inFlight - pendingOut(s)` (docs/stopping.md's funding section;
 * design 4.2 and 16, T3). Money path, guarded. Everything is micro-dollars as safe integers; every figure that can't be read is "unreadable",
 * never zero, and a read never throws.
 *
 * - **cash(s)** is Kalshi's per-shard primary-account balance (`deps.balance`); a rejection, a timeout (20 s) or a value that isn't a
 *   non-negative safe integer is unreadable.
 * - **holds(s)** are the collateral of the resting orders of Kalshi's list whose `exchangeIndex` is `s`, at their largest cost
 *   (`maxOrderCost`) plus their largest fee (`maxOrderFee` at the market's `largestSince(now)`), on their own shard only. A resting order with
 *   no `exchangeIndex`, an unknown fee, a bound that can't be computed or an unreadable list makes every shard unreadable, since the order
 *   could be on any.
 * - **inFlight** is improvedbroccoli's open orders (open in the store, not ended, not in Kalshi's list) at `countedCost + countedFee` on EVERY shard
 *   (their shard isn't known here: the safe side). An order is "in Kalshi's list" when its key is a listed `clientOrderId`, its `orderId` is a
 *   listed order's, or its key is `kalshi:<orderId>` of a listed order.
 * - **pendingOut(s)** is the cash of moves sent out of the shard that its balance may not yet show (`deps.pendingOutMicro`).
 * - **What is cached** is only what Kalshi says: each shard's balance, and ONE snapshot of the resting list with its fee holds, shared by all
 *   shards. A cached part is reused only while younger than `VIEW_MAX_AGE_MS` and read at or after the latest fill plus `FILL_MARGIN_MS` (the
 *   gateway's); an unknown last fill (a throw) reads again. **`openOrders()` and `pendingOutMicro(s)` are read on every call** (local reads),
 *   so an order committed, or a move sent, after the cached read is always counted. `fresh: true` always reads Kalshi again, and joins no read
 *   that began before it. Other asks share the read in flight (an 'orders' ask never joins a 'background' one). A read waits out the margin
 *   after a fill before it starts, so the balance and the list can't straddle Kalshi's update. `invalidate` drops views, and a read in flight
 *   at the time is not kept; a read is stored only if it began no earlier than the stored one.
 * - **Fees** are cached per ticker for `FEE_CACHE_MS` across reads, and looked up at most `FEE_PARALLEL` at a time.
 * - **Priority:** `background: true` reads at 'background' priority (the floor's and the funding line's reads), else 'orders'.
 *
 * Log lines are fixed phrases: never an amount, a shard or an ID.
 */
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import type { MarketFee } from '../ledger/order-fee';
import type { CommittedOrder } from '../ledger/types';
import type { KalshiOrder } from '../kalshi/orders';
import { FILL_MARGIN_MS } from '../gateway/gateway';

/** A cached part is reused only while younger than this. */
export const VIEW_MAX_AGE_MS = 30_000;
/** One read (a balance, or the resting list with its fees; or a local read) answers within this long, or the shard is unreadable. */
export const CASH_READ_TIMEOUT_MS = 20_000;
/** A market's fee, once read, is reused for this long. */
export const FEE_CACHE_MS = 60_000;
/** At most this many fee lookups run at once. */
export const FEE_PARALLEL = 4;

export type CashRead =
  | { kind: 'ok'; cashMicro: number; holdsMicro: number; availableMicro: number; readAtMs: number }
  | { kind: 'unreadable' };

/** Who is asking Kalshi: the order path ('orders') or the floor and the funding line ('background'). */
export type ReadPriority = 'orders' | 'background';

export interface ShardCashDeps {
  /** Kalshi's per-shard primary-account cash (the REST client's `shardBalance(auth, s, priority).balance`, read key); rejects when it can't be read. */
  balance(shard: number, priority: ReadPriority): Promise<number>;
  /** Every resting order of the primary account, all pages (the gateway's `restingOrders(undefined, 0)` rule); undefined when not read whole. */
  restingOrders(priority: ReadPriority): Promise<KalshiOrder[] | undefined>;
  /** improvedbroccoli's open orders from the store (the gateway ledger's `openOrders()`); rejects when unreadable. Read on every call. */
  openOrders(): Promise<CommittedOrder[]>;
  /** The market's fee (the gateway's `feeOf`); undefined when unknown. */
  feeOf(ticker: string, priority: ReadPriority): Promise<MarketFee | undefined>;
  /**
   * The cash of moves sent out of the shard that its balance may not yet show (the funding store's `pendingOutMicro(shard, now)`, bound to the
   * clock by the wiring). Read on every call; a rejection or a value that isn't a non-negative safe integer makes the shard unreadable.
   */
  pendingOutMicro(shard: number): Promise<number>;
  /** The time of the latest fill the private feed delivered (the gateway's `lastFillMs`); undefined before any; a throw is "unknown". */
  lastFillMs(): number | undefined;
  now(): number;
  log(line: string): void;
}

export interface ShardCash {
  /**
   * available(s) = cash(s) - holds(s) - inFlight - pendingOut(s). Kalshi's parts are cached (see the file's header); the store's are read on
   * every call. `fresh: true` always reads Kalshi again; `background: true` reads at 'background' priority. Reads time out at 20 s (unreadable).
   * Concurrent asks share the read in flight. `holdsMicro` of an ok read is everything taken off the cash (holds, in-flight orders and
   * pending moves out), so `availableMicro = cashMicro - holdsMicro`; `readAtMs` is the start of the older of the two Kalshi reads.
   */
  available(shard: number, opts?: { fresh?: boolean; background?: boolean }): Promise<CashRead>;
  /** Drops the cached view of one shard's balance, or of everything (the resting snapshot too). */
  invalidate(shard?: number): void;
}

const UNREADABLE: CashRead = { kind: 'unreadable' };
const ENDED = new Set<string>(['refused', 'canceled', 'executed']);

class Unreadable extends Error {}
const fail = (): never => {
  throw new Unreadable();
};

/** Runs the promise against a deadline; the timer is always cleared. A timeout rejects as unreadable. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Unreadable()), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

interface BalanceView {
  cashMicro: number;
  readAtMs: number;
}
/** One read of Kalshi's resting list: every shard's holds, and what identifies the listed orders. */
interface RestingView {
  holdsByShard: Map<number, number>;
  clientIds: Set<string>;
  orderIds: Set<string>;
  readAtMs: number;
}

export function createShardCash(deps: ShardCashDeps): ShardCash {
  /** One cached, shareable read of something Kalshi says. */
  function createCache<T extends { readAtMs: number }>(load: (priority: ReadPriority) => Promise<T>) {
    interface Pending {
      promise: Promise<T>;
      gen: number;
      priority: ReadPriority;
    }
    let view: T | undefined;
    let pending: Pending | undefined;
    /** Bumped by `invalidate`: a read begun under an older number is not kept. */
    let gen = 0;

    function usable(v: T): boolean {
      const now = deps.now();
      if (!(now >= v.readAtMs) || now - v.readAtMs >= VIEW_MAX_AGE_MS) return false;
      let last: number | undefined;
      try {
        last = deps.lastFillMs();
      } catch {
        return false; // the last fill is unknown: read again
      }
      if (last === undefined) return true;
      return Number.isFinite(last) && v.readAtMs >= last + FILL_MARGIN_MS;
    }

    function start(priority: ReadPriority): Promise<T> {
      const g = gen;
      const entry: Pending = {
        gen: g,
        priority,
        promise: load(priority).then(
          (v) => {
            if (pending === entry) pending = undefined;
            // Kept only if the read wasn't invalidated and began no earlier than the stored one (a slow older read never replaces a newer).
            if (gen === g && (view === undefined || v.readAtMs >= view.readAtMs)) view = v;
            return v;
          },
          (e: unknown) => {
            if (pending === entry) pending = undefined;
            throw e;
          },
        ),
      };
      pending = entry;
      return entry.promise;
    }

    return {
      get(priority: ReadPriority, fresh: boolean): Promise<T> {
        if (fresh) return start(priority);
        if (view !== undefined && usable(view)) return Promise.resolve(view);
        // A 'background' read in flight is never joined by an 'orders' ask: the order path doesn't wait behind the background's place in line.
        if (pending !== undefined && pending.gen === gen && (priority === 'background' || pending.priority === 'orders')) return pending.promise;
        return start(priority);
      },
      invalidate(): void {
        gen += 1;
        view = undefined;
        pending = undefined;
      },
    };
  }
  type Cache<T extends { readAtMs: number }> = ReturnType<typeof createCache<T>>;

  /** After a fill, Kalshi's balance and list may lag: a read starts once the margin has passed. Returns the read's start time. */
  async function startTime(): Promise<number> {
    let last: number | undefined;
    try {
      last = deps.lastFillMs();
    } catch {
      last = undefined;
    }
    if (last !== undefined && Number.isFinite(last)) {
      const wait = last + FILL_MARGIN_MS - deps.now();
      if (wait > 0) await new Promise<void>((r) => setTimeout(r, Math.min(wait, FILL_MARGIN_MS)));
    }
    return deps.now();
  }

  // Fees: cached per ticker, looked up at most FEE_PARALLEL at a time across all reads.
  const feeCache = new Map<string, { atMs: number; promise: Promise<MarketFee | undefined> }>();
  let feeActive = 0;
  const feeWaiters: Array<() => void> = [];
  async function withFeeSlot<T>(f: () => Promise<T>): Promise<T> {
    if (feeActive < FEE_PARALLEL) feeActive += 1;
    else await new Promise<void>((r) => feeWaiters.push(r)); // the slot is handed over
    try {
      return await f();
    } finally {
      const next = feeWaiters.shift();
      if (next !== undefined) next();
      else feeActive -= 1;
    }
  }
  function feeFor(ticker: string, priority: ReadPriority): Promise<MarketFee | undefined> {
    const now = deps.now();
    const hit = feeCache.get(ticker);
    if (hit !== undefined && now >= hit.atMs && now - hit.atMs < FEE_CACHE_MS) return hit.promise;
    const entry = { atMs: now, promise: withFeeSlot(() => within(deps.feeOf(ticker, priority), CASH_READ_TIMEOUT_MS)) };
    feeCache.set(ticker, entry);
    // Only a known fee is kept: a rejection or an unknown fee is asked again by the next read.
    const drop = (): void => {
      if (feeCache.get(ticker) === entry) feeCache.delete(ticker);
    };
    entry.promise.then((f) => (f === undefined ? drop() : undefined), drop);
    return entry.promise;
  }

  /** Kalshi's resting list and the holds of its orders, per shard; throws when any figure can't be known. */
  async function readResting(priority: ReadPriority): Promise<RestingView> {
    const startMs = await startTime();
    const body = async (): Promise<RestingView> => {
      const list = await deps.restingOrders(priority);
      if (list === undefined || !Array.isArray(list)) return fail();
      const clientIds = new Set<string>();
      const orderIds = new Set<string>();
      const holders: KalshiOrder[] = [];
      for (const o of list) {
        if (o.clientOrderId !== '') clientIds.add(o.clientOrderId);
        if (o.orderId !== '') orderIds.add(o.orderId);
        if (o.status !== 'resting' || o.remainingCount === 0) continue; // holds nothing
        // Every resting order must be placed on a shard, or it could be on any: no guess.
        if (o.exchangeIndex === undefined) return fail();
        holders.push(o);
      }
      const fees = new Map<string, MarketFee>();
      await Promise.all(
        [...new Set(holders.map((o) => o.ticker))].map(async (t) => {
          const f = await feeFor(t, priority);
          if (f === undefined) return fail();
          fees.set(t, f);
        }),
      );
      const holdsByShard = new Map<number, number>();
      for (const o of holders) {
        let cost: number;
        let feeMax: number | undefined;
        try {
          const multiplier = fees.get(o.ticker)!.largestSince(startMs);
          if (multiplier === undefined) return fail();
          cost = maxOrderCost(o.bookSide, o.yesPrice, o.remainingCount);
          feeMax = maxOrderFee(multiplier, o.bookSide, o.yesPrice, o.remainingCount);
        } catch {
          return fail();
        }
        if (feeMax === undefined) return fail();
        const total = (holdsByShard.get(o.exchangeIndex!) ?? 0) + cost + feeMax;
        if (!Number.isSafeInteger(total)) return fail();
        holdsByShard.set(o.exchangeIndex!, total);
      }
      return { holdsByShard, clientIds, orderIds, readAtMs: startMs };
    };
    return within(body(), CASH_READ_TIMEOUT_MS);
  }

  const resting = createCache<RestingView>(readResting);
  const balances = new Map<number, Cache<BalanceView>>();
  function balanceCache(shard: number): Cache<BalanceView> {
    let c = balances.get(shard);
    if (c === undefined) {
      c = createCache<BalanceView>(async (priority) => {
        const startMs = await startTime();
        const cash = await within(deps.balance(shard, priority), CASH_READ_TIMEOUT_MS);
        if (typeof cash !== 'number' || !Number.isSafeInteger(cash) || cash < 0) return fail();
        return { cashMicro: cash, readAtMs: startMs };
      });
      balances.set(shard, c);
    }
    return c;
  }

  /** The store's parts, read on every call: improvedbroccoli's in-flight orders (on every shard) and the moves out of the shard not yet in its balance. */
  async function localHolds(shard: number, listed: RestingView): Promise<number> {
    const open = await within(deps.openOrders(), CASH_READ_TIMEOUT_MS);
    if (!Array.isArray(open)) return fail();
    let holds = 0;
    for (const c of open) {
      if (ENDED.has(c.state) || listed.clientIds.has(c.orderKey)) continue;
      // Already in Kalshi's list (so already in its holds): by its Kalshi order ID, or a key that is `kalshi:<orderId>` of a listed order.
      if (c.orderId !== undefined && c.orderId !== '' && listed.orderIds.has(c.orderId)) continue;
      if (c.orderKey.startsWith('kalshi:') && listed.orderIds.has(c.orderKey.slice('kalshi:'.length))) continue;
      if (!Number.isSafeInteger(c.countedCost) || !Number.isSafeInteger(c.countedFee) || c.countedCost < 0 || c.countedFee < 0) return fail();
      holds += c.countedCost + c.countedFee;
      if (!Number.isSafeInteger(holds)) return fail();
    }
    const out = await within(deps.pendingOutMicro(shard), CASH_READ_TIMEOUT_MS);
    if (typeof out !== 'number' || !Number.isSafeInteger(out) || out < 0) return fail();
    holds += out;
    if (!Number.isSafeInteger(holds)) return fail();
    return holds;
  }

  return {
    async available(shard, opts) {
      if (!Number.isSafeInteger(shard) || shard < 0) return UNREADABLE;
      const priority: ReadPriority = opts?.background === true ? 'background' : 'orders';
      const fresh = opts?.fresh === true;
      try {
        const [bal, list] = await Promise.all([balanceCache(shard).get(priority, fresh), resting.get(priority, fresh)]);
        const holds = (list.holdsByShard.get(shard) ?? 0) + (await localHolds(shard, list));
        const available = bal.cashMicro - holds;
        if (!Number.isSafeInteger(holds) || !Number.isSafeInteger(available)) return fail();
        return { kind: 'ok', cashMicro: bal.cashMicro, holdsMicro: holds, availableMicro: available, readAtMs: Math.min(bal.readAtMs, list.readAtMs) };
      } catch {
        deps.log("funding: a shard's cash could not be read");
        return UNREADABLE;
      }
    },
    invalidate(shard) {
      if (shard === undefined) {
        for (const c of balances.values()) c.invalidate();
        resting.invalidate();
      } else {
        balances.get(shard)?.invalidate();
      }
    },
  };
}
