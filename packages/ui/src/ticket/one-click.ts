/**
 * One-click (plan step 6; fluffyfiesta's decision 26 point 5, fluffyfiesta's decision 29 point 2): while armed, a click on the chart, the ladder or the grid
 * places an order at once; unarmed, a click fills the ticket and Send places it.
 *
 * One state for the whole window, for the session: not per tab, in memory only, never saved, so a reload or a restart starts
 * disarmed. Any stop, or a stop's state unknown, blocks arming and disarms; clearing a stop never re-arms, so one-click is on
 * only when the owner last pressed it with every stop clear. The kill switch counts while a press of it is under way (decisions 41 and 43).
 */
import { useSyncExternalStore } from 'react';
import type { CoreState, KillSwitchState, OrderGroupShardState, OrderGroupStatus, TradingLockState } from '@improvedbroccoli/protocol';

export type OneClickBlock = 'stopping' | 'tripped' | 'locked' | 'core-not-ready';

/** Every stop: what the app holds until it has told (fail closed), and after a list that isn't one. */
const EVERY_STOP: readonly OneClickBlock[] = Object.freeze(['stopping', 'tripped', 'locked', 'core-not-ready'] as OneClickBlock[]);

let armed = false;
const listeners = new Set<() => void>();
let blocks: readonly OneClickBlock[] = EVERY_STOP;
const blockListeners = new Set<() => void>();

function tell(to: Set<() => void>): void {
  for (const l of [...to]) {
    try {
      l();
    } catch {
      // A listener's own failure is its own: the others are still told, and nothing logs.
    }
  }
}

function set(next: boolean): void {
  if (next === armed) return;
  armed = next;
  tell(listeners);
}

/** The stops that block arming and disarm it. An unknown value (null or undefined) counts as the stop: fail closed. */
export function oneClickStops(s: {
  stopping: boolean | null;
  tripped: boolean | null;
  locked: boolean | null;
  coreReady: boolean | null;
}): OneClickBlock[] {
  const blocks: OneClickBlock[] = [];
  if (s.stopping !== false) blocks.push('stopping');
  if (s.tripped !== false) blocks.push('tripped');
  if (s.locked !== false) blocks.push('locked');
  if (s.coreReady !== true) blocks.push('core-not-ready');
  return blocks;
}

/**
 * The order-group shard states that are plainly clear: `live` (known untripped) and `none` (no group on the shard yet). Any other state
 * (`checking`, `tripped`, or a word not known) is the stop.
 */
const CLEAR_SHARD_STATES: ReadonlySet<unknown> = new Set<OrderGroupShardState>(['live', 'none']);

/**
 * The stops from the states the status line's markers follow from main (null while not known): a press of the kill switch under way (its
 * `stopping`, as the STOPPING chip shows it; a value that isn't a boolean counts as stopping), an order group tripped (any shard the
 * order-group status doesn't show plainly clear, so a shard `tripped` or still `checking` counts, and so does a list of shards that is empty
 * or isn't one), the trading lock and the core's readiness. A value that isn't plainly clear is not known, or is the stop: fail closed.
 */
export function oneClickStopsFromStatus(s: {
  killSwitch: KillSwitchState | null;
  orderGroups: OrderGroupStatus | null;
  tradingLock: TradingLockState | null;
  coreState: CoreState | null;
}): OneClickBlock[] {
  const obj = <T extends object>(v: T | null | undefined): T | null => (typeof v === 'object' && v !== null ? v : null);
  const ks = obj(s.killSwitch);
  const og = obj(s.orderGroups);
  const tl = obj(s.tradingLock);
  const stopping = ks === null ? null : (ks.stopping as unknown) === false ? false : true;
  const shards = og !== null && Array.isArray(og.shards) && og.shards.length > 0 ? og.shards : null;
  const shardsClear = shards !== null && shards.every((x) => typeof x === 'object' && x !== null && CLEAR_SHARD_STATES.has(x.state));
  const tripped = !shardsClear;
  const locked = tl === null ? null : (tl.locked as unknown) !== false;
  const coreReady = s.coreState === null || s.coreState === undefined ? null : s.coreState === 'ready';
  return oneClickStops({ stopping, tripped, locked, coreReady });
}

/** Each stop in words, for the toolbar chip's title. */
const BLOCK_WORDS: Readonly<Record<OneClickBlock, string>> = {
  stopping: 'the kill switch is stopping',
  tripped: 'an order group is tripped or not checked yet',
  locked: 'trading is locked',
  'core-not-ready': 'the core is not ready',
};

/**
 * The toolbar chip's look (`OneClickChip` draws it): disabled (`blocked`) while disarmed with any stop applying, or with stops that aren't
 * a list (fail closed); while armed it is never blocked, so it can always be disarmed. Its title names the stops.
 */
export function oneClickChip(armed: boolean, blocks: readonly OneClickBlock[]): { blocked: boolean; title: string } {
  const list: readonly OneClickBlock[] | null = Array.isArray(blocks) ? blocks : null;
  const blocked = !armed && (list === null || list.length > 0);
  const title = armed
    ? 'One-click is armed: a click on the chart places at once; press to disarm'
    : blocked
      ? `One-click is blocked: ${list === null ? 'its stops are unknown' : list.map((b) => (Object.hasOwn(BLOCK_WORDS, b) ? BLOCK_WORDS[b] : 'a stop is unknown')).join('; ')}`
      : 'One-click is off: a click on the chart fills the ticket; press to arm';
  return { blocked, title };
}

export function oneClickArmed(): boolean {
  return armed;
}

/** Arms only when `blocks` is empty; answers whether it is armed afterwards. A block (or a list that isn't one) disarms. */
export function armOneClick(blocks: readonly OneClickBlock[]): boolean {
  set(Array.isArray(blocks) && blocks.length === 0);
  return armed;
}

export function disarmOneClick(): void {
  set(false);
}

/** Disarms when any stop applies; never arms. For the app's effect that watches the stops. */
export function applyOneClickStops(blocks: readonly OneClickBlock[]): void {
  if (!Array.isArray(blocks) || blocks.length > 0) set(false);
}

function sameList(a: readonly OneClickBlock[], b: readonly OneClickBlock[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * The stops now, as the app last saw them (its effect on the status line's state calls this on every change). Every stop until it has
 * told (fail closed); a list that isn't one counts as every stop. Setting them disarms on any stop, as `applyOneClickStops`, and never arms.
 */
export function setOneClickBlocks(next: readonly OneClickBlock[]): void {
  const list: readonly OneClickBlock[] = Array.isArray(next) ? Object.freeze([...next]) : EVERY_STOP;
  // Disarm first, so nothing told of the new stops can still read one-click as armed.
  applyOneClickStops(list);
  if (sameList(list, blocks)) return;
  blocks = list;
  tell(blockListeners);
}

/** The stops as last set: the same list (the same object) until they change. */
export function oneClickBlocks(): readonly OneClickBlock[] {
  return blocks;
}

export function subscribeOneClickBlocks(listener: () => void): () => void {
  blockListeners.add(listener);
  return () => {
    blockListeners.delete(listener);
  };
}

/** React: the stops now, through useSyncExternalStore. Every stop when rendered outside a window. */
export function useOneClickBlocks(): readonly OneClickBlock[] {
  return useSyncExternalStore(subscribeOneClickBlocks, oneClickBlocks, () => EVERY_STOP);
}

export function subscribeOneClick(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React: the armed state, through useSyncExternalStore. Disarmed when rendered outside a window. */
export function useOneClick(): boolean {
  return useSyncExternalStore(subscribeOneClick, oneClickArmed, () => false);
}

/** Tests only: back to disarmed and every stop, with no listeners. */
export function resetOneClickForTests(): void {
  listeners.clear();
  blockListeners.clear();
  armed = false;
  blocks = EVERY_STOP;
}
