/**
 * The core's order group (money path step 8b-i; KaDesk's decisions 30 points 2 and 3, 31 and 32; docs/stopping.md, "The order group, Kalshi's backstop").
 * Guarded.
 *
 * - **One slot per exchange index (Kenning's decisions 6 and 39).** A keeper is one slot: it keeps the one group of its `exchangeIndex` (the manager in
 *   `group-keepers.ts` builds a slot for each index and gives each only its own IDs). Everything below is per slot. The index goes to every make and
 *   every limit update; Kalshi's reads take no index. Every index follows the same rules: a read that answers not-found replaces the group (the cut-over's
 *   production check of 2026-11-23 showed that a get with no index finds a group on index 2 or 3, which settled Kenning's decision 39's amendment: until then a
 *   not-found on an index other than 0 kept the group), and a read that says the group is on another index replaces it, keeping the old one in main's list.
 * - **One group per slot, kept across runs.** Main holds its ID in its order groups' file (decision 43, 64a) and hands it over in `init`; the keeper uses the newest
 *   one main holds, and makes one (at KaDesk's decision 63's limit, 3 contracts; 100 while the caps are lifted) only when main holds none. A group it makes is reported to main and carried
 *   by no order until main says it is saved (`onSaved`), so main can always trigger every group an order carries. The report is repeated until
 *   then. A make that Kalshi refuses, or whose outcome is unknown, is tried again later; one refused locally (no trading key, a simulated run)
 *   waits for the keys to change.
 * - **A held group is checked once at the start** (`orders.getGroup`, the read key; the read names the trading account): Kalshi's
 *   `order_group_not_found` replaces it as a group gone, and so does a plain `not_found` (Kalshi's answer for a group of another account, such
 *   as one made in an account other than the trading account (the key's metadata names it; absent means the primary account): it is not usable there, and nothing else would ever
 *   replace it); a found group, any other answer and a failed read leave it in use (the order refusals still catch a dead group). A read refused for
 *   want of a read key (`no-read-key`, `synthetic`) is tried again at the next key change, as the read key arrives after `init`. The group is
 *   usable while the check runs; a check never follows a trip and never learns of one (KaDesk's decision 31). **On every slot**, whatever its index,
 *   the not-found answers replace the group (the read takes no index and was shown to find a group on index 2 and 3: the check of 2026-11-23, Kenning's decision 39's
 *   amendment), and a found group that names an exchange index other than the slot's is replaced by one on the slot's index.
 * - **A key change** wakes a make that waits for its retry timer (the wait starts over) and is not lost during a make: a make that then ends
 *   refused locally or not made is tried again at once, once; one that ends `created` has the new group checked once, as a held one is (the
 *   make may have run with the old keys' account).
 * - **`replaces` is a list** of every group the keeper reported and has since replaced, main's saved or not (main may have saved one whose
 *   answer is still in flight); it is cleared when the current group is saved, and holds the newest 20.
 * - **A trip** (KaDesk's decision 31) is the private feed's `triggered` for the group, or an order in it refused with
 *   `exceeded_order_group_contracts_limit`. The keeper then holds the group back from orders and tells main, which runs a press's steps (decision 43,
 *   63a: the core's cancels, then main resets the groups), and tells it again while no press is under way (`stopping` unset). While stopping, a
 *   `triggered` is main's own trigger (the kill switch's) and no trip. Main resets the groups before it ends a press: stopping turning false ends the
 *   trip. A missed feed message changes nothing (KaDesk's decision 31).
 * - **The group gone** (the feed's `deleted`, an order refused with `order_group_not_found`, an order refused `not_found` and then confirmed
 *   gone by a read, or a check's `order_group_not_found` or `not_found`, or a read that shows the group on another index (made anew, the old
 *   one kept in main's list)): the keeper makes another and reports it with `replaces`, so main drops the old ones once the new one is saved. A group Kalshi
 *   says exists on another index is not in `replaces`: it may hold orders, so it stays in main's list and the kill switch still triggers, resets and sweeps it.
 * - **An order's `order_group_not_found` or `not_found` replaces the group at most once a minute** (KaDesk's decision 53 point 2; one shared window for
 *   both codes). Kalshi answers `order_group_not_found` also for an order on a market of another exchange index than the group's, where the group
 *   is not gone, and `not_found` also when the order's group belongs to another subaccount (its Order Errors docs): taken as "gone" every time,
 *   each Send made a new group. A second such refusal within `ORDER_REFUSAL_REPLACE_MIN_MS` of the last order-driven replace keeps the group (no
 *   make, no read) and logs a fixed line;
 *   the order is refused as before. An order's own `order_group_not_found` replaces on every index: the order went to the market's own shard (Kenning's decision 39). Only the order path is capped: the feed's `deleted` and the start's check replace at once, and neither
 *   starts, consumes nor resets the window (they are Kalshi saying the group is gone, not an order's guess). The window runs on `now` (default
 *   `Date.now`): a clock set back after an order-driven replace (a negative time since it) lets the next refusal replace, which starts the
 *   window again, so a set-back clock costs at most one extra replace and never keeps a gone group.
 * - **An order's `not_found` is confirmed before it replaces the group.** The orders client gives `not_found` for any 404 whose code it does not
 *   know (an unknown market, a route Kalshi lacks, an HTML 404 in an incident), and a replaced group leaves main's order groups' file, so the kill switch
 *   could no longer trigger its resting orders. The keeper reads the group once (`orders.getGroup`, which names the trading account) and replaces
 *   only when that read answers not-found (`not_found` or `order_group_not_found`); a found group and a failed read keep it, with a fixed line.
 *   This holds on every index (Kenning's decision 39's amendment, after the check of 2026-11-23), and a found group that names another index is replaced (as at the start,
 *   the old one kept in main's list).
 *   Only a confirmation that leads to a replace consumes the window, the one that finds the group on another index included. No read is made inside the window, while the group is tripped, or while
 *   another check (the start's, or an earlier confirmation) runs. `order_group_not_found` is Kalshi's own word and replaces without a read.
 * - **The caps' lift (step 13b, KaDesk's decision 59 point 5) moves the group's limit.** While the caps are lifted (`capsLifted`) the group's limit is
 *   `LIFTED_GROUP_LIMIT` (100 contracts in any 15 s), else `GROUP_LIMIT`. A make while lifted makes the group at the lifted limit. `capsChanged()`
 *   (the lift began or ended) sets the held group's limit to the one in force (`updateGroupLimit`, the trading key): a raise or a lowering that
 *   fails is tried again with backoff (5 s, doubling to 300 s) until it succeeds, the lift changes, the group is replaced or the keeper stops. The
 *   timer re-checks the limit in force when it fires, so a retry never loosens a group after the lift ended (a raise that failed leaves the group
 *   at its old, lower limit, the safe side). The limit is never
 *   changed while there is no group, while the group is tripped or a press is under way (the kill switch's trigger is main's; stopping turning false
 *   brings the limit to the one in force), or after `stop()`. A held group read at the start whose limit is not known to be exactly `GROUP_LIMIT`
 *   (below it, above it, unreadable, or the read failed) while the caps hold (a lift ended by the app's quitting, or an older, lower limit) is set to
 *   it, raising or lowering, as the lift is never saved; a raise that fails leaves the group at its lower limit (the safe side) and is tried again. An update that
 *   ends after the group was replaced resyncs the new group, as the lift may have changed meanwhile. Kalshi triggers a group at once when the new limit is already reached: that arrives as the feed's `triggered` and is
 *   a trip as any other.
 * - **A trip while improvedbroccoli was closed (Kenning's decision 62).** `tripWhileClosed()` is the start-up check's word that fills which arrived while improvedbroccoli was closed could
 *   have tripped this slot's group: the keeper trips as for a live trip (the group held back, main told, again until a press is under way) but tells
 *   main `tripped('while-closed')`; a live trip tells `'live'`. A no-op when already tripped or stopped.
 * - **The status (Kenning's decision 62)** is `status()`, `onStatus` told on each change: `tripped` while the trip or a press (`stopping`) is set; else `none` while
 *   there is no group to use (none made or found yet, or one being made); else `live` once the group is known untripped (made in this run, the feed's `reset` or
 *   `created` for it, or stopping turning false: main resets the groups before it ends a press); else `checking` (a held group reused at the start). The
 *   start's read finding the group does not make it live: a read can't tell a tripped group.
 * - It never triggers, resets or deletes a group: those are main's (KaDesk's decision 30 point 5). It never throws.
 * - It logs fixed phrases only: never a group ID.
 */
import type { StoppingView } from '../gateway/stopping-state';
import type { PrivateGroupUpdate } from '../live/private-messages';
import { GROUP_ID, type GroupCreated, type GroupDone, type GroupRead, type OrderClient } from '../kalshi/orders';
import type { OrderGroupShardState } from '@improvedbroccoli/protocol';

/** Why a trip is told to main: the group tripped while improvedbroccoli ran, or the start-up check found it may have while improvedbroccoli was closed (Kenning's decision 62). */
export type TripWhy = 'live' | 'while-closed';

export interface GroupKeeperOptions {
  /** The exchange index of this slot (Kenning's decision 39): every make and limit update names it. */
  exchangeIndex: number;
  /** The group calls the keeper makes: a make, the reads of a group (the start's check, and the confirmation of an order's `not_found`) and the limit's update (step 13b). */
  orders: Pick<OrderClient, 'createGroup' | 'getGroup' | 'updateGroupLimit'>;
  /** Whether the caps are lifted (step 13b): asked at each make and each limit change. Absent, a throw or anything but exactly true: the caps hold. */
  capsLifted?: () => boolean;
  /** The core's stopping state (a kill switch press under way; decision 43), read-only. */
  stopping: StoppingView;
  /** `init`'s `groups`: the groups main holds for this environment, oldest first. Anything but a list of group IDs counts as none. */
  held: unknown;
  /** Tells main of a new group to save (`replaces`: the groups it replaces, undefined when none, never an empty list). */
  report: (id: string, replaces?: string[]) => void;
  /** Tells main the group tripped: main runs a press's steps (decision 43, 63a). */
  tripped: (why: TripWhy) => void;
  /** Called, inside a try/catch, whenever the answer of `status()` changes (Kenning's decision 62). */
  onStatus?: () => void;
  log: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  /** The clock for the order-refusal window, in milliseconds (default `Date.now`). */
  now?: () => number;
}

export interface GroupKeeper {
  /** The group a new order carries: only once main has saved it, and not while it is tripped. Undefined otherwise: then no order goes but an immediate close. */
  orderGroupId(): string | undefined;
  /**
   * Whether the keeper knows its group tripped (KaDesk's decision 31): true from the moment it learns of the trip (the feed's `triggered`, or an order
   * refused `exceeded_order_group_contracts_limit`) until stopping turning false ends it (main resets the groups before it ends a press). An immediate
   * close carries no group and needs none
   * (KaDesk's decision 12 point 2), but a tripped group refuses it (KaDesk's decision 15 point 1); the gateway asks this for a close (step 9e-i, KaDesk's decision 46).
   */
  isTripped(): boolean;
  /** Main's `order-group-saved`. */
  onSaved(id: unknown): void;
  /** An `order_group_updates` message of the private feed. */
  onUpdate(update: PrivateGroupUpdate): void;
  /** Kalshi refused an order that carried this group, with this code (the gateway's, step 9). */
  onOrderRefused(orderGroupId: string, code: string): void;
  /** The keys changed: a make that waits (for the keys or a retry timer) goes now, and the held group's check waiting for the read key runs. */
  keysChanged(): void;
  /** The caps' lift began or ended (step 13b): the held group's limit is raised to `LIFTED_GROUP_LIMIT` or lowered to `GROUP_LIMIT`, whichever `capsLifted` now says. */
  capsChanged(): void;
  /** The start-up check found fills that could have tripped the group while improvedbroccoli was closed: trips it as a live trip does, telling main `'while-closed'`. A no-op when tripped or stopped. */
  tripWhileClosed(): void;
  /** The group's state for the status line (Kenning's decision 62): tripped, none, live or checking. */
  status(): OrderGroupShardState;
  /** At shutdown: no more makes, reports or timers. */
  stop(): void;
}

/** KaDesk's decision 63: the limit is 3 contracts (0.01-contract units); KaDesk's decision 5's was 2. */
export const GROUP_LIMIT = 300;
/** KaDesk's decision 59 point 5: the limit while the caps are lifted, 100 contracts (0.01-contract units). */
export const LIFTED_GROUP_LIMIT = 10_000;
/** The wait before a change of the limit that failed is tried again, doubling up to the most. */
export const LIMIT_AGAIN_FIRST_MS = 5_000;
export const LIMIT_AGAIN_MAX_MS = 300_000;
/** How often an unsaved group, or an unanswered trip, is told to main again. */
export const REPORT_AGAIN_MS = 30_000;
/** The wait before a make is tried again, doubling up to the most. */
export const MAKE_AGAIN_FIRST_MS = 30_000;
export const MAKE_AGAIN_MAX_MS = 600_000;
/** The most groups `replaces` holds: the newest. */
export const REPLACES_MAX = 20;
/** KaDesk's decision 53 point 2: an order's `order_group_not_found` replaces the group at most once in this long. */
export const ORDER_REFUSAL_REPLACE_MIN_MS = 60_000;

export function createGroupKeeper(o: GroupKeeperOptions): GroupKeeper {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; nothing else depends on it
    }
  };
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  const now = o.now ?? Date.now;
  /** When an order's `order_group_not_found`, or `not_found` confirmed by a read, last replaced the group (KaDesk's decision 53 point 2); the feed's `deleted` and the start's check never set it. */
  let lastOrderReplaceAt: number | undefined;

  let id: string | undefined;
  let saved = false;
  /**
   * The groups the keeper reported (or held) and has since replaced, until the current group is saved: main may have saved any of them, even one
   * whose answer is still in flight. Newest last, at most `REPLACES_MAX`.
   */
  let replaced: string[] = [];
  let trip = false;
  let making = false;
  /** A key change came during a make: if that make ends refused locally or not made, it is tried again at once. */
  let keysChangedInMake = false;
  /** The held group still waits for its one check. */
  let checkNeeded = false;
  let checking = false;
  let stopped = false;
  let makeDelay = MAKE_AGAIN_FIRST_MS;
  let makeTimer: unknown;
  let reportTimer: unknown;
  let tripTimer: unknown;
  /** What the trip is told to main as, until a press is under way. */
  let tripWhy: TripWhy = 'live';
  /** The group is known untripped (made in this run, the feed's `reset` or `created` for it, or stopping turning false); a group reused at the start is not. */
  let known = false;
  let lastStatus: OrderGroupShardState = 'none';
  /** The limit the group is known to have (made at, or set to, it); undefined when unknown: a held group, or an update whose outcome is unknown. */
  let groupLimit: number | undefined;
  let updating = false;
  /** A limit change was skipped while the group was tripped or a press was under way: stopping turning false makes it. */
  let limitSkipped = false;
  let updateDelay = LIMIT_AGAIN_FIRST_MS;
  let updateTimer: unknown;

  const clear = (t: unknown): undefined => {
    if (t !== undefined) {
      try {
        clearTimer(t);
      } catch {
        // a timer that can't be cleared finds `stopped` or a changed state when it fires
      }
    }
    return undefined;
  };
  const later = (fn: () => void, ms: number): unknown => {
    try {
      return setTimer(fn, ms);
    } catch {
      log('order group: a timer could not be set');
      return undefined;
    }
  };

  // ---- the status (Kenning's decision 62)
  const computeStatus = (): OrderGroupShardState => (trip || stoppingNow() ? 'tripped' : id === undefined ? 'none' : known ? 'live' : 'checking');
  /** Tells `onStatus` when the answer of `status()` changed. */
  const notify = (): void => {
    const state = computeStatus();
    if (state === lastStatus) return;
    lastStatus = state;
    try {
      o.onStatus?.();
    } catch {
      log('order group: the status could not be told');
    }
  };

  // ---- the report of a new group, repeated until main has saved it
  const sendReport = (): void => {
    reportTimer = clear(reportTimer);
    if (stopped || id === undefined || saved) return;
    try {
      o.report(id, replaced.length > 0 ? [...replaced] : undefined);
    } catch {
      log('order group: the group could not be reported to main');
    }
    reportTimer = later(sendReport, REPORT_AGAIN_MS);
  };

  // ---- the group's limit while the caps are lifted (step 13b)
  /** Only exactly true counts as lifted: an absent option, a throw or any other answer is the caps holding. */
  const isLifted = (): boolean => {
    try {
      return o.capsLifted?.() === true;
    } catch {
      return false;
    }
  };
  const limitInForce = (): number => (isLifted() ? LIFTED_GROUP_LIMIT : GROUP_LIMIT);
  /** A stopping state that can't be read counts as stopping. */
  const stoppingNow = (): boolean => {
    try {
      return o.stopping.isStopping();
    } catch {
      return true;
    }
  };

  /**
   * Brings the held group's limit to the one in force. One update runs at a time; when it ends, a change of the lift meanwhile is acted on at
   * once. A raise or a lowering that fails is tried again with backoff; the timer re-checks the limit in force when it fires.
   */
  const syncLimit = async (): Promise<void> => {
    updateTimer = clear(updateTimer);
    if (stopped || id === undefined || updating) return;
    const target = limitInForce();
    if (groupLimit === target) return;
    if (trip || stoppingNow()) {
      limitSkipped = true;
      log('order group: the limit is not changed while the group is tripped or a press is under way; it is brought to the limit in force when the press ends');
      return;
    }
    const group = id;
    const holding = target === GROUP_LIMIT;
    updating = true;
    let done: GroupDone;
    try {
      done = await o.orders.updateGroupLimit(group, target, o.exchangeIndex);
    } catch {
      done = { kind: 'unknown' };
    }
    updating = false;
    if (stopped) return;
    if (id !== group) {
      // Replaced meanwhile: the new group was made at the limit in force then, and `updating` kept every sync out while this ran, so the limit in
      // force now is acted on (a no-op when there is no group yet, or the new group is at it).
      void syncLimit();
      return;
    }
    if (done.kind === 'done') {
      groupLimit = target;
      updateDelay = LIMIT_AGAIN_FIRST_MS;
      log(holding ? `order group: the limit is set to ${GROUP_LIMIT / 100} contracts (the caps hold)` : 'order group: the limit is raised to 100 contracts (the caps are lifted)');
    } else {
      // An outcome that is not known leaves the limit unknown; a refusal or a not-found changed nothing.
      if (done.kind === 'unknown') groupLimit = undefined;
      const why =
        done.kind === 'refused' ? `Kalshi refused it (${done.status} ${done.code})` : done.kind === 'not-found' ? `Kalshi says not found (${done.code})` : 'the outcome is not known';
      log(
        holding
          ? `order group: the limit could not be set to ${GROUP_LIMIT / 100} contracts (${why}); trying again later`
          : `order group: the limit could not be raised (${why}); trying again later`,
      );
    }
    if (limitInForce() !== target) {
      // The lift changed while this ran: the limit in force now is acted on at once.
      updateDelay = LIMIT_AGAIN_FIRST_MS;
      void syncLimit();
      return;
    }
    if (done.kind !== 'done') {
      const wait = updateDelay;
      updateDelay = Math.min(updateDelay * 2, LIMIT_AGAIN_MAX_MS);
      updateTimer = later(() => void syncLimit(), wait);
    }
  };

  // ---- making a group
  const make = async (): Promise<void> => {
    if (stopped || making || id !== undefined) return;
    making = true;
    keysChangedInMake = false;
    makeTimer = clear(makeTimer);
    // A group made while the caps are lifted is made at the lifted limit.
    const limit = limitInForce();
    let made: GroupCreated;
    try {
      made = await o.orders.createGroup(limit, o.exchangeIndex);
    } catch {
      made = { kind: 'unknown' };
    }
    making = false;
    if (stopped || id !== undefined) return;
    if (made.kind === 'created') {
      const keysChanged = keysChangedInMake;
      keysChangedInMake = false;
      id = made.orderGroupId;
      saved = false;
      known = true;
      groupLimit = limit;
      makeDelay = MAKE_AGAIN_FIRST_MS;
      log(`order group: a group is made (a limit of ${limit / 100} contracts); main is to save it`);
      notify();
      sendReport();
      if (limitInForce() !== limit) {
        // The caps' lift changed while the make ran: the new group is brought to the limit now in force.
        updateDelay = LIMIT_AGAIN_FIRST_MS;
        void syncLimit();
      }
      if (keysChanged) {
        // The keys changed while this make ran, so the group may have been made in the account of the old keys: it is checked once, as a held one is.
        checkNeeded = true;
        log('order group: the keys changed during the make; the new group is checked');
        void checkHeld();
      }
      return;
    }
    let local = false;
    if (made.kind === 'refused' && made.status === 0) {
      // Refused locally: no trading key, a simulated run. Nothing went; a change of the keys tries again.
      local = true;
      log(`order group: none is made (${made.code})`);
    } else {
      log(made.kind === 'refused' ? `order group: Kalshi refused the group (${made.status} ${made.code}); trying again later` : 'order group: the group may not have been made; trying again later');
    }
    if (keysChangedInMake) {
      // The keys changed while this make ran, so its answer may be of the old keys: once more at once, with the wait starting over.
      keysChangedInMake = false;
      makeDelay = MAKE_AGAIN_FIRST_MS;
      log('order group: the keys changed during the make; trying again at once');
      void make();
      return;
    }
    if (local) return;
    const wait = makeDelay;
    makeDelay = Math.min(makeDelay * 2, MAKE_AGAIN_MAX_MS);
    makeTimer = later(() => void make(), wait);
  };

  /** The group is gone on Kalshi: another is made, and reported as replacing it (`keepOld`: Kalshi has it, on another index; it is not reported as replaced). */
  const replace = (why: string, opts?: { keepOld?: boolean }): void => {
    if (id === undefined) return;
    log(`order group: ${why}; another is made`);
    // Every group replaced goes in the list, saved or not: main may have saved one whose answer is still in flight. Not one that Kalshi says exists
    // (`keepOld`: a group on another index may hold orders): it stays in main's list, so the kill switch still triggers, resets and sweeps it.
    if (opts?.keepOld !== true && !replaced.includes(id)) {
      replaced.push(id);
      if (replaced.length > REPLACES_MAX) replaced = replaced.slice(replaced.length - REPLACES_MAX);
    }
    id = undefined;
    saved = false;
    known = false;
    checkNeeded = false;
    groupLimit = undefined;
    updateTimer = clear(updateTimer);
    reportTimer = clear(reportTimer);
    notify();
    void make();
  };

  // ---- the reads of the group: the start's check, and the confirmation of an order's `not_found`
  /** One read of the group, with `checking` set while it runs (so two reads never run at once); a read that throws is a failed one. */
  const readGroup = async (target: string): Promise<GroupRead> => {
    checking = true;
    let read: GroupRead;
    try {
      read = await o.orders.getGroup(target);
    } catch {
      read = { kind: 'failed', code: 'unreadable' };
    }
    checking = false;
    return read;
  };

  /** A found group that names an exchange index other than the slot's (one that names none is taken as the slot's). */
  const onAnotherIndex = (read: GroupRead): boolean =>
    read.kind === 'ok' && typeof read.group.exchangeIndex === 'number' && read.group.exchangeIndex !== o.exchangeIndex;

  // ---- the one check of a held group
  /**
   * The held group's limit is not known to be exactly `GROUP_LIMIT` (a lift that ended with the app left it raised, the lift is never saved; or an
   * older, lower limit): while the caps hold it is set to the limit in force now, raised or lowered. Setting a group already at the limit is
   * harmless; the trip and press guards are `syncLimit`'s.
   */
  const setHeld = (): void => {
    if (isLifted()) return;
    log(`order group: the limit of the group main holds is not ${GROUP_LIMIT / 100} contracts while the caps hold; it is set to ${GROUP_LIMIT / 100}`);
    updateDelay = LIMIT_AGAIN_FIRST_MS;
    void syncLimit();
  };
  /** Asks Kalshi once whether the group main holds still exists. The group stays in use while it runs. */
  const checkHeld = async (): Promise<void> => {
    if (stopped || !checkNeeded || checking || id === undefined || trip) return;
    const target = id;
    const read = await readGroup(target);
    // Replaced, stopped or tripped meanwhile: the answer is of no use.
    if (stopped || !checkNeeded || id !== target) return;
    if (read.kind === 'ok' && onAnotherIndex(read)) {
      checkNeeded = false;
      replace('the group main holds is on another exchange index', { keepOld: true });
    } else if (read.kind === 'ok') {
      checkNeeded = false;
      log('order group: Kalshi still has the group main holds');
      const seen = read.group.contractsLimit;
      if (seen !== GROUP_LIMIT) setHeld();
    } else if (read.kind === 'not-found') {
      checkNeeded = false;
      if (read.code === 'order_group_not_found') replace('Kalshi no longer has the group');
      // The reads name the trading account: a plain `not_found` is Kalshi's answer for a group of another account (a group main holds from the primary account).
      else if (read.code === 'not_found') replace('the group main holds is not in the trading account');
      else {
        log(`order group: the check of the group main holds found no group, but not as "not found" (${String(read.code)}); the group stays in use`);
        // Its limit is not known either: an earlier run's raised group must not stay raised.
        setHeld();
      }
    } else if (read.code === 'no-read-key' || read.code === 'synthetic') {
      log(`order group: the group main holds is not checked yet (${read.code}); it is checked when the keys change`);
    } else {
      checkNeeded = false;
      log(`order group: the check of the group main holds failed (${String(read.code)}); the group stays in use`);
      // Its limit is not known: an earlier run's raised group must not stay raised.
      setHeld();
    }
  };

  /**
   * An order carrying the group was refused `not_found`, which the orders client also gives for a 404 of another kind: the group is read once, and
   * replaced only when that read says it is not found. Shares `checking` with the start's check, so two reads never run at once.
   */
  const confirmOrderNotFound = async (): Promise<void> => {
    if (stopped || checking || id === undefined || trip) return;
    const target = id;
    const read = await readGroup(target);
    // Stopped, tripped or replaced meanwhile: the answer is of no use.
    if (stopped || trip || id !== target) return;
    if (read.kind === 'ok' && onAnotherIndex(read)) {
      // The window is consumed here too: repeated order `not_found`s never make a group each.
      lastOrderReplaceAt = now();
      replace('a group read after an order was refused not_found is on another exchange index', { keepOld: true });
      return;
    }
    if (read.kind === 'not-found' && (read.code === 'not_found' || read.code === 'order_group_not_found')) {
      // Only a confirmation that leads to a replace consumes the window.
      lastOrderReplaceAt = now();
      replace('an order carrying the group was refused not_found and the group is not found in the trading account');
      return;
    }
    // The group is kept. A check of the held group that came while this read ran was skipped: it runs now.
    log('order group: an order was refused not_found, but the group was not found gone; the group is kept');
    void checkHeld();
  };

  // ---- a trip
  const tellTripped = (): void => {
    tripTimer = clear(tripTimer);
    if (stopped || !trip || o.stopping.isStopping()) return;
    try {
      o.tripped(tripWhy);
    } catch {
      log('order group: the trip could not be told to main');
    }
    tripTimer = later(tellTripped, REPORT_AGAIN_MS);
  };
  const tripNow = (line: string, why: TripWhy): void => {
    if (trip) return;
    trip = true;
    tripWhy = why;
    checkNeeded = false; // never a check after a trip (KaDesk's decision 31)
    log(line);
    notify();
    tellTripped();
  };

  let unlisten: () => void = () => undefined;
  try {
    unlisten = o.stopping.onChange((on) => {
      if (on) {
        tripTimer = clear(tripTimer); // a press is under way: the trip is told
        notify();
        return;
      }
      if (trip) {
        trip = false;
        tripTimer = clear(tripTimer);
        log('order group: the end of a press ends the trip');
      }
      known = true; // main resets the groups before it ends a press
      notify();
      // A limit change that was skipped while tripped or stopping is made now.
      if (limitSkipped) {
        limitSkipped = false;
        updateDelay = LIMIT_AGAIN_FIRST_MS;
        void syncLimit();
      }
    });
  } catch {
    log('order group: the stopping state could not be followed');
  }

  // ---- the start: the newest group main holds, or a new one
  const held = Array.isArray(o.held) ? o.held : [];
  if (o.held !== undefined && !Array.isArray(o.held)) log('order group: the groups main holds could not be read; counted as none');
  const usable = held.filter((g): g is string => typeof g === 'string' && GROUP_ID.test(g));
  if (usable.length < held.length) log('order group: a group main holds is not of the expected form; it is not used');
  if (usable.length > 0) {
    id = usable[usable.length - 1];
    saved = true;
    log('order group: the group main holds is used');
    checkNeeded = true;
    void checkHeld();
  } else {
    void make();
  }
  lastStatus = computeStatus(); // the start's own state is read by `status()`, not announced

  return {
    orderGroupId: () => (!stopped && id !== undefined && saved && !trip ? id : undefined),
    isTripped: () => trip,
    onSaved(savedId) {
      if (stopped || typeof savedId !== 'string' || savedId !== id || saved) return;
      saved = true;
      replaced = [];
      reportTimer = clear(reportTimer);
      log('order group: main saved the group; orders may carry it');
    },
    onUpdate(update) {
      if (stopped || id === undefined || update?.orderGroupId !== id) return;
      if (update.eventType === 'triggered') {
        if (o.stopping.isStopping()) log("order group: triggered while stopping (the kill switch's trigger)");
        else tripNow('order group: the group tripped (the feed says triggered); main is told to run a press', 'live');
      } else if (update.eventType === 'deleted') {
        replace('Kalshi deleted the group');
      } else if (update.eventType === 'reset' || update.eventType === 'created') {
        known = true; // the feed says the group is untripped
        notify();
      }
    },
    onOrderRefused(orderGroupId, code) {
      if (stopped || id === undefined || orderGroupId !== id) return;
      if (code === 'exceeded_order_group_contracts_limit') {
        if (!o.stopping.isStopping()) tripNow('order group: the group tripped (an order in it was refused: the group is triggered); main is told to run a press', 'live');
      } else if (code === 'order_group_not_found' || code === 'not_found') {
        // Both codes share one window. Kalshi answers `not_found` also when the order's group belongs to another subaccount, and the orders client
        // gives it for any 404 with a code it does not know.
        const at = now();
        const since = lastOrderReplaceAt === undefined ? -1 : at - lastOrderReplaceAt;
        if (since >= 0 && since < ORDER_REFUSAL_REPLACE_MIN_MS) {
          log('order group: an order was refused order_group_not_found or not_found again within a minute; the group is kept (an order on another exchange index?)');
          return;
        }
        if (code === 'not_found') {
          // Kalshi's `not_found` is also an unknown market or route: read the group before replacing it (only a replace consumes the window).
          if (trip || checking) log('order group: an order was refused not_found; the group is kept (no check while it is tripped or another check runs)');
          else void confirmOrderNotFound();
          return;
        }
        lastOrderReplaceAt = at;
        replace('Kalshi no longer has the group');
      }
    },
    keysChanged() {
      if (stopped) return;
      if (id !== undefined) {
        void checkHeld(); // the read key arrives after `init`
        if (updateTimer !== undefined) {
          // A change of the limit that waits to be tried again goes now, with the wait starting over.
          updateDelay = LIMIT_AGAIN_FIRST_MS;
          void syncLimit();
        }
        return;
      }
      if (making) {
        keysChangedInMake = true; // not lost: the make's end acts on it
        return;
      }
      // Waiting for the keys or for a retry timer: now, with the wait starting over.
      makeTimer = clear(makeTimer);
      makeDelay = MAKE_AGAIN_FIRST_MS;
      void make();
    },
    capsChanged() {
      if (stopped) return;
      updateDelay = LIMIT_AGAIN_FIRST_MS;
      void syncLimit();
    },
    tripWhileClosed() {
      if (stopped || trip) return;
      tripNow('order group: the group may have tripped while improvedbroccoli was closed; main is told to run a press', 'while-closed');
    },
    status: computeStatus,
    stop() {
      stopped = true;
      makeTimer = clear(makeTimer);
      updateTimer = clear(updateTimer);
      reportTimer = clear(reportTimer);
      tripTimer = clear(tripTimer);
      try {
        unlisten();
      } catch {
        // stale by `stopped`
      }
    },
  };
}
