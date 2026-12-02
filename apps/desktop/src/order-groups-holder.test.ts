import { describe, expect, it } from 'vitest';
import { createOrderGroupsHolder } from './order-groups-holder';
import { createOrderGroupsStore, type OrderGroupsRead, type OrderGroupsStore } from './order-groups-file';
import type { StateFileIo } from './state-file';

type Read = OrderGroupsRead;
/** A read of a file holding `groups`, each on index 0 unless `indexes` says otherwise. */
const file = (groups: string[] = [], indexes: Record<string, unknown> = {}, notice?: Read['notice']): Read => ({
  groups,
  groupIndexes: { ...Object.fromEntries(groups.map((g) => [g, 0])), ...indexes } as Record<string, number>,
  ...(notice ? { notice } : {}),
});
const unreadable = (): Read => ({ groups: [], groupIndexes: {}, notice: 'unreadable' });

/** A store whose calls are recorded: `changeFails` makes `add` and `remove` answer false (not saved), `rejects` makes them reject. */
function fakeStore(o: { load?: unknown; throws?: boolean; changeFails?: boolean; rejects?: boolean } = {}) {
  const calls: string[] = [];
  const addIndexes: unknown[] = [];
  const store: OrderGroupsStore = {
    load: async () => {
      calls.push('load');
      if (o.throws) throw new Error('load failed');
      return ('load' in o ? o.load : file()) as Read;
    },
    add: async (id, exchangeIndex) => {
      calls.push(`add:${id}`);
      addIndexes.push(exchangeIndex);
      if (o.rejects) throw new Error('save failed');
      return !o.changeFails;
    },
    remove: async (id) => {
      calls.push(`remove:${id}`);
      if (o.rejects) throw new Error('save failed');
      return !o.changeFails;
    },
    setMarginGroup: async (id) => {
      calls.push(`margin:${id}`);
      if (o.rejects) throw new Error('save failed');
      return !o.changeFails;
    },
  };
  return { store, calls, addIndexes };
}

/** A store whose `add`, `remove` and `setMarginGroup` answer false (not saved) a set number of times, then true; the file holds `groups` and `margin`. */
function scripted(o: { add?: number; remove?: number; margin?: number; groups?: string[]; marginGroup?: string } = {}) {
  const left = { add: o.add ?? 0, remove: o.remove ?? 0, margin: o.margin ?? 0 };
  const calls: string[] = [];
  const call = (kind: keyof typeof left, name: string): boolean => {
    calls.push(name);
    if (left[kind] > 0) {
      left[kind]--;
      return false;
    }
    return true;
  };
  const store: OrderGroupsStore = {
    load: async () => ({ ...file([...(o.groups ?? [])]), ...(o.marginGroup === undefined ? {} : { marginGroup: o.marginGroup }) }),
    add: async (id) => call('add', `add:${id}`),
    remove: async (id) => call('remove', `remove:${id}`),
    setMarginGroup: async (id) => call('margin', `margin:${id}`),
  };
  return { store, calls };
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

const build = (store: OrderGroupsStore) => {
  const logs: string[] = [];
  const timers = fakeTimers();
  return { holder: createOrderGroupsHolder({ store, log: (l) => logs.push(l), setTimer: timers.setTimer, clearTimer: timers.clearTimer }), logs, timers };
};
const holderFor = (f: { store: OrderGroupsStore }) => build(f.store);

/** A promise settled by hand. */
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const SAVED = 'order groups: saved';
const NOT_SAVED = 'order groups: a change could not be saved; trying again';

describe('the start-up load', () => {
  it('starts with no groups, before any load', () => {
    const { holder } = holderFor(fakeStore());
    expect(holder.groups()).toEqual([]);
    expect(holder.savedGroups()).toEqual([]);
    expect(holder.savedGroupIndexes()).toEqual({});
  });

  it("keeps the file's groups, oldest first, as saved", async () => {
    const { holder, logs, timers } = holderFor(fakeStore({ load: file(['g2', 'g1']) }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual(['g2', 'g1']);
    expect(holder.savedGroups()).toEqual(['g2', 'g1']);
    expect(logs).toEqual([]);
    expect(timers.armed()).toEqual([]);
  });

  it.each([
    ['missing', 'order groups: no saved file; starting with none'],
    ['unreadable', 'order groups: the saved file could not be read; reading it again in the background'],
    ['damaged', 'order groups: the saved file is damaged'],
  ] as const)('a %s read gives no groups and logs a fixed phrase', async (notice, line) => {
    const { holder, logs } = holderFor(fakeStore({ load: file([], {}, notice) }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual([]);
    expect(logs).toEqual([line]);
  });

  it.each([['missing'], ['damaged']] as const)('a %s read that carries groups keeps them, and is not read again', async (notice) => {
    const { holder, timers } = holderFor(fakeStore({ load: file(['g1'], {}, notice) }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([]); // only an unreadable read is read again
  });

  it('a load that throws keeps none, logs a fixed phrase, and never rejects', async () => {
    const { holder, logs, timers } = holderFor(fakeStore({ throws: true }));
    await expect(holder.loadAtStart()).resolves.toBeUndefined();
    expect(holder.groups()).toEqual([]);
    expect(logs).toEqual(['order groups: the saved file could not be loaded']);
    expect(timers.armed()).toEqual([]);
  });

  it.each([[undefined], [null], [{}], [{ groups: 'g1' }]])('an answer that is not a read (%j) leaves them empty', async (answer) => {
    const { holder } = holderFor(fakeStore({ load: answer }));
    await holder.loadAtStart();
    expect(holder.groups()).toEqual([]);
  });

  it("a change made while the load reads is merged in: the file's groups, plus the adds, minus the removes", async () => {
    const gate = deferred();
    const f = fakeStore();
    f.store.load = async () => (await gate.promise, file(['old', 'gone']));
    const { holder } = holderFor(f);
    const loading = holder.loadAtStart();
    await holder.addGroup('new', 0);
    await holder.removeGroup('gone');
    gate.resolve();
    await loading;
    expect(holder.groups()).toEqual(['old', 'new']);
  });

  it('a group added then removed during the load is not there, and one removed then added again is', async () => {
    const gate = deferred();
    const f = fakeStore();
    f.store.load = async () => (await gate.promise, file(['a', 'b']));
    const { holder } = holderFor(f);
    const loading = holder.loadAtStart();
    await holder.addGroup('x', 0);
    await holder.removeGroup('x');
    await holder.removeGroup('a');
    await holder.addGroup('a', 0);
    gate.resolve();
    await loading;
    expect(holder.groups()).toEqual(['a', 'b']); // `a` keeps its place: the add cancels the remove
  });

  it('a second call does nothing', async () => {
    const f = fakeStore({ load: file(['g1']) });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await holder.removeGroup('g1');
    await holder.loadAtStart(); // would bring g1 back if it read the store
    expect(f.calls).toEqual(['load', 'remove:g1']);
    expect(holder.groups()).toEqual([]);
  });

  it('two calls at once read the store once', async () => {
    const f = fakeStore();
    const { holder } = holderFor(f);
    await Promise.all([holder.loadAtStart(), holder.loadAtStart()]);
    expect(f.calls).toEqual(['load']);
  });
});

describe('the groups', () => {
  it('groups() returns a copy', async () => {
    const { holder } = holderFor(fakeStore({ load: file(['g1']) }));
    await holder.loadAtStart();
    const first = holder.groups();
    first.push('x');
    first.length = 0;
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.groups()).not.toBe(holder.groups());
  });

  it('savedGroups(): a group the file held at load is in it, and an add that was saved is', async () => {
    const { holder } = holderFor(fakeStore({ load: file(['g2', 'g1']) }));
    expect(holder.savedGroups()).toEqual([]);
    await holder.loadAtStart();
    expect(holder.savedGroups()).toEqual(['g2', 'g1']);
    await expect(holder.addGroup('g3', 0)).resolves.toBe(true);
    expect(holder.savedGroups()).toEqual(['g2', 'g1', 'g3']);
  });

  it('savedGroups(): an add whose save failed is not in it until the background retry saves it; groups() has it at once', async () => {
    const o = { load: file(['g1']), changeFails: true };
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
    expect(holder.savedGroups()).toEqual(['g1', 'g2']);
    expect(timers.armed()).toEqual([]);
  });

  it('savedGroups(): an add whose save is still in flight is not in it', async () => {
    const f = fakeStore({ load: file(['g1']) });
    const gate = deferred<boolean>();
    f.store.add = () => gate.promise;
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    const adding = holder.addGroup('g2', 0);
    expect(holder.groups()).toEqual(['g1', 'g2']);
    expect(holder.savedGroups()).toEqual(['g1']);
    gate.resolve(true);
    await expect(adding).resolves.toBe(true);
    expect(holder.savedGroups()).toEqual(['g1', 'g2']);
  });

  it('savedGroups(): a removed group is not in it, whether or not the removal was saved', async () => {
    const o = { load: file(['g1', 'g2', 'g3']), changeFails: false };
    const { holder } = holderFor(fakeStore(o));
    await holder.loadAtStart();
    await holder.removeGroup('g1');
    expect(holder.savedGroups()).toEqual(['g2', 'g3']);
    o.changeFails = true;
    await expect(holder.removeGroup('g2')).resolves.toBe(false);
    expect(holder.savedGroups()).toEqual(['g3']);
  });

  it('savedGroups(): keeps the order of groups() and skips only the unsaved ones', async () => {
    const o = { load: file(['g3', 'g1']), changeFails: false };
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
    const { holder } = holderFor(fakeStore({ load: file(['g1']) }));
    await holder.loadAtStart();
    const first = holder.savedGroups();
    first.push('x');
    first.length = 0;
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(holder.savedGroups()).not.toBe(holder.savedGroups());
    expect(holder.groups()).toEqual(['g1']);
  });

  it('addGroup and removeGroup change memory at once, then the file, and say whether it was saved', async () => {
    const f = fakeStore({ load: file() });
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
    expect(f.calls.filter((c) => c !== 'load')).toEqual(['add:g1', 'add:g1', 'add:g2', 'remove:g1', 'remove:nope']);
  });

  it('a failed save of a change resolves false, never rejects, memory keeps the change, and a fixed phrase is logged', async () => {
    const { holder, logs } = holderFor(fakeStore({ load: file(['g1']), changeFails: true }));
    await holder.loadAtStart();
    await expect(holder.addGroup('g2', 0)).resolves.toBe(false);
    expect(holder.groups()).toEqual(['g1', 'g2']);
    await expect(holder.removeGroup('g1')).resolves.toBe(false);
    expect(holder.groups()).toEqual(['g2']);
    expect(logs).toEqual([NOT_SAVED, NOT_SAVED]);
  });

  it('a store that rejects is taken as not saved: false, never a rejection, and the change is retried', async () => {
    const o = { load: file(), rejects: true };
    const f = fakeStore(o);
    const { holder, timers } = holderFor(f);
    await holder.loadAtStart();
    await expect(holder.addGroup('g1', 0)).resolves.toBe(false);
    await expect(holder.removeGroup('g0')).resolves.toBe(false);
    expect(holder.savedGroups()).toEqual([]);
    expect(timers.armed()).toEqual([1000]);
    o.rejects = false;
    timers.fire();
    await settle();
    expect(f.calls.filter((c) => c !== 'load')).toEqual(['add:g1', 'remove:g0', 'add:g1', 'remove:g0']);
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('a group ID is never logged', async () => {
    const { holder, logs } = holderFor(fakeStore({ load: file(), changeFails: true }));
    await holder.loadAtStart();
    await holder.addGroup('SECRET-GROUP-ID', 0);
    await holder.removeGroup('SECRET-GROUP-ID');
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('|')).not.toContain('SECRET-GROUP-ID');
  });

  it('an ID that is not a non-empty string is refused without a change', async () => {
    const f = fakeStore({ load: file() });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    await expect(holder.addGroup('', 0)).resolves.toBe(false);
    await expect(holder.addGroup(7 as unknown as string, 0)).resolves.toBe(false);
    await expect(holder.removeGroup('')).resolves.toBe(false);
    await expect(holder.removeGroup(7 as unknown as string)).resolves.toBe(false);
    expect(holder.groups()).toEqual([]);
    expect(f.calls).toEqual(['load']);
  });

  it('a logger that throws changes nothing', async () => {
    const timers = fakeTimers();
    const holder = createOrderGroupsHolder({
      store: fakeStore({ load: file([], {}, 'missing'), changeFails: true }).store,
      log: () => {
        throw new Error('log failed');
      },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await expect(holder.loadAtStart()).resolves.toBeUndefined();
    await expect(holder.addGroup('g1', 0)).resolves.toBe(false);
    expect(holder.groups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([1000]);
  });
});

describe('onStatus', () => {
  /** A holder with a status listener that records the groups and the saved groups at each call. */
  function watched(f: { store: OrderGroupsStore }) {
    const b = holderFor(f);
    const seen: { groups: string[]; saved: string[] }[] = [];
    const off = b.holder.onStatus(() => seen.push({ groups: b.holder.groups(), saved: b.holder.savedGroups() }));
    return { ...b, seen, off };
  }

  it('fires after the start-up load, with what it loaded', async () => {
    const { holder, seen } = watched(fakeStore({ load: file(['g1']) }));
    await holder.loadAtStart();
    expect(seen.at(-1)).toEqual({ groups: ['g1'], saved: ['g1'] });
  });

  it('fires after each change at once, and again when its save settles, saved or not', async () => {
    const o = { load: file(), changeFails: false };
    const { holder, seen } = watched(fakeStore(o));
    await holder.loadAtStart();
    seen.length = 0;
    const adding = holder.addGroup('g1', 0);
    expect(seen.at(-1)).toEqual({ groups: ['g1'], saved: [] }); // at once, not saved yet
    await adding;
    expect(seen.at(-1)).toEqual({ groups: ['g1'], saved: ['g1'] });
    const removing = holder.removeGroup('g1');
    expect(seen.at(-1)?.groups).toEqual([]); // at once
    await removing;
    o.changeFails = true;
    for (const step of [() => holder.addGroup('g', 0), () => holder.removeGroup('g')]) {
      const pending = step();
      seen.length = 0; // only what the failed save says counts
      await pending;
      expect(seen.length).toBeGreaterThan(0);
    }
  });

  it('fires when the retry saves, with the add now saved', async () => {
    const { store } = scripted({ add: 1 });
    const { holder, seen, timers } = watched({ store });
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    seen.length = 0;
    timers.fire();
    await settle();
    expect(seen.at(-1)).toEqual({ groups: ['g1'], saved: ['g1'] });
  });

  it('fires when a retry fails too', async () => {
    const { store } = scripted({ add: 2 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    let n = 0;
    holder.onStatus(() => void n++);
    timers.fire();
    await settle();
    expect(n).toBeGreaterThan(0);
    expect(holder.savedGroups()).toEqual([]);
  });

  it('stops after the unsubscribe', async () => {
    const { holder, seen, off } = watched(fakeStore({ load: file() }));
    off();
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    await holder.removeGroup('g1');
    expect(seen).toEqual([]);
  });

  it('a listener that throws harms nothing: the others run, the change stands, and a fixed phrase is logged', async () => {
    const { holder, logs } = holderFor(fakeStore({ load: file() }));
    let n = 0;
    holder.onStatus(() => {
      throw new Error('listener failed SECRET');
    });
    holder.onStatus(() => void n++);
    await holder.loadAtStart();
    await expect(holder.addGroup('g1', 0)).resolves.toBe(true);
    expect(n).toBeGreaterThan(0);
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(logs).toContain('order groups: a status listener failed');
    expect(logs.join('|')).not.toContain('SECRET');
  });
});

describe('a failed save is kept and retried', () => {
  it('a failed add is sent again with a doubling wait until saved, then the loop stops and logs', async () => {
    const { store, calls } = scripted({ add: 2 });
    const { holder, timers, logs } = build(store);
    await holder.loadAtStart();
    await expect(holder.addGroup('g1', 0)).resolves.toBe(false);
    expect(timers.armed()).toEqual([1000]);
    expect(timers.fire()).toBe(1000);
    await settle();
    expect(holder.savedGroups()).toEqual([]);
    expect(timers.armed()).toEqual([2000]);
    expect(timers.fire()).toBe(2000);
    await settle();
    expect(calls.filter((c) => c === 'add:g1')).toHaveLength(3);
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([]);
    expect(logs.at(-1)).toBe(SAVED);
    expect(logs.filter((l) => l === NOT_SAVED)).toHaveLength(1); // the retry's own failures are not logged each time
  });

  it('the wait is capped at 30 s', async () => {
    const { store, calls } = scripted({ add: 9 }); // the first save and eight retries fail, the ninth retry works
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      waits.push(timers.fire());
      await settle();
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(calls.filter((c) => c === 'add:g1')).toHaveLength(9);
    expect(timers.armed()).toEqual([30000]);
    timers.fire();
    await settle();
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('after a retry saved, a later failed save starts a new loop at 1 s', async () => {
    const seq = [false, true, false];
    const f = fakeStore({ load: file() });
    f.store.add = async () => seq.shift() === true;
    const { holder, timers } = holderFor(f);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    timers.fire();
    await settle();
    expect(timers.armed()).toEqual([]);
    await holder.addGroup('g2', 0);
    expect(timers.armed()).toEqual([1000]);
  });

  it('a second failed save while retrying starts no second loop', async () => {
    const { store } = scripted({ add: 99 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    await holder.addGroup('g2', 0);
    expect(timers.armed()).toEqual([1000]);
  });

  it('a failed remove is sent again too', async () => {
    const { store, calls } = scripted({ remove: 1, groups: ['g1'] });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await expect(holder.removeGroup('g1')).resolves.toBe(false);
    expect(timers.armed()).toEqual([1000]);
    timers.fire();
    await settle();
    expect(calls.filter((c) => c === 'remove:g1')).toHaveLength(2);
    expect(holder.groups()).toEqual([]);
    expect(timers.armed()).toEqual([]);
  });

  it('a retry that fails for one ID still tries the others', async () => {
    const { store, calls } = scripted({ add: 3 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0); // fails
    await holder.addGroup('g2', 0); // fails
    timers.fire();
    await settle();
    expect(calls).toEqual(['add:g1', 'add:g2', 'add:g1', 'add:g2']); // g1 fails again, g2 is saved
    expect(holder.savedGroups()).toEqual(['g2']);
    expect(timers.armed()).toEqual([2000]);
  });

  it('a remove cancels an earlier unsaved add: it is not sent again', async () => {
    const { store, calls } = scripted({ add: 1 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0); // fails
    await expect(holder.removeGroup('g1')).resolves.toBe(true);
    timers.fire(); // the loop sees nothing to save and stops
    await settle();
    expect(calls).toEqual(['add:g1', 'remove:g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('an add cancels an earlier unsaved remove: it is not sent again', async () => {
    const { store, calls } = scripted({ remove: 1, groups: ['g1'] });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.removeGroup('g1'); // fails
    await expect(holder.addGroup('g1', 0)).resolves.toBe(true);
    timers.fire();
    await settle();
    expect(calls).toEqual(['remove:g1', 'add:g1']);
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('a call that fails late, after a newer one for the same ID failed, does not decide: only the newer one is sent again', async () => {
    const slowRemove = deferred<boolean>();
    const calls: string[] = [];
    let addFails = true;
    const store: OrderGroupsStore = {
      load: async () => file(['g1']),
      setMarginGroup: async () => true,
      remove: async (id) => (calls.push(`remove:${id}`), slowRemove.promise),
      add: async (id) => {
        calls.push(`add:${id}`);
        const ok = !addFails;
        addFails = false;
        return ok;
      },
    };
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    const removing = holder.removeGroup('g1'); // in flight
    await expect(holder.addGroup('g1', 0)).resolves.toBe(false); // the newer call fails first
    slowRemove.resolve(false);
    await expect(removing).resolves.toBe(false); // the older one fails late
    expect(holder.groups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([1000]);
    timers.fire();
    await settle();
    expect(calls).toEqual(['remove:g1', 'add:g1', 'add:g1']); // only the newer one is sent again
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('a call that fails late, after a newer one for the same ID was saved, records nothing: no retry brings the cancelled change back', async () => {
    const slowAdd = deferred<boolean>();
    const calls: string[] = [];
    const store: OrderGroupsStore = {
      load: async () => file(),
      add: async (id) => (calls.push(`add:${id}`), slowAdd.promise),
      setMarginGroup: async () => true,
      remove: async (id) => (calls.push(`remove:${id}`), true),
    };
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    const adding = holder.addGroup('g1', 0); // in flight
    await expect(holder.removeGroup('g1')).resolves.toBe(true); // the newer call is saved
    expect(holder.groups()).toEqual([]);
    slowAdd.resolve(false);
    await expect(adding).resolves.toBe(false); // the older one fails late
    expect(holder.groups()).toEqual([]);
    expect(timers.armed()).toEqual([]); // no retry: the newer call decided
    expect(calls).toEqual(['add:g1', 'remove:g1']);
  });

  it('a call saved late, after a newer one for the same ID failed, does not clear it: the newer one is sent again', async () => {
    const slowAdd = deferred<boolean>();
    const calls: string[] = [];
    let removeFails = true;
    const store: OrderGroupsStore = {
      load: async () => file(),
      add: async (id) => (calls.push(`add:${id}`), slowAdd.promise),
      setMarginGroup: async () => true,
      remove: async (id) => {
        calls.push(`remove:${id}`);
        const ok = !removeFails;
        removeFails = false;
        return ok;
      },
    };
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    const adding = holder.addGroup('g1', 0); // in flight
    await expect(holder.removeGroup('g1')).resolves.toBe(false); // the newer call fails
    slowAdd.resolve(true);
    await expect(adding).resolves.toBe(true); // the older one is saved late
    expect(holder.groups()).toEqual([]);
    expect(timers.armed()).toEqual([1000]);
    timers.fire();
    await settle();
    expect(calls).toEqual(['add:g1', 'remove:g1', 'remove:g1']); // the remove is sent again, so the file ends without g1
    expect(timers.armed()).toEqual([]);
  });

  it('a retry skips an ID whose change was cancelled while it ran', async () => {
    const gate = deferred<boolean>();
    const calls: string[] = [];
    let n = 0;
    const store: OrderGroupsStore = {
      load: async () => file(),
      add: async (id) => {
        calls.push(`add:${id}`);
        n++;
        if (n <= 2) return false;
        if (n === 3) return gate.promise;
        return true;
      },
      setMarginGroup: async () => true,
      remove: async (id) => (calls.push(`remove:${id}`), true),
    };
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0); // fails
    await holder.addGroup('g2', 0); // fails
    timers.fire(); // the retry: g1's add waits on the gate
    await settle();
    await expect(holder.removeGroup('g2')).resolves.toBe(true); // cancels g2's unsaved add
    gate.resolve(true);
    await settle();
    expect(calls).toEqual(['add:g1', 'add:g2', 'add:g1', 'remove:g2']);
    expect(holder.savedGroups()).toEqual(['g1']);
    expect(timers.armed()).toEqual([]);
  });

  it('stop() ends the retry, and a save that fails after it starts none', async () => {
    const { store, calls } = scripted({ add: 99 });
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    expect(timers.armed()).toEqual([1000]);
    holder.stop();
    expect(timers.armed()).toEqual([]);
    await expect(holder.addGroup('g2', 0)).resolves.toBe(false); // memory and one save, no retry
    expect(holder.groups()).toEqual(['g1', 'g2']);
    expect(timers.armed()).toEqual([]);
    expect(calls).toEqual(['add:g1', 'add:g2']);
  });

  it('a retry in flight when stop() comes arms no next one', async () => {
    const gate = deferred<boolean>();
    let n = 0;
    const f = fakeStore({ load: file() });
    f.store.add = async () => (n++ === 0 ? false : gate.promise);
    const { holder, timers } = holderFor(f);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    timers.fire(); // the retry's add waits on the gate
    await settle();
    holder.stop();
    gate.resolve(false);
    await settle();
    expect(timers.armed()).toEqual([]);
  });

  it('stop() never throws, even when a timer cannot be cleared, and a second call is harmless', async () => {
    const timers = fakeTimers();
    const holder = createOrderGroupsHolder({
      store: scripted({ add: 1 }).store,
      log: () => undefined,
      setTimer: timers.setTimer,
      clearTimer: () => {
        throw new Error('clear failed');
      },
    });
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    expect(() => holder.stop()).not.toThrow();
    expect(() => holder.stop()).not.toThrow();
    timers.fire(); // the stale timer runs: it is a stopped loop's, so it sends nothing
    await settle();
    expect(holder.savedGroups()).toEqual([]);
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

describe('an unreadable start with a store that refuses changes until it can read', () => {
  /** The file starts unreadable: reads say so, and `add` and `remove` answer false until `state.readable` is set. */
  function refusing(groups: string[]) {
    const state = { readable: false, groups: [...groups] };
    const calls: string[] = [];
    const store: OrderGroupsStore = {
      load: async () => {
        calls.push('load');
        return state.readable ? file([...state.groups]) : unreadable();
      },
      add: async (id) => {
        calls.push(`add:${id}`);
        if (!state.readable) return false;
        if (!state.groups.includes(id)) state.groups.push(id);
        return true;
      },
      setMarginGroup: async () => true,
      remove: async (id) => {
        calls.push(`remove:${id}`);
        if (!state.readable) return false;
        state.groups = state.groups.filter((g) => g !== id);
        return true;
      },
    };
    return { store, state, calls };
  }

  it('an add the store refused is merged by the reload, and then saved by the retry', async () => {
    const f = refusing(['old']);
    const { holder, timers } = build(f.store);
    await holder.loadAtStart();
    expect(timers.armed()).toEqual([1000]); // the reload
    await expect(holder.addGroup('new', 0)).resolves.toBe(false); // refused: the file is unreadable
    expect(holder.groups()).toEqual(['new']);
    expect(holder.savedGroups()).toEqual([]);
    expect(timers.armed()).toEqual([1000, 1000]); // the reload and the retry
    f.state.readable = true;
    timers.fire(); // the reload: the file's groups, plus the add
    await settle();
    expect(holder.groups()).toEqual(['old', 'new']);
    expect(holder.savedGroups()).toEqual(['old']);
    expect(f.state.groups).toEqual(['old']); // the add is still not in the file
    timers.fire(); // the retry
    await settle();
    expect(f.state.groups).toEqual(['old', 'new']);
    expect(holder.savedGroups()).toEqual(['old', 'new']);
    expect(timers.armed()).toEqual([]);
  });

  it('a remove the store refused is merged by the reload, and then saved by the retry', async () => {
    const f = refusing(['old', 'keep']);
    const { holder, timers } = build(f.store);
    await holder.loadAtStart();
    await expect(holder.removeGroup('old')).resolves.toBe(false);
    f.state.readable = true;
    timers.fire(); // the reload
    await settle();
    expect(holder.groups()).toEqual(['keep']);
    expect(f.state.groups).toEqual(['old', 'keep']);
    timers.fire(); // the retry
    await settle();
    expect(f.state.groups).toEqual(['keep']);
    expect(timers.armed()).toEqual([]);
  });

  it('while the file stays unreadable the changes are tried again, and nothing is dropped', async () => {
    const f = refusing([]);
    const { holder, timers } = build(f.store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 0);
    const adds = (): number => f.calls.filter((c) => c === 'add:g1').length;
    expect(adds()).toBe(1);
    timers.fire(); // the reload: still unreadable
    await settle();
    timers.fire(); // the retry: refused
    await settle();
    expect(adds()).toBe(2);
    expect(holder.groups()).toEqual(['g1']);
    expect(holder.savedGroups()).toEqual([]);
    expect(timers.armed().length).toBe(2); // the reload and the retry, both still going
  });
});

describe('an unreadable start-up read is read again in the background', () => {
  /** A store whose reads come from `reads` in turn (the last one repeats); its changes are saved. */
  function reading(reads: unknown[]) {
    const queue = [...reads];
    const calls: string[] = [];
    const store: OrderGroupsStore = {
      load: async () => {
        calls.push('load');
        return (queue.length > 1 ? queue.shift() : queue[0]) as Read;
      },
      add: async () => true,
      setMarginGroup: async () => true,
      remove: async () => true,
    };
    return { store, calls };
  }

  it('reads again at 1 s, doubling, until a read is not unreadable, then merges its groups and stops', async () => {
    const { store, calls } = reading([unreadable(), unreadable(), unreadable(), file(['g1', 'g2'])]);
    const { holder, timers, logs } = build(store);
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
    expect(holder.savedGroups()).toEqual(['g1', 'g2']);
    expect(timers.armed()).toEqual([]);
    expect(logs.at(-1)).toBe('order groups: the saved file could now be read');
  });

  it('the wait is capped at 30 s', async () => {
    const { store } = reading([unreadable()]);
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
    const queue: unknown[] = [unreadable(), 'throw', file(['g1'])];
    const store: OrderGroupsStore = {
      load: async () => {
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next === 'throw') throw new Error('x');
        return next as Read;
      },
      add: async () => true,
      setMarginGroup: async () => true,
      remove: async () => true,
    };
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    timers.fire();
    await settle();
    expect(timers.armed()).toEqual([2000]);
    timers.fire();
    await settle();
    expect(holder.groups()).toEqual(['g1']);
  });

  it("the groups are the file's, plus the adds and minus the removes made meanwhile", async () => {
    const { store } = reading([unreadable(), file(['g1', 'g2'])]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('n', 0);
    await holder.removeGroup('g1');
    timers.fire();
    await settle();
    expect(holder.groups()).toEqual(['g2', 'n']);
  });

  it('fires onStatus after the reload, with what it merged', async () => {
    const { store } = reading([unreadable(), file(['g1'])]);
    const b = build(store);
    const seen: string[][] = [];
    b.holder.onStatus(() => seen.push(b.holder.groups()));
    await b.holder.loadAtStart();
    seen.length = 0;
    b.timers.fire();
    await settle();
    expect(seen.at(-1)).toEqual(['g1']);
  });

  it('a read that is not unreadable at the start does not start a reload', async () => {
    const { store } = reading([file(['g1'])]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    expect(timers.armed()).toEqual([]);
  });

  it('stop() ends the reloads, and a load that ends after it starts none', async () => {
    const { store, calls } = reading([unreadable()]);
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    expect(timers.armed()).toEqual([1000]);
    holder.stop();
    expect(timers.armed()).toEqual([]);
    expect(calls.filter((c) => c === 'load')).toHaveLength(1);

    const gate = deferred();
    const slow: OrderGroupsStore = { load: async () => (await gate.promise, unreadable()), add: async () => true, remove: async () => true, setMarginGroup: async () => true };
    const b = build(slow);
    const loading = b.holder.loadAtStart();
    b.holder.stop();
    gate.resolve();
    await loading;
    expect(b.timers.armed()).toEqual([]);
  });

  it('a reload in flight when stop() comes changes nothing', async () => {
    const gate = deferred();
    let n = 0;
    const store: OrderGroupsStore = {
      load: async () => {
        if (n++ === 0) return unreadable();
        await gate.promise;
        return file(['late']);
      },
      add: async () => true,
      setMarginGroup: async () => true,
      remove: async () => true,
    };
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    timers.fire();
    await settle();
    holder.stop();
    gate.resolve();
    await settle();
    expect(holder.groups()).toEqual([]);
    expect(timers.armed()).toEqual([]);
  });

  it('logs only fixed phrases, never a group ID', async () => {
    const { store } = reading([unreadable(), file(['SECRET-GROUP-ID'])]);
    const { holder, timers, logs } = build(store);
    await holder.loadAtStart();
    timers.fire();
    await settle();
    expect(holder.groups()).toEqual(['SECRET-GROUP-ID']);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('|')).not.toContain('SECRET-GROUP-ID');
  });
});

describe("the exchange index of each group (Kenning's decision 39)", () => {
  it('addGroup passes its index to the store and holds it: groupIndex and savedGroupIndexes report it', async () => {
    const f = fakeStore({ load: file() });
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
    const f = fakeStore({ load: file() });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    for (const bad of [-1, 1001, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', null, undefined, {}]) {
      await expect(holder.addGroup('g1', bad as unknown as number)).resolves.toBe(false);
    }
    expect(holder.groups()).toEqual([]);
    expect(f.calls).toEqual(['load']);
    await expect(holder.addGroup('g1', 1000)).resolves.toBe(true);
    await expect(holder.addGroup('g0', 0)).resolves.toBe(true);
    expect(holder.groups()).toEqual(['g1', 'g0']);
  });

  it('groupIndex is undefined for an ID that is not held, and after its removal', async () => {
    const { holder } = holderFor(fakeStore({ load: file() }));
    await holder.loadAtStart();
    expect(holder.groupIndex('g1')).toBeUndefined();
    await holder.addGroup('g1', 2);
    await holder.removeGroup('g1');
    expect(holder.groupIndex('g1')).toBeUndefined();
    expect(holder.savedGroupIndexes()).toEqual({});
  });

  it('an ID already held is refused on another index (an ID never changes index); on its own index it is saved again', async () => {
    const f = fakeStore({ load: file() });
    const { holder, logs } = holderFor(f);
    await holder.loadAtStart();
    await holder.addGroup('SECRET-GROUP-ID', 2);
    await expect(holder.addGroup('SECRET-GROUP-ID', 3)).resolves.toBe(false);
    expect(holder.groupIndex('SECRET-GROUP-ID')).toBe(2);
    await expect(holder.addGroup('SECRET-GROUP-ID', 2)).resolves.toBe(true);
    expect(f.addIndexes).toEqual([2, 2]);
    expect(logs).toEqual(['order groups: an order group was reported on another exchange index than the one held; refused']);
  });

  it('the file read at start gives each ID its index; a read with no groupIndexes at all gives no ID an index', async () => {
    const a = holderFor(fakeStore({ load: file(['g1', 'g2'], { g1: 2, g2: 3 }) }));
    await a.holder.loadAtStart();
    expect(a.holder.groupIndex('g1')).toBe(2);
    expect(a.holder.groupIndex('g2')).toBe(3);
    expect(a.holder.savedGroupIndexes()).toEqual({ g1: 2, g2: 3 });
    const b = holderFor(fakeStore({ load: { groups: ['g1', 'g2'] } }));
    await b.holder.loadAtStart();
    expect(b.holder.groups()).toEqual(['g1', 'g2']);
    expect(b.holder.groupIndex('g1')).toBeUndefined();
    expect(b.holder.savedGroupIndexes()).toEqual({});
  });

  it('a read whose index for an ID differs from memory keeps the file index and logs a fixed line without the ID', async () => {
    const gate = deferred<Read>();
    const f = fakeStore();
    f.store.load = () => gate.promise;
    const { holder, logs } = holderFor(f);
    const start = holder.loadAtStart();
    await holder.addGroup('SECRET-GROUP-ID', 2);
    gate.resolve(file(['SECRET-GROUP-ID'], { 'SECRET-GROUP-ID': 3 }));
    await start;
    expect(holder.groupIndex('SECRET-GROUP-ID')).toBe(3);
    expect(logs).toContain('order groups: the saved file holds an order group on another exchange index than memory; the file index is kept');
    expect(logs.join('|')).not.toContain('SECRET-GROUP-ID');
  });

  it("an add the store refused, the file holding the ID on another index, is sent again on the file's index once a read gives it", async () => {
    const gate = deferred<Read>();
    const sent: unknown[] = [];
    const store: OrderGroupsStore = {
      load: () => gate.promise,
      // the file holds g on index 3: an add on any other index is refused
      add: async (id, i) => (sent.push([id, i]), i === 3),
      setMarginGroup: async () => true,
      remove: async () => true,
    };
    const { holder, timers } = build(store);
    const start = holder.loadAtStart();
    await expect(holder.addGroup('g', 2)).resolves.toBe(false);
    gate.resolve(file(['g'], { g: 3 }));
    await start;
    expect(holder.groupIndex('g')).toBe(3);
    expect(holder.savedGroups()).toEqual([]); // the add is still waiting for its retry
    timers.fire();
    await settle();
    expect(sent).toEqual([
      ['g', 2],
      ['g', 3],
    ]);
    expect(holder.savedGroupIndexes()).toEqual({ g: 3 });
    expect(timers.armed()).toEqual([]);
  });

  it('an ID the read gives no valid index (in a map that is there) is held with none: groupIndex is undefined, and it is left out of what is passed on', async () => {
    const f = fakeStore({ load: { groups: ['g1', 'g2', 'g3', 'g4'], groupIndexes: { g1: 2, g2: -1, g3: '0' } } });
    const { holder } = holderFor(f);
    await holder.loadAtStart();
    expect(holder.groups()).toEqual(['g1', 'g2', 'g3', 'g4']);
    expect(holder.groupIndex('g1')).toBe(2);
    for (const g of ['g2', 'g3', 'g4']) expect(holder.groupIndex(g)).toBeUndefined();
    expect(holder.savedGroupIndexes()).toEqual({ g1: 2 });
    for (const odd of ['x', 5, null, [0]]) {
      const h = holderFor(fakeStore({ load: { groups: ['g1'], groupIndexes: odd } }));
      await h.holder.loadAtStart();
      expect(h.holder.groupIndex('g1')).toBeUndefined();
    }
  });

  it('savedGroupIndexes leaves out an add that is unsaved (in flight or failed), like savedGroups, and has it once saved', async () => {
    const o = { load: file(['g1']), changeFails: true };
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

  it('a failed save keeps the index: the background retry sends it again with it', async () => {
    const o = { load: file(), changeFails: true };
    const f = fakeStore(o);
    const { holder, timers } = holderFor(f);
    await holder.loadAtStart();
    await holder.addGroup('g1', 3);
    o.changeFails = false;
    timers.fire();
    await settle();
    expect(f.addIndexes).toEqual([3, 3]);
    expect(timers.armed()).toEqual([]);
  });

  it('an add the file gives no index is never sent to the store: it stays unsaved', async () => {
    const reads: Read[] = [unreadable(), { groups: ['g1'], groupIndexes: {} }];
    const calls: string[] = [];
    const store: OrderGroupsStore = {
      load: async () => (reads.length > 1 ? reads.shift()! : reads[0]!),
      add: async (id) => (calls.push(`add:${id}`), false),
      setMarginGroup: async () => true,
      remove: async () => true,
    };
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    await holder.addGroup('g1', 2); // refused: the file is unreadable
    timers.fire(); // the reload: the file holds g1 with no index
    await settle();
    expect(holder.groupIndex('g1')).toBeUndefined();
    timers.fire(); // the retry
    await settle();
    expect(calls).toEqual(['add:g1']); // only the first, before the reload
    expect(holder.savedGroups()).toEqual([]);
  });

  it("a read for an ID added meanwhile: the file's index wins, and an ID the file lacks keeps its own", async () => {
    const gate = deferred();
    const f = fakeStore();
    f.store.load = async () => (await gate.promise, file(['a', 'b'], { a: 0, b: 2 }));
    const { holder } = holderFor(f);
    const loading = holder.loadAtStart();
    await holder.addGroup('b', 3);
    await holder.addGroup('n', 3);
    gate.resolve();
    await loading;
    expect(holder.groups()).toEqual(['a', 'b', 'n']);
    expect(holder.savedGroupIndexes()).toEqual({ a: 0, b: 2, n: 3 });
  });

  describe('the real store joined to the real holder', () => {
    const memoryIo = (files: Record<string, string>): StateFileIo => {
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
      build(createOrderGroupsStore({ dir: 'C:/fake/improvedbroccoli', io: memoryIo(files), environment: 'production', synthetic: true, retryMs: 0 })).holder;

    it('an add on index 3 and a remove are read back by a fresh store and holder on the same file', async () => {
      const files: Record<string, string> = {};
      const first = holderOn(files);
      await first.loadAtStart();
      await expect(first.addGroup('g', 3)).resolves.toBe(true);
      await expect(first.addGroup('h', 0)).resolves.toBe(true);
      await expect(first.removeGroup('h')).resolves.toBe(true);
      const second = holderOn(files);
      await second.loadAtStart();
      expect(second.groups()).toEqual(['g']);
      expect(second.groupIndex('g')).toBe(3);
      expect(second.savedGroupIndexes()).toEqual({ g: 3 });
    });
  });

  it('a group an unreadable start could not read is given its index by the background reload', async () => {
    const reads: Read[] = [unreadable(), file(['g1'], { g1: 2 })];
    const store: OrderGroupsStore = { load: async () => (reads.length > 1 ? reads.shift()! : reads[0]!), add: async () => true, remove: async () => true, setMarginGroup: async () => true };
    const { holder, timers } = build(store);
    await holder.loadAtStart();
    expect(holder.groupIndex('g1')).toBeUndefined();
    timers.fire();
    await settle();
    expect(holder.groupIndex('g1')).toBe(2);
  });
});

describe('the margin group (decision 40, 83a)', () => {
  const MARGIN_NOT_SAVED = 'order groups: the margin group could not be saved; trying again';
  /** A read of a file holding `groups` and the margin group `margin`. */
  const withMargin = (margin: unknown, groups: string[] = [], notice?: Read['notice']): Read => ({ ...file(groups, {}, notice), marginGroup: margin as string });

  /** A store whose `setMarginGroup` calls each wait for the test's answer (`sets[i].answer(true)`); its reads give `load`. */
  function manualStore(load: Read = file()) {
    const sets: { id: string | undefined; answer: (saved: boolean) => void }[] = [];
    const store: OrderGroupsStore = {
      load: async () => load,
      add: async () => true,
      remove: async () => true,
      setMarginGroup: (id) => new Promise<boolean>((resolve) => sets.push({ id, answer: resolve })),
    };
    return { store, sets };
  }

  describe('the start-up load', () => {
    it('starts with none, before any load', () => {
      const { holder } = holderFor(fakeStore());
      expect(holder.marginGroup()).toBeUndefined();
      expect(holder.savedMarginGroup()).toBeUndefined();
    });

    it("keeps the file's margin group, as saved", async () => {
      const { holder, logs } = build(scripted({ groups: ['g1'], marginGroup: 'm1' }).store);
      await holder.loadAtStart();
      expect(holder.marginGroup()).toBe('m1');
      expect(holder.savedMarginGroup()).toBe('m1');
      expect(holder.savedGroups()).toEqual(['g1']);
      expect(logs).toEqual([]);
    });

    it('a read with none (a version 1 file, a missing or damaged one) gives none', async () => {
      for (const read of [file(['g1']), file([], {}, 'missing'), file([], {}, 'damaged')]) {
        const { holder } = holderFor(fakeStore({ load: read }));
        await holder.loadAtStart();
        expect(holder.marginGroup()).toBeUndefined();
        expect(holder.savedMarginGroup()).toBeUndefined();
      }
    });

    it('a margin group in the read that is not of a group ID form is taken as none', async () => {
      for (const bad of ['', 'm 1', 'm'.repeat(201), 5, null, {}, ['m1']]) {
        const { holder } = holderFor(fakeStore({ load: withMargin(bad, ['g1']) }));
        await holder.loadAtStart();
        expect(holder.marginGroup()).toBeUndefined();
        expect(holder.groups()).toEqual(['g1']);
      }
    });

    it("a set made while the load reads is kept over the file's, with a fixed line naming no ID", async () => {
      const gate = deferred();
      const f = fakeStore();
      f.store.load = async () => (await gate.promise, withMargin('mfile'));
      const { holder, logs } = holderFor(f);
      const loading = holder.loadAtStart();
      await expect(holder.setMarginGroup('mnew')).resolves.toBe(true);
      gate.resolve();
      await loading;
      expect(holder.marginGroup()).toBe('mnew');
      expect(holder.savedMarginGroup()).toBe('mnew');
      expect(logs).toEqual(['order groups: the saved file holds another margin group than the one set since the start; the one set is kept']);
    });

    it('a set made while the load reads, the file holding the same one or none, writes no line', async () => {
      for (const read of [withMargin('mnew'), file()]) {
        const gate = deferred();
        const f = fakeStore();
        f.store.load = async () => (await gate.promise, read);
        const { holder, logs } = holderFor(f);
        const loading = holder.loadAtStart();
        await holder.setMarginGroup('mnew');
        gate.resolve();
        await loading;
        expect(holder.marginGroup()).toBe('mnew');
        expect(logs).toEqual([]);
      }
    });

    it("an unreadable start: a set the store refused is kept over the file's by the reload, and then saved by the retry", async () => {
      const state = { readable: false, margin: 'mfile' as string | undefined };
      const calls: string[] = [];
      const store: OrderGroupsStore = {
        load: async () => (state.readable ? withMargin(state.margin) : unreadable()),
        add: async () => true,
        remove: async () => true,
        setMarginGroup: async (id) => {
          calls.push(`margin:${id}`);
          if (!state.readable) return false;
          state.margin = id;
          return true;
        },
      };
      const { holder, timers, logs } = build(store);
      await holder.loadAtStart();
      expect(holder.marginGroup()).toBeUndefined();
      await expect(holder.setMarginGroup('mnew')).resolves.toBe(false); // refused: the file is unreadable
      expect(holder.marginGroup()).toBe('mnew');
      expect(holder.savedMarginGroup()).toBeUndefined();
      expect(timers.armed()).toEqual([1000, 1000]); // the reload and the retry
      state.readable = true;
      timers.fire(); // the reload
      await settle();
      expect(holder.marginGroup()).toBe('mnew');
      expect(holder.savedMarginGroup()).toBeUndefined();
      expect(state.margin).toBe('mfile');
      timers.fire(); // the retry
      await settle();
      expect(state.margin).toBe('mnew');
      expect(holder.savedMarginGroup()).toBe('mnew');
      expect(timers.armed()).toEqual([]);
      expect(calls).toEqual(['margin:mnew', 'margin:mnew']);
      expect(logs.join('|')).not.toContain('mnew');
      expect(logs.join('|')).not.toContain('mfile');
    });

    it("an unreadable start with no set: the reload gives the file's margin group, as saved", async () => {
      const reads: Read[] = [unreadable(), withMargin('m1', ['g1'])];
      const store: OrderGroupsStore = { load: async () => (reads.length > 1 ? reads.shift()! : reads[0]!), add: async () => true, remove: async () => true, setMarginGroup: async () => true };
      const { holder, timers } = build(store);
      await holder.loadAtStart();
      expect(holder.savedMarginGroup()).toBeUndefined();
      timers.fire();
      await settle();
      expect(holder.marginGroup()).toBe('m1');
      expect(holder.savedMarginGroup()).toBe('m1');
    });
  });

  describe('setMarginGroup', () => {
    it('sets memory at once, then saves: savedMarginGroup has it only once saved', async () => {
      const m = manualStore(withMargin('mold'));
      const { holder } = build(m.store);
      await holder.loadAtStart();
      const setting = holder.setMarginGroup('mnew');
      expect(holder.marginGroup()).toBe('mnew');
      expect(holder.savedMarginGroup()).toBeUndefined(); // in flight: neither the old one nor the new one
      expect(m.sets.map((s) => s.id)).toEqual(['mnew']);
      m.sets[0]!.answer(true);
      await expect(setting).resolves.toBe(true);
      expect(holder.savedMarginGroup()).toBe('mnew');
    });

    it('keeps the groups as they are', async () => {
      const f = fakeStore({ load: file(['g1', 'g2']) });
      const { holder } = holderFor(f);
      await holder.loadAtStart();
      await holder.setMarginGroup('m1');
      expect(holder.groups()).toEqual(['g1', 'g2']);
      expect(holder.savedGroups()).toEqual(['g1', 'g2']);
      expect(f.calls).toEqual(['load', 'margin:m1']);
    });

    it('the margin group held and saved, set again, is answered true at once: nothing reaches the store, and savedMarginGroup keeps it', async () => {
      const f = fakeStore({ load: withMargin('m1') });
      const { holder } = holderFor(f);
      await holder.loadAtStart();
      let n = 0;
      holder.onStatus(() => void n++);
      const setting = holder.setMarginGroup('m1');
      expect(holder.savedMarginGroup()).toBe('m1');
      await expect(setting).resolves.toBe(true);
      expect(f.calls).toEqual(['load']);
      expect(holder.savedMarginGroup()).toBe('m1');
      expect(n).toBe(0);
    });

    it('a set again sends no write, so a store that would fail it cannot hide the saved group: savedMarginGroup keeps it, and no retry starts', async () => {
      const m = manualStore(withMargin('m1'));
      const { holder, timers } = build(m.store);
      await holder.loadAtStart();
      await expect(holder.setMarginGroup('m1')).resolves.toBe(true);
      expect(m.sets).toEqual([]);
      expect(holder.savedMarginGroup()).toBe('m1');
      expect(timers.armed()).toEqual([]);
    });

    it('the same margin group set again while its first set is unsaved goes to the store again and answers whether it was saved', async () => {
      const m = manualStore(withMargin('mold'));
      const { holder } = build(m.store);
      await holder.loadAtStart();
      const first = holder.setMarginGroup('mnew');
      const again = holder.setMarginGroup('mnew');
      expect(m.sets.map((s) => s.id)).toEqual(['mnew', 'mnew']);
      m.sets[0]!.answer(true);
      m.sets[1]!.answer(true);
      await expect(first).resolves.toBe(false); // superseded: the later call decides
      await expect(again).resolves.toBe(true);
      expect(holder.savedMarginGroup()).toBe('mnew');
    });

    it('an ID not of a group ID form is refused: false, nothing changes, and nothing reaches the store', async () => {
      for (const bad of ['', 'm 1', 'm/1', 'm'.repeat(201), 5, undefined, null, {}]) {
        const f = fakeStore({ load: withMargin('m1') });
        const { holder, timers } = holderFor(f);
        await holder.loadAtStart();
        let n = 0;
        holder.onStatus(() => void n++);
        await expect(holder.setMarginGroup(bad as string)).resolves.toBe(false);
        expect(holder.marginGroup()).toBe('m1');
        expect(holder.savedMarginGroup()).toBe('m1');
        expect(f.calls).toEqual(['load']);
        expect(timers.armed()).toEqual([]);
        expect(n).toBe(0);
      }
    });

    it('a failed save resolves false, never rejects, keeps memory, logs a fixed phrase and is retried with a doubling wait until saved', async () => {
      const { store, calls } = scripted({ margin: 2 });
      const { holder, timers, logs } = build(store);
      await holder.loadAtStart();
      await expect(holder.setMarginGroup('m1')).resolves.toBe(false);
      expect(holder.marginGroup()).toBe('m1');
      expect(holder.savedMarginGroup()).toBeUndefined();
      expect(logs).toEqual([MARGIN_NOT_SAVED]);
      expect(timers.armed()).toEqual([1000]);
      expect(timers.fire()).toBe(1000);
      await settle();
      expect(holder.savedMarginGroup()).toBeUndefined();
      expect(timers.armed()).toEqual([2000]);
      expect(timers.fire()).toBe(2000);
      await settle();
      expect(calls).toEqual(['margin:m1', 'margin:m1', 'margin:m1']);
      expect(holder.savedMarginGroup()).toBe('m1');
      expect(timers.armed()).toEqual([]);
      expect(logs).toEqual([MARGIN_NOT_SAVED, SAVED]);
    });

    it('a store that rejects, or throws at once, is taken as not saved: false, never a rejection, and retried', async () => {
      const rejecting = fakeStore({ rejects: true });
      const a = holderFor(rejecting);
      await a.holder.loadAtStart();
      await expect(a.holder.setMarginGroup('m1')).resolves.toBe(false);
      expect(a.timers.armed()).toEqual([1000]);
      const throwing = fakeStore();
      throwing.store.setMarginGroup = () => {
        throw new Error('sync');
      };
      const b = holderFor(throwing);
      await b.holder.loadAtStart();
      await expect(b.holder.setMarginGroup('m1')).resolves.toBe(false);
      expect(b.holder.marginGroup()).toBe('m1');
      expect(b.timers.armed()).toEqual([1000]);
    });

    it('a store answer that is truthy but not true is not saved', async () => {
      const f = fakeStore();
      f.store.setMarginGroup = async () => 1 as never;
      const { holder } = holderFor(f);
      await holder.loadAtStart();
      await expect(holder.setMarginGroup('m1')).resolves.toBe(false);
      expect(holder.savedMarginGroup()).toBeUndefined();
    });

    it('a later set replaces an earlier one: the earlier one saved late answers false and decides nothing', async () => {
      const m = manualStore();
      const { holder } = build(m.store);
      await holder.loadAtStart();
      const first = holder.setMarginGroup('ma');
      const second = holder.setMarginGroup('mb');
      expect(holder.marginGroup()).toBe('mb');
      expect(m.sets.map((s) => s.id)).toEqual(['ma', 'mb']);
      m.sets[0]!.answer(true);
      await expect(first).resolves.toBe(false);
      expect(holder.savedMarginGroup()).toBeUndefined(); // the later one is still in flight
      m.sets[1]!.answer(true);
      await expect(second).resolves.toBe(true);
      expect(holder.savedMarginGroup()).toBe('mb');
    });

    it('an earlier set that fails late, after a later one was saved, records nothing: no retry, no line', async () => {
      const m = manualStore();
      const { holder, timers, logs } = build(m.store);
      await holder.loadAtStart();
      const first = holder.setMarginGroup('ma');
      const second = holder.setMarginGroup('mb');
      m.sets[1]!.answer(true);
      await expect(second).resolves.toBe(true);
      m.sets[0]!.answer(false);
      await expect(first).resolves.toBe(false);
      expect(holder.savedMarginGroup()).toBe('mb');
      expect(timers.armed()).toEqual([]);
      expect(logs).toEqual([]);
    });

    it('an earlier set saved late, after a later one failed, does not clear it: the later one is retried', async () => {
      const m = manualStore();
      const { holder, timers } = build(m.store);
      await holder.loadAtStart();
      const first = holder.setMarginGroup('ma');
      const second = holder.setMarginGroup('mb');
      m.sets[1]!.answer(false);
      await expect(second).resolves.toBe(false);
      m.sets[0]!.answer(true);
      await expect(first).resolves.toBe(false);
      expect(holder.savedMarginGroup()).toBeUndefined();
      expect(timers.armed()).toEqual([1000]);
      timers.fire();
      await settle();
      expect(m.sets.map((s) => s.id)).toEqual(['ma', 'mb', 'mb']);
      m.sets[2]!.answer(true);
      await settle();
      expect(holder.savedMarginGroup()).toBe('mb');
      expect(timers.armed()).toEqual([]);
    });

    it('the retry does not send the margin group while a set is in flight: that one decides, and the loop goes on meanwhile', async () => {
      const m = manualStore();
      const { holder, timers } = build(m.store);
      await holder.loadAtStart();
      const first = holder.setMarginGroup('m1');
      m.sets[0]!.answer(false);
      await expect(first).resolves.toBe(false);
      expect(timers.armed()).toEqual([1000]);
      const again = holder.setMarginGroup('m1'); // the core repeats its report
      timers.fire(); // the retry: a set is in flight, so nothing is sent
      await settle();
      expect(m.sets).toHaveLength(2);
      expect(timers.armed()).toEqual([2000]);
      m.sets[1]!.answer(true);
      await expect(again).resolves.toBe(true);
      expect(holder.savedMarginGroup()).toBe('m1');
      timers.fire(); // nothing is waiting: the loop ends without a send
      await settle();
      expect(m.sets).toHaveLength(2);
      expect(timers.armed()).toEqual([]);
    });

    it('a failed add and a failed margin set are retried in the same loop, which ends once both are saved', async () => {
      const { store, calls } = scripted({ add: 1, margin: 2 });
      const { holder, timers, logs } = build(store);
      await holder.loadAtStart();
      await holder.addGroup('g1', 0);
      await holder.setMarginGroup('m1');
      expect(timers.armed()).toEqual([1000]); // one loop
      timers.fire();
      await settle();
      expect(holder.savedGroups()).toEqual(['g1']);
      expect(holder.savedMarginGroup()).toBeUndefined();
      expect(logs.filter((l) => l === SAVED)).toHaveLength(0);
      timers.fire();
      await settle();
      expect(holder.savedMarginGroup()).toBe('m1');
      expect(timers.armed()).toEqual([]);
      expect(logs.at(-1)).toBe(SAVED);
      expect(calls).toEqual(['add:g1', 'margin:m1', 'add:g1', 'margin:m1', 'margin:m1']);
    });

    it('stop() ends the retry, and a set that fails after it starts none', async () => {
      const { store } = scripted({ margin: 5 });
      const { holder, timers } = build(store);
      await holder.loadAtStart();
      await holder.setMarginGroup('m1');
      expect(timers.armed()).toEqual([1000]);
      holder.stop();
      expect(timers.armed()).toEqual([]);
      await expect(holder.setMarginGroup('m2')).resolves.toBe(false);
      expect(holder.marginGroup()).toBe('m2');
      expect(timers.armed()).toEqual([]);
    });

    it('never logs a margin group ID', async () => {
      const SECRET = 'zzSecretMarginzz';
      const { store } = scripted({ margin: 1 });
      const { holder, timers, logs } = build(store);
      await holder.loadAtStart();
      await holder.setMarginGroup(SECRET);
      timers.fire();
      await settle();
      expect(holder.savedMarginGroup()).toBe(SECRET);
      expect(logs.length).toBeGreaterThan(0);
      for (const line of logs) expect(line).not.toContain(SECRET);
    });
  });

  describe('onStatus', () => {
    it('fires at a set at once, not saved yet, and again when its save settles', async () => {
      const m = manualStore();
      const { holder } = build(m.store);
      await holder.loadAtStart();
      const seen: { margin?: string; saved?: string }[] = [];
      holder.onStatus(() => seen.push({ margin: holder.marginGroup(), saved: holder.savedMarginGroup() }));
      const setting = holder.setMarginGroup('m1');
      expect(seen).toEqual([{ margin: 'm1', saved: undefined }]);
      m.sets[0]!.answer(true);
      await setting;
      expect(seen.at(-1)).toEqual({ margin: 'm1', saved: 'm1' });
    });

    it('fires after the load with its margin group, after a failed save, and when the retry saves', async () => {
      const { store } = scripted({ margin: 1, marginGroup: 'm0' });
      const { holder, timers } = build(store);
      const seen: (string | undefined)[] = [];
      holder.onStatus(() => seen.push(holder.savedMarginGroup()));
      await holder.loadAtStart();
      expect(seen).toEqual(['m0']);
      await holder.setMarginGroup('m1');
      expect(seen.length).toBe(3); // at once, and at the failed save
      seen.length = 0;
      timers.fire();
      await settle();
      expect(seen.at(-1)).toBe('m1');
    });
  });

  describe('the real store joined to the real holder', () => {
    const memoryIo = (files: Record<string, string>): StateFileIo => {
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
      build(createOrderGroupsStore({ dir: 'C:/fake/improvedbroccoli', io: memoryIo(files), environment: 'production', synthetic: true, retryMs: 0 })).holder;

    it('a margin group set beside a group is read back by a fresh store and holder on the same file, as saved', async () => {
      const files: Record<string, string> = {};
      const first = holderOn(files);
      await first.loadAtStart();
      await expect(first.addGroup('g', 3)).resolves.toBe(true);
      await expect(first.setMarginGroup('m-1')).resolves.toBe(true);
      await expect(first.setMarginGroup('m-2')).resolves.toBe(true);
      expect(Object.values(files)).toEqual(['{"version":2,"groups":[{"id":"g","exchangeIndex":3}],"marginGroup":"m-2"}']);
      const second = holderOn(files);
      await second.loadAtStart();
      expect(second.groups()).toEqual(['g']);
      expect(second.marginGroup()).toBe('m-2');
      expect(second.savedMarginGroup()).toBe('m-2');
    });

    it('a version 1 file loads with no margin group, and a set then writes version 2 with its groups', async () => {
      const FILE = 'C:/fake/improvedbroccoli/order-groups-synthetic-production.json';
      const files: Record<string, string> = { [FILE]: '{"version":1,"groups":[{"id":"g","exchangeIndex":1}]}' };
      const holder = holderOn(files);
      await holder.loadAtStart();
      expect(holder.groups()).toEqual(['g']);
      expect(holder.savedMarginGroup()).toBeUndefined();
      await expect(holder.setMarginGroup('m-1')).resolves.toBe(true);
      expect(files[FILE]).toBe('{"version":2,"groups":[{"id":"g","exchangeIndex":1}],"marginGroup":"m-1"}');
    });
  });
});

describe("marginGroupKnown (the owner's 96a)", () => {
  /** A read of a file holding the margin group `margin` and the groups `groups`. */
  const withMargin = (margin: string, groups: string[] = [], notice?: Read['notice']): Read => ({ ...file(groups, {}, notice), marginGroup: margin });
  /** A store whose reads come from `reads` in turn (the last one repeats; 'throw' throws); its margin sets answer `margin()` (true by default). */
  function reading(reads: unknown[], saves: { margin?: () => boolean } = {}) {
    const queue = [...reads];
    const store: OrderGroupsStore = {
      load: async () => {
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next === 'throw') throw new Error('load failed');
        return next as Read;
      },
      add: async () => true,
      remove: async () => true,
      setMarginGroup: async () => saves.margin?.() ?? true,
    };
    return store;
  }
  /** The holder, and what `marginGroupKnown` said at each status notice. */
  const watched = (store: OrderGroupsStore) => {
    const b = build(store);
    const seen: boolean[] = [];
    b.holder.onStatus(() => seen.push(b.holder.marginGroupKnown()));
    return { ...b, seen };
  };

  it('is false before any load', () => {
    const { holder } = holderFor(fakeStore({ load: withMargin('m1') }));
    expect(holder.marginGroupKnown()).toBe(false);
  });

  it('is false while the start-up load reads, and true once it has read, the listeners being told with it true', async () => {
    const gate = deferred();
    const f = fakeStore();
    f.store.load = async () => (await gate.promise, withMargin('m1'));
    const { holder, seen } = watched(f.store);
    const loading = holder.loadAtStart();
    await settle();
    expect(holder.marginGroupKnown()).toBe(false);
    gate.resolve();
    await loading;
    expect(holder.marginGroupKnown()).toBe(true);
    expect(seen).toEqual([true]);
    expect(holder.savedMarginGroup()).toBe('m1');
  });

  it('a plain read, a missing file and a damaged one all count as read: true, with the listeners told', async () => {
    for (const read of [file(['g1']), withMargin('m1', ['g1']), file([], {}, 'missing'), file([], {}, 'damaged')]) {
      const { holder, seen, timers } = watched(fakeStore({ load: read }).store);
      await holder.loadAtStart();
      expect(holder.marginGroupKnown()).toBe(true);
      expect(seen).toEqual([true]);
      expect(timers.armed()).toEqual([]);
    }
  });

  it('an unreadable start-up read leaves it false, through every unreadable reload, until a reload reads the file', async () => {
    const { holder, seen, timers } = watched(reading([unreadable(), unreadable(), unreadable(), withMargin('m1', ['g1'])]));
    await holder.loadAtStart();
    expect(holder.marginGroupKnown()).toBe(false);
    expect(seen).toEqual([false]);
    for (let i = 0; i < 2; i++) {
      timers.fire(); // a reload: still unreadable
      await settle();
      expect(holder.marginGroupKnown()).toBe(false);
    }
    expect(seen).toEqual([false]);
    timers.fire(); // the reload that reads it
    await settle();
    expect(holder.marginGroupKnown()).toBe(true);
    expect(seen).toEqual([false, true]); // told when it turned true
    expect(holder.savedMarginGroup()).toBe('m1');
  });

  it('an unreadable start, then a reload reading a missing or damaged file: true (none held)', async () => {
    for (const read of [file([], {}, 'missing'), file([], {}, 'damaged')]) {
      const { holder, seen, timers } = watched(reading([unreadable(), read]));
      await holder.loadAtStart();
      expect(holder.marginGroupKnown()).toBe(false);
      timers.fire();
      await settle();
      expect(holder.marginGroupKnown()).toBe(true);
      expect(seen).toEqual([false, true]);
      expect(holder.savedMarginGroup()).toBeUndefined();
    }
  });

  it('a reload that throws leaves it false; a later reload that reads makes it true', async () => {
    const { holder, timers } = watched(reading([unreadable(), 'throw', withMargin('m1')]));
    await holder.loadAtStart();
    timers.fire(); // throws
    await settle();
    expect(holder.marginGroupKnown()).toBe(false);
    timers.fire(); // reads
    await settle();
    expect(holder.marginGroupKnown()).toBe(true);
  });

  it('a start-up load that throws leaves it false (fail closed), and arms no reload', async () => {
    const { holder, timers } = holderFor(fakeStore({ throws: true }));
    await holder.loadAtStart();
    expect(holder.marginGroupKnown()).toBe(false);
    expect(timers.armed()).toEqual([]);
  });

  it('a read with no list of groups leaves it false (fail closed), at the start and at a reload', async () => {
    for (const bad of [null, undefined, {}, { groups: 'g1', groupIndexes: {} }, { marginGroup: 'm1' }]) {
      const { holder } = holderFor(fakeStore({ load: bad }));
      await holder.loadAtStart();
      expect(holder.marginGroupKnown()).toBe(false);
      const r = watched(reading([unreadable(), bad]));
      await r.holder.loadAtStart();
      r.timers.fire();
      await settle();
      expect(r.holder.marginGroupKnown()).toBe(false);
      expect(r.timers.armed()).toEqual([]); // the reload ended (as before): the store broke its contract
    }
  });

  it('stop() before the reload reads leaves it false, and so does a reload in flight when stop() comes', async () => {
    const a = watched(reading([unreadable(), withMargin('m1')]));
    await a.holder.loadAtStart();
    a.holder.stop();
    expect(a.timers.armed()).toEqual([]);
    expect(a.holder.marginGroupKnown()).toBe(false);

    const gate = deferred();
    let n = 0;
    const store: OrderGroupsStore = {
      load: async () => {
        if (n++ === 0) return unreadable();
        await gate.promise;
        return withMargin('late');
      },
      add: async () => true,
      remove: async () => true,
      setMarginGroup: async () => true,
    };
    const b = watched(store);
    await b.holder.loadAtStart();
    b.timers.fire();
    await settle();
    b.holder.stop();
    gate.resolve();
    await settle();
    expect(b.holder.marginGroupKnown()).toBe(false);
    expect(b.seen).toEqual([false]);
  });

  it('once true it stays true, through changes, failed saves and their retry', async () => {
    let fails = 1;
    const { holder, timers } = watched(
      reading([withMargin('m1', ['g1'])], {
        margin: () => {
          if (fails > 0) {
            fails--;
            return false;
          }
          return true;
        },
      }),
    );
    await holder.loadAtStart();
    expect(holder.marginGroupKnown()).toBe(true);
    await holder.addGroup('g2', 0);
    await holder.removeGroup('g1');
    await expect(holder.setMarginGroup('m2')).resolves.toBe(false);
    expect(holder.marginGroupKnown()).toBe(true);
    timers.fire(); // the retry saves it
    await settle();
    expect(holder.savedMarginGroup()).toBe('m2');
    expect(holder.marginGroupKnown()).toBe(true);
    holder.stop();
    expect(holder.marginGroupKnown()).toBe(true);
  });

  it('a set made while the file is unreadable: still false until the reload reads, then true with the set kept (not saved yet)', async () => {
    const state = { readable: false };
    const store: OrderGroupsStore = {
      load: async () => (state.readable ? withMargin('mfile') : unreadable()),
      add: async () => true,
      remove: async () => true,
      setMarginGroup: async () => state.readable,
    };
    const { holder, timers } = watched(store);
    await holder.loadAtStart();
    await expect(holder.setMarginGroup('mnew')).resolves.toBe(false);
    expect(holder.marginGroupKnown()).toBe(false);
    state.readable = true;
    timers.fire(); // the reload (armed first)
    await settle();
    expect(holder.marginGroupKnown()).toBe(true);
    expect(holder.marginGroup()).toBe('mnew');
    expect(holder.savedMarginGroup()).toBeUndefined(); // waits for the retry
  });

  it('the real store: a missing, damaged or saved file counts as read; a file that cannot be read does not', async () => {
    const FILE = 'C:/fake/improvedbroccoli/order-groups-synthetic-production.json';
    const miss = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
    const io = (files: Record<string, string>, readFails: boolean): StateFileIo => ({
      readFile: async (p) => (readFails ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : (files[p] ?? Promise.reject(miss()))),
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
    });
    const holderOn = (files: Record<string, string>, readFails = false) =>
      build(createOrderGroupsStore({ dir: 'C:/fake/improvedbroccoli', io: io(files, readFails), environment: 'production', synthetic: true, retryMs: 0 })).holder;

    const missing = holderOn({});
    await missing.loadAtStart();
    expect(missing.marginGroupKnown()).toBe(true);

    const damaged = holderOn({ [FILE]: '{"version":2,"groups":' });
    await damaged.loadAtStart();
    expect(damaged.marginGroupKnown()).toBe(true);

    const saved = holderOn({ [FILE]: '{"version":2,"groups":[],"marginGroup":"m-1"}' });
    await saved.loadAtStart();
    expect(saved.marginGroupKnown()).toBe(true);
    expect(saved.savedMarginGroup()).toBe('m-1');

    const locked = holderOn({ [FILE]: '{"version":2,"groups":[],"marginGroup":"m-1"}' }, true);
    await locked.loadAtStart();
    expect(locked.marginGroupKnown()).toBe(false);
    locked.stop();
  });
});
