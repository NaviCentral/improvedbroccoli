import { describe, expect, it, vi } from 'vitest';
import { HOTKEY_RETRY_MS, KILL_SWITCH_ACCELERATOR, KILL_SWITCH_HOTKEY_LABEL, PRESS_JOIN_MS, registerKillSwitchHotkey, type HotkeyStatus } from './hotkey';

const REGISTERED_LINE = 'kill switch hotkey registered (Ctrl+Alt+Shift+K)';
const UNAVAILABLE_LINE = 'kill switch hotkey unavailable: another program holds Ctrl+Alt+Shift+K; the tray and the button still work';

/** Timers the test runs by hand. */
function fakeTimers() {
  let next = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    setTimer: vi.fn((fn: () => void, ms: number): unknown => {
      const id = next++;
      pending.set(id, { fn, ms });
      return id;
    }),
    clearTimer: vi.fn((t: unknown): void => void pending.delete(t as number)),
    pending,
    /** Runs the oldest pending timer. */
    fire(): number {
      const [id, t] = [...pending.entries()][0] as [number, { fn: () => void; ms: number }];
      pending.delete(id);
      t.fn();
      return t.ms;
    },
  };
}

/** A stand-in for Electron's globalShortcut: `held` is whether another program holds the key. */
function fakeShortcut(over: { held?: boolean; throws?: boolean; isRegistered?: boolean } = {}) {
  const s = {
    held: over.held ?? false,
    throws: over.throws ?? false,
    isRegisteredAnswer: over.isRegistered,
    registered: false,
    callback: undefined as (() => void) | undefined,
    register: vi.fn((acc: string, cb: () => void): boolean => {
      void acc;
      if (s.throws) throw new Error('register failed');
      if (s.held) return false;
      s.registered = true;
      s.callback = cb;
      return true;
    }),
    unregister: vi.fn((acc: string): void => {
      void acc;
      s.registered = false;
    }),
    isRegistered: vi.fn((acc: string): boolean => {
      void acc;
      return s.isRegisteredAnswer ?? s.registered;
    }),
  };
  return s;
}

function make(shortcut = fakeShortcut(), over: { onPress?: () => void; log?: (l: string) => void } = {}) {
  const timers = fakeTimers();
  /** The clock the test moves by hand, in ms. */
  const clock = { t: 1_000_000 };
  const lines: string[] = [];
  const onPress = vi.fn(over.onPress ?? (() => undefined));
  const hotkey = registerKillSwitchHotkey({
    register: shortcut.register,
    unregister: shortcut.unregister,
    isRegistered: shortcut.isRegistered,
    onPress,
    log: over.log ?? ((l) => void lines.push(l)),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => clock.t,
  });
  return { hotkey, shortcut, timers, lines, onPress, clock };
}

describe('the names', () => {
  it('the accelerator and the label are the documented key', () => {
    expect(KILL_SWITCH_ACCELERATOR).toBe('Control+Alt+Shift+K');
    expect(KILL_SWITCH_HOTKEY_LABEL).toBe('Ctrl+Alt+Shift+K');
    expect(HOTKEY_RETRY_MS).toBe(60_000);
    expect(PRESS_JOIN_MS).toBe(1000);
  });
});

describe('registration', () => {
  it('registers at once, with the accelerator, and is registered', () => {
    const { hotkey, shortcut, lines, timers } = make();
    expect(shortcut.register).toHaveBeenCalledTimes(1);
    expect(shortcut.register.mock.calls[0]?.[0]).toBe('Control+Alt+Shift+K');
    expect(hotkey.status()).toBe('registered');
    expect(lines).toEqual([REGISTERED_LINE]);
    expect(timers.setTimer).not.toHaveBeenCalled();
  });

  it('checks isRegistered as a second check, with the accelerator', () => {
    const { shortcut } = make();
    expect(shortcut.isRegistered).toHaveBeenCalledWith('Control+Alt+Shift+K');
  });

  it('a refusal (false) is unavailable and logs the fixed phrase', () => {
    const { hotkey, lines } = make(fakeShortcut({ held: true }));
    expect(hotkey.status()).toBe('unavailable');
    expect(lines).toEqual([UNAVAILABLE_LINE]);
  });

  it('a throw from register is unavailable and never escapes; the error text is not logged', () => {
    const { hotkey, lines } = make(fakeShortcut({ throws: true }));
    expect(hotkey.status()).toBe('unavailable');
    expect(lines).toEqual([UNAVAILABLE_LINE]);
    expect(lines.join('\n')).not.toContain('register failed');
  });

  it('a true answer with isRegistered false is unavailable', () => {
    const { hotkey, lines } = make(fakeShortcut({ isRegistered: false }));
    expect(hotkey.status()).toBe('unavailable');
    expect(lines).toEqual([UNAVAILABLE_LINE]);
  });

  it('a key held from an earlier try is not registered again: the retry asks isRegistered and becomes registered', () => {
    const sc = fakeShortcut({ isRegistered: false });
    const { hotkey, timers, lines } = make(sc);
    const seen: HotkeyStatus[] = [];
    hotkey.onStatus((s) => seen.push(s));
    expect(hotkey.status()).toBe('unavailable');
    expect(sc.register).toHaveBeenCalledTimes(1);
    sc.isRegisteredAnswer = true;
    timers.fire();
    expect(sc.register).toHaveBeenCalledTimes(1);
    expect(hotkey.status()).toBe('registered');
    expect(seen).toEqual(['registered']);
    expect(lines).toEqual([UNAVAILABLE_LINE, REGISTERED_LINE]);
    expect(timers.pending.size).toBe(0);
    hotkey.dispose();
    expect(sc.unregister).toHaveBeenCalledTimes(1);
  });

  it('a key held from an earlier try that isRegistered still denies is registered again', () => {
    const sc = fakeShortcut({ isRegistered: false });
    const { timers } = make(sc);
    timers.fire();
    timers.fire();
    expect(sc.register).toHaveBeenCalledTimes(3);
  });

  it('a throw from isRegistered on a held key is unavailable and retried', () => {
    const sc = fakeShortcut({ isRegistered: false });
    const { hotkey, timers } = make(sc);
    sc.isRegistered.mockImplementation(() => {
      throw new Error('boom');
    });
    timers.fire();
    expect(hotkey.status()).toBe('unavailable');
    expect(timers.pending.size).toBe(1);
  });

  it('a throw from isRegistered is unavailable', () => {
    const sc = fakeShortcut();
    sc.isRegistered.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(make(sc).hotkey.status()).toBe('unavailable');
  });

  it('a logger that throws changes nothing', () => {
    const { hotkey } = make(fakeShortcut(), {
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(hotkey.status()).toBe('registered');
  });
});

describe('the retry', () => {
  it('while unavailable it tries again after 60 s with the injected timer', () => {
    const { shortcut, timers } = make(fakeShortcut({ held: true }));
    expect(timers.setTimer).toHaveBeenCalledTimes(1);
    expect(timers.setTimer.mock.calls[0]?.[1]).toBe(60_000);
    expect(shortcut.register).toHaveBeenCalledTimes(1);
    expect(timers.fire()).toBe(60_000);
    expect(shortcut.register).toHaveBeenCalledTimes(2);
  });

  it('it goes on trying every 60 s while the key is held, and logs the phrase once', () => {
    const { hotkey, timers, shortcut, lines } = make(fakeShortcut({ held: true }));
    for (let i = 0; i < 3; i++) expect(timers.fire()).toBe(60_000);
    expect(shortcut.register).toHaveBeenCalledTimes(4);
    expect(timers.pending.size).toBe(1);
    expect(hotkey.status()).toBe('unavailable');
    expect(lines).toEqual([UNAVAILABLE_LINE]);
  });

  it('a success becomes registered, logs it, calls the listeners and stops the retries', () => {
    const { hotkey, timers, shortcut, lines } = make(fakeShortcut({ held: true }));
    const seen: HotkeyStatus[] = [];
    hotkey.onStatus((s) => seen.push(s));
    shortcut.held = false;
    timers.fire();
    expect(hotkey.status()).toBe('registered');
    expect(seen).toEqual(['registered']);
    expect(lines).toEqual([UNAVAILABLE_LINE, REGISTERED_LINE]);
    expect(timers.pending.size).toBe(0);
  });

  it('a throwing register is retried too', () => {
    const sc = fakeShortcut({ throws: true });
    const { hotkey, timers } = make(sc);
    sc.throws = false;
    timers.fire();
    expect(hotkey.status()).toBe('registered');
  });

  it('listeners are not called when a retry changes nothing', () => {
    const { hotkey, timers } = make(fakeShortcut({ held: true }));
    const listener = vi.fn();
    hotkey.onStatus(listener);
    timers.fire();
    expect(listener).not.toHaveBeenCalled();
  });

  it('a throwing listener harms nothing: the others are called and one fixed phrase is logged', () => {
    const { hotkey, timers, shortcut, lines } = make(fakeShortcut({ held: true }));
    const good = vi.fn();
    hotkey.onStatus(() => {
      throw new Error('listener boom');
    });
    hotkey.onStatus(good);
    shortcut.held = false;
    timers.fire();
    expect(good).toHaveBeenCalledWith('registered');
    expect(lines).toContain('a kill switch hotkey listener failed');
    expect(lines.join('\n')).not.toContain('listener boom');
  });

  it('the way to stop listening works', () => {
    const { hotkey, timers, shortcut } = make(fakeShortcut({ held: true }));
    const listener = vi.fn();
    const stop = hotkey.onStatus(listener);
    stop();
    shortcut.held = false;
    timers.fire();
    expect(listener).not.toHaveBeenCalled();
  });

  it('a timer that cannot be set leaves it unavailable, without a throw', () => {
    const sc = fakeShortcut({ held: true });
    const hotkey = registerKillSwitchHotkey({
      register: sc.register,
      unregister: sc.unregister,
      isRegistered: sc.isRegistered,
      onPress: () => undefined,
      log: () => undefined,
      setTimer: () => {
        throw new Error('no timer');
      },
    });
    expect(hotkey.status()).toBe('unavailable');
  });
});

describe('the press', () => {
  it('the registered callback calls onPress once per press', () => {
    const { shortcut, onPress, clock } = make();
    shortcut.callback?.();
    expect(onPress).toHaveBeenCalledTimes(1);
    clock.t += 1000;
    shortcut.callback?.();
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('the first press always goes through, even at time zero', () => {
    const { shortcut, onPress, clock } = make();
    clock.t = 0;
    shortcut.callback?.();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('a held key is one press however long it is held: each repeat restarts the window', () => {
    const { shortcut, onPress, clock } = make();
    shortcut.callback?.();
    clock.t += 600; // Windows' delay before a held key repeats
    shortcut.callback?.();
    for (let i = 0; i < 300; i += 1) {
      clock.t += 33; // about 30 repeats a second, for ten seconds
      shortcut.callback?.();
    }
    expect(onPress).toHaveBeenCalledTimes(1);
    clock.t += 1000; // let go for a second, then pressed again
    shortcut.callback?.();
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('a press 1000 ms or more after the last key event goes through, and 999 ms does not', () => {
    const a = make();
    a.shortcut.callback?.();
    a.clock.t += 999;
    a.shortcut.callback?.();
    expect(a.onPress).toHaveBeenCalledTimes(1);
    const b = make();
    b.shortcut.callback?.();
    b.clock.t += 1000;
    b.shortcut.callback?.();
    expect(b.onPress).toHaveBeenCalledTimes(2);
    b.clock.t += 5000;
    b.shortcut.callback?.();
    expect(b.onPress).toHaveBeenCalledTimes(3);
  });

  it('the window runs from the last key event, a dropped one included', () => {
    const { shortcut, onPress, clock } = make();
    shortcut.callback?.(); // goes through at 0
    clock.t += 800;
    shortcut.callback?.(); // dropped, and it restarts the window
    clock.t += 800;
    shortcut.callback?.(); // 1600 after the one that went through, but 800 after the dropped one: dropped
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('a clock that steps back never drops a press', () => {
    const { shortcut, onPress, clock } = make();
    shortcut.callback?.();
    clock.t -= 5000;
    shortcut.callback?.();
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('a clock that throws never drops a press and never escapes', () => {
    const sc = fakeShortcut();
    const onPress = vi.fn();
    registerKillSwitchHotkey({
      register: sc.register,
      unregister: sc.unregister,
      isRegistered: sc.isRegistered,
      onPress,
      log: () => undefined,
      now: () => {
        throw new Error('no clock');
      },
    });
    expect(() => {
      sc.callback?.();
      sc.callback?.();
    }).not.toThrow();
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('without an injected clock the default is the real one', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(5_000);
      const sc = fakeShortcut();
      const onPress = vi.fn();
      registerKillSwitchHotkey({
        register: sc.register,
        unregister: sc.unregister,
        isRegistered: sc.isRegistered,
        onPress,
        log: () => undefined,
      });
      sc.callback?.();
      sc.callback?.();
      expect(onPress).toHaveBeenCalledTimes(1);
      vi.setSystemTime(6_000);
      sc.callback?.();
      expect(onPress).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a throwing onPress is caught and logs a fixed phrase, never the error text', () => {
    const { shortcut, lines } = make(fakeShortcut(), {
      onPress: () => {
        throw new Error('press boom');
      },
    });
    expect(() => shortcut.callback?.()).not.toThrow();
    expect(lines).toContain('the kill switch hotkey press failed');
    expect(lines.join('\n')).not.toContain('press boom');
  });

  it('a press after a retry registered it also reaches onPress', () => {
    const { shortcut, timers, onPress } = make(fakeShortcut({ held: true }));
    shortcut.held = false;
    timers.fire();
    shortcut.callback?.();
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('dispose', () => {
  it('unregisters the key when registered', () => {
    const { hotkey, shortcut } = make();
    hotkey.dispose();
    expect(shortcut.unregister).toHaveBeenCalledTimes(1);
    expect(shortcut.unregister).toHaveBeenCalledWith('Control+Alt+Shift+K');
  });

  it('does not unregister a key it never held', () => {
    const { hotkey, shortcut } = make(fakeShortcut({ held: true }));
    hotkey.dispose();
    expect(shortcut.unregister).not.toHaveBeenCalled();
  });

  it('stops the retry: the timer is cleared and a late one does nothing', () => {
    const { hotkey, shortcut, timers } = make(fakeShortcut({ held: true }));
    const late = [...timers.pending.values()][0]?.fn as () => void;
    hotkey.dispose();
    expect(timers.clearTimer).toHaveBeenCalledTimes(1);
    expect(timers.pending.size).toBe(0);
    shortcut.held = false;
    late();
    expect(shortcut.register).toHaveBeenCalledTimes(1);
    expect(timers.setTimer).toHaveBeenCalledTimes(1);
  });

  it('is idempotent', () => {
    const { hotkey, shortcut, timers } = make();
    hotkey.dispose();
    hotkey.dispose();
    expect(shortcut.unregister).toHaveBeenCalledTimes(1);
    expect(timers.clearTimer).not.toHaveBeenCalled();
  });

  it('never throws: not from unregister, not from clearTimer', () => {
    const sc = fakeShortcut();
    sc.unregister.mockImplementation(() => {
      throw new Error('unregister failed');
    });
    expect(() => make(sc).hotkey.dispose()).not.toThrow();
    const held = fakeShortcut({ held: true });
    const hotkey = registerKillSwitchHotkey({
      register: held.register,
      unregister: held.unregister,
      isRegistered: held.isRegistered,
      onPress: () => undefined,
      log: () => undefined,
      setTimer: () => 1,
      clearTimer: () => {
        throw new Error('clear failed');
      },
    });
    expect(() => hotkey.dispose()).not.toThrow();
  });

  it('a key that was registered but failed the second check is still unregistered', () => {
    const { hotkey, shortcut } = make(fakeShortcut({ isRegistered: false }));
    hotkey.dispose();
    expect(shortcut.unregister).toHaveBeenCalledTimes(1);
  });

  it('listeners hear nothing after it', () => {
    const { hotkey, shortcut, timers } = make(fakeShortcut({ held: true }));
    const listener = vi.fn();
    hotkey.onStatus(listener);
    const late = [...timers.pending.values()][0]?.fn as () => void;
    hotkey.dispose();
    shortcut.held = false;
    expect(timers.pending.size).toBe(0);
    late(); // a timer that was already due when the app quit
    expect(listener).not.toHaveBeenCalled();
    expect(shortcut.register).toHaveBeenCalledTimes(1);
    expect(hotkey.status()).toBe('unavailable');
  });
});

describe('the real timers', () => {
  it('without injected timers it still registers and disposes', () => {
    vi.useFakeTimers();
    try {
      const sc = fakeShortcut({ held: true });
      const hotkey = registerKillSwitchHotkey({
        register: sc.register,
        unregister: sc.unregister,
        isRegistered: sc.isRegistered,
        onPress: () => undefined,
        log: () => undefined,
      });
      vi.advanceTimersByTime(60_000);
      expect(sc.register).toHaveBeenCalledTimes(2);
      sc.held = false;
      vi.advanceTimersByTime(60_000);
      expect(hotkey.status()).toBe('registered');
      hotkey.dispose();
      expect(sc.unregister).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
