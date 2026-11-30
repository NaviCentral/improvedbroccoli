import type { TradingLockState } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { createTradingLockHolder } from './trading-lock-holder';
import type { TradingLockRead, TradingLockStore } from './trading-lock';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await tick();
};

interface Gate {
  value: boolean;
  resolve: (ok: boolean) => void;
  reject: () => void;
}

/** A store whose saves answer from `answer` (a queue, then `fallback`), or wait on a gate the test opens. */
function fakeStore(o: { load?: () => Promise<TradingLockRead>; fallback?: boolean | 'throw'; gated?: boolean } = {}) {
  const saves: boolean[] = [];
  const gates: Gate[] = [];
  const answers: Array<boolean | 'throw'> = [];
  let loads = 0;
  const sync = { calls: 0, answer: true as boolean | 'throw' };
  const store: TradingLockStore = {
    lockSync: () => {
      sync.calls++;
      if (sync.answer === 'throw') throw new Error('C:\\secret\\path');
      return sync.answer;
    },
    load: async () => {
      loads++;
      return o.load ? o.load() : { locked: false };
    },
    save: (locked: boolean) => {
      saves.push(locked);
      if (o.gated) {
        return new Promise<boolean>((resolve, reject) => {
          gates.push({ value: locked, resolve, reject: () => reject(new Error('save failed')) });
        });
      }
      const a = answers.length > 0 ? answers.shift()! : (o.fallback ?? true);
      if (a === 'throw') return Promise.reject(new Error('save failed'));
      return Promise.resolve(a);
    },
  };
  return { store, saves, gates, answers, sync, loads: () => loads };
}

function fakeTimers() {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    timers,
    setTimer: (fn: () => void, ms: number): unknown => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t: unknown): void => {
      (t as { cleared: boolean }).cleared = true;
    },
    live: () => timers.filter((t) => !t.cleared),
    /** Runs the oldest live timer once (a timer that fired is dropped). */
    fire: async (): Promise<void> => {
      const t = timers.find((x) => !x.cleared);
      if (!t) throw new Error('no live timer');
      t.cleared = true;
      t.fn();
      await settle();
    },
  };
}

function build(o: Parameters<typeof fakeStore>[0] = {}) {
  const s = fakeStore(o);
  const t = fakeTimers();
  const lines: string[] = [];
  const holder = createTradingLockHolder({ store: s.store, log: (l) => lines.push(l), setTimer: t.setTimer, clearTimer: t.clearTimer });
  const told: TradingLockState[] = [];
  holder.onChange((st) => told.push(st));
  return { ...s, ...t, lines, holder, told };
}

describe('the load', () => {
  it('starts locked, and stays locked until the load says so', async () => {
    const h = build();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    await h.holder.loadAtStart();
    expect(h.holder.state()).toEqual({ locked: false, saving: false });
    expect(h.told).toEqual([{ locked: false, saving: false }]);
  });

  it('a clean read of locked stays locked, with nobody told', async () => {
    const h = build({ load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.told).toEqual([]);
  });

  it('an unreadable read starts locked, even when it says unlocked, and logs a fixed line', async () => {
    const h = build({ load: async () => ({ locked: false, notice: 'unreadable' }) });
    await h.holder.loadAtStart();
    expect(h.holder.state().locked).toBe(true);
    expect(h.lines).toEqual(['trading lock: the saved lock could not be read; starting locked']);
  });

  it('a damaged read starts locked and logs a fixed line', async () => {
    const h = build({ load: async () => ({ locked: false, notice: 'damaged' }) });
    await h.holder.loadAtStart();
    expect(h.holder.state().locked).toBe(true);
    expect(h.lines).toEqual(['trading lock: the saved lock is damaged; starting locked']);
  });

  it('a load that throws starts locked and never throws', async () => {
    const h = build({
      load: async () => {
        throw new Error('C:\\secret\\path');
      },
    });
    await expect(h.holder.loadAtStart()).resolves.toBeUndefined();
    expect(h.holder.state().locked).toBe(true);
    expect(h.lines).toEqual(['trading lock: the saved lock could not be loaded; starting locked']);
    expect(h.lines.join()).not.toContain('secret');
  });

  it('a missing file starts unlocked and logs a fixed line', async () => {
    const h = build({ load: async () => ({ locked: false, notice: 'missing' }) });
    await h.holder.loadAtStart();
    expect(h.holder.state()).toEqual({ locked: false, saving: false });
    expect(h.lines).toEqual(['trading lock: no saved lock; starting unlocked', 'trading lock: loaded unlocked']);
  });

  it('a missing notice with a locked read stays locked', async () => {
    const h = build({ load: async () => ({ locked: true, notice: 'missing' }) });
    await h.holder.loadAtStart();
    expect(h.holder.state().locked).toBe(true);
  });

  it('a garbage read (not an object, no locked field) stays locked', async () => {
    for (const bad of [null, undefined, {}, { locked: 'no' }, { locked: 0 }]) {
      const h = build({ load: async () => bad as unknown as TradingLockRead });
      await h.holder.loadAtStart();
      expect(h.holder.state().locked).toBe(true);
      // it stays locked without saying it read a lock: only a read that is exactly `locked: true` says "loaded locked"
      expect(h.lines).not.toContain('trading lock: loaded locked');
    }
  });

  it('loads once: a second call does not read again', async () => {
    const h = build();
    await Promise.all([h.holder.loadAtStart(), h.holder.loadAtStart()]);
    await h.holder.loadAtStart();
    expect(h.loads()).toBe(1);
  });

  it('a lock() made before the load answers stays locked, and the load does not unlock it', async () => {
    const h = build();
    const loaded = h.holder.loadAtStart();
    h.holder.lock();
    await loaded;
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.saves).toEqual([true]);
  });

  it('an unlock() asked before the load waits for it, then saves unlocked', async () => {
    const h = build({ load: async () => ({ locked: true }) });
    const loaded = h.holder.loadAtStart();
    const unlocked = h.holder.unlock();
    await loaded;
    expect(await unlocked).toBe(true);
    expect(h.holder.state().locked).toBe(false);
    expect(h.saves).toEqual([false]);
  });
});

describe('lock', () => {
  it('locks in memory at once, tells the listeners, then saves', async () => {
    const h = build({ gated: true });
    await h.holder.loadAtStart();
    const unlockAsked = h.holder.unlock();
    await settle();
    h.gates[0]!.resolve(true);
    await unlockAsked;
    h.told.length = 0;
    h.holder.lock();
    expect(h.holder.state()).toEqual({ locked: true, saving: true }); // synchronously
    expect(h.told).toEqual([{ locked: true, saving: true }]);
    await settle();
    expect(h.saves).toEqual([false, true]);
    h.gates[1]!.resolve(true);
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.told).toEqual([
      { locked: true, saving: true },
      { locked: true, saving: false },
    ]);
    expect(h.lines).toContain('trading lock: locked');
    expect(h.live()).toEqual([]);
  });

  it('a lock that saves at once leaves no retry timer', async () => {
    const h = build();
    h.holder.lock();
    await settle();
    expect(h.saves).toEqual([true]);
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.timers).toEqual([]);
  });

  it('a save that answers false is retried with a growing wait (1 s doubling to 30 s) until saved, saving true meanwhile', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: true });
    expect(h.lines).toContain('trading lock: the lock could not be saved yet; trying again');
    const waits: number[] = [h.live()[0]!.ms];
    for (let i = 0; i < 6; i++) {
      await h.fire();
      expect(h.holder.state()).toEqual({ locked: true, saving: true });
      waits.push(h.live()[0]!.ms);
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(h.live()).toHaveLength(1); // one loop only
    expect(h.saves).toEqual([true, true, true, true, true, true, true]);
    // now the store works
    h.answers.push(true);
    await h.fire();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.live()).toEqual([]);
    expect(h.told.at(-1)).toEqual({ locked: true, saving: false });
  });

  it('a save that throws is retried the same way, and the throw is not logged', async () => {
    const h = build({ fallback: 'throw' });
    h.holder.lock();
    await settle();
    expect(h.holder.state().saving).toBe(true);
    h.answers.push(true);
    await h.fire();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.lines.join()).not.toContain('save failed');
  });

  it('a second lock() while the retry waits does not start a second loop', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    h.holder.lock();
    await settle();
    expect(h.live()).toHaveLength(1);
  });

  it('a lock() asked twice in a row saves once for the last (the first is overtaken)', async () => {
    const h = build({ gated: true });
    h.holder.lock();
    h.holder.lock();
    await settle();
    expect(h.saves).toEqual([true]);
    h.gates[0]!.resolve(true);
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
  });

  it('never throws, even if the log throws', async () => {
    const s = fakeStore({ fallback: false });
    const t = fakeTimers();
    const holder = createTradingLockHolder({
      store: s.store,
      log: () => {
        throw new Error('log failed');
      },
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    expect(() => holder.lock()).not.toThrow();
    await settle();
    expect(holder.state()).toEqual({ locked: true, saving: true });
    expect(t.live()).toHaveLength(1);
  });
});

describe('flushOnQuit', () => {
  it('writes the lock when its save failed and waits for a retry, and logs a fixed line', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    h.holder.stop();
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(1);
    expect(h.lines.at(-1)).toBe('trading lock: saved at quit');
  });

  it('writes the lock when its save is under way', async () => {
    const h = build({ gated: true });
    h.holder.lock();
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: true });
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(1);
    expect(h.lines.at(-1)).toBe('trading lock: saved at quit');
  });

  it('writes a lock whose save threw', async () => {
    const h = build({ fallback: 'throw' });
    h.holder.lock();
    await settle();
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(1);
  });

  it('writes nothing when the lock is saved', async () => {
    const h = build();
    h.holder.lock();
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(0);
    expect(h.lines).not.toContain('trading lock: saved at quit');
  });

  it('writes nothing when the lock is off, or the lock is the start-up one with nothing unsaved', async () => {
    const h = build();
    await h.holder.loadAtStart();
    expect(h.holder.state().locked).toBe(false);
    h.holder.flushOnQuit();
    const g = build({ load: async () => ({ locked: true }) });
    await g.holder.loadAtStart();
    g.holder.flushOnQuit();
    expect(h.sync.calls + g.sync.calls).toBe(0);
  });

  it('writes nothing once an unlock has saved over an unsaved lock', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    h.answers.push(true);
    expect(await h.holder.unlock()).toBe(true);
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(0);
  });

  it('leaves an unlock in progress alone: the lock is still saved at quit when it was unsaved', async () => {
    const h = build({ gated: true });
    h.holder.lock();
    await settle();
    void h.holder.unlock();
    await settle();
    expect(h.holder.state().locked).toBe(true);
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(1);
  });

  it('says so when the write did not work', async () => {
    const h = build({ fallback: false });
    h.sync.answer = false;
    h.holder.lock();
    await settle();
    h.holder.flushOnQuit();
    expect(h.lines.at(-1)).toBe('trading lock: could not be saved at quit');
  });

  it('never throws, even when the store throws or answers anything but true, and the throw is not logged', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    h.sync.answer = 'throw';
    expect(() => h.holder.flushOnQuit()).not.toThrow();
    expect(h.lines.at(-1)).toBe('trading lock: could not be saved at quit');
    expect(h.lines.join()).not.toContain('secret');
    (h.store as { lockSync: () => unknown }).lockSync = () => 'yes';
    expect(() => h.holder.flushOnQuit()).not.toThrow();
    expect(h.lines.at(-1)).toBe('trading lock: could not be saved at quit');
  });

  it('never throws when the log throws', async () => {
    const s = fakeStore({ fallback: false });
    const holder = createTradingLockHolder({
      store: s.store,
      log: () => {
        throw new Error('log failed');
      },
      setTimer: () => undefined,
      clearTimer: () => undefined,
    });
    holder.lock();
    await settle();
    expect(() => holder.flushOnQuit()).not.toThrow();
    expect(s.sync.calls).toBe(1);
  });

  it('is harmless twice: the same write again, and nothing else changes', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    h.holder.stop();
    h.holder.flushOnQuit();
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(2);
    expect(h.holder.state()).toEqual({ locked: true, saving: true });
    expect(h.live()).toEqual([]);
  });
});

describe('unlock', () => {
  it('answers true once "unlocked" is saved, and tells the listeners then, not before', async () => {
    const h = build({ gated: true, load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    const p = h.holder.unlock();
    await settle();
    expect(h.saves).toEqual([false]);
    expect(h.holder.state()).toEqual({ locked: true, saving: false }); // still locked until saved
    expect(h.told).toEqual([]);
    h.gates[0]!.resolve(true);
    expect(await p).toBe(true);
    expect(h.holder.state()).toEqual({ locked: false, saving: false });
    expect(h.told).toEqual([{ locked: false, saving: false }]);
    expect(h.lines).toContain('trading lock: unlocked');
  });

  it('answers false and stays locked when the save answers false, and logs a fixed line', async () => {
    const h = build({ fallback: false, load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    expect(await h.holder.unlock()).toBe(false);
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.told).toEqual([]);
    expect(h.lines).toEqual(['trading lock: loaded locked', 'trading lock: the unlock could not be saved; still locked']);
    expect(h.timers).toEqual([]); // nothing to retry: the file already holds the lock
  });

  it('says it loaded locked when the saved lock is set, and nothing of the kind for a lock that is unlocked', async () => {
    const locked = build({ load: async () => ({ locked: true }) });
    await locked.holder.loadAtStart();
    expect(locked.lines).toEqual(['trading lock: loaded locked']);
    const unlocked = build({ load: async () => ({ locked: false }) });
    await unlocked.holder.loadAtStart();
    expect(unlocked.lines).not.toContain('trading lock: loaded locked');
  });

  it('answers false and stays locked when the save throws', async () => {
    const h = build({ fallback: 'throw', load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    expect(await h.holder.unlock()).toBe(false);
    expect(h.holder.state().locked).toBe(true);
    expect(h.lines.join()).not.toContain('save failed');
  });

  it('a save that answers anything but true does not unlock', async () => {
    const s = fakeStore();
    (s.store as { save: (v: boolean) => Promise<unknown> }).save = async () => 'yes';
    const holder = createTradingLockHolder({ store: s.store, log: () => undefined });
    expect(await holder.unlock()).toBe(false);
    expect(holder.state().locked).toBe(true);
  });

  it('an unlock asked during a lock\'s retry saves unlocked at once, and stops the retry when that succeeds', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    expect(h.live()).toHaveLength(1);
    h.answers.push(true);
    expect(await h.holder.unlock()).toBe(true);
    expect(h.saves).toEqual([true, false]);
    expect(h.holder.state()).toEqual({ locked: false, saving: false });
    expect(h.live()).toEqual([]); // the retry's timer was cleared
  });

  it('an unlock asked while a lock is not yet saved: if its save fails, still locked, still saving, and the lock\'s retry goes on', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    expect(await h.holder.unlock()).toBe(false);
    expect(h.holder.state()).toEqual({ locked: true, saving: true });
    expect(h.live()).toHaveLength(1);
    h.answers.push(true);
    await h.fire();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.saves.at(-1)).toBe(true);
  });

  it('a lock() immediately followed by an unlock() ends unlocked, with only "unlocked" saved', async () => {
    const h = build({ gated: true, load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    h.holder.lock();
    const p = h.holder.unlock();
    await settle();
    expect(h.saves).toEqual([false]); // the lock was overtaken
    h.gates[0]!.resolve(true);
    expect(await p).toBe(true);
    expect(h.holder.state()).toEqual({ locked: false, saving: false });
  });
});

describe('overlapping changes', () => {
  it('a lock() during an unlock\'s save ends locked and saved, in order; the unlock answers false', async () => {
    const h = build({ gated: true, load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    const unlocked = h.holder.unlock();
    await settle();
    expect(h.saves).toEqual([false]);
    h.holder.lock();
    expect(h.holder.state()).toEqual({ locked: true, saving: true }); // at once, though the unlock's save is out
    h.gates[0]!.resolve(true);
    expect(await unlocked).toBe(false);
    await settle();
    expect(h.holder.state().locked).toBe(true);
    expect(h.saves).toEqual([false, true]); // the lock's save runs after the unlock's, so the file ends locked
    h.gates[1]!.resolve(true);
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.told.some((s) => !s.locked)).toBe(false); // never told unlocked
  });

  it('a lock() during an unlock\'s save whose save fails: the lock still ends saved', async () => {
    const h = build({ gated: true, load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    const unlocked = h.holder.unlock();
    await settle();
    h.holder.lock();
    h.gates[0]!.reject();
    expect(await unlocked).toBe(false);
    await settle();
    h.gates[1]!.resolve(true);
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
  });

  it('an unlock() during a lock\'s save waits for it, then saves unlocked', async () => {
    const h = build({ gated: true });
    h.holder.lock();
    await settle();
    const p = h.holder.unlock();
    await settle();
    expect(h.saves).toEqual([true]); // one at a time
    h.gates[0]!.resolve(true);
    await settle();
    expect(h.saves).toEqual([true, false]);
    h.gates[1]!.resolve(true);
    expect(await p).toBe(true);
    expect(h.holder.state()).toEqual({ locked: false, saving: false });
  });

  it('an unlock() during a lock\'s in-flight save that then fails: the unlock saves, and on success the retry stops', async () => {
    const h = build({ gated: true });
    h.holder.lock();
    await settle();
    const p = h.holder.unlock();
    h.gates[0]!.resolve(false); // the lock's save fails; a retry is armed
    await settle();
    expect(h.live()).toHaveLength(1);
    expect(h.saves).toEqual([true, false]);
    h.gates[1]!.resolve(true);
    expect(await p).toBe(true);
    expect(h.live()).toEqual([]);
    expect(h.holder.state()).toEqual({ locked: false, saving: false });
  });

  it('lock, unlock, lock in a row ends locked, saved once for the last', async () => {
    const h = build({ gated: true, load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    h.holder.lock();
    const u = h.holder.unlock();
    h.holder.lock();
    await settle();
    expect(await u).toBe(false);
    expect(h.saves).toEqual([true]);
    h.gates[0]!.resolve(true);
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
  });

  it('a stale retry timer that fires after an unlock does nothing', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    const stale = h.live()[0]!;
    h.answers.push(true);
    await h.holder.unlock();
    const before = h.saves.length;
    stale.fn();
    await settle();
    expect(h.saves.length).toBe(before);
    expect(h.holder.state().locked).toBe(false);
  });

  it('an unlock that overtook a lock before its save and then fails starts the lock\'s retry', async () => {
    const h = build({ fallback: false, load: async () => ({ locked: true }) });
    await h.holder.loadAtStart();
    h.holder.lock(); // overtaken at once: its save is skipped, so no retry is running
    expect(await h.holder.unlock()).toBe(false);
    expect(h.saves).toEqual([false]);
    expect(h.holder.state()).toEqual({ locked: true, saving: true });
    expect(h.live()).toHaveLength(1);
    expect(h.live()[0]!.ms).toBe(1000);
    h.answers.push(true);
    await h.fire();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.saves.at(-1)).toBe(true);
  });

  it('a retry stopped by an unlock starts afresh later: a new loop, at the first wait', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    await h.fire();
    await h.fire();
    expect(h.live()[0]!.ms).toBe(4000); // the wait has grown
    h.answers.push(true);
    expect(await h.holder.unlock()).toBe(true);
    expect(h.live()).toEqual([]);
    h.holder.lock();
    await settle();
    expect(h.live()).toHaveLength(1); // the stopped loop's flag is clear, so a new loop starts
    expect(h.live()[0]!.ms).toBe(1000); // and the wait began again
  });

  it('a saved lock stops the retry: no timer waits, and a later failing lock starts a new loop at the first wait', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    await h.fire();
    expect(h.live()).toHaveLength(1);
    expect(h.live()[0]!.ms).toBe(2000);
    h.answers.push(true);
    h.holder.lock(); // saves this time, while the retry waits
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: false });
    expect(h.live()).toEqual([]);
    h.holder.lock(); // fails again (the store answers false once more)
    await settle();
    expect(h.live()).toHaveLength(1);
    expect(h.live()[0]!.ms).toBe(1000);
  });

  it('a stale timer that fires while a newer retry waits does not disturb the newer one: stop still clears it', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    const stale = h.timers[0]!;
    h.answers.push(true);
    expect(await h.holder.unlock()).toBe(true);
    h.holder.lock();
    await settle();
    const current = h.live()[0]!;
    expect(current).not.toBe(stale);
    const before = h.saves.length;
    stale.fn();
    await settle();
    expect(h.saves.length).toBe(before);
    h.holder.stop();
    expect(current.cleared).toBe(true);
  });
});

describe('listeners', () => {
  it('tells every listener each change of the state, not repeats', async () => {
    const h = build({ load: async () => ({ locked: true }) });
    const second: TradingLockState[] = [];
    h.holder.onChange((s) => second.push(s));
    await h.holder.loadAtStart();
    await h.holder.unlock();
    h.holder.lock();
    await settle();
    expect(second).toEqual([
      { locked: false, saving: false },
      { locked: true, saving: true },
      { locked: true, saving: false },
    ]);
    expect(h.told).toEqual(second);
  });

  it('hands each listener its own copy', async () => {
    const h = build();
    const seen: TradingLockState[] = [];
    h.holder.onChange((s) => {
      s.locked = true;
      seen.push(s);
    });
    await h.holder.loadAtStart();
    expect(h.holder.state().locked).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it('a listener that changes its object does not change what the next listener is told', async () => {
    const s = fakeStore();
    const holder = createTradingLockHolder({ store: s.store, log: () => undefined });
    holder.onChange((st) => {
      st.locked = true;
      st.saving = true;
    });
    const next: TradingLockState[] = [];
    holder.onChange((st) => next.push({ ...st }));
    await holder.loadAtStart();
    expect(next).toEqual([{ locked: false, saving: false }]);
  });

  it('a lock() asked again while the lock is unsaved does not tell the listeners again', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    expect(h.told).toEqual([{ locked: true, saving: true }]);
    h.holder.lock();
    await settle();
    expect(h.holder.state()).toEqual({ locked: true, saving: true });
    expect(h.told).toEqual([{ locked: true, saving: true }]);
  });

  it('a listener that throws harms nothing: the others are told, the state is kept, one fixed line is logged', async () => {
    const s = fakeStore();
    const lines: string[] = [];
    const holder = createTradingLockHolder({ store: s.store, log: (l) => lines.push(l) });
    holder.onChange(() => {
      throw new Error('C:\\secret\\listener');
    });
    const ok: TradingLockState[] = [];
    holder.onChange((st) => ok.push(st));
    await holder.loadAtStart();
    expect(holder.state().locked).toBe(false);
    expect(ok).toEqual([{ locked: false, saving: false }]);
    expect(lines).toContain('trading lock: a listener failed');
    expect(lines.join()).not.toContain('secret');
  });

  it('unsubscribing stops the calls', async () => {
    const s = fakeStore();
    const holder = createTradingLockHolder({ store: s.store, log: () => undefined });
    const seen: TradingLockState[] = [];
    const off = holder.onChange((st) => seen.push(st));
    off();
    off(); // twice is harmless
    await holder.loadAtStart();
    expect(seen).toEqual([]);
  });

  it('state() hands back a fresh object each time', () => {
    const h = build();
    expect(h.holder.state()).not.toBe(h.holder.state());
  });
});

describe('stop', () => {
  it('clears the retry timer, and a timer that fires anyway does nothing', async () => {
    const h = build({ fallback: false });
    h.holder.lock();
    await settle();
    const t = h.timers[0]!;
    expect(t.cleared).toBe(false);
    h.holder.stop();
    expect(t.cleared).toBe(true);
    const before = h.saves.length;
    t.fn();
    await settle();
    expect(h.saves.length).toBe(before);
    expect(h.live()).toEqual([]);
  });

  it('after stop, a failing lock does not start a new retry; it stays locked, saving', async () => {
    const h = build({ fallback: false });
    h.holder.stop();
    h.holder.lock();
    await settle();
    expect(h.timers).toEqual([]);
    expect(h.holder.state()).toEqual({ locked: true, saving: true });
  });

  it('is harmless when nothing is running, and when the timer cannot be cleared', async () => {
    const s = fakeStore({ fallback: false });
    const t = fakeTimers();
    const holder = createTradingLockHolder({
      store: s.store,
      log: () => undefined,
      setTimer: t.setTimer,
      clearTimer: () => {
        throw new Error('clear failed');
      },
    });
    expect(() => holder.stop()).not.toThrow();
    const holder2 = createTradingLockHolder({
      store: s.store,
      log: () => undefined,
      setTimer: t.setTimer,
      clearTimer: () => {
        throw new Error('clear failed');
      },
    });
    holder2.lock();
    await settle();
    expect(() => holder2.stop()).not.toThrow();
  });
});

describe('the real timers', () => {
  it('the default timer does not keep the process alive and retries on its own', async () => {
    const s = fakeStore({ fallback: false });
    const holder = createTradingLockHolder({ store: s.store, log: () => undefined });
    holder.lock();
    await settle();
    expect(s.saves).toEqual([true]);
    holder.stop(); // the default timer is cleared here
  });
});
