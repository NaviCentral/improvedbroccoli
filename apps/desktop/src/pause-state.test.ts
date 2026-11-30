import { describe, expect, it, vi } from 'vitest';
import {
  createPauseState,
  PAUSE_BROADCAST_CHANNEL,
  PAUSE_STATE_CHANNEL,
  registerPauseHandlers,
  type PauseState,
} from './pause-state';

type Ev = { ok: boolean };
type Listener = (e: Ev, ...args: unknown[]) => unknown;

const GOOD: Ev = { ok: true };
const BAD: Ev = { ok: false };
const SECRET = 'C:\\Users\\someone\\secret-path';

describe('the pause state holder', () => {
  it('has the fixed channel names', () => {
    expect(PAUSE_STATE_CHANNEL).toBe('improvedbroccoli:pause:state');
    expect(PAUSE_BROADCAST_CHANNEL).toBe('improvedbroccoli:pause-state');
  });

  it('starts as unknown', () => {
    expect(createPauseState().status()).toBe('unknown');
  });

  it.each(['none', 'trading', 'exchange', 'unknown'] as const)('set(%s) keeps that word', (word) => {
    const p = createPauseState();
    p.set('exchange');
    p.set(word);
    expect(p.status()).toBe(word);
  });

  it.each([undefined, null, 'paused', 'NONE', '', 0, 1, true, {}, ['none'], { status: 'none' }])('takes %j as unknown', (bad) => {
    const p = createPauseState();
    p.set('trading');
    p.set(bad);
    expect(p.status()).toBe('unknown');
  });

  it('tells listeners only on a change', () => {
    const p = createPauseState();
    const seen: string[] = [];
    p.onChange((s) => seen.push(s));
    p.set('unknown'); // already unknown
    p.set('none');
    p.set('none');
    p.set('trading');
    p.set('garbage'); // becomes unknown: a change
    p.set(42); // unknown again: no change
    expect(seen).toEqual(['none', 'trading', 'unknown']);
  });

  it('reset goes back to unknown, tells listeners once, and is quiet when already unknown', () => {
    const p = createPauseState();
    const seen: string[] = [];
    p.onChange((s) => seen.push(s));
    p.reset();
    expect(seen).toEqual([]);
    p.set('exchange');
    p.reset();
    p.reset();
    expect(p.status()).toBe('unknown');
    expect(seen).toEqual(['exchange', 'unknown']);
  });

  it('tells every listener, and the status is already the new one when they are told', () => {
    const p = createPauseState();
    const a = vi.fn(() => expect(p.status()).toBe('trading'));
    const b = vi.fn();
    p.onChange(a);
    p.onChange(b);
    p.set('trading');
    expect(a).toHaveBeenCalledWith('trading');
    expect(b).toHaveBeenCalledWith('trading');
  });

  it('a listener that throws harms nothing: the others are told, the status holds, one fixed line is logged', () => {
    const lines: string[] = [];
    const p = createPauseState({ log: (l) => lines.push(l) });
    const after = vi.fn();
    p.onChange(() => {
      throw new Error(SECRET);
    });
    p.onChange(after);
    expect(() => p.set('exchange')).not.toThrow();
    expect(p.status()).toBe('exchange');
    expect(after).toHaveBeenCalledWith('exchange');
    expect(lines).toEqual(['a pause status listener failed']);
    expect(lines.join()).not.toContain('secret');
  });

  it('a logger that throws harms nothing either', () => {
    const p = createPauseState({
      log: () => {
        throw new Error('log failed');
      },
    });
    const after = vi.fn();
    p.onChange(() => {
      throw new Error(SECRET);
    });
    p.onChange(after);
    expect(() => p.set('none')).not.toThrow();
    expect(after).toHaveBeenCalledWith('none');
  });

  it('stops telling a listener that unsubscribed, and unsubscribing twice is harmless', () => {
    const p = createPauseState();
    const a = vi.fn();
    const b = vi.fn();
    const stopA = p.onChange(a);
    p.onChange(b);
    p.set('none');
    stopA();
    stopA();
    p.set('trading');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('a listener that unsubscribes while being told does not skip the others', () => {
    const p = createPauseState();
    const b = vi.fn();
    const stopA = p.onChange(() => stopA());
    p.onChange(b);
    p.set('none');
    expect(b).toHaveBeenCalledTimes(1);
  });
});

function setup(o: { pause?: () => PauseState | undefined; log?: (l: string) => void; isTrusted?: (e: Ev) => boolean } = {}) {
  const handlers = new Map<string, Listener>();
  registerPauseHandlers<Ev>({
    handle: (channel, listener) => void handlers.set(channel, listener),
    isTrusted: o.isTrusted ?? ((e) => e.ok),
    pause: o.pause ?? (() => undefined),
    log: o.log,
  });
  return { handlers, call: (e: Ev, ...args: unknown[]) => handlers.get(PAUSE_STATE_CHANNEL)!(e, ...args) };
}

describe('the pause IPC', () => {
  it('registers one handler only: the page cannot set the status', () => {
    const { handlers } = setup({ pause: () => createPauseState() });
    expect([...handlers.keys()]).toEqual([PAUSE_STATE_CHANNEL]);
  });

  it('answers the status to a trusted sender, as it changes', async () => {
    const p = createPauseState();
    const { call } = setup({ pause: () => p });
    expect(await call(GOOD)).toBe('unknown');
    p.set('trading');
    expect(await call(GOOD)).toBe('trading');
    p.set('exchange');
    expect(await call(GOOD)).toBe('exchange');
    p.reset();
    expect(await call(GOOD)).toBe('unknown');
  });

  it('answers null to an untrusted sender, without reading the state', async () => {
    const pause = vi.fn(() => createPauseState());
    const { call } = setup({ pause });
    expect(await call(BAD)).toBeNull();
    expect(pause).not.toHaveBeenCalled();
  });

  it('answers null while no state is built, and logs nothing: that is not a failure', async () => {
    const lines: string[] = [];
    const { call } = setup({ pause: () => undefined, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([]);
  });

  it("ignores the page's arguments", async () => {
    const p = createPauseState();
    p.set('none');
    const { call } = setup({ pause: () => p });
    expect(await call(GOOD, 'exchange', { status: 'trading' }, true)).toBe('none');
    expect(p.status()).toBe('none');
  });

  it("a throw answers null and logs one fixed line, never the error's text", async () => {
    const lines: string[] = [];
    const p: PauseState = {
      status: () => {
        throw new Error(SECRET);
      },
      set: () => undefined,
      reset: () => undefined,
      onChange: () => () => undefined,
    };
    const { call } = setup({ pause: () => p, log: (l) => lines.push(l) });
    expect(await call(GOOD)).toBeNull();
    expect(lines).toEqual([`${PAUSE_STATE_CHANNEL} failed unexpectedly`]);
    expect(lines.join()).not.toContain('secret');
  });

  it('a throw in the sender check or in the state getter answers null', async () => {
    const a = setup({
      isTrusted: () => {
        throw new Error(SECRET);
      },
      pause: () => createPauseState(),
    });
    expect(await a.call(GOOD)).toBeNull();
    const b = setup({
      pause: () => {
        throw new Error(SECRET);
      },
    });
    expect(await b.call(GOOD)).toBeNull();
  });

  it('a logger that throws does not change the answer, and a missing logger is fine', async () => {
    const boom = (): never => {
      throw new Error(SECRET);
    };
    const p: PauseState = { status: boom, set: () => undefined, reset: () => undefined, onChange: () => () => undefined };
    const a = setup({
      pause: () => p,
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(await a.call(GOOD)).toBeNull();
    const b = setup({ pause: () => p });
    expect(await b.call(GOOD)).toBeNull();
  });
});
