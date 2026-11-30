import type { TradingLockState } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { TradingLockHolder } from './trading-lock-holder';
import { registerTradingLockHandlers, TRADING_LOCK_BROADCAST_CHANNEL, TRADING_LOCK_LOCK_CHANNEL, TRADING_LOCK_STATE_CHANNEL, TRADING_LOCK_UNLOCK_CHANNEL } from './trading-lock-ipc';

type Ev = { ok: boolean };
type Listener = (e: Ev, ...args: unknown[]) => unknown;

const STATE: TradingLockState = { locked: true, saving: false };
const GOOD: Ev = { ok: true };
const BAD: Ev = { ok: false };
const SECRET = 'C:\\Users\\someone\\secret-path';

function fakeHolder(state: () => TradingLockState = () => STATE) {
  return {
    loadAtStart: vi.fn(async () => undefined),
    state: vi.fn(state),
    lock: vi.fn(),
    unlock: vi.fn(async () => true),
    onChange: vi.fn(() => () => undefined),
    stop: vi.fn(),
    flushOnQuit: vi.fn(),
  } satisfies TradingLockHolder;
}

function setup(o: { holder?: () => TradingLockHolder | undefined; log?: (l: string) => void; isTrusted?: (e: Ev) => boolean; quitting?: () => boolean; onUnlockRefused?: () => void } = {}) {
  const handlers = new Map<string, Listener>();
  registerTradingLockHandlers<Ev>({
    handle: (channel, listener) => void handlers.set(channel, listener),
    isTrusted: o.isTrusted ?? ((e) => e.ok),
    holder: o.holder ?? (() => undefined),
    log: o.log,
    quitting: o.quitting ?? (() => false),
    onUnlockRefused: o.onUnlockRefused,
  });
  const on = (channel: string) => (e: Ev, ...args: unknown[]) => handlers.get(channel)!(e, ...args);
  return { handlers, call: on(TRADING_LOCK_STATE_CHANNEL), lock: on(TRADING_LOCK_LOCK_CHANNEL), unlock: on(TRADING_LOCK_UNLOCK_CHANNEL) };
}

describe('the trading lock IPC', () => {
  it('has the fixed channel names', () => {
    expect(TRADING_LOCK_STATE_CHANNEL).toBe('improvedbroccoli:trading-lock:state');
    expect(TRADING_LOCK_BROADCAST_CHANNEL).toBe('improvedbroccoli:trading-lock-state');
    expect(TRADING_LOCK_LOCK_CHANNEL).toBe('improvedbroccoli:trading-lock:lock');
    expect(TRADING_LOCK_UNLOCK_CHANNEL).toBe('improvedbroccoli:trading-lock:unlock');
  });

  it('registers the state, lock and unlock handlers, and no other', () => {
    const { handlers } = setup({ holder: () => fakeHolder() });
    expect([...handlers.keys()].sort()).toEqual([TRADING_LOCK_LOCK_CHANNEL, TRADING_LOCK_STATE_CHANNEL, TRADING_LOCK_UNLOCK_CHANNEL].sort());
  });

  it('answers the state to a trusted sender', async () => {
    const h = fakeHolder(() => ({ locked: false, saving: true }));
    const { call } = setup({ holder: () => h });
    expect(await call(GOOD)).toEqual({ locked: false, saving: true });
    expect(h.state).toHaveBeenCalledTimes(1);
  });

  it('answers null to an untrusted sender, without reading the holder', async () => {
    const holder = vi.fn(() => fakeHolder());
    const { call } = setup({ holder });
    expect(await call(BAD)).toBeNull();
    expect(holder).not.toHaveBeenCalled();
  });

  it('answers null while no holder is built', async () => {
    const { call } = setup({ holder: () => undefined });
    expect(await call(GOOD)).toBeNull();
  });

  it('answers null while no holder is built, and logs nothing: that is not a failure', async () => {
    const lines: string[] = [];
    const { call } = setup({ holder: () => undefined, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([]);
  });

  it('the state handler ignores the page\'s arguments, and never calls lock or unlock', async () => {
    const h = fakeHolder();
    const { call } = setup({ holder: () => h });
    expect(await call(GOOD, { locked: false }, 'unlock', true)).toEqual(STATE);
    expect(h.lock).not.toHaveBeenCalled();
    expect(h.unlock).not.toHaveBeenCalled();
  });

  it('a throw in the holder answers null and logs one fixed line, never the error\'s text', async () => {
    const lines: string[] = [];
    const h = fakeHolder(() => {
      throw new Error(SECRET);
    });
    const { call } = setup({ holder: () => h, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([`${TRADING_LOCK_STATE_CHANNEL} failed unexpectedly`]);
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

  describe('lock', () => {
    it('locks and answers true to a trusted sender, without asking whether the app is quitting', async () => {
      const h = fakeHolder();
      const quitting = vi.fn(() => true);
      const { lock } = setup({ holder: () => h, quitting });
      expect(await lock(GOOD, 'ignored')).toBe(true);
      expect(h.lock).toHaveBeenCalledTimes(1);
      expect(quitting).not.toHaveBeenCalled();
    });

    it('answers false to an untrusted sender, without reading the holder or locking', async () => {
      const h = fakeHolder();
      const holder = vi.fn(() => h);
      const { lock } = setup({ holder });
      expect(await lock(BAD)).toBe(false);
      expect(holder).not.toHaveBeenCalled();
      expect(h.lock).not.toHaveBeenCalled();
    });

    it('answers false while no holder is built, and logs nothing', async () => {
      const lines: string[] = [];
      const { lock } = setup({ holder: () => undefined, log: (l) => lines.push(l) });
      expect(await lock(GOOD)).toBe(false);
      expect(lines).toEqual([]);
    });

    it("a throw answers false and logs one fixed line, never the error's text; a throwing logger changes nothing", async () => {
      const lines: string[] = [];
      const h = fakeHolder();
      h.lock.mockImplementation(() => {
        throw new Error(SECRET);
      });
      const a = setup({ holder: () => h, log: (l) => lines.push(l) });
      expect(await a.lock(GOOD)).toBe(false);
      expect(lines).toEqual([`${TRADING_LOCK_LOCK_CHANNEL} failed unexpectedly`]);
      expect(lines.join()).not.toContain('secret');
      const b = setup({
        holder: () => h,
        log: () => {
          throw new Error('log failed');
        },
      });
      expect(await b.lock(GOOD)).toBe(false);
    });
  });

  describe('unlock', () => {
    it('unlocks and answers true when the holder saved the unlock; the audit is not told', async () => {
      const h = fakeHolder();
      const onUnlockRefused = vi.fn();
      const { unlock } = setup({ holder: () => h, onUnlockRefused });
      expect(await unlock(GOOD, 'ignored')).toBe(true);
      expect(h.unlock).toHaveBeenCalledTimes(1);
      expect(onUnlockRefused).not.toHaveBeenCalled();
    });

    it('answers false and tells the audit when the holder does not unlock (a failed save, or overtaken)', async () => {
      const h = fakeHolder();
      h.unlock.mockImplementation(async () => false);
      const onUnlockRefused = vi.fn();
      const { unlock } = setup({ holder: () => h, onUnlockRefused });
      expect(await unlock(GOOD)).toBe(false);
      expect(h.unlock).toHaveBeenCalledTimes(1);
      expect(onUnlockRefused).toHaveBeenCalledTimes(1);
    });

    it('answers false when the holder refuses and no audit hook is given, and when the hook throws', async () => {
      const h = fakeHolder();
      h.unlock.mockImplementation(async () => false);
      expect(await setup({ holder: () => h }).unlock(GOOD)).toBe(false);
      const throwing = setup({
        holder: () => h,
        onUnlockRefused: () => {
          throw new Error(SECRET);
        },
      });
      expect(await throwing.unlock(GOOD)).toBe(false);
    });

    it('answers false to an untrusted sender, without reading the holder or unlocking', async () => {
      const h = fakeHolder();
      const holder = vi.fn(() => h);
      const { unlock } = setup({ holder });
      expect(await unlock(BAD)).toBe(false);
      expect(holder).not.toHaveBeenCalled();
      expect(h.unlock).not.toHaveBeenCalled();
    });

    it('answers false while no holder is built', async () => {
      const { unlock } = setup({ holder: () => undefined });
      expect(await unlock(GOOD)).toBe(false);
    });

    it('answers false while the app is quitting, and never unlocks', async () => {
      const h = fakeHolder();
      const { unlock } = setup({ holder: () => h, quitting: () => true });
      expect(await unlock(GOOD)).toBe(false);
      expect(h.unlock).not.toHaveBeenCalled();
    });

    it("a throw answers false and logs one fixed line, never the error's text", async () => {
      const lines: string[] = [];
      const h = fakeHolder();
      h.unlock.mockImplementation(async () => {
        throw new Error(SECRET);
      });
      const { unlock } = setup({ holder: () => h, log: (l) => lines.push(l) });
      expect(await unlock(GOOD)).toBe(false);
      expect(lines).toEqual([`${TRADING_LOCK_UNLOCK_CHANNEL} failed unexpectedly`]);
      expect(lines.join()).not.toContain('secret');
    });

    it('a throw in the quitting check answers false and unlocks nothing', async () => {
      const h = fakeHolder();
      const { unlock } = setup({
        holder: () => h,
        quitting: () => {
          throw new Error(SECRET);
        },
      });
      expect(await unlock(GOOD)).toBe(false);
      expect(h.unlock).not.toHaveBeenCalled();
    });
  });
});
