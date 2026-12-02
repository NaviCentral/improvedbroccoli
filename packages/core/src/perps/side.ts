/**
 * The perps side (GUARDED: the money path; the perps phase's step 5e-2; decisions 39, 40, 44 to 47, 49 and 50, the owner's 96a and
 * 100a; docs/perps-gateway.md, "For 5e and step 6"). It builds the perps parts from one set of options, links them, and gives the core one
 * object to route the margin feed's events, main's group messages and the owner's orders to. It does no I/O of its own.
 *
 * - **Only in production, never in a simulated run:** `createPerpsSide` throws unless the environment is `production` and the run isn't
 *   synthetic. The core builds it only in a real run.
 * - **The parts:** the margin group keeper (perps/margin-group-keeper.ts), the start-up (perps/start-up.ts), the entries and their stops
 *   (perps/gateway.ts) and the closes (perps/closer.ts). The gateway carries the keeper's group and waits for the start-up; it and the
 *   closer refer to each other (`closing`, `closeAtOnce`; `cancelEntries`, `ownSubaccount`, the known position and the close orders).
 * - **The app's perps subaccount** (decisions 49 and 50): every part asks `subaccount()` at each look, never holding it; with none, the
 *   keeper makes no group, the start-up waits, and the gateway and the closer refuse (an outside close excepted, perps/closer.ts).
 * - **The start-up's groups** are the held group known now (init's, or the one `onHeldKnown` gave) and the keeper's current one.
 * - **The start-up runs once**, at the first moment the held group is known (96a), the trading key may place orders and the side isn't
 *   stopped: looked at on creation, and at each key change, `onHeldKnown` and `onSaved`. A second run would cancel this run's own
 *   resting entries, which carry the same group.
 * - **Takes only, until step 6** (100a): an intent whose `take` isn't exactly true is refused (`takes-only`) before the gateway sees it.
 *   The intent is copied once, first, and the check and the gateway both judge the copy: the gateway reads it later, in its queue turn,
 *   so a caller that changes its intent after `place` returns, or a getter that answers differently, can't turn a take into a resting entry.
 * - **init's held-unknown flag is read once**, guarded (a throw counts as unknown, as the keeper's own read does); the side and the
 *   keeper act on that one read.
 * - **`positionsIn(ticker)`** (step 5e-3, the perps ticket): the positions in one market, every subaccount's, read fresh from the
 *   reads' `marketPositions(ticker)` at each call (decision 50's 121a: other subaccounts' positions show, but are never the app's). The
 *   closer's outside close reads the same. A failed read rejects, as the read does; after `stop()` it rejects with no read (fail closed:
 *   `[]` would read as no position).
 * - **`stop()`** stops the gateway and the closer first, then the start-up and the keeper. After it the events do nothing, and `place`
 *   and `close` answer as their stopped parts do.
 * - Nothing here throws: a part that throws is caught, with one fixed line. Lines are fixed phrases: never an ID, a price or a count.
 */
import type { PerpPosition } from '../kalshi/margin-account';
import type { MarginOrderClient } from '../kalshi/orders-margin';
import type { MarginFill, MarginOrderUpdate } from '../live/private-margin-messages';
import type { StoppingView } from '../gateway/stopping-state';
import { createPerpsCloser, type PerpsCloseResult, type PerpsCloser } from './closer';
import { createPerpsGateway, type PerpsGateway, type PerpsPlaceResult } from './gateway';
import type { PerpEntryIntent } from './limits';
import { createMarginGroupKeeper } from './margin-group-keeper';
import { closerReadsOf, type PerpsAllReads } from './reads';
import { createPerpsStartUp } from './start-up';

export interface PerpsSideOptions {
  /** The run's environment; anything but `production` throws. */
  environment: unknown;
  /** Whether the run is simulated; anything but a plain false throws. */
  synthetic: unknown;
  orders: Pick<MarginOrderClient, 'create' | 'getOrder' | 'getOrders' | 'cancel' | 'setCrossExitTrigger' | 'getCrossExitTriggers' | 'createGroup' | 'getGroup'>;
  reads: PerpsAllReads;
  /** A press of the kill switch under way (decision 43); the margin group keeper follows its changes (decision 52's 142a). */
  stopping: StoppingView;
  tradingLocked: () => boolean;
  /** The app's perps subaccount (decision 50), asked at each look; anything but an integer 1 to 63 is none. */
  subaccount: () => number | undefined;
  /** Whether the trading key may place orders; the start-up runs only once this is exactly true (its cancels need the trading key). */
  ordersKeyAllows: () => boolean;
  /** The shared error alarm (decision 44's 82a). */
  alarm: { on(): boolean; note(): void };
  feedLive: () => boolean;
  /** init's marginGroup, as received. */
  heldGroup: unknown;
  /** init's marginGroupUnknown (96a): anything but a plain false or undefined waits for `onHeldKnown`. */
  heldUnknown: unknown;
  /** To main: a new margin group (`margin-group`), with the one it replaces. */
  report: (id: string, replaces?: string) => void;
  /** To main: the margin group tripped outside a press (`order-group-tripped`); main runs a press (decision 52's 142a). */
  tripped: () => void;
  /** The page's alerts (decision 50's 120a and decision 45). */
  alert: (what: 'outside-subaccount' | 'close-not-filling') => void;
  log: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export type PerpsSidePlaceResult = PerpsPlaceResult | { kind: 'refused'; reason: 'takes-only' };

export interface PerpsSide {
  /** One entry: a take goes to the gateway, as the side's own copy; a resting entry is refused (100a). Never rejects. */
  place(intent: unknown): Promise<PerpsSidePlaceResult>;
  /** The owner's Close. Never rejects. */
  close(ticker: unknown): Promise<PerpsCloseResult>;
  /** The positions in one market, every subaccount's, read fresh. A failed read rejects; after `stop()`, it rejects with no read. */
  positionsIn(ticker: string): Promise<PerpPosition[]>;
  /** The margin feed's fill, to the gateway. */
  onFill(fill: unknown): void;
  /** The margin feed's order update, to the gateway. */
  onOrderUpdate(update: unknown): void;
  /** The margin feed's group update, to the keeper. */
  onGroupUpdate(update: unknown): void;
  /** The margin feed went live, or dropped, to the gateway. */
  onFeedState(live: boolean): void;
  /** Main saved the margin group (`margin-group-saved`). */
  onSaved(id: unknown): void;
  /** Main read its order groups file (`margin-group-known`, 96a): the group it holds, or none. */
  onHeldKnown(id: unknown): void;
  /** The keys changed. */
  onKeysChanged(): void;
  /** Ends every part. */
  stop(): void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export function createPerpsSide(o: PerpsSideOptions): PerpsSide {
  if (o.environment !== 'production' || o.synthetic !== false) throw new Error('perps side: built only in a production run that is not simulated');

  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written harms nothing
    }
  };
  /** Runs a part's call; a throw is caught, with its line. */
  const quietly = (fn: () => void, line: string): void => {
    try {
      fn();
    } catch {
      log(line);
    }
  };
  const timing = { now: o.now, setTimer: o.setTimer, clearTimer: o.clearTimer };
  const groupTiming = { setTimer: o.setTimer, clearTimer: o.clearTimer };

  let stopped = false;
  /** init's marginGroupUnknown, read once: a read that throws counts as unknown (fail closed: wait), as the keeper's does. */
  let heldUnknown: unknown;
  try {
    heldUnknown = o.heldUnknown;
  } catch {
    heldUnknown = true;
  }
  /** The held group is known: init gave it (96a: not unknown), or `onHeldKnown` came. */
  let heldKnown = heldUnknown === false || heldUnknown === undefined;
  /** The held group known now: init's, or the one `onHeldKnown` gave. */
  let heldNow: unknown = heldKnown ? o.heldGroup : undefined;
  let startRan = false;

  const keeper = createMarginGroupKeeper({
    orders: o.orders,
    held: o.heldGroup,
    heldUnknown,
    report: o.report,
    stopping: o.stopping,
    tripped: o.tripped,
    subaccount: o.subaccount,
    log: o.log,
    ...groupTiming,
  });
  const startUp = createPerpsStartUp({
    orders: o.orders,
    subaccount: o.subaccount,
    groupIds: () => [typeof heldNow === 'string' ? heldNow : undefined, keeper.groupId()],
    log: o.log,
    ...groupTiming,
  });
  // The closer and the gateway refer to each other: each closure reads the other once both are built.
  const closer: PerpsCloser = createPerpsCloser({
    environment: o.environment,
    synthetic: o.synthetic,
    orders: o.orders,
    reads: closerReadsOf(o.reads),
    positionsInMarket: (t) => o.reads.marketPositions(t),
    subaccount: o.subaccount,
    ordersKeyAllows: o.ordersKeyAllows,
    alarm: o.alarm,
    cancelEntries: (t) => gateway.cancelEntriesIn(t),
    ownSubaccount: (t) => gateway.subaccountOf(t),
    outsideNet: (t, sub) => gateway.outsideNetOf(t, sub),
    knownPosition: (t) => gateway.knownPosition(t),
    noteCloseOrder: (t, clientOrderId) => gateway.noteCloseOrder(t, clientOrderId),
    noteCloseFill: (clientOrderId, fillCount) => gateway.noteCloseFill(clientOrderId, fillCount),
    alert: o.alert,
    log: o.log,
    ...timing,
  });
  const gateway: PerpsGateway = createPerpsGateway({
    environment: o.environment,
    synthetic: o.synthetic,
    orders: o.orders,
    reads: o.reads,
    stopping: o.stopping,
    tradingLocked: o.tradingLocked,
    ordersKeyAllows: o.ordersKeyAllows,
    alarm: o.alarm,
    groupId: () => keeper.groupId(),
    subaccount: o.subaccount,
    feedLive: o.feedLive,
    closeAtOnce: (t, why) => closer.closeAtOnce(t, why),
    alert: o.alert,
    closing: (t) => closer.closing(t),
    startedUp: () => startUp.done(),
    log: o.log,
    ...timing,
  });

  /** Runs the start-up once, at the first look that finds the held group known, the trading key held and the side not stopped. */
  const lookStart = (): void => {
    if (stopped || startRan || !heldKnown) return;
    let allows: unknown;
    try {
      allows = o.ordersKeyAllows();
    } catch {
      log('perps side: the trading key could not be looked at; the start-up waits');
      return;
    }
    if (allows !== true) return;
    startRan = true;
    quietly(() => startUp.run(), 'perps side: the start-up could not be run');
  };

  quietly(() => keeper.start(), 'perps side: the margin group keeper could not be started');
  lookStart();

  return {
    place(intent) {
      try {
        // One copy, taken first (100a): the check and the gateway's later turn judge the same take. Not an object: as is, and the
        // gateway refuses it.
        const copy: unknown = isObject(intent) ? { ...intent } : intent;
        if (!stopped && isObject(copy) && copy.take !== true) {
          log('perps side: a resting entry is refused; takes only until step 6');
          return Promise.resolve({ kind: 'refused', reason: 'takes-only' });
        }
        return gateway.place(copy as PerpEntryIntent).catch((): PerpsSidePlaceResult => {
          log('perps side: an entry failed; refused');
          return { kind: 'refused', reason: 'failed' };
        });
      } catch {
        log('perps side: an entry failed; refused');
        return Promise.resolve({ kind: 'refused', reason: 'failed' });
      }
    },
    close(ticker) {
      try {
        return closer.close(ticker as string).catch((): PerpsCloseResult => {
          log('perps side: a close failed');
          return { kind: 'stopped' };
        });
      } catch {
        log('perps side: a close failed');
        return Promise.resolve({ kind: 'stopped' });
      }
    },
    async positionsIn(ticker) {
      if (stopped) throw new Error('the perps side is stopped');
      return o.reads.marketPositions(ticker);
    },
    onFill(fill) {
      if (stopped) return;
      quietly(() => gateway.onFill(fill as MarginFill), 'perps side: a fill could not be handled');
    },
    onOrderUpdate(update) {
      if (stopped) return;
      quietly(() => gateway.onOrderUpdate(update as MarginOrderUpdate), 'perps side: an order update could not be handled');
    },
    onGroupUpdate(update) {
      if (stopped) return;
      quietly(() => keeper.onGroupUpdate(update), 'perps side: a group update could not be handled');
    },
    onFeedState(live) {
      if (stopped) return;
      quietly(() => gateway.onFeedState(live), 'perps side: the feed state could not be handled');
    },
    onSaved(id) {
      if (stopped) return;
      quietly(() => keeper.onSaved(id), 'perps side: a saved group could not be handled');
      lookStart();
    },
    onHeldKnown(id) {
      if (stopped) return;
      // Only the first, and only while the held group was unknown: the keeper takes the same one.
      if (!heldKnown) {
        heldKnown = true;
        heldNow = id;
      }
      quietly(() => keeper.onHeldKnown(id), 'perps side: the held group could not be handled');
      lookStart();
    },
    onKeysChanged() {
      if (stopped) return;
      quietly(() => keeper.onKeysChanged(), 'perps side: a key change could not be handled');
      lookStart();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      quietly(() => gateway.stop(), 'perps side: the gateway could not be stopped');
      quietly(() => closer.stop(), 'perps side: the closer could not be stopped');
      quietly(() => startUp.stop(), 'perps side: the start-up could not be stopped');
      quietly(() => keeper.stop(), 'perps side: the margin group keeper could not be stopped');
    },
  };
}
