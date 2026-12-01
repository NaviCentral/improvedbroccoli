/**
 * The start-up check (Kenning's decision 62, the owner's): an order group may have tripped while improvedbroccoli was closed, and Kalshi can't be asked
 * (a group read shows no tripped state; docs/kalshi-facts.md, "Order groups"). So at the first fill catch-up round of a run, improvedbroccoli
 * looks at the fills it hadn't heard of that happened before the run began: fills of its own orders that went in a group (any order
 * of improvedbroccoli's but an immediate close; an order the ledger doesn't know yet counts too, the safe side) on one exchange shard,
 * totalling at least the group's held limit (`GROUP_LIMIT`, 3 contracts) within any 15 seconds by Kalshi's fill times, could have
 * tripped that shard's group. For each such shard the keeper is told (`tripWhileClosed`), which runs a press as a trip does. When nothing
 * could have tripped, the check is clean (`clean()`), and the groups may be reset to a known state. Only the shards improvedbroccoli keeps a group
 * on count (0, 2 and 3); a fill on another (shard 1, combos) can't trip a group of improvedbroccoli's.
 *
 * `createStartUpCheck` is what the core wires to the fill catch-up: its `beforeFirstRound` takes the snapshot of the trade IDs the
 * ledger holds once the ledger is ready and before the first round records anything (review, 2026-11-25: read at the catch-up's build
 * it always failed, the ledger not being up yet), and its `onFirstRound` runs the check on that round's fills.
 *
 * The held limit is the lowest a group has (a group left at the lifted limit couldn't have tripped below it), and "at least" takes
 * Kalshi's unsettled "reaches or exceeds" on the safe side. A fill names its shard when Kalshi gives it; an omitted index is 0,
 * Kalshi's default. Pure but for the deps it is given; it never throws. Lines are fixed phrases with no ID, ticker or price.
 */
import type { PrivateFill } from '../live/private-messages';
import { GROUP_LIMIT } from './group-keeper';

/** Kalshi's rolling window for a group's limit. */
export const TRIP_WINDOW_MS = 15_000;

type WindowFill = Pick<PrivateFill, 'tsMs' | 'count' | 'exchangeIndex'>;

/** The most contracts (0.01 units) filled within any 15 seconds, per exchange index (an omitted index is 0). Unusable fills are left out. */
export function busiestWindows(fills: readonly WindowFill[]): Map<number, number> {
  const byShard = new Map<number, { tsMs: number; count: number }[]>();
  for (const f of fills) {
    if (!Number.isFinite(f.tsMs) || !Number.isSafeInteger(f.count) || f.count <= 0) continue;
    const shard = typeof f.exchangeIndex === 'number' && Number.isSafeInteger(f.exchangeIndex) ? f.exchangeIndex : 0;
    const list = byShard.get(shard) ?? [];
    list.push({ tsMs: f.tsMs, count: f.count });
    byShard.set(shard, list);
  }
  const out = new Map<number, number>();
  for (const [shard, list] of byShard) {
    list.sort((a, b) => a.tsMs - b.tsMs);
    let first = 0;
    let sum = 0;
    let best = 0;
    for (const f of list) {
      sum += f.count;
      // Two fills exactly 15 s apart count together: Kalshi's edge is unverified, and inclusive is the safe side (review, 2026-11-25).
      while (f.tsMs - list[first]!.tsMs > TRIP_WINDOW_MS) sum -= list[first++]!.count;
      if (sum > best) best = sum;
    }
    out.set(shard, best);
  }
  return out;
}

export interface ClosedTripDeps {
  /** The trade IDs the ledger held before this run's first catch-up round, or null when they couldn't be read. */
  held(): Promise<ReadonlySet<string> | null>;
  /** When this run began (Kalshi's time where known): a fill at or after it is this run's, heard live. */
  runStartMs: number;
  /** The shards improvedbroccoli keeps a group on; a fill on any other is left out. */
  indexes: readonly number[];
  /** Whether the fill's order was improvedbroccoli's and went in a group: true for any of improvedbroccoli's orders but an immediate close, false for a
   *  close or an order placed elsewhere, null when the ledger doesn't know the order (counted, the safe side). */
  ownGrouped(orderId: string): Promise<boolean | null>;
  /** The shard's group may have tripped while improvedbroccoli was closed: run a press as a trip does (decision 43, 63a). */
  tripWhileClosed(exchangeIndex: number): void;
  /** Nothing could have tripped a group while improvedbroccoli was closed. */
  clean(): void;
  log(line: string): void;
}

/** The check on the first catch-up round's fills; the shards told, in order. Never throws. */
export async function checkClosedTrips(fills: readonly PrivateFill[], d: ClosedTripDeps): Promise<number[]> {
  try {
    const held = await d.held();
    if (held === null) {
      // Nothing can be told new from old: no press and no reset; an order into a group that did trip is refused and runs a press, as before.
      d.log('order group: the start-up check could not read the ledger; the groups are left as they are');
      return [];
    }
    const seen = new Set<string>();
    const unheard: PrivateFill[] = [];
    for (const f of fills) {
      if (seen.has(f.tradeId)) continue;
      seen.add(f.tradeId);
      const shard = typeof f.exchangeIndex === 'number' ? f.exchangeIndex : 0;
      if (!held.has(f.tradeId) && Number.isFinite(f.tsMs) && f.tsMs < d.runStartMs && d.indexes.includes(shard)) unheard.push(f);
    }
    const counted: PrivateFill[] = [];
    for (const f of unheard) {
      let own: boolean | null;
      try {
        own = await d.ownGrouped(f.orderId);
      } catch {
        own = null;
      }
      if (own !== false) counted.push(f);
    }
    const shards = [...busiestWindows(counted)]
      .filter(([, units]) => units >= GROUP_LIMIT)
      .map(([shard]) => shard)
      .sort((a, b) => a - b);
    if (shards.length === 0) {
      d.log(counted.length > 0 ? 'order group: fills arrived while improvedbroccoli was closed, too few to have tripped a group' : 'order group: the start-up check found nothing that could have tripped a group');
      d.clean();
      return [];
    }
    for (const shard of shards) {
      try {
        d.tripWhileClosed(shard);
      } catch {
        d.log('order group: a trip while closed could not be told');
      }
    }
    return shards;
  } catch {
    d.log('order group: the start-up check failed; the groups are left as they are');
    return [];
  }
}

/** What the start-up check reads of the ledger. */
export interface StartUpLedger {
  fillsSince(fromMs: number): Promise<readonly { tradeId: string }[]>;
  orderKeyFor(orderId: string): Promise<string | undefined>;
  getOrder(orderKey: string): Promise<{ source: string; immediateClose: boolean } | undefined>;
}

export interface StartUpCheckDeps {
  ledger: StartUpLedger;
  runStartMs: number;
  indexes: readonly number[];
  tripWhileClosed(exchangeIndex: number): void;
  clean(): void;
  log(line: string): void;
}

/**
 * The check as the fill catch-up runs it: `beforeFirstRound` (awaited once, at the first round that finds the ledger ready, before it
 * records anything) takes the snapshot of the trade IDs held; `onFirstRound` runs the check on that round's fills. A snapshot that can't
 * be taken leaves the check undone. Each order is looked up once. Neither throws.
 *
 * `settled()` says the check has run to an answer: `clean()` was reached, or a trip was told (a `tripWhileClosed` that returned). Until then,
 * and for the whole run when the check is undone (no snapshot, no first round, every trip's telling threw), it is false; the shard funding
 * counts that as a tripped group (the owner, 2026-11-27), so no cash moves before the check has looked.
 */
export function createStartUpCheck(d: StartUpCheckDeps): { beforeFirstRound(): Promise<void>; onFirstRound(fills: readonly PrivateFill[]): void; settled(): boolean } {
  let held: ReadonlySet<string> | null = null;
  let settled = false;
  const owned = new Map<string, Promise<boolean | null>>();
  /** improvedbroccoli's own order that went in a group: any but an immediate close; null when the ledger doesn't know it. */
  const ownGrouped = (orderId: string): Promise<boolean | null> => {
    let found = owned.get(orderId);
    if (found === undefined) {
      found = (async () => {
        const key = await d.ledger.orderKeyFor(orderId);
        if (key === undefined) return null;
        const order = await d.ledger.getOrder(key);
        if (order === undefined) return null;
        return order.source === 'improvedbroccoli' && order.immediateClose !== true;
      })().catch(() => null);
      owned.set(orderId, found);
    }
    return found;
  };
  return {
    async beforeFirstRound() {
      try {
        const briefs = await d.ledger.fillsSince(0);
        held = Array.isArray(briefs) ? new Set(briefs.map((b) => b.tradeId)) : null;
      } catch {
        held = null;
      }
    },
    onFirstRound(fills) {
      void checkClosedTrips(fills, {
        held: async () => held,
        runStartMs: d.runStartMs,
        indexes: d.indexes,
        ownGrouped,
        tripWhileClosed: (exchangeIndex) => {
          d.tripWhileClosed(exchangeIndex);
          settled = true; // told: a telling that threw leaves it unsettled
        },
        clean: () => {
          settled = true; // the answer is clean, whether or not the reset can be told
          d.clean();
        },
        log: d.log,
      }).catch(() => undefined);
    },
    settled: () => settled,
  };
}
