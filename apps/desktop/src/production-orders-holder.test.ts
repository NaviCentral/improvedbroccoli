import type { Environment, ProductionOrdersState } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { createProductionOrdersHolder, type ProductionOrdersAuditRow } from './production-orders-holder';
import type { LatchFileIo } from './latch';
import { createProductionOrdersStore, type ProductionOrdersRead, type ProductionOrdersStore } from './production-orders';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await tick();
};

interface Gate {
  value: boolean;
  resolve: (ok: boolean) => void;
  reject: () => void;
}

/** A store whose saves answer from `answers` (a queue, then `fallback`), or wait on a gate the test opens. */
function fakeStore(o: { load?: () => Promise<ProductionOrdersRead>; fallback?: boolean | 'throw' | unknown; gated?: boolean } = {}) {
  const saves: boolean[] = [];
  const gates: Gate[] = [];
  const answers: Array<boolean | 'throw'> = [];
  let loads = 0;
  const sync = { calls: 0, answer: true as boolean | 'throw' };
  const store: ProductionOrdersStore = {
    offSync: () => {
      sync.calls++;
      if (sync.answer === 'throw') throw new Error('C:\\secret\\path');
      return sync.answer;
    },
    load: async () => {
      loads++;
      return o.load ? o.load() : { on: false };
    },
    save: (on: boolean) => {
      saves.push(on);
      if (o.gated) {
        return new Promise<boolean>((resolve, reject) => {
          gates.push({ value: on, resolve, reject: () => reject(new Error('save failed')) });
        });
      }
      const a = answers.length > 0 ? answers.shift()! : (o.fallback ?? true);
      if (a === 'throw') return Promise.reject(new Error('save failed'));
      return Promise.resolve(a as boolean);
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

/** A confirm box the test answers when it likes. */
function gatedConfirm() {
  const asked: Array<(answer: unknown) => void> = [];
  return {
    asked,
    confirm: (): Promise<boolean> => new Promise<boolean>((resolve) => asked.push(resolve as (answer: unknown) => void)),
  };
}

/** An environment that arrives at run time from outside the type system and isn't production: the holder refuses it. */
const NOT_PRODUCTION = 'demo' as unknown as Environment;

interface BuildOptions {
  environment?: Environment;
  confirm?: () => Promise<boolean>;
  store?: Parameters<typeof fakeStore>[0];
  audit?: (row: ProductionOrdersAuditRow) => void;
  log?: (line: string) => void;
}

function build(o: BuildOptions = {}) {
  const s = fakeStore(o.store);
  const t = fakeTimers();
  const lines: string[] = [];
  const rows: ProductionOrdersAuditRow[] = [];
  const confirms = { n: 0 };
  const holder = createProductionOrdersHolder({
    environment: o.environment ?? 'production',
    synthetic: false,
    store: s.store,
    confirm: () => {
      confirms.n++;
      return (o.confirm ?? (async () => true))();
    },
    log: o.log ?? ((l) => lines.push(l)),
    audit: o.audit ?? ((row) => rows.push(row)),
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
  });
  const told: ProductionOrdersState[] = [];
  holder.onChange((st) => told.push(st));
  return { ...s, ...t, lines, rows, confirms, holder, told };
}

/** A holder that has loaded a saved off (the fake store's default) in production, with the start's own line dropped (the load's tests read it). */
async function loaded(o: BuildOptions = {}) {
  const h = build(o);
  await h.holder.load();
  h.lines.splice(0);
  return h;
}

const REFUSED_ROW: ProductionOrdersAuditRow = { kind: 'unlock', outcome: 'refused', code: 'production-orders-not-on' };
const ON_ROW: ProductionOrdersAuditRow = { kind: 'unlock', outcome: 'unlocked', code: 'production-orders' };
const OFF_ROW: ProductionOrdersAuditRow = { kind: 'lock', outcome: 'locked', code: 'production-orders' };

const START_ON = '[main] production orders: the saved setting is on; starting on';
const START_OFF_SAVED = '[main] production orders: the saved setting is off; starting off';
const START_OFF_MISSING = '[main] production orders: no saved setting; starting off';
const START_OFF_UNREADABLE = '[main] production orders: the saved setting could not be read; starting off';
const START_OFF_DAMAGED = '[main] production orders: the saved setting is damaged; starting off';

describe('the load (fluffyfiesta\'s decision 15, cut 6: the saved setting is read back)', () => {
  it('a saved on in a production run starts on, writes nothing, tells the listeners once, writes no audit row and logs the fixed line', async () => {
    const h = build({ store: { load: async () => ({ on: true }) } });
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    await h.holder.load();
    expect(h.holder.state()).toEqual({ on: true, saving: false });
    await settle();
    expect(h.saves).toEqual([]);
    expect(h.told).toEqual([{ on: true, saving: false }]);
    expect(h.lines).toEqual([START_ON]);
    expect(h.rows).toEqual([]);
    expect(h.live()).toHaveLength(0);
  });

  it('after a saved on started it on, a turnOn answers on without the box, and a turnOff saves off with its line and audit row', async () => {
    const h = build({ store: { load: async () => ({ on: true }) } });
    await h.holder.load();
    expect(await h.holder.turnOn()).toBe('on');
    expect(h.confirms.n).toBe(0);
    expect(h.saves).toEqual([]);
    expect(await h.holder.turnOff()).toBe('off');
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.saves).toEqual([false]);
    expect(h.rows).toEqual([OFF_ROW]);
    expect(h.lines).toEqual([START_ON, '[main] production orders: off']);
  });

  it('a clean read of off starts off, with nobody told, nothing written, and the fixed line; a turn-on then needs the box', async () => {
    const h = build({ store: { load: async () => ({ on: false }) } });
    await h.holder.load();
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.told).toEqual([]);
    expect(h.saves).toEqual([]);
    expect(h.lines).toEqual([START_OFF_SAVED]);
    expect(await h.holder.turnOn()).toBe('on');
    expect(h.confirms.n).toBe(1);
  });

  it('an unreadable read starts off, even when it says on, and logs a fixed line', async () => {
    const h = build({ store: { load: async () => ({ on: true, notice: 'unreadable' }) } });
    await h.holder.load();
    expect(h.holder.state().on).toBe(false);
    expect(h.told).toEqual([]);
    expect(h.saves).toEqual([]);
    expect(h.lines).toEqual([START_OFF_UNREADABLE]);
  });

  it('a damaged read starts off, even when it says on, and logs a fixed line', async () => {
    const h = build({ store: { load: async () => ({ on: true, notice: 'damaged' }) } });
    await h.holder.load();
    expect(h.holder.state().on).toBe(false);
    expect(h.told).toEqual([]);
    expect(h.saves).toEqual([]);
    expect(h.lines).toEqual([START_OFF_DAMAGED]);
  });

  it('a missing read starts off, even when it says on, and logs a fixed line', async () => {
    const h = build({ store: { load: async () => ({ on: true, notice: 'missing' }) } });
    await h.holder.load();
    expect(h.holder.state().on).toBe(false);
    expect(h.told).toEqual([]);
    expect(h.saves).toEqual([]);
    expect(h.lines).toEqual([START_OFF_MISSING]);
  });

  it('a read with a notice the holder does not know starts off, even when it says on, as damaged', async () => {
    for (const notice of ['other', '', null, 0, false]) {
      const h = build({ store: { load: async () => ({ on: true, notice }) as unknown as ProductionOrdersRead } });
      await h.holder.load();
      expect(h.holder.state().on, String(notice)).toBe(false);
      expect(h.lines, String(notice)).toEqual([START_OFF_DAMAGED]);
    }
  });

  it('a load that throws starts off and never throws', async () => {
    const h = build({
      store: {
        load: async () => {
          throw new Error('C:\\secret\\path');
        },
      },
    });
    await expect(h.holder.load()).resolves.toBeUndefined();
    expect(h.holder.state().on).toBe(false);
    expect(h.lines).toEqual(['[main] production orders: the saved setting could not be loaded; starting off']);
    expect(h.lines.join()).not.toContain('secret');
  });

  it('a garbage read (not an object, no on field, on not exactly true) starts off, as damaged, writing nothing', async () => {
    for (const bad of [null, undefined, 5, 'on', true, [], {}, { on: 'true' }, { on: 1 }, { on: 'yes' }, { on: {} }, { on: [true] }]) {
      const h = build({ store: { load: async () => bad as unknown as ProductionOrdersRead } });
      await h.holder.load();
      expect(h.holder.state().on, JSON.stringify(bad)).toBe(false);
      expect(h.told, JSON.stringify(bad)).toEqual([]);
      expect(h.lines, JSON.stringify(bad)).toEqual([START_OFF_DAMAGED]);
      expect(h.saves).toEqual([]);
    }
  });

  it('loads once: a second call does not read again', async () => {
    const h = build();
    await Promise.all([h.holder.load(), h.holder.load()]);
    await h.holder.load();
    expect(h.loads()).toBe(1);
  });

  it('a saved on in a run that is not production starts off, touches no file and logs the fixed line', async () => {
    const h = build({ environment: NOT_PRODUCTION, store: { load: async () => ({ on: true }) } });
    await h.holder.load();
    await settle();
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.saves).toEqual([]);
    expect(h.told).toEqual([]);
    expect(h.lines).toEqual(['[main] production orders: a saved on is not kept: not a production run; starting off']);
  });

  it('a saved on does not start on once the app began to quit (stop() came during the load), and nothing is written', async () => {
    let release: () => void = () => undefined;
    const h = build({
      store: {
        load: () =>
          new Promise<ProductionOrdersRead>((resolve) => {
            release = () => resolve({ on: true });
          }),
      },
    });
    const loading = h.holder.load();
    await settle();
    h.holder.stop();
    release();
    await loading;
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.told).toEqual([]);
    expect(h.saves).toEqual([]);
    expect(h.lines).toEqual(['[main] production orders: a saved on is not kept: the app is quitting; starting off']);
  });

  it('a turnOff asked as the load starts decides, not the file: it stays off and the off is saved', async () => {
    const h = build({ store: { load: async () => ({ on: true }) } });
    const loading = h.holder.load();
    await h.holder.turnOff();
    await loading;
    await settle();
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.told.every((st) => !st.on)).toBe(true);
    expect(h.saves).toEqual([false]);
    expect(h.lines).toContain('[main] production orders: a change was asked during the load; it stands');
    expect(h.lines).not.toContain(START_ON);
  });

  it('a turnOff asked while the store is still loading decides, not the file', async () => {
    let release: () => void = () => undefined;
    const h = build({
      store: {
        load: () =>
          new Promise<ProductionOrdersRead>((resolve) => {
            release = () => resolve({ on: true });
          }),
      },
    });
    const loading = h.holder.load();
    await settle();
    const off = h.holder.turnOff(); // its save waits behind the load in the chain
    await settle();
    release();
    await loading;
    expect(await off).toBe('off');
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.told.every((st) => !st.on)).toBe(true);
    expect(h.saves).toEqual([false]);
    expect(h.lines).toContain('[main] production orders: a change was asked during the load; it stands');
    expect(h.lines).not.toContain(START_ON);
  });

  it('a logger that throws is not caught into the answer, and a saved on still starts on', async () => {
    const h = build({
      store: { load: async () => ({ on: true }) },
      log: () => {
        throw new Error('log failed');
      },
    });
    await expect(h.holder.load()).resolves.toBeUndefined();
    await settle();
    expect(h.holder.state()).toEqual({ on: true, saving: false });
    expect(h.saves).toEqual([]);
  });
});

describe('the start from the file (the real store over a fake file system)', () => {
  const DIR = 'C:/fake/improvedbroccoli';
  const FILE = `${DIR}/production-orders.json`;
  const TMP = `${FILE}.tmp`;

  /** A file system holding `files`; a path in `unreadable` fails every read with EACCES. Writes are recorded. */
  function fakeIo(files: Record<string, string>, unreadable: string[] = []) {
    const writes: string[] = [];
    const io: LatchFileIo = {
      readFile: async (p) => {
        if (unreadable.includes(p)) throw Object.assign(new Error('refused'), { code: 'EACCES' });
        if (!(p in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return files[p]!;
      },
      writeFile: async (p, text) => {
        writes.push(`${p} ${text}`);
        files[p] = text;
      },
      rename: async (from, to) => {
        writes.push(`rename ${from} -> ${to}`);
        files[to] = files[from]!;
        delete files[from];
      },
      unlink: async (p) => {
        writes.push(`unlink ${p}`);
        delete files[p];
      },
      readFileSync: () => {
        throw new Error('not used');
      },
      writeFileSync: (p, text) => {
        writes.push(`sync ${p} ${text}`);
        files[p] = text;
      },
      unlinkSync: () => {
        throw new Error('not used');
      },
    };
    return { io, files, writes };
  }

  async function startFrom(files: Record<string, string>, unreadable: string[] = []) {
    const fs = fakeIo(files, unreadable);
    const lines: string[] = [];
    const holder = createProductionOrdersHolder({
      environment: 'production',
      synthetic: false,
      store: createProductionOrdersStore({ io: fs.io, dir: DIR, synthetic: false, tries: 1, sleep: async () => undefined }),
      confirm: async () => true,
      log: (l) => lines.push(l),
      setTimer: () => undefined,
      clearTimer: () => undefined,
    });
    await holder.load();
    return { holder, lines, ...fs };
  }

  it('a file saying exactly {"version":1,"on":true} starts on and is not written', async () => {
    const s = await startFrom({ [FILE]: '{"version":1,"on":true}' });
    expect(s.holder.state()).toEqual({ on: true, saving: false });
    expect(s.lines).toEqual([START_ON]);
    expect(s.writes).toEqual([]);
  });

  it('a file saying {"version":1,"on":false} starts off and is not written', async () => {
    const s = await startFrom({ [FILE]: '{"version":1,"on":false}' });
    expect(s.holder.state().on).toBe(false);
    expect(s.lines).toEqual([START_OFF_SAVED]);
    expect(s.writes).toEqual([]);
  });

  it('no file starts off', async () => {
    const s = await startFrom({});
    expect(s.holder.state().on).toBe(false);
    expect(s.lines).toEqual([START_OFF_MISSING]);
    expect(s.writes).toEqual([]);
  });

  it('a file that can not be read starts off', async () => {
    const s = await startFrom({ [FILE]: '{"version":1,"on":true}' }, [FILE]);
    expect(s.holder.state().on).toBe(false);
    expect(s.lines).toEqual([START_OFF_UNREADABLE]);
    expect(s.writes).toEqual([]);
  });

  it('each bad shape starts off, as damaged: another version, a value that is not exactly true, an extra or a missing key, not JSON, not an object', async () => {
    for (const text of [
      '{"version":2,"on":true}',
      '{"version":0,"on":true}',
      '{"version":"1","on":true}',
      '{"on":true}',
      '{"version":1}',
      '{"version":1,"on":"true"}',
      '{"version":1,"on":1}',
      '{"version":1,"on":null}',
      '{"version":1,"on":true,"extra":1}',
      '{"version":1,"on":true',
      '',
      'true',
      '[true]',
      'null',
    ]) {
      const s = await startFrom({ [FILE]: text });
      expect(s.holder.state().on, text).toBe(false);
      expect(s.lines, text).toEqual([START_OFF_DAMAGED]);
      expect(s.writes, text).toEqual([]);
    }
  });

  it('an on file beside a temporary file a crash left saying off, damaged or unreadable starts off', async () => {
    const off = await startFrom({ [FILE]: '{"version":1,"on":true}', [TMP]: '{"version":1,"on":false}' });
    expect(off.holder.state().on).toBe(false);
    expect(off.lines).toEqual([START_OFF_SAVED]);
    const damaged = await startFrom({ [FILE]: '{"version":1,"on":true}', [TMP]: '{"version":1' });
    expect(damaged.holder.state().on).toBe(false);
    expect(damaged.lines).toEqual([START_OFF_DAMAGED]);
    const unreadable = await startFrom({ [FILE]: '{"version":1,"on":true}', [TMP]: '{"version":1,"on":true}' }, [TMP]);
    expect(unreadable.holder.state().on).toBe(false);
    expect(unreadable.lines).toEqual([START_OFF_UNREADABLE]);
  });

  it('a turn-off from the chip saves off, so the next start reads off; a turn-on saves on, so the next start reads on', async () => {
    const files: Record<string, string> = { [FILE]: '{"version":1,"on":true}' };
    const first = await startFrom(files);
    expect(first.holder.state().on).toBe(true);
    expect(await first.holder.turnOff()).toBe('off');
    expect(files[FILE]).toBe('{"version":1,"on":false}');
    const second = await startFrom(files);
    expect(second.holder.state().on).toBe(false);
    expect(second.lines).toEqual([START_OFF_SAVED]);
    expect(await second.holder.turnOn()).toBe('on');
    expect(files[FILE]).toBe('{"version":1,"on":true}');
    const third = await startFrom(files);
    expect(third.holder.state().on).toBe(true);
    expect(third.lines).toEqual([START_ON]);
  });
});

describe('turnOn: the environment', () => {
  it('turns on in production, after the owner says yes and the save', async () => {
    const h = await loaded();
    expect(await h.holder.turnOn()).toBe('on');
    expect(h.holder.state()).toEqual({ on: true, saving: false });
    expect(h.saves).toEqual([true]);
    expect(h.confirms.n).toBe(1);
    expect(h.told).toEqual([{ on: true, saving: false }]);
    expect(h.lines).toEqual(['[main] production orders: on']);
    expect(h.rows).toEqual([ON_ROW]);
  });

  it('is refused in a run that is not production, without asking', async () => {
    const h = await loaded({ environment: NOT_PRODUCTION });
    expect(await h.holder.turnOn()).toBe('not-allowed');
    expect(h.confirms.n).toBe(0);
    expect(h.saves).toEqual([]);
    expect(h.holder.state().on).toBe(false);
    expect(h.lines).toEqual(['[main] production orders: turn-on refused (not a production run)']);
    expect(h.rows).toEqual([REFUSED_ROW]);
  });

  it('is refused until the load has finished', async () => {
    const h = build();
    expect(await h.holder.turnOn()).toBe('not-allowed');
    expect(h.confirms.n).toBe(0);
    expect(h.lines).toEqual(['[main] production orders: turn-on refused (not loaded yet)']);
  });

  it('is allowed after a load that read nothing usable (the load finished)', async () => {
    const h = await loaded({ store: { load: async () => ({ on: false, notice: 'unreadable' }) } });
    expect(await h.holder.turnOn()).toBe('on');
  });

  it('answers on, without asking again, when it is on already', async () => {
    const h = await loaded();
    await h.holder.turnOn();
    expect(await h.holder.turnOn()).toBe('on');
    expect(h.confirms.n).toBe(1);
    expect(h.saves).toEqual([true]);
  });
});

describe('turnOn: the owner\'s answer', () => {
  it('a no is cancelled, with nothing saved', async () => {
    const h = await loaded({ confirm: async () => false });
    expect(await h.holder.turnOn()).toBe('cancelled');
    expect(h.saves).toEqual([]);
    expect(h.holder.state().on).toBe(false);
    expect(h.lines).toEqual(['[main] production orders: turn-on refused (cancelled (or the box was not shown))']);
    expect(h.rows).toEqual([REFUSED_ROW]);
  });

  it('a box that throws is not asked, with nothing saved', async () => {
    const h = await loaded({
      confirm: async () => {
        throw new Error('C:\\secret\\path');
      },
    });
    expect(await h.holder.turnOn()).toBe('not-asked');
    expect(h.saves).toEqual([]);
    expect(h.lines.join()).not.toContain('secret');
    expect(h.rows).toEqual([REFUSED_ROW]);
  });

  it('a box that answers anything but a boolean is not asked: only exactly true turns it on', async () => {
    for (const odd of [1, 'yes', 'true', undefined, null, {}]) {
      const h = await loaded({ confirm: async () => odd as unknown as boolean });
      expect(await h.holder.turnOn()).toBe('not-asked');
      expect(h.saves).toEqual([]);
      expect(h.holder.state().on).toBe(false);
    }
  });

  it('a box that throws synchronously is not asked', async () => {
    const h = await loaded({
      confirm: () => {
        throw new Error('boom');
      },
    });
    expect(await h.holder.turnOn()).toBe('not-asked');
    expect(h.saves).toEqual([]);
  });

  it('a second turn-on while the box is open is busy, and does not ask again', async () => {
    const box = gatedConfirm();
    const h = await loaded({ confirm: box.confirm });
    const first = h.holder.turnOn();
    await settle();
    expect(await h.holder.turnOn()).toBe('busy');
    expect(box.asked).toHaveLength(1);
    expect(h.rows).toEqual([REFUSED_ROW]);
    box.asked[0]!(true);
    expect(await first).toBe('on');
    expect(h.saves).toEqual([true]);
  });

  it('a second turn-on while the save is under way is busy', async () => {
    const h = await loaded({ store: { gated: true } });
    const first = h.holder.turnOn();
    await settle();
    expect(h.gates).toHaveLength(1);
    expect(await h.holder.turnOn()).toBe('busy');
    h.gates[0]!.resolve(true);
    expect(await first).toBe('on');
  });

  it('can be asked again after a no, an unsaved one and a thrown box', async () => {
    let answer: 'no' | 'throw' | 'yes' = 'no';
    const h = await loaded({
      confirm: async () => {
        if (answer === 'throw') throw new Error('boom');
        return answer === 'yes';
      },
      store: { fallback: false },
    });
    expect(await h.holder.turnOn()).toBe('cancelled');
    answer = 'throw';
    expect(await h.holder.turnOn()).toBe('not-asked');
    answer = 'yes';
    expect(await h.holder.turnOn()).toBe('not-saved');
    // the failed turn-on left an off to save: it is refused until that is saved, then the owner can try again
    expect(await h.holder.turnOn()).toBe('not-saved');
    h.answers.push(true, true);
    await h.fire(); // the off is saved
    expect(await h.holder.turnOn()).toBe('on');
  });

  it('after the box was shown and the app began to quit, a yes saves nothing', async () => {
    const box = gatedConfirm();
    const h = await loaded({ confirm: box.confirm });
    const result = h.holder.turnOn();
    await settle();
    h.holder.stop();
    box.asked[0]!(true);
    expect(await result).toBe('not-allowed');
    expect(h.saves).toEqual([]);
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.lines).toEqual(['[main] production orders: turn-on refused (the app is quitting)']);
    expect(h.rows).toEqual([REFUSED_ROW]);
  });

  it('after the app began to quit, a turn-on does not even ask', async () => {
    const h = await loaded();
    h.holder.stop();
    expect(await h.holder.turnOn()).toBe('not-allowed');
    expect(h.confirms.n).toBe(0);
    expect(h.saves).toEqual([]);
    expect(h.lines).toEqual(['[main] production orders: turn-on refused (the app is quitting)']);
  });
});

describe('turnOn: saved before it is on', () => {
  it('stays off in memory until the save answers true', async () => {
    const h = await loaded({ store: { gated: true } });
    const result = h.holder.turnOn();
    await settle();
    expect(h.saves).toEqual([true]);
    expect(h.holder.state().on).toBe(false);
    expect(h.told).toEqual([]);
    h.gates[0]!.resolve(true);
    expect(await result).toBe('on');
    expect(h.holder.state().on).toBe(true);
  });

  it('a save that answers false stays off: not-saved', async () => {
    const h = await loaded({ store: { fallback: false } });
    expect(await h.holder.turnOn()).toBe('not-saved');
    // still off, but the failed write may have left the file saying on: an off is pending (shown as saving)
    expect(h.holder.state()).toEqual({ on: false, saving: true });
    expect(h.told).toEqual([{ on: false, saving: true }]);
    expect(h.lines).toEqual(['[main] production orders: could not be saved', '[main] production orders: turn-on refused (not saved)']);
    expect(h.rows).toEqual([REFUSED_ROW]);
  });

  it('a failed turn-on save leaves an off to save: retried in the background, and written at quit', async () => {
    const h = await loaded({ store: { fallback: false } });
    expect(await h.holder.turnOn()).toBe('not-saved');
    expect(h.holder.state()).toEqual({ on: false, saving: true });
    expect(h.live().map((t) => t.ms)).toEqual([1000]);
    // the retry saves an off (never an on) and clears saving
    h.answers.push(true);
    await h.fire();
    expect(h.saves).toEqual([true, false]);
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.live()).toHaveLength(0);
    expect(h.told).toEqual([
      { on: false, saving: true },
      { on: false, saving: false },
    ]);
    // another failed turn-on, and the app quits before the retry: flushOnQuit writes the off
    expect(await h.holder.turnOn()).toBe('not-saved');
    h.holder.stop();
    h.lines.length = 0;
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(1);
    expect(h.lines).toEqual(['[main] production orders: off saved at quit']);
  });

  it('a failed turn-on save whose off is not saved yet refuses the next turn-on, without asking or writing', async () => {
    const h = await loaded({ store: { fallback: false } });
    expect(await h.holder.turnOn()).toBe('not-saved');
    h.lines.length = 0;
    h.rows.length = 0;
    const asked = h.confirms.n;
    const saved = h.saves.length;
    expect(await h.holder.turnOn()).toBe('not-saved');
    expect(h.confirms.n).toBe(asked);
    expect(h.saves).toHaveLength(saved); // nothing written over the pending off's temporary file
    expect(h.lines).toEqual(['[main] production orders: turn-on refused (an earlier off is not saved yet)']);
    expect(h.rows).toEqual([REFUSED_ROW]);
  });

  it('a turn-on after an off that was not saved is refused until the retry saves the off', async () => {
    const h = await loaded();
    await h.holder.turnOn();
    h.answers.push(false);
    expect(await h.holder.turnOff()).toBe('not-saved');
    expect(h.holder.state()).toEqual({ on: false, saving: true });
    const asked = h.confirms.n;
    expect(await h.holder.turnOn()).toBe('not-saved');
    expect(h.confirms.n).toBe(asked);
    expect(h.saves).toEqual([true, false]);
    // the retry saves the off, and then the owner can turn it on again
    await h.fire();
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(await h.holder.turnOn()).toBe('on');
    expect(h.holder.state()).toEqual({ on: true, saving: false });
  });

  it('a save that throws stays off: not-saved', async () => {
    const h = await loaded({ store: { fallback: 'throw' } });
    expect(await h.holder.turnOn()).toBe('not-saved');
    expect(h.holder.state().on).toBe(false);
  });

  it('a save that answers anything but exactly true stays off', async () => {
    for (const odd of ['yes', 1, 0, 'true']) {
      const h = await loaded({ store: { fallback: odd } });
      expect(await h.holder.turnOn()).toBe('not-saved');
      expect(h.holder.state().on).toBe(false);
    }
  });

  it('a turnOff asked while the box is open cancels the turn-on, with nothing saved for it', async () => {
    const box = gatedConfirm();
    const h = await loaded({ confirm: box.confirm });
    const result = h.holder.turnOn();
    await settle();
    await h.holder.turnOff();
    box.asked[0]!(true);
    expect(await result).toBe('cancelled');
    expect(h.holder.state().on).toBe(false);
    expect(h.saves).toEqual([false]);
    expect(h.rows).toEqual([REFUSED_ROW]);
  });

  it('a turnOff asked during the save keeps it off, and its own save follows', async () => {
    const h = await loaded({ store: { gated: true } });
    const result = h.holder.turnOn();
    await settle();
    const off = h.holder.turnOff();
    await settle();
    h.gates[0]!.resolve(true); // the on is saved...
    await settle();
    expect(await result).toBe('cancelled'); // ...but the turn-on is overtaken
    expect(h.holder.state().on).toBe(false);
    expect(h.saves).toEqual([true, false]);
    h.gates[1]!.resolve(true);
    expect(await off).toBe('off');
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.rows).toEqual([REFUSED_ROW]);
  });

  it('a turn-on that works writes one audit row and tells the listeners once', async () => {
    const h = await loaded();
    await h.holder.turnOn();
    expect(h.rows).toEqual([ON_ROW]);
    expect(h.told).toEqual([{ on: true, saving: false }]);
  });

  it('audit and log that throw change nothing', async () => {
    const h = await loaded({
      audit: () => {
        throw new Error('audit failed');
      },
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(await h.holder.turnOn()).toBe('on');
    expect(await h.holder.turnOff()).toBe('off');
  });
});

describe('turnOff', () => {
  it('turns off at once in memory, then saves; listeners are told first', async () => {
    const gated = build({ store: { gated: true } });
    await gated.holder.load();
    const on = gated.holder.turnOn();
    await settle();
    gated.gates[0]!.resolve(true);
    await on;
    gated.told.length = 0;
    const off = gated.holder.turnOff();
    expect(gated.holder.state()).toEqual({ on: false, saving: true });
    expect(gated.told).toEqual([{ on: false, saving: true }]);
    await settle();
    expect(gated.saves).toEqual([true, false]);
    gated.gates[1]!.resolve(true);
    expect(await off).toBe('off');
    expect(gated.holder.state()).toEqual({ on: false, saving: false });
    expect(gated.told).toEqual([
      { on: false, saving: true },
      { on: false, saving: false },
    ]);
  });

  it('logs its line and writes one audit row when it was on', async () => {
    const h = await loaded();
    await h.holder.turnOn();
    h.lines.length = 0;
    h.rows.length = 0;
    expect(await h.holder.turnOff()).toBe('off');
    expect(h.lines).toEqual(['[main] production orders: off']);
    expect(h.rows).toEqual([OFF_ROW]);
    expect(h.saves).toEqual([true, false]);
  });

  it('writes no audit row when it was off already, but still saves off', async () => {
    const h = await loaded();
    expect(await h.holder.turnOff()).toBe('off');
    expect(h.rows).toEqual([]);
    expect(h.saves).toEqual([false]);
  });

  it('a save that fails stays off in memory, shows saving, and is retried (1 s, doubling to 30 s)', async () => {
    const h = await loaded({ store: { fallback: false } });
    expect(await h.holder.turnOff()).toBe('not-saved');
    expect(h.holder.state()).toEqual({ on: false, saving: true });
    expect(h.lines).toContain('[main] production orders: could not be saved');
    expect(h.live().map((t) => t.ms)).toEqual([1000]);
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      await h.fire();
      waits.push(h.live()[0]!.ms);
    }
    expect(waits).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(h.live()).toHaveLength(1);
  });

  it('a retry that saves stops the loop, clears saving and says so', async () => {
    const h = await loaded({ store: { fallback: false } });
    await h.holder.turnOff();
    h.told.length = 0;
    h.answers.push(false, true);
    await h.fire(); // fails
    expect(h.holder.state().saving).toBe(true);
    await h.fire(); // saves
    expect(h.holder.state()).toEqual({ on: false, saving: false });
    expect(h.told).toEqual([{ on: false, saving: false }]);
    expect(h.live()).toHaveLength(0);
    expect(h.lines).toContain('[main] production orders: the off is saved');
    expect(h.saves.every((v) => v === false)).toBe(true);
  });

  it('a second failed off after a first cycle ended starts a fresh retry at 1 s, and only one timer', async () => {
    const h = await loaded({ store: { fallback: false } });
    expect(await h.holder.turnOff()).toBe('not-saved');
    expect(h.live().map((t) => t.ms)).toEqual([1000]);
    await h.fire(); // fails: the wait doubles
    expect(h.live().map((t) => t.ms)).toEqual([2000]);
    h.answers.push(true);
    await h.fire(); // saves: the cycle ends
    expect(h.holder.state().saving).toBe(false);
    expect(h.live()).toHaveLength(0);
    // a second cycle: the flag and the wait start over
    expect(await h.holder.turnOff()).toBe('not-saved');
    expect(h.live().map((t) => t.ms)).toEqual([1000]);
    await h.fire();
    expect(h.live().map((t) => t.ms)).toEqual([2000]);
  });

  it('a second failed off while a retry loop runs starts no second loop: one timer, and one save per firing', async () => {
    const h = await loaded({ store: { fallback: false } });
    expect(await h.holder.turnOff()).toBe('not-saved');
    expect(h.live().map((t) => t.ms)).toEqual([1000]);
    expect(await h.holder.turnOff()).toBe('not-saved'); // fails too, while the first loop waits
    expect(h.live().map((t) => t.ms)).toEqual([1000]);
    const before = h.saves.length;
    await h.fire(); // fails: the one loop waits again, at the doubled wait
    expect(h.saves).toHaveLength(before + 1);
    expect(h.live().map((t) => t.ms)).toEqual([2000]);
  });

  it('a timer that fired and waits behind a busy chain does not save once stop() has come', async () => {
    const h = await loaded({ store: { gated: true } });
    const first = h.holder.turnOff();
    await settle();
    h.gates[0]!.reject(); // not saved: a retry timer is armed
    expect(await first).toBe('not-saved');
    expect(h.live().map((t) => t.ms)).toEqual([1000]);
    const second = h.holder.turnOff(); // the chain is busy with this save (gated)
    await settle();
    expect(h.saves).toEqual([false, false]);
    await h.fire(); // the timer fires: its task waits behind the second save
    expect(h.saves).toEqual([false, false]);
    h.holder.stop();
    h.gates[1]!.resolve(false); // the second save fails too; the stopped holder starts no retry
    expect(await second).toBe('not-saved');
    await settle();
    expect(h.saves).toEqual([false, false]); // the stale task saved nothing
    expect(h.live()).toHaveLength(0);
    expect(h.holder.state()).toEqual({ on: false, saving: true });
  });

  it('a save that throws is not saved and never throws out', async () => {
    const h = await loaded({ store: { fallback: 'throw' } });
    expect(await h.holder.turnOff()).toBe('not-saved');
  });

  it('a save that answers anything but exactly true is not saved', async () => {
    const h = await loaded({ store: { fallback: 'yes' } });
    expect(await h.holder.turnOff()).toBe('not-saved');
    expect(h.holder.state().saving).toBe(true);
  });

  it('an overtaken turnOff is not saved: the later one saves', async () => {
    const h = await loaded({ store: { gated: true } });
    const first = h.holder.turnOff();
    const second = h.holder.turnOff();
    await settle();
    expect(h.saves).toEqual([false]);
    h.gates[0]!.resolve(true);
    expect(await first).toBe('off');
    expect(await second).toBe('off');
    expect(h.holder.state()).toEqual({ on: false, saving: false });
  });

  it('in a run that is not production, it is off, tells nobody and touches no file', async () => {
    const h = await loaded({ environment: NOT_PRODUCTION });
    expect(await h.holder.turnOff()).toBe('off');
    expect(h.saves).toEqual([]);
    expect(h.told).toEqual([]);
    expect(h.holder.state()).toEqual({ on: false, saving: false });
  });
});

describe('stop and flushOnQuit', () => {
  it('stop clears the retry timer and starts none after', async () => {
    const h = await loaded({ store: { fallback: false } });
    await h.holder.turnOff();
    expect(h.live()).toHaveLength(1);
    h.holder.stop();
    expect(h.live()).toHaveLength(0);
    await h.holder.turnOff();
    expect(h.live()).toHaveLength(0);
  });

  it('writes an off that is in memory and not saved, with the store\'s offSync, and logs it', async () => {
    const h = await loaded({ store: { fallback: false } });
    await h.holder.turnOff();
    h.holder.stop();
    h.lines.length = 0;
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(1);
    expect(h.lines).toEqual(['[main] production orders: off saved at quit']);
  });

  it('says it could not when offSync answers false or anything but true, or throws', async () => {
    for (const answer of [false, 'throw'] as const) {
      const h = await loaded({ store: { fallback: false } });
      await h.holder.turnOff();
      h.sync.answer = answer;
      h.lines.length = 0;
      expect(() => h.holder.flushOnQuit()).not.toThrow();
      expect(h.lines).toEqual(['[main] production orders: could not be saved at quit']);
    }
  });

  it('says it could not when offSync answers anything but exactly true (a truthy or empty answer is not a save)', async () => {
    for (const answer of ['yes', 1, 0, null, undefined]) {
      const h = await loaded({ store: { fallback: false } });
      await h.holder.turnOff();
      h.sync.answer = answer as unknown as boolean;
      h.lines.length = 0;
      h.holder.flushOnQuit();
      expect(h.lines).toEqual(['[main] production orders: could not be saved at quit']);
    }
  });

  it('writes nothing when the off is saved', async () => {
    const h = await loaded();
    await h.holder.turnOff();
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(0);
  });

  it('writes nothing when it is on, and nothing when it was never turned off', async () => {
    const h = await loaded();
    await h.holder.turnOn();
    h.holder.flushOnQuit();
    expect(h.sync.calls).toBe(0);
    const fresh = await loaded();
    fresh.holder.flushOnQuit();
    expect(fresh.sync.calls).toBe(0);
  });
});

describe('the listeners and the order of changes', () => {
  it('does not tell the same state twice', async () => {
    const h = await loaded();
    await h.holder.turnOn();
    await h.holder.turnOn(); // on already: nothing changes
    expect(h.told).toEqual([{ on: true, saving: false }]);
    // an off that saves tells the unsaved state and then the saved one, each once
    h.told.length = 0;
    await h.holder.turnOff();
    expect(h.told).toEqual([
      { on: false, saving: true },
      { on: false, saving: false },
    ]);
  });

  it('gives each listener its own copy, and a listener that throws harms nothing', async () => {
    const h = await loaded();
    const seen: ProductionOrdersState[] = [];
    h.holder.onChange(() => {
      throw new Error('listener failed');
    });
    h.holder.onChange((s) => {
      s.on = false;
      seen.push(s);
    });
    expect(await h.holder.turnOn()).toBe('on');
    expect(h.holder.state().on).toBe(true);
    expect(seen).toHaveLength(1);
    expect(h.told).toEqual([{ on: true, saving: false }]);
    expect(h.lines).toContain('[main] production orders: a listener failed');
  });

  it('stops telling a listener that unsubscribed', async () => {
    const h = await loaded();
    const seen: ProductionOrdersState[] = [];
    const stop = h.holder.onChange((s) => seen.push(s));
    stop();
    await h.holder.turnOn();
    expect(seen).toEqual([]);
  });

  it('runs the store\'s changes one at a time, in the order asked', async () => {
    const h = await loaded({ store: { gated: true } });
    const on = h.holder.turnOn();
    await settle();
    const off = h.holder.turnOff();
    await settle();
    expect(h.saves).toEqual([true]); // the off waits for the on's save
    h.gates[0]!.resolve(true);
    await settle();
    expect(h.saves).toEqual([true, false]);
    h.gates[1]!.resolve(true);
    await Promise.all([on, off]);
  });

  it('state() is a fresh object each time', async () => {
    const h = await loaded();
    const a = h.holder.state();
    a.on = true;
    expect(h.holder.state().on).toBe(false);
  });
});
