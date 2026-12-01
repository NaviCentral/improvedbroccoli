import type { CapsLiftState } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { CapsLiftHolder } from './caps-lift-holder';
import { CAPS_LIFT_BROADCAST_CHANNEL, CAPS_LIFT_LIFT_CHANNEL, CAPS_LIFT_RESTORE_CHANNEL, CAPS_LIFT_STATE_CHANNEL, registerCapsLiftHandlers } from './caps-lift-ipc';

type Ev = { ok: boolean };
type Listener = (e: Ev, ...args: unknown[]) => unknown;

const STATE: CapsLiftState = { liftedUntil: null };
const GOOD: Ev = { ok: true };
const BAD: Ev = { ok: false };
const SECRET = 'C:\\Users\\someone\\secret-path';

function fakeHolder(state: () => CapsLiftState = () => STATE) {
  return {
    state: vi.fn(state),
    lift: vi.fn(() => 'lifted' as const),
    restore: vi.fn(),
    onPress: vi.fn(),
    resend: vi.fn(),
    stop: vi.fn(),
  } satisfies CapsLiftHolder;
}

function setup(o: { holder?: () => CapsLiftHolder | undefined; log?: (l: string) => void; isTrusted?: (e: Ev) => boolean; quitting?: () => boolean } = {}) {
  const handlers = new Map<string, Listener>();
  registerCapsLiftHandlers<Ev>({
    handle: (channel, listener) => void handlers.set(channel, listener),
    isTrusted: o.isTrusted ?? ((e) => e.ok),
    holder: o.holder ?? (() => undefined),
    log: o.log,
    quitting: o.quitting ?? (() => false),
  });
  const on = (channel: string) => (e: Ev, ...args: unknown[]) => handlers.get(channel)!(e, ...args);
  return { handlers, call: on(CAPS_LIFT_STATE_CHANNEL), lift: on(CAPS_LIFT_LIFT_CHANNEL), restore: on(CAPS_LIFT_RESTORE_CHANNEL) };
}

describe('the caps lift IPC', () => {
  it('has the fixed channel names', () => {
    expect(CAPS_LIFT_STATE_CHANNEL).toBe('improvedbroccoli:caps-lift:state');
    expect(CAPS_LIFT_BROADCAST_CHANNEL).toBe('improvedbroccoli:caps-lift-state');
    expect(CAPS_LIFT_LIFT_CHANNEL).toBe('improvedbroccoli:caps-lift:lift');
    expect(CAPS_LIFT_RESTORE_CHANNEL).toBe('improvedbroccoli:caps-lift:restore');
  });

  it('registers the state, lift and restore handlers, and no other', () => {
    const { handlers } = setup({ holder: () => fakeHolder() });
    expect([...handlers.keys()].sort()).toEqual([CAPS_LIFT_LIFT_CHANNEL, CAPS_LIFT_RESTORE_CHANNEL, CAPS_LIFT_STATE_CHANNEL].sort());
  });

  it('answers the state to a trusted sender', async () => {
    const h = fakeHolder(() => ({ liftedUntil: 123 }));
    const { call } = setup({ holder: () => h });
    expect(await call(GOOD)).toEqual({ liftedUntil: 123 });
    expect(h.state).toHaveBeenCalledTimes(1);
  });

  it('answers null to an untrusted sender, without reading the holder', async () => {
    const holder = vi.fn(() => fakeHolder());
    const { call } = setup({ holder });
    expect(await call(BAD)).toBeNull();
    expect(holder).not.toHaveBeenCalled();
  });

  it('answers null while no holder is built, and logs nothing', async () => {
    const lines: string[] = [];
    const { call } = setup({ holder: () => undefined, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([]);
  });

  it("the state handler ignores the page's arguments, and never lifts or restores", async () => {
    const h = fakeHolder();
    const { call } = setup({ holder: () => h });
    expect(await call(GOOD, { liftedUntil: 5 }, 'lift', true)).toEqual(STATE);
    expect(h.lift).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it("a throw answers null and logs one fixed line, never the error's text", async () => {
    const lines: string[] = [];
    const h = fakeHolder(() => {
      throw new Error(SECRET);
    });
    const { call } = setup({ holder: () => h, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([`${CAPS_LIFT_STATE_CHANNEL} failed unexpectedly`]);
    expect(lines.join()).not.toContain('secret');
  });

  it('a throw in the sender check or the holder getter, or in the logger, still answers null', async () => {
    const a = setup({
      isTrusted: () => {
        throw new Error(SECRET);
      },
      holder: () => fakeHolder(),
      log: () => {
        throw new Error('log');
      },
    });
    expect(await a.call(GOOD)).toBeNull();
    const b = setup({
      holder: () => {
        throw new Error(SECRET);
      },
    });
    expect(await b.call(GOOD)).toBeNull();
  });

  describe('lift', () => {
    it.each(['lifted', 'refused'] as const)("passes the holder's '%s' through (it refuses while a press is under way)", async (held) => {
      const h = fakeHolder();
      h.lift.mockImplementation(() => held as 'lifted');
      const { lift } = setup({ holder: () => h });
      expect(await lift(GOOD, 'ignored')).toBe(held);
      expect(h.lift).toHaveBeenCalledTimes(1);
    });

    it("answers 'refused' to an untrusted sender, without reading the holder or lifting", async () => {
      const h = fakeHolder();
      const holder = vi.fn(() => h);
      const { lift } = setup({ holder });
      expect(await lift(BAD)).toBe('refused');
      expect(holder).not.toHaveBeenCalled();
      expect(h.lift).not.toHaveBeenCalled();
    });

    it("answers 'refused' while no holder is built, and logs nothing", async () => {
      const lines: string[] = [];
      const { lift } = setup({ holder: () => undefined, log: (l) => lines.push(l) });
      expect(await lift(GOOD)).toBe('refused');
      expect(lines).toEqual([]);
    });

    it("answers 'refused' while the app is quitting, and never lifts", async () => {
      const h = fakeHolder();
      const { lift } = setup({ holder: () => h, quitting: () => true });
      expect(await lift(GOOD)).toBe('refused');
      expect(h.lift).not.toHaveBeenCalled();
    });

    it("a throw answers 'refused' and logs one fixed line, never the error's text; a throwing quitting check lifts nothing", async () => {
      const lines: string[] = [];
      const h = fakeHolder();
      h.lift.mockImplementation(() => {
        throw new Error(SECRET);
      });
      const a = setup({ holder: () => h, log: (l) => lines.push(l) });
      expect(await a.lift(GOOD)).toBe('refused');
      expect(lines).toEqual([`${CAPS_LIFT_LIFT_CHANNEL} failed unexpectedly`]);
      expect(lines.join()).not.toContain('secret');
      const h2 = fakeHolder();
      const b = setup({
        holder: () => h2,
        quitting: () => {
          throw new Error(SECRET);
        },
      });
      expect(await b.lift(GOOD)).toBe('refused');
      expect(h2.lift).not.toHaveBeenCalled();
    });
  });

  describe('restore', () => {
    it("restores with the reason 'owner' and answers true, never refused for quitting", async () => {
      const h = fakeHolder();
      const quitting = vi.fn(() => true);
      const { restore } = setup({ holder: () => h, quitting });
      expect(await restore(GOOD, 'ignored')).toBe(true);
      expect(h.restore).toHaveBeenCalledTimes(1);
      expect(h.restore).toHaveBeenCalledWith('owner');
      expect(quitting).not.toHaveBeenCalled();
    });

    it('answers false to an untrusted sender, without reading the holder or restoring', async () => {
      const h = fakeHolder();
      const holder = vi.fn(() => h);
      const { restore } = setup({ holder });
      expect(await restore(BAD)).toBe(false);
      expect(holder).not.toHaveBeenCalled();
      expect(h.restore).not.toHaveBeenCalled();
    });

    it('answers false while no holder is built, and logs nothing', async () => {
      const lines: string[] = [];
      const { restore } = setup({ holder: () => undefined, log: (l) => lines.push(l) });
      expect(await restore(GOOD)).toBe(false);
      expect(lines).toEqual([]);
    });

    it("a throw answers false and logs one fixed line, never the error's text", async () => {
      const lines: string[] = [];
      const h = fakeHolder();
      h.restore.mockImplementation(() => {
        throw new Error(SECRET);
      });
      const { restore } = setup({ holder: () => h, log: (l) => lines.push(l) });
      expect(await restore(GOOD)).toBe(false);
      expect(lines).toEqual([`${CAPS_LIFT_RESTORE_CHANNEL} failed unexpectedly`]);
      expect(lines.join()).not.toContain('secret');
    });
  });
});
