import { CAPS_LIFT_MS, type CapsLiftState } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createCapsLiftHolder } from './caps-lift-holder';

const T0 = 1_800_000_000_000;

function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let n = 0;
  return {
    pending,
    setTimer: vi.fn((fn: () => void, ms: number): unknown => {
      const id = ++n;
      pending.set(id, { fn, ms });
      return id;
    }),
    clearTimer: vi.fn((t: unknown): void => {
      pending.delete(t as number);
    }),
    /** Runs the one timer that is waiting (and removes it). */
    fire(): void {
      const first = [...pending.entries()][0];
      if (!first) throw new Error('no timer is waiting');
      pending.delete(first[0]);
      first[1].fn();
    },
    delays: (): number[] => [...pending.values()].map((p) => p.ms),
  };
}

function setup(over: { pressing?: () => boolean; tellCore?: (u: number | null) => void; tellWindow?: (s: CapsLiftState) => void; tellTray?: (s: CapsLiftState) => void; log?: (l: string) => void } = {}) {
  const clock = { now: T0 };
  const timers = fakeTimers();
  const told: string[] = [];
  const core: Array<number | null> = [];
  const win: CapsLiftState[] = [];
  const tray: CapsLiftState[] = [];
  const logs: string[] = [];
  const state = { pressing: false };
  const holder = createCapsLiftHolder({
    tellCore: over.tellCore ?? ((u) => void (core.push(u), told.push('core'))),
    tellWindow: over.tellWindow ?? ((s) => void (win.push({ ...s }), told.push('window'))),
    tellTray: over.tellTray ?? ((s) => void (tray.push({ ...s }), told.push('tray'))),
    isPressing: over.pressing ?? (() => state.pressing),
    log: over.log ?? ((l) => void logs.push(l)),
    now: () => clock.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { holder, clock, timers, told, core, win, tray, logs, state };
}

describe('the caps lift holder', () => {
  it('starts with the caps holding, and tells nobody', () => {
    const { holder, told } = setup();
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(told).toEqual([]);
  });

  it('lifts until 24 hours from now, and tells the core, then the page, then the tray', () => {
    const { holder, core, win, tray, told, logs } = setup();
    expect(holder.lift()).toBe('lifted');
    expect(holder.state()).toEqual({ liftedUntil: T0 + CAPS_LIFT_MS });
    expect(CAPS_LIFT_MS).toBe(86_400_000);
    expect(core).toEqual([T0 + CAPS_LIFT_MS]);
    expect(win).toEqual([{ liftedUntil: T0 + CAPS_LIFT_MS }]);
    expect(tray).toEqual([{ liftedUntil: T0 + CAPS_LIFT_MS }]);
    expect(told).toEqual(['core', 'window', 'tray']);
    expect(logs).toEqual([expect.stringMatching(/^\[main\] caps: lifted until \d\d:\d\d$/)]);
  });

  it('arms a timer that waits at most a minute (a sleeping PC may not count its sleep), and a shorter one when less is left', () => {
    const { holder, timers } = setup();
    holder.lift();
    expect(timers.delays()).toEqual([60_000]);
    const b = setup();
    b.holder.lift();
    b.clock.now = T0 + CAPS_LIFT_MS - 20_000;
    b.timers.fire();
    expect(b.timers.delays()).toEqual([20_000]);
  });

  it('sets the timer again for another minute until the end, and expires at the end', () => {
    const { holder, clock, timers, core, logs } = setup();
    holder.lift();
    clock.now = T0 + 60_000;
    timers.fire();
    expect(timers.delays()).toEqual([60_000]);
    expect(holder.state()).toEqual({ liftedUntil: T0 + CAPS_LIFT_MS });
    clock.now = T0 + CAPS_LIFT_MS - 30_000;
    timers.fire();
    expect(timers.delays()).toEqual([30_000]);
    clock.now = T0 + CAPS_LIFT_MS;
    timers.fire();
    expect(timers.pending.size).toBe(0);
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(core).toEqual([T0 + CAPS_LIFT_MS, null]);
    expect(logs.at(-1)).toBe('[main] caps: restored (expired)');
  });

  it('a second lift while lifted changes nothing: the end is not extended and nobody is told again', () => {
    const { holder, clock, core, timers } = setup();
    holder.lift();
    clock.now += 3_600_000;
    expect(holder.lift()).toBe('lifted');
    expect(holder.state()).toEqual({ liftedUntil: T0 + CAPS_LIFT_MS });
    expect(core).toHaveLength(1);
    expect(timers.pending.size).toBe(1);
  });

  it('refuses a lift while a press of the kill switch is under way, and tells nobody (decision 43, 66a)', () => {
    const { holder, state, told, logs } = setup();
    state.pressing = true;
    expect(holder.lift()).toBe('refused');
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(told).toEqual([]);
    expect(logs).toEqual(['[main] caps: lift refused (a press under way)']);
  });

  it('lifts once the press is over', () => {
    const { holder, state } = setup();
    state.pressing = true;
    expect(holder.lift()).toBe('refused');
    state.pressing = false;
    expect(holder.lift()).toBe('lifted');
    expect(holder.state()).toEqual({ liftedUntil: T0 + CAPS_LIFT_MS });
  });

  it('reads an answer that is not exactly false, or a throw, as a press under way', () => {
    for (const answer of [true, undefined, null, 0, 'no']) {
      const { holder } = setup({ pressing: () => answer as unknown as boolean });
      expect(holder.lift()).toBe('refused');
    }
    const { holder } = setup({
      pressing: () => {
        throw new Error('x');
      },
    });
    expect(holder.lift()).toBe('refused');
    expect(holder.state()).toEqual({ liftedUntil: null });
  });

  it('restores at the owner\'s word: tells all three, logs the reason, and stops the timer', () => {
    const { holder, core, win, tray, timers, logs } = setup();
    holder.lift();
    holder.restore('owner');
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(core).toEqual([T0 + CAPS_LIFT_MS, null]);
    expect(win.at(-1)).toEqual({ liftedUntil: null });
    expect(tray.at(-1)).toEqual({ liftedUntil: null });
    expect(timers.pending.size).toBe(0);
    expect(logs.at(-1)).toBe('[main] caps: restored (owner)');
  });

  it('restoring while the caps hold does nothing and tells nobody', () => {
    const { holder, told, logs } = setup();
    holder.restore('owner');
    holder.onPress();
    expect(told).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("expires by its timer at the end: restored ('expired') and everyone told", () => {
    const { holder, clock, timers, core, win, tray, logs } = setup();
    holder.lift();
    clock.now = T0 + CAPS_LIFT_MS;
    timers.fire();
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(core).toEqual([T0 + CAPS_LIFT_MS, null]);
    expect(win.at(-1)).toEqual({ liftedUntil: null });
    expect(tray.at(-1)).toEqual({ liftedUntil: null });
    expect(logs.at(-1)).toBe('[main] caps: restored (expired)');
  });

  it('a timer that fires early is set again for what is left, and restores nothing', () => {
    const { holder, clock, timers, core } = setup();
    holder.lift();
    clock.now = T0 + CAPS_LIFT_MS - 5000;
    timers.fire();
    expect(holder.state()).toEqual({ liftedUntil: T0 + CAPS_LIFT_MS });
    expect(core).toHaveLength(1);
    expect(timers.delays()).toEqual([5000]);
    clock.now = T0 + CAPS_LIFT_MS;
    timers.fire();
    expect(holder.state()).toEqual({ liftedUntil: null });
  });

  it('a read of the state after the end restores even when the timer never fired (a sleeping machine)', () => {
    const { holder, clock, core, logs } = setup();
    holder.lift();
    clock.now = T0 + CAPS_LIFT_MS + 1;
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(core).toEqual([T0 + CAPS_LIFT_MS, null]);
    expect(logs.at(-1)).toBe('[main] caps: restored (expired)');
  });

  it('one millisecond before the end it is still lifted', () => {
    const { holder, clock } = setup();
    holder.lift();
    clock.now = T0 + CAPS_LIFT_MS - 1;
    expect(holder.state()).toEqual({ liftedUntil: T0 + CAPS_LIFT_MS });
  });

  it("each press of the kill switch ends it: restored ('kill switch') and the core, the page and the tray told", () => {
    const { holder, core, win, tray, timers, logs } = setup();
    holder.lift();
    holder.onPress();
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(core).toEqual([T0 + CAPS_LIFT_MS, null]);
    expect(win.at(-1)).toEqual({ liftedUntil: null });
    expect(tray.at(-1)).toEqual({ liftedUntil: null });
    expect(timers.pending.size).toBe(0);
    expect(logs.at(-1)).toBe('[main] caps: restored (kill switch)');
  });

  it('a stale timer of an ended lift does nothing to a later lift', () => {
    const { holder, clock, timers } = setup();
    holder.lift();
    const stale = [...timers.pending.values()][0]!.fn;
    holder.restore('owner');
    clock.now += 1000;
    holder.lift();
    clock.now = T0 + CAPS_LIFT_MS + 500; // past the first lift's end, before the second's
    stale();
    expect(holder.state()).toEqual({ liftedUntil: T0 + 1000 + CAPS_LIFT_MS });
    // The stale timer must not have touched the later lift's timer bookkeeping: restoring still clears that lift's timer.
    expect(timers.pending.size).toBe(1);
    holder.restore('owner');
    expect(timers.pending.size).toBe(0);
  });

  it('is never saved: a new holder starts with the caps holding, whatever an earlier one did', () => {
    const a = setup();
    a.holder.lift();
    expect(setup().holder.state()).toEqual({ liftedUntil: null });
  });

  it('a core restart: resend tells the core the state as it is now, and only the core', () => {
    const { holder, core, win, tray } = setup();
    holder.resend();
    expect(core).toEqual([null]);
    holder.lift();
    holder.resend();
    expect(core).toEqual([null, T0 + CAPS_LIFT_MS, T0 + CAPS_LIFT_MS]);
    expect(win).toHaveLength(1);
    expect(tray).toHaveLength(1);
  });

  it('a resend after the end tells the core null', () => {
    const { holder, clock, core } = setup();
    holder.lift();
    clock.now = T0 + CAPS_LIFT_MS;
    holder.resend();
    expect(core.at(-1)).toBeNull();
  });

  it('a resend after stop() tells the core null, whatever the state was', () => {
    const { holder, core } = setup();
    holder.lift();
    holder.stop();
    holder.resend();
    expect(core.at(-1)).toBeNull();
  });

  it('after stop() no lift is made, and the timer is gone', () => {
    const { holder, timers, told } = setup();
    holder.lift();
    holder.stop();
    expect(timers.pending.size).toBe(0);
    holder.restore('owner');
    told.length = 0;
    expect(holder.lift()).toBe('refused');
    expect(told).toEqual([]);
  });

  it('a listener that throws harms neither the others nor the state, and logs a fixed line', () => {
    const logs: string[] = [];
    const win: CapsLiftState[] = [];
    const { holder } = setup({
      tellCore: () => {
        throw new Error('C:\\secret');
      },
      tellWindow: (s) => void win.push(s),
      tellTray: () => {
        throw new Error('secret');
      },
      log: (l) => void logs.push(l),
    });
    expect(holder.lift()).toBe('lifted');
    expect(win).toHaveLength(1);
    expect(holder.state()).toEqual({ liftedUntil: T0 + CAPS_LIFT_MS });
    expect(logs).toContain('[main] caps: the core could not be told');
    expect(logs).toContain('[main] caps: the tray could not be told');
    expect(logs.join('\n')).not.toContain('secret');
    holder.restore('owner');
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(() => holder.resend()).not.toThrow();
  });

  it('a page that throws is logged with a fixed line, and the tray is still told and the lift stands', () => {
    const logs: string[] = [];
    const tray: CapsLiftState[] = [];
    const { holder } = setup({
      tellWindow: () => {
        throw new Error('C:\\secret');
      },
      tellTray: (s) => void tray.push(s),
      log: (l) => void logs.push(l),
    });
    expect(holder.lift()).toBe('lifted');
    expect(tray).toEqual([{ liftedUntil: T0 + CAPS_LIFT_MS }]);
    expect(holder.state()).toEqual({ liftedUntil: T0 + CAPS_LIFT_MS });
    expect(logs).toContain('[main] caps: the page could not be told');
    expect(logs.join('\n')).not.toContain('secret');
  });

  it('a logger that throws changes nothing', () => {
    const { holder } = setup({
      log: () => {
        throw new Error('log');
      },
    });
    expect(holder.lift()).toBe('lifted');
    expect(() => holder.restore('owner')).not.toThrow();
    expect(holder.state()).toEqual({ liftedUntil: null });
  });

  it('a timer that cannot be set leaves the lift in place: the state read and the core end it', () => {
    const clock = { now: T0 };
    const holder = createCapsLiftHolder({
      tellCore: () => undefined,
      tellWindow: () => undefined,
      tellTray: () => undefined,
      isPressing: () => false,
      log: () => undefined,
      now: () => clock.now,
      setTimer: () => {
        throw new Error('no timer');
      },
      clearTimer: () => undefined,
    });
    expect(holder.lift()).toBe('lifted');
    clock.now = T0 + CAPS_LIFT_MS;
    expect(holder.state()).toEqual({ liftedUntil: null });
  });

  it('a clock that cannot be read restores, never lifts', () => {
    let broken = false;
    const told: Array<number | null> = [];
    const holder = createCapsLiftHolder({
      tellCore: (u) => void told.push(u),
      tellWindow: () => undefined,
      tellTray: () => undefined,
      isPressing: () => false,
      log: () => undefined,
      now: () => {
        if (broken) throw new Error('clock');
        return T0;
      },
      setTimer: () => 1,
      clearTimer: () => undefined,
    });
    holder.lift();
    broken = true;
    expect(holder.state()).toEqual({ liftedUntil: null });
    expect(told.at(-1)).toBeNull();
    expect(holder.lift()).toBe('refused');
  });
});
