import { describe, expect, it } from 'vitest';
import { createKillSwitch, REST_CHECK_TIMEOUT_MS, TRIGGER_CALL_TIMEOUT_MS, type KillSwitchHolder } from './kill-switch';
import { createLatchHolder } from './latch-holder';
import type { LatchStore } from './latch';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

/** A timer the test drives: nothing runs until `fire()`, which runs the earliest one that is not cleared. */
function fakeTimers() {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  return {
    setTimer: (fn: () => void, ms: number): unknown => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t: unknown): void => void ((t as { cleared: boolean }).cleared = true),
    armed: () => timers.filter((t) => !t.cleared).map((t) => t.ms),
    fire: async (): Promise<number> => {
      const t = timers.find((x) => !x.cleared);
      if (!t) throw new Error('no timer armed');
      t.cleared = true;
      t.fn();
      await settle();
      return t.ms;
    },
    /** Runs the callback of the last 1 s-or-more backoff timer that was cleared, as a timer that could not be cleared would. */
    fireCleared: async (): Promise<void> => {
      const t = [...timers].reverse().find((x) => x.cleared && x.ms !== TRIGGER_CALL_TIMEOUT_MS);
      if (!t) throw new Error('no cleared timer');
      t.fn();
      await settle();
    },
  };
}

/** A holder the test drives. `calls` records the order of what the kill switch asked of it. */
function fakeHolder(o: { latched?: boolean; groups?: string[]; pending?: boolean } = {}) {
  const calls: string[] = [];
  const listeners = new Set<() => void>();
  const s = {
    latched: o.latched ?? false,
    saving: false,
    pending: o.pending ?? false,
    groups: o.groups ?? [],
    groupsCalls: 0,
    /** The number of the `groups()` call that throws (1 = the first). */
    groupsThrowAt: 0,
    flagSaves: [] as boolean[],
    /** What the next `setTriggerPending` answers (true = saved); one entry per call, then true. */
    flagAnswers: [] as boolean[],
    rearmError: undefined as Error | undefined,
    rearmHook: undefined as undefined | (() => void),
  };
  const notify = (): void => listeners.forEach((l) => l());
  const holder: KillSwitchHolder = {
    isLatched: () => s.latched,
    saving: () => s.saving,
    latch: async () => {
      calls.push('latch');
      s.latched = true;
      notify();
      return true;
    },
    rearm: async () => {
      calls.push('rearm');
      s.rearmHook?.();
      if (s.rearmError) throw s.rearmError;
      s.latched = false;
      notify();
    },
    groups: () => {
      s.groupsCalls++;
      if (s.groupsCalls === s.groupsThrowAt) throw new Error('groups');
      return s.groups;
    },
    triggerPending: () => s.pending,
    setTriggerPending: async (on) => {
      calls.push(`flag:${on}`);
      s.flagSaves.push(on);
      s.pending = on;
      notify();
      return s.flagAnswers.length ? (s.flagAnswers.shift() as boolean) : true;
    },
    onStatus: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
  return { holder, calls, s, notify };
}

type Result = 'confirmed' | 'retry';
type Answer = 'confirmed' | 'cancelled' | 'unavailable';
function build(
  h: ReturnType<typeof fakeHolder>,
  o: {
    trigger?: ((id: string, signal: AbortSignal) => Promise<Result>) | null;
    /** The reset function; null = none given. By default every reset is confirmed at once. */
    reset?: ((id: string, signal: AbortSignal) => Promise<Result>) | null;
    /** The re-arm's check that nothing rests (step 8b-ii); null = none given. By default it answers 'none' at once. */
    check?: ((groups: string[], signal: AbortSignal) => Promise<'none' | 'rests' | 'unchecked'>) | null;
    confirm?: () => Promise<Answer>;
    log?: (l: string) => void;
  } = {},
) {
  const logs: string[] = [];
  const timers = fakeTimers();
  const triggered: string[] = [];
  const resets: { id: string; signal: AbortSignal }[] = [];
  const reset = async (id: string, signal: AbortSignal): Promise<Result> => {
    h.calls.push('reset');
    resets.push({ id, signal });
    return 'confirmed';
  };
  const results = new Map<string, Result[]>();
  const trigger = async (id: string): Promise<Result> => {
    h.calls.push(`trigger`);
    triggered.push(id);
    const q = results.get(id);
    return q && q.length ? (q.shift() as Result) : 'confirmed';
  };
  const checks: { groups: string[]; signal: AbortSignal }[] = [];
  const check = async (groups: string[], signal: AbortSignal): Promise<'none'> => {
    checks.push({ groups, signal });
    return 'none';
  };
  const ks = createKillSwitch({
    holder: h.holder,
    ...(o.trigger === null ? {} : { triggerGroup: o.trigger ?? trigger }),
    ...(o.reset === null ? {} : { resetGroup: o.reset ?? reset }),
    ...(o.check === null ? {} : { checkNothingRests: o.check ?? check }),
    confirmRearm: o.confirm ?? (async () => 'confirmed'),
    log: o.log ?? ((l) => logs.push(l)),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { ks, logs, timers, triggered, results, resets, checks };
}

const never = (): Promise<never> => new Promise<never>(() => undefined);

describe('press', () => {
  it('logs the fixed phrase with the source, and latches', async () => {
    const h = fakeHolder();
    const { ks, logs } = build(h);
    await ks.press('hotkey');
    expect(logs[0]).toBe('kill switch pressed (hotkey)');
    expect(h.s.latched).toBe(true);
    await ks.press('tray');
    expect(logs).toContain('kill switch pressed (tray)');
  });

  it('latches before any flag or trigger, all in the press itself, before any await', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks } = build(h);
    const done = ks.press('button');
    // Nothing has been awaited yet: the holder was called in this order, and the trigger is already on its way.
    expect(h.calls).toEqual(['latch', 'flag:true', 'trigger']);
    await done;
    await settle();
    expect(h.calls.slice(0, 3)).toEqual(['latch', 'flag:true', 'trigger']);
  });

  it('without groups: latches, sets no flag, triggers nothing, starts no timer', async () => {
    const h = fakeHolder();
    const { ks, timers, triggered } = build(h);
    await ks.press('button');
    await settle();
    expect(h.calls).toEqual(['latch']);
    expect(triggered).toEqual([]);
    expect(timers.armed()).toEqual([]);
    expect(ks.state().triggerPending).toBe(false);
  });

  it('with groups: sets the flag, triggers each group once, then clears the flag', async () => {
    const h = fakeHolder({ groups: ['g1', 'g2'] });
    const { ks, triggered, logs, timers } = build(h);
    await ks.press('button');
    await settle();
    expect(triggered.sort()).toEqual(['g1', 'g2']);
    expect(h.s.flagSaves).toEqual([true, false]);
    expect(h.s.pending).toBe(false);
    expect(timers.armed()).toEqual([]);
    expect(logs).toContain('order group triggers: 2 confirmed, 0 to retry');
    expect(logs).toContain('every order group is triggered; the trigger is no longer pending');
  });

  it('does not wait on the trigger calls', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks } = build(h, { trigger: () => never() });
    await expect(ks.press('button')).resolves.toBeUndefined();
    expect(ks.state().triggerPending).toBe(true);
  });

  it('a latch or a flag save that never settles does not hold back the trigger', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    h.holder.latch = () => {
      h.calls.push('latch');
      h.s.latched = true;
      return never();
    };
    h.holder.setTriggerPending = (on) => {
      h.calls.push(`flag:${on}`);
      h.s.pending = on;
      return on ? never() : Promise.resolve(true);
    };
    const { ks, triggered } = build(h);
    void ks.press('button');
    expect(h.calls).toEqual(['latch', 'flag:true', 'trigger']);
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(h.calls).toContain('flag:false'); // the loop went on and cleared the flag
  });

  it('a latch that fails does not skip the trigger', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    h.holder.latch = async () => {
      throw new Error('boom');
    };
    const { ks, triggered, logs } = build(h);
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(h.s.flagSaves).toEqual([true, false]);
    expect(logs).toContain('the kill switch press failed');
  });

  it('a latch that throws at once does not skip the trigger either', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    h.holder.latch = () => {
      throw new Error('boom');
    };
    const { ks, triggered, logs } = build(h);
    await expect(ks.press('button')).resolves.toBeUndefined();
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(logs).toContain('the kill switch press failed');
  });

  it('a holder that throws at once while the groups are read does not make the press reject, and the latch is still made', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    h.s.groupsThrowAt = 1;
    const { ks, logs, triggered } = build(h);
    await expect(ks.press('button')).resolves.toBeUndefined();
    expect(logs).toContain('the kill switch press failed');
    expect(h.s.latched).toBe(true);
    expect(triggered).toEqual([]);
  });

  it('never rejects, even if the holder does', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    h.holder.latch = async () => {
      throw new Error('boom');
    };
    h.holder.setTriggerPending = async () => {
      throw new Error('boom');
    };
    const { ks, logs } = build(h);
    await expect(ks.press('button')).resolves.toBeUndefined();
    expect(logs).toContain('the kill switch press failed');
  });

  it('logs the press after calling the holder to latch, and before the flag and the trigger', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks } = build(h, { log: (l) => void (l.startsWith('kill switch pressed') && h.calls.push('logged')) });
    await ks.press('button');
    await settle();
    expect(h.calls.slice(0, 4)).toEqual(['latch', 'logged', 'flag:true', 'trigger']);
  });

  it('a logger that throws does not stop the press: it latches and triggers, and the loop retries', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h, {
      log: () => {
        throw new Error('log');
      },
    });
    results.set('g1', ['retry']);
    await expect(ks.press('button')).resolves.toBeUndefined();
    await settle();
    expect(h.s.latched).toBe(true);
    expect(h.s.flagSaves[0]).toBe(true);
    expect(triggered).toEqual(['g1']);
    expect(timers.armed()).toEqual([1000]);
    await timers.fire();
    expect(triggered).toEqual(['g1', 'g1']);
    expect(ks.state().triggerPending).toBe(false);
  });

  it('never logs a group id', async () => {
    const h = fakeHolder({ groups: ['secret-group-id'] });
    const { ks, logs, results } = build(h, {
      trigger: async () => {
        throw new Error('secret-group-id');
      },
    });
    results.set('secret-group-id', ['retry']);
    await ks.press('button');
    await settle();
    expect(logs.some((l) => l.includes('secret-group-id'))).toBe(false);
  });
});

describe('the trigger loop', () => {
  it('backs off 1 s, doubling to a cap of 30 s', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, results } = build(h);
    results.set('g1', Array(8).fill('retry'));
    await ks.press('button');
    await settle();
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) waits.push(await timers.fire());
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });

  it('keeps pending while a group is not confirmed, then confirms and clears', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, results, logs } = build(h);
    results.set('g1', ['retry', 'retry']);
    await ks.press('button');
    await settle();
    expect(ks.state().triggerPending).toBe(true);
    expect(logs).toContain('order group triggers: 0 confirmed, 1 to retry');
    await timers.fire();
    expect(ks.state().triggerPending).toBe(true);
    await timers.fire();
    expect(ks.state().triggerPending).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('only a clean confirmed counts as confirmed: anything else is a retry', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers } = build(h, { trigger: async () => 'maybe' as unknown as Result });
    await ks.press('button');
    await settle();
    expect(ks.state().triggerPending).toBe(true);
    expect(timers.armed()).toEqual([1000]);
  });

  it('a throwing trigger counts as retry', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    let n = 0;
    const { ks, timers, logs } = build(h, {
      trigger: async () => {
        if (n++ === 0) throw new Error('network');
        return 'confirmed';
      },
    });
    await ks.press('button');
    await settle();
    expect(ks.state().triggerPending).toBe(true);
    expect(timers.armed()).toEqual([1000]);
    expect(logs).toContain('order group triggers: 0 confirmed, 1 to retry');
    await timers.fire();
    expect(ks.state().triggerPending).toBe(false);
  });

  it('a trigger that throws at once counts as retry', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    let n = 0;
    const { ks, timers } = build(h, {
      trigger: () => {
        if (n++ === 0) throw new Error('sync');
        return Promise.resolve('confirmed');
      },
    });
    await ks.press('button');
    await settle();
    expect(timers.armed()).toEqual([1000]);
    await timers.fire();
    expect(ks.state().triggerPending).toBe(false);
  });

  it('a trigger call that never settles times out after 10 s as a retry, and a late answer is ignored', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const late: ((r: Result) => void)[] = [];
    let n = 0;
    const { ks, timers, logs, triggered } = build(h, {
      trigger: (id) => {
        triggered.push(id);
        return n++ === 0 ? new Promise<Result>((r) => late.push(r)) : Promise.resolve('confirmed');
      },
    });
    await ks.press('button');
    await settle();
    expect(timers.armed()).toEqual([10000]); // only the call's timeout: the round is waiting on it
    expect(await timers.fire()).toBe(10000);
    expect(logs).toContain('order group triggers: 0 confirmed, 1 to retry');
    expect(timers.armed()).toEqual([1000]); // the loop went on to its backoff
    late[0]?.('confirmed'); // too late: it was counted as a retry
    await settle();
    expect(ks.state().triggerPending).toBe(true);
    await timers.fire();
    expect(ks.state().triggerPending).toBe(false);
    expect(triggered).toEqual(['g1', 'g1']);
    expect(timers.armed()).toEqual([]); // each call's timeout was cleared when it settled
  });

  it('a group that appears during the loop is triggered too, before the flag is cleared', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, results, triggered } = build(h);
    results.set('g1', ['retry']);
    await ks.press('button');
    await settle();
    triggered.length = 0;
    h.s.groups = ['g1', 'g2'];
    await timers.fire();
    expect([...triggered].sort()).toEqual(['g1', 'g2']);
    expect(ks.state().triggerPending).toBe(false);
    expect(h.s.flagSaves).toEqual([true, false]);
  });

  it('a group that appears while the flag is being cleared is triggered, and the flag goes back', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, triggered, logs } = build(h);
    const original = h.holder.setTriggerPending;
    let added = false;
    h.holder.setTriggerPending = async (on) => {
      const r = await original(on);
      if (!on && !added) {
        added = true;
        h.s.groups = ['g1', 'g2'];
      }
      return r;
    };
    await ks.press('button');
    await settle();
    expect(logs).toContain('an order group appeared during the clear; triggering it');
    expect(triggered).toEqual(['g1', 'g2']);
    expect(h.s.flagSaves).toEqual([true, false, true, false]);
    expect(ks.state().triggerPending).toBe(false);
  });

  it('a group that appears during the clear: the flag is set again by that step itself, and a throw there fails the round, which is tried again', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, triggered, logs, timers } = build(h);
    const original = h.holder.setTriggerPending;
    let sets = 0;
    h.holder.setTriggerPending = (on) => {
      if (on && ++sets === 2) throw new Error('flag'); // the second set: the one after the clear (the first is the press's)
      return original(on).then((r) => {
        if (!on && h.s.groups.length === 1) h.s.groups = ['g1', 'g2'];
        return r;
      });
    };
    await ks.press('button');
    await settle();
    expect(logs).toContain('an order group appeared during the clear; triggering it');
    expect(logs).toContain('a trigger round failed; trying again');
    expect(triggered).toEqual(['g1']); // the round for g2 did not go on
    expect(timers.armed()).toEqual([1000]);
  });

  it('a group that appears after the loop ended, while latched after a press, is triggered', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, triggered, timers } = build(h);
    await ks.press('button');
    await settle();
    h.notify(); // nothing new: the confirmed group is not triggered again, and no loop starts
    await settle();
    expect(triggered).toEqual(['g1']);
    h.s.groups = ['g1', 'g2'];
    h.notify();
    await settle();
    expect(triggered).toEqual(['g1', 'g2']); // only the new one
    expect(h.s.flagSaves).toEqual([true, false, true, false]);
    expect(ks.state().triggerPending).toBe(false);
    expect(timers.armed()).toEqual([]);
    h.notify();
    await settle();
    expect(triggered).toEqual(['g1', 'g2']); // and it does not go on for ever
  });

  it('a pending flag and groups that the holder recovers later (a background reload) start the loop', async () => {
    const h = fakeHolder({ latched: true });
    const { ks, triggered } = build(h);
    ks.resumeAtStart(); // nothing pending yet
    await settle();
    h.s.pending = true;
    h.s.groups = ['g1'];
    h.notify();
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(h.s.flagSaves).toEqual([true, false]);
    expect(ks.state().triggerPending).toBe(false);
  });

  it('a plain start (latched, no press, nothing pending) does not trigger the groups it loads', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, triggered } = build(h);
    h.notify();
    await settle();
    expect(triggered).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(ks.state().latched).toBe(true);
  });

  it('an unlatched holder with a new group triggers nothing', async () => {
    const h = fakeHolder({ latched: false, groups: ['g1'], pending: true });
    build(h);
    h.notify();
    await settle();
    expect(h.calls).toEqual([]);
  });

  it('with no trigger function a status change starts nothing and does not loop', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'], pending: true });
    build(h, { trigger: null });
    h.notify();
    await settle();
    expect(h.calls).toEqual([]);
  });

  it('a failed flag clear is tried again next round, after the backoff', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, logs } = build(h);
    h.s.flagAnswers = [true, false]; // the press's save, then the clear fails
    await ks.press('button');
    await settle();
    expect(h.s.flagSaves).toEqual([true, false]);
    expect(timers.armed()).toEqual([1000]);
    expect(logs).toContain('the trigger flag could not be cleared; trying again');
    await timers.fire();
    expect(h.s.flagSaves).toEqual([true, false, false]);
    expect(triggered).toEqual(['g1']); // not triggered again
    expect(timers.armed()).toEqual([]);
  });

  it('a flag save that failed is left to the holder: the kill switch never saves it again', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, results } = build(h);
    h.s.flagAnswers = [false]; // the press's save fails; the holder retries it itself
    results.set('g1', ['retry', 'retry']);
    await ks.press('button');
    await settle();
    await timers.fire();
    await timers.fire();
    expect(h.s.flagSaves).toEqual([true, false]); // one save of true, then the clear
  });

  it('with no trigger function: logs once, stays pending, starts no loop, and a re-arm is refused', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, logs } = build(h, { trigger: null });
    await ks.press('button');
    await ks.press('button');
    await settle();
    expect(logs.filter((l) => l === 'order groups cannot be triggered yet; the trigger stays pending')).toHaveLength(1);
    expect(timers.armed()).toEqual([]);
    expect(ks.state().triggerPending).toBe(true);
    expect(await ks.rearm()).toBe('trigger-pending');
  });

  it('a second press while the loop waits hurries the next round, and starts no second loop', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h);
    results.set('g1', ['retry', 'retry']);
    await ks.press('button');
    await settle();
    await ks.press('hotkey');
    await settle();
    expect(triggered).toEqual(['g1', 'g1']); // the round ran at once
    expect(timers.armed()).toEqual([1000]); // one timer, not two
    await timers.fire();
    expect(timers.armed()).toEqual([]); // confirmed this time
    expect(triggered).toEqual(['g1', 'g1', 'g1']);
  });

  it('a second press during a long backoff runs a round at once and starts the backoff again at 1 s', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h);
    results.set('g1', Array(6).fill('retry'));
    await ks.press('button');
    await settle();
    for (let i = 0; i < 3; i++) await timers.fire(); // waits 1, 2 and 4 s; the next is 8 s
    expect(timers.armed()).toEqual([8000]);
    triggered.length = 0;
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(timers.armed()).toEqual([1000]);
    await timers.fire();
    expect(timers.armed()).toEqual([2000]);
  });

  it('a second press while a round is in flight starts no second round', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    let calls = 0;
    const { ks, timers } = build(h, {
      trigger: () => {
        calls++;
        return never();
      },
    });
    await ks.press('button');
    await ks.press('hotkey');
    await settle();
    expect(calls).toBe(1);
    expect(timers.armed()).toEqual([10000]); // one call, one timeout
  });

  it('a press during the final flag clear sets the flag again and triggers afresh', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, triggered, logs } = build(h);
    let pressed: Promise<void> | undefined;
    const original = h.holder.setTriggerPending;
    h.holder.setTriggerPending = async (on) => {
      const r = await original(on);
      if (!on && !pressed) pressed = ks.press('button');
      return r;
    };
    await ks.press('button');
    await settle();
    await pressed;
    await settle();
    expect(logs).toContain('the kill switch was pressed during the clear; triggering again');
    expect(triggered).toEqual(['g1', 'g1']);
    // the first press, the clear, the second press, the loop's own new save of the flag, and the final clear
    expect(h.s.flagSaves).toEqual([true, false, true, true, false]);
    expect(ks.state().triggerPending).toBe(false);
  });

  it('a throwing round does not stop the loop: it logs and tries again after the backoff', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    h.s.groupsThrowAt = 2; // the press reads the groups first; the loop's first round is the second read
    const { ks, timers, logs, triggered } = build(h);
    await ks.press('button');
    await settle();
    expect(logs).toContain('a trigger round failed; trying again');
    expect(timers.armed()).toEqual([1000]);
    await timers.fire();
    expect(triggered).toEqual(['g1']);
    expect(ks.state().triggerPending).toBe(false);
  });

  it('the loop starts again at the next press once it has finished', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, triggered } = build(h);
    await ks.press('button');
    await settle();
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1', 'g1']);
  });

  it('stop() clears the timer and no round runs after it', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h);
    results.set('g1', ['retry', 'retry']);
    await ks.press('button');
    await settle();
    expect(timers.armed()).toEqual([1000]);
    ks.stop();
    expect(timers.armed()).toEqual([]);
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('a timer that could not be cleared runs no round after stop()', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h);
    results.set('g1', ['retry', 'retry']);
    await ks.press('button');
    await settle();
    ks.stop();
    await timers.fireCleared();
    expect(triggered).toEqual(['g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('after stop() a status change starts nothing', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, triggered } = build(h);
    await ks.press('button');
    await settle();
    ks.stop();
    h.s.groups = ['g1', 'g2'];
    h.calls.length = 0;
    h.notify();
    await settle();
    expect(h.calls).toEqual([]);
    expect(triggered).toEqual(['g1']);
  });

  it('stop() clears the timeout of a trigger call in flight', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers } = build(h, { trigger: () => never() });
    await ks.press('button');
    await settle();
    expect(timers.armed()).toEqual([10000]);
    ks.stop();
    expect(timers.armed()).toEqual([]);
  });

  it('a failed flag clear, then a group that appears with no status call: the next round sets the flag again, and a re-arm is refused', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, results, triggered } = build(h);
    h.s.flagAnswers = [true, false]; // the press's save, then the clear fails
    results.set('g2', ['retry']);
    await ks.press('button');
    await settle();
    expect(h.s.flagSaves).toEqual([true, false]);
    expect(ks.state().triggerPending).toBe(false); // memory's flag is false while the loop goes on
    h.s.groups = ['g1', 'g2']; // no status call
    await timers.fire();
    expect(triggered).toEqual(['g1', 'g2']);
    expect(h.s.flagSaves).toEqual([true, false, true]); // the round set it again
    expect(h.s.pending).toBe(true);
    expect(await ks.rearm()).toBe('trigger-pending');
    expect(h.calls).not.toContain('rearm');
  });

  it('a failed flag clear, then a group that appears with a status call: the flag goes back, the group is triggered at once, and a re-arm is refused', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, results, triggered } = build(h);
    h.s.flagAnswers = [true, false];
    results.set('g2', ['retry']);
    await ks.press('button');
    await settle();
    expect(timers.armed()).toEqual([1000]);
    h.s.groups = ['g1', 'g2'];
    h.notify();
    await settle();
    expect(triggered).toEqual(['g1', 'g2']); // at once, without waiting for the timer
    expect(h.s.flagSaves.at(-1)).toBe(true);
    expect(h.s.pending).toBe(true);
    expect(await ks.rearm()).toBe('trigger-pending');
  });

  it('a failed flag clear: while the loop still runs a re-arm is refused although memory says nothing is pending', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    let asked = false;
    const { ks, timers } = build(h, { confirm: async () => ((asked = true), 'confirmed') });
    h.s.flagAnswers = [true, false];
    await ks.press('button');
    await settle();
    expect(ks.state().triggerPending).toBe(false);
    expect(timers.armed()).toEqual([1000]);
    expect(await ks.rearm()).toBe('trigger-pending');
    expect(asked).toBe(false);
    expect(h.calls).not.toContain('rearm');
    await timers.fire(); // the loop's next round clears the flag and ends
    expect(timers.armed()).toEqual([]);
    expect(await ks.rearm()).toBe('rearmed');
  });

  it('a status change while the loop waits, with the flag false and only tried groups, sets the flag and does not hurry', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h);
    results.set('g1', ['retry']);
    await ks.press('button');
    await settle();
    expect(h.s.flagSaves).toEqual([true]);
    h.s.pending = false; // the flag was lost
    h.notify();
    await settle();
    expect(h.s.flagSaves).toEqual([true, true]);
    expect(triggered).toEqual(['g1']); // not hurried
    expect(timers.armed()).toEqual([1000]);
  });

  it('a status change that brings nothing new does not hurry a waiting loop', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h);
    results.set('g1', ['retry', 'retry']);
    await ks.press('button');
    await settle();
    h.s.saving = true;
    h.notify();
    h.notify();
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(timers.armed()).toEqual([1000]);
    expect(h.s.flagSaves).toEqual([true]); // the flag is already set: no save of it
  });

  it('a late group while the loop waits out a long backoff runs a round at once, and the backoff starts again at 1 s', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h);
    results.set('g1', ['retry', 'retry', 'retry']);
    results.set('g2', ['retry', 'retry']);
    await ks.press('button');
    await settle();
    await timers.fire();
    await timers.fire();
    expect(timers.armed()).toEqual([4000]);
    triggered.length = 0;
    h.s.groups = ['g1', 'g2'];
    h.notify();
    await settle();
    expect(triggered).toEqual(['g1', 'g2']); // the round ran at once
    expect(h.s.flagSaves).toEqual([true]); // the flag was set all along
    expect(timers.armed()).toEqual([1000]); // one timer, and the backoff began again
    await timers.fire();
    expect(timers.armed()).toEqual([2000]);
  });

  it('a group that an earlier loop tried is a late group in the next loop: it hurries the wait', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, timers, triggered, results } = build(h);
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1']); // the first loop ended with g1 tried
    expect(timers.armed()).toEqual([]);
    h.s.groups = ['g2'];
    results.set('g2', ['retry']);
    await ks.press('button');
    await settle();
    expect(timers.armed()).toEqual([1000]); // the second loop waits
    triggered.length = 0;
    h.s.groups = ['g2', 'g1'];
    h.notify();
    await settle();
    expect(triggered).toEqual(['g2', 'g1']); // g1 is new to this loop: a round at once, with no timer fired
  });

  it('each trigger call gets a signal, which is not aborted until the call times out', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const seen: AbortSignal[] = [];
    const { ks, timers } = build(h, {
      trigger: (_id, signal) => {
        seen.push(signal);
        return never();
      },
    });
    await ks.press('button');
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
    expect(seen[0]?.aborted).toBe(false);
    expect(await timers.fire()).toBe(10000);
    expect(seen[0]?.aborted).toBe(true);
    await timers.fire(); // the next round's call gets a new signal
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(seen[1]?.aborted).toBe(false);
  });

  it('a call that settles in time is not aborted', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const seen: AbortSignal[] = [];
    const { ks } = build(h, {
      trigger: async (_id, signal) => {
        seen.push(signal);
        return 'confirmed';
      },
    });
    await ks.press('button');
    await settle();
    expect(seen[0]?.aborted).toBe(false);
  });

  it('stop() aborts the trigger calls in flight', async () => {
    const h = fakeHolder({ groups: ['g1', 'g2'] });
    const seen: AbortSignal[] = [];
    const { ks } = build(h, {
      trigger: (_id, signal) => {
        seen.push(signal);
        return never();
      },
    });
    await ks.press('button');
    await settle();
    expect(seen).toHaveLength(2);
    expect(seen.map((x) => x.aborted)).toEqual([false, false]);
    ks.stop();
    expect(seen.map((x) => x.aborted)).toEqual([true, true]);
  });

  it('stop() during a round in flight: the round schedules nothing', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    let release!: (r: Result) => void;
    const { ks, timers } = build(h, { trigger: () => new Promise<Result>((r) => (release = r)) });
    await ks.press('button');
    await settle();
    ks.stop();
    release('retry');
    await settle();
    expect(timers.armed()).toEqual([]);
  });
});

describe('resumeAtStart', () => {
  it('retries a pending trigger with groups', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'], pending: true });
    const { ks, triggered } = build(h);
    ks.resumeAtStart();
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(h.s.flagSaves).toEqual([false]); // the flag was already saved, so no save of true
    expect(ks.state().triggerPending).toBe(false);
  });

  it('after a restart latched with every trigger confirmed, the groups the file held are not triggered, and a group first reported later is', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, triggered } = build(h);
    ks.resumeAtStart();
    await settle();
    h.notify();
    await settle();
    expect(triggered).toEqual([]);
    expect(h.calls).toEqual([]);
    h.s.groups = ['g1', 'g2']; // one reconciliation adopts, say
    h.notify();
    await settle();
    expect(triggered).toEqual(['g2']); // only the new one
    expect(h.s.flagSaves).toEqual([true, false]);
    expect(ks.state().triggerPending).toBe(false);
  });

  it('a press after such a restart triggers every group again', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, triggered } = build(h);
    ks.resumeAtStart();
    await settle();
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1']);
  });

  it('does nothing when no trigger is pending', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, triggered } = build(h);
    ks.resumeAtStart();
    await settle();
    expect(triggered).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('a pending flag with no groups starts the loop, which has nothing to trigger and clears the flag', async () => {
    const h = fakeHolder({ latched: true, pending: true });
    const { ks, timers, triggered } = build(h);
    ks.resumeAtStart();
    await settle();
    expect(triggered).toEqual([]);
    expect(h.s.flagSaves).toEqual([false]);
    expect(ks.state().triggerPending).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('a pending flag with no groups clears even when there is no trigger function', async () => {
    const h = fakeHolder({ latched: true, pending: true });
    const { ks, logs } = build(h, { trigger: null });
    ks.resumeAtStart();
    await settle();
    expect(h.s.flagSaves).toEqual([false]);
    expect(ks.state().triggerPending).toBe(false);
    expect(logs).not.toContain('order groups cannot be triggered yet; the trigger stays pending');
  });

  it('with groups and no trigger function it logs and stays pending', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'], pending: true });
    const { ks, logs } = build(h, { trigger: null });
    ks.resumeAtStart();
    await settle();
    expect(logs).toContain('order groups cannot be triggered yet; the trigger stays pending');
    expect(ks.state().triggerPending).toBe(true);
    expect(h.calls).toEqual([]);
  });
});

describe('rearm', () => {
  it('not latched: not-latched, no dialog', async () => {
    const h = fakeHolder({ latched: false });
    let asked = false;
    const { ks } = build(h, { confirm: async () => ((asked = true), 'confirmed') });
    expect(await ks.rearm()).toBe('not-latched');
    expect(asked).toBe(false);
  });

  it('a trigger pending: trigger-pending, no dialog', async () => {
    const h = fakeHolder({ latched: true, pending: true });
    let asked = false;
    const { ks } = build(h, { confirm: async () => ((asked = true), 'confirmed') });
    expect(await ks.rearm()).toBe('trigger-pending');
    expect(asked).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it('a re-arm under way: busy', async () => {
    const h = fakeHolder({ latched: true });
    let answer!: (v: Answer) => void;
    const { ks } = build(h, { confirm: () => new Promise<Answer>((r) => (answer = r)) });
    const first = ks.rearm();
    await settle();
    expect(ks.state().rearming).toBe(true);
    expect(await ks.rearm()).toBe('busy');
    answer('confirmed');
    expect(await first).toBe('rearmed');
    expect(ks.state().rearming).toBe(false);
  });

  it('the owner confirms: rearmed, and unlatched', async () => {
    const h = fakeHolder({ latched: true });
    const { ks, logs } = build(h);
    expect(await ks.rearm()).toBe('rearmed');
    expect(h.calls).toEqual(['rearm']);
    expect(ks.state().latched).toBe(false);
    expect(logs).toContain('re-arm: done');
  });

  it('the owner cancels: cancelled, nothing saved', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h, { confirm: async () => 'cancelled' });
    expect(await ks.rearm()).toBe('cancelled');
    expect(h.calls).toEqual([]);
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
  });

  it('a confirmation that could not be shown: not-asked, not cancelled, nothing saved', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h, { confirm: async () => 'unavailable' });
    expect(await ks.rearm()).toBe('not-asked');
    expect(h.calls).toEqual([]);
    expect(ks.state().rearming).toBe(false);
  });

  it('a dialog that throws is not-asked', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h, {
      confirm: async () => {
        throw new Error('dialog');
      },
    });
    expect(await ks.rearm()).toBe('not-asked');
    expect(h.calls).toEqual([]);
    expect(ks.state().rearming).toBe(false);
  });

  it('only an explicit confirmed goes on: anything else is not-asked', async () => {
    for (const answer of [true, 1, 'yes', undefined, null]) {
      const h = fakeHolder({ latched: true });
      const { ks } = build(h, { confirm: async () => answer as unknown as Answer });
      expect(await ks.rearm()).toBe('not-asked');
      expect(h.calls).toEqual([]);
    }
  });

  it('a trigger that became pending during the dialog: trigger-pending, nothing saved', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h, {
      confirm: async () => {
        h.s.pending = true;
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('trigger-pending');
    expect(h.calls).toEqual([]);
    expect(ks.state().rearming).toBe(false);
  });

  it('unlatched during the dialog: not-latched, nothing saved', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h, {
      confirm: async () => {
        h.s.latched = false;
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('not-latched');
    expect(h.calls).toEqual([]);
  });

  it('maps the holder rejections', async () => {
    const cases: [string, string][] = [
      ['the latch was set again during the re-arm', 'latched-again'],
      ['a trigger is still pending', 'trigger-pending'],
      ['the latch marker could not be removed', 'not-saved'],
      ['disk full', 'not-saved'],
    ];
    for (const [message, outcome] of cases) {
      const h = fakeHolder({ latched: true });
      h.s.rearmError = new Error(message);
      const { ks } = build(h);
      expect(await ks.rearm()).toBe(outcome);
      expect(ks.state().rearming).toBe(false);
    }
  });

  it('a non-Error rejection is not-saved', async () => {
    const h = fakeHolder({ latched: true });
    h.holder.rearm = () => Promise.reject('nope');
    const { ks } = build(h);
    expect(await ks.rearm()).toBe('not-saved');
  });

  it('a press during the confirmation wins: latched-again, and the holder is never asked to re-arm', async () => {
    const h = fakeHolder({ latched: true });
    let press!: Promise<void>;
    const { ks, logs } = build(h, {
      confirm: async () => {
        press = ks.press('hotkey'); // a real press while the dialog is open
        await press;
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('latched-again');
    expect(h.calls).toEqual(['latch']); // no 'rearm'
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
    expect(logs).toContain('re-arm: the kill switch was pressed during the confirmation');
  });

  it('a press with live groups during the confirmation also wins', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks } = build(h, {
      confirm: async () => {
        await ks.press('button');
        await settle();
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('latched-again');
    expect(h.calls).not.toContain('rearm');
  });

  it('a re-arm forgets what was confirmed: a pending flag that comes back (a reload) with the group still there triggers it again', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, triggered } = build(h);
    await ks.press('button');
    await settle();
    expect(await ks.rearm()).toBe('rearmed');
    expect(triggered).toEqual(['g1']);
    h.s.latched = true; // the holder recovers a latched file with a pending flag, the group still there
    h.s.pending = true;
    h.notify();
    await settle();
    expect(triggered).toEqual(['g1', 'g1']);
  });

  it('a loop that starts while the holder re-arms is ended when the re-arm succeeds: its stale round schedules nothing', async () => {
    const h = fakeHolder({ latched: true });
    let release!: (r: Result) => void;
    const { ks, timers, triggered } = build(h, { trigger: (id) => (triggered.push(id), new Promise<Result>((r) => (release = r))) });
    h.s.rearmHook = () => {
      // a pending flag and a group come in (a reload) while the holder's re-arm is under way: the loop starts
      h.s.pending = true;
      h.s.groups = ['g1'];
      h.notify();
    };
    expect(await ks.rearm()).toBe('rearmed');
    expect(triggered).toEqual(['g1']);
    release('retry');
    await settle();
    expect(timers.armed()).toEqual([]);
  });

  it('a press while the holder re-arms: the holder says latched-again, and memory stays latched', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h);
    h.s.rearmHook = () => {
      void ks.press('button'); // a real press while the holder's re-arm is under way
      h.s.rearmError = new Error('the latch was set again during the re-arm');
    };
    expect(await ks.rearm()).toBe('latched-again');
    expect(ks.state().latched).toBe(true);
    expect(h.calls).toEqual(['rearm', 'latch']);
  });
});

describe('rearm: resetting the order groups (step 8a)', () => {
  /** A reset the test settles by hand, one per call. */
  function deferredReset() {
    const calls: { id: string; signal: AbortSignal; settle: (r: Result) => void }[] = [];
    const reset = (id: string, signal: AbortSignal): Promise<Result> =>
      new Promise<Result>((resolve) => calls.push({ id, signal, settle: resolve }));
    return { calls, reset };
  }

  it('without groups: no reset call, and rearmed', async () => {
    const h = fakeHolder({ latched: true });
    const { ks, resets, logs } = build(h);
    expect(await ks.rearm()).toBe('rearmed');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual(['rearm']);
    expect(logs.some((l) => l.includes('order group'))).toBe(false);
  });

  it('with groups all confirmed: each is reset once with its id and a signal, after the confirmation and before the holder re-arms', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const { ks, resets, logs } = build(h, {
      confirm: async () => {
        h.calls.push('confirm');
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('rearmed');
    expect(resets.map((r) => r.id).sort()).toEqual(['g1', 'g2']);
    for (const r of resets) expect(r.signal).toBeInstanceOf(AbortSignal);
    expect(h.calls).toEqual(['confirm', 'reset', 'reset', 'rearm']);
    expect(logs).toContain('re-arm: resetting 2 order group(s)');
    expect(logs).toContain('re-arm: 2 order group(s) reset');
    expect(logs).toContain('re-arm: done');
    expect(h.s.latched).toBe(false);
  });

  it('the signals of confirmed resets are not aborted, and every call timeout is cleared', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, timers } = build(h);
    expect(await ks.rearm()).toBe('rearmed');
    expect(resets[0]?.signal.aborted).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('no reset on a cancelled confirmation, an unavailable one, a pending trigger or a latch that is not set', async () => {
    const cancelled = fakeHolder({ latched: true, groups: ['g1'] });
    const a = build(cancelled, { confirm: async () => 'cancelled' });
    expect(await a.ks.rearm()).toBe('cancelled');
    expect(a.resets).toEqual([]);

    const unavailable = fakeHolder({ latched: true, groups: ['g1'] });
    const b = build(unavailable, { confirm: async () => 'unavailable' });
    expect(await b.ks.rearm()).toBe('not-asked');
    expect(b.resets).toEqual([]);

    const pending = fakeHolder({ latched: true, groups: ['g1'], pending: true });
    const c = build(pending);
    expect(await c.ks.rearm()).toBe('trigger-pending');
    expect(c.resets).toEqual([]);

    const pendingDuring = fakeHolder({ latched: true, groups: ['g1'] });
    const d = build(pendingDuring, {
      confirm: async () => {
        pendingDuring.s.pending = true;
        return 'confirmed';
      },
    });
    expect(await d.ks.rearm()).toBe('trigger-pending');
    expect(d.resets).toEqual([]);

    const notLatched = fakeHolder({ latched: false, groups: ['g1'] });
    const e = build(notLatched);
    expect(await e.ks.rearm()).toBe('not-latched');
    expect(e.resets).toEqual([]);

    const unlatchedDuring = fakeHolder({ latched: true, groups: ['g1'] });
    const f = build(unlatchedDuring, {
      confirm: async () => {
        unlatchedDuring.s.latched = false;
        return 'confirmed';
      },
    });
    expect(await f.ks.rearm()).toBe('not-latched');
    expect(f.resets).toEqual([]);
  });

  it('a press during the confirmation: no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets } = build(h, {
      confirm: async () => {
        await ks.press('button');
        await settle();
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('latched-again');
    expect(resets).toEqual([]);
  });

  it('a reset that returns retry: reset-failed, the holder is not asked to re-arm, and the latch stays set', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const { ks, logs } = build(h, { reset: async (id) => (id === 'g1' ? 'retry' : 'confirmed') });
    expect(await ks.rearm()).toBe('reset-failed');
    expect(h.calls).not.toContain('rearm');
    expect(h.s.latched).toBe(true);
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
    expect(logs).toContain('re-arm refused: 1 of 2 order groups could not be reset; still latched');
    expect(logs).not.toContain('re-arm: 2 order group(s) reset');
  });

  it('a reset that rejects: reset-failed, and the latch stays set', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks } = build(h, {
      reset: async () => {
        throw new Error('network');
      },
    });
    expect(await ks.rearm()).toBe('reset-failed');
    expect(h.calls).not.toContain('rearm');
    expect(h.s.latched).toBe(true);
  });

  it('a reset that throws at once: reset-failed, and the latch stays set', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks } = build(h, {
      reset: () => {
        throw new Error('sync');
      },
    });
    expect(await ks.rearm()).toBe('reset-failed');
    expect(h.calls).not.toContain('rearm');
    expect(h.s.latched).toBe(true);
  });

  it('a reset that answers anything but a clean confirmed: reset-failed', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks } = build(h, { reset: async () => 'maybe' as unknown as Result });
    expect(await ks.rearm()).toBe('reset-failed');
    expect(h.calls).not.toContain('rearm');
  });

  it('a reset that never settles: after 10 s reset-failed, and its signal is aborted', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const seen: AbortSignal[] = [];
    const { ks, timers } = build(h, {
      reset: (_id, signal) => {
        seen.push(signal);
        return never();
      },
    });
    const outcome = ks.rearm();
    await settle();
    expect(timers.armed()).toEqual([TRIGGER_CALL_TIMEOUT_MS]);
    expect(seen[0]?.aborted).toBe(false);
    expect(ks.state().rearming).toBe(true);
    expect(await timers.fire()).toBe(TRIGGER_CALL_TIMEOUT_MS);
    expect(await outcome).toBe('reset-failed');
    expect(seen[0]?.aborted).toBe(true);
    expect(h.calls).not.toContain('rearm');
    expect(h.s.latched).toBe(true);
    expect(ks.state().rearming).toBe(false);
  });

  it('groups but no reset function: reset-failed, and the holder is not asked to re-arm', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, logs } = build(h, { reset: null });
    expect(await ks.rearm()).toBe('reset-failed');
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(logs).toContain('re-arm refused: the order groups cannot be reset yet');
  });

  it('no groups and no reset function: rearmed as before', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h, { reset: null });
    expect(await ks.rearm()).toBe('rearmed');
    expect(h.calls).toEqual(['rearm']);
  });

  it('a press during the resets: latched-again, every group is triggered again (the confirmed ones too), and the holder is not asked to re-arm', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const d = deferredReset();
    const { ks, triggered, logs } = build(h, { reset: d.reset });
    const outcome = ks.rearm();
    await settle();
    expect(d.calls.map((c) => c.id)).toEqual(['g1', 'g2']);
    await ks.press('button'); // the press's own round triggers and confirms both groups
    await settle();
    expect(triggered).toEqual(['g1', 'g2']);
    expect(ks.state().triggerPending).toBe(false);
    for (const c of d.calls) c.settle('confirmed');
    expect(await outcome).toBe('latched-again');
    await settle();
    expect(triggered).toEqual(['g1', 'g2', 'g1', 'g2']); // again for every group, though both were confirmed before
    expect(h.calls).not.toContain('rearm');
    expect(h.s.latched).toBe(true);
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: false, rearming: false });
    expect(logs).toContain('re-arm: the kill switch was pressed during the reset');
  });

  it('a press during the resets while its round is still in flight: that round is replaced, and every group is triggered again', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const d = deferredReset();
    const triggered: string[] = [];
    let first = true;
    const { ks } = build(h, {
      reset: d.reset,
      trigger: (id) => {
        triggered.push(id);
        return first ? never() : Promise.resolve('confirmed');
      },
    });
    const outcome = ks.rearm();
    await settle();
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1', 'g2']);
    expect(ks.state().triggerPending).toBe(true); // the round waits on its trigger calls
    first = false;
    for (const c of d.calls) c.settle('confirmed');
    expect(await outcome).toBe('latched-again');
    await settle();
    expect(triggered).toEqual(['g1', 'g2', 'g1', 'g2']);
    expect(ks.state().triggerPending).toBe(false);
    expect(h.calls).not.toContain('rearm');
  });

  it('a press during the resets, while the loop waits out a backoff: a round runs at once for every group', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredReset();
    const { ks, timers, triggered, results } = build(h, { reset: d.reset });
    results.set('g1', ['retry']);
    const outcome = ks.rearm();
    await settle();
    await ks.press('button');
    await settle();
    expect(timers.armed()).toContain(1000); // the loop waits
    for (const c of d.calls) c.settle('confirmed');
    expect(await outcome).toBe('latched-again');
    await settle();
    expect(triggered).toEqual(['g1', 'g1']);
    expect(ks.state().triggerPending).toBe(false);
    expect(h.calls).not.toContain('rearm');
  });

  it('a press during the resets while one reset fails: still latched-again, every group is triggered again, and the holder is not asked to re-arm', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const d = deferredReset();
    const { ks, triggered, logs } = build(h, { reset: d.reset });
    const outcome = ks.rearm();
    await settle();
    await ks.press('button'); // the press's own round triggers and confirms both groups, before any reset has answered
    await settle();
    expect(triggered).toEqual(['g1', 'g2']);
    d.calls[0]?.settle('retry');
    d.calls[1]?.settle('confirmed');
    expect(await outcome).toBe('latched-again'); // not reset-failed: the press wins
    await settle();
    expect(triggered).toEqual(['g1', 'g2', 'g1', 'g2']); // a fresh trigger for every group
    expect(h.calls).not.toContain('rearm');
    expect(h.s.latched).toBe(true);
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: false, rearming: false });
    expect(logs).toContain('re-arm: the kill switch was pressed during the reset');
    expect(logs.some((l) => l.includes('could not be reset'))).toBe(false);
  });

  it('a failed reset triggers every group again: the flag is set, the next re-arm is refused until Kalshi confirms', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const { ks, timers, triggered, results } = build(h, { reset: async (id) => (id === 'g1' ? 'retry' : 'confirmed') });
    results.set('g1', ['retry']); // Kalshi does not confirm g1's trigger the first time
    expect(await ks.rearm()).toBe('reset-failed');
    await settle();
    expect(triggered).toEqual(['g1', 'g2']); // every group, the confirmed reset's too
    expect(h.s.flagSaves).toEqual([true]);
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: true, rearming: false });
    expect(timers.armed()).toEqual([1000]);
    expect(await ks.rearm()).toBe('trigger-pending');
    await timers.fire();
    expect(triggered).toEqual(['g1', 'g2', 'g1']);
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: false });
    expect(h.calls).not.toContain('rearm');
  });

  it('a trigger that became pending during the resets: trigger-pending, every group is triggered again, and the holder is not asked to re-arm', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredReset();
    const { ks, triggered } = build(h, { reset: d.reset });
    const outcome = ks.rearm();
    await settle();
    h.s.pending = true; // set without a press
    for (const c of d.calls) c.settle('confirmed');
    expect(await outcome).toBe('trigger-pending');
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(h.calls).not.toContain('rearm');
  });

  it('unlatched during the resets: not-latched, every group is triggered again, and the holder is not asked to re-arm', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredReset();
    const { ks, triggered } = build(h, { reset: d.reset });
    const outcome = ks.rearm();
    await settle();
    h.s.latched = false;
    for (const c of d.calls) c.settle('confirmed');
    expect(await outcome).toBe('not-latched');
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(h.calls).not.toContain('rearm');
  });

  it('a holder that fails to re-arm after the resets: the flag is set and every group is triggered again', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    h.s.rearmError = new Error('disk full');
    const { ks, triggered, resets } = build(h);
    expect(await ks.rearm()).toBe('not-saved');
    await settle();
    expect(resets.map((r) => r.id).sort()).toEqual(['g1', 'g2']);
    expect(triggered.sort()).toEqual(['g1', 'g2']);
    expect(h.s.flagSaves).toEqual([true, false]);
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: false, rearming: false });
  });

  it('the holder says latched-again after the resets: the groups are triggered again too', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    h.s.rearmError = new Error('the latch was set again during the re-arm');
    const { ks, triggered } = build(h);
    expect(await ks.rearm()).toBe('latched-again');
    await settle();
    expect(triggered).toEqual(['g1']);
    expect(h.s.latched).toBe(true);
  });

  it('the groups just reset no longer count as confirmed: a late group\'s loop during the holder\'s re-arm triggers them, and a press after that triggers them all', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks, triggered } = build(h);
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1']); // g1 is confirmed in the loop's run
    h.s.rearmHook = () => {
      // a late group g2 and a pending flag come in (a reload) while the holder's re-arm is under way: a loop starts
      h.s.pending = true;
      h.s.groups = ['g1', 'g2'];
      h.s.rearmError = new Error('the latch was set again during the re-arm');
      h.notify();
    };
    expect(await ks.rearm()).toBe('latched-again');
    await settle();
    expect(triggered).toEqual(['g1', 'g1', 'g2']); // the loop triggered g1 again, since its reset took its confirmation away
    triggered.length = 0;
    await ks.press('button');
    await settle();
    expect(triggered.sort()).toEqual(['g1', 'g2']); // the reset group is triggered, not skipped
  });

  it('stop() during the confirmation: no reset, and not-asked', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs } = build(h, {
      confirm: async () => {
        ks.stop();
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('not-asked');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(ks.state().rearming).toBe(false);
    expect(logs).toContain('re-arm: stopped');
  });

  it('a re-arm that ends rearmed triggers nothing again', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, triggered, timers } = build(h);
    expect(await ks.rearm()).toBe('rearmed');
    await settle();
    expect(triggered).toEqual([]);
    expect(h.s.flagSaves).toEqual([]);
    expect(timers.armed()).toEqual([]);
  });

  it('stop() during the resets aborts their signals, and the result is reset-failed', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const d = deferredReset();
    const { ks, timers } = build(h, { reset: d.reset });
    const outcome = ks.rearm();
    await settle();
    expect(d.calls.map((c) => c.signal.aborted)).toEqual([false, false]);
    ks.stop();
    expect(d.calls.map((c) => c.signal.aborted)).toEqual([true, true]);
    expect(timers.armed()).toEqual([]);
    expect(await outcome).toBe('reset-failed');
    expect(h.calls).not.toContain('rearm');
    expect(h.s.latched).toBe(true);
    expect(timers.armed()).toEqual([]); // stopped: no trigger loop starts
  });

  it('the state shows rearming during the resets and not after', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredReset();
    const { ks } = build(h, { reset: d.reset });
    const seen: boolean[] = [];
    ks.onState((s) => seen.push(s.rearming));
    const outcome = ks.rearm();
    await settle();
    expect(d.calls).toHaveLength(1);
    expect(ks.state().rearming).toBe(true);
    d.calls[0]?.settle('confirmed');
    expect(await outcome).toBe('rearmed');
    expect(ks.state().rearming).toBe(false);
    expect(seen[0]).toBe(true);
    expect(seen.at(-1)).toBe(false);
  });

  it('a second re-arm while the resets run is busy, and starts no second round of resets', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredReset();
    const { ks } = build(h, { reset: d.reset });
    const first = ks.rearm();
    await settle();
    expect(await ks.rearm()).toBe('busy');
    expect(d.calls).toHaveLength(1);
    d.calls[0]?.settle('confirmed');
    expect(await first).toBe('rearmed');
  });

  it('no log line contains a group id, whether the resets succeed or fail', async () => {
    for (const answer of ['confirmed', 'retry'] as const) {
      const h = fakeHolder({ latched: true, groups: ['secret-group-id'] });
      const { ks, logs } = build(h, {
        reset: async (id) => {
          if (answer === 'retry') throw new Error(id);
          return answer;
        },
      });
      await ks.rearm();
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.some((l) => l.includes('secret-group-id'))).toBe(false);
    }
  });

  it('a press and a quit during the same confirmation: the quit is looked at first, not-asked, and no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs } = build(h, {
      confirm: async () => {
        await ks.press('button');
        ks.stop();
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('not-asked');
    expect(resets).toEqual([]);
    expect(logs).toContain('re-arm: stopped');
    expect(logs).not.toContain('re-arm: the kill switch was pressed during the confirmation');
    expect(h.s.latched).toBe(true);
    expect(ks.state().rearming).toBe(false);
  });

  it('groups that cannot be read at the re-arm: reset-failed, no reset, the holder is not asked to re-arm, and the latch stays set', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    h.s.groupsThrowAt = 2; // the re-arm's first read of the list is the check's (step 8b-ii), its second the resets'
    const { ks, resets, logs } = build(h);
    expect(await ks.rearm()).toBe('reset-failed');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
    expect(logs).toContain('re-arm refused: the order groups could not be read');
  });

  it('the list of groups is copied before the resets: a list the holder changes in place during them changes nothing counted', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const d = deferredReset();
    const { ks, logs } = build(h, { reset: d.reset });
    const outcome = ks.rearm();
    await settle();
    h.s.groups.push('g3'); // the same array, changed in place, without a status call
    for (const c of d.calls) c.settle('confirmed');
    expect(await outcome).toBe('rearmed');
    expect(d.calls.map((c) => c.id)).toEqual(['g1', 'g2']);
    expect(logs).toContain('re-arm: resetting 2 order group(s)');
    expect(logs).toContain('re-arm: 2 order group(s) reset');
  });

  it('a reset that fails for the second group only: reset-failed, 1 of 2, and the holder is not asked to re-arm', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const { ks, logs } = build(h, { reset: async (id) => (id === 'g2' ? 'retry' : 'confirmed') });
    expect(await ks.rearm()).toBe('reset-failed');
    expect(h.calls).not.toContain('rearm');
    expect(h.s.latched).toBe(true);
    expect(logs).toContain('re-arm refused: 1 of 2 order groups could not be reset; still latched');
  });

  it('two groups confirmed before the re-arm, one reset fails: both are triggered again (the reset ones count as unconfirmed whatever their reset said)', async () => {
    const h = fakeHolder({ groups: ['g1', 'g2'] });
    const { ks, triggered } = build(h, { reset: async (id) => (id === 'g1' ? 'retry' : 'confirmed') });
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1', 'g2']); // both confirmed in the press's run
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: false });
    expect(await ks.rearm()).toBe('reset-failed');
    await settle();
    expect(triggered).toEqual(['g1', 'g2', 'g1', 'g2']);
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: false });
  });

  it('a press during the resets triggers every group again, a group that appeared during them and was confirmed since included', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const d = deferredReset();
    const { ks, triggered } = build(h, { reset: d.reset });
    const outcome = ks.rearm();
    await settle();
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1', 'g2']);
    h.s.groups = ['g1', 'g2', 'g3']; // a new group while latched: the loop triggers it and counts it confirmed
    h.notify();
    await settle();
    expect(triggered).toEqual(['g1', 'g2', 'g3']);
    for (const c of d.calls) c.settle('confirmed'); // the resets were of g1 and g2 only
    expect(await outcome).toBe('latched-again');
    await settle();
    expect(triggered.slice(3).sort()).toEqual(['g1', 'g2', 'g3']); // g3 too: the press forgets every confirmation
    expect(h.calls).not.toContain('rearm');
  });

  it('a press during the resets sets the flag itself, even when the new loop has no group left to trigger', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredReset();
    const { ks } = build(h, { reset: d.reset });
    const outcome = ks.rearm();
    await settle();
    await ks.press('button');
    await settle();
    expect(h.s.flagSaves).toEqual([true, false]); // the press's own round
    h.s.groups = []; // the group is gone: the new loop's round has nothing to trigger, so it would not set the flag
    h.notify();
    await settle();
    for (const c of d.calls) c.settle('confirmed');
    expect(await outcome).toBe('latched-again');
    await settle();
    expect(h.s.flagSaves).toEqual([true, false, true, false]); // the press set it again, then the empty round cleared it
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: false });
  });

  it('with no trigger function, a failed reset still sets the flag, so the next re-arm is refused', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, logs } = build(h, { trigger: null, reset: async () => 'retry' });
    expect(await ks.rearm()).toBe('reset-failed');
    expect(h.s.flagSaves).toEqual([true]);
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: true, rearming: false });
    expect(logs).toContain('order groups cannot be triggered yet; the trigger stays pending');
    expect(await ks.rearm()).toBe('trigger-pending'); // refused before any dialog or reset
    expect(h.calls).not.toContain('rearm');
  });

  describe('a loop that started during the resets (a pending flag the holder recovered by a reload)', () => {
    /** A re-arm under way, then a flag comes in with no press: the loop starts, and its first trigger call never settles. */
    async function loopDuringResets() {
      const h = fakeHolder({ latched: true, groups: ['g1'] });
      const d = deferredReset();
      const triggered: string[] = [];
      const { ks } = build(h, {
        reset: d.reset,
        trigger: (id) => {
          triggered.push(id);
          return triggered.length === 1 ? never() : Promise.resolve('confirmed');
        },
      });
      const outcome = ks.rearm();
      await settle();
      h.s.pending = true;
      h.notify();
      await settle();
      expect(triggered).toEqual(['g1']);
      return { h, d, ks, triggered, outcome };
    }

    it('a failed reset replaces that loop: its round in flight is dropped and every group is triggered afresh', async () => {
      const { h, d, ks, triggered, outcome } = await loopDuringResets();
      d.calls[0]?.settle('retry');
      expect(await outcome).toBe('reset-failed');
      await settle();
      expect(triggered).toEqual(['g1', 'g1']);
      expect(ks.state()).toMatchObject({ latched: true, triggerPending: false, rearming: false });
      expect(h.calls).not.toContain('rearm');
    });

    it('confirmed resets with that loop still running, though the flag reads false: trigger-pending, and the holder is not asked to re-arm', async () => {
      const { h, d, ks, triggered, outcome } = await loopDuringResets();
      h.s.pending = false; // as after a failed clear: memory's flag is false while the loop still goes on
      d.calls[0]?.settle('confirmed');
      expect(await outcome).toBe('trigger-pending');
      await settle();
      expect(h.calls).not.toContain('rearm');
      expect(h.s.latched).toBe(true);
      expect(triggered).toEqual(['g1', 'g1']);
      expect(ks.state()).toMatchObject({ latched: true, rearming: false });
    });
  });

  it('stop() after the calls have settled aborts none of their signals', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const signals: AbortSignal[] = [];
    const { ks, resets } = build(h, {
      trigger: async (_id, signal) => {
        signals.push(signal);
        return 'confirmed';
      },
    });
    await ks.press('button');
    await settle();
    expect(signals).toHaveLength(1);
    expect(await ks.rearm()).toBe('rearmed');
    expect(resets).toHaveLength(1);
    ks.stop();
    expect(signals[0]?.aborted).toBe(false);
    expect(resets[0]?.signal.aborted).toBe(false);
  });
});

describe('state and onState', () => {
  it('state mirrors the holder and the re-arm flag', () => {
    const h = fakeHolder({ latched: true, pending: true });
    h.s.saving = true;
    const { ks } = build(h);
    expect(ks.state()).toEqual({ latched: true, saving: true, triggerPending: true, rearming: false, tripped: false });
  });

  it('emits on a holder status change, and not twice for the same state', async () => {
    const h = fakeHolder();
    const { ks } = build(h);
    const seen: unknown[] = [];
    ks.onState((s) => seen.push(s));
    h.notify(); // nothing changed
    expect(seen).toEqual([]);
    h.s.saving = true;
    h.notify();
    h.notify();
    expect(seen).toEqual([{ latched: false, saving: true, triggerPending: false, rearming: false, tripped: false }]);
  });

  it('emits when each field changes', () => {
    const h = fakeHolder();
    const { ks } = build(h);
    const seen: unknown[] = [];
    ks.onState((s) => seen.push(s));
    h.s.latched = true;
    h.notify();
    h.s.pending = true;
    h.notify();
    h.s.saving = true;
    h.notify();
    expect(seen).toHaveLength(3);
  });

  it('a listener is told the new state, not the one before', () => {
    const h = fakeHolder();
    const { ks } = build(h);
    const seen: boolean[] = [];
    ks.onState((s) => seen.push(s.latched));
    h.s.latched = true;
    h.notify();
    h.s.latched = false;
    h.notify();
    expect(seen).toEqual([true, false]);
  });

  it('emits rearming true and then false around a re-arm', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h);
    const seen: { rearming: boolean; latched: boolean }[] = [];
    ks.onState((s) => seen.push({ rearming: s.rearming, latched: s.latched }));
    await ks.rearm();
    expect(seen).toEqual([
      { rearming: true, latched: true },
      { rearming: true, latched: false },
      { rearming: false, latched: false },
    ]);
  });

  it('a cancelled re-arm emits rearming true and then false', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h, { confirm: async () => 'cancelled' });
    const seen: boolean[] = [];
    ks.onState((s) => seen.push(s.rearming));
    await ks.rearm();
    expect(seen).toEqual([true, false]);
  });

  it('a throwing listener harms nothing: the others hear it and a line is logged', () => {
    const h = fakeHolder();
    const { ks, logs } = build(h);
    const seen: unknown[] = [];
    ks.onState(() => {
      throw new Error('bad');
    });
    ks.onState((s) => seen.push(s));
    h.s.latched = true;
    h.notify();
    expect(seen).toHaveLength(1);
    expect(logs).toContain('a kill switch listener failed');
  });

  it('the way to stop listening works', () => {
    const h = fakeHolder();
    const { ks } = build(h);
    const seen: unknown[] = [];
    const off = ks.onState((s) => seen.push(s));
    off();
    h.s.latched = true;
    h.notify();
    expect(seen).toEqual([]);
  });

  it('a press emits the latched state', async () => {
    const h = fakeHolder();
    const { ks } = build(h);
    const seen: boolean[] = [];
    ks.onState((s) => seen.push(s.latched));
    await ks.press('button');
    expect(seen).toEqual([true]);
  });

  it('a press emits the state at its end even when the holder told nobody', async () => {
    const h = fakeHolder();
    h.holder.latch = async () => {
      h.s.latched = true; // no status call
      return true;
    };
    const { ks } = build(h);
    const seen: boolean[] = [];
    ks.onState((s) => seen.push(s.latched));
    await ks.press('button');
    expect(seen).toEqual([true]);
  });
});

describe('tripped (KaDesk\'s decision 32 point 2)', () => {
  it('a trip press latches, triggers every group like any press, logs its source, and sets tripped', async () => {
    const h = fakeHolder({ groups: ['g1', 'g2'] });
    const { ks, logs, triggered } = build(h);
    expect(ks.state().tripped).toBe(false);
    await ks.press('trip');
    await settle();
    expect(logs[0]).toBe('kill switch pressed (trip)');
    expect(h.s.latched).toBe(true);
    expect(h.calls.slice(0, 2)).toEqual(['latch', 'flag:true']);
    expect([...triggered].sort()).toEqual(['g1', 'g2']);
    expect(h.s.flagSaves).toEqual([true, false]);
    expect(ks.state()).toMatchObject({ latched: true, tripped: true });
  });

  it('a trip press tells a listener the change, carrying tripped', async () => {
    const h = fakeHolder();
    const { ks } = build(h);
    const seen: { latched: boolean; tripped?: boolean }[] = [];
    ks.onState((s) => seen.push({ latched: s.latched, tripped: s.tripped }));
    await ks.press('trip');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1]).toEqual({ latched: true, tripped: true });
    // The flag is set before the holder latches, so even the first state told already carries it: no listener ever sees the latch without it.
    expect(seen.every((s) => s.tripped === true)).toBe(true);
  });

  it('a button, tray or hotkey press does not set tripped', async () => {
    for (const source of ['button', 'tray', 'hotkey'] as const) {
      const h = fakeHolder();
      const { ks } = build(h);
      await ks.press(source);
      expect(ks.state()).toMatchObject({ latched: true, tripped: false });
    }
  });

  it('a trip press while already latched sets tripped, and the listener is told', async () => {
    const h = fakeHolder({ latched: true });
    h.holder.latch = async () => {
      h.calls.push('latch'); // already latched: the holder tells nobody
      return true;
    };
    const { ks } = build(h);
    await ks.press('button');
    expect(ks.state().tripped).toBe(false);
    const seen: (boolean | undefined)[] = [];
    ks.onState((s) => seen.push(s.tripped));
    await ks.press('trip');
    expect(ks.state()).toMatchObject({ latched: true, tripped: true });
    expect(seen).toEqual([true]);
  });

  it('a button press after a trip keeps tripped', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks } = build(h);
    await ks.press('trip');
    await settle();
    await ks.press('button');
    await settle();
    expect(ks.state()).toMatchObject({ latched: true, tripped: true });
  });

  it('a successful re-arm clears tripped, and the listener is told', async () => {
    const h = fakeHolder({ groups: ['g1'] });
    const { ks } = build(h);
    await ks.press('trip');
    await settle();
    const seen: { latched: boolean; tripped?: boolean }[] = [];
    ks.onState((s) => seen.push({ latched: s.latched, tripped: s.tripped }));
    expect(await ks.rearm()).toBe('rearmed');
    expect(ks.state()).toMatchObject({ latched: false, tripped: false });
    expect(seen[seen.length - 1]).toEqual({ latched: false, tripped: false });
    expect(seen.some((s) => s.tripped === false)).toBe(true);
  });

  it('a successful re-arm clears tripped when there are no groups either', async () => {
    const h = fakeHolder();
    const { ks } = build(h);
    await ks.press('trip');
    expect(await ks.rearm()).toBe('rearmed');
    expect(ks.state().tripped).toBe(false);
  });

  describe('tripped while closed (Kenning\'s decision 62)', () => {
    it('a while-closed trip latches and triggers every group as a live trip does, and carries trippedWhy', async () => {
      const h = fakeHolder({ groups: ['g1', 'g2'] });
      const { ks, logs, triggered } = build(h);
      expect(ks.state()).not.toHaveProperty('trippedWhy');
      await ks.press('trip', 'while-closed');
      await settle();
      expect(logs[0]).toBe('kill switch pressed (trip)');
      expect(h.s.latched).toBe(true);
      expect(h.calls.slice(0, 2)).toEqual(['latch', 'flag:true']);
      expect([...triggered].sort()).toEqual(['g1', 'g2']);
      expect(h.s.flagSaves).toEqual([true, false]);
      expect(ks.state()).toMatchObject({ latched: true, tripped: true, trippedWhy: 'while-closed' });
    });

    it('a live trip leaves trippedWhy absent, and so does a press of another source with a reason', async () => {
      const live = build(fakeHolder());
      await live.ks.press('trip');
      expect(live.ks.state()).toMatchObject({ latched: true, tripped: true });
      expect(live.ks.state()).not.toHaveProperty('trippedWhy');
      for (const source of ['button', 'tray', 'hotkey'] as const) {
        const { ks } = build(fakeHolder());
        await ks.press(source, 'while-closed');
        expect(ks.state()).toMatchObject({ latched: true, tripped: false });
        expect(ks.state()).not.toHaveProperty('trippedWhy');
      }
    });

    it('a later live trip or button press keeps trippedWhy', async () => {
      const { ks } = build(fakeHolder({ groups: ['g1'] }));
      await ks.press('trip', 'while-closed');
      await settle();
      await ks.press('trip');
      await ks.press('button');
      await settle();
      expect(ks.state()).toMatchObject({ latched: true, tripped: true, trippedWhy: 'while-closed' });
    });

    it('a listener is told the change in trippedWhy, even when tripped was already true', async () => {
      const h = fakeHolder({ latched: true });
      h.holder.latch = async () => true;
      const { ks } = build(h);
      await ks.press('trip');
      const seen: (string | undefined)[] = [];
      ks.onState((s) => seen.push(s.trippedWhy));
      await ks.press('trip', 'while-closed');
      expect(seen).toEqual(['while-closed']);
      await ks.press('trip', 'while-closed'); // nothing changed: nobody is told
      expect(seen).toEqual(['while-closed']);
    });

    it('a successful re-arm clears trippedWhy with tripped, and the listener is told', async () => {
      const h = fakeHolder({ groups: ['g1'] });
      const { ks } = build(h);
      await ks.press('trip', 'while-closed');
      await settle();
      const seen: { latched: boolean; trippedWhy?: string }[] = [];
      ks.onState((s) => seen.push({ latched: s.latched, trippedWhy: s.trippedWhy }));
      expect(await ks.rearm()).toBe('rearmed');
      expect(ks.state()).toMatchObject({ latched: false, tripped: false });
      expect(ks.state()).not.toHaveProperty('trippedWhy');
      expect(seen[seen.length - 1]).toEqual({ latched: false, trippedWhy: undefined });
    });

    it('a refused re-arm keeps trippedWhy', async () => {
      const h = fakeHolder();
      const { ks } = build(h, { confirm: async () => 'cancelled' });
      await ks.press('trip', 'while-closed');
      expect(await ks.rearm()).toBe('cancelled');
      expect(ks.state()).toMatchObject({ latched: true, tripped: true, trippedWhy: 'while-closed' });
    });

    it('resumeAtStart() does not set it', () => {
      const resumed = build(fakeHolder({ latched: true }));
      resumed.ks.resumeAtStart();
      expect(resumed.ks.state()).not.toHaveProperty('trippedWhy');
    });
  });

  describe('every other outcome of the re-arm keeps tripped', () => {
    it('cancelled', async () => {
      const h = fakeHolder();
      const { ks } = build(h, { confirm: async () => 'cancelled' });
      await ks.press('trip');
      expect(await ks.rearm()).toBe('cancelled');
      expect(ks.state()).toMatchObject({ latched: true, tripped: true });
    });

    it('not-asked', async () => {
      const h = fakeHolder();
      const { ks } = build(h, { confirm: async () => 'unavailable' });
      await ks.press('trip');
      expect(await ks.rearm()).toBe('not-asked');
      expect(ks.state()).toMatchObject({ latched: true, tripped: true });
    });

    it('trigger-pending', async () => {
      const h = fakeHolder();
      const { ks } = build(h);
      await ks.press('trip');
      h.s.pending = true;
      expect(await ks.rearm()).toBe('trigger-pending');
      expect(ks.state()).toMatchObject({ latched: true, tripped: true });
    });

    it('reset-failed', async () => {
      const h = fakeHolder({ groups: ['g1'] });
      const { ks } = build(h, { reset: async () => 'retry' });
      await ks.press('trip');
      await settle();
      expect(await ks.rearm()).toBe('reset-failed');
      expect(ks.state()).toMatchObject({ latched: true, tripped: true });
    });

    it('latched-again', async () => {
      const h = fakeHolder();
      const { ks } = build(h, {
        confirm: async () => {
          await ks.press('button');
          return 'confirmed';
        },
      });
      await ks.press('trip');
      expect(await ks.rearm()).toBe('latched-again');
      expect(ks.state()).toMatchObject({ latched: true, tripped: true });
    });

    it('not-saved', async () => {
      const h = fakeHolder();
      const { ks } = build(h);
      await ks.press('trip');
      h.s.rearmError = new Error('disk');
      expect(await ks.rearm()).toBe('not-saved');
      expect(ks.state()).toMatchObject({ latched: true, tripped: true });
    });
  });

  it('a new kill switch has tripped false, and resumeAtStart() does not set it', () => {
    const fresh = build(fakeHolder({ latched: true }));
    expect(fresh.ks.state().tripped).toBe(false);
    const resumed = build(fakeHolder({ latched: true, pending: true, groups: ['g1'] }));
    resumed.ks.resumeAtStart();
    expect(resumed.ks.state()).toMatchObject({ latched: true, tripped: false });
    const quiet = build(fakeHolder({ latched: true, groups: ['g1'] }));
    quiet.ks.resumeAtStart();
    expect(quiet.ks.state()).toMatchObject({ latched: true, tripped: false });
  });
});

/** An in-memory latch store (no file system) with the real holder's contract: the real `createLatchHolder` runs over it. */
function memoryStore(o: { groups?: string[] } = {}) {
  const f = { latched: false, pending: false, groups: [...(o.groups ?? [])], writes: [] as string[] };
  const store = {
    load: async () => ({ latched: f.latched, triggerPending: f.pending, groups: [...f.groups] }),
    latch: async () => {
      f.writes.push('latch');
      f.latched = true;
    },
    rearm: async () => {
      if (f.pending) throw new Error('a trigger is still pending');
      f.writes.push('rearm');
      f.latched = false;
    },
    setTriggerPending: async (on: boolean) => {
      f.writes.push(`pending:${on}`);
      f.pending = on;
      if (on) f.latched = true;
    },
    addGroup: async (id: string) => {
      f.writes.push(`add:${id}`);
      if (!f.groups.includes(id)) f.groups.push(id);
    },
    removeGroup: async (id: string) => {
      f.writes.push(`remove:${id}`);
      f.groups = f.groups.filter((g) => g !== id);
    },
    latchSync: () => true,
  } as unknown as LatchStore;
  return { store, f };
}

describe('with the real latch holder over an in-memory store', () => {
  it('a press, a trigger round with a group, the flag cleared, and a re-arm', async () => {
    const { store, f } = memoryStore({ groups: ['g1'] });
    const timers = fakeTimers();
    const logs: string[] = [];
    const holder = createLatchHolder({ store, log: (l) => logs.push(l), setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await holder.loadAtStart();
    expect(holder.isLatched()).toBe(false);
    expect(holder.groups()).toEqual(['g1']);
    const triggered: string[] = [];
    let n = 0;
    const ks = createKillSwitch({
      holder,
      triggerGroup: async (id) => {
        triggered.push(id);
        return n++ === 0 ? 'retry' : 'confirmed'; // Kalshi does not confirm the first time
      },
      resetGroup: async () => 'confirmed',
      checkNothingRests: async () => 'none',
      confirmRearm: async () => 'confirmed',
      log: (l) => logs.push(l),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    const seen: { latched: boolean; triggerPending: boolean }[] = [];
    ks.onState((s) => seen.push({ latched: s.latched, triggerPending: s.triggerPending }));

    await ks.press('button');
    await settle();
    // Latched at once, the flag set, and the group triggered, not yet confirmed.
    expect(holder.isLatched()).toBe(true);
    expect(f.latched).toBe(true);
    expect(f.pending).toBe(true);
    expect(triggered).toEqual(['g1']);
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: true });
    // While the trigger is pending the re-arm is refused, with no dialog.
    expect(await ks.rearm()).toBe('trigger-pending');
    expect(holder.isLatched()).toBe(true);

    // The retry confirms it, and the flag is cleared in memory and in the file.
    await timers.fire();
    await settle();
    expect(triggered).toEqual(['g1', 'g1']);
    expect(holder.triggerPending()).toBe(false);
    expect(f.pending).toBe(false);
    expect(f.latched).toBe(true);
    expect(f.writes).toContain('pending:true');
    expect(f.writes).toContain('pending:false');
    expect(ks.state()).toMatchObject({ latched: true, triggerPending: false, rearming: false });

    // The owner's re-arm now goes through.
    expect(await ks.rearm()).toBe('rearmed');
    expect(holder.isLatched()).toBe(false);
    expect(f.latched).toBe(false);
    expect(ks.state()).toMatchObject({ latched: false, triggerPending: false, rearming: false });
    expect(seen[0]).toMatchObject({ latched: true });
    expect(seen[seen.length - 1]).toEqual({ latched: false, triggerPending: false });
    expect(logs.some((l) => l.includes('g1'))).toBe(false);
  });
});

describe('rearm: only once nothing rests (step 8b-ii)', () => {
  type Check = (groups: string[], signal: AbortSignal) => Promise<'none' | 'rests' | 'unchecked'>;
  const CHECKING = "re-arm: checking that none of improvedbroccoli's orders rests";
  const NONE_REST = "re-arm: none of improvedbroccoli's orders rests";
  const ORDERS_REST = 're-arm refused: an order improvedbroccoli placed still rests on Kalshi; still latched';
  const UNCHECKED = "re-arm refused: the check that none of improvedbroccoli's orders rests could not be made; still latched";
  const NOT_AVAILABLE = "re-arm refused: the check that none of improvedbroccoli's orders rests is not available; still latched";

  /** A check the test answers by hand, one per call. */
  function deferredCheck() {
    const calls: { groups: string[]; signal: AbortSignal; settle: (r: 'none' | 'rests' | 'unchecked') => void }[] = [];
    const check: Check = (groups, signal) =>
      new Promise((resolve) => calls.push({ groups, signal, settle: resolve }));
    return { calls, check };
  }

  it('runs after the confirmation and before any reset, with a copy of the holder\'s groups, and logs before and after', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const { ks, checks, logs } = build(h, {
      confirm: async () => {
        h.calls.push('confirm');
        return 'confirmed';
      },
      check: async (groups, signal) => {
        h.calls.push('check');
        checks.push({ groups, signal });
        return 'none';
      },
    });
    expect(await ks.rearm()).toBe('rearmed');
    expect(h.calls).toEqual(['confirm', 'check', 'reset', 'reset', 'rearm']);
    expect(checks).toHaveLength(1);
    expect(checks[0]?.groups).toEqual(['g1', 'g2']);
    expect(checks[0]?.groups).not.toBe(h.s.groups);
    expect(checks[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(logs).toEqual([
      CHECKING,
      NONE_REST,
      're-arm: resetting 2 order group(s)',
      're-arm: 2 order group(s) reset',
      're-arm: done',
    ]);
  });

  it('a copy: a check that changes its array does not change the holder\'s groups', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets } = build(h, {
      check: async (groups) => {
        groups.push('extra');
        return 'none';
      },
    });
    expect(await ks.rearm()).toBe('rearmed');
    expect(h.s.groups).toEqual(['g1']);
    expect(resets.map((r) => r.id)).toEqual(['g1']);
  });

  it('with no group: the check is still made, with an empty list, and the re-arm is done', async () => {
    const h = fakeHolder({ latched: true });
    const { ks, checks } = build(h);
    expect(await ks.rearm()).toBe('rearmed');
    expect(checks.map((c) => c.groups)).toEqual([[]]);
    expect(h.calls).toEqual(['rearm']);
  });

  it('a cancelled or unavailable confirmation never calls the check', async () => {
    const a = fakeHolder({ latched: true, groups: ['g1'] });
    const x = build(a, { confirm: async () => 'cancelled' });
    expect(await x.ks.rearm()).toBe('cancelled');
    expect(x.checks).toEqual([]);
    expect(x.logs).toEqual(['re-arm: cancelled']);

    const b = fakeHolder({ latched: true, groups: ['g1'] });
    const y = build(b, { confirm: async () => 'unavailable' });
    expect(await y.ks.rearm()).toBe('not-asked');
    expect(y.checks).toEqual([]);
    expect(y.logs).toEqual(['re-arm: the confirmation could not be shown']);
  });

  it('rests: orders-rest, no reset, the holder not asked to re-arm, the latch still set, and the timeout cleared', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const { ks, resets, logs, timers } = build(h, { check: async () => 'rests' });
    expect(await ks.rearm()).toBe('orders-rest');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
    expect(logs).toEqual([CHECKING, ORDERS_REST]);
    expect(timers.armed()).toEqual([]);
  });

  it('rests after a trip press: tripped is kept, and rearming is false after', async () => {
    const h = fakeHolder({ latched: true });
    const { ks, resets } = build(h, { check: async () => 'rests' });
    await ks.press('trip');
    await settle();
    expect(ks.state()).toMatchObject({ latched: true, tripped: true });
    h.calls.length = 0;
    expect(await ks.rearm()).toBe('orders-rest');
    expect(ks.state()).toMatchObject({ latched: true, tripped: true, rearming: false });
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('unchecked: rest-unchecked with its line, no reset, and the latch still set', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs } = build(h, { check: async () => 'unchecked' });
    expect(await ks.rearm()).toBe('rest-unchecked');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
    expect(logs).toEqual([CHECKING, UNCHECKED]);
  });

  it('any other value: rest-unchecked, no reset', async () => {
    for (const value of ['maybe', undefined, null, 1, true, 'NONE', 'Rests']) {
      const h = fakeHolder({ latched: true, groups: ['g1'] });
      const { ks, resets, logs } = build(h, { check: async () => value as unknown as 'none' });
      expect(await ks.rearm()).toBe('rest-unchecked');
      expect(resets).toEqual([]);
      expect(h.calls).toEqual([]);
      expect(h.s.latched).toBe(true);
      expect(logs).toEqual([CHECKING, UNCHECKED]);
    }
  });

  it('a rejection: rest-unchecked, no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs, timers } = build(h, {
      check: async () => {
        throw new Error('network');
      },
    });
    expect(await ks.rearm()).toBe('rest-unchecked');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(logs).toEqual([CHECKING, UNCHECKED]);
    expect(timers.armed()).toEqual([]);
  });

  it('a throw at once: rest-unchecked, no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs, timers } = build(h, {
      check: () => {
        throw new Error('sync');
      },
    });
    expect(await ks.rearm()).toBe('rest-unchecked');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(logs).toEqual([CHECKING, UNCHECKED]);
    expect(timers.armed()).toEqual([]);
  });

  it('no check given: rest-unchecked after the confirmation, with its line, and no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs } = build(h, {
      check: null,
      confirm: async () => {
        h.calls.push('confirm');
        return 'confirmed';
      },
    });
    expect(await ks.rearm()).toBe('rest-unchecked');
    expect(h.calls).toEqual(['confirm']);
    expect(resets).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
    expect(logs).toEqual([NOT_AVAILABLE]);
  });

  it('no check given and a cancelled confirmation: still cancelled', async () => {
    const h = fakeHolder({ latched: true });
    const { ks } = build(h, { check: null, confirm: async () => 'cancelled' });
    expect(await ks.rearm()).toBe('cancelled');
  });

  it('the holder\'s groups throwing at the check\'s read: rest-unchecked, its line, and the check is not called', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    h.s.groupsThrowAt = 1;
    const { ks, resets, checks, logs } = build(h);
    expect(await ks.rearm()).toBe('rest-unchecked');
    expect(checks).toEqual([]);
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
    expect(logs).toEqual(['re-arm refused: the order groups could not be read for the check; still latched']);
  });

  it('a check that never answers: after 30 s rest-unchecked, and its signal is aborted', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const seen: AbortSignal[] = [];
    const { ks, timers, resets, logs } = build(h, {
      check: (_groups, signal) => {
        seen.push(signal);
        return never();
      },
    });
    const outcome = ks.rearm();
    await settle();
    expect(REST_CHECK_TIMEOUT_MS).toBe(30000);
    expect(timers.armed()).toEqual([REST_CHECK_TIMEOUT_MS]);
    expect(seen[0]?.aborted).toBe(false);
    expect(await timers.fire()).toBe(REST_CHECK_TIMEOUT_MS);
    expect(await outcome).toBe('rest-unchecked');
    expect(seen[0]?.aborted).toBe(true);
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(ks.state().rearming).toBe(false);
    expect(logs).toEqual([CHECKING, UNCHECKED]);
  });

  it('a check that answers first clears its timeout and its signal is not aborted', async () => {
    const h = fakeHolder({ latched: true });
    const d = deferredCheck();
    const { ks, timers } = build(h, { check: d.check });
    const outcome = ks.rearm();
    await settle();
    expect(timers.armed()).toEqual([REST_CHECK_TIMEOUT_MS]);
    d.calls[0]?.settle('none');
    expect(await outcome).toBe('rearmed');
    expect(timers.armed()).toEqual([]);
    expect(d.calls[0]?.signal.aborted).toBe(false);
  });

  it('a timeout that fires after the check answered changes nothing', async () => {
    const h = fakeHolder({ latched: true });
    const d = deferredCheck();
    const { ks, timers } = build(h, { check: d.check });
    const outcome = ks.rearm();
    await settle();
    d.calls[0]?.settle('rests');
    expect(await outcome).toBe('orders-rest');
    expect(timers.armed()).toEqual([]);
    expect(d.calls[0]?.signal.aborted).toBe(false);
  });

  it('stop() during the check: its signal is aborted, not-asked, and no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredCheck();
    const { ks, resets, logs, timers } = build(h, { check: d.check });
    const outcome = ks.rearm();
    await settle();
    expect(d.calls).toHaveLength(1);
    expect(d.calls[0]?.signal.aborted).toBe(false);
    ks.stop();
    expect(d.calls[0]?.signal.aborted).toBe(true);
    expect(await outcome).toBe('not-asked');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(logs).toEqual([CHECKING, 're-arm: stopped']);
    expect(timers.armed()).toEqual([]);
  });

  it('stop() during the check wins even when the check then answers none', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredCheck();
    const { ks, resets } = build(h, { check: d.check });
    const outcome = ks.rearm();
    await settle();
    ks.stop();
    d.calls[0]?.settle('none');
    expect(await outcome).toBe('not-asked');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('a press during the check: latched-again, no reset, even when the check then answers none', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredCheck();
    const { ks, resets, logs, triggered } = build(h, { check: d.check });
    const outcome = ks.rearm();
    await settle();
    await ks.press('button');
    await settle();
    expect(triggered).toEqual(['g1']);
    d.calls[0]?.settle('none');
    expect(await outcome).toBe('latched-again');
    expect(resets).toEqual([]);
    expect(h.calls).not.toContain('rearm');
    expect(h.calls).not.toContain('reset');
    expect(h.s.latched).toBe(true);
    expect(logs).toContain(CHECKING);
    expect(logs).toContain('re-arm: the kill switch was pressed during the check');
    expect(logs).not.toContain(NONE_REST);
    expect(ks.state()).toMatchObject({ latched: true, rearming: false });
  });

  it('a press during the check wins over rests and unchecked too', async () => {
    for (const answer of ['rests', 'unchecked'] as const) {
      const h = fakeHolder({ latched: true });
      const d = deferredCheck();
      const { ks, logs } = build(h, { check: d.check });
      const outcome = ks.rearm();
      await settle();
      await ks.press('button');
      d.calls[0]?.settle(answer);
      expect(await outcome).toBe('latched-again');
      expect(logs).toContain('re-arm: the kill switch was pressed during the check');
      expect(logs).not.toContain(ORDERS_REST);
      expect(logs).not.toContain(UNCHECKED);
      expect(h.s.latched).toBe(true);
    }
  });

  it('after none, a trigger that became pending during the check: trigger-pending and no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs } = build(h, {
      check: async () => {
        h.s.pending = true;
        return 'none';
      },
    });
    expect(await ks.rearm()).toBe('trigger-pending');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(logs).toEqual([CHECKING, NONE_REST, 're-arm refused: a trigger became pending']);
  });

  it('after none, a group that appeared during the check (not in the list it was given): rest-unchecked and no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs, checks } = build(h, {
      check: async (groups) => {
        h.s.groups.push('g2'); // the holder gains a group, with no status call, so no trigger loop starts
        expect(groups).toEqual(['g1']);
        return 'none';
      },
    });
    expect(await ks.rearm()).toBe('rest-unchecked');
    expect(checks).toEqual([]); // the custom check above stands in for the recording one
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(h.s.latched).toBe(true);
    expect(logs).toEqual([CHECKING, NONE_REST, 're-arm refused: an order group appeared during the check; still latched']);
  });

  it('after none, a group gone during the check: the rest are reset and the re-arm goes through', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const { ks, resets } = build(h, {
      check: async () => {
        h.s.groups.splice(1, 1); // g2 is dropped (a replaced group), with no status call
        return 'none';
      },
    });
    expect(await ks.rearm()).toBe('rearmed');
    expect(resets.map((r) => r.id)).toEqual(['g1']);
  });

  it('a press during the confirmation ends the re-arm before the check: the check is never called', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    let duringDialog: () => Promise<void> = async () => undefined;
    const b = build(h, {
      confirm: async () => {
        await duringDialog();
        return 'confirmed';
      },
    });
    duringDialog = () => b.ks.press('button');
    expect(await b.ks.rearm()).toBe('latched-again');
    expect(b.checks).toEqual([]);
    expect(b.resets).toEqual([]);
  });

  it('a quit during the confirmation ends the re-arm before the check: the check is never called', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    let duringDialog: () => void = () => undefined;
    const b = build(h, {
      confirm: async () => {
        duringDialog();
        return 'confirmed';
      },
    });
    duringDialog = () => b.ks.stop();
    expect(await b.ks.rearm()).toBe('not-asked');
    expect(b.checks).toEqual([]);
    expect(b.resets).toEqual([]);
  });

  it('a trigger that became pending during the confirmation ends the re-arm before the check: the check is never called', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const b = build(h, {
      confirm: async () => {
        h.s.pending = true;
        return 'confirmed';
      },
    });
    expect(await b.ks.rearm()).toBe('trigger-pending');
    expect(b.checks).toEqual([]);
    expect(b.resets).toEqual([]);
    expect(b.logs).toEqual(['re-arm refused: a trigger became pending']);
  });

  it('a latch no longer set after the confirmation ends the re-arm before the check: the check is never called', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const b = build(h, {
      confirm: async () => {
        h.s.latched = false;
        return 'confirmed';
      },
    });
    expect(await b.ks.rearm()).toBe('not-latched');
    expect(b.checks).toEqual([]);
    expect(b.resets).toEqual([]);
    expect(b.logs).toEqual(['re-arm: no longer latched']);
  });

  it('a press and a quit during the same check: the quit is looked at first (not-asked)', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    let duringCheck: () => Promise<void> = async () => undefined;
    const b = build(h, {
      check: async () => {
        await duringCheck();
        return 'none';
      },
    });
    duringCheck = async () => {
      await b.ks.press('button');
      b.ks.stop();
    };
    expect(await b.ks.rearm()).toBe('not-asked');
    expect(b.resets).toEqual([]);
    expect(b.logs).toContain('re-arm: stopped');
  });

  it('after none, a trigger loop that runs while the flag reads false (as after a failed clear): trigger-pending and no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const b = build(h, {
      trigger: (id) => (id === 'g2' ? never() : Promise.resolve('confirmed' as const)),
      check: async () => {
        h.s.groups.push('g2');
        h.notify(); // a group appears while latched: a loop starts to trigger it, and its trigger never answers
        h.s.pending = false; // memory's flag reads false while that loop runs
        return 'none';
      },
    });
    await b.ks.press('button'); // before the re-arm: g1 is triggered and confirmed, and that loop ends
    await settle();
    expect(h.s.pending).toBe(false);
    expect(b.ks.state().triggerPending).toBe(false);
    expect(await b.ks.rearm()).toBe('trigger-pending');
    expect(b.resets).toEqual([]);
    expect(h.calls).not.toContain('rearm');
    expect(b.logs).toContain('an order group is not triggered yet; triggering it');
    expect(b.logs).toContain('re-arm refused: a trigger became pending');
  });

  it('after none, a latch no longer set: not-latched and no reset', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const { ks, resets, logs } = build(h, {
      check: async () => {
        h.s.latched = false;
        return 'none';
      },
    });
    expect(await ks.rearm()).toBe('not-latched');
    expect(resets).toEqual([]);
    expect(h.calls).toEqual([]);
    expect(logs).toEqual([CHECKING, NONE_REST, 're-arm: no longer latched']);
  });

  it('a trigger pending or a latch lost during the check is not looked at after rests or unchecked: those outcomes stand', async () => {
    const a = fakeHolder({ latched: true });
    const x = build(a, {
      check: async () => {
        a.s.pending = true;
        return 'rests';
      },
    });
    expect(await x.ks.rearm()).toBe('orders-rest');

    const b = fakeHolder({ latched: true });
    const y = build(b, {
      check: async () => {
        b.s.latched = false;
        return 'unchecked';
      },
    });
    expect(await y.ks.rearm()).toBe('rest-unchecked');
  });

  it('rearming is true in the state while the check runs, and false after', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const d = deferredCheck();
    const { ks } = build(h, { check: d.check });
    const seen: boolean[] = [];
    ks.onState((s) => seen.push(s.rearming));
    expect(ks.state().rearming).toBe(false);
    const outcome = ks.rearm();
    await settle();
    expect(d.calls).toHaveLength(1);
    expect(ks.state().rearming).toBe(true);
    expect(seen[0]).toBe(true);
    d.calls[0]?.settle('none');
    expect(await outcome).toBe('rearmed');
    expect(ks.state().rearming).toBe(false);
    expect(seen[seen.length - 1]).toBe(false);
  });

  it('a second re-arm while the check runs is busy and does not call the check again', async () => {
    const h = fakeHolder({ latched: true });
    const d = deferredCheck();
    const { ks } = build(h, { check: d.check });
    const first = ks.rearm();
    await settle();
    expect(await ks.rearm()).toBe('busy');
    expect(d.calls).toHaveLength(1);
    d.calls[0]?.settle('none');
    expect(await first).toBe('rearmed');
  });

  it('with groups and none: the full re-arm still resets every group and ends rearmed', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1', 'g2'] });
    const { ks, resets, checks, logs } = build(h);
    expect(await ks.rearm()).toBe('rearmed');
    expect(checks).toHaveLength(1);
    expect(resets.map((r) => r.id).sort()).toEqual(['g1', 'g2']);
    expect(h.calls).toEqual(['reset', 'reset', 'rearm']);
    expect(h.s.latched).toBe(false);
    expect(ks.state()).toMatchObject({ latched: false, rearming: false });
    expect(logs).toContain('re-arm: done');
  });

  it('a refused re-arm can be tried again: a later check that answers none goes through', async () => {
    const h = fakeHolder({ latched: true, groups: ['g1'] });
    const answers: ('rests' | 'none')[] = ['rests', 'none'];
    const { ks, resets } = build(h, { check: async () => answers.shift() ?? 'none' });
    expect(await ks.rearm()).toBe('orders-rest');
    expect(resets).toEqual([]);
    expect(await ks.rearm()).toBe('rearmed');
    expect(resets.map((r) => r.id)).toEqual(['g1']);
  });
});
