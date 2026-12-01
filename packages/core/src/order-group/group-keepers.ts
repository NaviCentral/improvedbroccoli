/**
 * The core's order groups, one per exchange index (money path step 8b-i; Kenning's decisions 6, 18 and 39; docs/stopping.md, "The order group, Kalshi's backstop").
 * Guarded.
 *
 * - **One slot per index** in `ORDER_GROUP_EXCHANGE_INDEXES` (0, 2 and 3; index 1 holds Kalshi's combos, which improvedbroccoli doesn't trade), each a `createGroupKeeper`
 *   made with its index. A slot keeps its own group, trip, limit and backoff; this manager only picks the slot, fans calls out and adds the index to a report.
 * - **Held groups are split by index.** Main's `groupIndexes` (id to index) says each held ID's index. Only an absent map (`undefined`) means every held ID is
 *   index 0 (the old code made only index-0 groups). In a present map, an ID whose index is missing or invalid, or names an index with no slot, goes to no slot
 *   and is logged once: it stays in main's list, still triggered, reset and swept. A present map that is not an object (null, a string, a number, an array)
 *   has no valid index for any ID.
 * - **Each slot's log lines end with its index** (an index is not sensitive).
 * - **Fail closed.** `isTripped()` is true when any slot is tripped or a slot throws; `orderGroupId(i)` is undefined for an index with no slot or a slot that
 *   throws. A fan-out reaches every slot even when one throws.
 * - **Kenning's decision 62.** `statuses()` answers one entry per index in `ORDER_GROUP_EXCHANGE_INDEXES` order (a slot that throws is `checking`, an index with no slot `none`),
 *   `onStatus` is forwarded from every slot, `tripWhileClosed(i)` goes to that index's slot, and a slot's `tripped(why)` is the manager's, with the same `why`.
 *   `tripWhileClosed(i)` answers true only when that index's slot took the trip (its call returned); an index with no slot, or a slot that throws, answers false, and
 *   the core then tells main itself, so main runs a press (decision 43, 63a).
 * - It never triggers, resets or deletes a group (main's). It never throws. It logs fixed phrases only: never a group ID.
 */
import type { PrivateGroupUpdate } from '../live/private-messages';
import type { OrderGroupStatus } from '@improvedbroccoli/protocol';
import { createGroupKeeper, type GroupKeeper, type GroupKeeperOptions, type TripWhy } from './group-keeper';

/** Kenning's decision 39: the exchange indexes improvedbroccoli keeps a group for; index 1 holds Kalshi's combos, which improvedbroccoli doesn't trade. */
export const ORDER_GROUP_EXCHANGE_INDEXES: readonly number[] = Object.freeze([0, 2, 3]);

const validIndex = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1000;

export interface GroupKeepersOptions extends Omit<GroupKeeperOptions, 'exchangeIndex' | 'held' | 'report'> {
  /** `init`'s `groups`: the groups main holds, oldest first. */
  held: unknown;
  /** `init`'s `groupIndexes` (id to index). Absent (`undefined`): every held ID is on index 0. Present but not an object: no ID has a valid index. */
  heldIndexes: unknown;
  /** Tells main of a new group to save, with its exchange index (`replaces`: the groups it replaces, undefined when none). */
  report: (id: string, exchangeIndex: number, replaces?: string[]) => void;
  /** The indexes to keep a group for (default `ORDER_GROUP_EXCHANGE_INDEXES`). */
  indexes?: readonly number[];
  /** The slot's maker (default `createGroupKeeper`); for tests. */
  createKeeper?: typeof createGroupKeeper;
}

export interface GroupKeepers {
  /** That slot's group a new order carries (saved, not tripped). Undefined when that index has no slot, the slot has no usable group, or it throws. */
  orderGroupId(exchangeIndex: number): string | undefined;
  /** Every slot's saved, untripped group. */
  orderGroupIds(): readonly string[];
  /** Any slot tripped, or a slot that throws. */
  isTripped(): boolean;
  onSaved(id: unknown): void;
  onUpdate(update: PrivateGroupUpdate): void;
  onOrderRefused(orderGroupId: string, code: string): void;
  keysChanged(): void;
  capsChanged(): void;
  /** Kenning's decision 62: the start-up check found fills that could have tripped that index's group while improvedbroccoli was closed. True only when that index's slot took
   *  the trip; false for an index with no slot (a fixed line) or a slot that throws, when the caller must tell main itself. */
  tripWhileClosed?(exchangeIndex: number): boolean;
  /** Kenning's decision 62: each index's group state, in `ORDER_GROUP_EXCHANGE_INDEXES` order; a slot that throws answers `checking`. */
  statuses?(): OrderGroupStatus['shards'];
  stop(): void;
}

export function createGroupKeepers(o: GroupKeepersOptions): GroupKeepers {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; nothing else depends on it
    }
  };
  const make = o.createKeeper ?? createGroupKeeper;
  const wanted: number[] = [];
  for (const i of o.indexes ?? ORDER_GROUP_EXCHANGE_INDEXES) {
    if (validIndex(i) && !wanted.includes(i)) wanted.push(i);
    else log('order groups: an exchange index is invalid or repeated; it gets no slot');
  }

  // ---- split the held groups by index
  const list: unknown[] = Array.isArray(o.held) ? o.held : [];
  if (o.held !== undefined && !Array.isArray(o.held)) log('order groups: the groups main holds could not be read; counted as none');
  // Only an absent map is the legacy "every ID on index 0"; a present one that is no object is a map with no valid index in it.
  const legacy = o.heldIndexes === undefined;
  const map: Record<string, unknown> =
    o.heldIndexes !== null && typeof o.heldIndexes === 'object' && !Array.isArray(o.heldIndexes) ? (o.heldIndexes as Record<string, unknown>) : {};
  const heldBy = new Map<number, unknown[]>(wanted.map((i) => [i, []]));
  let unplaced = 0;
  for (const g of list) {
    if (legacy) {
      // No map: every held ID is index 0 (a value that is no ID is left to the slot to log).
      const zero = heldBy.get(0);
      if (zero === undefined) unplaced++;
      else zero.push(g);
      continue;
    }
    const at = typeof g === 'string' && Object.hasOwn(map, g) ? map[g] : undefined;
    const slot = validIndex(at) ? heldBy.get(at) : undefined;
    if (slot === undefined) unplaced++;
    else slot.push(g);
  }
  if (unplaced > 0) log('order groups: a group main holds has no valid index or no slot; it is given to no slot (main still triggers, resets and sweeps it)');

  const { held: _held, heldIndexes: _heldIndexes, report, indexes: _indexes, createKeeper: _createKeeper, ...rest } = o;
  const slots = new Map<number, GroupKeeper>();
  for (const index of wanted) {
    try {
      slots.set(
        index,
        make({
          ...rest,
          log: (line) => log(`${line} (index ${index})`),
          exchangeIndex: index,
          tripped: (why: TripWhy) => o.tripped(why),
          held: heldBy.get(index) ?? [],
          report: (id, replaces) => report(id, index, replaces),
        }),
      );
    } catch {
      log('order groups: a group keeper could not be made for an exchange index; it has no slot');
    }
  }

  /** Calls `fn` on every slot; one that throws never stops the others. */
  const each = (fn: (k: GroupKeeper) => void): void => {
    for (const [index, k] of slots) {
      try {
        fn(k);
      } catch {
        log(`order groups: a group keeper threw (index ${index})`);
      }
    }
  };
  /** The slots whose last `orderGroupIds()` read threw: the line is logged once per slot until it answers again (the list is asked for often). */
  const threw = new Set<number>();

  return {
    orderGroupId(exchangeIndex) {
      const k = slots.get(exchangeIndex);
      if (k === undefined) return undefined;
      try {
        return k.orderGroupId();
      } catch {
        return undefined;
      }
    },
    orderGroupIds() {
      const ids: string[] = [];
      for (const [index, k] of slots) {
        try {
          const id = k.orderGroupId();
          threw.delete(index);
          if (id !== undefined) ids.push(id);
        } catch {
          if (!threw.has(index)) {
            threw.add(index);
            log(`order groups: a group keeper threw (index ${index})`);
          }
        }
      }
      return ids;
    },
    isTripped() {
      for (const k of slots.values()) {
        try {
          if (k.isTripped()) return true;
        } catch {
          return true;
        }
      }
      return false;
    },
    onSaved: (id) => each((k) => k.onSaved(id)),
    onUpdate: (update) => each((k) => k.onUpdate(update)),
    onOrderRefused: (orderGroupId, code) => each((k) => k.onOrderRefused(orderGroupId, code)),
    keysChanged: () => each((k) => k.keysChanged()),
    capsChanged: () => each((k) => k.capsChanged()),
    tripWhileClosed(exchangeIndex) {
      const k = slots.get(exchangeIndex);
      if (k === undefined) {
        log('order groups: a trip while closed was named for an exchange index with no slot');
        return false;
      }
      try {
        k.tripWhileClosed();
        return true;
      } catch {
        log(`order groups: a group keeper threw (index ${exchangeIndex})`);
        return false;
      }
    },
    statuses() {
      return ORDER_GROUP_EXCHANGE_INDEXES.map((exchangeIndex) => {
        try {
          return { exchangeIndex, state: slots.get(exchangeIndex)?.status() ?? 'none' };
        } catch {
          return { exchangeIndex, state: 'checking' as const };
        }
      });
    },
    stop: () => each((k) => k.stop()),
  };
}
