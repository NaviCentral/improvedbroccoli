import type { ProductionOrdersState } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { ProductionOrdersHolder } from './production-orders-holder';
import {
  PRODUCTION_ORDERS_BROADCAST_CHANNEL,
  PRODUCTION_ORDERS_STATE_CHANNEL,
  PRODUCTION_ORDERS_TURN_OFF_CHANNEL,
  PRODUCTION_ORDERS_TURN_ON_CHANNEL,
  registerProductionOrdersHandlers,
} from './production-orders-ipc';

type Ev = { ok: boolean };
type Listener = (e: Ev, ...args: unknown[]) => unknown;

const STATE: ProductionOrdersState = { on: false, saving: false };
const GOOD: Ev = { ok: true };
const BAD: Ev = { ok: false };
const SECRET = 'C:\\Users\\someone\\secret-path';

function fakeHolder(state: () => ProductionOrdersState = () => STATE) {
  return {
    load: vi.fn(async () => undefined),
    state: vi.fn(state),
    onChange: vi.fn(() => () => undefined),
    turnOn: vi.fn(async () => 'on' as const),
    turnOff: vi.fn(async () => 'off' as const),
    stop: vi.fn(),
    flushOnQuit: vi.fn(),
  } satisfies ProductionOrdersHolder;
}

function setup(o: { holder?: () => ProductionOrdersHolder | undefined; log?: (l: string) => void; isTrusted?: (e: Ev) => boolean; quitting?: () => boolean } = {}) {
  const handlers = new Map<string, Listener>();
  registerProductionOrdersHandlers<Ev>({
    handle: (channel, listener) => void handlers.set(channel, listener),
    isTrusted: o.isTrusted ?? ((e) => e.ok),
    holder: o.holder ?? (() => undefined),
    log: o.log,
    quitting: o.quitting ?? (() => false),
  });
  const on = (channel: string) => (e: Ev, ...args: unknown[]) => handlers.get(channel)!(e, ...args);
  return { handlers, call: on(PRODUCTION_ORDERS_STATE_CHANNEL), turnOn: on(PRODUCTION_ORDERS_TURN_ON_CHANNEL), turnOff: on(PRODUCTION_ORDERS_TURN_OFF_CHANNEL) };
}

describe('the production orders IPC', () => {
  it('has the fixed channel names', () => {
    expect(PRODUCTION_ORDERS_STATE_CHANNEL).toBe('improvedbroccoli:production-orders:state');
    expect(PRODUCTION_ORDERS_BROADCAST_CHANNEL).toBe('improvedbroccoli:production-orders-state');
    expect(PRODUCTION_ORDERS_TURN_ON_CHANNEL).toBe('improvedbroccoli:production-orders:turn-on');
    expect(PRODUCTION_ORDERS_TURN_OFF_CHANNEL).toBe('improvedbroccoli:production-orders:turn-off');
  });

  it('registers the state, turn-on and turn-off handlers, and no other', () => {
    const { handlers } = setup({ holder: () => fakeHolder() });
    expect([...handlers.keys()].sort()).toEqual([PRODUCTION_ORDERS_STATE_CHANNEL, PRODUCTION_ORDERS_TURN_OFF_CHANNEL, PRODUCTION_ORDERS_TURN_ON_CHANNEL].sort());
  });

  it('answers the state to a trusted sender', async () => {
    const h = fakeHolder(() => ({ on: true, saving: true }));
    const { call } = setup({ holder: () => h });
    expect(await call(GOOD)).toEqual({ on: true, saving: true });
    expect(h.state).toHaveBeenCalledTimes(1);
  });

  it('answers null to an untrusted sender, without reading the holder', async () => {
    const holder = vi.fn(() => fakeHolder());
    const { call } = setup({ holder });
    expect(await call(BAD)).toBeNull();
    expect(holder).not.toHaveBeenCalled();
  });

  it('answers null while no holder is built, and logs nothing: that is not a failure', async () => {
    const lines: string[] = [];
    const { call } = setup({ holder: () => undefined, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([]);
  });

  it("the state handler ignores the page's arguments, and never calls turnOn or turnOff", async () => {
    const h = fakeHolder();
    const { call } = setup({ holder: () => h });
    expect(await call(GOOD, { on: true }, 'turnOn', true)).toEqual(STATE);
    expect(h.turnOn).not.toHaveBeenCalled();
    expect(h.turnOff).not.toHaveBeenCalled();
  });

  it("a throw in the holder answers null and logs one fixed line, never the error's text", async () => {
    const lines: string[] = [];
    const h = fakeHolder(() => {
      throw new Error(SECRET);
    });
    const { call } = setup({ holder: () => h, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([`${PRODUCTION_ORDERS_STATE_CHANNEL} failed unexpectedly`]);
    expect(lines.join()).not.toContain('secret');
  });

  it('a throw in the sender check or in the holder getter answers null', async () => {
    const a = setup({
      isTrusted: () => {
        throw new Error(SECRET);
      },
      holder: () => fakeHolder(),
    });
    expect(await a.call(GOOD)).toBeNull();
    const b = setup({
      holder: () => {
        throw new Error(SECRET);
      },
    });
    expect(await b.call(GOOD)).toBeNull();
  });

  it('a logger that throws does not change the answer', async () => {
    const h = fakeHolder(() => {
      throw new Error(SECRET);
    });
    const { call } = setup({
      holder: () => h,
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(await call(GOOD)).toBeNull();
  });

  it('works without a logger', async () => {
    const h = fakeHolder(() => {
      throw new Error(SECRET);
    });
    const { call } = setup({ holder: () => h });
    expect(await call(GOOD)).toBeNull();
  });

  describe('turn on', () => {
    it.each([
      ['on', 'on'],
      ['not-allowed', 'not-allowed'],
      ['not-saved', 'not-saved'],
      ['busy', 'busy'],
      ['cancelled', 'not-allowed'],
      ['not-asked', 'not-allowed'],
    ] as const)("the holder's '%s' answers '%s'", async (held, answered) => {
      const h = fakeHolder();
      h.turnOn.mockImplementation(async () => held as 'on');
      const { turnOn } = setup({ holder: () => h });
      expect(await turnOn(GOOD, 'ignored')).toBe(answered);
      expect(h.turnOn).toHaveBeenCalledTimes(1);
    });

    it('answers null to an untrusted sender, without reading the holder or turning on', async () => {
      const h = fakeHolder();
      const holder = vi.fn(() => h);
      const { turnOn } = setup({ holder });
      expect(await turnOn(BAD)).toBeNull();
      expect(holder).not.toHaveBeenCalled();
      expect(h.turnOn).not.toHaveBeenCalled();
    });

    it('answers null while no holder is built, and logs nothing', async () => {
      const lines: string[] = [];
      const { turnOn } = setup({ holder: () => undefined, log: (l) => lines.push(l) });
      expect(await turnOn(GOOD)).toBeNull();
      expect(lines).toEqual([]);
    });

    it("answers 'not-allowed' while the app is quitting, and never turns on", async () => {
      const h = fakeHolder();
      const { turnOn } = setup({ holder: () => h, quitting: () => true });
      expect(await turnOn(GOOD)).toBe('not-allowed');
      expect(h.turnOn).not.toHaveBeenCalled();
    });

    it("a throw answers null and logs one fixed line, never the error's text; a throwing quitting check turns nothing on", async () => {
      const lines: string[] = [];
      const h = fakeHolder();
      h.turnOn.mockImplementation(async () => {
        throw new Error(SECRET);
      });
      const a = setup({ holder: () => h, log: (l) => lines.push(l) });
      expect(await a.turnOn(GOOD)).toBeNull();
      expect(lines).toEqual([`${PRODUCTION_ORDERS_TURN_ON_CHANNEL} failed unexpectedly`]);
      expect(lines.join()).not.toContain('secret');
      const h2 = fakeHolder();
      const b = setup({
        holder: () => h2,
        quitting: () => {
          throw new Error(SECRET);
        },
      });
      expect(await b.turnOn(GOOD)).toBeNull();
      expect(h2.turnOn).not.toHaveBeenCalled();
    });
  });

  describe('turn off', () => {
    it.each(['off', 'not-saved'] as const)("passes the holder's '%s' through", async (held) => {
      const h = fakeHolder();
      h.turnOff.mockImplementation(async () => held as 'off');
      const { turnOff } = setup({ holder: () => h });
      expect(await turnOff(GOOD, 'ignored')).toBe(held);
      expect(h.turnOff).toHaveBeenCalledTimes(1);
    });

    it('is never refused for quitting', async () => {
      const h = fakeHolder();
      const quitting = vi.fn(() => true);
      const { turnOff } = setup({ holder: () => h, quitting });
      expect(await turnOff(GOOD)).toBe('off');
      expect(quitting).not.toHaveBeenCalled();
    });

    it('answers null to an untrusted sender, without reading the holder or turning off', async () => {
      const h = fakeHolder();
      const holder = vi.fn(() => h);
      const { turnOff } = setup({ holder });
      expect(await turnOff(BAD)).toBeNull();
      expect(holder).not.toHaveBeenCalled();
      expect(h.turnOff).not.toHaveBeenCalled();
    });

    it('answers null while no holder is built, and logs nothing', async () => {
      const lines: string[] = [];
      const { turnOff } = setup({ holder: () => undefined, log: (l) => lines.push(l) });
      expect(await turnOff(GOOD)).toBeNull();
      expect(lines).toEqual([]);
    });

    it("a throw answers null and logs one fixed line, never the error's text", async () => {
      const lines: string[] = [];
      const h = fakeHolder();
      h.turnOff.mockImplementation(async () => {
        throw new Error(SECRET);
      });
      const { turnOff } = setup({ holder: () => h, log: (l) => lines.push(l) });
      expect(await turnOff(GOOD)).toBeNull();
      expect(lines).toEqual([`${PRODUCTION_ORDERS_TURN_OFF_CHANNEL} failed unexpectedly`]);
      expect(lines.join()).not.toContain('secret');
    });
  });
});
