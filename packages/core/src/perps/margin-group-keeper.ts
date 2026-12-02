/**
 * The app's margin order group (GUARDED: the money path; the perps phase's step 5d-3; decisions 40 and 44, the owner's 78a and 83a;
 * docs/perps-gateway.md, "5d-3: the start and the margin group"). One group for both perps markets, at `MARGIN_GROUP_LIMIT` (100
 * contracts per 15 s). Every perps entry carries it, and with none there is no entry: the entry part refuses it (`no-order-group`).
 * It follows the event keeper's rules (order-group/group-keeper.ts), kept to one group: no exchange index, no caps' lift; its trip is told
 * to main as the event keeper's is, and its trigger and reset at a press are main's (decision 52's 142a). Two more of its rules are left out, as
 * both fail closed: a group made while the keys changed isn't checked again, and an order refused for its group doesn't replace it
 * (entries in it are refused, and the log tells). Like the gateway it does no I/O of its own: step 5e wires it.
 *
 * - **In the app's perps subaccount** (decisions 49 and 50, the owner's 122a): every create and read names `subaccount()`, the numbered
 *   perps subaccount (1 to 63) the app's perps trade in. With none (anything but 1 to 63), nothing is made or checked and `groupId()` is
 *   undefined; the start waits, and goes on at the key change that brings one (the number comes with the keys). A group is carried only
 *   while `subaccount()` is the one it was made or checked in; a key change that brings another subaccount replaces it. The group made
 *   earlier in the primary account is left empty.
 * - **One group, kept across runs.** Main holds its ID in its order groups file, marked as the margin group, and hands it over in `init`
 *   (`marginGroup`). A held group is used at once (main saved it in an earlier run) while its one check at the start runs. Anything but
 *   a group ID of the margin order client's form counts as none.
 * - **The start's check** (`orders.getGroup`: the read key, naming the app's subaccount): found there, the group is kept (a limit other
 *   than `MARGIN_GROUP_LIMIT` is logged, and kept: a change of the caps is the owner's). Kalshi's not-found in this one (a group read
 *   names no owning subaccount) makes a new one in the app's subaccount, reported as replacing it: the group main held
 *   before 122a was made in the primary, and an order in the app's subaccount can't carry it. The not-found is `order_group_not_found`
 *   (also a group of another subaccount, Kalshi's Order Errors page), or a plain `not_found` (production's answer for a group a read
 *   couldn't find, and demo's for a group of the primary read in a subaccount, docs/kalshi-facts.md; the client gives it for a 404 whose
 *   code it doesn't know too, so the start-up covers the held group as well as the new one). A 404 with any other code, and a read that
 *   fails, leave it in use. A read refused locally (`no-read-key`, `synthetic`: nothing was asked) is made again when the keys change,
 *   and at once if they changed while it ran.
 * - **While main can't read its order groups file** (`heldUnknown`, init's `marginGroupUnknown`; the owner's 96a), nothing is made or
 *   checked: the file may hold a group whose resting entries are still the app's. `onHeldKnown` gives what the file holds once main has
 *   read it (`margin-group-known`), and the start goes on from there as it would have with that group held, or with none. Until then
 *   `groupId()` is undefined, so no entry goes.
 * - **With none held, one is made** (`orders.createGroup` in the app's subaccount: the trading key, sent once by the client) and reported to main
 *   (`margin-group`), and the report is repeated every `REPORT_AGAIN_MS` until main says it is saved (`onSaved` with that ID; one for
 *   another ID changes nothing). A group made is carried by no entry until then, so main can always trigger the group an entry carries.
 * - **A make that fails:** one Kalshi refuses (a status other than 0), or whose outcome is unknown, is tried again after
 *   `MAKE_RETRY_FIRST_MS`, the wait doubling up to `MAKE_RETRY_MAX_MS`. An unknown make may leave an empty group on Kalshi: it holds no
 *   order and nothing uses it. One refused locally (status 0: no trading key, a simulated run; nothing sent) waits for the keys to
 *   change. A key change cuts a retry's wait short (the wait starts over), and one that comes while a make runs isn't lost: a make that
 *   then ends without a group is tried again at once. One make at a time.
 * - **The margin feed** (`onGroupUpdate`): `triggered` for the current group holds it back from entries until a `reset` for it; `deleted`
 *   for it makes a new one, reported as replacing it. Updates for any other group, and its `created` and `limit_updated`, change nothing.
 * - **A trip** (decision 52's 142a, as the event groups' 63a): `triggered` while no press is under way (`stopping` unset) means Kalshi
 *   is cancelling the group's orders: the keeper tells main (`tripped`), which runs a press, and tells it again every `REPORT_AGAIN_MS`
 *   while no press is under way. While stopping, a `triggered` is main's own trigger (the kill switch's) and no trip. Main triggers and
 *   resets the margin group with the event groups and resets them before it ends a press, so a press's end (stopping turning false)
 *   ends the trip and the hold: a missed feed `reset` can't hold entries back for the rest of the run. Only a press's end ends a trip,
 *   as the event keeper's (a feed `reset` or the group gone ends the hold, not the trip), so a trip told is always followed by a press.
 *   An entry refused `exceeded_order_group_contracts_limit` (`onOrderRefused`, 150a) is the group triggered too, as the event keeper's
 *   (KaDesk's decision 31): a press ended with the group still triggered on Kalshi would otherwise refuse entries until the next press.
 * - **`groupId()`** is the current group while main has saved it (or held it at the start), the feed hasn't reported it triggered, and
 *   `subaccount()` is the one it is in; else undefined. `replaces` in a report is the group found gone.
 * - **`stop()`** ends it: no make, read, report or timer after it, and an answer still on its way changes nothing.
 * - It never triggers, resets or deletes a group (main's, at a press: decision 52). Nothing here throws. Lines are fixed phrases with Kalshi's
 *   code words at most: never a group ID.
 */
import type { StoppingView } from '../gateway/stopping-state';
import type { MarginGroupCreated, MarginGroupRead, MarginOrderClient } from '../kalshi/orders-margin';

/** Decision 40: 100 contracts per 15 s, in 0.01-contract units. */
export const MARGIN_GROUP_LIMIT = 10_000;
/** How often an unsaved group is reported to main again. */
export const REPORT_AGAIN_MS = 30_000;
/** The wait before a make that failed is tried again, doubling up to the most. */
export const MAKE_RETRY_FIRST_MS = 30_000;
export const MAKE_RETRY_MAX_MS = 600_000;

export interface MarginGroupKeeperOptions {
  orders: Pick<MarginOrderClient, 'createGroup' | 'getGroup'>;
  /** init's marginGroup, as received (anything but a group ID of the client's form counts as none). */
  held: unknown;
  /** init's marginGroupUnknown (96a): main couldn't read its file; `start` waits for `onHeldKnown`. Anything but a plain false or undefined waits. */
  heldUnknown?: unknown;
  /** The app's perps subaccount (1 to 63; decision 50's 122a), asked at each create, read and `groupId()`. Anything else is none. */
  subaccount: () => number | undefined;
  /** Tells main of a new group (`margin-group`), with the one it replaces. */
  report: (id: string, replaces?: string) => void;
  /** The core's stopping state (a press of the kill switch under way; decision 43), read-only. */
  stopping: StoppingView;
  /** Tells main the group tripped (`order-group-tripped`): main runs a press (decision 52's 142a). */
  tripped: () => void;
  log: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface MarginGroupKeeper {
  /** Once: checks the held group (getGroup) or makes one; while the held group is unknown (96a), waits for `onHeldKnown`. */
  start(): void;
  /** Main read its file (96a, `margin-group-known`): what it holds, or undefined for none. Only the first, and only while the start waits. */
  onHeldKnown(id: unknown): void;
  /** Main saved this group (`margin-group-saved`). */
  onSaved(id: unknown): void;
  /** The margin feed's group update: `triggered` for the group holds it back until `reset`; `deleted` makes a new one. */
  onGroupUpdate(u: unknown): void;
  /**
   * An entry Kalshi refused, with its code (decision 52's 150a): `exceeded_order_group_contracts_limit` means the group is triggered on
   * Kalshi, so it is held back and, outside a press, is a trip, as the feed's `triggered`. Any other code changes nothing.
   */
  onOrderRefused(code: unknown): void;
  /**
   * The keys changed: a start waiting for the app's subaccount goes on once there is one; a group in another subaccount than the one now
   * given is replaced; a make refused locally (no trading key, a simulated run) is tried again; a retry wait is cut short.
   */
  onKeysChanged(): void;
  /** The group perps entries carry: one main has saved (or held at start and the check didn't find gone), in the app's subaccount, and the feed hasn't reported triggered; else undefined. Never throws. */
  groupId(): string | undefined;
  /**
   * The current group, triggered or not, saved or not (undefined when there is none, or after `stop()`): what a press's sweep looks for
   * (decision 52's 143a), since `groupId()` is undefined while the press's own trigger holds it back.
   */
  currentGroup(): string | undefined;
  /** Ends it: no make, read, report or timer after this. */
  stop(): void;
}

/** A group ID of the margin order client's form (orders-margin.ts's `KALSHI_ID`: what it sends and reads). */
const GROUP_ID_FORM = /^[A-Za-z0-9_-]{1,200}$/;
const isGroupId = (v: unknown): v is string => typeof v === 'string' && GROUP_ID_FORM.test(v);
/** A code goes into a line only as a plain word (the client's codes are); anything else is "other". */
const PLAIN_WORD = /^[a-z][a-z_-]{0,60}$/;
const word = (v: unknown): string => (typeof v === 'string' && PLAIN_WORD.test(v) ? v : 'other');
const statusText = (v: unknown): string => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : 'no status');
/** A numbered perps subaccount: Kalshi numbers them 1 to 63 (0 is the primary). */
const isSubaccount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 63;

export function createMarginGroupKeeper(o: MarginGroupKeeperOptions): MarginGroupKeeper {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; nothing depends on it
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

  let started = false;
  let stopped = false;
  /** The start waits for main to read its file (96a). */
  let waitingForHeld = false;
  /** The start waits for the app's subaccount (122a), with what main holds. */
  let waitingForAccount = false;
  let heldWaiting: unknown;
  /** The subaccount the current group was made or checked in. */
  let groupAccount: number | undefined;
  /** The current group: held at the start, or made in this run. */
  let id: string | undefined;
  /** Main has saved the current group (a held one was saved in an earlier run). Cleared, with `triggered`, when the group goes. */
  let saved = false;
  /** The feed said the current group is triggered, and hasn't said reset since (nor has a press ended since). */
  let triggered = false;
  /** The group tripped outside a press: main is told until a press is under way. */
  let trip = false;
  let tripTimer: unknown;
  /** The group last found gone: the reports of its replacement name it. */
  let replaces: string | undefined;
  let making = false;
  /** A key change came during a make: if the make ends without a group, it is tried again at once. */
  let keysChangedInMake = false;
  let makeDelay = MAKE_RETRY_FIRST_MS;
  let makeTimer: unknown;
  let reportTimer: unknown;
  let checking = false;
  /** The held group's check was refused locally (nothing asked): it runs when the keys change. */
  let checkWaits = false;
  /** A key change came during the check: if it ends refused locally, it runs again at once. */
  let keysChangedInCheck = false;

  const accountNow = (): number | undefined => {
    const a = o.subaccount();
    return isSubaccount(a) ? a : undefined;
  };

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
      log('margin group: a timer could not be set');
      return undefined;
    }
  };
  /** Runs a step whose own guards catch every failure; a throw that still escapes is caught here, never left unhandled. */
  const go = (step: () => Promise<void>): void => {
    step().catch(() => log('margin group: an unexpected failure was caught'));
  };

  // ---- the report of a new group, repeated until main has saved it
  const sendReport = (): void => {
    reportTimer = clear(reportTimer);
    if (stopped || id === undefined || saved) return;
    try {
      if (replaces === undefined) o.report(id);
      else o.report(id, replaces);
    } catch {
      log('margin group: the group could not be reported to main');
    }
    // A report that stopped it, saved it or replaced the group (none does today) sets no timer.
    if (stopped || id === undefined || saved) return;
    reportTimer = later(sendReport, REPORT_AGAIN_MS);
  };

  // ---- making a group
  const make = async (): Promise<void> => {
    // A retry timer that fires late (its clear lost) finds a make under way or a group made.
    if (stopped || making || id !== undefined) return;
    const account = accountNow();
    if (account === undefined) {
      log('margin group: none is made (the app has no perps subaccount); one is made when the keys change');
      return;
    }
    making = true;
    let made: MarginGroupCreated;
    try {
      made = await o.orders.createGroup(MARGIN_GROUP_LIMIT, { subaccount: account });
    } catch {
      made = { kind: 'unknown' };
    }
    making = false;
    if (stopped) return;
    const keysChanged = keysChangedInMake;
    keysChangedInMake = false;
    if (made?.kind === 'created' && isGroupId(made.orderGroupId)) {
      // Not saved and not triggered: the start and `replace` leave both false while there is no group.
      // The client gives `created` only when the answer names the account asked for.
      id = made.orderGroupId;
      groupAccount = account;
      makeDelay = MAKE_RETRY_FIRST_MS;
      log('margin group: a group is made; main is to save it');
      sendReport();
      // The keys brought another subaccount while it was made: the group can't carry orders there, so one is made in it.
      const now = accountNow();
      if (now !== undefined && now !== account) replace("margin group: the app's perps subaccount changed; another group is made in it");
      return;
    }
    let local = false;
    if (made?.kind === 'refused' && made.status === 0) {
      local = true;
      log(`margin group: none is made (${word(made.code)}); one is made when the keys change`);
    } else if (made?.kind === 'refused') {
      log(`margin group: Kalshi refused the group (${statusText(made.status)} ${word(made.code)}); trying again later`);
    } else if (made?.kind === 'created') {
      log('margin group: the group made has no usable ID; trying again later');
    } else {
      log('margin group: the group may not have been made; trying again later');
    }
    if (keysChanged) {
      makeDelay = MAKE_RETRY_FIRST_MS;
      log('margin group: the keys changed during the make; trying again at once');
      go(make);
      return;
    }
    if (local) return;
    const wait = makeDelay;
    makeDelay = Math.min(makeDelay * 2, MAKE_RETRY_MAX_MS);
    makeTimer = later(() => go(make), wait);
  };

  /** The current group is gone on Kalshi: another is made, and reported as replacing it. */
  const replace = (line: string): void => {
    if (id === undefined) return;
    log(line);
    replaces = id;
    id = undefined;
    groupAccount = undefined;
    saved = false;
    triggered = false;
    checkWaits = false;
    reportTimer = clear(reportTimer);
    go(make);
  };

  // ---- a trip (decision 52's 142a)
  /** Whether a press is under way: anything but a plain false counts as one, as the stopping state's own rule. */
  const stoppingNow = (): boolean => o.stopping.isStopping() !== false;
  /** The group is triggered on Kalshi (the feed's word, or an entry refused for its limit): held back, and outside a press a trip told to main. */
  const noteTriggered = (line: string): void => {
    if (!triggered) {
      triggered = true;
      log(line);
    }
    // A press under way triggered it (main's own trigger): no trip.
    if (trip || stoppingNow()) return;
    trip = true;
    log('margin group: the group tripped outside a press; main is told, and runs one');
    tellTripped();
  };
  /** Tells main of the trip, and again every REPORT_AGAIN_MS while no press is under way. */
  const tellTripped = (): void => {
    tripTimer = clear(tripTimer);
    if (stopped || !trip || stoppingNow()) return;
    try {
      o.tripped();
    } catch {
      log('margin group: the trip could not be told to main');
    }
    tripTimer = later(tellTripped, REPORT_AGAIN_MS);
  };
  let unlisten: () => void = () => undefined;
  try {
    unlisten = o.stopping.onChange((on) => {
      if (stopped) return;
      if (on) {
        tripTimer = clear(tripTimer); // a press is under way: the trip is told
        return;
      }
      // Main resets the margin group, with the event groups, before it ends a press.
      if (trip) {
        trip = false;
        tripTimer = clear(tripTimer);
        log('margin group: the end of a press ends the trip');
      }
      if (triggered) {
        triggered = false;
        log('margin group: the end of a press reset the group; entries may carry it');
      }
    });
  } catch {
    log("margin group: the press's state could not be followed");
  }

  // ---- the one check of a held group (run only while none runs: `start` and `onKeysChanged` see to it)
  const check = async (target: string, account: number): Promise<void> => {
    checking = true;
    checkWaits = false;
    let read: MarginGroupRead;
    try {
      read = await o.orders.getGroup(target, { subaccount: account });
    } catch {
      read = { kind: 'failed', code: 'unreadable' };
    }
    checking = false;
    const keysChanged = keysChangedInCheck;
    keysChangedInCheck = false;
    // Stopped, or the group replaced meanwhile (the feed's `deleted`, another subaccount): the answer is of no use.
    if (stopped || id !== target || groupAccount !== account) return;
    if (read?.kind === 'ok') {
      log('margin group: Kalshi still has the group main holds');
      const limit = read.group?.contractsLimit;
      if (typeof limit === 'number' && limit !== MARGIN_GROUP_LIMIT) {
        log("margin group: the group main holds has another limit than decision 40's; it stays in use");
      }
    } else if (read?.kind === 'not-found' && (read.code === 'order_group_not_found' || read.code === 'not_found')) {
      replace('margin group: Kalshi no longer has the group main holds; another is made');
    } else if (read?.kind === 'not-found') {
      log(`margin group: the check of the group main holds found no group, but not as "not found" (${word(read.code)}); the group stays in use`);
    } else if (read?.kind === 'failed' && (read.code === 'no-read-key' || read.code === 'synthetic')) {
      if (keysChanged) {
        log(`margin group: the group main holds is not checked yet (${read.code}); the keys changed meanwhile, so it is checked again at once`);
        go(() => check(target, account));
      } else {
        checkWaits = true;
        log(`margin group: the group main holds is not checked yet (${read.code}); it stays in use and is checked when the keys change`);
      }
    } else {
      log(`margin group: the check of the group main holds failed (${word(read?.kind === 'failed' ? read.code : undefined)}); the group stays in use`);
    }
  };

  /** The start with `held` as main holds it: the held group used and checked, or one made. */
  const begin = (held: unknown): void => {
    const account = accountNow();
    if (account === undefined) {
      waitingForAccount = true;
      heldWaiting = held;
      log('margin group: the app has no perps subaccount yet; no group is made or checked until it has');
      return;
    }
    waitingForAccount = false;
    heldWaiting = undefined;
    if (isGroupId(held)) {
      const kept = held;
      id = kept;
      groupAccount = account;
      saved = true;
      log('margin group: the group main holds is used; it is checked');
      go(() => check(kept, account));
      return;
    }
    log(
      held === undefined || held === null
        ? 'margin group: main holds none; one is made'
        : 'margin group: the group main holds is not of the expected form; one is made',
    );
    go(make);
  };

  return {
    start() {
      if (stopped || started) return;
      started = true;
      let unknown: unknown;
      try {
        unknown = o.heldUnknown;
      } catch {
        unknown = true; // fail closed: wait
      }
      let held: unknown;
      try {
        held = o.held;
      } catch {
        held = undefined;
      }
      if (unknown !== undefined && unknown !== false) {
        waitingForHeld = true;
        log('margin group: main could not read its order groups file yet; no group is made until it has');
        return;
      }
      begin(held);
    },
    onHeldKnown(heldId) {
      if (stopped || !waitingForHeld) return;
      waitingForHeld = false;
      log('margin group: main has read its order groups file');
      begin(heldId);
    },
    onSaved(savedId) {
      // With no group, a save of nothing must not count: the next group made would be carried unsaved.
      if (stopped || id === undefined || savedId !== id || saved) return;
      saved = true;
      reportTimer = clear(reportTimer);
      log('margin group: main saved the group; entries may carry it');
    },
    onGroupUpdate(u) {
      // With no group, an update naming none must not count: the next group made would start triggered.
      if (stopped || id === undefined) return;
      let eventType: unknown;
      let groupOf: unknown;
      try {
        if (typeof u !== 'object' || u === null) return;
        const r = u as Record<string, unknown>;
        groupOf = r.orderGroupId;
        eventType = r.eventType;
      } catch {
        return;
      }
      if (groupOf !== id) return;
      if (eventType === 'triggered') {
        noteTriggered('margin group: the feed says the group is triggered; entries carry none until it is reset');
      } else if (eventType === 'reset') {
        if (!triggered) return;
        triggered = false;
        log('margin group: the feed says the group is reset; entries may carry it');
      } else if (eventType === 'deleted') {
        replace('margin group: the feed says Kalshi deleted the group; another is made');
      }
    },
    onOrderRefused(code) {
      if (stopped || id === undefined || code !== 'exceeded_order_group_contracts_limit') return;
      noteTriggered("margin group: an entry was refused for the group's limit; entries carry none until a press resets it");
    },
    onKeysChanged() {
      // While the start waits for main's file (96a), a key change makes nothing.
      if (stopped || !started || waitingForHeld) return;
      if (waitingForAccount) {
        if (accountNow() === undefined) return;
        log("margin group: the app's perps subaccount is known");
        begin(heldWaiting);
        return;
      }
      if (id !== undefined) {
        const account = accountNow();
        if (account !== undefined && account !== groupAccount) {
          replace("margin group: the app's perps subaccount changed; another group is made in it");
          return;
        }
        // A held group's check refused locally runs now; one under way runs again if it ends refused locally.
        const target = id;
        const checkAccount = groupAccount;
        if (checking) keysChangedInCheck = true;
        else if (checkWaits && checkAccount !== undefined) go(() => check(target, checkAccount));
        return;
      }
      if (making) {
        keysChangedInMake = true; // not lost: the make's end acts on it
        return;
      }
      // Waiting for the keys or for a retry timer: now, with the wait starting over.
      makeTimer = clear(makeTimer);
      makeDelay = MAKE_RETRY_FIRST_MS;
      go(make);
    },
    // `saved` is never true without a group, nor `groupAccount` undefined with one.
    groupId: () => (!stopped && saved && !triggered && id !== undefined && accountNow() === groupAccount ? id : undefined),
    currentGroup: () => (stopped ? undefined : id),
    stop() {
      stopped = true;
      makeTimer = clear(makeTimer);
      reportTimer = clear(reportTimer);
      tripTimer = clear(tripTimer);
      try {
        unlisten();
      } catch {
        // a listener that can't be removed hears a stopped keeper, which acts on nothing
      }
    },
  };
}
