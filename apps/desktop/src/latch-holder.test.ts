import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLatchHolder } from './latch-holder';
import { createLatchStore, latchFileName, type LatchFileIo, type LatchStore } from './latch';

type Read = { latched: boolean; triggerPending: boolean; groups: string[]; notice?: 'missing' | 'unreadable' | 'damaged' };
const read = (latched: boolean, notice?: Read['notice']): Read => ({ latched, triggerPending: false, groups: [], ...(notice ? { notice } : {}) });

function fakeStore(o: { load?: unknown; throws?: boolean; saveFails?: boolean; syncResult?: boolean; changeFails?: boolean } = {}) {
  const calls: string[] = [];
  const knowns: unknown[] = [];
  const syncKnowns: unknown[] = [];
  const addIndexes: unknown[] = [];
  const store = {
    load: async () => {
      calls.push('load');
      if (o.throws) throw new Error('load failed');
      return 'load' in o ? o.load : read(false);
    },
    latch: async (known?: unknown) => {
      calls.push('latch');
      knowns.push(known);
      if (o.saveFails) throw new Error('save failed');
    },
    rearm: async () => {
      calls.push('rearm');
      if (o.saveFails) throw new Error('save failed');
    },
    setTriggerPending: async (on: boolean) => {
      calls.push(`setTriggerPending:${on}`);
      if (o.changeFails) throw new Error('save failed');
    },
    addGroup: async (id: string, exchangeIndex?: number) => {
      calls.push(`addGroup:${id}`);
      addIndexes.push(exchangeIndex);
      if (o.changeFails) throw new Error('save failed');
    },
    removeGroup: async (id: string) => {
      calls.push(`removeGroup:${id}`);
      if (o.changeFails) throw new Error('save failed');
    },
    latchSync: (known?: unknown) => {
      calls.push('latchSync');
      syncKnowns.push(known);
      return o.syncResult ?? true;
    },
  } as unknown as LatchStore;
  return { store, calls, knowns, syncKnowns, addIndexes };
}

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
    /** The waits of the timers that are armed now. */
    armed: () => timers.filter((t) => !t.cleared).map((t) => t.ms),
    /** Runs the earliest armed timer and returns its wait. */
    fire: (): number => {
      const t = timers.find((x) => !x.cleared);
      if (!t) throw new Error('no timer armed');
      t.cleared = true;
      t.fn();
      return t.ms;
    },
  };
}

const build = (store: LatchStore) => {
  const logs: string[] = [];
  const timers = fakeTimers();
  return { holder: createLatchHolder({ store, log: (l) => logs.push(l), setTimer: timers.setTimer, clearTimer: timers.clearTimer }), logs, timers };
};
const holderFor = (f: ReturnType<typeof fakeStore>) => build(f.store);

/** A promise settled by hand. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('the latch holder', () => {
  it('starts latched, before any load', () => {
    expect(holderFor(fakeStore()).holder.isLatched()).toBe(true);
  });

  it('a load that says not latched gives unlatched', async () => {
    const f = fakeStore({ load: read(false) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    expect(holder.isLatched()).toBe(false);
    expect(f.calls).toEqual(['load']);
  });

  it('a load that says latched stays latched', async () => {
    const { holder } = holderFor(fakeStore({ load: read(true) }));
    await holder.loadAtStart();
    expect(holder.isLatched()).toBe(true);
  });

  it.each([['missing'], ['unreadable'], ['damaged']] as const)('a %s notice stays latched and is logged', async (notice) => {
    const { holder, logs } = holderFor(fakeStore({ load: read(true, notice) }));
    await holder.loadAtStart();
    expect(holder.isLatched()).toBe(true);
    expect(logs).toHaveLength(1);
  });

  it('a notice stays latched even with a false latched', async () => {
    const { holder } = holderFor(fakeStore({ load: read(false, 'damaged') }));
    await holder.loadAtStart();
    expect(holder.isLatched()).toBe(true);
  });

  it('the missing notice is logged in a fixed phrase', async () => {
    const { holder, logs } = holderFor(fakeStore({ load: read(true, 'missing') }));
    await holder.loadAtStart();
    expect(logs).toEqual(['no saved latch; starting latched until armed']);
  });

  it('a throw stays latched', async () => {
    const { holder, logs } = holderFor(fakeStore({ throws: true }));
    await expect(holder.loadAtStart()).resolves.toBeUndefined();
    expect(holder.isLatched()).toBe(true);
    expect(logs).toHaveLength(1);
  });

  it.each([[undefined], [null], ['false'], [0], [{}], [{ latched: 'false' }], [{ latched: 0 }], [{ latched: null }]])('an answer that is not exactly false (%j) stays latched', async (answer) => {
    const { holder } = holderFor(fakeStore({ load: answer }));
    await holder.loadAtStart();
    expect(holder.isLatched()).toBe(true);
  });

  it('latch() is latched at once, before the save is done', async () => {
    const f = fakeStore({ load: read(false) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    const done = holder.latch();
    expect(holder.isLatched()).toBe(true);
    await done;
  });

  it('latch() is latched at once, and does not reject, when the save fails', async () => {
    const f = fakeStore({ load: read(false), saveFails: true });
    const { holder, logs } = holderFor(f);
    await holder.loadAtStart();
    const done = holder.latch();
    expect(holder.isLatched()).toBe(true);
    await expect(done).resolves.toBe(false);
    expect(holder.isLatched()).toBe(true);
    expect(logs).toEqual(['the latch could not be saved; trying again']);
  });

  it('latch() saves with memory already set', async () => {
    const seen: boolean[] = [];
    const ref: { h?: ReturnType<typeof createLatchHolder> } = {};
    const store = { load: async () => read(false), latch: async () => void seen.push(ref.h!.isLatched()), rearm: async () => undefined } as unknown as LatchStore;
    ref.h = createLatchHolder({ store, log: () => undefined, setTimer: fakeTimers().setTimer });
    await ref.h.loadAtStart();
    await ref.h.latch();
    expect(seen).toEqual([true]);
  });

  it('rearm() clears only after a good save', async () => {
    const seen: boolean[] = [];
    const ref: { h?: ReturnType<typeof createLatchHolder> } = {};
    const store = { load: async () => read(true), latch: async () => undefined, rearm: async () => void seen.push(ref.h!.isLatched()) } as unknown as LatchStore;
    ref.h = createLatchHolder({ store, log: () => undefined, setTimer: fakeTimers().setTimer });
    await ref.h.loadAtStart();
    await ref.h.rearm();
    expect(seen).toEqual([true]); // still latched while the save ran
    expect(ref.h.isLatched()).toBe(false);
  });

  it('rearm() stays latched and rejects when the save fails', async () => {
    const { holder } = holderFor(fakeStore({ load: read(true), saveFails: true }));
    await holder.loadAtStart();
    await expect(holder.rearm()).rejects.toThrow('save failed');
    expect(holder.isLatched()).toBe(true);
  });

  it('onChange fires on a change, and not on a repeat', async () => {
    const { holder } = holderFor(fakeStore({ load: read(false) }));
    const seen: boolean[] = [];
    holder.onChange((l) => seen.push(l));
    await holder.loadAtStart(); // true -> false
    await holder.latch(); // false -> true
    await holder.latch(); // no change
    await holder.rearm(); // true -> false
    expect(seen).toEqual([false, true, false]);
  });

  it('onChange stops after the unsubscribe', async () => {
    const { holder } = holderFor(fakeStore({ load: read(false) }));
    const seen: boolean[] = [];
    const off = holder.onChange((l) => seen.push(l));
    off();
    await holder.loadAtStart();
    expect(seen).toEqual([]);
  });

  it('a throwing listener harms nothing: the value changes and the other listeners still run', async () => {
    const { holder, logs } = holderFor(fakeStore({ load: read(false) }));
    const seen: boolean[] = [];
    holder.onChange(() => {
      throw new Error('listener failed');
    });
    holder.onChange((l) => seen.push(l));
    await holder.loadAtStart();
    expect(holder.isLatched()).toBe(false);
    expect(seen).toEqual([false]);
    await expect(holder.latch()).resolves.toBe(true);
    expect(holder.isLatched()).toBe(true);
    expect(logs.length).toBeGreaterThan(0);
  });
});

describe('a latch during a slower step is not lost', () => {
  it('rearm() in flight with latch() called: stays latched, rejects, and the core is never told unlatched', async () => {
    const save = deferred();
    const store = { load: async () => read(true), latch: async () => undefined, rearm: () => save.promise, latchSync: () => true } as unknown as LatchStore;
    const { holder } = build(store);
    await holder.loadAtStart();
    const told: boolean[] = [];
    holder.onChange((l) => told.push(l));
    const rejected = expect(holder.rearm()).rejects.toThrow('the latch was set again during the re-arm');
    await settle();
    await holder.latch(); // memory is already latched: set(true) is a no-op, but the counter moves
    save.resolve();
    await rejected;
    expect(holder.isLatched()).toBe(true);
    expect(told).toEqual([]);
  });

  it('a latch() while the re-arm waits for a retry in flight counts too', async () => {
    const gate = deferred();
    let first = true;
    const store = {
      load: async () => read(false),
      latch: async () => {
        if (first) {
          first = false;
          throw new Error('save failed');
        }
        await gate.promise;
      },
      rearm: async () => undefined,
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.latch();
    timers.fire();
    await settle();
    const rejected = expect(holder.rearm()).rejects.toThrow('the latch was set again during the re-arm');
    await settle();
    const again = holder.latch();
    gate.resolve();
    await again;
    await rejected;
    expect(holder.isLatched()).toBe(true);
  });

  it('saves the latch again after the re-arm, so the file ends latched whatever order the saves took', async () => {
    const gate = deferred();
    const calls: string[] = [];
    let first = true;
    const store = {
      load: async () => read(false),
      latch: async () => {
        calls.push('latch');
        if (first) {
          first = false;
          throw new Error('save failed');
        }
        await gate.promise;
      },
      rearm: async () => {
        calls.push('rearm');
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.latch(); // fails, so a retry is armed
    timers.fire(); // the retry's save waits on the gate
    await settle();
    const rejected = expect(holder.rearm()).rejects.toThrow('the latch was set again during the re-arm');
    await settle();
    const again = holder.latch(); // its save starts before the re-arm's
    gate.resolve();
    await again;
    await rejected;
    expect(calls.lastIndexOf('latch')).toBeGreaterThan(calls.indexOf('rearm'));
    expect(holder.isLatched()).toBe(true);
    expect(holder.saving()).toBe(false);
  });

  it('a rearm that finishes with no latch() in between does clear', async () => {
    const { holder } = holderFor(fakeStore({ load: read(true) }));
    await holder.loadAtStart();
    await holder.rearm();
    expect(holder.isLatched()).toBe(false);
  });

  it('loadAtStart() in flight with latch() called: stays latched', async () => {
    const gate = deferred();
    const store = { load: async () => (await gate.promise, read(false)), latch: async () => undefined, latchSync: () => true } as unknown as LatchStore;
    const { holder } = build(store);
    const told: boolean[] = [];
    holder.onChange((l) => told.push(l));
    const loading = holder.loadAtStart();
    await holder.latch();
    gate.resolve();
    await loading;
    expect(holder.isLatched()).toBe(true);
    expect(told).toEqual([]);
  });

  it('loadAtStart() twice: the second does nothing', async () => {
    const f = fakeStore({ load: read(false) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await holder.latch();
    await holder.loadAtStart(); // would clear the latch again if it read the store
    expect(f.calls).toEqual(['load', 'latch']);
    expect(holder.isLatched()).toBe(true);
  });

  it('loadAtStart() twice at once reads the store once', async () => {
    const f = fakeStore({ load: read(false) });
    const { holder } = holderFor(f);
    await Promise.all([holder.loadAtStart(), holder.loadAtStart()]);
    expect(f.calls).toEqual(['load']);
  });
});

describe('an unsaved latch is retried in the background', () => {
  /** A store whose `latch` fails while `failing.n > 0`, counting down. */
  function flaky(failing: { n: number }) {
    const calls: string[] = [];
    const store = {
      load: async () => read(false),
      latch: async () => {
        calls.push('latch');
        if (failing.n > 0) {
          failing.n--;
          throw new Error('save failed');
        }
      },
      rearm: async () => void calls.push('rearm'),
      latchSync: () => (calls.push('latchSync'), true),
    } as unknown as LatchStore;
    return { store, calls };
  }

  it('latch() says true when saved and false when not', async () => {
    const ok = holderFor(fakeStore());
    await expect(ok.holder.latch()).resolves.toBe(true);
    expect(ok.timers.armed()).toEqual([]);
    const bad = holderFor(fakeStore({ saveFails: true }));
    await expect(bad.holder.latch()).resolves.toBe(false);
    expect(bad.timers.armed()).toEqual([1000]);
  });

  it('retries with a doubling wait, capped at 30 s, until it succeeds, then logs and stops', async () => {
    const { store, calls } = flaky({ n: 8 }); // the first save and seven retries fail, the eighth retry works
    const { holder, logs, timers } = build(store);
    expect(await holder.latch()).toBe(false);
    expect(holder.saving()).toBe(true);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      expect(holder.saving()).toBe(true);
      waits.push(timers.fire());
      await settle();
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
    expect(calls.filter((c) => c === 'latch')).toHaveLength(9);
    expect(logs.at(-1)).toBe('the latch is saved');
    expect(logs.filter((l) => l === 'the latch could not be saved; trying again')).toHaveLength(1);
  });

  it('after a retry saved, a later failed save starts a new loop at 1 s', async () => {
    // the first save fails, the retry works, a later latch() fails again
    const seq = [false, true, false];
    const store = {
      load: async () => read(false),
      latch: async () => {
        if (!seq.shift()) throw new Error('save failed');
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.latch();
    timers.fire();
    await settle();
    expect(timers.armed()).toEqual([]);
    await holder.latch();
    expect(timers.armed()).toEqual([1000]);
  });

  it('a second latch() while retrying starts no second loop', async () => {
    const { store } = flaky({ n: 99 });
    const { holder, timers } = build(store);
    await holder.latch();
    await holder.latch();
    expect(timers.armed()).toEqual([1000]);
  });

  it('a re-arm stops the retry, and nothing is saved by it afterwards', async () => {
    const { store, calls } = flaky({ n: 1 });
    const { holder, timers } = build(store);
    await holder.latch();
    expect(timers.armed()).toEqual([1000]);
    await holder.rearm();
    expect(timers.armed()).toEqual([]);
    expect(holder.isLatched()).toBe(false);
    expect(calls).toEqual(['latch', 'rearm']);
  });

  it('a re-arm waits for a retry in flight, so the retry cannot land after the re-arm save', async () => {
    const order: string[] = [];
    const gate = deferred();
    let first = true;
    const store = {
      load: async () => read(false),
      latch: async () => {
        if (first) {
          first = false;
          throw new Error('save failed');
        }
        order.push('retry start');
        await gate.promise;
        order.push('retry end');
      },
      rearm: async () => void order.push('rearm'),
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.latch();
    timers.fire();
    await settle();
    const rearming = holder.rearm();
    await settle();
    expect(order).toEqual(['retry start']); // the re-arm's save has not begun
    gate.resolve();
    await rearming;
    expect(order).toEqual(['retry start', 'retry end', 'rearm']);
    expect(holder.isLatched()).toBe(false);
  });

  it('a failed re-arm of an unsaved latch goes back to retrying', async () => {
    const store = { load: async () => read(false), latch: async () => Promise.reject(new Error('x')), rearm: async () => Promise.reject(new Error('rearm failed')), latchSync: () => true } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.latch();
    await expect(holder.rearm()).rejects.toThrow('rearm failed');
    expect(holder.isLatched()).toBe(true);
    expect(timers.armed()).toEqual([1000]);
  });

  it('saving() is true from the latch until a save succeeds', async () => {
    const gate = deferred();
    const store = { load: async () => read(false), latch: () => gate.promise, rearm: async () => undefined, latchSync: () => true } as unknown as LatchStore;
    const { holder } = build(store);
    await holder.loadAtStart();
    expect(holder.saving()).toBe(false); // nothing is waiting for a save
    const saving = holder.latch();
    expect(holder.saving()).toBe(true);
    gate.resolve();
    await saving;
    expect(holder.saving()).toBe(false);
  });

  it('saving() stays true after a failed save, and goes false after a re-arm', async () => {
    const { store } = flaky({ n: 1 });
    const { holder } = build(store);
    await holder.latch();
    expect(holder.saving()).toBe(true);
    await holder.rearm();
    expect(holder.saving()).toBe(false);
  });
});

describe('flushOnQuit', () => {
  it('calls latchSync when a latch is held and not saved, and stops the retries', async () => {
    const f = fakeStore({ load: read(false), saveFails: true });
    const { holder, timers, logs } = holderFor(f);
    await holder.loadAtStart();
    await holder.latch();
    expect(timers.armed()).toEqual([1000]);
    holder.flushOnQuit();
    expect(f.calls.filter((c) => c === 'latchSync')).toHaveLength(1);
    expect(timers.armed()).toEqual([]);
    expect(logs.at(-1)).toBe('the latch was saved at quit');
  });

  it('says so when latchSync did not work', async () => {
    const f = fakeStore({ load: read(false), saveFails: true, syncResult: false });
    const { holder, logs } = holderFor(f);
    await holder.loadAtStart();
    await holder.latch();
    holder.flushOnQuit();
    expect(logs.at(-1)).toBe('the latch could not be saved at quit');
  });

  it('does not call latchSync when the latch is saved', async () => {
    const f = fakeStore({ load: read(false) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await holder.latch();
    holder.flushOnQuit();
    expect(f.calls).not.toContain('latchSync');
  });

  it('does not call latchSync when not latched', async () => {
    const f = fakeStore({ load: read(false) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    holder.flushOnQuit();
    expect(f.calls).not.toContain('latchSync');
  });

  it('never throws', async () => {
    const f = fakeStore({ load: read(false), saveFails: true });
    (f.store as unknown as { latchSync: () => boolean }).latchSync = () => {
      throw new Error('sync failed');
    };
    const { holder, timers } = holderFor(f);
    await holder.loadAtStart();
    await holder.latch();
    expect(() => holder.flushOnQuit()).not.toThrow();
    expect(timers.armed()).toEqual([]);
  });
});

describe('the groups and the trigger-pending flag', () => {
  const loaded = (o: Partial<Read> = {}) => ({ ...read(false), ...o });

  it('start empty and false, before any load', () => {
    const { holder } = holderFor(fakeStore());
    expect(holder.groups()).toEqual([]);
    expect(holder.triggerPending()).toBe(false);
  });

  it('the load keeps the groups and the flag', async () => {
    const { holder } = holderFor(fakeStore({ load: loaded({ latched: true, triggerPending: true, groups: ['g1', 'g2'] }) }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual(['g1', 'g2']);
    expect(holder.triggerPending()).toBe(true);
  });

  // the real store's shape for a file it could not use: latched, no groups, the flag false (unless a leftover or the marker carried them)
  it.each([['missing'], ['unreadable'], ['damaged']] as const)('a %s read gives no groups and a false flag, latched', async (notice) => {
    const { holder } = holderFor(fakeStore({ load: read(true, notice) }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual([]);
    expect(holder.triggerPending()).toBe(false);
    expect(holder.isLatched()).toBe(true);
  });

  it.each([['missing'], ['damaged']] as const)('a %s read that carries a leftover keeps its groups and flag, and is not read again', async (notice) => {
    const { holder, timers } = holderFor(fakeStore({ load: loaded({ latched: true, triggerPending: true, groups: ['g1'], notice }) }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.triggerPending()).toBe(true);
    expect(timers.armed()).toEqual([]); // only an unreadable read is read again
  });

  it('the load keeps them even when a latch() came during it, which still wins', async () => {
    const gate = deferred();
    const store = {
      load: async () => (await gate.promise, loaded({ groups: ['g1'], triggerPending: true, latched: true })),
      latch: async () => undefined,
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    const loading = holder.loadAtStart();
    await holder.latch();
    gate.resolve();
    await loading;
    expect(holder.isLatched()).toBe(true);
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.triggerPending()).toBe(true);
  });

  it('a load that throws keeps them empty and false', async () => {
    const { holder } = holderFor(fakeStore({ throws: true }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual([]);
    expect(holder.triggerPending()).toBe(false);
    expect(holder.isLatched()).toBe(true);
  });

  it.each([[undefined], [null], [{}], [{ groups: 'g1', triggerPending: 'true' }]])('a load answer that is not a state (%j) leaves them empty and false', async (answer) => {
    const { holder } = holderFor(fakeStore({ load: answer }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual([]);
    expect(holder.triggerPending()).toBe(false);
  });

  it('a change made while the load reads is merged in: the file\'s groups, plus the adds, minus the removes; a flag change wins', async () => {
    const gate = deferred();
    const store = {
      load: async () => (await gate.promise, loaded({ groups: ['old', 'gone'], triggerPending: false })),
      latch: async () => undefined,
      setTriggerPending: async () => undefined,
      addGroup: async () => undefined,
      removeGroup: async () => undefined,
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    const loading = holder.loadAtStart();
    await holder.addGroup('new', 0);
    await holder.removeGroup('gone');
    await holder.setTriggerPending(true);
    gate.resolve();
    await loading;
    expect(holder.groups()).toEqual(['old', 'new']);
    expect(holder.triggerPending()).toBe(true);
  });

  it('a group added then removed during the load is not there, and one removed then added again is', async () => {
    const gate = deferred();
    const store = {
      load: async () => (await gate.promise, loaded({ groups: ['a', 'b'] })),
      addGroup: async () => undefined,
      removeGroup: async () => undefined,
      latch: async () => undefined,
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    const loading = holder.loadAtStart();
    await holder.addGroup('x', 0);
    await holder.removeGroup('x');
    await holder.removeGroup('a');
    await holder.addGroup('a', 0);
    gate.resolve();
    await loading;
    expect(holder.groups()).toEqual(['a', 'b']); // `a` keeps its place: the add cancels the remove
  });

  it('groups() returns a copy', async () => {
    const { holder } = holderFor(fakeStore({ load: loaded({ groups: ['g1'] }) }));
    await holder.loadAtStart();
    const first = holder.groups();
    first.push('x');
    first.length = 0;
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.groups()).not.toBe(holder.groups());
  });

  it('savedGroups(): a group the file held at load is in it, and an add that was saved is', async () => {
    const { holder } = holderFor(fakeStore({ load: loaded({ groups: ['g2', 'g1'] }) }));
    expect(holder.savedGroups()).toEqual([]);
    await holder.loadAtStart();
    expect(holder.savedGroups()).toEqual(['g2', 'g1']);
    await expect(holder.addGroup('g3', 0)).resolves.toBe(true);
    expect(holder.savedGroups()).toEqual(['g2', 'g1', 'g3']);
  });

  it('savedGroups(): an add whose save failed is not in it until the background retry saves it; groups() has it at once', async () => {
    const o = { load: loaded({ groups: ['g1'] }), changeFails: true };
    const { holder, timers } = holderFor(fakeStore(o));
    await holder.loadAtStart();
    await expect(holder.addGroup('g2', 0)).resolves.toBe(false);
    expect(holder.groups()).toEqual(['g1', 'g2']);
    expect(holder.savedGroups()).toEqual(['g1']);
    // the retry fails too: still not saved
    timers.fire();
    await settle();
    expect(holder.savedGroups()).toEqual(['g1']);
    o.changeFails = false;
    timers.fire();
    await settle();
    expect(holder.saving()).toBe(false);
    expect(holder.savedGroups()).toEqual(['g1', 'g2']);
  });

  it('savedGroups(): an add whose save is still in flight is not in it', async () => {
    const f = fakeStore({ load: loaded({ groups: ['g1'] }) });
    const gate = deferred();
    (f.store as unknown as { addGroup: (id: string) => Promise<void> }).addGroup = () => gate.promise;
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    const adding = holder.addGroup('g2', 0);
    expect(holder.groups()).toEqual(['g1', 'g2']);
    expect(holder.savedGroups()).toEqual(['g1']);
    gate.resolve();
    await expect(adding).resolves.toBe(true);
    expect(holder.savedGroups()).toEqual(['g1', 'g2']);
  });

  it('savedGroups(): a removed group is not in it, whether or not the removal was saved', async () => {
    const o = { load: loaded({ groups: ['g1', 'g2', 'g3'] }), changeFails: false };
    const { holder } = holderFor(fakeStore(o));
    await holder.loadAtStart();
    await holder.removeGroup('g1');
    expect(holder.savedGroups()).toEqual(['g2', 'g3']);
    o.changeFails = true;
    await expect(holder.removeGroup('g2')).resolves.toBe(false);
    expect(holder.savedGroups()).toEqual(['g3']);
  });

  it('savedGroups(): keeps the order of groups() and skips only the unsaved ones', async () => {
    const o = { load: loaded({ groups: ['g3', 'g1'] }), changeFails: false };
    const { holder } = holderFor(fakeStore(o));
    await holder.loadAtStart();
    await holder.addGroup('g2', 0);
    o.changeFails = true;
    await holder.addGroup('g9', 0);
    o.changeFails = false;
    await holder.addGroup('g4', 0);
    expect(holder.groups()).toEqual(['g3', 'g1', 'g2', 'g9', 'g4']);
    expect(holder.savedGroups()).toEqual(['g3', 'g1', 'g2', 'g4']);
  });

  it('savedGroups() returns a copy', async () => {
    const { holder } = holderFor(fakeStore({ load: loaded({ groups: ['g1'] }) }));
    await holder.loadAtStart();
    const first = holder.savedGroups();
    first.push('x');
    first.length = 0;
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(holder.savedGroups()).not.toBe(holder.savedGroups());
    expect(holder.groups()).toEqual(['g1']);
  });

  it('addGroup and removeGroup change memory at once, then the file, and say whether it was saved', async () => {
    const f = fakeStore({ load: loaded() });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    const adding = holder.addGroup('g1', 0);
    expect(holder.groups()).toEqual(['g1']);
    await expect(adding).resolves.toBe(true);
    await expect(holder.addGroup('g1', 0)).resolves.toBe(true); // a repeat adds nothing
    await holder.addGroup('g2', 0);
    expect(holder.groups()).toEqual(['g1', 'g2']);
    const removing = holder.removeGroup('g1');
    expect(holder.groups()).toEqual(['g2']);
    await expect(removing).resolves.toBe(true);
    await holder.removeGroup('nope'); // not there: nothing changes
    expect(holder.groups()).toEqual(['g2']);
    expect(f.calls.filter((c) => c.startsWith('addGroup') || c.startsWith('removeGroup'))).toEqual(['addGroup:g1', 'addGroup:g1', 'addGroup:g2', 'removeGroup:g1', 'removeGroup:nope']);
  });

  it('a failed save of a group change resolves false, never rejects, and memory keeps the change', async () => {
    const { holder, logs } = holderFor(fakeStore({ load: loaded({ groups: ['g1'] }), changeFails: true }));
    await holder.loadAtStart();
    await expect(holder.addGroup('g2', 0)).resolves.toBe(false);
    expect(holder.groups()).toEqual(['g1', 'g2']);
    await expect(holder.removeGroup('g1')).resolves.toBe(false);
    expect(holder.groups()).toEqual(['g2']);
    expect(logs).toEqual(['the latch file could not be changed', 'the latch file could not be changed']);
  });

  it('a group ID is never logged', async () => {
    const { holder, logs } = holderFor(fakeStore({ load: loaded(), changeFails: true }));
    await holder.loadAtStart();
    await holder.addGroup('SECRET-GROUP-ID', 0);
    await holder.removeGroup('SECRET-GROUP-ID');
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('|')).not.toContain('SECRET-GROUP-ID');
  });

  it('an ID that is not a non-empty string is refused without a change', async () => {
    const f = fakeStore({ load: loaded() });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await expect(holder.addGroup('', 0)).resolves.toBe(false);
    await expect(holder.addGroup(7 as unknown as string, 0)).resolves.toBe(false);
    await expect(holder.removeGroup('')).resolves.toBe(false);
    await expect(holder.removeGroup(7 as unknown as string)).resolves.toBe(false);
    expect(holder.groups()).toEqual([]);
    expect(f.calls).toEqual(['load']);
  });

  it('setTriggerPending(true) sets the flag and latches memory at once, and saves through the store', async () => {
    const f = fakeStore({ load: loaded() });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    expect(holder.isLatched()).toBe(false);
    const told: boolean[] = [];
    holder.onChange((l) => told.push(l));
    const done = holder.setTriggerPending(true);
    expect(holder.triggerPending()).toBe(true);
    expect(holder.isLatched()).toBe(true);
    expect(told).toEqual([true]);
    await expect(done).resolves.toBe(true);
    expect(f.calls).toContain('setTriggerPending:true');
    expect(holder.saving()).toBe(false);
  });

  it('setTriggerPending(true) that fails resolves false, keeps the latch, and the latch is saved again in the background', async () => {
    const { holder, timers, logs } = holderFor(fakeStore({ load: loaded(), changeFails: true }));
    await holder.loadAtStart();
    await expect(holder.setTriggerPending(true)).resolves.toBe(false);
    expect(holder.triggerPending()).toBe(true);
    expect(holder.isLatched()).toBe(true);
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000]);
    expect(logs).toEqual(['the latch could not be saved; trying again']);
  });

  it('setTriggerPending(false) clears the flag and never touches the latch', async () => {
    const f = fakeStore({ load: loaded({ latched: true, triggerPending: true }) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    expect(holder.triggerPending()).toBe(true);
    await expect(holder.setTriggerPending(false)).resolves.toBe(true);
    expect(holder.triggerPending()).toBe(false);
    expect(holder.isLatched()).toBe(true);
    expect(f.calls).toContain('setTriggerPending:false');
    expect(f.calls).not.toContain('latch');
    // and on an unlatched holder it stays unlatched
    const g = holderFor(fakeStore({ load: loaded() }));
    await g.holder.loadAtStart();
    await g.holder.setTriggerPending(false);
    expect(g.holder.isLatched()).toBe(false);
  });

  it('a failed setTriggerPending(false) resolves false and never rejects', async () => {
    const { holder } = holderFor(fakeStore({ load: loaded({ latched: true, triggerPending: true }), changeFails: true }));
    await holder.loadAtStart();
    await expect(holder.setTriggerPending(false)).resolves.toBe(false);
    expect(holder.isLatched()).toBe(true);
  });

  it('a value that is not a boolean is refused without a change', async () => {
    const f = fakeStore({ load: loaded() });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await expect(holder.setTriggerPending('yes' as unknown as boolean)).resolves.toBe(false);
    expect(holder.triggerPending()).toBe(false);
    expect(holder.isLatched()).toBe(false);
  });

  it('setTriggerPending(true) during a re-arm: it rejects as pending, memory stays latched, and the file is saved latched and pending again after', async () => {
    const save = deferred();
    const calls: string[] = [];
    const store = {
      load: async () => read(true),
      latch: async () => void calls.push('latch'),
      rearm: async () => {
        calls.push('rearm');
        await save.promise;
        calls.push('rearm done');
      },
      setTriggerPending: async (on: boolean) => void calls.push(`setTriggerPending:${on}`),
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    await holder.loadAtStart();
    const told: boolean[] = [];
    holder.onChange((l) => told.push(l));
    const rejected = expect(holder.rearm()).rejects.toThrow('a trigger is still pending');
    await settle();
    await holder.setTriggerPending(true); // memory is already latched: only the flag tells the re-arm
    save.resolve();
    await rejected;
    expect(holder.isLatched()).toBe(true);
    expect(holder.triggerPending()).toBe(true);
    expect(told).toEqual([]);
    // the re-arm's save wrote "not latched, no flag": both are saved again after it
    expect(calls.lastIndexOf('setTriggerPending:true')).toBeGreaterThan(calls.indexOf('rearm done'));
    expect(calls.lastIndexOf('latch')).toBeGreaterThan(calls.indexOf('rearm done'));
    expect(holder.saving()).toBe(false);
  });

  it('a re-arm whose save failed after the flag turned true keeps the retry going', async () => {
    const save = deferred();
    const store = {
      load: async () => read(true),
      latch: async () => undefined,
      rearm: async () => (await save.promise, Promise.reject(new Error('rearm failed'))),
      setTriggerPending: async () => Promise.reject(new Error('x')),
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    const rejected = expect(holder.rearm()).rejects.toThrow('rearm failed');
    await settle();
    await holder.setTriggerPending(true);
    save.resolve();
    await rejected;
    expect(holder.isLatched()).toBe(true);
    expect(timers.armed().length).toBeGreaterThan(0);
  });

  it('rearm() refuses while memory\'s flag is true, without calling the store', async () => {
    const f = fakeStore({ load: loaded({ latched: true, triggerPending: true }) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await expect(holder.rearm()).rejects.toThrow('a trigger is still pending');
    expect(f.calls).toEqual(['load']);
    expect(holder.isLatched()).toBe(true);
    expect(holder.triggerPending()).toBe(true);
  });

  it('rearm() refuses when the flag turned true while it waited for a retry in flight, and does not call the store', async () => {
    const gate = deferred();
    let first = true;
    const calls: string[] = [];
    const store = {
      load: async () => read(false),
      latch: async () => {
        calls.push('latch');
        if (first) {
          first = false;
          throw new Error('save failed');
        }
        await gate.promise;
      },
      rearm: async () => void calls.push('rearm'),
      setTriggerPending: async (on: boolean) => void calls.push(`setTriggerPending:${on}`),
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.latch();
    timers.fire(); // the retry waits on the gate
    await settle();
    const rejected = expect(holder.rearm()).rejects.toThrow('a trigger is still pending');
    await settle();
    void holder.setTriggerPending(true);
    gate.resolve();
    await rejected;
    expect(calls).not.toContain('rearm');
    expect(holder.isLatched()).toBe(true);
    expect(holder.triggerPending()).toBe(true);
  });

  it('a setTriggerPending(false) in flight does not stop a re-arm from clearing', async () => {
    const { holder } = holderFor(fakeStore({ load: loaded({ latched: true }) }));
    await holder.loadAtStart();
    const rearming = holder.rearm();
    await holder.setTriggerPending(false);
    await rearming;
    expect(holder.isLatched()).toBe(false);
  });

  it('rearm() passes on the store refusing, and stays latched', async () => {
    const store = {
      load: async () => loaded({ latched: true }),
      latch: async () => undefined,
      rearm: async () => {
        throw new Error('a trigger is still pending');
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    await holder.loadAtStart();
    await expect(holder.rearm()).rejects.toThrow('a trigger is still pending');
    expect(holder.isLatched()).toBe(true);
  });

  it('after the flag is cleared, a re-arm works and leaves the flag false', async () => {
    const store = {
      load: async () => loaded({ latched: true, triggerPending: true }),
      latch: async () => undefined,
      setTriggerPending: async () => undefined,
      rearm: async () => undefined, // the store's re-arm writes the flag as false
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    await holder.loadAtStart();
    expect(holder.triggerPending()).toBe(true);
    await holder.setTriggerPending(false);
    await holder.rearm();
    expect(holder.triggerPending()).toBe(false);
    expect(holder.isLatched()).toBe(false);
    expect(holder.saving()).toBe(false);
  });
});

describe('onStatus', () => {
  const loadedFalse = () => ({ ...read(false) });

  /** A holder with a status listener that records `isLatched`, `saving`, the groups and the flag at each call. */
  function watched(f: ReturnType<typeof fakeStore>) {
    const b = holderFor(f);
    const seen: { latched: boolean; saving: boolean; groups: string[]; pending: boolean }[] = [];
    const off = b.holder.onStatus(() => seen.push({ latched: b.holder.isLatched(), saving: b.holder.saving(), groups: b.holder.groups(), pending: b.holder.triggerPending() }));
    return { ...b, seen, off };
  }

  it('fires after the start-up load, with what it loaded', async () => {
    const { holder, seen } = watched(fakeStore({ load: { ...loadedFalse(), groups: ['g1'], triggerPending: true, latched: true } }));
    await holder.loadAtStart();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toEqual({ latched: true, saving: false, groups: ['g1'], pending: true });
  });

  it('fires when the load clears the latch', async () => {
    const { holder, seen } = watched(fakeStore({ load: loadedFalse() }));
    await holder.loadAtStart();
    expect(seen.at(-1)?.latched).toBe(false);
  });

  it('fires on each set of the latch, even for a latch() whose value did not change (saving does)', async () => {
    const { holder, seen } = watched(fakeStore({ load: loadedFalse() }));
    await holder.loadAtStart();
    seen.length = 0;
    const done = holder.latch();
    expect(seen.some((s) => s.latched && s.saving)).toBe(true); // at once: latched, save pending
    await done;
    expect(seen.at(-1)).toMatchObject({ latched: true, saving: false });
  });

  it('fires when a save fails, with saving still true', async () => {
    const { holder, seen } = watched(fakeStore({ load: loadedFalse(), saveFails: true }));
    await holder.loadAtStart();
    seen.length = 0;
    const done = holder.latch();
    seen.length = 0; // what was said at once is not the point: the failed save must say so too
    await done;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toMatchObject({ latched: true, saving: true });
  });

  it('fires when a save finishes, with saving false', async () => {
    const { holder, seen } = watched(fakeStore({ load: loadedFalse() }));
    await holder.loadAtStart();
    const done = holder.latch();
    seen.length = 0;
    await done;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toMatchObject({ latched: true, saving: false });
  });

  it('fires when the retry loop saves, with saving false', async () => {
    let fail = true;
    const store = {
      load: async () => read(false),
      latch: async () => {
        if (fail) throw new Error('save failed');
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const b = build(store);
    const seen: boolean[] = [];
    b.holder.onStatus(() => seen.push(b.holder.saving()));
    await b.holder.latch();
    expect(b.holder.saving()).toBe(true);
    seen.length = 0;
    fail = false;
    b.timers.fire();
    await settle();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toBe(false);
  });

  it('fires when a retry fails too', async () => {
    const { store } = { store: { load: async () => read(false), latch: async () => Promise.reject(new Error('x')), latchSync: () => true } as unknown as LatchStore };
    const b = build(store);
    let n = 0;
    await b.holder.latch();
    b.holder.onStatus(() => void n++);
    b.timers.fire();
    await settle();
    expect(n).toBeGreaterThan(0);
  });

  it('fires after a re-arm clears the latch', async () => {
    const { holder, seen } = watched(fakeStore({ load: read(true) }));
    await holder.loadAtStart();
    seen.length = 0;
    await holder.rearm();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toMatchObject({ latched: false, saving: false, pending: false });
  });

  it('fires after each group change and flag change, saved or not', async () => {
    const ok = watched(fakeStore({ load: loadedFalse() }));
    await ok.holder.loadAtStart();
    ok.seen.length = 0;
    const adding = ok.holder.addGroup('g1', 0);
    expect(ok.seen.at(-1)?.groups).toEqual(['g1']); // at once
    await adding;
    const removing = ok.holder.removeGroup('g1');
    expect(ok.seen.at(-1)?.groups).toEqual([]); // at once
    await removing;
    expect(ok.seen.at(-1)?.groups).toEqual([]);
    const flag = ok.holder.setTriggerPending(true);
    expect(ok.seen.at(-1)).toMatchObject({ pending: true, latched: true });
    await flag;
    const clearing = ok.holder.setTriggerPending(false);
    expect(ok.seen.at(-1)?.pending).toBe(false); // at once
    await clearing;
    expect(ok.seen.at(-1)?.pending).toBe(false);

    const bad = watched(fakeStore({ load: loadedFalse(), changeFails: true }));
    await bad.holder.loadAtStart();
    for (const step of [() => bad.holder.addGroup('g', 0), () => bad.holder.removeGroup('g'), () => bad.holder.setTriggerPending(false)]) {
      const pendingStep = step();
      bad.seen.length = 0; // only what the failed save says counts
      await pendingStep;
      expect(bad.seen.length).toBeGreaterThan(0); // a failed save included
    }
    bad.seen.length = 0;
    await bad.holder.setTriggerPending(true);
    expect(bad.seen.length).toBeGreaterThan(0);
    expect(bad.seen.at(-1)).toMatchObject({ latched: true, saving: true, pending: true });
  });

  it('fires when a flag save finishes, with saving false', async () => {
    const { holder, seen } = watched(fakeStore({ load: loadedFalse() }));
    await holder.loadAtStart();
    const done = holder.setTriggerPending(true);
    seen.length = 0;
    await done;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toMatchObject({ saving: false, pending: true });
    const clearing = holder.setTriggerPending(false);
    seen.length = 0;
    await clearing;
    expect(seen.at(-1)).toMatchObject({ saving: false, pending: false });
  });

  it('stops after the unsubscribe', async () => {
    const { holder, seen, off } = watched(fakeStore({ load: loadedFalse() }));
    off();
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    await holder.latch();
    expect(seen).toEqual([]);
  });

  it('a listener that throws harms nothing: the others run, the change stands, and a fixed phrase is logged', async () => {
    const { holder, logs } = holderFor(fakeStore({ load: loadedFalse() }));
    let n = 0;
    holder.onStatus(() => {
      throw new Error('listener failed SECRET');
    });
    holder.onStatus(() => void n++);
    await holder.loadAtStart();
    await expect(holder.addGroup('g1', 0)).resolves.toBe(true);
    await expect(holder.setTriggerPending(true)).resolves.toBe(true);
    await expect(holder.latch()).resolves.toBe(true);
    expect(n).toBeGreaterThan(0);
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.isLatched()).toBe(true);
    expect(logs).toContain('a status listener failed');
    expect(logs.join('|')).not.toContain('SECRET');
  });
});

describe('a failed flag save is never counted as saved', () => {
  /** A store whose `setTriggerPending` fails while `failing.n > 0`; `latch` works unless told not to. */
  function flagStore(failing: { n: number }, o: { latchFails?: boolean } = {}) {
    const calls: string[] = [];
    const knowns: unknown[] = [];
    const syncKnowns: unknown[] = [];
    const store = {
      load: async () => read(false),
      latch: async (known?: unknown) => {
        calls.push('latch');
        knowns.push(known);
        if (o.latchFails) throw new Error('save failed');
      },
      rearm: async () => void calls.push('rearm'),
      setTriggerPending: async (on: boolean) => {
        calls.push(`setTriggerPending:${on}`);
        if (failing.n > 0) {
          failing.n--;
          throw new Error('save failed');
        }
      },
      addGroup: async () => undefined,
      removeGroup: async () => undefined,
      latchSync: (known?: unknown) => (calls.push('latchSync'), syncKnowns.push(known), true),
    } as unknown as LatchStore;
    return { store, calls, knowns, syncKnowns };
  }

  it('a good latch() save does not clear a flag save that is still waiting', async () => {
    const { store, calls } = flagStore({ n: 1 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await expect(holder.setTriggerPending(true)).resolves.toBe(false);
    expect(holder.saving()).toBe(true);
    await expect(holder.latch()).resolves.toBe(true); // the plain latch saved, the flag did not
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000]); // and the retry was not stopped
    timers.fire();
    await settle();
    expect(calls.filter((c) => c === 'setTriggerPending:true')).toHaveLength(2);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('the retry sends the flag again with a doubling wait until it is saved, then stops', async () => {
    const { store, calls } = flagStore({ n: 3 });
    const { holder, timers, logs } = build(store);
    await holder.loadAtStart();
    await holder.setTriggerPending(true);
    const waits: number[] = [];
    for (let i = 0; i < 2; i++) {
      waits.push(timers.fire());
      await settle();
      expect(holder.saving()).toBe(true);
    }
    waits.push(timers.fire());
    await settle();
    expect(waits).toEqual([1000, 2000, 4000]);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
    expect(calls.filter((c) => c === 'setTriggerPending:true')).toHaveLength(4);
    expect(logs.at(-1)).toBe('the latch is saved');
  });

  it('the retry also resends a cleared flag (false) until the file holds it', async () => {
    const calls: string[] = [];
    let failing = 1;
    const store = {
      load: async () => ({ ...read(true), triggerPending: true }),
      latch: async () => void calls.push('latch'),
      setTriggerPending: async (on: boolean) => {
        calls.push(`setTriggerPending:${on}`);
        if (failing-- > 0) throw new Error('save failed');
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await expect(holder.setTriggerPending(false)).resolves.toBe(false);
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000]);
    timers.fire();
    await settle();
    expect(calls.filter((c) => c === 'setTriggerPending:false')).toHaveLength(2);
    expect(calls).not.toContain('latch');
    expect(holder.saving()).toBe(false);
    expect(holder.isLatched()).toBe(true);
  });

  it('the retry sends memory\'s flag as it is then, not as it was when the save failed', async () => {
    const { store, calls } = flagStore({ n: 1 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.setTriggerPending(true); // fails
    await holder.setTriggerPending(false); // saved: the file holds false, as memory does
    expect(holder.saving()).toBe(true); // the latch save is still unsaved
    timers.fire();
    await settle();
    expect(calls).toEqual(['setTriggerPending:true', 'setTriggerPending:false', 'latch']);
    expect(holder.saving()).toBe(false);
  });

  it('a flag save that finishes after a newer one does not undo it', async () => {
    const gate = deferred();
    const store = {
      load: async () => read(false),
      latch: async () => undefined,
      setTriggerPending: async (on: boolean) => {
        if (on) await gate.promise; // the older save (true) is slow, the newer one (false) is quick
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    await holder.loadAtStart();
    const first = holder.setTriggerPending(true);
    await expect(holder.setTriggerPending(false)).resolves.toBe(true);
    gate.resolve();
    await first;
    expect(holder.triggerPending()).toBe(false);
    expect(holder.saving()).toBe(false); // the file's last write was false, as memory holds
  });

  it('saving() is true while only the flag is unsaved, and an onStatus after the failure says so', async () => {
    const { store } = flagStore({ n: 1 });
    const b = build(store);
    const seen: boolean[] = [];
    b.holder.onStatus(() => seen.push(b.holder.saving()));
    await b.holder.loadAtStart();
    await b.holder.setTriggerPending(true);
    expect(seen.at(-1)).toBe(true);
    b.timers.fire();
    await settle();
    expect(seen.at(-1)).toBe(false);
  });

  it('every latch save passes what memory holds: the flag and a copy of the groups', async () => {
    const { store, knowns } = flagStore({ n: 99 }, { latchFails: true });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    await holder.setTriggerPending(true);
    await holder.latch();
    expect(knowns.at(-1)).toEqual({ triggerPending: true, groups: ['g1'], groupIndexes: { g1: 0 } });
    await holder.addGroup('g2', 0);
    timers.fire(); // the retry's latch save passes the memory of then
    await settle();
    expect(knowns.at(-1)).toEqual({ triggerPending: true, groups: ['g1', 'g2'], groupIndexes: { g1: 0, g2: 0 } });
    (knowns.at(-1) as { groups: string[] }).groups.push('x');
    expect(holder.groups()).toEqual(['g1', 'g2']);
  });

  it('a latch() with no flag and no groups passes false and none', async () => {
    const f = fakeStore({ load: read(false) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await holder.latch();
    expect(f.knowns).toEqual([{ triggerPending: false, groups: [], groupIndexes: {} }]);
  });

  it('latch() and setTriggerPending(true) set memory before their first await', () => {
    const { holder } = holderFor(fakeStore());
    void holder.setTriggerPending(true);
    expect(holder.triggerPending()).toBe(true);
    expect(holder.isLatched()).toBe(true);
    expect(holder.saving()).toBe(true);
    const other = holderFor(fakeStore());
    void other.holder.latch();
    expect(other.holder.saving()).toBe(true);
  });

  it('flushOnQuit saves synchronously with `known` when only the flag is unsaved', async () => {
    const { store, calls, syncKnowns } = flagStore({ n: 1 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    await holder.setTriggerPending(true); // the flag save fails
    await holder.latch(); // a good latch save
    expect(calls).toContain('latch');
    expect(holder.saving()).toBe(true);
    holder.flushOnQuit();
    expect(calls.filter((c) => c === 'latchSync')).toHaveLength(1);
    expect(syncKnowns).toEqual([{ triggerPending: true, groups: ['g1'], groupIndexes: { g1: 0 } }]);
    expect(timers.armed()).toEqual([]);
  });

  it('flushOnQuit saves nothing when the latch and the flag are both saved', async () => {
    const { store, calls } = flagStore({ n: 0 });
    const { holder } = build(store);
    await holder.loadAtStart();
    await holder.setTriggerPending(true);
    holder.flushOnQuit();
    expect(calls).not.toContain('latchSync');
  });
});

/** A store whose calls are recorded, and whose group, flag and latch calls fail a set number of times; the latch answers come from `latchAnswers`, then `file`. */
function scripted(o: { add?: number; remove?: number; flag?: number; latchFails?: number; latchAnswers?: unknown[]; groups?: string[] } = {}) {
  const left = { add: o.add ?? 0, remove: o.remove ?? 0, flag: o.flag ?? 0, latch: o.latchFails ?? 0 };
  const answers = [...(o.latchAnswers ?? [])];
  const calls: string[] = [];
  const syncKnowns: unknown[] = [];
  const call = (kind: keyof typeof left, name: string): void => {
    calls.push(name);
    if (left[kind] > 0) {
      left[kind]--;
      throw new Error('save failed');
    }
  };
  const store = {
    load: async () => ({ ...read(false), groups: [...(o.groups ?? [])] }),
    latch: async () => (call('latch', 'latch'), answers.shift() ?? 'file'),
    rearm: async () => void calls.push('rearm'),
    setTriggerPending: async (on: boolean) => call('flag', `setTriggerPending:${on}`),
    addGroup: async (id: string) => call('add', `addGroup:${id}`),
    removeGroup: async (id: string) => call('remove', `removeGroup:${id}`),
    latchSync: (known?: unknown) => (calls.push('latchSync'), syncKnowns.push(known), true),
  } as unknown as LatchStore;
  return { store, calls, syncKnowns };
}

describe('a failed group save is kept and retried', () => {
  it('a failed add is sent again with a doubling wait until saved, then the loop stops', async () => {
    const { store, calls } = scripted({ add: 2 });
    const { holder, timers, logs } = build(store);
    await holder.loadAtStart();
    await expect(holder.addGroup('g1', 0)).resolves.toBe(false);
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000]);
    expect(timers.fire()).toBe(1000);
    await settle();
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([2000]);
    expect(timers.fire()).toBe(2000);
    await settle();
    expect(calls.filter((c) => c === 'addGroup:g1')).toHaveLength(3);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
    expect(logs.at(-1)).toBe('the latch is saved');
  });

  it('a failed remove is sent again too', async () => {
    const { store, calls } = scripted({ remove: 1, groups: ['g1'] });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await expect(holder.removeGroup('g1')).resolves.toBe(false);
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000]);
    timers.fire();
    await settle();
    expect(calls.filter((c) => c === 'removeGroup:g1')).toHaveLength(2);
    expect(holder.groups()).toEqual([]);
    expect(holder.saving()).toBe(false);
  });

  it('a retry that fails for one ID still tries the others', async () => {
    const { store, calls } = scripted({ add: 3 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0); // fails
    await holder.addGroup('g2', 0); // fails
    timers.fire();
    await settle();
    expect(calls).toEqual(['addGroup:g1', 'addGroup:g2', 'addGroup:g1', 'addGroup:g2']); // g1 fails again, g2 is saved
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([2000]);
  });

  it('a remove cancels an earlier unsaved add: it is not sent again', async () => {
    const { store, calls } = scripted({ add: 1 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0); // fails
    expect(holder.saving()).toBe(true);
    await expect(holder.removeGroup('g1')).resolves.toBe(true);
    expect(holder.saving()).toBe(false);
    timers.fire(); // the loop sees nothing to save and stops
    await settle();
    expect(calls).toEqual(['addGroup:g1', 'removeGroup:g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('an add cancels an earlier unsaved remove: it is not sent again', async () => {
    const { store, calls } = scripted({ remove: 1, groups: ['g1'] });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.removeGroup('g1'); // fails
    expect(holder.saving()).toBe(true);
    await expect(holder.addGroup('g1', 0)).resolves.toBe(true);
    expect(holder.saving()).toBe(false);
    timers.fire();
    await settle();
    expect(calls).toEqual(['removeGroup:g1', 'addGroup:g1']);
    expect(holder.groups()).toEqual(['g1']);
  });

  it('a call that settles late, after a newer one for the same ID, does not decide', async () => {
    let rejectRemove!: () => void;
    const slowRemove = new Promise<void>((_, reject) => {
      rejectRemove = () => reject(new Error('save failed'));
    });
    const calls: string[] = [];
    let addFails = true;
    const store = {
      load: async () => ({ ...read(false), groups: ['g1'] }),
      latch: async () => 'file',
      removeGroup: async (id: string) => {
        calls.push(`removeGroup:${id}`);
        await slowRemove;
      },
      addGroup: async (id: string) => {
        calls.push(`addGroup:${id}`);
        if (addFails) {
          addFails = false;
          throw new Error('save failed');
        }
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    const removing = holder.removeGroup('g1'); // in flight
    await expect(holder.addGroup('g1', 0)).resolves.toBe(false); // the newer call fails first
    rejectRemove();
    await expect(removing).resolves.toBe(false); // the older one fails late
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.saving()).toBe(true);
    timers.fire();
    await settle();
    expect(calls).toEqual(['removeGroup:g1', 'addGroup:g1', 'addGroup:g1']); // only the newer one is sent again
    expect(holder.saving()).toBe(false);
  });

  it('a call that fails late, after a newer one for the same ID succeeded, records nothing: no retry brings the cancelled change back', async () => {
    let rejectAdd!: () => void;
    const slowAdd = new Promise<void>((_, reject) => {
      rejectAdd = () => reject(new Error('save failed'));
    });
    const calls: string[] = [];
    const store = {
      load: async () => read(false),
      latch: async () => 'file',
      addGroup: async (id: string) => {
        calls.push(`addGroup:${id}`);
        await slowAdd;
      },
      removeGroup: async (id: string) => {
        calls.push(`removeGroup:${id}`);
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    const adding = holder.addGroup('g1', 0); // in flight
    await expect(holder.removeGroup('g1')).resolves.toBe(true); // the newer call is saved
    expect(holder.groups()).toEqual([]);
    expect(holder.saving()).toBe(false);
    rejectAdd();
    await expect(adding).resolves.toBe(false); // the older one fails late
    expect(holder.groups()).toEqual([]);
    expect(holder.saving()).toBe(false); // nothing is unsaved: the newer call decided
    expect(timers.armed()).toEqual([]); // no retry
    expect(calls).toEqual(['addGroup:g1', 'removeGroup:g1']);
  });

  it('a retry skips an ID whose change was cancelled while it ran', async () => {
    const gate = deferred();
    const calls: string[] = [];
    let n = 0;
    const store = {
      load: async () => read(false),
      latch: async () => 'file',
      addGroup: async (id: string) => {
        calls.push(`addGroup:${id}`);
        n++;
        if (n <= 2) throw new Error('save failed');
        if (n === 3) await gate.promise;
      },
      removeGroup: async (id: string) => void calls.push(`removeGroup:${id}`),
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0); // fails
    await holder.addGroup('g2', 0); // fails
    timers.fire(); // the retry: g1's add waits on the gate
    await settle();
    await expect(holder.removeGroup('g2')).resolves.toBe(true); // cancels g2's unsaved add
    gate.resolve();
    await settle();
    expect(calls).toEqual(['addGroup:g1', 'addGroup:g2', 'addGroup:g1', 'removeGroup:g2']);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('a re-arm that works keeps an unsaved group change retried, since it stopped the loop that carried it', async () => {
    const { store } = scripted({ add: 1 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0); // fails
    await holder.rearm();
    expect(holder.isLatched()).toBe(false);
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000]);
    timers.fire();
    await settle();
    expect(holder.saving()).toBe(false);
  });

  it('flushOnQuit saves synchronously with `known` when only a group change is unsaved', async () => {
    const { store, calls, syncKnowns } = scripted({ add: 1 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.latch(); // saved
    await holder.addGroup('g1', 0); // fails
    expect(holder.saving()).toBe(true);
    holder.flushOnQuit();
    expect(calls.filter((c) => c === 'latchSync')).toHaveLength(1);
    expect(syncKnowns).toEqual([{ triggerPending: false, groups: ['g1'], groupIndexes: { g1: 0 } }]);
    expect(timers.armed()).toEqual([]);
  });

  it('a group ID is never logged by the retry', async () => {
    const { store } = scripted({ add: 2 });
    const { holder, timers, logs } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('SECRET-GROUP-ID', 0);
    timers.fire();
    await settle();
    timers.fire();
    await settle();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('|')).not.toContain('SECRET-GROUP-ID');
  });
});

describe('a latch save that answers where it saved', () => {
  /** A holder with a saved flag (true) and one saved group; then `latch()`'s answer decides. */
  async function withFlagAndGroup(o: Parameters<typeof scripted>[0]) {
    const s = scripted(o);
    const b = build(s.store);
    await b.holder.loadAtStart();
    await b.holder.addGroup('g1', 0);
    await b.holder.setTriggerPending(true);
    expect(b.holder.saving()).toBe(false);
    return { ...s, ...b };
  }

  it.each([['file'], ['marker']] as const)('a `%s` answer carries the flag and the groups: nothing is left unsaved and no retry starts', async (route) => {
    const { holder, timers, calls } = await withFlagAndGroup({ latchAnswers: [route] });
    await expect(holder.latch()).resolves.toBe(true);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
    expect(calls).toEqual(['addGroup:g1', 'setTriggerPending:true', 'latch']);
  });

  it('a `removed` answer leaves the flag and the groups unsaved: a retry sends them, and then stops', async () => {
    const { holder, timers, calls, logs } = await withFlagAndGroup({ latchAnswers: ['removed'] });
    await expect(holder.latch()).resolves.toBe(true); // the latch itself is saved: a missing file reads latched
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000]);
    expect(logs).toContain('the latch file was removed with no marker written');
    timers.fire();
    await settle();
    expect(calls.slice(3)).toEqual(['setTriggerPending:true', 'addGroup:g1']);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('a `removed` answer with no flag and no groups leaves nothing unsaved', async () => {
    const s = scripted({ latchAnswers: ['removed'] });
    const { holder, timers } = build(s.store);
    await holder.loadAtStart();
    await expect(holder.latch()).resolves.toBe(true);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('a `removed` answer with only groups sends the groups, not the flag', async () => {
    const s = scripted({ latchAnswers: ['removed'] });
    const { holder, timers } = build(s.store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    await holder.latch();
    expect(holder.saving()).toBe(true);
    timers.fire();
    await settle();
    expect(s.calls).toEqual(['addGroup:g1', 'latch', 'addGroup:g1']);
    expect(holder.saving()).toBe(false);
  });

  it('a `removed` answer with only the flag sends the flag, not groups', async () => {
    const s = scripted({ latchAnswers: ['removed'] });
    const { holder, timers } = build(s.store);
    await holder.loadAtStart();
    await holder.setTriggerPending(true);
    await holder.latch();
    expect(holder.saving()).toBe(true);
    timers.fire();
    await settle();
    expect(s.calls).toEqual(['setTriggerPending:true', 'latch', 'setTriggerPending:true']);
    expect(holder.saving()).toBe(false);
  });

  it('a retry whose own latch save answers `removed` sends the flag and the groups in the same attempt', async () => {
    const { holder, timers, calls } = await withFlagAndGroup({ latchFails: 1, latchAnswers: ['removed'] });
    await expect(holder.latch()).resolves.toBe(false);
    expect(timers.armed()).toEqual([1000]);
    timers.fire();
    await settle();
    expect(calls.slice(3)).toEqual(['latch', 'setTriggerPending:true', 'addGroup:g1']); // after the failed save: the retry's latch, then the rest
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('after a `removed` answer, the quit flush carries the flag and the groups', async () => {
    const { holder, timers, syncKnowns } = await withFlagAndGroup({ latchAnswers: ['removed'] });
    await holder.latch();
    holder.flushOnQuit();
    expect(syncKnowns).toEqual([{ triggerPending: true, groups: ['g1'], groupIndexes: { g1: 0 } }]);
    expect(timers.armed()).toEqual([]);
  });
});

describe('a flag save and a listener that changes the flag', () => {
  it('a listener that sets the flag during a clearing save is not overwritten by that older save', async () => {
    const written: boolean[] = [];
    const store = {
      load: async () => ({ ...read(true), triggerPending: true }),
      latch: async () => 'file',
      setTriggerPending: async (on: boolean) => void written.push(on),
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    await holder.loadAtStart();
    let nested = false;
    holder.onStatus(() => {
      if (nested || holder.triggerPending()) return;
      nested = true;
      void holder.setTriggerPending(true); // a trigger fires while the clearing save starts
    });
    await holder.setTriggerPending(false);
    await settle();
    expect(holder.triggerPending()).toBe(true);
    expect(written.at(-1)).toBe(true); // the file's last write is memory's value
    expect(holder.saving()).toBe(false);
  });
});

describe('a re-arm and the flag, with no counter change', () => {
  it("a refused re-arm (memory's flag is true) leaves the retry and its wait alone", async () => {
    const { store } = scripted({ flag: 2 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.setTriggerPending(true); // fails: the retry is armed at 1 s
    timers.fire();
    await settle(); // fails again: the next wait is 2 s
    expect(timers.armed()).toEqual([2000]);
    await expect(holder.rearm()).rejects.toThrow('a trigger is still pending');
    expect(timers.armed()).toEqual([2000]);
  });

  it('setTriggerPending(true) and then (false) during a re-arm still stops it: a trigger came in between', async () => {
    const save = deferred();
    const store = {
      load: async () => read(true),
      latch: async () => 'file',
      rearm: () => save.promise,
      setTriggerPending: async () => undefined,
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    await holder.loadAtStart();
    const rejected = expect(holder.rearm()).rejects.toThrow('the latch was set again during the re-arm');
    await settle();
    await holder.setTriggerPending(true);
    await holder.setTriggerPending(false);
    save.resolve();
    await rejected;
    expect(holder.isLatched()).toBe(true);
    expect(holder.triggerPending()).toBe(false);
  });

  it('a flag that turns true during a re-arm through a background reload still stops it', async () => {
    const save = deferred();
    const reads = [read(true, 'unreadable'), { ...read(true), triggerPending: true }];
    const calls: string[] = [];
    const store = {
      load: async () => (reads.length > 1 ? reads.shift() : reads[0]),
      latch: async () => 'file',
      rearm: () => save.promise,
      setTriggerPending: async (on: boolean) => void calls.push(`setTriggerPending:${on}`),
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    const rejected = expect(holder.rearm()).rejects.toThrow('a trigger is still pending');
    await settle();
    timers.fire(); // the reload: the file says a trigger is pending
    await settle();
    expect(holder.triggerPending()).toBe(true);
    save.resolve();
    await rejected;
    expect(holder.isLatched()).toBe(true);
    expect(holder.triggerPending()).toBe(true);
    expect(calls).toContain('setTriggerPending:true'); // the re-arm wrote it false: it is saved again
  });

  it('a re-arm that works leaves nothing unsaved when it wrote a flag clear that had failed before', async () => {
    const store = {
      load: async () => ({ ...read(true), triggerPending: true }),
      latch: async () => 'file',
      rearm: async () => undefined,
      setTriggerPending: async () => Promise.reject(new Error('save failed')),
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await expect(holder.setTriggerPending(false)).resolves.toBe(false);
    expect(holder.saving()).toBe(true);
    await holder.rearm(); // the store's re-arm wrote the flag false
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });
});

describe('a retry that began, and a save that began during it', () => {
  it('goes on for a latch save that began during the attempt and failed', async () => {
    const gate = deferred();
    let n = 0;
    const store = {
      load: async () => read(false),
      latch: async () => {
        n++;
        if (n === 2) await gate.promise; // the retry waits
        else throw new Error('save failed'); // the first save, and the latch() made during the retry
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.latch(); // fails
    timers.fire();
    await settle(); // the retry waits on the gate
    await expect(holder.latch()).resolves.toBe(false);
    gate.resolve();
    await settle();
    expect(holder.saving()).toBe(true); // the retry covered its own claim only
    expect(timers.armed()).toEqual([2000]); // and the loop goes on for the newer save
  });
});

describe('an unreadable start with a store that refuses changes until it can read, as the real one does', () => {
  /** The file starts unreadable: reads say so and `setTriggerPending`, `addGroup` and `removeGroup` throw until `state.readable` is set. */
  function refusing(file: { groups: string[]; triggerPending: boolean }) {
    const state = { readable: false, file: { groups: [...file.groups], triggerPending: file.triggerPending } };
    const calls: string[] = [];
    const refuse = (): void => {
      if (!state.readable) throw new Error('the saved latch could not be read');
    };
    const store = {
      load: async () => {
        calls.push('load');
        return state.readable ? { latched: true, triggerPending: state.file.triggerPending, groups: [...state.file.groups] } : read(true, 'unreadable');
      },
      latch: async () => (calls.push('latch'), 'marker'),
      rearm: async () => undefined,
      setTriggerPending: async (on: boolean) => {
        calls.push(`setTriggerPending:${on}`);
        refuse();
        state.file.triggerPending = on;
      },
      addGroup: async (id: string) => {
        calls.push(`addGroup:${id}`);
        refuse();
        if (!state.file.groups.includes(id)) state.file.groups.push(id);
      },
      removeGroup: async (id: string) => {
        calls.push(`removeGroup:${id}`);
        refuse();
        state.file.groups = state.file.groups.filter((g) => g !== id);
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    return { store, state, calls };
  }

  it('an add the store refused is merged by the reload, and then saved by the retry', async () => {
    const f = refusing({ groups: ['old'], triggerPending: false });
    const { holder, timers } = build(f.store);
    await holder.loadAtStart();
    expect(timers.armed()).toEqual([1000]); // the reload
    await expect(holder.addGroup('new', 0)).resolves.toBe(false); // refused: the file is unreadable
    expect(holder.groups()).toEqual(['new']);
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000, 1000]); // the reload and the retry
    f.state.readable = true;
    timers.fire(); // the reload: the file's groups, plus the add
    await settle();
    expect(holder.groups()).toEqual(['old', 'new']);
    expect(f.state.file.groups).toEqual(['old']); // the add is still not in the file
    expect(holder.saving()).toBe(true);
    timers.fire(); // the retry
    await settle();
    expect(f.state.file.groups).toEqual(['old', 'new']);
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('a remove and a flag the store refused are merged by the reload, and then saved by the retry', async () => {
    const f = refusing({ groups: ['old', 'keep'], triggerPending: false });
    const { holder, timers } = build(f.store);
    await holder.loadAtStart();
    await expect(holder.removeGroup('old')).resolves.toBe(false);
    await expect(holder.setTriggerPending(true)).resolves.toBe(false);
    expect(holder.saving()).toBe(true);
    f.state.readable = true;
    timers.fire(); // the reload
    await settle();
    expect(holder.groups()).toEqual(['keep']);
    expect(holder.triggerPending()).toBe(true);
    expect(f.state.file).toEqual({ groups: ['old', 'keep'], triggerPending: false });
    expect(holder.saving()).toBe(true);
    timers.fire(); // the retry
    await settle();
    expect(f.state.file).toEqual({ groups: ['keep'], triggerPending: true });
    expect(holder.saving()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('while the file stays unreadable the changes are tried again, and nothing is dropped', async () => {
    const f = refusing({ groups: [], triggerPending: false });
    const { holder, timers } = build(f.store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    const adds = (): number => f.calls.filter((c) => c === 'addGroup:g1').length;
    expect(adds()).toBe(1);
    timers.fire(); // the reload: still unreadable
    await settle();
    timers.fire(); // the retry: refused
    await settle();
    expect(adds()).toBe(2);
    expect(holder.saving()).toBe(true);
    expect(holder.groups()).toEqual(['g1']);
  });
});

describe('an unreadable start-up read is read again in the background', () => {
  /** A store whose reads come from `reads` in turn (the last one repeats); the rest works. */
  function reading(reads: unknown[]) {
    const queue = [...reads];
    const calls: string[] = [];
    const store = {
      load: async () => {
        calls.push('load');
        return queue.length > 1 ? queue.shift() : queue[0];
      },
      latch: async () => void calls.push('latch'),
      rearm: async () => void calls.push('rearm'),
      setTriggerPending: async () => undefined,
      addGroup: async () => undefined,
      removeGroup: async () => undefined,
      latchSync: () => true,
    } as unknown as LatchStore;
    return { store, calls };
  }
  const readable = (o: Partial<Read> = {}) => ({ ...read(true), ...o });

  it('reads again at 1 s, doubling, until a read is not unreadable, then merges its groups and flag and stops', async () => {
    const { store, calls } = reading([read(true, 'unreadable'), read(true, 'unreadable'), read(true, 'unreadable'), readable({ groups: ['g1', 'g2'], triggerPending: true })]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    expect(timers.armed()).toEqual([1000]);
    expect(holder.groups()).toEqual([]);
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      waits.push(timers.fire());
      await settle();
    }
    expect(waits).toEqual([1000, 2000, 4000]);
    expect(calls.filter((c) => c === 'load')).toHaveLength(4);
    expect(holder.groups()).toEqual(['g1', 'g2']);
    expect(holder.triggerPending()).toBe(true);
    expect(timers.armed()).toEqual([]);
  });

  it('the wait is capped at 30 s', async () => {
    const { store } = reading([read(true, 'unreadable')]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      waits.push(timers.fire());
      await settle();
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });

  it('a read that throws is tried again', async () => {
    const queue: unknown[] = [read(true, 'unreadable'), 'throw', readable({ groups: ['g1'] })];
    const store = {
      load: async () => {
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next === 'throw') throw new Error('x');
        return next;
      },
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    timers.fire();
    await settle();
    expect(timers.armed()).toEqual([2000]);
    timers.fire();
    await settle();
    expect(holder.groups()).toEqual(['g1']);
  });

  it('the groups are the file\'s, plus the adds and minus the removes made meanwhile; the flag is either', async () => {
    const { store } = reading([read(true, 'unreadable'), readable({ groups: ['g1', 'g2'], triggerPending: false })]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('n', 0);
    await holder.removeGroup('g1');
    await holder.setTriggerPending(true);
    timers.fire();
    await settle();
    expect(holder.groups()).toEqual(['g2', 'n']);
    expect(holder.triggerPending()).toBe(true); // memory's true stays, though the file said false
  });

  it('the file\'s true flag turns memory\'s false to true', async () => {
    const { store } = reading([read(true, 'unreadable'), readable({ triggerPending: true })]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    expect(holder.triggerPending()).toBe(false);
    timers.fire();
    await settle();
    expect(holder.triggerPending()).toBe(true);
    expect(holder.saving()).toBe(false); // the file holds it
  });

  it('a flag in memory that the file did not hold is saved after the reload', async () => {
    const calls: string[] = [];
    const reads = [read(true, 'unreadable'), readable({ triggerPending: false })];
    const store = {
      load: async () => (reads.length > 1 ? reads.shift() : reads[0]),
      latch: async () => undefined,
      setTriggerPending: async (on: boolean) => {
        calls.push(`setTriggerPending:${on}`);
        if (calls.length === 1) throw new Error('save failed');
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.setTriggerPending(true); // fails; the retry is armed beside the reload
    expect(holder.saving()).toBe(true);
    expect(timers.armed()).toEqual([1000, 1000]);
    timers.fire(); // the reload
    await settle();
    timers.fire(); // the retry
    await settle();
    expect(calls).toEqual(['setTriggerPending:true', 'setTriggerPending:true']);
    expect(holder.saving()).toBe(false);
  });

  it('never changes the latch: it stays latched whatever the file says, and onChange stays quiet', async () => {
    const { store } = reading([read(true, 'unreadable'), readable({ latched: false })]);
    const { holder, timers } = build(store);
    const told: boolean[] = [];
    holder.onChange((l) => told.push(l));
    await holder.loadAtStart();
    timers.fire();
    await settle();
    expect(holder.isLatched()).toBe(true);
    expect(told).toEqual([]);
  });

  it('fires onStatus after the reload, with what it merged', async () => {
    const { store } = reading([read(true, 'unreadable'), readable({ groups: ['g1'], triggerPending: true })]);
    const b = build(store);
    const seen: { groups: string[]; pending: boolean }[] = [];
    b.holder.onStatus(() => seen.push({ groups: b.holder.groups(), pending: b.holder.triggerPending() }));
    await b.holder.loadAtStart();
    seen.length = 0;
    b.timers.fire();
    await settle();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toEqual({ groups: ['g1'], pending: true });
  });

  it('a read that is not unreadable at the start does not start a reload', async () => {
    const { store } = reading([readable({ groups: ['g1'] })]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    expect(timers.armed()).toEqual([]);
  });

  it('flushOnQuit stops the reloads, and a load that ends after the quit starts none', async () => {
    const { store, calls } = reading([read(true, 'unreadable')]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    expect(timers.armed()).toEqual([1000]);
    holder.flushOnQuit();
    expect(timers.armed()).toEqual([]);
    expect(calls.filter((c) => c === 'load')).toHaveLength(1);

    const gate = deferred();
    const slow = {
      load: async () => (await gate.promise, read(true, 'unreadable')),
      latchSync: () => true,
    } as unknown as LatchStore;
    const b = build(slow);
    const loading = b.holder.loadAtStart();
    b.holder.flushOnQuit();
    gate.resolve();
    await loading;
    expect(b.timers.armed()).toEqual([]);
  });

  it('a reload in flight when the quit comes changes nothing', async () => {
    const gate = deferred();
    let n = 0;
    const store = {
      load: async () => {
        if (n++ === 0) return read(true, 'unreadable');
        await gate.promise;
        return readable({ groups: ['late'] });
      },
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    timers.fire();
    await settle();
    holder.flushOnQuit();
    gate.resolve();
    await settle();
    expect(holder.groups()).toEqual([]);
  });

  it('logs only fixed phrases, never a group ID', async () => {
    const { store } = reading([read(true, 'unreadable'), readable({ groups: ['SECRET-GROUP-ID'] })]);
    const { holder, timers, logs } = build(store);
    await holder.loadAtStart();
    timers.fire();
    await settle();
    expect(holder.groups()).toEqual(['SECRET-GROUP-ID']);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('|')).not.toContain('SECRET-GROUP-ID');
  });
});

describe('the exchange index of each group (Kenning\'s decision 39)', () => {
  const loaded = (o: Partial<Read> & { groupIndexes?: unknown } = {}) => ({ ...read(false), ...o });

  it('addGroup passes its index to the store and holds it: groupIndex and savedGroupIndexes report it', async () => {
    const f = fakeStore({ load: loaded() });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await expect(holder.addGroup('g1', 2)).resolves.toBe(true);
    await expect(holder.addGroup('g2', 3)).resolves.toBe(true);
    expect(f.addIndexes).toEqual([2, 3]);
    expect(holder.groupIndex('g1')).toBe(2);
    expect(holder.groupIndex('g2')).toBe(3);
    expect(holder.savedGroupIndexes()).toEqual({ g1: 2, g2: 3 });
    expect(holder.groups()).toEqual(['g1', 'g2']);
  });

  it('an index that is not a whole number from 0 to 1000 is refused without a change, and nothing reaches the store', async () => {
    const f = fakeStore({ load: loaded() });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    for (const bad of [-1, 1001, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', null, undefined, {}]) {
      await expect(holder.addGroup('g1', bad as unknown as number)).resolves.toBe(false);
    }
    expect(holder.groups()).toEqual([]);
    expect(f.calls).toEqual(['load']);
    await expect(holder.addGroup('g1', 1000)).resolves.toBe(true);
    expect(holder.groups()).toEqual(['g1']);
  });

  it('groupIndex is undefined for an ID that is not held, and after its removal', async () => {
    const { holder } = holderFor(fakeStore({ load: loaded() }));
    await holder.loadAtStart();
    expect(holder.groupIndex('g1')).toBeUndefined();
    await holder.addGroup('g1', 2);
    await holder.removeGroup('g1');
    expect(holder.groupIndex('g1')).toBeUndefined();
    expect(holder.savedGroupIndexes()).toEqual({});
  });

  it('an ID already held is refused on another index (an ID never changes index); on its own index it is saved again', async () => {
    const f = fakeStore({ load: loaded() });
    const { holder, logs } = holderFor(f);
    await holder.loadAtStart();
    await holder.addGroup('g1', 2);
    await expect(holder.addGroup('g1', 3)).resolves.toBe(false);
    expect(holder.groupIndex('g1')).toBe(2);
    await expect(holder.addGroup('g1', 2)).resolves.toBe(true);
    expect(f.addIndexes).toEqual([2, 2]);
    expect(logs).toEqual(['an order group was reported on another exchange index than the one held; refused']);
  });

  it('the file read at start gives each ID its index; a read with no groupIndexes at all gives no ID an index (version 1 is mapped by the store, not here)', async () => {
    const a = holderFor(fakeStore({ load: loaded({ groups: ['g1', 'g2'], groupIndexes: { g1: 2, g2: 3 } }) }));
    await a.holder.loadAtStart();
    expect(a.holder.groupIndex('g1')).toBe(2);
    expect(a.holder.groupIndex('g2')).toBe(3);
    expect(a.holder.savedGroupIndexes()).toEqual({ g1: 2, g2: 3 });
    const b = holderFor(fakeStore({ load: loaded({ groups: ['g1', 'g2'] }) }));
    await b.holder.loadAtStart();
    expect(b.holder.groups()).toEqual(['g1', 'g2']);
    expect(b.holder.groupIndex('g1')).toBeUndefined();
    expect(b.holder.savedGroupIndexes()).toEqual({});
  });

  it('a read whose index for an ID differs from memory keeps the file index and logs a fixed line without the ID', async () => {
    let open!: (v: unknown) => void;
    const gate = new Promise<unknown>((res) => {
      open = res;
    });
    const f = fakeStore({ load: loaded() });
    f.store.load = () => gate as never;
    const { holder, logs } = holderFor(f);
    const start = holder.loadAtStart();
    await holder.addGroup('SECRET-GROUP-ID', 2);
    open(loaded({ groups: ['SECRET-GROUP-ID'], groupIndexes: { 'SECRET-GROUP-ID': 3 } }));
    await start;
    expect(holder.groupIndex('SECRET-GROUP-ID')).toBe(3);
    expect(logs).toContain('the saved latch holds an order group on another exchange index than memory; the file index is kept');
    expect(logs.join('|')).not.toContain('SECRET-GROUP-ID');
  });

  describe('the real store joined to the real holder', () => {
    const DIR = 'C:/fake/improvedbroccoli';
    const FILE = `${DIR}/${latchFileName('production', true)}`;
    const memoryIo = (files: Record<string, string>): LatchFileIo => {
      const miss = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
      return {
        readFile: async (p) => files[p] ?? Promise.reject(miss()),
        writeFile: async (p, t) => void (files[p] = t),
        rename: async (a, b) => {
          files[b] = files[a]!;
          delete files[a];
        },
        unlink: async (p) => (p in files ? void delete files[p] : Promise.reject(miss())),
        readFileSync: (p) => {
          if (!(p in files)) throw miss();
          return files[p]!;
        },
        writeFileSync: (p, t) => void (files[p] = t),
        unlinkSync: (p) => void delete files[p],
      };
    };
    const holderOn = (files: Record<string, string>) =>
      build(createLatchStore({ dir: DIR, fs: memoryIo(files), environment: 'production', synthetic: true, sleep: async () => {}, startTimer: () => () => {} })).holder;

    it('an add on index 3 is read back by a fresh store and holder on the same file with that index', async () => {
      const files: Record<string, string> = { [FILE]: '{"version":2,"latched":false,"triggerPending":false,"groups":[],"groupIndexes":{}}\n' };
      const first = holderOn(files);
      await first.loadAtStart();
      await expect(first.addGroup('g', 3)).resolves.toBe(true);
      const second = holderOn(files);
      await second.loadAtStart();
      expect(second.groupIndex('g')).toBe(3);
      expect(second.savedGroupIndexes()).toEqual({ g: 3 });
    });

    it('a version-1 file is read with every ID on index 0', async () => {
      const files: Record<string, string> = { [FILE]: '{"version":1,"latched":false,"triggerPending":false,"groups":["g"]}\n' };
      const holder = holderOn(files);
      await holder.loadAtStart();
      expect(holder.groupIndex('g')).toBe(0);
      expect(holder.savedGroupIndexes()).toEqual({ g: 0 });
    });
  });

  it('an ID the read gives no valid index (in a map that is there) is held with none: groupIndex is undefined, and it is left out of what is passed on', async () => {
    const f = fakeStore({ load: loaded({ groups: ['g1', 'g2', 'g3', 'g4'], groupIndexes: { g1: 2, g2: -1, g3: '0' } }) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    expect(holder.groups()).toEqual(['g1', 'g2', 'g3', 'g4']);
    expect(holder.groupIndex('g1')).toBe(2);
    for (const g of ['g2', 'g3', 'g4']) expect(holder.groupIndex(g)).toBeUndefined();
    expect(holder.savedGroupIndexes()).toEqual({ g1: 2 });
    for (const odd of ['x', 5, null, [0]]) {
      const h = holderFor(fakeStore({ load: loaded({ groups: ['g1'], groupIndexes: odd }) }));
      await h.holder.loadAtStart();
      expect(h.holder.groupIndex('g1')).toBeUndefined();
    }
  });

  it('savedGroupIndexes leaves out an add that is unsaved (in flight or failed), like savedGroups, and has it once saved', async () => {
    const o = { load: loaded({ groups: ['g1'], groupIndexes: { g1: 0 } }), changeFails: true };
    const { holder, timers } = holderFor(fakeStore(o));
    await holder.loadAtStart();
    await expect(holder.addGroup('g2', 3)).resolves.toBe(false);
    expect(holder.groupIndex('g2')).toBe(3); // held in memory at once
    expect(holder.savedGroupIndexes()).toEqual({ g1: 0 });
    o.changeFails = false;
    timers.fire();
    await settle();
    expect(holder.savedGroupIndexes()).toEqual({ g1: 0, g2: 3 });
  });

  it('a failed save keeps the index: a latch save carries it, and the background retry sends it again', async () => {
    const o = { load: loaded(), changeFails: true };
    const f = fakeStore(o);
    const { holder, timers } = holderFor(f);
    await holder.loadAtStart();
    await holder.addGroup('g1', 3);
    await holder.latch(); // its save passes memory's groups and indexes
    expect(f.knowns.at(-1)).toEqual({ triggerPending: false, groups: ['g1'], groupIndexes: { g1: 3 } });
    o.changeFails = false;
    timers.fire();
    await settle();
    expect(f.addIndexes).toEqual([3, 3]);
    expect(holder.saving()).toBe(false);
  });

  it('a latch save that answered removed sends each group again with its own index', async () => {
    const s = scripted({ latchAnswers: ['removed'] });
    const sent: unknown[] = [];
    const store = s.store as unknown as { addGroup: (id: string, i: number) => Promise<void> };
    const first = store.addGroup;
    store.addGroup = async (id, i) => (sent.push([id, i]), first(id, i));
    const { holder, timers } = build(s.store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 2);
    await holder.addGroup('g2', 3);
    await holder.latch();
    sent.length = 0;
    timers.fire();
    await settle();
    expect(sent).toEqual([
      ['g1', 2],
      ['g2', 3],
    ]);
    expect(holder.saving()).toBe(false);
  });

  it('an add with no known index is never sent to the store: it stays unsaved', async () => {
    const s = scripted({ latchAnswers: ['removed'] });
    (s.store as unknown as { load: () => Promise<unknown> }).load = async () => ({ ...read(false), groups: ['g1'], groupIndexes: {} });
    const { holder, timers } = build(s.store);
    await holder.loadAtStart();
    await holder.latch(); // `removed`: every group is unsaved again
    timers.fire();
    await settle();
    expect(s.calls.filter((c) => c.startsWith('addGroup'))).toEqual([]);
    expect(holder.saving()).toBe(true);
  });

  it("a read for an ID added meanwhile: the file's index wins, and an ID the file lacks keeps its own", async () => {
    const gate = deferred();
    const store = {
      load: async () => (await gate.promise, loaded({ groups: ['a', 'b'], groupIndexes: { a: 0, b: 2 } })),
      addGroup: async () => undefined,
      latch: async () => undefined,
      latchSync: () => true,
    } as unknown as LatchStore;
    const { holder } = build(store);
    const loading = holder.loadAtStart();
    await holder.addGroup('b', 3);
    await holder.addGroup('n', 3);
    gate.resolve();
    await loading;
    expect(holder.groups()).toEqual(['a', 'b', 'n']);
    expect(holder.savedGroupIndexes()).toEqual({ a: 0, b: 2, n: 3 });
  });

  it('a group an unreadable start could not read is given its index by the background reload', async () => {
    const reads = [read(true, 'unreadable'), { ...read(true), groups: ['g1'], groupIndexes: { g1: 2 } }];
    const store = { load: async () => (reads.length > 1 ? reads.shift() : reads[0]), latchSync: () => true } as unknown as LatchStore;
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    expect(holder.groupIndex('g1')).toBeUndefined();
    timers.fire();
    await settle();
    expect(holder.groupIndex('g1')).toBe(2);
  });
});

/** main.ts needs Electron, so its wiring is pinned by reading it, comments left out. */
describe('main.ts wiring of the latch', () => {
  const stripped = readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n');

  it('init takes `latched` from the holder, read at every fork', () => {
    const init = stripped.match(/init:\s*\{\s*type:\s*'init'[^}]*\}/)?.[0] ?? '';
    expect(init).toMatch(/latched:\s*latchHolder\?\.isLatched\(\) \?\? true\b/);
  });

  it('the latch is sent to the core after its ready', () => {
    const ready = stripped.match(/case 'ready':[\s\S]*?break;/)?.[0] ?? '';
    expect(ready).toMatch(/supervisor\.send\(\{\s*type:\s*'latch',\s*latched:\s*latchHolder\?\.isLatched\(\) \?\? true\s*\}\)/);
    expect(ready.indexOf("type: 'latch'")).toBeGreaterThan(ready.indexOf('onCoreReady'));
  });

  it('a change is sent to the core, and the holder is loaded before the core starts', () => {
    expect(stripped).toMatch(/holder\.onChange\(\(latched\) => \{[^}]*supervisor\.send\(\{ type: 'latch', latched \}\);\s*\}\)/);
    const load = stripped.indexOf('await holder.loadAtStart()');
    expect(load).toBeGreaterThan(0);
    expect(load).toBeLessThan(stripped.indexOf('supervisor.start()'));
  });

  it('the store uses the node io that flushes, and is built only inside the holder', () => {
    expect(stripped).toMatch(/import \{ createNodeLatchFileIo \} from '\.\/latch-node-io';/);
    expect(stripped).toMatch(/createLatchStore\(\{[^}]*fs: createNodeLatchFileIo\(\)/);
    expect(stripped.match(/createLatchStore\(/g)).toHaveLength(1);
    expect(stripped).toMatch(/store: createLatchStore\(/);
  });

  it("flushOnQuit is on the quit path: the coordinator's exit, before the process ends", () => {
    // The exit and a failed start both end through releaseWhatIsHeld(), which ends with the latch's last save (kill-switch-ipc.test.ts pins its order).
    const from = stripped.indexOf('function releaseWhatIsHeld(): void {');
    const to = stripped.indexOf('const coordinator = new ShutdownCoordinator', from);
    expect(from).toBeGreaterThan(-1);
    const release = stripped.slice(from, to).replace(/\s+/g, ' ').trim();
    expect(release.endsWith('latchHolder?.flushOnQuit(); }')).toBe(true);
    const exit = stripped.match(/exit: \(\) => \{[\s\S]*?app\.exit\(0\);/)?.[0] ?? '';
    expect(exit).toContain('releaseWhatIsHeld();');
    expect(exit.indexOf('releaseWhatIsHeld();')).toBeLessThan(exit.indexOf('app.exit(0)'));
  });

  it('quitBegun() is checked again after the load, before the window and the core start', () => {
    const load = stripped.indexOf('await holder.loadAtStart()');
    const check = stripped.indexOf('if (quitBegun())', load);
    expect(check).toBeGreaterThan(load);
    expect(check).toBeLessThan(stripped.indexOf('startDesktopKeys({'));
    expect(check).toBeLessThan(stripped.indexOf('supervisor.start()'));
    expect(stripped.slice(check, check + 200)).toMatch(/return;/);
  });
});
