/**
 * The app's margin order group (margin-group-keeper.ts; docs/perps-gateway.md, "5d-3: the start and the margin group"; decisions 40 and
 * 44; decision 50's 122a, the app's perps subaccount): a behaviour test for every rule and fail-closed branch. The order client, main's
 * report, the subaccount and the log are fakes, and every timer is fired by hand. Synthetic IDs and subaccount numbers only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MarginGroupCreated, MarginGroupRead } from '../kalshi/orders-margin';
import {
  createMarginGroupKeeper,
  MAKE_RETRY_FIRST_MS,
  MAKE_RETRY_MAX_MS,
  MARGIN_GROUP_LIMIT,
  REPORT_AGAIN_MS,
  type MarginGroupKeeper,
  type MarginGroupKeeperOptions,
} from './margin-group-keeper';

// IDs with digits in them: a line holding one fails the no-ID check.
const HELD = 'grp-held-4101';
const MADE = 'grp-made-5202';
const MADE_2 = 'grp-made-6303';
const OTHER = 'grp-other-7404';
const IDS = [HELD, MADE, MADE_2, OTHER];
/** The app's perps subaccount (synthetic), and another. */
const SUB = 7;
const SUB_2 = 9;
const IN_SUB = { subaccount: SUB };

interface Timer {
  fn: () => void;
  ms: number;
  cleared: boolean;
  fired: boolean;
}
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const isDeferred = <T>(s: unknown): s is Deferred<T> => typeof s === 'object' && s !== null && 'promise' in s && 'resolve' in s;

type MakeStep = MarginGroupCreated | 'reject' | 'sync-throw' | Deferred<MarginGroupCreated>;
type ReadStep = MarginGroupRead | 'reject' | 'sync-throw' | Deferred<MarginGroupRead>;

const created = (orderGroupId: string): MarginGroupCreated => ({ kind: 'created', orderGroupId });
const refused = (status: number, code: string): MarginGroupCreated => ({ kind: 'refused', status, code: code as never });
const unknownMake: MarginGroupCreated = { kind: 'unknown' };
const found = (id: string): MarginGroupRead => ({ kind: 'ok', group: { id, autoCancel: false, contractsLimit: MARGIN_GROUP_LIMIT } });
const notFound = (code: string): MarginGroupRead => ({ kind: 'not-found', code: code as never });
const failed = (code: string): MarginGroupRead => ({ kind: 'failed', code: code as never });
const upd = (eventType: string, orderGroupId: string): unknown => ({ eventType, orderGroupId });

/** Lets every pending promise continuation run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Every line any keeper wrote in the test: each is checked after it (fixed phrases, never a group ID). */
let allLines: string[] = [];
afterEach(() => {
  for (const line of allLines) {
    expect(line.startsWith('margin group: ')).toBe(true);
    for (const id of IDS) expect(line).not.toContain(id);
  }
  allLines = [];
  vi.useRealTimers();
});

interface SetupOptions {
  held?: unknown;
  /** The app's perps subaccount at the start (default SUB); `account.now` changes it later. */
  subaccount?: number | undefined;
  /** init's marginGroupUnknown (96a); `'throws'` makes its read throw. */
  heldUnknown?: unknown;
  /** The answers of `createGroup`, in order; after them, one that never comes. */
  makes?: MakeStep[];
  /** The answers of `getGroup`, in order; after them, one that never comes. */
  reads?: ReadStep[];
  throwLog?: boolean;
  throwReport?: boolean;
  /** Runs inside each report, after it is noted (a report that re-enters the keeper). */
  onReport?: () => void;
  throwSetTimer?: boolean;
  throwClearTimer?: boolean;
  /** Leave the timer options out: the keeper's own setTimeout. */
  realTimers?: boolean;
}

function setup(opts: SetupOptions = {}) {
  const timers: Timer[] = [];
  const lines: string[] = [];
  const reports: unknown[][] = [];
  const makes = [...(opts.makes ?? [])];
  const reads = [...(opts.reads ?? [])];
  const account: { now: number | undefined } = { now: 'subaccount' in opts ? opts.subaccount : SUB };
  const answer = <T>(step: T | 'reject' | 'sync-throw' | Deferred<T> | undefined): Promise<T> => {
    if (step === undefined) return new Promise<T>(() => undefined);
    if (step === 'sync-throw') throw new Error(`boom ${MADE}`);
    if (step === 'reject') return Promise.reject(new Error(`boom ${MADE}`));
    if (isDeferred<T>(step)) return step.promise;
    return Promise.resolve(step);
  };
  const createGroup = vi.fn((..._args: unknown[]) => answer<MarginGroupCreated>(makes.shift()));
  const getGroup = vi.fn((..._args: unknown[]) => answer<MarginGroupRead>(reads.shift()));
  /** The core's stopping state: a press of the kill switch under way, and its listeners. */
  const press = { on: false, listeners: [] as ((on: boolean) => void)[], unlistened: 0 };
  const setPress = (on: boolean): void => {
    press.on = on;
    for (const l of [...press.listeners]) l(on);
  };
  const tripped = vi.fn((): void => undefined);
  const o: MarginGroupKeeperOptions = {
    orders: { createGroup, getGroup } as unknown as MarginGroupKeeperOptions['orders'],
    held: opts.held,
    stopping: {
      isStopping: () => press.on,
      onChange: (l) => {
        press.listeners.push(l);
        return () => {
          press.unlistened += 1;
          press.listeners = press.listeners.filter((x) => x !== l);
        };
      },
    },
    tripped,
    subaccount: () => account.now,
    report: (...args: unknown[]) => {
      reports.push(args);
      opts.onReport?.();
      if (opts.throwReport === true) throw new Error(`report ${MADE}`);
    },
    log: (line) => {
      lines.push(line);
      allLines.push(line);
      if (opts.throwLog === true) throw new Error('log');
    },
  };
  if (opts.heldUnknown === 'throws') {
    Object.defineProperty(o, 'heldUnknown', {
      get: () => {
        throw new Error('heldUnknown');
      },
    });
  } else if (opts.heldUnknown !== undefined) o.heldUnknown = opts.heldUnknown;
  if (opts.realTimers !== true) {
    o.setTimer = (fn, ms) => {
      if (opts.throwSetTimer === true) throw new Error('timer');
      const t: Timer = { fn, ms, cleared: false, fired: false };
      timers.push(t);
      return t;
    };
    o.clearTimer = (t) => {
      (t as Timer).cleared = true;
      if (opts.throwClearTimer === true) throw new Error('clear');
    };
  }
  const keeper: MarginGroupKeeper = createMarginGroupKeeper(o);
  const live = (): Timer[] => timers.filter((t) => !t.cleared && !t.fired);
  /** The one live timer: there must be exactly one. */
  const only = (): Timer => {
    const l = live();
    expect(l).toHaveLength(1);
    const t = l[0];
    if (t === undefined) throw new Error('no live timer');
    return t;
  };
  /** Fires the one live timer, which must wait `ms`. */
  const fire = async (ms: number): Promise<void> => {
    const t = only();
    expect(t.ms).toBe(ms);
    t.fired = true;
    t.fn();
    await flush();
  };
  const start = async (): Promise<void> => {
    keeper.start();
    await flush();
  };
  return { keeper, createGroup, getGroup, reports, lines, timers, live, only, fire, start, account, press, setPress, tripped };
}

describe('the constants (decision 40; docs/perps-gateway.md, 5d-3)', () => {
  it('a group of 100 contracts (0.01-contract units), reports every 30 s, makes retried from 30 s doubling to 10 minutes', () => {
    expect(MARGIN_GROUP_LIMIT).toBe(10_000);
    expect(REPORT_AGAIN_MS).toBe(30_000);
    expect(MAKE_RETRY_FIRST_MS).toBe(30_000);
    expect(MAKE_RETRY_MAX_MS).toBe(600_000);
  });
});

describe('the start with no group held', () => {
  it('does nothing before start(): no make, no read, no group', async () => {
    const s = setup({ makes: [created(MADE)] });
    await flush();
    s.keeper.onKeysChanged();
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    s.keeper.onSaved(MADE);
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.keeper.groupId()).toBeUndefined();
    expect(s.lines).toEqual([]);
  });

  it("makes one group at 100 contracts in the app's subaccount, and reports it to main with nothing it replaces", async () => {
    const s = setup({ makes: [created(MADE)] });
    await s.start();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.createGroup.mock.calls[0]).toEqual([MARGIN_GROUP_LIMIT, IN_SUB]);
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([[MADE]]);
    expect(s.lines).toEqual(['margin group: main holds none; one is made', 'margin group: a group is made; main is to save it']);
  });

  it('carries no group until main saves it, then carries it', async () => {
    const s = setup({ makes: [created(MADE)] });
    await s.start();
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBe(MADE);
    expect(s.lines.at(-1)).toBe('margin group: main saved the group; entries may carry it');
  });

  it('repeats the report every 30 s until main saves it, and not after', async () => {
    const s = setup({ makes: [created(MADE)] });
    await s.start();
    await s.fire(REPORT_AGAIN_MS);
    await s.fire(REPORT_AGAIN_MS);
    expect(s.reports).toEqual([[MADE], [MADE], [MADE]]);
    const pending = s.only();
    s.keeper.onSaved(MADE);
    expect(pending.cleared).toBe(true);
    expect(s.live()).toEqual([]);
    // A report timer that fires anyway (its clear lost) reports nothing.
    pending.fn();
    expect(s.reports).toHaveLength(3);
  });

  it('a save of another group, or of something not an ID, changes nothing', async () => {
    const s = setup({ makes: [created(MADE)] });
    await s.start();
    for (const other of [OTHER, HELD, undefined, null, 7, { id: MADE }, `${MADE} `, '']) s.keeper.onSaved(other);
    expect(s.keeper.groupId()).toBeUndefined();
    await s.fire(REPORT_AGAIN_MS);
    expect(s.reports).toEqual([[MADE], [MADE]]);
  });

  it('a second save of the same group says nothing more', async () => {
    const s = setup({ makes: [created(MADE)] });
    await s.start();
    s.keeper.onSaved(MADE);
    const n = s.lines.length;
    s.keeper.onSaved(MADE);
    expect(s.lines).toHaveLength(n);
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it('start() runs once', async () => {
    const s = setup({ makes: [created(MADE), created(MADE_2)] });
    await s.start();
    await s.start();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([[MADE]]);
  });

  it.each([
    ['a number', 42],
    ['an empty string', ''],
    ['a string with a space', 'grp held'],
    ['a string with a dot', 'grp.held'],
    ['a string of 201 characters', 'a'.repeat(201)],
    ['an object', { id: HELD }],
    ['a list', [HELD]],
  ])('a held value that is %s counts as none: one is made, and nothing is named as replaced', async (_what, held) => {
    const s = setup({ held, makes: [created(MADE)] });
    await s.start();
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([[MADE]]);
    expect(s.lines[0]).toBe('margin group: the group main holds is not of the expected form; one is made');
  });

  it('a held ID of 200 characters, the most the client takes, is used', async () => {
    const long = 'a'.repeat(200);
    const s = setup({ held: long, reads: [found(long)] });
    await s.start();
    expect(s.keeper.groupId()).toBe(long);
    expect(s.createGroup).not.toHaveBeenCalled();
  });

  it.each([[undefined], [null]])('a held %s is none', async (held) => {
    const s = setup({ held, makes: [created(MADE)] });
    await s.start();
    expect(s.lines[0]).toBe('margin group: main holds none; one is made');
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('a held option whose read throws counts as none', async () => {
    const s = setup({ makes: [created(MADE)] });
    const o = {
      orders: { createGroup: s.createGroup, getGroup: s.getGroup },
      subaccount: () => SUB,
      report: () => undefined,
      log: () => undefined,
    } as unknown as MarginGroupKeeperOptions;
    Object.defineProperty(o, 'held', {
      get() {
        throw new Error('held');
      },
    });
    const k = createMarginGroupKeeper(o);
    expect(() => k.start()).not.toThrow();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.getGroup).not.toHaveBeenCalled();
    k.stop();
  });
});

describe("the app's perps subaccount (decision 50's 122a)", () => {
  const NONE_LINE = 'margin group: the app has no perps subaccount yet; no group is made or checked until it has';
  const KNOWN_LINE = "margin group: the app's perps subaccount is known";

  it.each([undefined, 0])('with none (%s), the start makes nothing and checks nothing, and no group is carried', async (none) => {
    const s = setup({ held: HELD, subaccount: none, makes: [created(MADE)], reads: [found(HELD)] });
    await s.start();
    s.keeper.onSaved(HELD);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
    expect(s.keeper.groupId()).toBeUndefined();
    expect(s.lines).toEqual([NONE_LINE]);
  });

  it('a key change with still none does nothing; the one that brings it starts the work: none held, one is made there', async () => {
    const s = setup({ subaccount: undefined, makes: [created(MADE)] });
    await s.start();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    s.account.now = SUB;
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup.mock.calls).toEqual([[MARGIN_GROUP_LIMIT, IN_SUB]]);
    expect(s.reports).toEqual([[MADE]]);
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBe(MADE);
    expect(s.lines.slice(0, 3)).toEqual([NONE_LINE, KNOWN_LINE, 'margin group: main holds none; one is made']);
  });

  it('a group held while there was none is used and checked there once it comes', async () => {
    const s = setup({ held: HELD, subaccount: undefined, reads: [found(HELD)] });
    await s.start();
    s.account.now = SUB;
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup.mock.calls).toEqual([[HELD, IN_SUB]]);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.groupId()).toBe(HELD);
  });

  it("main's file read (96a) while there is none: the start waits for it still, then goes on", async () => {
    const s = setup({ heldUnknown: true, subaccount: undefined, reads: [found(HELD)] });
    await s.start();
    s.keeper.onHeldKnown(HELD);
    await flush();
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.keeper.groupId()).toBeUndefined();
    s.account.now = SUB;
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup.mock.calls).toEqual([[HELD, IN_SUB]]);
    expect(s.keeper.groupId()).toBe(HELD);
  });

  it.each([
    ['not found there (order_group_not_found)', notFound('order_group_not_found')],
    ['not found there (not_found)', notFound('not_found')],
  ])("a held group %s (made in the primary before 122a) is replaced by one made in the app's subaccount", async (_label, read) => {
    const s = setup({ held: HELD, reads: [read], makes: [created(MADE)] });
    await s.start();
    expect(s.keeper.groupId()).toBeUndefined();
    expect(s.createGroup.mock.calls).toEqual([[MARGIN_GROUP_LIMIT, IN_SUB]]);
    expect(s.reports).toEqual([[MADE, HELD]]);
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it("a held group Kalshi finds in the app's subaccount is kept", async () => {
    const here = { kind: 'ok', group: { id: HELD, autoCancel: false, contractsLimit: MARGIN_GROUP_LIMIT } } as MarginGroupRead;
    const s = setup({ held: HELD, reads: [here] });
    await s.start();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.groupId()).toBe(HELD);
  });

  it('while the subaccount is gone no group is carried, and the group is carried again when it is back', async () => {
    const s = setup({ makes: [created(MADE)] });
    await s.start();
    s.keeper.onSaved(MADE);
    s.account.now = undefined;
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    s.account.now = SUB;
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it('a key change that brings another subaccount replaces the group with one made there', async () => {
    const s = setup({ makes: [created(MADE), created(MADE_2)] });
    await s.start();
    s.keeper.onSaved(MADE);
    s.account.now = SUB_2;
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup.mock.calls).toEqual([
      [MARGIN_GROUP_LIMIT, IN_SUB],
      [MARGIN_GROUP_LIMIT, { subaccount: SUB_2 }],
    ]);
    expect(s.reports).toEqual([[MADE], [MADE_2, MADE]]);
    s.keeper.onSaved(MADE_2);
    expect(s.keeper.groupId()).toBe(MADE_2);
  });

  it('a key change that brings another subaccount while the group is made: the group made in the old one is reported, then replaced by one made in the new one', async () => {
    const first = deferred<MarginGroupCreated>();
    const s = setup({ makes: [first, created(MADE_2)] });
    await s.start();
    expect(s.createGroup.mock.calls).toEqual([[MARGIN_GROUP_LIMIT, IN_SUB]]);
    // The keys bring another subaccount while the create in the first is on its way.
    s.account.now = SUB_2;
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    first.resolve(created(MADE));
    await flush();
    // The first group is reported (main may trigger it at a press), then one is made in the new subaccount, reported as replacing it.
    expect(s.createGroup.mock.calls).toEqual([
      [MARGIN_GROUP_LIMIT, IN_SUB],
      [MARGIN_GROUP_LIMIT, { subaccount: SUB_2 }],
    ]);
    expect(s.reports).toEqual([[MADE], [MADE_2, MADE]]);
    expect(s.lines).toEqual([
      'margin group: main holds none; one is made',
      'margin group: a group is made; main is to save it',
      "margin group: the app's perps subaccount changed; another group is made in it",
      'margin group: a group is made; main is to save it',
    ]);
    // A save of the first carries nothing; the second is carried once saved.
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onSaved(MADE_2);
    expect(s.keeper.groupId()).toBe(MADE_2);
    // Only the second group's report timer was live, and the save cleared it.
    expect(s.live()).toEqual([]);
  });

  it('a make due while the subaccount is gone makes nothing, and makes at the key change that brings it back', async () => {
    const s = setup({ makes: [created(MADE), created(MADE_2)] });
    await s.start();
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    // The second make answers MADE_2; a third (after a deletion while there is no subaccount) waits.
    s.account.now = undefined;
    s.keeper.onGroupUpdate(upd('deleted', MADE_2));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.lines).toContain('margin group: none is made (the app has no perps subaccount); one is made when the keys change');
    expect(s.live()).toEqual([]);
    s.account.now = SUB;
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(3);
  });
});

describe('a make that fails', () => {
  it('a refusal by Kalshi, or an unknown outcome, is tried again after 30 s, the wait doubling up to 10 minutes', async () => {
    const s = setup({
      makes: [refused(429, 'too_many_requests'), unknownMake, refused(503, 'other'), unknownMake, unknownMake, unknownMake, unknownMake, created(MADE)],
    });
    await s.start();
    for (const wait of [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
      expect(s.reports).toEqual([]);
      expect(s.keeper.groupId()).toBeUndefined();
      await s.fire(wait);
    }
    expect(s.createGroup).toHaveBeenCalledTimes(8);
    expect(s.reports).toEqual([[MADE]]);
    expect(s.lines.slice(1, 3)).toEqual([
      'margin group: Kalshi refused the group (429 too_many_requests); trying again later',
      'margin group: the group may not have been made; trying again later',
    ]);
  });

  it('an unknown outcome that names a group (made in another account) is not used: tried again', async () => {
    const s = setup({ makes: [{ kind: 'unknown', orderGroupId: OTHER }, created(MADE)] });
    await s.start();
    expect(s.reports).toEqual([]);
    expect(s.keeper.groupId()).toBeUndefined();
    await s.fire(MAKE_RETRY_FIRST_MS);
    expect(s.reports).toEqual([[MADE]]);
  });

  it('a group made with an ID not of the client form is not used: tried again', async () => {
    const s = setup({ makes: [created('bad id'), { kind: 'created' } as never, created(MADE)] });
    await s.start();
    expect(s.reports).toEqual([]);
    expect(s.lines.at(-1)).toBe('margin group: the group made has no usable ID; trying again later');
    await s.fire(MAKE_RETRY_FIRST_MS);
    await s.fire(MAKE_RETRY_FIRST_MS * 2);
    expect(s.reports).toEqual([[MADE]]);
  });

  it.each([
    ['rejects', 'reject' as const],
    ['throws', 'sync-throw' as const],
    ['answers nothing readable', null as never],
  ])('a make that %s is an unknown outcome: tried again', async (_what, step) => {
    const s = setup({ makes: [step, created(MADE)] });
    await s.start();
    expect(s.lines.at(-1)).toBe('margin group: the group may not have been made; trying again later');
    await s.fire(MAKE_RETRY_FIRST_MS);
    expect(s.reports).toEqual([[MADE]]);
  });

  it.each(['no-trading-key', 'synthetic', 'not-sent'])('one refused locally (%s) waits for the keys to change, with no timer', async (code) => {
    const s = setup({ makes: [refused(0, code), created(MADE)] });
    await s.start();
    expect(s.live()).toEqual([]);
    expect(s.lines.at(-1)).toBe(`margin group: none is made (${code}); one is made when the keys change`);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([[MADE]]);
  });

  it('a key change cuts a retry wait short, and the wait starts over at 30 s', async () => {
    const s = setup({ makes: [unknownMake, unknownMake, unknownMake, unknownMake, created(MADE)] });
    await s.start();
    await s.fire(30_000);
    await s.fire(60_000);
    const waiting = s.only();
    expect(waiting.ms).toBe(120_000);
    s.keeper.onKeysChanged();
    await flush();
    expect(waiting.cleared).toBe(true);
    expect(s.createGroup).toHaveBeenCalledTimes(4);
    await s.fire(30_000);
    expect(s.reports).toEqual([[MADE]]);
  });

  it('one make at a time: a key change while a make runs starts no second one', async () => {
    const d = deferred<MarginGroupCreated>();
    const s = setup({ makes: [d, created(MADE_2)] });
    await s.start();
    s.keeper.onKeysChanged();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    d.resolve(created(MADE));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([[MADE]]);
  });

  it.each([
    ['refused locally', refused(0, 'no-trading-key')],
    ['refused by Kalshi', refused(500, 'other')],
    ['of unknown outcome', unknownMake],
  ])('a key change during a make that ends %s is not lost: tried again at once', async (_what, outcome) => {
    const d = deferred<MarginGroupCreated>();
    const s = setup({ makes: [d, created(MADE)] });
    await s.start();
    s.keeper.onKeysChanged();
    d.resolve(outcome);
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    // No retry wait was set: the only timer is the new group's report.
    expect(s.timers).toHaveLength(1);
    expect(s.reports).toEqual([[MADE]]);
    expect(s.lines).toContain('margin group: the keys changed during the make; trying again at once');
  });

  it('a key change once a group is made starts no make', async () => {
    const s = setup({ makes: [created(MADE), created(MADE_2)] });
    await s.start();
    s.keeper.onKeysChanged();
    s.keeper.onSaved(MADE);
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it('a retry timer that fires late (its clear lost) starts no second make, during a make or once a group is made', async () => {
    const d = deferred<MarginGroupCreated>();
    const s = setup({ makes: [unknownMake, d, created(MADE_2)] });
    await s.start();
    const stale = s.only();
    s.keeper.onKeysChanged();
    await flush();
    expect(stale.cleared).toBe(true);
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    stale.fn();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    d.resolve(created(MADE));
    await flush();
    stale.fn();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([[MADE]]);
  });

  it('the wait starts over at 30 s once a group is made', async () => {
    const s = setup({ makes: [unknownMake, unknownMake, created(MADE), unknownMake, created(MADE_2)] });
    await s.start();
    await s.fire(30_000);
    await s.fire(60_000);
    s.keeper.onSaved(MADE);
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    await flush();
    await s.fire(30_000);
    expect(s.reports).toEqual([[MADE], [MADE_2, MADE]]);
  });

  it('after a key change during a make, the next wait is 30 s again', async () => {
    const d = deferred<MarginGroupCreated>();
    const s = setup({ makes: [unknownMake, d, unknownMake, created(MADE)] });
    await s.start();
    // The first wait was 30 s, so the next would be 60 s.
    await s.fire(30_000);
    s.keeper.onKeysChanged();
    d.resolve(unknownMake);
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(3);
    await s.fire(30_000);
    expect(s.reports).toEqual([[MADE]]);
  });

  it('a refusal whose status or code is not plain is logged in fixed words', async () => {
    const s = setup({ makes: [{ kind: 'refused', status: `503 ${MADE}`, code: MADE } as never, { kind: 'refused', status: 400.5, code: 'Bad Code' } as never] });
    await s.start();
    expect(s.lines.at(-1)).toBe('margin group: Kalshi refused the group (no status other); trying again later');
    await s.fire(MAKE_RETRY_FIRST_MS);
    expect(s.lines.at(-1)).toBe('margin group: Kalshi refused the group (no status other); trying again later');
  });

  it('an answer that throws when read is caught: no group, and a key change makes again', async () => {
    const throwing = {};
    Object.defineProperty(throwing, 'kind', {
      get() {
        throw new Error(`answer ${MADE}`);
      },
    });
    const s = setup({ makes: [throwing as never, created(MADE)] });
    await s.start();
    expect(s.lines.at(-1)).toBe('margin group: an unexpected failure was caught');
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.reports).toEqual([[MADE]]);
  });
});

describe('the start with a group held', () => {
  it("uses it at once while its one check runs, in the app's subaccount", async () => {
    const s = setup({ held: HELD });
    await s.start();
    expect(s.keeper.groupId()).toBe(HELD);
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    expect(s.getGroup.mock.calls[0]).toEqual([HELD, IN_SUB]);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines).toEqual(['margin group: the group main holds is used; it is checked']);
  });

  it('found, it is kept: no make, no report', async () => {
    const s = setup({ held: HELD, reads: [found(HELD)] });
    await s.start();
    expect(s.keeper.groupId()).toBe(HELD);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
    expect(s.lines.at(-1)).toBe('margin group: Kalshi still has the group main holds');
  });

  it("found with another limit than decision 40's: kept, with one line; with no readable limit, no line", async () => {
    const other = setup({ held: HELD, reads: [{ kind: 'ok', group: { id: HELD, autoCancel: false, contractsLimit: 5_000 } }] });
    await other.start();
    expect(other.keeper.groupId()).toBe(HELD);
    expect(other.createGroup).not.toHaveBeenCalled();
    expect(other.lines.slice(-2)).toEqual([
      'margin group: Kalshi still has the group main holds',
      "margin group: the group main holds has another limit than decision 40's; it stays in use",
    ]);
    const none = setup({ held: HELD, reads: [{ kind: 'ok', group: { id: HELD, autoCancel: false } }] });
    await none.start();
    expect(none.keeper.groupId()).toBe(HELD);
    expect(none.lines.at(-1)).toBe('margin group: Kalshi still has the group main holds');
  });

  it.each(['order_group_not_found', 'not_found'])(
    "Kalshi's not-found (%s) makes a new one, reported as replacing it, and carried only once saved",
    async (code) => {
      const s = setup({ held: HELD, reads: [notFound(code)], makes: [created(MADE)] });
      await s.start();
      expect(s.createGroup).toHaveBeenCalledTimes(1);
      expect(s.reports).toEqual([[MADE, HELD]]);
      expect(s.keeper.groupId()).toBeUndefined();
      s.keeper.onSaved(HELD);
      expect(s.keeper.groupId()).toBeUndefined();
      await s.fire(REPORT_AGAIN_MS);
      expect(s.reports).toEqual([
        [MADE, HELD],
        [MADE, HELD],
      ]);
      s.keeper.onSaved(MADE);
      expect(s.keeper.groupId()).toBe(MADE);
      expect(s.lines).toContain('margin group: Kalshi no longer has the group main holds; another is made');
    },
  );

  it('the group is held back the moment the check finds it gone, while the new one is made', async () => {
    const d = deferred<MarginGroupRead>();
    const m = deferred<MarginGroupCreated>();
    const s = setup({ held: HELD, reads: [d], makes: [m] });
    await s.start();
    expect(s.keeper.groupId()).toBe(HELD);
    d.resolve(notFound('order_group_not_found'));
    await flush();
    expect(s.keeper.groupId()).toBeUndefined();
    m.resolve(created(MADE));
    await flush();
    expect(s.keeper.groupId()).toBeUndefined();
  });

  it('a 404 with another code keeps the group in use', async () => {
    const s = setup({ held: HELD, reads: [notFound('invalid_parameters')] });
    await s.start();
    expect(s.keeper.groupId()).toBe(HELD);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines.at(-1)).toBe('margin group: the check of the group main holds found no group, but not as "not found" (invalid_parameters); the group stays in use');
  });

  it.each([
    ['a failed read', failed('other')],
    ['an unreadable answer', failed('unreadable')],
    ['a rate limit', failed('too_many_requests')],
    ['a read that rejects', 'reject' as const],
    ['a read that throws', 'sync-throw' as const],
    ['an answer of nothing', null as never],
  ])('%s keeps the group in use, and a key change reads it no more', async (_what, step) => {
    const s = setup({ held: HELD, reads: [step, notFound('order_group_not_found')] });
    await s.start();
    expect(s.keeper.groupId()).toBe(HELD);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines.at(-1)).toMatch(/^margin group: the check of the group main holds failed \([a-z_]+\); the group stays in use$/);
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    expect(s.keeper.groupId()).toBe(HELD);
  });

  it.each(['no-read-key', 'synthetic'])('a check refused locally (%s) keeps the group in use and is checked when the keys change', async (code) => {
    const s = setup({ held: HELD, reads: [failed(code), notFound('order_group_not_found')], makes: [created(MADE)] });
    await s.start();
    expect(s.keeper.groupId()).toBe(HELD);
    expect(s.lines.at(-1)).toBe(`margin group: the group main holds is not checked yet (${code}); it stays in use and is checked when the keys change`);
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([[MADE, HELD]]);
  });

  it('a key change during a check that ends refused locally checks again at once', async () => {
    const d = deferred<MarginGroupRead>();
    const s = setup({ held: HELD, reads: [d, found(HELD)] });
    await s.start();
    s.keeper.onKeysChanged();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    d.resolve(failed('no-read-key'));
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.lines.at(-1)).toBe('margin group: Kalshi still has the group main holds');
  });

  it('a key change during a check that ends found reads no more', async () => {
    const d = deferred<MarginGroupRead>();
    const s = setup({ held: HELD, reads: [d] });
    await s.start();
    s.keeper.onKeysChanged();
    d.resolve(found(HELD));
    await flush();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a check answer that throws when read is caught, and the group stays in use', async () => {
    const throwing = {};
    Object.defineProperty(throwing, 'kind', {
      get() {
        throw new Error(`answer ${HELD}`);
      },
    });
    const s = setup({ held: HELD, reads: [throwing as never] });
    await s.start();
    expect(s.lines.at(-1)).toBe('margin group: an unexpected failure was caught');
    expect(s.keeper.groupId()).toBe(HELD);
    expect(s.createGroup).not.toHaveBeenCalled();
  });

  it('a check waiting for the keys is dropped when the group is replaced: the new group is not read', async () => {
    const s = setup({ held: HELD, reads: [failed('no-read-key')], makes: [created(MADE)] });
    await s.start();
    s.keeper.onGroupUpdate(upd('deleted', HELD));
    await flush();
    expect(s.reports).toEqual([[MADE, HELD]]);
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a check refused locally runs once at the next key change: found, no read after', async () => {
    const d = deferred<MarginGroupRead>();
    const s = setup({ held: HELD, reads: [failed('no-read-key'), d] });
    await s.start();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    d.resolve(found(HELD));
    await flush();
    s.keeper.onKeysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
  });

  it('a save of nothing while no group is made does not count: the group made next waits for its own save', async () => {
    const m = deferred<MarginGroupCreated>();
    const s = setup({ held: HELD, reads: [notFound('order_group_not_found')], makes: [m] });
    await s.start();
    for (const nothing of [undefined, null, '']) s.keeper.onSaved(nothing);
    m.resolve(created(MADE));
    await flush();
    expect(s.keeper.groupId()).toBeUndefined();
    expect(s.reports).toEqual([[MADE, HELD]]);
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it('the group found gone is named while the new make is retried, and no report is repeated once the new one is saved', async () => {
    const s = setup({ held: HELD, reads: [notFound('not_found')], makes: [refused(503, 'other'), created(MADE)] });
    await s.start();
    expect(s.reports).toEqual([]);
    expect(s.keeper.groupId()).toBeUndefined();
    await s.fire(MAKE_RETRY_FIRST_MS);
    expect(s.reports).toEqual([[MADE, HELD]]);
    s.keeper.onSaved(MADE);
    expect(s.live()).toEqual([]);
  });
});

describe('the margin feed', () => {
  async function savedKeeper(extra: SetupOptions = {}) {
    const s = setup({ makes: [created(MADE), created(MADE_2)], ...extra });
    await s.start();
    s.keeper.onSaved(MADE);
    return s;
  }

  it('triggered for the group holds it back until a reset for it', async () => {
    const s = await savedKeeper();
    // During a press: main's own trigger, no trip (the trip's own tests are below).
    s.setPress(true);
    s.keeper.onGroupUpdate(upd('triggered', MADE));
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onGroupUpdate(upd('triggered', MADE));
    s.keeper.onGroupUpdate(upd('created', MADE));
    s.keeper.onGroupUpdate(upd('limit_updated', MADE));
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onGroupUpdate(upd('reset', MADE));
    expect(s.keeper.groupId()).toBe(MADE);
    // Said once each: a second triggered adds no line.
    expect(s.lines.slice(-2)).toEqual([
      'margin group: the feed says the group is triggered; entries carry none until it is reset',
      'margin group: the feed says the group is reset; entries may carry it',
    ]);
    expect(s.lines.filter((l) => l.includes('triggered'))).toHaveLength(1);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  describe("a trip (decision 52's 142a: the margin group tripped outside a press runs one)", () => {
    const TRIPPED = 'margin group: the group tripped outside a press; main is told, and runs one';
    const ENDED = 'margin group: the end of a press ends the trip';
    const RESET_BY_PRESS = 'margin group: the end of a press reset the group; entries may carry it';

    it('triggered with no press under way: held back, main told at once and again every REPORT_AGAIN_MS until a press is under way', async () => {
      const s = await savedKeeper();
      s.keeper.onGroupUpdate(upd('triggered', MADE));
      expect(s.keeper.groupId()).toBeUndefined();
      expect(s.tripped).toHaveBeenCalledTimes(1);
      expect(s.lines).toContain(TRIPPED);
      // A second triggered tells nothing more at once.
      s.keeper.onGroupUpdate(upd('triggered', MADE));
      expect(s.tripped).toHaveBeenCalledTimes(1);
      await s.fire(REPORT_AGAIN_MS);
      expect(s.tripped).toHaveBeenCalledTimes(2);
      // The press starts: no more tells.
      s.setPress(true);
      expect(s.live()).toHaveLength(0);
      expect(s.tripped).toHaveBeenCalledTimes(2);
      // It ends (main reset the groups): the trip and the hold end, with no feed reset needed.
      s.setPress(false);
      expect(s.keeper.groupId()).toBe(MADE);
      expect(s.lines.slice(-2)).toEqual([ENDED, RESET_BY_PRESS]);
      expect(s.live()).toHaveLength(0);
      expect(s.tripped).toHaveBeenCalledTimes(2);
      // The trip is over: a later trigger outside a press is a new trip, told again.
      s.keeper.onGroupUpdate(upd('triggered', MADE));
      expect(s.tripped).toHaveBeenCalledTimes(3);
    });

    it("triggered while a press is under way is main's own trigger: held back, no trip; the press's end releases it (a missed feed reset)", async () => {
      const s = await savedKeeper();
      s.setPress(true);
      s.keeper.onGroupUpdate(upd('triggered', MADE));
      expect(s.keeper.groupId()).toBeUndefined();
      expect(s.tripped).not.toHaveBeenCalled();
      expect(s.lines).not.toContain(TRIPPED);
      s.setPress(false);
      expect(s.keeper.groupId()).toBe(MADE);
      expect(s.lines.at(-1)).toBe(RESET_BY_PRESS);
      expect(s.lines).not.toContain(ENDED);
    });

    it("a press's end with nothing triggered says nothing and changes nothing", async () => {
      const s = await savedKeeper();
      const n = s.lines.length;
      s.setPress(true);
      s.setPress(false);
      expect(s.lines).toHaveLength(n);
      expect(s.keeper.groupId()).toBe(MADE);
    });

    it("a feed reset or the group gone ends the hold, not the trip: main is told until a press, as the event keeper's (decision 52's 142a)", async () => {
      const s = await savedKeeper();
      s.keeper.onGroupUpdate(upd('triggered', MADE));
      s.keeper.onGroupUpdate(upd('reset', MADE));
      expect(s.keeper.groupId()).toBe(MADE);
      expect(s.tripped).toHaveBeenCalledTimes(1);
      await s.fire(REPORT_AGAIN_MS);
      expect(s.tripped).toHaveBeenCalledTimes(2);
      // The group gone: another is made, not held back; the trip is still told until a press.
      const g = await savedKeeper();
      g.keeper.onGroupUpdate(upd('triggered', MADE));
      g.keeper.onGroupUpdate(upd('deleted', MADE));
      await flush();
      g.keeper.onSaved(MADE_2);
      expect(g.keeper.groupId()).toBe(MADE_2);
      for (const t of g.live().filter((x) => x.ms === REPORT_AGAIN_MS)) {
        t.fired = true;
        t.fn();
      }
      await flush();
      expect(g.tripped).toHaveBeenCalledTimes(2);
      g.setPress(true);
      g.setPress(false);
      expect(g.lines).toContain(ENDED);
      expect(g.live().filter((x) => x.ms === REPORT_AGAIN_MS)).toHaveLength(0);
    });

    it("an entry refused for the group's limit is the group triggered (150a): held back and, outside a press, a trip told", async () => {
      const s = await savedKeeper();
      s.keeper.onOrderRefused('insufficient_balance');
      expect(s.keeper.groupId()).toBe(MADE);
      expect(s.tripped).not.toHaveBeenCalled();
      s.keeper.onOrderRefused('exceeded_order_group_contracts_limit');
      expect(s.keeper.groupId()).toBeUndefined();
      expect(s.tripped).toHaveBeenCalledTimes(1);
      expect(s.lines).toContain("margin group: an entry was refused for the group's limit; entries carry none until a press resets it");
      expect(s.lines).toContain(TRIPPED);
      // The press it runs ends the hold.
      s.setPress(true);
      s.setPress(false);
      expect(s.keeper.groupId()).toBe(MADE);
    });

    it('a refusal for the limit during a press holds the group back but is no trip; with no group, or after stop(), nothing', async () => {
      const s = await savedKeeper();
      s.setPress(true);
      s.keeper.onOrderRefused('exceeded_order_group_contracts_limit');
      expect(s.keeper.groupId()).toBeUndefined();
      expect(s.tripped).not.toHaveBeenCalled();
      const none = setup({ subaccount: undefined });
      await none.start();
      none.keeper.onOrderRefused('exceeded_order_group_contracts_limit');
      expect(none.tripped).not.toHaveBeenCalled();
      const stopped = await savedKeeper();
      stopped.keeper.stop();
      stopped.keeper.onOrderRefused('exceeded_order_group_contracts_limit');
      expect(stopped.tripped).not.toHaveBeenCalled();
    });

    it("currentGroup(): the current group, triggered or not, saved or not, for a press's sweep (143a); none after stop()", async () => {
      const s = setup({ makes: [created(MADE)] });
      expect(s.keeper.currentGroup()).toBeUndefined();
      await s.start();
      expect(s.keeper.currentGroup()).toBe(MADE); // made, not saved yet
      s.keeper.onSaved(MADE);
      s.setPress(true);
      s.keeper.onGroupUpdate(upd('triggered', MADE));
      expect(s.keeper.groupId()).toBeUndefined();
      expect(s.keeper.currentGroup()).toBe(MADE);
      s.keeper.stop();
      expect(s.keeper.currentGroup()).toBeUndefined();
    });

    it("a tell that throws: a line, and it's told again REPORT_AGAIN_MS later", async () => {
      const s = await savedKeeper();
      s.tripped.mockImplementationOnce(() => {
        throw new Error('send');
      });
      s.keeper.onGroupUpdate(upd('triggered', MADE));
      expect(s.lines).toContain('margin group: the trip could not be told to main');
      await s.fire(REPORT_AGAIN_MS);
      expect(s.tripped).toHaveBeenCalledTimes(2);
    });

    it('stop(): no tell after it, and the listener is removed', async () => {
      const s = await savedKeeper();
      s.keeper.onGroupUpdate(upd('triggered', MADE));
      s.keeper.stop();
      expect(s.live()).toHaveLength(0);
      expect(s.press.unlistened).toBe(1);
      s.setPress(false);
      expect(s.tripped).toHaveBeenCalledTimes(1);
    });
  });

  it('a reset of a group not triggered says nothing', async () => {
    const s = await savedKeeper();
    const n = s.lines.length;
    s.keeper.onGroupUpdate(upd('reset', MADE));
    expect(s.lines).toHaveLength(n);
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it("another group's updates change nothing", async () => {
    const s = await savedKeeper();
    for (const e of ['triggered', 'deleted', 'reset', 'created', 'limit_updated']) s.keeper.onGroupUpdate(upd(e, OTHER));
    await flush();
    expect(s.keeper.groupId()).toBe(MADE);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    s.keeper.onGroupUpdate(upd('triggered', MADE));
    s.keeper.onGroupUpdate(upd('reset', OTHER));
    expect(s.keeper.groupId()).toBeUndefined();
  });

  it('created and limit_updated for the group change nothing', async () => {
    const s = await savedKeeper();
    const n = s.lines.length;
    s.keeper.onGroupUpdate(upd('created', MADE));
    s.keeper.onGroupUpdate(upd('limit_updated', MADE));
    await flush();
    expect(s.keeper.groupId()).toBe(MADE);
    expect(s.lines).toHaveLength(n);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('deleted for the group makes a new one, reported as replacing it, carried once saved', async () => {
    const s = await savedKeeper();
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    expect(s.keeper.groupId()).toBeUndefined();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([[MADE], [MADE_2, MADE]]);
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onSaved(MADE_2);
    expect(s.keeper.groupId()).toBe(MADE_2);
    expect(s.lines).toContain('margin group: the feed says Kalshi deleted the group; another is made');
    // The old group's updates now change nothing.
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    s.keeper.onGroupUpdate(upd('triggered', MADE));
    await flush();
    expect(s.keeper.groupId()).toBe(MADE_2);
    expect(s.createGroup).toHaveBeenCalledTimes(2);
  });

  it('deleted for a triggered group: the new one is not triggered', async () => {
    const s = await savedKeeper();
    s.keeper.onGroupUpdate(upd('triggered', MADE));
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    await flush();
    s.keeper.onSaved(MADE_2);
    expect(s.keeper.groupId()).toBe(MADE_2);
  });

  it('deleted for a group not yet saved makes a new one, reported as replacing it', async () => {
    const s = setup({ makes: [created(MADE), created(MADE_2)] });
    await s.start();
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    await flush();
    expect(s.reports).toEqual([[MADE], [MADE_2, MADE]]);
    // The report timer of the old group went with it: only the new one's is live.
    expect(s.live()).toHaveLength(1);
  });

  it("the old group's report timer, fired late while the new one is made, reports nothing", async () => {
    const m = deferred<MarginGroupCreated>();
    const s = setup({ makes: [created(MADE), m] });
    await s.start();
    const stale = s.only();
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    await flush();
    expect(stale.cleared).toBe(true);
    stale.fn();
    expect(s.reports).toEqual([[MADE]]);
    expect(s.timers).toHaveLength(1);
  });

  it('triggered before main saves the group holds it back after the save, until a reset', async () => {
    const s = setup({ makes: [created(MADE)] });
    await s.start();
    s.keeper.onGroupUpdate(upd('triggered', MADE));
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onGroupUpdate(upd('reset', MADE));
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it('triggered for a held group holds it back whatever its check finds', async () => {
    const d = deferred<MarginGroupRead>();
    const s = setup({ held: HELD, reads: [d] });
    await s.start();
    s.keeper.onGroupUpdate(upd('triggered', HELD));
    expect(s.keeper.groupId()).toBeUndefined();
    d.resolve(found(HELD));
    await flush();
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onGroupUpdate(upd('reset', HELD));
    expect(s.keeper.groupId()).toBe(HELD);
  });

  it("deleted while the held group's check runs makes one new group; the check's answer then changes nothing", async () => {
    const d = deferred<MarginGroupRead>();
    const s = setup({ held: HELD, reads: [d], makes: [created(MADE), created(MADE_2)] });
    await s.start();
    s.keeper.onGroupUpdate(upd('deleted', HELD));
    await flush();
    expect(s.reports).toEqual([[MADE, HELD]]);
    d.resolve(notFound('order_group_not_found'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([[MADE, HELD]]);
  });

  it('updates while no group is held or made change nothing', async () => {
    const d = deferred<MarginGroupCreated>();
    const s = setup({ makes: [d] });
    await s.start();
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    s.keeper.onGroupUpdate(upd('triggered', MADE));
    // An update naming no group, while there is none, must not leave the next group triggered.
    s.keeper.onGroupUpdate({ eventType: 'triggered' });
    s.keeper.onGroupUpdate({ eventType: 'deleted' });
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    d.resolve(created(MADE));
    await flush();
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it('an update that is not one changes nothing and throws nothing', async () => {
    const s = await savedKeeper();
    const throwing = {};
    Object.defineProperty(throwing, 'orderGroupId', {
      get() {
        throw new Error('getter');
      },
    });
    for (const u of [undefined, null, 'deleted', 7, [], {}, { eventType: 'deleted' }, { orderGroupId: MADE }, { eventType: 'triggered', orderGroupId: 7 }, throwing]) {
      expect(() => s.keeper.onGroupUpdate(u)).not.toThrow();
    }
    await flush();
    expect(s.keeper.groupId()).toBe(MADE);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });
});

describe('stop()', () => {
  it('a make that answers after it reports nothing and sets no timer', async () => {
    const d = deferred<MarginGroupCreated>();
    const s = setup({ makes: [d] });
    await s.start();
    s.keeper.stop();
    d.resolve(created(MADE));
    await flush();
    expect(s.reports).toEqual([]);
    expect(s.timers).toEqual([]);
    expect(s.keeper.groupId()).toBeUndefined();
  });

  it('a make that fails after it is not tried again', async () => {
    const d = deferred<MarginGroupCreated>();
    const s = setup({ makes: [d] });
    await s.start();
    s.keeper.stop();
    d.resolve(unknownMake);
    await flush();
    expect(s.timers).toEqual([]);
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('clears a retry wait, and a retry timer that fires anyway makes nothing', async () => {
    const s = setup({ makes: [unknownMake, created(MADE)] });
    await s.start();
    const waiting = s.only();
    s.keeper.stop();
    expect(waiting.cleared).toBe(true);
    waiting.fn();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('clears the repeated report, and a report timer that fires anyway reports nothing', async () => {
    const s = setup({ makes: [created(MADE)] });
    await s.start();
    const pending = s.only();
    s.keeper.stop();
    expect(pending.cleared).toBe(true);
    pending.fn();
    expect(s.reports).toEqual([[MADE]]);
  });

  it("a check's not-found after it makes nothing", async () => {
    const d = deferred<MarginGroupRead>();
    const s = setup({ held: HELD, reads: [d] });
    await s.start();
    s.keeper.stop();
    d.resolve(notFound('order_group_not_found'));
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
  });

  it('after it, nothing acts and no group is carried', async () => {
    const s = setup({ makes: [created(MADE), created(MADE_2)], held: undefined });
    await s.start();
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBe(MADE);
    s.keeper.stop();
    const n = s.lines.length;
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onGroupUpdate(upd('deleted', MADE));
    s.keeper.onKeysChanged();
    s.keeper.onSaved(MADE);
    s.keeper.start();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.lines).toHaveLength(n);
    expect(s.live()).toEqual([]);
  });

  it('before start(), start() then does nothing', async () => {
    const s = setup({ held: HELD });
    s.keeper.stop();
    await s.start();
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.groupId()).toBeUndefined();
  });
});

describe("while main can't read its order groups file (the owner's 96a)", () => {
  const WAIT_LINE = 'margin group: main could not read its order groups file yet; no group is made until it has';
  const READ_LINE = 'margin group: main has read its order groups file';

  it.each([true, 'throws', 'yes'])('heldUnknown %s: the start makes nothing, checks nothing and reports nothing; no group is carried', async (heldUnknown) => {
    const s = setup({ held: HELD, heldUnknown, makes: [created(MADE)], reads: [found(HELD)] });
    await s.start();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.getGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
    expect(s.keeper.groupId()).toBeUndefined();
    expect(s.live()).toEqual([]);
    expect(s.lines).toEqual([WAIT_LINE]);
  });

  it('a key change, a save or a group update while it waits makes nothing and carries nothing', async () => {
    const s = setup({ heldUnknown: true, makes: [created(MADE)] });
    await s.start();
    s.keeper.onKeysChanged();
    s.keeper.onSaved(MADE);
    s.keeper.onGroupUpdate(upd('reset', MADE));
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.groupId()).toBeUndefined();
  });

  it('main read a group: it is used at once and checked, as a group held at the start is', async () => {
    const s = setup({ heldUnknown: true, reads: [found(HELD)] });
    await s.start();
    s.keeper.onHeldKnown(HELD);
    await flush();
    expect(s.keeper.groupId()).toBe(HELD);
    expect(s.getGroup.mock.calls).toEqual([[HELD, IN_SUB]]);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines.slice(0, 3)).toEqual([WAIT_LINE, READ_LINE, 'margin group: the group main holds is used; it is checked']);
  });

  it.each([undefined, null, 'not a group id!'])('main read none (%s): one is made and reported, and carried once saved', async (known) => {
    const s = setup({ heldUnknown: true, makes: [created(MADE)] });
    await s.start();
    s.keeper.onHeldKnown(known);
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([[MADE]]);
    expect(s.keeper.groupId()).toBeUndefined();
    s.keeper.onSaved(MADE);
    expect(s.keeper.groupId()).toBe(MADE);
  });

  it('only the first word from main counts: a second, with another group, changes nothing', async () => {
    const s = setup({ heldUnknown: true, reads: [found(HELD)] });
    await s.start();
    s.keeper.onHeldKnown(HELD);
    s.keeper.onHeldKnown(OTHER);
    await flush();
    expect(s.keeper.groupId()).toBe(HELD);
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a word from main with no wait under way (the start held a group, or no start yet) changes nothing', async () => {
    const held = setup({ held: HELD, reads: [found(HELD)] });
    await held.start();
    held.keeper.onHeldKnown(OTHER);
    await flush();
    expect(held.keeper.groupId()).toBe(HELD);
    const early = setup({ heldUnknown: true, makes: [created(MADE)] });
    early.keeper.onHeldKnown(undefined);
    await flush();
    expect(early.createGroup).not.toHaveBeenCalled();
    await early.start();
    expect(early.createGroup).not.toHaveBeenCalled();
  });

  it('a word from main after stop() makes nothing', async () => {
    const s = setup({ heldUnknown: true, makes: [created(MADE)] });
    await s.start();
    s.keeper.stop();
    s.keeper.onHeldKnown(undefined);
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
  });

  it('heldUnknown false or left out: the start goes on as before', async () => {
    for (const heldUnknown of [false, undefined]) {
      const s = setup({ heldUnknown, makes: [created(MADE)] });
      await s.start();
      expect(s.createGroup).toHaveBeenCalledTimes(1);
    }
  });
});

describe('a report that re-enters the keeper', () => {
  it.each([
    { name: 'saves the group', act: (k: MarginGroupKeeper) => k.onSaved(MADE) },
    { name: 'stops it', act: (k: MarginGroupKeeper) => k.stop() },
  ])('one that $name sets no timer after it', async ({ act }) => {
    let keeper: MarginGroupKeeper | undefined;
    const s = setup({ makes: [created(MADE)], onReport: () => keeper && act(keeper) });
    keeper = s.keeper;
    await s.start();
    expect(s.reports).toEqual([[MADE]]);
    expect(s.live()).toEqual([]);
  });
});

describe('nothing throws', () => {
  it('a log, a report, a timer set or a timer clear that throws: the keeper goes on', async () => {
    const s = setup({ makes: [unknownMake, created(MADE)], throwLog: true, throwReport: true, throwClearTimer: true });
    expect(() => s.keeper.start()).not.toThrow();
    await flush();
    await s.fire(MAKE_RETRY_FIRST_MS);
    expect(s.reports).toEqual([[MADE]]);
    // The report that threw is still repeated.
    await s.fire(REPORT_AGAIN_MS);
    expect(s.reports).toEqual([[MADE], [MADE]]);
    expect(() => s.keeper.onSaved(MADE)).not.toThrow();
    expect(s.keeper.groupId()).toBe(MADE);
    expect(() => s.keeper.stop()).not.toThrow();
    expect(s.lines).toContain('margin group: the group could not be reported to main');
  });

  it('a timer that cannot be set is said, and the keeper still makes on a key change', async () => {
    const s = setup({ makes: [unknownMake, created(MADE)], throwSetTimer: true });
    await s.start();
    expect(s.lines.at(-1)).toBe('margin group: a timer could not be set');
    s.keeper.onKeysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([[MADE]]);
  });

  it("with the keeper's own timers, a retry goes after its wait and stop() clears it", async () => {
    vi.useFakeTimers();
    const s = setup({ makes: [unknownMake, unknownMake, created(MADE)], realTimers: true });
    await s.start();
    await vi.advanceTimersByTimeAsync(MAKE_RETRY_FIRST_MS - 1);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    s.keeper.stop();
    await vi.advanceTimersByTimeAsync(MAKE_RETRY_MAX_MS);
    expect(s.createGroup).toHaveBeenCalledTimes(2);
  });
});
