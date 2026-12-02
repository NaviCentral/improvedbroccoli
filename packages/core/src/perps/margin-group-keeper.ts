/**
 * The app's margin order group (GUARDED: the money path; the perps phase's step 5d-3; decisions 40 and 44, the owner's 78a and 83a;
 * docs/perps-gateway.md, "5d-3: the start and the margin group"). One group for both perps markets, at `MARGIN_GROUP_LIMIT` (100
 * contracts per 15 s). Every perps entry carries it, and with none there is no entry: the entry part refuses it (`no-order-group`).
 * It follows the event keeper's rules (order-group/group-keeper.ts), kept to one group: no exchange index, no caps' lift, no trip told
 * to main (a group's trip, and its trigger and reset at a press, are the kill switch's: step 6). Two more of its rules are left out, as
 * both fail closed: a group made while the keys changed isn't checked again, and an order refused for its group doesn't replace it
 * (entries in it are refused, and the log tells). Like the gateway it does no I/O of its own: step 5e wires it.
 *
 * - **One group, kept across runs.** Main holds its ID in its order groups file, marked as the margin group, and hands it over in `init`
 *   (`marginGroup`). A held group is used at once (main saved it in an earlier run) while its one check at the start runs. Anything but
 *   a group ID of the margin order client's form counts as none.
 * - **The start's check** (`orders.getGroup`: the read key, naming the primary account, where a create with no account makes a group):
 *   found, the group is kept (a limit other than `MARGIN_GROUP_LIMIT` is logged, and kept: a change of the caps is the owner's). Kalshi's
 *   not-found makes a new one, reported as replacing it: `order_group_not_found`, or a plain `not_found` (production's answer for a group
 *   a read couldn't find, docs/kalshi-facts.md; the client gives it for a 404 whose code it doesn't know too, so the start-up covers the
 *   held group as well as the new one). A 404 with any other code, and a read that fails, leave it in use. A read refused locally (`no-read-key`, `synthetic`: nothing was
 *   asked) is made again when the keys change, and at once if they changed while it ran.
 * - **While main can't read its order groups file** (`heldUnknown`, init's `marginGroupUnknown`; the owner's 96a), nothing is made or
 *   checked: the file may hold a group whose resting entries are still the app's. `onHeldKnown` gives what the file holds once main has
 *   read it (`margin-group-known`), and the start goes on from there as it would have with that group held, or with none. Until then
 *   `groupId()` is undefined, so no entry goes.
 * - **With none held, one is made** (`orders.createGroup`: the trading key, sent once by the client) and reported to main
 *   (`margin-group`), and the report is repeated every `REPORT_AGAIN_MS` until main says it is saved (`onSaved` with that ID; one for
 *   another ID changes nothing). A group made is carried by no entry until then, so main can always trigger the group an entry carries.
 * - **A make that fails:** one Kalshi refuses (a status other than 0), or whose outcome is unknown, is tried again after
 *   `MAKE_RETRY_FIRST_MS`, the wait doubling up to `MAKE_RETRY_MAX_MS`. An unknown make may leave an empty group on Kalshi: it holds no
 *   order and nothing uses it. One refused locally (status 0: no trading key, a simulated run; nothing sent) waits for the keys to
 *   change. A key change cuts a retry's wait short (the wait starts over), and one that comes while a make runs isn't lost: a make that
 *   then ends without a group is tried again at once. One make at a time.
 * - **The margin feed** (`onGroupUpdate`): `triggered` for the current group holds it back from entries until a `reset` for it; `deleted`
 *   for it makes a new one, reported as replacing it. Updates for any other group, and its `created` and `limit_updated`, change nothing.
 * - **`groupId()`** is the current group while main has saved it (or held it at the start) and the feed hasn't reported it triggered;
 *   else undefined. `replaces` in a report is the group found gone.
 * - **`stop()`** ends it: no make, read, report or timer after it, and an answer still on its way changes nothing.
 * - It never triggers, resets or deletes a group (main's, at a press: step 6). Nothing here throws. Lines are fixed phrases with Kalshi's
 *   code words at most: never a group ID.
 */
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
  /** Tells main of a new group (`margin-group`), with the one it replaces. */
  report: (id: string, replaces?: string) => void;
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
  /** The keys changed: a make refused locally (no trading key, a simulated run) is tried again; a retry wait is cut short. */
  onKeysChanged(): void;
  /** The group perps entries carry: one main has saved (or held at start and the check didn't find gone) and the feed hasn't reported triggered; else undefined. Never throws. */
  groupId(): string | undefined;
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
  /** The current group: held at the start, or made in this run. */
  let id: string | undefined;
  /** Main has saved the current group (a held one was saved in an earlier run). Cleared, with `triggered`, when the group goes. */
  let saved = false;
  /** The feed said the current group is triggered, and hasn't said reset since. */
  let triggered = false;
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
    making = true;
    let made: MarginGroupCreated;
    try {
      made = await o.orders.createGroup(MARGIN_GROUP_LIMIT);
    } catch {
      made = { kind: 'unknown' };
    }
    making = false;
    if (stopped) return;
    const keysChanged = keysChangedInMake;
    keysChangedInMake = false;
    if (made?.kind === 'created' && isGroupId(made.orderGroupId)) {
      // Not saved and not triggered: the start and `replace` leave both false while there is no group.
      id = made.orderGroupId;
      makeDelay = MAKE_RETRY_FIRST_MS;
      log('margin group: a group is made; main is to save it');
      sendReport();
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
    saved = false;
    triggered = false;
    checkWaits = false;
    reportTimer = clear(reportTimer);
    go(make);
  };

  // ---- the one check of a held group (run only while none runs: `start` and `onKeysChanged` see to it)
  const check = async (target: string): Promise<void> => {
    checking = true;
    checkWaits = false;
    let read: MarginGroupRead;
    try {
      read = await o.orders.getGroup(target);
    } catch {
      read = { kind: 'failed', code: 'unreadable' };
    }
    checking = false;
    const keysChanged = keysChangedInCheck;
    keysChangedInCheck = false;
    // Stopped, or the group replaced meanwhile (the feed's `deleted`): the answer is of no use.
    if (stopped || id !== target) return;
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
        go(() => check(target));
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
    if (isGroupId(held)) {
      const kept = held;
      id = kept;
      saved = true;
      log('margin group: the group main holds is used; it is checked');
      go(() => check(kept));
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
        if (triggered) return;
        triggered = true;
        log('margin group: the feed says the group is triggered; entries carry none until it is reset');
      } else if (eventType === 'reset') {
        if (!triggered) return;
        triggered = false;
        log('margin group: the feed says the group is reset; entries may carry it');
      } else if (eventType === 'deleted') {
        replace('margin group: the feed says Kalshi deleted the group; another is made');
      }
    },
    onKeysChanged() {
      // While the start waits for main's file (96a), a key change makes nothing.
      if (stopped || !started || waitingForHeld) return;
      if (id !== undefined) {
        // A held group's check refused locally runs now; one under way runs again if it ends refused locally.
        const target = id;
        if (checking) keysChangedInCheck = true;
        else if (checkWaits) go(() => check(target));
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
    // `saved` is never true without a group.
    groupId: () => (!stopped && saved && !triggered ? id : undefined),
    stop() {
      stopped = true;
      makeTimer = clear(makeTimer);
      reportTimer = clear(reportTimer);
    },
  };
}
