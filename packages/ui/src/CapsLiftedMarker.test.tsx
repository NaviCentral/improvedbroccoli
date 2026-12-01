import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CapsLiftState, KillSwitchState } from '@improvedbroccoli/protocol';
import { CapsLiftedBand, CapsLiftedMarker, LIFT_DETAIL, LIFT_REFUSED_NOTE, capsLiftAction, capsLiftedMarker, followCapsLift, usableCapsLift } from './CapsLiftedMarker';

// The tests run in Node with no DOM, so the marker's effects are driven by a small hook rig: while a rig is mounted, `useState` and
// `useEffect` come from it (effects run after each render, in order, with their cleanups and dependency checks); without one the real hooks
// are used, as the server renders below need.
interface RigEffect {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | void;
}
interface Rig {
  states: unknown[];
  effects: RigEffect[];
  pending: (() => void)[];
  stateAt: number;
  effectAt: number;
  setState: (index: number, value: unknown) => void;
}
const rigs = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('react', async (importOriginal) => {
  const real = await importOriginal<typeof import('react')>();
  return {
    ...real,
    useState: (initial: unknown) => {
      const rig = rigs.current as Rig | null;
      if (rig === null) return (real.useState as (i: unknown) => unknown)(initial);
      const index = rig.stateAt++;
      if (!(index in rig.states)) rig.states[index] = initial;
      return [rig.states[index], (v: unknown) => rig.setState(index, v)];
    },
    useEffect: (fn: () => (() => void) | void, deps?: readonly unknown[]) => {
      const rig = rigs.current as Rig | null;
      if (rig === null) return (real.useEffect as (f: typeof fn, d?: typeof deps) => void)(fn, deps);
      const slot: RigEffect = rig.effects[rig.effectAt] ?? { deps: undefined, cleanup: undefined };
      const first = rig.effects[rig.effectAt] === undefined;
      rig.effects[rig.effectAt++] = slot;
      if (first || deps === undefined || slot.deps === undefined || deps.some((d, i) => !Object.is(d, (slot.deps as readonly unknown[])[i]))) {
        rig.pending.push(() => {
          slot.cleanup?.();
          slot.cleanup = fn();
          slot.deps = deps;
        });
      }
    },
  };
});

/** Mounts the marker in the rig. `out()` is what it renders now (null for nothing); `unmount()` runs the effects' cleanups. */
function mountMarker(api: unknown) {
  let output: unknown = null;
  const rig: Rig = {
    states: [],
    effects: [],
    pending: [],
    stateAt: 0,
    effectAt: 0,
    setState(index, value) {
      const next = typeof value === 'function' ? (value as (prev: unknown) => unknown)(rig.states[index]) : value;
      if (Object.is(next, rig.states[index])) return;
      rig.states[index] = next;
      render();
    },
  };
  function render() {
    rigs.current = rig;
    rig.stateAt = 0;
    rig.effectAt = 0;
    rig.pending = [];
    try {
      output = CapsLiftedMarker({ api });
    } finally {
      rigs.current = null;
    }
    for (const run of rig.pending) run();
  }
  render();
  return {
    /** The chip's words: CAPS while the caps hold. */
    text: (): string => renderToStaticMarkup(output as never).replace(/<[^>]*>/g, ''),
    unmount: () => {
      for (const e of rig.effects) {
        e.cleanup?.();
        e.cleanup = undefined;
      }
    },
  };
}

const NOW = new Date(2026, 10, 22, 9, 0, 0).getTime();
const UNTIL = new Date(2026, 10, 23, 9, 3, 0).getTime();
const usable = { state: async () => ({ liftedUntil: UNTIL }), onState: () => () => undefined };

describe('capsLiftedMarker', () => {
  it('reads "CAPS LIFTED until HH:MM tomorrow" in local time for a lift that ends on a later date', () => {
    expect(capsLiftedMarker({ liftedUntil: UNTIL }, NOW)).toEqual({ text: 'CAPS LIFTED until 09:03 tomorrow', until: '09:03 tomorrow' });
  });

  it('reads "CAPS LIFTED until HH:MM" with no "tomorrow" for a lift that ends today', () => {
    const today = new Date(2026, 10, 22, 14, 30, 0).getTime();
    expect(capsLiftedMarker({ liftedUntil: today }, NOW)).toEqual({ text: 'CAPS LIFTED until 14:30', until: '14:30' });
  });

  it('says "tomorrow" by the local date, not by the hours left: 11:00 after a 09:15 lift reads as tomorrow', () => {
    const lift = new Date(2026, 10, 23, 9, 15, 0).getTime();
    expect(capsLiftedMarker({ liftedUntil: lift }, new Date(2026, 10, 22, 11, 0, 0).getTime())?.text).toBe('CAPS LIFTED until 09:15 tomorrow');
    expect(capsLiftedMarker({ liftedUntil: lift }, new Date(2026, 10, 23, 0, 0, 1).getTime())?.text).toBe('CAPS LIFTED until 09:15');
  });

  it('shows nothing when the caps hold: a null, an end that has passed or is now, a state not known or odd', () => {
    const none = [null, { liftedUntil: null }, { liftedUntil: NOW }, { liftedUntil: NOW - 1 }, {}, { liftedUntil: 'soon' }, { liftedUntil: Number.NaN }, { liftedUntil: Infinity }, { liftedUntil: UNTIL + 0.5 }, { liftedUntil: true }, 'lifted', 7, true];
    for (const s of none) expect(capsLiftedMarker(s as unknown as CapsLiftState | null, NOW), JSON.stringify(s)).toBeNull();
  });
});

describe('CapsLiftedBand', () => {
  it('is a button: orange while lifted (a click restores), grey CAPS while held (a click asks to lift), disabled when it cannot act', () => {
    const lifted = renderToStaticMarkup(<CapsLiftedBand marker={{ text: 'CAPS LIFTED until 09:03', until: '09:03' }} action="restore the caps" />);
    expect(lifted).toContain('aria-label="Caps lifted until 09:03. Click to restore the caps."');
    expect(lifted).toContain('<span>CAPS LIFTED until 09:03</span>');
    expect(lifted).toContain('background:#e65100');
    expect(lifted).not.toContain('disabled');
    const held = renderToStaticMarkup(<CapsLiftedBand marker={null} action="lift the caps for 24 hours" />);
    expect(held).toContain('aria-label="Caps: holding. Click to lift the caps for 24 hours."');
    expect(renderToStaticMarkup(<CapsLiftedBand marker={null} />)).toContain('disabled');
  });
});

describe('CapsLiftedMarker', () => {
  // A server render shows the first paint (effects don't run): nothing is known yet, so CAPS shows, with no click.
  it('shows CAPS, disabled, on the first paint, with or without a usable bridge, and for a malformed one', () => {
    for (const api of [undefined, usable, null, 'lift', {}, { state: async () => null }, { onState: () => () => undefined }]) {
      const html = renderToStaticMarkup(<CapsLiftedMarker api={api} />);
      expect(html, String(api)).toContain('<span>CAPS</span>');
      expect(html, String(api)).toContain('disabled');
    }
  });

  describe('with its effects running (fake timers)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    const start = (at: number) => {
      vi.useFakeTimers();
      vi.setSystemTime(at);
    };

    it('shows the band once state() resolves lifted, and nothing before', async () => {
      start(NOW);
      const m = mountMarker(usable);
      expect(m.text()).toBe('CAPS');
      await vi.advanceTimersByTimeAsync(0);
      expect(m.text()).toBe('CAPS LIFTED until 09:03 tomorrow');
      m.unmount();
    });

    it('shows nothing when state() resolves with no lift', async () => {
      start(NOW);
      const m = mountMarker({ state: async () => ({ liftedUntil: null }), onState: () => () => undefined });
      await vi.advanceTimersByTimeAsync(0);
      expect(m.text()).toBe('CAPS');
      m.unmount();
    });

    it('follows onState: the band appears when main sends a lift and goes when main sends the end', async () => {
      start(NOW);
      let send: ((s: CapsLiftState) => void) | undefined;
      const m = mountMarker({ state: async () => ({ liftedUntil: null }), onState: (l: (s: CapsLiftState) => void) => ((send = l), () => undefined) });
      await vi.advanceTimersByTimeAsync(0);
      expect(m.text()).toBe('CAPS');
      send?.({ liftedUntil: UNTIL });
      expect(m.text()).toBe('CAPS LIFTED until 09:03 tomorrow');
      send?.({ liftedUntil: null });
      expect(m.text()).toBe('CAPS');
      m.unmount();
    });

    it('hides itself at the end time even if main has not said the lift ended', async () => {
      start(NOW);
      const endsToday = new Date(2026, 10, 22, 9, 3, 0).getTime();
      const m = mountMarker({ state: async () => ({ liftedUntil: endsToday }), onState: () => () => undefined });
      await vi.advanceTimersByTimeAsync(0);
      expect(m.text()).toBe('CAPS LIFTED until 09:03');
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      expect(m.text()).toBe('CAPS LIFTED until 09:03');
      await vi.advanceTimersByTimeAsync(60 * 1000 + 100);
      expect(m.text()).toBe('CAPS');
      m.unmount();
    });

    it('drops "tomorrow" at the next local midnight', async () => {
      start(new Date(2026, 10, 22, 23, 59, 0).getTime());
      const lift = new Date(2026, 10, 23, 9, 15, 0).getTime();
      const m = mountMarker({ state: async () => ({ liftedUntil: lift }), onState: () => () => undefined });
      await vi.advanceTimersByTimeAsync(0);
      expect(m.text()).toBe('CAPS LIFTED until 09:15 tomorrow');
      await vi.advanceTimersByTimeAsync(59 * 1000);
      expect(m.text()).toBe('CAPS LIFTED until 09:15 tomorrow');
      await vi.advanceTimersByTimeAsync(2 * 1000);
      expect(m.text()).toBe('CAPS LIFTED until 09:15');
      m.unmount();
    });

    it('clears its timers and subscription when it goes away', async () => {
      start(NOW);
      let unsubscribed = 0;
      const m = mountMarker({
        state: async () => ({ liftedUntil: UNTIL }),
        onState: () => () => {
          unsubscribed += 1;
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      m.unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(unsubscribed).toBe(1);
    });
  });
});

describe('usableCapsLift', () => {
  it('accepts an object with state and onState functions, and nothing else', () => {
    expect(usableCapsLift(usable)).toBe(usable);
    for (const c of [undefined, null, 'x', 5, {}, { state: () => null }, { onState: () => undefined }, { state: 1, onState: 2 }]) {
      expect(usableCapsLift(c)).toBeUndefined();
    }
  });
});

describe('capsLiftAction (decisions 41 and 43: the lift is offered only while no press of the kill switch is under way)', () => {
  const held: CapsLiftState = { liftedUntil: null };
  const lifted: CapsLiftState = { liftedUntil: UNTIL };
  const liftedMarker = { text: 'CAPS LIFTED until 09:03 tomorrow', until: '09:03 tomorrow' };
  const idle: KillSwitchState = { stopping: false };
  const act = (over: Partial<Parameters<typeof capsLiftAction>[0]>) => capsLiftAction({ usable: true, state: held, marker: null, killSwitch: idle, ...over });

  it('offers a lift while the caps hold and the kill switch is known not stopping, a press that ended before included', () => {
    expect(act({})).toBe('lift the caps for 24 hours');
    expect(act({ killSwitch: { stopping: false, cause: 'trip', done: { atMs: NOW, groupsReset: 3 }, hotkey: 'registered' } })).toBe('lift the caps for 24 hours');
  });

  it('offers no lift while a press is under way, whatever it waits for or began from', () => {
    for (const waitingFor of ['triggers', 'cancels', 'resets'] as const) {
      for (const cause of ['owner', 'trip', 'while-closed'] as const) {
        expect(act({ killSwitch: { stopping: true, waitingFor, cause } }), `${waitingFor}/${cause}`).toBeNull();
      }
    }
  });

  it('offers no lift while the kill switch is not known, or its state is malformed (fail closed)', () => {
    for (const killSwitch of [null, undefined, {}, { stopping: 'no' }, { stopping: null }, { stopping: 0 }, 'idle', { latched: false }]) {
      expect(act({ killSwitch: killSwitch as never }), JSON.stringify(killSwitch)).toBeNull();
    }
  });

  it('offers a restore while a lift shows, even during a press (a restore only makes the caps hold)', () => {
    expect(act({ state: lifted, marker: liftedMarker })).toBe('restore the caps');
    expect(act({ state: lifted, marker: liftedMarker, killSwitch: { stopping: true, waitingFor: 'cancels', cause: 'owner' } })).toBe('restore the caps');
    expect(act({ state: lifted, marker: liftedMarker, killSwitch: null })).toBe('restore the caps');
  });

  it('can do nothing without a usable bridge or a known state, or while a lift main says is on has no band yet', () => {
    expect(act({ usable: false })).toBeNull();
    expect(act({ usable: false, state: lifted, marker: liftedMarker })).toBeNull();
    expect(act({ state: null })).toBeNull();
    // A lift whose end has passed shows no band, but main hasn't said it ended: no lift is offered on top of it.
    expect(act({ state: lifted, marker: null })).toBeNull();
  });
});

describe("the lift's confirmation", () => {
  it('names what still holds while the caps are lifted: the slippage limit among them, and no price band or confirmations', () => {
    expect(LIFT_DETAIL).toContain(
      'What still holds: never-flip, the slippage limit on takes and Closes, the kill switch and the error alarm.',
    );
    const all = LIFT_DETAIL.join(' ');
    expect(all).not.toContain('price band');
    expect(all).not.toContain('confirmation');
  });

  it('says a press of the kill switch ends the lift, and a trip after a restore runs the press (decisions 41 and 43): no latch', () => {
    expect(LIFT_DETAIL).toContain(
      'How it ends: after 24 hours, when improvedbroccoli quits, when you click the CAPS chip to restore them, or at a press of the kill switch. It is never saved: the next run starts with the caps on.',
    );
    expect(LIFT_DETAIL).toContain(
      'Restoring the caps right after fills of more than 3 contracts within 15 seconds trips the order group, which cancels its orders and runs the kill switch’s press.',
    );
    expect(LIFT_DETAIL.join(' ')).not.toMatch(/latch|re-?arm/i);
  });

  it('says why a lift was refused: a press under way, or a quit', () => {
    expect(LIFT_REFUSED_NOTE).toBe("The caps can't be lifted now (a press of the kill switch is under way, or improvedbroccoli is quitting).");
  });
});

describe('followCapsLift', () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it('applies the state main answers and the changes it sends, a null end included', async () => {
    let listener: ((s: CapsLiftState) => void) | undefined;
    const seen: CapsLiftState[] = [];
    const f = followCapsLift({ state: async () => ({ liftedUntil: UNTIL }), onState: (l) => ((listener = l), () => undefined) }, (s) => seen.push(s));
    await settle();
    expect(seen).toEqual([{ liftedUntil: UNTIL }]);
    listener?.({ liftedUntil: null });
    expect(seen[1]).toEqual({ liftedUntil: null });
    f.stop();
  });

  it('never shows a null or malformed read, so no band appears', async () => {
    for (const answer of [null, {}, { liftedUntil: 'yes' }, { liftedUntil: undefined }, 'lifted']) {
      const seen: CapsLiftState[] = [];
      const f = followCapsLift({ state: async () => answer as never, onState: () => () => undefined }, (s) => seen.push(s));
      await settle();
      expect(seen, JSON.stringify(answer)).toEqual([]);
      f.stop();
    }
  });

  it('survives a rejected read and a throwing subscription', async () => {
    const seen: CapsLiftState[] = [];
    const f = followCapsLift(
      {
        state: async () => {
          throw new Error('no answer');
        },
        onState: () => {
          throw new Error('no subscription');
        },
      },
      (s) => seen.push(s),
    );
    await settle();
    expect(seen).toEqual([]);
    expect(() => f.stop()).not.toThrow();
  });

  it('reads again on a focus and stops listening when stopped', async () => {
    let focus: (() => void) | undefined;
    let reads = 0;
    let unsubscribed = 0;
    const f = followCapsLift(
      {
        state: async () => ((reads += 1), { liftedUntil: null }),
        onState: () => () => {
          unsubscribed += 1;
        },
      },
      () => undefined,
      (cb) => ((focus = cb), () => undefined),
    );
    await settle();
    expect(reads).toBe(1);
    focus?.();
    await settle();
    expect(reads).toBe(2);
    f.stop();
    expect(unsubscribed).toBe(1);
  });
});
