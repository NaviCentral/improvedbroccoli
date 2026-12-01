import type { KillSwitchState } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import {
  createKillSwitch,
  RETRY_FIRST_MS,
  RETRY_MAX_MS,
  TRIGGER_CALL_TIMEOUT_MS,
  type KillSwitchOptions,
  type KillSwitchSource,
  type PressCause,
  type ResetGroup,
  type TriggerGroup,
} from './kill-switch';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

/** A call's cut-off is the only timer of this length: the backoffs are 1, 2, 4, 8, 16 and 30 s. */
const CUT = TRIGGER_CALL_TIMEOUT_MS;

interface FakeTimer {
  fn: () => void;
  ms: number;
  state: 'armed' | 'cleared' | 'fired';
}

/**
 * Timers the test drives: nothing runs until the test fires one. `throwOnSet` makes `setTimer` throw for the lengths it picks;
 * `throwOnClear` makes `clearTimer` throw without clearing (the timer may still fire).
 */
function fakeTimers(o: { throwOnSet?: (ms: number) => boolean; throwOnClear?: boolean } = {}) {
  const timers: FakeTimer[] = [];
  const run = async (t: FakeTimer): Promise<number> => {
    t.state = 'fired';
    t.fn();
    await settle();
    return t.ms;
  };
  return {
    setTimer: (fn: () => void, ms: number): unknown => {
      if (o.throwOnSet?.(ms) === true) throw new Error('timer');
      const t: FakeTimer = { fn, ms, state: 'armed' };
      timers.push(t);
      return t;
    },
    clearTimer: (t: unknown): void => {
      if (o.throwOnClear === true) throw new Error('clear');
      const x = t as FakeTimer;
      if (x.state === 'armed') x.state = 'cleared';
    },
    /** Every armed timer's length, in the order armed. */
    armed: (): number[] => timers.filter((t) => t.state === 'armed').map((t) => t.ms),
    /** The armed backoffs (every armed timer but the calls' cut-offs). */
    backoffs: (): number[] => timers.filter((t) => t.state === 'armed' && t.ms !== CUT).map((t) => t.ms),
    /** Fires the earliest armed backoff, and returns its length. */
    fireBackoff: async (): Promise<number> => {
      const t = timers.find((x) => x.state === 'armed' && x.ms !== CUT);
      if (t === undefined) throw new Error('no backoff armed');
      return run(t);
    },
    /** Fires every armed cut-off, as for calls that have not answered in time. */
    fireCutoffs: async (): Promise<void> => {
      const ts = timers.filter((x) => x.state === 'armed' && x.ms === CUT);
      if (ts.length === 0) throw new Error('no cut-off armed');
      for (const t of ts) {
        t.state = 'fired';
        t.fn();
      }
      await settle();
    },
    /** Runs the last backoff that was cleared, as a timer that fires although it was cleared would. */
    fireCleared: async (): Promise<void> => {
      const t = [...timers].reverse().find((x) => x.state === 'cleared' && x.ms !== CUT);
      if (t === undefined) throw new Error('no cleared backoff');
      await run(t);
    },
  };
}

type Result = 'confirmed' | 'retry';

interface Call {
  id: string;
  signal: AbortSignal;
  /** Not answered by the test yet (a call the kill switch cut off stays open until the test answers it, late). */
  open: boolean;
  answer: (r: Result) => void;
  fail: (e?: unknown) => void;
}

/** Trigger or reset calls the test answers one by one. Each call is written to `order` as `<kind> <group>`. */
function deferredCalls(kind: string, order: string[]) {
  const calls: Call[] = [];
  const fn = (id: string, signal: AbortSignal): Promise<Result> =>
    new Promise<Result>((resolve, reject) => {
      const c: Call = {
        id,
        signal,
        open: true,
        answer: (r) => {
          c.open = false;
          resolve(r);
        },
        fail: (e) => {
          c.open = false;
          reject(e ?? new Error('network'));
        },
      };
      calls.push(c);
      order.push(`${kind} ${id}`);
    });
  return {
    calls,
    fn,
    ids: (): string[] => calls.map((c) => c.id),
    /** Answers every open call (only those of the groups named, when named), then lets the kill switch go on. */
    answer: async (r: Result, groups?: string[]): Promise<void> => {
      for (const c of calls) if (c.open && (groups === undefined || groups.includes(c.id))) c.answer(r);
      await settle();
    },
  };
}

const nth = (calls: readonly Call[], i: number): Call => {
  const c = calls[i];
  if (c === undefined) throw new Error(`no call ${i}`);
  return c;
};

type CoreMsg = { type: 'kill' | 'kill-over'; id: number };
const kill = (id: number): CoreMsg => ({ type: 'kill', id });
const killOver = (id: number): CoreMsg => ({ type: 'kill-over', id });

function build(
  o: {
    groups?: string[];
    /** Wraps the deferred trigger calls (a call that throws at once, say). */
    trigger?: (inner: TriggerGroup) => TriggerGroup;
    reset?: (inner: ResetGroup) => ResetGroup;
    tellCore?: KillSwitchOptions['tellCore'];
    log?: (line: string) => void;
    timers?: Parameters<typeof fakeTimers>[0];
  } = {},
) {
  /** What happened, in order: `press <cause>`, `core <type> <id>`, `state <waitingFor | over>`, `trigger <group>`, `reset <group>`. */
  const order: string[] = [];
  const held = {
    groups: o.groups ?? [],
    /** How many times the kill switch has read the groups. */
    reads: 0,
    throwing: false,
    /** The reads (1 = the first) that throw. */
    throwOnRead: new Set<number>(),
  };
  const timers = fakeTimers(o.timers);
  const trig = deferredCalls('trigger', order);
  const rst = deferredCalls('reset', order);
  const told: CoreMsg[] = [];
  const logs: string[] = [];
  const states: KillSwitchState[] = [];
  const causes: PressCause[] = [];
  const clock = { ms: 1_000_000 };
  const ks = createKillSwitch({
    groups: () => {
      held.reads++;
      if (held.throwing || held.throwOnRead.has(held.reads)) throw new Error('groups');
      return held.groups;
    },
    triggerGroup: o.trigger !== undefined ? o.trigger(trig.fn) : trig.fn,
    resetGroup: o.reset !== undefined ? o.reset(rst.fn) : rst.fn,
    tellCore:
      o.tellCore ??
      ((m) => {
        told.push({ type: m.type, id: m.id });
        order.push(`core ${m.type} ${m.id}`);
      }),
    log: o.log ?? ((line) => void logs.push(line)),
    now: () => clock.ms,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  ks.onPress((cause) => {
    causes.push(cause);
    order.push(`press ${cause}`);
  });
  ks.onState((s) => {
    states.push(s);
    order.push(`state ${s.stopping ? String(s.waitingFor) : 'over'}`);
  });
  /** What the state listeners were told the press waits for, in order ('over' once a press has ended). */
  const waits = (): string[] => states.map((s) => (s.stopping ? String(s.waitingFor) : 'over'));
  return { ks, held, timers, trig, rst, told, logs, states, causes, order, clock, waits };
}
type Harness = ReturnType<typeof build>;

/** Confirms every open trigger, answers the sweep for `id`, and confirms every open reset. */
async function runToEnd(h: Harness, id: number): Promise<void> {
  await h.trig.answer('confirmed');
  h.ks.onSwept(id);
  await settle();
  await h.rst.answer('confirmed');
}

const anyLog = (h: Harness, start: string): boolean => h.logs.some((l) => l.startsWith(start));

it('retries from 1 s, doubling to a cap of 30 s, and cuts each call off at 10 s', () => {
  expect(RETRY_FIRST_MS).toBe(1_000);
  expect(RETRY_MAX_MS).toBe(30_000);
  expect(TRIGGER_CALL_TIMEOUT_MS).toBe(10_000);
});

describe('a press', () => {
  it('tells the press listeners the cause, then the core `kill` with the id, then the state listeners, then triggers the groups', () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    expect(h.order).toEqual(['press owner', 'core kill 1', 'state triggers', 'trigger g1']);
  });

  it('maps the source to the cause (button, tray and hotkey: owner; trip: trip; trip while-closed: while-closed), and logs a fixed phrase for it', () => {
    const cases: [KillSwitchSource, 'while-closed' | undefined, PressCause, string][] = [
      ['button', undefined, 'owner', 'kill switch pressed (button)'],
      ['tray', undefined, 'owner', 'kill switch pressed (tray)'],
      ['hotkey', undefined, 'owner', 'kill switch pressed (hotkey)'],
      ['trip', undefined, 'trip', 'kill switch pressed (an order group tripped)'],
      ['trip', 'while-closed', 'while-closed', 'kill switch pressed (a trip found at start)'],
      ['button', 'while-closed', 'owner', 'kill switch pressed (button)'],
      ['hotkey', 'while-closed', 'owner', 'kill switch pressed (hotkey)'],
    ];
    for (const [source, why, cause, line] of cases) {
      const h = build();
      h.ks.press(source, why);
      expect(h.causes).toEqual([cause]);
      expect(h.ks.state().cause).toBe(cause);
      expect(h.states[0]?.cause).toBe(cause);
      expect(h.logs[0]).toBe(line);
    }
  });

  it('gives each press the next id, 1, 2, 3, whether the earlier press ended or not', () => {
    const h = build();
    h.ks.press('button');
    h.ks.onSwept(1); // no groups: the press ends at the core's answer
    h.ks.press('tray');
    h.ks.press('hotkey');
    expect(h.told).toEqual([kill(1), killOver(1), kill(2), kill(3)]);
    expect(h.ks.pressUnderWay()).toBe(3);
  });

  it('before any press the state is only not stopping; a press makes it stopping, waiting for the triggers, with the cause', () => {
    const h = build({ groups: ['g1'] });
    expect(h.ks.state()).toEqual({ stopping: false });
    h.ks.press('hotkey');
    expect(h.ks.state()).toEqual({ stopping: true, waitingFor: 'triggers', cause: 'owner' });
    expect(h.states).toEqual([{ stopping: true, waitingFor: 'triggers', cause: 'owner' }]);
  });

  it('tells the state listeners once per change: a retry round or a sweep that changes nothing tells them nothing', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('retry');
    await h.timers.fireBackoff();
    h.ks.onSwept(1); // before the triggers are done: still waiting for them
    await settle();
    expect(h.waits()).toEqual(['triggers']);
    await h.trig.answer('confirmed');
    expect(h.waits()).toEqual(['triggers', 'resets']);
    await h.rst.answer('retry');
    await h.timers.fireBackoff();
    expect(h.waits()).toEqual(['triggers', 'resets']);
    await h.rst.answer('confirmed');
    expect(h.waits()).toEqual(['triggers', 'resets', 'over']);
    expect(h.states.at(-1)).toEqual(h.ks.state());
  });

  it('a press listener that throws harms nothing: the other listeners, the core and the triggers are all reached', () => {
    const h = build({ groups: ['g1'] });
    const seen: PressCause[] = [];
    h.ks.onPress(() => {
      throw new Error('listener');
    });
    h.ks.onPress((c) => void seen.push(c));
    h.ks.press('trip');
    expect(seen).toEqual(['trip']);
    expect(h.told).toEqual([kill(1)]);
    expect(h.trig.ids()).toEqual(['g1']);
    expect(h.ks.state()).toEqual({ stopping: true, waitingFor: 'triggers', cause: 'trip' });
    expect(h.logs).toContain('a kill switch listener failed');
  });

  it('a state listener that throws harms nothing: the others are told, and the press runs to its end', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.onState(() => {
      throw new Error('listener');
    });
    const seen: KillSwitchState[] = [];
    h.ks.onState((s) => void seen.push(s));
    h.ks.press('button');
    expect(seen).toEqual([{ stopping: true, waitingFor: 'triggers', cause: 'owner' }]);
    expect(h.logs).toContain('a kill switch listener failed');
    expect(h.trig.ids()).toEqual(['g1']);
    await runToEnd(h, 1);
    expect(h.told).toEqual([kill(1), killOver(1)]);
    expect(seen.map((s) => (s.stopping ? s.waitingFor : 'over'))).toEqual(['triggers', 'cancels', 'resets', 'over']);
  });

  it('a logger that throws harms nothing, even where a listener fails too: the press runs to its end', async () => {
    const h = build({
      groups: ['g1'],
      log: () => {
        throw new Error('log');
      },
    });
    h.ks.onPress(() => {
      throw new Error('press listener');
    });
    h.ks.onState(() => {
      throw new Error('state listener');
    });
    h.ks.press('button');
    expect(h.told).toEqual([kill(1)]);
    expect(h.trig.ids()).toEqual(['g1']);
    await h.trig.answer('retry');
    await h.timers.fireBackoff();
    await runToEnd(h, 1);
    expect(h.told).toEqual([kill(1), killOver(1)]);
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 1 } });
  });

  it('a core send that throws harms nothing: it is logged, and the triggers, the resets and the end go on', async () => {
    const h = build({
      groups: ['g1'],
      tellCore: () => {
        throw new Error('channel closed');
      },
    });
    h.ks.press('button');
    expect(h.order).toEqual(['press owner', 'state triggers', 'trigger g1']);
    expect(h.logs).toContain('kill switch: the core could not be told');
    await runToEnd(h, 1);
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 1 } });
    expect(h.logs.filter((l) => l === 'kill switch: the core could not be told')).toHaveLength(2); // the kill and the kill-over
  });

  it('a listener is no longer told once its stop function is called', () => {
    const h = build();
    const causes: PressCause[] = [];
    const states: KillSwitchState[] = [];
    const offPress = h.ks.onPress((c) => void causes.push(c));
    const offState = h.ks.onState((s) => void states.push(s));
    offPress();
    offState();
    h.ks.press('button');
    expect(causes).toEqual([]);
    expect(states).toEqual([]);
    expect(h.causes).toEqual(['owner']); // the others still are
  });

  it('never logs a group id', async () => {
    const id = 'secret-group-id-7f3a';
    let throwFirst = true;
    const h = build({
      groups: [id],
      trigger: (inner) => (g, signal) => {
        if (throwFirst) {
          throwFirst = false;
          throw new Error(`no group ${g}`);
        }
        return inner(g, signal);
      },
    });
    h.ks.press('trip');
    await settle();
    await h.timers.fireBackoff();
    nth(h.trig.calls, 0).fail(new Error(id));
    await settle();
    await h.timers.fireBackoff();
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    await h.rst.answer('retry');
    await h.timers.fireBackoff();
    await h.rst.answer('confirmed');
    expect(h.ks.state().stopping).toBe(false);
    expect(h.logs.length).toBeGreaterThan(5);
    expect(h.logs.filter((l) => l.includes(id))).toEqual([]);
  });
});

describe('the triggers', () => {
  it('triggers every held group within the press, each call with a signal of its own and a cut-off of TRIGGER_CALL_TIMEOUT_MS', () => {
    const h = build({ groups: ['g1', 'g2', 'g3'] });
    h.ks.press('button');
    expect(h.trig.ids()).toEqual(['g1', 'g2', 'g3']);
    const signals = h.trig.calls.map((c) => c.signal);
    expect(new Set(signals).size).toBe(3);
    expect(signals.every((s) => s instanceof AbortSignal && !s.aborted)).toBe(true);
    expect(h.timers.armed()).toEqual([CUT, CUT, CUT]);
    expect(h.rst.calls).toEqual([]);
  });

  it('a confirmed group is not triggered again; the others are, in a round 1 s later', async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    await h.trig.answer('confirmed', ['g1']);
    await h.trig.answer('retry', ['g2']);
    expect(h.logs).toContain('kill switch: order group triggers: 1 confirmed, 1 to retry');
    expect(h.ks.state().waitingFor).toBe('triggers');
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]); // the calls' cut-offs were cleared
    expect(await h.timers.fireBackoff()).toBe(RETRY_FIRST_MS);
    expect(h.trig.ids()).toEqual(['g1', 'g2', 'g2']);
    await h.trig.answer('confirmed');
    expect(h.logs).toContain('kill switch: order group triggers: 1 confirmed, 0 to retry');
    expect(h.logs).toContain('kill switch: every order group is triggered');
    expect(h.ks.state().waitingFor).toBe('cancels');
    expect(h.timers.armed()).toEqual([]);
  });

  it("a 'retry', a throw, a rejection and any answer but 'confirmed' all count as a retry", async () => {
    let g3Throws = true;
    const h = build({
      groups: ['g1', 'g2', 'g3', 'g4'],
      trigger: (inner) => (id, signal) => {
        if (id === 'g3' && g3Throws) throw new Error('at once');
        return inner(id, signal);
      },
    });
    h.ks.press('button');
    expect(h.trig.ids()).toEqual(['g1', 'g2', 'g4']); // g3's call threw at once
    nth(h.trig.calls, 0).answer('retry');
    nth(h.trig.calls, 1).fail(new Error('network'));
    nth(h.trig.calls, 2).answer('triggered' as unknown as Result);
    await settle();
    expect(h.logs).toContain('kill switch: order group triggers: 0 confirmed, 4 to retry');
    expect(h.ks.state().waitingFor).toBe('triggers');
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    g3Throws = false;
    await h.timers.fireBackoff();
    expect(h.trig.ids()).toEqual(['g1', 'g2', 'g4', 'g1', 'g2', 'g3', 'g4']);
    await h.trig.answer('confirmed');
    expect(h.logs).toContain('kill switch: order group triggers: 4 confirmed, 0 to retry');
    expect(h.ks.state().waitingFor).toBe('cancels');
  });

  it('a call that never settles is cut off at TRIGGER_CALL_TIMEOUT_MS as a retry, its signal aborted, and its late answer changes nothing', async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    await h.trig.answer('confirmed', ['g1']);
    const g2 = nth(h.trig.calls, 1);
    // the round waits on g2: no backoff and no line yet, only g2's cut-off
    expect(h.timers.armed()).toEqual([CUT]);
    expect(anyLog(h, 'kill switch: order group triggers')).toBe(false);
    expect(g2.signal.aborted).toBe(false);
    await h.timers.fireCutoffs();
    expect(g2.signal.aborted).toBe(true);
    expect(h.logs).toContain('kill switch: order group triggers: 1 confirmed, 1 to retry');
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    g2.answer('confirmed'); // too late: it counted as a retry
    await settle();
    expect(h.ks.state().waitingFor).toBe('triggers');
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    await h.timers.fireBackoff();
    expect(h.trig.ids()).toEqual(['g1', 'g2', 'g2']);
    expect(nth(h.trig.calls, 2).signal).not.toBe(g2.signal);
    expect(nth(h.trig.calls, 2).signal.aborted).toBe(false);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
  });

  it('a call that answers in time has its cut-off cleared and its signal left alone', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    expect(h.timers.armed()).toEqual([CUT]);
    await h.trig.answer('confirmed');
    expect(h.timers.armed()).toEqual([]);
    expect(nth(h.trig.calls, 0).signal.aborted).toBe(false);
  });

  it('the rounds back off 1 s, doubling to a cap of 30 s', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await h.trig.answer('retry');
      waits.push(await h.timers.fireBackoff());
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    expect(h.trig.ids()).toHaveLength(9);
    expect(h.ks.state().waitingFor).toBe('triggers');
  });

  it('a group first held while a round is in flight is triggered in a round 1 s later, and only it', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    h.held.groups = ['g1', 'g2']; // the core made g2 while g1's call was in flight
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('triggers');
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    await h.timers.fireBackoff();
    expect(h.trig.ids()).toEqual(['g1', 'g2']);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
  });

  it('a group first held while the loop waits is triggered in the next round', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('retry');
    h.held.groups = ['g1', 'g2'];
    await h.timers.fireBackoff();
    expect(h.trig.ids()).toEqual(['g1', 'g1', 'g2']);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
  });

  it('a group no longer held while the loop waits stops being needed: the next round calls nothing and the triggers are done', async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    await h.trig.answer('confirmed', ['g1']);
    await h.trig.answer('retry', ['g2']);
    h.held.groups = ['g1'];
    await h.timers.fireBackoff();
    expect(h.trig.ids()).toEqual(['g1', 'g2']);
    expect(h.ks.state().waitingFor).toBe('cancels');
    expect(h.timers.armed()).toEqual([]);
  });

  it('a group no longer held while its call is in flight stops being needed: its retry ends nothing, and the triggers are done at once', async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    h.held.groups = ['g1'];
    await h.trig.answer('confirmed', ['g1']);
    await h.trig.answer('retry', ['g2']);
    expect(h.ks.state().waitingFor).toBe('cancels');
    expect(h.timers.armed()).toEqual([]);
  });

  it('groups() throwing makes the round not done: nothing is triggered, and the round is tried again after the backoff', async () => {
    const h = build({ groups: ['g1'] });
    h.held.throwing = true;
    h.ks.press('button');
    expect(h.trig.calls).toEqual([]);
    expect(h.ks.state().waitingFor).toBe('triggers');
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    h.held.throwing = false;
    await h.timers.fireBackoff();
    expect(h.trig.ids()).toEqual(['g1']);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
  });

  it('groups() throwing after the calls makes the round not done, and the next round triggers no group already confirmed', async () => {
    const h = build({ groups: ['g1'] });
    h.held.throwOnRead.add(2); // a round reads the groups before its calls and again after them
    h.ks.press('button');
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('triggers');
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    await h.timers.fireBackoff();
    expect(h.trig.ids()).toEqual(['g1']);
    expect(h.ks.state().waitingFor).toBe('cancels');
  });

  it('with no groups held, the triggers are done at once, within the press, and it waits for the cancels', () => {
    const h = build();
    h.ks.press('button');
    expect(h.ks.state()).toEqual({ stopping: true, waitingFor: 'cancels', cause: 'owner' });
    expect(h.waits()).toEqual(['triggers', 'cancels']);
    expect(h.trig.calls).toEqual([]);
    expect(h.timers.armed()).toEqual([]);
    expect(h.logs).toContain('kill switch: every order group is triggered');
    expect(anyLog(h, 'kill switch: order group triggers')).toBe(false);
  });
});

describe('waitingFor', () => {
  it('goes triggers, then cancels once every trigger is confirmed, then resets once the core has swept, then the press is over', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    expect(h.ks.state().waitingFor).toBe('triggers');
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
    expect(h.rst.calls).toEqual([]); // no reset before the core's answer
    h.ks.onSwept(1);
    expect(h.ks.state().waitingFor).toBe('resets');
    expect(h.rst.ids()).toEqual(['g1']);
    await h.rst.answer('confirmed');
    expect(h.ks.state().stopping).toBe(false);
    expect(h.ks.state().waitingFor).toBeUndefined();
    expect(h.waits()).toEqual(['triggers', 'cancels', 'resets', 'over']);
  });

  it('with no answer from the core the press waits at the cancels with no timer armed, and keeps its id for a core that starts', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'cancels' });
    expect(h.timers.armed()).toEqual([]);
    expect(h.ks.pressUnderWay()).toBe(1);
    expect(h.told).toEqual([kill(1)]);
    expect(h.rst.calls).toEqual([]);
  });
});

describe('onSwept', () => {
  it('only the id of the press under way counts: another number, or anything but a number, changes nothing', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    for (const id of [2, 0, -1, 1.5, Number.NaN, '1', null, undefined, { id: 1 }, [1], true]) h.ks.onSwept(id);
    await settle();
    expect(h.ks.state().waitingFor).toBe('cancels');
    expect(h.rst.calls).toEqual([]);
    expect(h.logs).not.toContain("kill switch: the core found none of improvedbroccoli's orders resting");
    h.ks.onSwept(1);
    expect(h.logs).toContain("kill switch: the core found none of improvedbroccoli's orders resting");
    expect(h.ks.state().waitingFor).toBe('resets');
    expect(h.rst.ids()).toEqual(['g1']);
  });

  it('an id from an earlier press that ended changes nothing', () => {
    const h = build();
    h.ks.press('button');
    h.ks.onSwept(1);
    h.ks.press('button');
    h.ks.onSwept(1);
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'cancels' });
    expect(h.told).toEqual([kill(1), killOver(1), kill(2)]);
    h.ks.onSwept(2);
    expect(h.ks.state().stopping).toBe(false);
    expect(h.told).toEqual([kill(1), killOver(1), kill(2), killOver(2)]);
  });

  it('an answer before the triggers are done waits for them: the resets begin only once every trigger is confirmed', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    h.ks.onSwept(1);
    expect(h.ks.state().waitingFor).toBe('triggers');
    expect(h.rst.calls).toEqual([]);
    await h.trig.answer('retry');
    await h.timers.fireBackoff();
    expect(h.ks.state().waitingFor).toBe('triggers');
    expect(h.rst.calls).toEqual([]);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('resets');
    expect(h.rst.ids()).toEqual(['g1']);
    expect(h.waits()).toEqual(['triggers', 'resets']); // straight from the triggers to the resets
  });

  it('a second answer for the same press starts no second reset loop', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    h.ks.onSwept(1);
    expect(h.rst.ids()).toEqual(['g1']);
    await h.rst.answer('retry');
    h.ks.onSwept(1);
    await settle();
    expect(h.rst.ids()).toEqual(['g1']);
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    expect(h.logs.filter((l) => l === "kill switch: the core found none of improvedbroccoli's orders resting")).toHaveLength(1);
  });
});

describe('the resets', () => {
  it('resets every held group; once each is confirmed the press ends: not stopping, done with now() and the count, kill-over once, a log line', async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.clock.ms = 5_000;
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    expect(h.rst.ids()).toEqual(['g1', 'g2']);
    const signals = h.rst.calls.map((c) => c.signal);
    expect(signals[0]).not.toBe(signals[1]);
    expect(h.timers.armed()).toEqual([CUT, CUT]);
    h.clock.ms = 9_000; // done takes the time of the end, not of the press
    await h.rst.answer('confirmed');
    expect(h.ks.state()).toEqual({ stopping: false, cause: 'owner', done: { atMs: 9_000, groupsReset: 2 } });
    expect(h.told).toEqual([kill(1), killOver(1)]);
    expect(h.logs).toContain('kill switch: order group resets: 2 confirmed, 0 to retry');
    expect(h.logs.at(-1)).toBe('kill switch: done; 2 order group(s) reset; trading goes on');
    expect(signals.map((s) => s.aborted)).toEqual([false, false]);
    expect(h.timers.armed()).toEqual([]);
    expect(h.ks.pressUnderWay()).toBeUndefined();
    // and nothing more is sent or called
    h.ks.onSwept(1);
    await settle();
    expect(h.told).toEqual([kill(1), killOver(1)]);
    expect(h.trig.calls).toHaveLength(2);
    expect(h.rst.calls).toHaveLength(2);
  });

  it('retries the resets not confirmed, backing off from 1 s again however long the triggers took', async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    await h.trig.answer('confirmed', ['g1']);
    await h.trig.answer('retry', ['g2']);
    const triggerWaits: number[] = [];
    for (let i = 0; i < 2; i++) {
      triggerWaits.push(await h.timers.fireBackoff());
      await h.trig.answer('retry');
    }
    triggerWaits.push(await h.timers.fireBackoff());
    await h.trig.answer('confirmed');
    expect(triggerWaits).toEqual([1_000, 2_000, 4_000]);
    expect(h.trig.ids()).toEqual(['g1', 'g2', 'g2', 'g2', 'g2']);
    h.ks.onSwept(1);
    await h.rst.answer('confirmed', ['g1']);
    await h.rst.answer('retry', ['g2']);
    expect(h.logs).toContain('kill switch: order group resets: 1 confirmed, 1 to retry');
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'resets' });
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    expect(await h.timers.fireBackoff()).toBe(1_000);
    expect(h.rst.ids()).toEqual(['g1', 'g2', 'g2']); // g1 is not reset again
    await h.rst.answer('retry');
    expect(await h.timers.fireBackoff()).toBe(2_000);
    await h.rst.answer('confirmed');
    expect(h.rst.ids()).toEqual(['g1', 'g2', 'g2', 'g2']);
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 2 } });
  });

  it('the reset rounds back off 1 s, doubling to a cap of 30 s', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await h.rst.answer('retry');
      waits.push(await h.timers.fireBackoff());
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    expect(h.rst.ids()).toHaveLength(9);
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'resets' });
    expect(h.told).toEqual([kill(1)]);
  });

  it("a 'retry', a throw, a rejection, any answer but 'confirmed' and a call cut off all count as a retry for a reset", async () => {
    let g3Throws = true;
    const h = build({
      groups: ['g1', 'g2', 'g3', 'g4', 'g5'],
      reset: (inner) => (id, signal) => {
        if (id === 'g3' && g3Throws) throw new Error('at once');
        return inner(id, signal);
      },
    });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    expect(h.rst.ids()).toEqual(['g1', 'g2', 'g4', 'g5']); // g3's call threw at once
    const g4 = nth(h.rst.calls, 2);
    nth(h.rst.calls, 0).answer('retry');
    nth(h.rst.calls, 1).fail(new Error('network'));
    nth(h.rst.calls, 3).answer('gone' as unknown as Result);
    await settle();
    // the round waits on g4, which never answers
    expect(anyLog(h, 'kill switch: order group resets')).toBe(false);
    expect(h.timers.armed()).toEqual([CUT]);
    await h.timers.fireCutoffs();
    expect(g4.signal.aborted).toBe(true);
    expect(h.logs).toContain('kill switch: order group resets: 0 confirmed, 5 to retry');
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'resets' });
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    g4.answer('confirmed'); // too late: it counted as a retry
    await settle();
    expect(h.ks.state().stopping).toBe(true);
    g3Throws = false;
    await h.timers.fireBackoff();
    expect(h.rst.ids()).toEqual(['g1', 'g2', 'g4', 'g5', 'g1', 'g2', 'g3', 'g4', 'g5']);
    await h.rst.answer('confirmed');
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 5 } });
    expect(h.told).toEqual([kill(1), killOver(1)]);
  });

  it('groups() throwing during the resets makes the round not done: nothing ends, and the round is tried again', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.held.throwing = true;
    h.ks.onSwept(1);
    expect(h.rst.calls).toEqual([]);
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'resets' });
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    expect(h.told).toEqual([kill(1)]);
    h.held.throwing = false;
    await h.timers.fireBackoff();
    expect(h.rst.ids()).toEqual(['g1']);
    await h.rst.answer('confirmed');
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 1 } });
  });

  it('groups() throwing after the reset calls makes the round not done, and the next round resets no group already confirmed', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed'); // reads 1 and 2
    h.ks.onSwept(1); // read 3, before the reset calls
    h.held.throwOnRead.add(4); // after them
    await h.rst.answer('confirmed');
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'resets' });
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    await h.timers.fireBackoff();
    expect(h.rst.ids()).toEqual(['g1']);
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 1 } });
  });

  it('a group first held during the resets is reset too, before the press ends', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    h.held.groups = ['g1', 'g2'];
    await h.rst.answer('confirmed');
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'resets' });
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    await h.timers.fireBackoff();
    expect(h.rst.ids()).toEqual(['g1', 'g2']);
    await h.rst.answer('confirmed');
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 2 } });
    expect(h.told).toEqual([kill(1), killOver(1)]);
  });

  it('a group no longer held stops being needed for the end', async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    await h.rst.answer('confirmed', ['g1']);
    await h.rst.answer('retry', ['g2']);
    h.held.groups = ['g1'];
    await h.timers.fireBackoff();
    expect(h.rst.ids()).toEqual(['g1', 'g2']);
    expect(h.ks.state()).toEqual({ stopping: false, cause: 'owner', done: { atMs: h.clock.ms, groupsReset: 1 } });
    expect(h.told).toEqual([kill(1), killOver(1)]);
  });

  it("with no groups, the press ends at the core's answer, having reset none", () => {
    const h = build();
    h.ks.press('button');
    h.clock.ms = 2_000_000;
    h.ks.onSwept(1);
    expect(h.ks.state()).toEqual({ stopping: false, cause: 'owner', done: { atMs: 2_000_000, groupsReset: 0 } });
    expect(h.told).toEqual([kill(1), killOver(1)]);
    expect(h.rst.calls).toEqual([]);
    expect(h.timers.armed()).toEqual([]);
    expect(h.logs).toContain('kill switch: done; 0 order group(s) reset; trading goes on');
    expect(h.waits()).toEqual(['triggers', 'cancels', 'resets', 'over']);
  });

  it("the cause stays the last press's after the end, and done stays through the next press until that one ends", () => {
    const h = build();
    h.clock.ms = 10;
    h.ks.press('trip');
    h.ks.onSwept(1);
    expect(h.ks.state()).toEqual({ stopping: false, cause: 'trip', done: { atMs: 10, groupsReset: 0 } });
    h.clock.ms = 20;
    h.ks.press('hotkey');
    expect(h.ks.state()).toEqual({ stopping: true, waitingFor: 'cancels', cause: 'owner', done: { atMs: 10, groupsReset: 0 } });
    h.ks.onSwept(2);
    expect(h.ks.state()).toEqual({ stopping: false, cause: 'owner', done: { atMs: 20, groupsReset: 0 } });
  });
});

describe('a press during a press', () => {
  it("takes the next id and the new cause, drops the earlier press's backoff, and triggers every group afresh, confirmed ones included", async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('trip');
    await h.trig.answer('confirmed', ['g1']);
    await h.trig.answer('retry', ['g2']);
    expect(h.timers.backoffs()).toEqual([RETRY_FIRST_MS]);
    h.ks.press('button');
    expect(h.told).toEqual([kill(1), kill(2)]);
    expect(h.causes).toEqual(['trip', 'owner']);
    expect(h.ks.state()).toEqual({ stopping: true, waitingFor: 'triggers', cause: 'owner' });
    expect(h.ks.pressUnderWay()).toBe(2);
    expect(h.timers.backoffs()).toEqual([]);
    expect(h.trig.ids()).toEqual(['g1', 'g2', 'g1', 'g2']);
    await h.timers.fireCleared(); // the earlier press's timer, as if it fired all the same: it runs no round
    expect(h.trig.ids()).toHaveLength(4);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
  });

  it("aborts the earlier press's calls still in flight, and leaves the new press's own alone", () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    const early = [...h.trig.calls];
    h.ks.press('hotkey');
    expect(early.map((c) => c.signal.aborted)).toEqual([true, true]);
    const later = h.trig.calls.slice(early.length);
    expect(later.map((c) => c.signal.aborted)).toEqual([false, false]);
  });

  it("the earlier press's late answers change nothing: no line, no timer, and its confirmations don't carry over", async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    const early = [...h.trig.calls];
    h.ks.press('hotkey');
    nth(early, 0).answer('confirmed');
    nth(early, 1).answer('retry');
    await settle();
    expect(anyLog(h, 'kill switch: order group triggers')).toBe(false);
    expect(h.timers.backoffs()).toEqual([]);
    expect(h.ks.state().waitingFor).toBe('triggers');
    await h.trig.answer('retry'); // the later press's own calls
    expect(h.logs).toContain('kill switch: order group triggers: 0 confirmed, 2 to retry');
    expect(h.timers.backoffs()).toEqual([RETRY_FIRST_MS]);
    await h.timers.fireBackoff();
    expect(h.trig.ids()).toEqual(['g1', 'g2', 'g1', 'g2', 'g1', 'g2']); // g1 again: the earlier press's confirmation doesn't count
  });

  it("an answer from the core for the earlier id is ignored, and the earlier press's kill-over is never sent", async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
    h.ks.press('button');
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
    h.ks.onSwept(1);
    await settle();
    expect(h.ks.state().waitingFor).toBe('cancels');
    expect(h.rst.calls).toEqual([]);
    h.ks.onSwept(2);
    await h.rst.answer('confirmed');
    expect(h.told).toEqual([kill(1), kill(2), killOver(2)]);
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 1 } });
  });

  it("a press during the resets starts over at the triggers; the earlier resets' late answers end nothing", async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    const earlyReset = nth(h.rst.calls, 0);
    h.ks.press('trip');
    expect(h.ks.state()).toEqual({ stopping: true, waitingFor: 'triggers', cause: 'trip' });
    expect(h.trig.ids()).toEqual(['g1', 'g1']);
    earlyReset.answer('confirmed');
    await settle();
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'triggers' });
    expect(h.told).toEqual([kill(1), kill(2)]);
    expect(anyLog(h, 'kill switch: order group resets')).toBe(false);
    await h.trig.answer('confirmed');
    h.ks.onSwept(2);
    expect(h.rst.ids()).toEqual(['g1', 'g1']); // reset afresh
    await h.rst.answer('confirmed');
    expect(h.told).toEqual([kill(1), kill(2), killOver(2)]);
    expect(h.ks.state()).toMatchObject({ stopping: false, cause: 'trip', done: { groupsReset: 1 } });
  });

  it("a press during the resets' backoff drops it: the earlier press's timer runs no reset round", async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    await h.rst.answer('retry');
    expect(h.timers.backoffs()).toEqual([RETRY_FIRST_MS]);
    h.ks.press('button');
    expect(h.timers.backoffs()).toEqual([]);
    await h.timers.fireCleared();
    expect(h.rst.calls).toHaveLength(1);
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'triggers' });
    expect(h.told).toEqual([kill(1), kill(2)]);
  });
});

describe('pressUnderWay', () => {
  it('is undefined before any press, the id while one is under way, and undefined after its end and after stop()', () => {
    const h = build();
    expect(h.ks.pressUnderWay()).toBeUndefined();
    h.ks.press('button');
    expect(h.ks.pressUnderWay()).toBe(1);
    h.ks.press('button');
    expect(h.ks.pressUnderWay()).toBe(2);
    h.ks.onSwept(2);
    expect(h.ks.pressUnderWay()).toBeUndefined();
    h.ks.press('tray');
    expect(h.ks.pressUnderWay()).toBe(3);
    h.ks.stop();
    expect(h.ks.pressUnderWay()).toBeUndefined();
  });
});

describe('stop', () => {
  it('after stop() no round runs, no timer is armed and no call is made; a press or an answer from the core does nothing', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('retry');
    expect(h.timers.armed()).toEqual([RETRY_FIRST_MS]);
    h.ks.stop();
    expect(h.timers.armed()).toEqual([]);
    await h.timers.fireCleared(); // a timer that fires although cleared runs no round
    expect(h.trig.calls).toHaveLength(1);
    const before = { told: [...h.told], logs: h.logs.length, states: h.states.length, causes: h.causes.length };
    h.ks.press('button');
    h.ks.press('trip', 'while-closed');
    h.ks.onSwept(1);
    await settle();
    expect({ told: h.told, logs: h.logs.length, states: h.states.length, causes: h.causes.length }).toEqual(before);
    expect(h.trig.calls).toHaveLength(1);
    expect(h.rst.calls).toEqual([]);
    expect(h.timers.armed()).toEqual([]);
  });

  it('aborts the trigger calls in flight and clears their cut-offs; their round then logs nothing, arms nothing and sends nothing', async () => {
    const h = build({ groups: ['g1', 'g2'] });
    h.ks.press('button');
    expect(h.timers.armed()).toEqual([CUT, CUT]);
    h.ks.stop();
    expect(h.trig.calls.map((c) => c.signal.aborted)).toEqual([true, true]);
    expect(h.timers.armed()).toEqual([]);
    await settle();
    await h.trig.answer('confirmed'); // late answers
    expect(anyLog(h, 'kill switch: order group triggers')).toBe(false);
    expect(h.timers.armed()).toEqual([]);
    expect(h.rst.calls).toEqual([]);
    expect(h.told).toEqual([kill(1)]);
  });

  it('aborts a reset call in flight; its late answer ends nothing', async () => {
    const h = build({ groups: ['g1'] });
    h.ks.press('button');
    await h.trig.answer('confirmed');
    h.ks.onSwept(1);
    const r = nth(h.rst.calls, 0);
    h.ks.stop();
    expect(r.signal.aborted).toBe(true);
    expect(h.timers.armed()).toEqual([]);
    r.answer('confirmed');
    await settle();
    expect(h.told).toEqual([kill(1)]);
    expect(anyLog(h, 'kill switch: done')).toBe(false);
    expect(anyLog(h, 'kill switch: order group resets')).toBe(false);
  });

  it('twice, or before any press, is harmless', () => {
    const h = build();
    h.ks.stop();
    expect(() => h.ks.stop()).not.toThrow();
    h.ks.press('button');
    expect(h.told).toEqual([]);
    expect(h.states).toEqual([]);
    expect(h.ks.state()).toEqual({ stopping: false });
  });
});

describe('timer faults', () => {
  it('a backoff that cannot be armed is logged, and the press stays stopping until the next press, which starts afresh', async () => {
    const h = build({ groups: ['g1'], timers: { throwOnSet: (ms) => ms !== CUT } });
    h.ks.press('button');
    await h.trig.answer('retry');
    expect(h.logs).toContain('kill switch: the next round could not be armed');
    expect(h.ks.state()).toMatchObject({ stopping: true, waitingFor: 'triggers' });
    expect(h.ks.pressUnderWay()).toBe(1);
    h.ks.press('button');
    expect(h.trig.ids()).toEqual(['g1', 'g1']);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
  });

  it('a cut-off that cannot be armed: the call is still made, its answer still counts, and stop() still aborts it', async () => {
    const h = build({ groups: ['g1'], timers: { throwOnSet: (ms) => ms === CUT } });
    h.ks.press('button');
    expect(h.trig.ids()).toEqual(['g1']);
    expect(h.timers.armed()).toEqual([]);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
    h.ks.onSwept(1);
    const r = nth(h.rst.calls, 0);
    h.ks.stop();
    expect(r.signal.aborted).toBe(true);
  });

  it('a clearTimer that throws harms nothing: a stale timer finds its press ended, the press still ends, and stop() does not throw', async () => {
    const h = build({ groups: ['g1'], timers: { throwOnClear: true } });
    h.ks.press('button');
    await h.trig.answer('retry'); // the call's cut-off is not cleared
    h.ks.press('hotkey'); // nor is the earlier press's backoff
    await h.timers.fireBackoff(); // which fires: its press has been replaced
    expect(h.trig.ids()).toEqual(['g1', 'g1']);
    await h.trig.answer('confirmed');
    expect(h.ks.state().waitingFor).toBe('cancels');
    await h.timers.fireCutoffs(); // the stale cut-offs fire late: their calls are done
    expect(h.ks.state().waitingFor).toBe('cancels');
    h.ks.onSwept(2);
    await h.rst.answer('confirmed');
    expect(h.told).toEqual([kill(1), kill(2), killOver(2)]);
    expect(h.ks.state()).toMatchObject({ stopping: false, done: { groupsReset: 1 } });
    h.ks.press('button');
    await h.trig.answer('retry');
    expect(() => h.ks.stop()).not.toThrow();
    await h.timers.fireBackoff(); // not cleared by stop(): it runs no round
    expect(h.trig.ids()).toEqual(['g1', 'g1', 'g1']);
  });
});
