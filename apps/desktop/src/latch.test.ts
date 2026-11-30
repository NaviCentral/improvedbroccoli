import { describe, expect, it } from 'vitest';
import { createLatchStore, isLatchState, latchFileName, OP_TIMEOUT_MS, parseLatch, RETRY_MS, TRIES, type LatchFileIo, type LatchKnown, type LatchState } from './latch';

const DIR = 'C:/fake/improvedbroccoli';
const FILE = `${DIR}/latch-production.json`;
const TMP = `${FILE}.tmp`;
const MARKER = `${FILE}.latched`;
const MARKER2 = `${FILE}.latched2`;

interface Fail {
  /** The error code every read throws, or null for an error with no code at all. */
  read?: string | null;
  /** With `read`: only this many reads fail, then they work again. */
  readTimes?: number;
  write?: string;
  /** With `write`: only this many writes fail. */
  writeTimes?: number;
  /** A write that stops part-way, in the temporary file. */
  half?: boolean;
  rename?: string;
  /** With `rename`: only this many renames fail. */
  renameTimes?: number;
  unlink?: string;
  /** With `unlink`: only this many removals fail. */
  unlinkTimes?: number;
  /** The code every synchronous write throws, and every synchronous removal. */
  writeSync?: string;
  unlinkSync?: string;
  /** The code every synchronous read throws, on these paths only (every path when `readSyncAt` is left out). */
  readSync?: string;
  readSyncAt?: string[];
  /** Each write takes a while, so overlapping changes would show. */
  slowWrite?: boolean;
}

function fakeIo(files: Record<string, string> = {}, fail: Fail = {}) {
  const calls: string[] = [];
  let reads = 0;
  let renames = 0;
  let writes = 0;
  let unlinks = 0;
  const io: LatchFileIo = {
    readFile: async (p) => {
      calls.push(`read ${p}`);
      reads++;
      if (fail.read !== undefined && (fail.readTimes === undefined || reads <= fail.readTimes)) {
        if (fail.read === null) throw new Error('read failed');
        throw Object.assign(new Error('read failed'), { code: fail.read });
      }
      if (!(p in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return files[p]!;
    },
    writeFile: async (p, text) => {
      calls.push(`write ${p}`);
      writes++;
      if (fail.slowWrite) await new Promise((resolve) => setTimeout(resolve, 5));
      const failing = fail.write && (fail.writeTimes === undefined || writes <= fail.writeTimes);
      if (failing && fail.half) files[p] = text.slice(0, 5);
      if (failing) throw Object.assign(new Error('write failed'), { code: fail.write });
      files[p] = text;
    },
    rename: async (from, to) => {
      calls.push(`rename ${from} -> ${to}`);
      renames++;
      if (fail.rename && (fail.renameTimes === undefined || renames <= fail.renameTimes)) throw Object.assign(new Error('rename failed'), { code: fail.rename });
      files[to] = files[from]!;
      delete files[from];
    },
    unlink: async (p) => {
      calls.push(`unlink ${p}`);
      unlinks++;
      if (fail.unlink && (fail.unlinkTimes === undefined || unlinks <= fail.unlinkTimes)) throw Object.assign(new Error('unlink failed'), { code: fail.unlink });
      if (!(p in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      delete files[p];
    },
    readFileSync: (p) => {
      calls.push(`readSync ${p}`);
      if (fail.readSync && (fail.readSyncAt === undefined || fail.readSyncAt.includes(p))) throw Object.assign(new Error('read failed'), { code: fail.readSync });
      if (!(p in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return files[p]!;
    },
    writeFileSync: (p, text) => {
      calls.push(`writeSync ${p}`);
      if (fail.writeSync) throw Object.assign(new Error('write failed'), { code: fail.writeSync });
      files[p] = text;
    },
    unlinkSync: (p) => {
      calls.push(`unlinkSync ${p}`);
      if (fail.unlinkSync) throw Object.assign(new Error('unlink failed'), { code: fail.unlinkSync });
      if (!(p in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      delete files[p];
    },
  };
  return { io, files, calls };
}

/** The writes and renames and removals among the calls: what changed on disk. */
const changes = (calls: string[]) => calls.filter((c) => !c.startsWith('read'));

/** A timer seam that never fires by itself: `started` lists the limits asked for, `live` the timers not stopped yet, and `fireAll` times out every live one. */
function fakeTimers() {
  const started: number[] = [];
  const live = new Set<() => void>();
  return {
    started,
    live,
    startTimer: (ms: number, onTimeout: () => void): (() => void) => {
      started.push(ms);
      live.add(onTimeout);
      return () => {
        live.delete(onTimeout);
      };
    },
    fireAll: () => {
      for (const fire of [...live]) {
        live.delete(fire);
        fire();
      }
    },
  };
}

/** A store whose pauses don't wait and whose timeouts fire only when a test says; `sleeps` lists each pause asked for. */
function store(io: LatchFileIo, extra: { synthetic?: boolean; opTimeoutMs?: number } = {}) {
  const sleeps: number[] = [];
  const timers = fakeTimers();
  const s = createLatchStore({
    dir: DIR,
    fs: io,
    environment: 'production',
    synthetic: extra.synthetic ?? false,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    startTimer: timers.startTimer,
    ...(extra.opTimeoutMs === undefined ? {} : { opTimeoutMs: extra.opTimeoutMs }),
  });
  return Object.assign(s, { sleeps, timers });
}

/** Waits until `cond` holds, a millisecond at a time. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(cond()).toBe(true);
}

/** Waits for a call that may hang, timing out the hung operations (and only those: the fake operations finish within a tick). */
async function settled<T>(p: Promise<T>, timers: ReturnType<typeof fakeTimers>): Promise<PromiseSettledResult<T>> {
  const box: { r?: PromiseSettledResult<T> } = {};
  void p.then(
    (value) => {
      box.r = { status: 'fulfilled', value };
    },
    (reason: unknown) => {
      box.r = { status: 'rejected', reason };
    },
  );
  for (let i = 0; i < 1000 && box.r === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    timers.fireAll();
  }
  if (box.r === undefined) throw new Error('the call never settled');
  return box.r;
}

type Op = 'readFile' | 'writeFile' | 'rename' | 'unlink';

/** The same io, but calls of `op` (on `path` when given, the first `times` of them) never finish; `hung` lists them. */
function hanging(io: LatchFileIo, op: Op, opts: { path?: string; times?: number } = {}) {
  const hung: string[] = [];
  const orig = io[op] as (...a: string[]) => Promise<unknown>;
  const wrapped = (...a: string[]): Promise<unknown> => {
    if ((opts.path === undefined || a[0] === opts.path) && hung.length < (opts.times ?? Infinity)) {
      hung.push(`${op} ${a[0]}`);
      return new Promise(() => {});
    }
    return orig(...a);
  };
  return { io: { ...io, [op]: wrapped } as LatchFileIo, hung };
}

/**
 * Like `hanging`, but the hung calls (of `op`, on `path` when given, the first `times` of them) finish when the test says: `release(n)` runs
 * the first `n` of them for real (all of them without `n`) and lets them settle, `fail` making them reject instead; `hung` lists them.
 */
function lateIo(io: LatchFileIo, op: Op, opts: { path?: string; times?: number } = {}) {
  const hung: string[] = [];
  const waiting: ((fail: boolean) => void)[] = [];
  const orig = io[op] as (...a: string[]) => Promise<unknown>;
  const wrapped = (...a: string[]): Promise<unknown> => {
    if ((opts.path === undefined || a[0] === opts.path) && hung.length < (opts.times ?? Infinity)) {
      hung.push(`${op} ${a[0]}`);
      return new Promise((resolve, reject) => {
        waiting.push((fail) => (fail ? reject(Object.assign(new Error('late failure'), { code: 'EIO' })) : void orig(...a).then(resolve, reject)));
      });
    }
    return orig(...a);
  };
  const release = async (n?: number, fail = false): Promise<void> => {
    for (const run of waiting.splice(0, n ?? waiting.length)) run(fail);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { io: { ...io, [op]: wrapped } as LatchFileIo, hung, release };
}

/** The same io, but reading `path` always fails as busy (a scanner holds it). */
function busyAt(g: ReturnType<typeof fakeIo>, path: string): LatchFileIo {
  return {
    ...g.io,
    readFile: async (p) => {
      if (p === path) {
        g.calls.push(`read ${p}`);
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return g.io.readFile(p);
    },
  };
}

/** A fake whose main file can not be read while `lock.on` is set (a scanner holds it), though the temporary file reads normally. */
function lockedMain(files: Record<string, string>, fail: Fail = {}) {
  const fake = fakeIo(files, fail);
  const lock = { on: true };
  const io: LatchFileIo = {
    ...fake.io,
    readFile: async (p) => {
      if (lock.on && p === FILE) {
        fake.calls.push(`read ${p}`);
        throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      }
      return fake.io.readFile(p);
    },
  };
  return { ...fake, io, lock };
}

/** The calls that removed a file. */
const removals = (calls: string[]) => calls.filter((c) => c.startsWith('unlink'));

/** A state whose groups are all on index 0 unless `groupIndexes` says otherwise (the tests that care about indexes give them). */
const st = <T extends { groups: string[]; groupIndexes?: Record<string, number> }>(x: T): T & { groupIndexes: Record<string, number> } => ({
  ...x,
  groupIndexes: x.groupIndexes ?? Object.fromEntries(x.groups.map((g) => [g, 0])),
});
/** What a caller of latch() or latchSync() knows: the groups (some possibly invalid), the valid IDs on index 0. */
const k = (x: { triggerPending: boolean; groups: unknown[] }): LatchKnown => ({
  triggerPending: x.triggerPending,
  groups: x.groups as string[],
  groupIndexes: Object.fromEntries(x.groups.filter((g) => typeof g === 'string').map((g) => [g, 0])),
});
const text = (state: LatchState) => `${JSON.stringify({ version: 2, ...st(state) })}\n`;
const SET: LatchState = st({ latched: true, triggerPending: true, groups: ['g1', 'g2'] });
const LATCHED: LatchState = st({ latched: true, triggerPending: false, groups: [] });
const CLEAR: LatchState = st({ latched: false, triggerPending: false, groups: [] });
const CLEAR_G: LatchState = st({ latched: false, triggerPending: false, groups: ['g1'] });
/** Latched, with groups, and nothing pending: the state a re-arm may start from. */
const HELD: LatchState = st({ latched: true, triggerPending: false, groups: ['g1', 'g2'] });
const LATCHED_G1: LatchState = st({ latched: true, triggerPending: false, groups: ['g1'] });
/** What a marker holds for a `known` with invalid parts: the valid parts are kept one by one, and the flag with them. */
const PARTLY_VALID: [unknown, LatchState][] = [
  [k({ triggerPending: true, groups: ['a', 'a'] }), st({ latched: true, triggerPending: true, groups: ['a'] })],
  [k({ triggerPending: true, groups: [''] }), st({ latched: true, triggerPending: true, groups: [] })],
  [{ triggerPending: true, groups: 'g1', groupIndexes: { g1: 0 } }, st({ latched: true, triggerPending: true, groups: [] })],
  [{ triggerPending: true, groupIndexes: { g1: 0 } }, st({ latched: true, triggerPending: true, groups: [] })],
  [k({ triggerPending: true, groups: ['a', 7, 'x'.repeat(201), 'b', ''] }), st({ latched: true, triggerPending: true, groups: ['a', 'b'] })],
  [{ triggerPending: 'yes', groups: ['g1'], groupIndexes: { g1: 0 } }, st({ latched: true, triggerPending: false, groups: ['g1'] })],
  [{ triggerPending: 1, groups: [] }, LATCHED],
  [{ groups: ['g1'], groupIndexes: { g1: 0 } }, st({ latched: true, triggerPending: false, groups: ['g1'] })],
  [null, LATCHED],
  [7, LATCHED],
  ['x', LATCHED],
];

describe('the latch store: changes and load', () => {
  it('reads back what it saved', async () => {
    const { io } = fakeIo();
    const s = store(io);
    await s.rearm();
    expect(await s.load()).toEqual(CLEAR);
    await s.addGroup('g1', 0);
    await s.addGroup('g2', 0);
    await s.setTriggerPending(true);
    expect(await s.load()).toEqual(SET);
    await s.setTriggerPending(false);
    await s.rearm();
    expect(await s.load()).toEqual(st({ latched: false, triggerPending: false, groups: ['g1', 'g2'] }));
  });

  it('writes a temporary file and renames it over the file', async () => {
    const { io, calls, files } = fakeIo();
    await store(io).rearm();
    expect(changes(calls)).toEqual([`write ${TMP}`, `rename ${TMP} -> ${FILE}`]);
    expect(Object.keys(files)).toEqual([FILE]);
  });

  it('keeps a simulated run in a file of its own', async () => {
    const { io, files } = fakeIo();
    await store(io, { synthetic: true }).rearm();
    expect((await store(io).load()).notice).toBe('missing');
    await store(io).rearm();
    expect(Object.keys(files).sort()).toEqual([`${DIR}/latch-production.json`, `${DIR}/latch-synthetic-production.json`]);
    expect(latchFileName('production', false)).toBe('latch-production.json');
    expect(latchFileName('production', true)).toBe('latch-synthetic-production.json');
  });

  it('needs the environment (production) and whether the run is simulated: no defaults', () => {
    const { io } = fakeIo();
    expect(() => createLatchStore({ dir: DIR, fs: io, synthetic: false } as never)).toThrow();
    expect(() => createLatchStore({ dir: DIR, fs: io, environment: 'staging' as never, synthetic: false })).toThrow();
    expect(() => createLatchStore({ dir: DIR, fs: io, environment: 'demo' as unknown as 'production', synthetic: false })).toThrow();
    expect(() => createLatchStore({ dir: DIR, fs: io, environment: 'production' } as never)).toThrow();
    expect(() => createLatchStore({ dir: DIR, fs: io, environment: 'production', synthetic: 'no' as never })).toThrow();
  });

  it('has no way to save a whole state from outside', () => {
    const s = store(fakeIo().io) as unknown as Record<string, unknown>;
    expect(Object.keys(s).filter((k) => k !== 'sleeps' && k !== 'timers').sort()).toEqual(['addGroup', 'latch', 'latchSync', 'load', 'rearm', 'removeGroup', 'setTriggerPending']);
  });
});

describe('the latch store: a missing file', () => {
  it('reads latched, with the notice missing, and writes nothing', async () => {
    const { io, calls } = fakeIo();
    const read = await store(io).load();
    expect(read).toEqual({ ...LATCHED, notice: 'missing' });
    expect(changes(calls)).toEqual([]);
  });

  it('stays latched when a change is made to it, until the owner re-arms', async () => {
    const { io, files } = fakeIo();
    const s = store(io);
    await s.addGroup('g1', 0);
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'] }));
    await s.setTriggerPending(false);
    expect((await s.load()).latched).toBe(true);
    await s.rearm();
    const read = await s.load();
    expect(read).toEqual(CLEAR_G);
    expect(read).not.toHaveProperty('notice');
  });

  it('a pending trigger on a fresh install is latched too', async () => {
    const { io } = fakeIo();
    await store(io).setTriggerPending(true);
    expect(await store(io).load()).toEqual(st({ latched: true, triggerPending: true, groups: [] }));
  });
});

describe('the latch store fails closed', () => {
  it('reads a damaged file as latched', async () => {
    const damaged = [
      '',
      'not json',
      '{"version":1,"latched":false',
      '[]',
      'null',
      '{"version":2,"latched":false,"triggerPending":false,"groups":[]}',
      '{"latched":false,"triggerPending":false,"groups":[]}',
      '{"version":1,"latched":"false","triggerPending":false,"groups":[]}',
      '{"version":1,"latched":false,"triggerPending":0,"groups":[]}',
      '{"version":1,"latched":false,"triggerPending":false}',
      '{"version":1,"latched":false,"triggerPending":false,"groups":"g1"}',
      '{"version":1,"latched":false,"triggerPending":false,"groups":[7]}',
      '{"version":1,"latched":false,"triggerPending":false,"groups":[],"extra":1}',
      // a pending trigger with no latch is not a file this build writes
      '{"version":1,"latched":false,"triggerPending":true,"groups":["g1"]}',
    ];
    for (const t of damaged) {
      const { io } = fakeIo({ [FILE]: t });
      const read = await store(io).load();
      expect(read.latched, t).toBe(true);
      expect(read.triggerPending, t).toBe(false);
      expect(read.notice, t).toBe('damaged');
    }
  });

  it('reads a file that can not be read as latched, after trying TRIES times in all', async () => {
    for (const code of ['EACCES', 'EPERM', 'EBUSY', 'EISDIR', null]) {
      const { io, calls } = fakeIo({ [FILE]: text(CLEAR) }, { read: code });
      const s = store(io);
      const read = await s.load();
      expect(read.latched, String(code)).toBe(true);
      expect(read.notice, String(code)).toBe('unreadable');
      expect(calls.filter((c) => c === `read ${FILE}`), String(code)).toHaveLength(TRIES);
      expect(s.sleeps.slice(0, TRIES - 1), String(code)).toEqual(Array(TRIES - 1).fill(RETRY_MS));
    }
  });

  it('reads the file after a read that failed for a moment', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR_G) }, { read: 'EBUSY', readTimes: 2 });
    const s = store(io);
    const read = await s.load();
    expect(read).toEqual(CLEAR_G);
    expect(calls.filter((c) => c === `read ${FILE}`)).toHaveLength(3);
    expect(s.sleeps).toEqual([RETRY_MS, RETRY_MS]);
  });

  it('reads a read that gives no text as latched', async () => {
    const io: LatchFileIo = { readFile: async () => undefined as never, writeFile: async () => {}, rename: async () => {}, unlink: async () => {}, readFileSync: () => '', writeFileSync: () => {}, unlinkSync: () => {} };
    const read = await store(io).load();
    expect(read.latched).toBe(true);
    expect(read.notice).toBe('unreadable');
  });

  it('reads the leftover of a cut-off write to the file itself as latched', async () => {
    const { io } = fakeIo({ [FILE]: '{"version":1,"lat' });
    expect((await store(io).load()).latched).toBe(true);
  });
});

describe('the latch store: a leftover temporary file', () => {
  it('takes the stricter of it and the file: latched, pending, and all the groups', async () => {
    const { io } = fakeIo({ [FILE]: text(st({ latched: false, triggerPending: false, groups: ['g1'] })), [TMP]: text(st({ latched: true, triggerPending: true, groups: ['g2'] })) });
    expect(await store(io).load()).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2'] }));
  });

  it('keeps the file\'s latch when the leftover is not latched', async () => {
    const { io } = fakeIo({ [FILE]: text(SET), [TMP]: text(CLEAR) });
    expect(await store(io).load()).toEqual(SET);
  });

  it('does not count a group twice', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR_G), [TMP]: text(CLEAR_G) });
    expect(await store(io).load()).toEqual(CLEAR_G);
  });

  it('reads latched when the leftover does not parse, keeping what the file says', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR_G), [TMP]: '{"version":1,"latc' });
    expect(await store(io).load()).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'], notice: 'damaged' }));
  });

  it('is read even when the file is missing', async () => {
    const { io } = fakeIo({ [TMP]: text(SET) });
    expect(await store(io).load()).toEqual({ ...SET, notice: 'missing' });
  });

  it('reads latched when it can not be read', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR) }, { read: 'EBUSY', readTimes: TRIES });
    const read = await store(io).load();
    expect(read.latched).toBe(true);
    expect(read.notice).toBe('unreadable');
  });

  it('reads latched when only it can not be read, keeping what the file says', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR_G), [TMP]: text(CLEAR) });
    const busy: LatchFileIo = {
      ...io,
      readFile: async (p) => {
        if (p === TMP) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return io.readFile(p);
      },
    };
    expect(await store(busy).load()).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'], notice: 'unreadable' }));
  });

  it('is replaced by the next change', async () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR), [TMP]: '{"cut' });
    await store(io).rearm();
    expect(Object.keys(files)).toEqual([FILE]);
    expect(await store(io).load()).toEqual(CLEAR);
  });
});

describe('a file that can not be read is never written over', () => {
  it('every change but latch() rejects and nothing is written, removed or renamed', async () => {
    const calls: [string, (s: ReturnType<typeof store>) => Promise<void>][] = [
      ['rearm', (s) => s.rearm()],
      ['setTriggerPending', (s) => s.setTriggerPending(true)],
      ['addGroup', (s) => s.addGroup('g9', 0)],
      ['removeGroup', (s) => s.removeGroup('g1')],
    ];
    for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
      for (const [name, run] of calls) {
        const { io, files, calls: log } = fakeIo({ [FILE]: text(HELD) }, { read: code });
        await expect(run(store(io)), `${name} ${code}`).rejects.toThrow();
        expect(changes(log), `${name} ${code}`).toEqual([]);
        expect(files, `${name} ${code}`).toEqual({ [FILE]: text(HELD) });
      }
    }
  });

  it('goes on once the read works again within the tries', async () => {
    const { io, files } = fakeIo({ [FILE]: text(SET) }, { read: 'EBUSY', readTimes: TRIES - 1 });
    await store(io).addGroup('g3', 0);
    expect(parseLatch(files[FILE]!)).toEqual(st({ ...SET, groups: ['g1', 'g2', 'g3'], groupIndexes: undefined }));
  });
});

describe('a damaged file is replaced by a latched one with no groups', () => {
  it('on a change', async () => {
    const { io, files } = fakeIo({ [FILE]: 'garbage' });
    await store(io).addGroup('g1', 0);
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'] }));
  });

  it('on a pending trigger', async () => {
    const { io, files } = fakeIo({ [FILE]: 'garbage' });
    await store(io).setTriggerPending(true);
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: true, groups: [] }));
  });
});

describe('only rearm() writes "not latched"', () => {
  it('latch() sets the latch and keeps the groups and the pending flag', async () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR_G) });
    await store(io).latch();
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'] }));
    const again = fakeIo({ [FILE]: text(SET) });
    await store(again.io).latch();
    expect(parseLatch(again.files[FILE]!)).toEqual(SET);
  });

  it('no other call clears a set latch', async () => {
    const { io, files } = fakeIo({ [FILE]: text(SET) });
    const s = store(io);
    for (const run of [() => s.latch(), () => s.setTriggerPending(false), () => s.addGroup('g3', 0), () => s.addGroup('g1', 0), () => s.removeGroup('g1'), () => s.setTriggerPending(true)]) {
      await run();
      expect(parseLatch(files[FILE]!)?.latched).toBe(true);
    }
  });

  it('rearm() clears the latch, and keeps the groups', async () => {
    const { io, files } = fakeIo({ [FILE]: text(HELD) });
    await store(io).rearm();
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: false, triggerPending: false, groups: ['g1', 'g2'] }));
  });

  it('rearm() writes nothing when the file can not be read, so a hidden latch is not cleared', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(SET) }, { read: 'EBUSY' });
    await expect(store(io).rearm()).rejects.toThrow();
    expect(changes(calls)).toEqual([]);
  });
});

describe('the trigger-pending flag', () => {
  it('survives a reload, with the latch and the groups', async () => {
    const { io } = fakeIo({ [FILE]: text(st({ latched: true, triggerPending: false, groups: ['g1'] })) });
    await store(io).setTriggerPending(true);
    expect(await store(io).load()).toEqual(st({ latched: true, triggerPending: true, groups: ['g1'] }));
    await store(io).setTriggerPending(false);
    expect(await store(io).load()).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'] }));
  });

  it('setting it also sets the latch; clearing it leaves the latch as it was', async () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR) });
    const s = store(io);
    await s.setTriggerPending(true);
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: true, groups: [] }));
    await s.setTriggerPending(false);
    expect(parseLatch(files[FILE]!)).toEqual(LATCHED);
    await s.rearm();
    await s.setTriggerPending(false);
    expect(parseLatch(files[FILE]!)).toEqual(CLEAR);
  });

  it('refuses anything but true or false, and writes nothing', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR) });
    const s = store(io);
    for (const bad of [undefined, null, 1, 0, 'true', {}, []]) await expect(s.setTriggerPending(bad as never), String(bad)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('rejects when the write fails, and the old file stays', async () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR_G) });
    const failing = fakeIo({ ...files }, { rename: 'EPERM' });
    await expect(store(failing.io).setTriggerPending(true)).rejects.toThrow();
    expect(failing.files[FILE]).toBe(text(CLEAR_G));
  });
});

describe('the groups', () => {
  it('adds each once and removes them, keeping the latch and the flag', async () => {
    const { io, files } = fakeIo({ [FILE]: text(st({ latched: true, triggerPending: true, groups: [] })) });
    const s = store(io);
    await s.addGroup('g1', 0);
    await s.addGroup('g2', 0);
    await s.addGroup('g1', 0);
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2'] }));
    await s.removeGroup('g1');
    await s.removeGroup('nope');
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: true, groups: ['g2'] }));
  });

  it('refuses an ID that is not a non-empty string', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR) });
    for (const bad of ['', 7, null, undefined]) await expect(store(io).addGroup(bad as never, 0), String(bad)).rejects.toThrow();
    expect(changes(calls)).toEqual([]);
  });
});

describe('changes run one at a time', () => {
  it('and none is lost when writes are slow', async () => {
    const { io } = fakeIo({}, { slowWrite: true });
    const s = store(io);
    await Promise.all([s.addGroup('a', 0), s.addGroup('b', 0), s.addGroup('c', 0)]);
    expect((await s.load()).groups).toEqual(['a', 'b', 'c']);
  });

  it('keeps the last one asked', async () => {
    const { io } = fakeIo({ [FILE]: text(LATCHED) });
    const s = store(io);
    await Promise.all([s.setTriggerPending(true), s.setTriggerPending(false), s.setTriggerPending(true)]);
    expect(await s.load()).toEqual(st({ latched: true, triggerPending: true, groups: [] }));
  });

  it('and a change after a failed one still runs', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR) });
    const s = store(io);
    const results = await Promise.allSettled([s.addGroup('', 0), s.addGroup('g1', 0)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    expect((await s.load()).groups).toEqual(['g1']);
  });
});

describe('the latch store: a failed write leaves the old file', () => {
  it('when the temporary file can not be written (on a latched file the leftover stays: it may hold the latch)', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(HELD) }, { write: 'ENOSPC', half: true });
    await expect(store(io).rearm()).rejects.toThrow();
    expect(files[FILE]).toBe(text(HELD));
    expect(TMP in files).toBe(true);
    expect(removals(calls)).toEqual([]);
  });

  it('when the rename fails for good', async () => {
    const failing = fakeIo({ [FILE]: text(HELD) }, { rename: 'EIO' });
    await expect(store(failing.io).rearm()).rejects.toThrow();
    expect(failing.files[FILE]).toBe(text(HELD));
    expect(removals(failing.calls)).toEqual([]);
  });
});

describe('the leftover temporary file of a failed change', () => {
  it('is removed after a failed write to an unlatched file, so it does not latch later in silence, and the next change works without help', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { write: 'ENOSPC', half: true, writeTimes: 1 });
    const s = store(io);
    await expect(s.addGroup('g1', 0)).rejects.toThrow();
    expect(calls).toContain(`unlink ${TMP}`);
    expect(files).toEqual({ [FILE]: text(CLEAR) });
    expect(await s.load()).toEqual(CLEAR);
    await s.addGroup('g1', 0);
    expect(await s.load()).toEqual(CLEAR_G);
  });

  it('is removed after a failed rename on an unlatched file, and the next change works without help', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { rename: 'EIO', renameTimes: 1 });
    const s = store(io);
    await expect(s.addGroup('g1', 0)).rejects.toThrow();
    expect(calls).toContain(`unlink ${TMP}`);
    expect(files).toEqual({ [FILE]: text(CLEAR) });
    await s.addGroup('g1', 0);
    expect(await s.load()).toEqual(CLEAR_G);
    expect(Object.keys(files)).toEqual([FILE]);
  });

  it('is removed again when the system says the file is busy', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { rename: 'EIO', unlink: 'EBUSY', unlinkTimes: TRIES - 1 });
    const s = store(io);
    await expect(s.addGroup('g1', 0)).rejects.toThrow('rename failed');
    expect(calls.filter((c) => c === `unlink ${TMP}`)).toHaveLength(TRIES);
    expect(s.sleeps).toEqual(Array(TRIES - 1).fill(RETRY_MS));
    expect(files).toEqual({ [FILE]: text(CLEAR) });
  });

  it('is removed on a best-effort basis: a removal that fails changes nothing, and the change rejects with its own error', async () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR) }, { rename: 'EIO', unlink: 'EPERM' });
    await expect(store(io).addGroup('g1', 0)).rejects.toThrow('rename failed');
    expect(files[FILE]).toBe(text(CLEAR));
  });

  it('stays when the file read as latched', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(LATCHED) }, { write: 'ENOSPC', half: true });
    await expect(store(io).addGroup('g1', 0)).rejects.toThrow();
    expect(TMP in files).toBe(true);
    expect(removals(calls)).toEqual([]);
  });

  it('stays when the file is missing, which reads latched', async () => {
    const { io, files, calls } = fakeIo({}, { write: 'ENOSPC', half: true });
    await expect(store(io).addGroup('g1', 0)).rejects.toThrow();
    expect(TMP in files).toBe(true);
    expect(removals(calls)).toEqual([]);
  });

  it('stays when the state being written is latched, and then it holds the latch', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { rename: 'EIO' });
    const s = store(io);
    await expect(s.setTriggerPending(true)).rejects.toThrow();
    expect(removals(calls)).toEqual([]);
    expect(files[TMP]).toBe(text(st({ latched: true, triggerPending: true, groups: [] })));
    expect(await s.load()).toEqual(st({ latched: true, triggerPending: true, groups: [] }));
  });
});

describe('the rename is tried again', () => {
  it('when the system says the file is busy or refused, up to TRIES times', async () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { rename: code, renameTimes: TRIES - 1 });
      const s = store(io);
      await s.addGroup('g1', 0);
      expect(parseLatch(files[FILE]!), code).toEqual(CLEAR_G);
      expect(calls.filter((c) => c.startsWith('rename')), code).toHaveLength(TRIES);
      expect(s.sleeps, code).toEqual(Array(TRIES - 1).fill(RETRY_MS));
    }
  });

  it('and gives up after TRIES, leaving the old file', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { rename: 'EBUSY' });
    await expect(store(io).addGroup('g1', 0)).rejects.toThrow();
    expect(calls.filter((c) => c.startsWith('rename'))).toHaveLength(TRIES);
    expect(files[FILE]).toBe(text(CLEAR));
  });

  it('but not for any other error', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR) }, { rename: 'ENOSPC' });
    const s = store(io);
    await expect(s.addGroup('g1', 0)).rejects.toThrow();
    expect(calls.filter((c) => c.startsWith('rename'))).toHaveLength(1);
    expect(s.sleeps).toEqual([]);
  });
});

describe('the write of the temporary file is tried again', () => {
  it('when the system says the file is busy or refused, up to TRIES times', async () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { write: code, writeTimes: TRIES - 1 });
      const s = store(io);
      await s.addGroup('g1', 0);
      expect(parseLatch(files[FILE]!), code).toEqual(CLEAR_G);
      expect(calls.filter((c) => c.startsWith('write')), code).toHaveLength(TRIES);
      expect(s.sleeps, code).toEqual(Array(TRIES - 1).fill(RETRY_MS));
    }
  });

  it('and gives up after TRIES, leaving the old file', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { write: 'EBUSY' });
    await expect(store(io).addGroup('g1', 0)).rejects.toThrow();
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(TRIES);
    expect(files[FILE]).toBe(text(CLEAR));
  });

  it('but not for any other error', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR) }, { write: 'ENOSPC' });
    const s = store(io);
    await expect(s.addGroup('g1', 0)).rejects.toThrow();
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(1);
    expect(s.sleeps).toEqual([]);
  });
});

describe('the removal of the file is tried again', () => {
  // latch() reaches the removal only when the normal change and the marker both failed; a write that fails for good (ENOSPC) does that.
  it('when the system says the file is busy or refused, up to TRIES times', async () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { write: 'ENOSPC', unlink: code, unlinkTimes: TRIES - 1 });
      const s = store(io);
      await s.latch();
      expect(files, code).not.toHaveProperty(FILE);
      expect(calls.filter((c) => c === `unlink ${FILE}`), code).toHaveLength(TRIES);
      expect(s.sleeps, code).toEqual(Array(TRIES - 1).fill(RETRY_MS));
    }
  });

  it('and gives up after TRIES, and then latch() rejects', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR) }, { write: 'ENOSPC', unlink: 'EBUSY' });
    await expect(store(io).latch()).rejects.toThrow();
    expect(calls.filter((c) => c === `unlink ${FILE}`)).toHaveLength(TRIES);
    expect(files[FILE]).toBe(text(CLEAR));
  });

  it('but a file that is already gone is done at once', async () => {
    const { io, calls } = fakeIo({}, { write: 'ENOSPC' });
    const s = store(io);
    await s.latch();
    expect(calls.filter((c) => c === `unlink ${FILE}`)).toHaveLength(1);
    expect(s.sleeps).toEqual([]);
  });
});

describe('latch() when the normal change fails', () => {
  // The marker is safe: the next read takes the stricter of it, the leftover and the file (KaDesk's decision 21's rule for a leftover).
  it('on a file that can not be read, writes the marker, leaves the main file alone, and the next load is latched', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G) });
    const s = store(g.io);
    await s.latch();
    expect(changes(g.calls)).toEqual([`write ${MARKER}`]);
    expect(g.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED) });
    expect((await s.load()).latched).toBe(true);
    // once the file can be read again, the latch holds and the file's groups are still there
    g.lock.on = false;
    expect(await s.load()).toEqual(LATCHED_G1);
  });

  it('does the same whatever the code of the error that stops the read', async () => {
    for (const code of ['EBUSY', 'EPERM', 'EACCES', null]) {
      const g = fakeIo({ [FILE]: text(CLEAR_G) });
      const io: LatchFileIo = {
        ...g.io,
        readFile: async (p) => {
          if (p === FILE) throw code === null ? new Error('read failed') : Object.assign(new Error('read failed'), { code });
          return g.io.readFile(p);
        },
      };
      expect(await store(io).latch(), String(code)).toBe('marker');
      expect(g.files, String(code)).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED) });
    }
  });

  it('on a file that reads, with a rename that keeps failing, writes the marker and does not remove the file', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR_G) }, { rename: 'EPERM' });
    const s = store(io);
    await s.latch();
    expect(removals(calls)).toEqual([]);
    // the failed change's temporary file is left (it may hold the latch), and the marker is its own file
    expect(files).toEqual({ [FILE]: text(CLEAR_G), [TMP]: text(LATCHED_G1), [MARKER]: text(LATCHED) });
    expect(await s.load()).toEqual(LATCHED_G1);
  });

  it('tries the marker again when the system says the file is busy, and still does not remove the main file', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G) }, { write: 'EBUSY', writeTimes: TRIES - 1 });
    const s = store(g.io);
    await s.latch();
    expect(g.calls.filter((c) => c === `write ${MARKER}`)).toHaveLength(TRIES);
    // the pauses of the locked file's reads, then those of the write's tries
    expect(s.sleeps).toEqual(Array(2 * (TRIES - 1)).fill(RETRY_MS));
    expect(g.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED) });
  });

  it('never removes the temporary file itself, whatever fails', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR) }, { write: 'ENOSPC', half: true });
    await store(io).latch();
    expect(calls).not.toContain(`unlink ${TMP}`);
  });

  it('removes the main file when the marker can not be written either, and then it reads latched', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G) }, { write: 'ENOSPC' });
    const s = store(g.io);
    await s.latch();
    expect(changes(g.calls)).toEqual([`write ${MARKER}`, `write ${MARKER2}`, `unlink ${FILE}`]);
    expect(g.files).not.toHaveProperty(FILE);
    g.lock.on = false;
    expect(await s.load()).toEqual({ ...LATCHED, notice: 'missing' });
  });

  it('writes the marker before it considers removing the main file', async () => {
    const { io, calls, files } = fakeIo({ [FILE]: text(CLEAR_G) }, { rename: 'EPERM' });
    await store(io).latch();
    expect(calls.filter((c) => c === `write ${MARKER}`)).toHaveLength(1);
    expect(removals(calls)).toEqual([]);
    expect(files[FILE]).toBe(text(CLEAR_G));
  });

  it('is fine if the file is already gone', async () => {
    const { io } = fakeIo({}, { write: 'ENOSPC' });
    await store(io).latch();
  });

  it('rejects only when the normal change, the marker and the removal all failed', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR) }, { write: 'ENOSPC', unlink: 'EPERM' });
    await expect(store(g.io).latch()).rejects.toThrow();
    expect(g.calls.filter((c) => c === `unlink ${FILE}`)).toHaveLength(TRIES);
    expect(g.files[FILE]).toBe(text(CLEAR));
    // the marker settles it: the removal, which would fail here, is never reached
    const marked = fakeIo({ [FILE]: text(CLEAR) }, { rename: 'EPERM', unlink: 'EPERM' });
    await store(marked.io).latch();
    expect(removals(marked.calls)).toEqual([]);
    expect(marked.files[MARKER]).toBe(text(LATCHED));
    // the removal settles it
    const removed = fakeIo({ [FILE]: text(CLEAR) }, { write: 'ENOSPC' });
    await store(removed.io).latch();
    expect(removed.calls.filter((c) => c === `unlink ${FILE}`)).toHaveLength(1);
    expect(removed.files).not.toHaveProperty(FILE);
    // the normal change settles it: neither fall back is reached
    const normal = fakeIo({ [FILE]: text(CLEAR) }, { unlink: 'EPERM' });
    await store(normal.io).latch();
    expect(changes(normal.calls)).toEqual([`write ${TMP}`, `rename ${TMP} -> ${FILE}`]);
  });

  it('still sets and keeps the latch the normal way when nothing fails', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR_G) });
    await store(io).latch();
    expect(parseLatch(files[FILE]!)).toEqual(LATCHED_G1);
    expect(changes(calls)).toEqual([`write ${TMP}`, `rename ${TMP} -> ${FILE}`]);
  });

  it('is only for latch(): re-arming never removes the file', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(HELD) }, { rename: 'EPERM' });
    await expect(store(io).rearm()).rejects.toThrow();
    expect(removals(calls)).toEqual([]);
  });

  it('puts what the caller knew into the marker, and keeps the valid parts of an answer that is partly invalid', async () => {
    const known = k({ triggerPending: true, groups: ['g7', 'g8'] });
    const g = lockedMain({ [FILE]: text(CLEAR_G) });
    await store(g.io).latch(known);
    expect(g.files[MARKER]).toBe(text(st({ latched: true, triggerPending: true, groups: ['g7', 'g8'] })));
    for (const [bad, expected] of PARTLY_VALID) {
      const h = lockedMain({ [FILE]: text(CLEAR_G) });
      await store(h.io).latch(bad as never);
      expect(h.files[MARKER], JSON.stringify(bad)).toBe(text(expected));
    }
  });

  it('keeps a leftover that holds the pending flag and groups: the marker is a file of its own', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G), [TMP]: text(SET) });
    const s = store(g.io);
    await s.latch();
    expect(g.files[TMP]).toBe(text(SET));
    expect(g.files[MARKER]).toBe(text(LATCHED));
    g.lock.on = false;
    expect(await s.load()).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2'] }));
  });
});

describe('rearm() is refused while a trigger is pending', () => {
  it('from the file: it rejects, writes nothing and leaves the file', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(SET) });
    await expect(store(io).rearm()).rejects.toThrow('a trigger is still pending');
    expect(changes(calls)).toEqual([]);
    expect(files).toEqual({ [FILE]: text(SET) });
  });

  it('from a leftover temporary file', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(HELD), [TMP]: text(SET) });
    await expect(store(io).rearm()).rejects.toThrow('a trigger is still pending');
    expect(changes(calls)).toEqual([]);
    expect(files).toEqual({ [FILE]: text(HELD), [TMP]: text(SET) });
  });

  it('works once the flag is cleared, and then keeps the groups', async () => {
    const { io, files } = fakeIo({ [FILE]: text(SET) });
    const s = store(io);
    await s.setTriggerPending(false);
    await s.rearm();
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: false, triggerPending: false, groups: ['g1', 'g2'] }));
  });
});

describe('latchSync(), the last attempt at quit', () => {
  it('writes the marker and leaves the file alone', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR_G) });
    const s = store(io);
    expect(s.latchSync()).toBe(true);
    expect(changes(calls)).toEqual([`writeSync ${MARKER}`]);
    expect(files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED) });
    expect(await s.load()).toEqual(LATCHED_G1);
  });

  it('puts what the caller knew into the marker, and keeps the valid parts of an answer that is partly invalid', () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR_G) });
    expect(store(io).latchSync(k({ triggerPending: true, groups: ['g7'] }))).toBe(true);
    expect(files[MARKER]).toBe(text(st({ latched: true, triggerPending: true, groups: ['g7'] })));
    for (const [bad, expected] of PARTLY_VALID) {
      const h = fakeIo({ [FILE]: text(CLEAR_G) });
      expect(store(h.io).latchSync(bad as never)).toBe(true);
      expect(h.files[MARKER], JSON.stringify(bad)).toBe(text(expected));
    }
  });

  it('keeps a leftover that holds the pending flag and groups: the marker is a file of its own', async () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR_G), [TMP]: text(SET) });
    const s = store(io);
    expect(s.latchSync()).toBe(true);
    expect(files[TMP]).toBe(text(SET));
    expect(await s.load()).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2'] }));
  });

  it('removes the file when the marker can not be written', () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR_G) }, { writeSync: 'EPERM' });
    expect(store(io).latchSync()).toBe(true);
    expect(changes(calls)).toEqual([`writeSync ${MARKER}`, `writeSync ${MARKER2}`, `unlinkSync ${FILE}`]);
    expect(files).not.toHaveProperty(FILE);
  });

  it('counts a file that is already gone as done', () => {
    const { io } = fakeIo({}, { writeSync: 'EPERM' });
    expect(store(io).latchSync()).toBe(true);
  });

  it('returns false, and does not throw, when both fail', () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR_G) }, { writeSync: 'EPERM', unlinkSync: 'EPERM' });
    const s = store(io);
    expect(() => s.latchSync()).not.toThrow();
    expect(s.latchSync()).toBe(false);
    expect(files).toEqual({ [FILE]: text(CLEAR_G) });
  });

  it('does not throw for an error that is no Error, or for operations that are missing', () => {
    const thrower: LatchFileIo = {
      ...fakeIo().io,
      writeFileSync: () => {
        throw 'nope';
      },
      unlinkSync: () => {
        throw null;
      },
    };
    expect(store(thrower).latchSync()).toBe(false);
    expect(store({ ...fakeIo().io, writeFileSync: undefined as never, unlinkSync: undefined as never }).latchSync()).toBe(false);
  });

  it('does not retry or wait', () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR) }, { writeSync: 'EBUSY', unlinkSync: 'EBUSY' });
    const s = store(io);
    expect(s.latchSync()).toBe(false);
    expect(changes(calls)).toEqual([`writeSync ${MARKER}`, `writeSync ${MARKER2}`, `unlinkSync ${FILE}`]);
    expect(s.sleeps).toEqual([]);
    expect(s.timers.started).toEqual([]);
  });

  it('does not wait for the queue, and a change already in flight can not undo its marker', async () => {
    const { io, calls, files } = fakeIo({ [FILE]: text(CLEAR) }, { slowWrite: true });
    const s = store(io);
    const pending = s.addGroup('g1', 0);
    // the change has read the file (no marker yet) and is writing its temporary file
    await until(() => calls.includes(`write ${TMP}`));
    expect(s.latchSync()).toBe(true);
    expect(calls[calls.length - 1]).toBe(`writeSync ${MARKER}`);
    await pending;
    // the change finished with an unlatched file, but it removes only a marker its own read saw
    expect(calls).not.toContain(`unlink ${MARKER}`);
    expect(files[MARKER]).toBe(text(LATCHED));
    expect(parseLatch(files[FILE]!)).toEqual(CLEAR_G);
    expect((await s.load()).latched).toBe(true);
  });

  it('is not undone by an in-flight change that fails either: its cleanup removes only the temporary file', async () => {
    const { io, calls, files } = fakeIo({ [FILE]: text(CLEAR) }, { slowWrite: true, rename: 'EIO' });
    const s = store(io);
    const pending = s.addGroup('g1', 0);
    await until(() => calls.includes(`write ${TMP}`));
    expect(s.latchSync()).toBe(true);
    await expect(pending).rejects.toThrow('rename failed');
    expect(calls).toContain(`unlink ${TMP}`);
    expect(calls).not.toContain(`unlink ${MARKER}`);
    expect(files).toEqual({ [FILE]: text(CLEAR), [MARKER]: text(LATCHED) });
  });
});

describe('a leftover or marker that can not be read makes every change refuse', () => {
  const mains: [string, Record<string, string>][] = [
    ['missing', {}],
    ['damaged', { [FILE]: 'garbage' }],
    ['clear', { [FILE]: text(CLEAR) }],
    ['latched', { [FILE]: text(HELD) }],
  ];
  const changesToTry: [string, (s: ReturnType<typeof store>) => Promise<void>][] = [
    ['rearm', (s) => s.rearm()],
    ['addGroup', (s) => s.addGroup('g9', 0)],
    ['setTriggerPending', (s) => s.setTriggerPending(true)],
    ['removeGroup', (s) => s.removeGroup('g1')],
  ];

  it('reject and write nothing, whatever the main file is', async () => {
    for (const leftover of [TMP, MARKER]) {
      for (const [mainName, main] of mains) {
        for (const [name, run] of changesToTry) {
          const g = fakeIo({ ...main });
          const label = `${leftover} ${mainName} ${name}`;
          await expect(run(store(busyAt(g, leftover))), label).rejects.toThrow('the latch file can not be read');
          expect(changes(g.calls), label).toEqual([]);
          expect(g.files, label).toEqual(main);
        }
      }
    }
  });

  it('read as latched with the notice unreadable, whatever the main file is', async () => {
    for (const leftover of [TMP, MARKER]) {
      for (const [mainName, main] of mains) {
        const read = await store(busyAt(fakeIo({ ...main }), leftover)).load();
        expect(read.latched, `${leftover} ${mainName}`).toBe(true);
        expect(read.notice, `${leftover} ${mainName}`).toBe('unreadable');
      }
    }
  });

  it('keeps what the main file says, for the groups', async () => {
    for (const leftover of [TMP, MARKER]) {
      const read = await store(busyAt(fakeIo({ [FILE]: text(CLEAR_G) }), leftover)).load();
      expect(read, leftover).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'], notice: 'unreadable' }));
    }
  });
});

describe('the latch marker', () => {
  const PENDING_G2: LatchState = st({ latched: true, triggerPending: true, groups: ['g2'] });

  it('is read with the file: always latched, the pending flag ORed and the groups unioned', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(PENDING_G2) });
    expect(await store(io).load()).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2'] }));
  });

  it('keeps the file\'s pending flag when its own is false, and does not count a group twice', async () => {
    const { io } = fakeIo({ [FILE]: text(SET), [MARKER]: text(HELD) });
    expect(await store(io).load()).toEqual(SET);
  });

  it('reads latched even when its own text says not latched', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(CLEAR) });
    expect(await store(io).load()).toEqual(LATCHED_G1);
  });

  it('is read even when the file is missing', async () => {
    const { io } = fakeIo({ [MARKER]: text(PENDING_G2) });
    expect(await store(io).load()).toEqual({ ...PENDING_G2, notice: 'missing' });
  });

  it('adds nothing when it is missing', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR_G) });
    const read = await store(io).load();
    expect(read).toEqual(CLEAR_G);
    expect(read).not.toHaveProperty('notice');
  });

  it('reads latched, with the notice damaged, when it does not parse, and keeps what the file says', async () => {
    for (const bad of ['', '{"version":1,"latc', 'null', text(st({ latched: true, triggerPending: false, groups: ['a', 'a'] }))]) {
      const { io } = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: bad });
      expect(await store(io).load(), bad).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'], notice: 'damaged' }));
    }
    const missing = fakeIo({ [MARKER]: 'garbage' });
    expect(await store(missing.io).load()).toEqual({ ...LATCHED, notice: 'damaged' });
  });

  it('keeps the notice unreadable when the file can not be read and the marker does not parse', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G), [MARKER]: 'garbage' });
    expect(await store(g.io).load()).toEqual({ ...LATCHED, notice: 'unreadable' });
  });

  it('is removed once a change is saved, and the state written already includes it', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(PENDING_G2) });
    const s = store(io);
    await s.addGroup('g3', 0);
    expect(changes(calls)).toEqual([`write ${TMP}`, `rename ${TMP} -> ${FILE}`, `unlink ${MARKER}`]);
    expect(files).toEqual({ [FILE]: text(st({ latched: true, triggerPending: true, groups: ['g1', 'g2', 'g3'] })) });
    expect(await s.load()).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2', 'g3'] }));
  });

  it('is not touched by a change that finds none', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR_G) });
    await store(io).addGroup('g3', 0);
    expect(removals(calls)).toEqual([]);
  });

  it('is removed by the re-arm, which then reads not latched', async () => {
    const { io, files } = fakeIo({ [FILE]: text(HELD), [MARKER]: text(LATCHED) });
    const s = store(io);
    await s.rearm();
    expect(files).toEqual({ [FILE]: text(st({ latched: false, triggerPending: false, groups: ['g1', 'g2'] })) });
    expect(await s.load()).toEqual(st({ latched: false, triggerPending: false, groups: ['g1', 'g2'] }));
  });

  it('keeps the re-arm refused while its pending flag is set', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(HELD), [MARKER]: text(PENDING_G2) });
    await expect(store(io).rearm()).rejects.toThrow('a trigger is still pending');
    expect(changes(calls)).toEqual([]);
    expect(files[MARKER]).toBe(text(PENDING_G2));
  });

  it('is removed again when the system says the file is busy, up to TRIES times', async () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED) }, { unlink: code, unlinkTimes: TRIES - 1 });
      const s = store(io);
      await s.addGroup('g2', 0);
      expect(MARKER in files, code).toBe(false);
      expect(calls.filter((c) => c === `unlink ${MARKER}`), code).toHaveLength(TRIES);
      expect(s.sleeps, code).toEqual(Array(TRIES - 1).fill(RETRY_MS));
    }
  });

  it('is done at once when it is already gone', async () => {
    const g = fakeIo({ [FILE]: text(HELD), [MARKER]: text(LATCHED) });
    const io: LatchFileIo = {
      ...g.io,
      unlink: async (p) => {
        g.calls.push(`unlink ${p}`);
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
    };
    const s = store(io);
    await s.rearm();
    expect(g.calls.filter((c) => c === `unlink ${MARKER}`)).toHaveLength(1);
    expect(s.sleeps).toEqual([]);
  });

  it('can stay when a latched change could not remove it: the change goes on, and it still reads latched', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(PENDING_G2) }, { unlink: 'EPERM' });
    const s = store(io);
    await s.addGroup('g3', 0);
    expect(calls.filter((c) => c === `unlink ${MARKER}`)).toHaveLength(TRIES);
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2', 'g3'] }));
    expect(files[MARKER]).toBe(text(PENDING_G2));
    expect(await s.load()).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2', 'g3'] }));
  });

  it('makes the re-arm reject when it can not be removed, and the state still reads latched', async () => {
    const { io, files } = fakeIo({ [FILE]: text(HELD), [MARKER]: text(LATCHED) }, { unlink: 'EPERM' });
    const s = store(io);
    await expect(s.rearm()).rejects.toThrow('the latch marker could not be removed');
    expect(files[MARKER]).toBe(text(LATCHED));
    // the main file was renamed into place unlatched, but the marker still holds the latch
    expect(parseLatch(files[FILE]!)?.latched).toBe(false);
    expect(await s.load()).toEqual(st({ latched: true, triggerPending: false, groups: ['g1', 'g2'] }));
    // a later re-arm, once the marker can be removed, goes through
    const retry = fakeIo({ ...files });
    await store(retry.io).rearm();
    expect(await store(retry.io).load()).toEqual(st({ latched: false, triggerPending: false, groups: ['g1', 'g2'] }));
  });

  it('is kept by a re-arm that fails before the rename, with what the re-arm read merged in', async () => {
    const known = st({ latched: true, triggerPending: false, groups: ['g9'] });
    const { io, files, calls } = fakeIo({ [FILE]: text(HELD), [MARKER]: text(known) }, { rename: 'EIO' });
    const s = store(io);
    await expect(s.rearm()).rejects.toThrow('rename failed');
    const kept = parseLatch(files[MARKER]!);
    expect(kept?.latched).toBe(true);
    expect([...(kept?.groups ?? [])].sort()).toEqual(['g1', 'g2', 'g9']);
    expect(calls).not.toContain(`unlink ${MARKER}`);
    // the leftover of the failed re-arm is kept (it may hold the latch), and the next load is latched
    expect(await s.load()).toEqual(st({ latched: true, triggerPending: false, groups: ['g1', 'g2', 'g9'] }));
  });
});

describe('a re-arm that failed', () => {
  it('reads latched on the next load, whichever step failed', async () => {
    const fails: [string, Fail][] = [
      ['write', { write: 'ENOSPC', half: true }],
      ['rename', { rename: 'EIO' }],
    ];
    for (const [name, fail] of fails) {
      const { io, files } = fakeIo({ [FILE]: text(HELD) }, fail);
      const s = store(io);
      await expect(s.rearm(), name).rejects.toThrow();
      expect(files[FILE], name).toBe(text(HELD));
      expect((await s.load()).latched, name).toBe(true);
      expect((await store(io).load()).latched, name).toBe(true);
    }
  });
});

describe('the time limit on a file operation', () => {
  const code = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? (r.reason as { code?: unknown }).code : undefined);

  it('is 5000 milliseconds unless the store is given another, for every operation', async () => {
    expect(OP_TIMEOUT_MS).toBe(5000);
    const { io } = fakeIo({ [FILE]: text(CLEAR) });
    const s = store(io);
    await s.addGroup('g1', 0);
    await s.latch();
    expect(s.timers.started.length).toBeGreaterThan(5);
    expect(new Set(s.timers.started)).toEqual(new Set([5000]));
    const t = store(io, { opTimeoutMs: 123 });
    await t.load();
    expect(t.timers.started).toEqual([123, 123, 123, 123]);
  });

  it('stops the timer of an operation that finishes', async () => {
    const g = fakeIo({ [FILE]: text(HELD), [MARKER]: text(LATCHED) });
    const s = store(g.io);
    await s.rearm();
    await s.load();
    expect(s.timers.live.size).toBe(0);
  });

  it('counts a read that times out as unreadable, and does not try it again', async () => {
    for (const path of [FILE, TMP, MARKER, MARKER2]) {
      const g = fakeIo({ [FILE]: text(CLEAR_G) });
      const h = hanging(g.io, 'readFile', { path });
      const s = store(h.io);
      const r = await settled(s.load(), s.timers);
      expect(r, path).toEqual({ status: 'fulfilled', value: { latched: true, triggerPending: false, groups: path === FILE ? [] : ['g1'], groupIndexes: path === FILE ? {} : { g1: 0 }, notice: 'unreadable' } });
      expect(h.hung, path).toEqual([`readFile ${path}`]);
      expect(s.sleeps, path).toEqual([]);
    }
  });

  it('makes a change refuse, writing nothing, when a read times out', async () => {
    const g = fakeIo({ [FILE]: text(HELD) });
    const s = store(hanging(g.io, 'readFile', { path: FILE }).io);
    const r = await settled(s.rearm(), s.timers);
    expect(r.status).toBe('rejected');
    expect(changes(g.calls)).toEqual([]);
  });

  it('rejects a write that times out with ETIMEDOUT, without trying it again, and leaves the file', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G) });
    const h = hanging(g.io, 'writeFile');
    const s = store(h.io);
    const r = await settled(s.addGroup('g2', 0), s.timers);
    expect(code(r)).toBe('ETIMEDOUT');
    expect(h.hung).toEqual([`writeFile ${TMP}`]);
    expect(s.sleeps).toEqual([]);
    expect(g.files[FILE]).toBe(text(CLEAR_G));
  });

  it('rejects a rename that times out with ETIMEDOUT, without trying it again, and leaves the file', async () => {
    const g = fakeIo({ [FILE]: text(HELD) });
    const h = hanging(g.io, 'rename');
    const s = store(h.io);
    const r = await settled(s.rearm(), s.timers);
    expect(code(r)).toBe('ETIMEDOUT');
    expect(h.hung).toHaveLength(1);
    expect(s.sleeps).toEqual([]);
    expect(g.files[FILE]).toBe(text(HELD));
  });

  it('rejects a removal that times out, without trying it again: the marker of a re-arm, and the main file of latch()', async () => {
    const g = fakeIo({ [FILE]: text(HELD), [MARKER]: text(LATCHED) });
    const h = hanging(g.io, 'unlink', { path: MARKER });
    const s = store(h.io);
    const r = await settled(s.rearm(), s.timers);
    expect(r.status === 'rejected' && (r.reason as Error).message).toBe('the latch marker could not be removed');
    expect(h.hung).toEqual([`unlink ${MARKER}`]);
    expect(s.sleeps).toEqual([]);
    expect((await settled(s.load(), s.timers)).status).toBe('fulfilled');
    // latch(): the normal change and the marker fail for good, and the removal of the file times out
    const f = fakeIo({ [FILE]: text(CLEAR) }, { write: 'ENOSPC' });
    const hung = hanging(f.io, 'unlink');
    const t = store(hung.io);
    const result = await settled(t.latch(), t.timers);
    expect(code(result)).toBe('ETIMEDOUT');
    expect(hung.hung).toEqual([`unlink ${FILE}`]);
    expect(t.sleeps).toEqual([]);
  });

  it('does not jam the queue: the change after a hung one is answered at once (refused while the hung write is pending, working after it settles)', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR) });
    const h = lateIo(g.io, 'writeFile', { times: 1 });
    const s = store(h.io);
    const first = settled(s.addGroup('g1', 0), s.timers);
    const second = settled(s.addGroup('g2', 0), s.timers);
    expect((await first).status).toBe('rejected');
    const refused = await second;
    expect(refused.status === 'rejected' && (refused.reason as Error).message).toBe('a file operation is still pending');
    await h.release();
    expect((await settled(s.addGroup('g3', 0), s.timers)).status).toBe('fulfilled');
    // the late write of the first change landed in the staging file, which the next change reads as a leftover
    expect(parseLatch(g.files[FILE]!)).toEqual(st({ latched: false, triggerPending: false, groups: ['g1', 'g3'] }));
  });

  it('lets latch() fall back to the marker when the read of the file hangs', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G) });
    const s = store(hanging(g.io, 'readFile', { path: FILE }).io);
    const r = await settled(s.latch(), s.timers);
    expect(r.status).toBe('fulfilled');
    expect(g.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED) });
  });

  it('leaves a late write to the temporary file: it reads as a leftover and never lands on the main file', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G) });
    let release = (): void => {};
    const io: LatchFileIo = {
      ...g.io,
      writeFile: (p, body) =>
        new Promise<void>((resolve) => {
          release = () => {
            g.files[p] = body;
            resolve();
          };
        }),
    };
    const s = store(io);
    const r = await settled(s.addGroup('g2', 0), s.timers);
    expect(code(r)).toBe('ETIMEDOUT');
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(g.files[FILE]).toBe(text(CLEAR_G));
    expect(parseLatch(g.files[TMP]!)).toEqual(st({ latched: false, triggerPending: false, groups: ['g1', 'g2'] }));
    expect(await store(g.io).load()).toEqual(st({ latched: false, triggerPending: false, groups: ['g1', 'g2'] }));
  });
});

describe('the two marker names', () => {
  const OLD: LatchState = st({ latched: true, triggerPending: false, groups: ['g5'] });
  const KNOWN = k({ triggerPending: true, groups: ['g7'] });
  const UNION: LatchState = st({ latched: true, triggerPending: true, groups: ['g5', 'g7'] });
  const NEW_ONLY: LatchState = st({ latched: true, triggerPending: true, groups: ['g7'] });
  const failing = (code: string, paths: string[], io: LatchFileIo): LatchFileIo => ({
    ...io,
    readFile: async (p) => {
      if (paths.includes(p)) throw Object.assign(new Error('read failed'), { code });
      return io.readFile(p);
    },
  });

  it('latch(): a free first name takes the marker, and the second is not used', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G) });
    expect(await store(g.io).latch(KNOWN)).toBe('marker');
    expect(g.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(NEW_ONLY) });
  });

  it('latch(): a first name that holds a marker that parses is written over with the union, and the second is not used', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G), [MARKER]: text(OLD) });
    expect(await store(g.io).latch(KNOWN)).toBe('marker');
    expect(g.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(UNION) });
    // the pending flag of the old marker stays, and the groups are not counted twice
    const h = lockedMain({ [FILE]: text(CLEAR_G), [MARKER]: text(st({ latched: true, triggerPending: true, groups: ['g5', 'g7'] })) });
    await store(h.io).latch(k({ triggerPending: false, groups: ['g7', 'g8'] }));
    expect(h.files[MARKER]).toBe(text(st({ latched: true, triggerPending: true, groups: ['g5', 'g7', 'g8'] })));
  });

  it('latch(): a first name that can not be read is left alone, and the second takes the marker', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G), [MARKER]: text(OLD) });
    expect(await store(failing('EBUSY', [MARKER], g.io)).latch(KNOWN)).toBe('marker');
    expect(g.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(OLD), [MARKER2]: text(NEW_ONLY) });
  });

  it('latch(): a first name that does not parse is left alone, and the second takes the marker', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G), [MARKER]: '{"version":1,"lat' });
    expect(await store(g.io).latch(KNOWN)).toBe('marker');
    expect(g.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: '{"version":1,"lat', [MARKER2]: text(NEW_ONLY) });
  });

  it('latch(): a second name that holds a marker that parses is written over with the union', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G), [MARKER]: 'garbage', [MARKER2]: text(OLD) });
    expect(await store(g.io).latch(KNOWN)).toBe('marker');
    expect(g.files[MARKER]).toBe('garbage');
    expect(g.files[MARKER2]).toBe(text(UNION));
  });

  it('latch(): a first name whose write fails for good is passed over', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G) });
    const io: LatchFileIo = {
      ...g.io,
      writeFile: async (p, body) => {
        if (p === MARKER) throw Object.assign(new Error('write failed'), { code: 'ENOSPC' });
        return g.io.writeFile(p, body);
      },
    };
    expect(await store(io).latch(KNOWN)).toBe('marker');
    expect(g.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER2]: text(NEW_ONLY) });
  });

  it('latch(): when neither name can take the marker, the main file is removed and the markers are left alone', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR_G), [MARKER]: 'garbage', [MARKER2]: '{"cut' });
    const s = store(g.io);
    expect(await s.latch(KNOWN)).toBe('removed');
    expect(g.files).toEqual({ [MARKER]: 'garbage', [MARKER2]: '{"cut' });
    expect(changes(g.calls)).toEqual([`unlink ${FILE}`]);
    g.lock.on = false;
    expect((await s.load()).latched).toBe(true);
    // two names that can not be read count the same
    const h = lockedMain({ [FILE]: text(CLEAR_G), [MARKER]: text(OLD), [MARKER2]: text(OLD) });
    expect(await store(failing('EBUSY', [MARKER, MARKER2], h.io)).latch(KNOWN)).toBe('removed');
    expect(h.files).toEqual({ [MARKER]: text(OLD), [MARKER2]: text(OLD) });
  });

  it('latchSync(): a free first name takes the marker; one that parses is written over with the union', () => {
    const a = fakeIo({ [FILE]: text(CLEAR_G) });
    expect(store(a.io).latchSync(KNOWN)).toBe(true);
    expect(a.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(NEW_ONLY) });
    const b = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(OLD) });
    expect(store(b.io).latchSync(KNOWN)).toBe(true);
    expect(b.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(UNION) });
    const c = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(st({ latched: true, triggerPending: true, groups: ['g5'] })) });
    store(c.io).latchSync(k({ triggerPending: false, groups: [] }));
    expect(c.files[MARKER]).toBe(text(st({ latched: true, triggerPending: true, groups: ['g5'] })));
  });

  it('latchSync(): a first name that can not be read, or does not parse, is left alone, and the second takes the marker', () => {
    const a = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(OLD) }, { readSync: 'EBUSY', readSyncAt: [MARKER] });
    expect(store(a.io).latchSync(KNOWN)).toBe(true);
    expect(a.files).toEqual({ [FILE]: text(CLEAR_G), [MARKER]: text(OLD), [MARKER2]: text(NEW_ONLY) });
    const b = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: 'garbage', [MARKER2]: text(OLD) });
    expect(store(b.io).latchSync(KNOWN)).toBe(true);
    expect(b.files[MARKER]).toBe('garbage');
    expect(b.files[MARKER2]).toBe(text(UNION));
  });

  it('latchSync(): a first name whose write fails is passed over; when neither takes it, the file is removed', () => {
    const a = fakeIo({ [FILE]: text(CLEAR_G) });
    const io: LatchFileIo = {
      ...a.io,
      writeFileSync: (p, body) => {
        if (p === MARKER) throw Object.assign(new Error('write failed'), { code: 'EPERM' });
        a.io.writeFileSync(p, body);
      },
    };
    expect(store(io).latchSync(KNOWN)).toBe(true);
    expect(Object.keys(a.files).sort()).toEqual([FILE, MARKER2]);
    const b = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: 'garbage', [MARKER2]: 'garbage' });
    expect(store(b.io).latchSync(KNOWN)).toBe(true);
    expect(b.files).toEqual({ [MARKER]: 'garbage', [MARKER2]: 'garbage' });
    expect(changes(b.calls)).toEqual([`unlinkSync ${FILE}`]);
  });

  it('a read merges both names: latched, the pending flag ORed, the groups unioned', async () => {
    const { io } = fakeIo({ [FILE]: text(CLEAR), [MARKER]: text(LATCHED_G1), [MARKER2]: text(st({ latched: true, triggerPending: true, groups: ['g2', 'g1'] })) });
    expect(await store(io).load()).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2'] }));
    const only2 = fakeIo({ [FILE]: text(CLEAR), [MARKER2]: text(LATCHED_G1) });
    expect(await store(only2.io).load()).toEqual(LATCHED_G1);
  });

  it('a second name that can not be read reads unreadable, and one that does not parse reads damaged', async () => {
    const busy = await store(busyAt(fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED) }), MARKER2)).load();
    expect(busy).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'], notice: 'unreadable' }));
    const bad = await store(fakeIo({ [FILE]: text(CLEAR_G), [MARKER2]: 'garbage' }).io).load();
    expect(bad).toEqual(st({ latched: true, triggerPending: false, groups: ['g1'], notice: 'damaged' }));
    const g = fakeIo({ [FILE]: text(CLEAR_G) });
    await expect(store(busyAt(g, MARKER2)).addGroup('g2', 0)).rejects.toThrow('the latch file can not be read');
    expect(changes(g.calls)).toEqual([]);
  });

  it('a change removes both names its own read saw, and the state it writes includes both', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(st({ latched: true, triggerPending: true, groups: ['g2'] })), [MARKER2]: text(st({ latched: true, triggerPending: false, groups: ['g4'] })) });
    await store(io).addGroup('g3', 0);
    expect(changes(calls)).toEqual([`write ${TMP}`, `rename ${TMP} -> ${FILE}`, `unlink ${MARKER}`, `unlink ${MARKER2}`]);
    expect(files).toEqual({ [FILE]: text(st({ latched: true, triggerPending: true, groups: ['g1', 'g2', 'g4', 'g3'] })) });
  });

  it('a change that saw only one of the names removes only that one', async () => {
    const a = fakeIo({ [FILE]: text(CLEAR_G), [MARKER2]: text(LATCHED) });
    await store(a.io).addGroup('g3', 0);
    expect(removals(a.calls)).toEqual([`unlink ${MARKER2}`]);
    const b = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED) });
    await store(b.io).addGroup('g3', 0);
    expect(removals(b.calls)).toEqual([`unlink ${MARKER}`]);
  });

  it('a re-arm rejects when the second name can not be removed, and the state still reads latched', async () => {
    const g = fakeIo({ [FILE]: text(HELD), [MARKER]: text(LATCHED), [MARKER2]: text(LATCHED) });
    const io: LatchFileIo = {
      ...g.io,
      unlink: async (p) => {
        if (p === MARKER2) throw Object.assign(new Error('unlink failed'), { code: 'EPERM' });
        return g.io.unlink(p);
      },
    };
    const s = store(io);
    await expect(s.rearm()).rejects.toThrow('the latch marker could not be removed');
    expect(MARKER in g.files).toBe(false);
    expect(MARKER2 in g.files).toBe(true);
    expect(await s.load()).toEqual(HELD);
  });

  it('a latched change goes on when the second name can not be removed', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: text(LATCHED), [MARKER2]: text(LATCHED) });
    const io: LatchFileIo = {
      ...g.io,
      unlink: async (p) => {
        if (p === MARKER2) throw Object.assign(new Error('unlink failed'), { code: 'EPERM' });
        return g.io.unlink(p);
      },
    };
    await store(io).addGroup('g3', 0);
    expect(parseLatch(g.files[FILE]!)).toEqual(st({ latched: true, triggerPending: false, groups: ['g1', 'g3'] }));
    expect(MARKER2 in g.files).toBe(true);
  });
});

describe('latch(known) and its answer', () => {
  it('answers which route saved the latch: file, marker or removed', async () => {
    const a = fakeIo({ [FILE]: text(CLEAR_G) });
    expect(await store(a.io).latch()).toBe('file');
    const b = fakeIo({ [FILE]: text(CLEAR_G) }, { rename: 'EPERM' });
    expect(await store(b.io).latch()).toBe('marker');
    const c = fakeIo({ [FILE]: text(CLEAR_G) }, { write: 'ENOSPC' });
    expect(await store(c.io).latch()).toBe('removed');
  });

  it('adds what the caller knew on the normal path, over a file that reads', async () => {
    const { io, files } = fakeIo({ [FILE]: text(st({ latched: true, triggerPending: false, groups: ['g1'] })) });
    expect(await store(io).latch(k({ triggerPending: true, groups: ['g1', 'g3'] }))).toBe('file');
    expect(parseLatch(files[FILE]!)).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g3'] }));
    // the file's pending flag stays when the caller's is false, and the file's groups stay
    const again = fakeIo({ [FILE]: text(SET) });
    await store(again.io).latch(k({ triggerPending: false, groups: ['g9'] }));
    expect(parseLatch(again.files[FILE]!)).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g2', 'g9'] }));
  });

  it('keeps what the caller knew when the file is missing or damaged', async () => {
    const known = k({ triggerPending: true, groups: ['g7', 'g8'] });
    for (const files of [{}, { [FILE]: 'garbage' }, { [FILE]: text(CLEAR) }] as Record<string, string>[]) {
      const g = fakeIo({ ...files });
      expect(await store(g.io).latch(known), JSON.stringify(files)).toBe('file');
      expect(parseLatch(g.files[FILE]!), JSON.stringify(files)).toEqual(st({ latched: true, triggerPending: true, groups: ['g7', 'g8'] }));
    }
  });

  it('keeps the valid groups and the flag when a group ID is invalid, one by one', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G) });
    await store(g.io).latch(k({ triggerPending: true, groups: ['g7', '', 'g7', 7 as never, 'g8'] }));
    expect(parseLatch(g.files[FILE]!)).toEqual(st({ latched: true, triggerPending: true, groups: ['g1', 'g7', 'g8'] }));
    const h = lockedMain({ [FILE]: text(CLEAR_G) });
    await store(h.io).latch(k({ triggerPending: true, groups: ['', 'x'.repeat(201)] }));
    expect(h.files[MARKER]).toBe(text(st({ latched: true, triggerPending: true, groups: [] })));
  });
});

describe('an operation that timed out and has not settled blocks changes', () => {
  const PENDING = 'a file operation is still pending';
  const stuckRename = () => {
    const g = fakeIo({ [FILE]: text(HELD) });
    const h = lateIo(g.io, 'rename', { times: 1 });
    const s = store(h.io);
    return { g, h, s };
  };
  const everyChange: [string, (s: ReturnType<typeof store>) => Promise<unknown>][] = [
    ['rearm', (s) => s.rearm()],
    ['setTriggerPending', (s) => s.setTriggerPending(true)],
    ['addGroup', (s) => s.addGroup('g9', 0)],
    ['removeGroup', (s) => s.removeGroup('g1')],
  ];

  it('a hung rename that completes late, after the re-arm rejected: until it settles the state reads latched and every change is refused', async () => {
    const { g, h, s } = stuckRename();
    const r = await settled(s.rearm(), s.timers);
    expect(r.status === 'rejected' && (r.reason as { code?: unknown }).code).toBe('ETIMEDOUT');
    // between the timeout and the late rename: the next load is latched (the file is still the old one; the staging file is stricter anyway)
    expect((await s.load()).latched).toBe(true);
    const before = g.calls.length;
    for (const [name, run] of everyChange) {
      const refused = await settled(run(s), s.timers);
      expect(refused.status === 'rejected' && (refused.reason as Error).message, name).toBe(PENDING);
    }
    expect(g.calls.slice(before), 'a refused change touches no file').toEqual([]);
    // the late rename lands: the file is what the re-arm wrote, but the latched marker the failed re-arm left keeps the state latched,
    // and the next change writes the latch back into the file and removes the marker
    await h.release();
    expect(parseLatch(g.files[FILE]!)?.latched).toBe(false);
    expect(g.files[MARKER]).toBeDefined();
    expect((await s.load()).latched).toBe(true);
    await s.addGroup('g3', 0);
    expect(parseLatch(g.files[FILE]!)).toEqual(st({ latched: true, triggerPending: false, groups: ['g1', 'g2', 'g3'] }));
    expect(g.files[MARKER]).toBeUndefined();
  });

  it('refuses every change, the re-arm included, without a read or a write, while an operation is stuck', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G) });
    const h = lateIo(g.io, 'readFile', { path: FILE, times: 1 });
    const s = store(h.io);
    await settled(s.load(), s.timers);
    const before = g.calls.length;
    for (const [name, run] of everyChange) {
      const refused = await settled(run(s), s.timers);
      expect(refused.status === 'rejected' && (refused.reason as Error).message, name).toBe(PENDING);
    }
    expect(g.calls.length).toBe(before);
  });

  it('latch() skips the normal change and goes straight to the marker while an operation is stuck', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G) });
    const h = lateIo(g.io, 'writeFile', { path: TMP, times: 1 });
    const s = store(h.io);
    expect((await settled(s.addGroup('g2', 0), s.timers)).status).toBe('rejected');
    const before = g.calls.length;
    const r = await settled(s.latch(k({ triggerPending: true, groups: ['g7'] })), s.timers);
    expect(r).toEqual({ status: 'fulfilled', value: 'marker' });
    expect(g.calls.slice(before)).toEqual([`read ${MARKER}`, `write ${MARKER}`]);
    expect(g.files[MARKER]).toBe(text(st({ latched: true, triggerPending: true, groups: ['g7'] })));
    expect(g.files[FILE]).toBe(text(CLEAR_G));
    // once the stuck write settles, the normal change is back
    await h.release();
    expect(await s.latch()).toBe('file');
  });

  it('latch() ends with the removal when the operation is stuck and no marker name can take the marker', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G), [MARKER]: 'garbage', [MARKER2]: 'garbage' });
    const h = lateIo(g.io, 'writeFile', { path: TMP, times: 1 });
    const s = store(h.io);
    await settled(s.addGroup('g2', 0), s.timers);
    expect(await settled(s.latch(), s.timers)).toEqual({ status: 'fulfilled', value: 'removed' });
  });

  it('the count drops when the operation settles, whether it finishes or fails, and only when every stuck operation has', async () => {
    const g = fakeIo({ [FILE]: text(CLEAR_G) });
    const h = lateIo(g.io, 'readFile', { times: 2 });
    const s = store(h.io);
    // the reads of the file and of the staging file both hang
    expect((await settled(s.load(), s.timers)).status).toBe('fulfilled');
    expect(h.hung).toHaveLength(2);
    await h.release(1);
    expect(((await settled(s.addGroup('g2', 0), s.timers)) as PromiseRejectedResult).reason).toEqual(new Error(PENDING));
    await h.release(1, true);
    expect((await settled(s.addGroup('g2', 0), s.timers)).status).toBe('fulfilled');
    expect((await s.load()).groups).toEqual(['g1', 'g2']);
  });

  it('a stuck operation does not block a read or latchSync()', async () => {
    const { g, s } = stuckRename();
    await settled(s.rearm(), s.timers);
    expect((await settled(s.load(), s.timers)).status).toBe('fulfilled');
    expect(s.latchSync(k({ triggerPending: false, groups: [] }))).toBe(true);
    // the failed re-arm left a latched marker with the groups it read; latchSync writes the union over it
    expect(parseLatch(g.files[MARKER]!)).toEqual(st({ latched: true, triggerPending: false, groups: ['g1', 'g2'] }));
  });
});

/** A version-2 file's text, written by hand. */
const v2 = (latched: boolean, groups: string[], groupIndexes: unknown, extra = ''): string =>
  `{"version":2,"latched":${latched},"triggerPending":false,"groups":${JSON.stringify(groups)},"groupIndexes":${JSON.stringify(groupIndexes)}${extra}}`;

describe('the exchange indexes of the groups (Kenning\'s decisions 6 and 39)', () => {
  it('reads a version-1 file with every ID on index 0', async () => {
    const v1 = '{"version":1,"latched":true,"triggerPending":false,"groups":["a","b"]}\n';
    expect(parseLatch(v1)).toEqual({ latched: true, triggerPending: false, groups: ['a', 'b'], groupIndexes: { a: 0, b: 0 } });
    const { io } = fakeIo({ [FILE]: v1 });
    expect(await store(io).load()).toEqual({ latched: true, triggerPending: false, groups: ['a', 'b'], groupIndexes: { a: 0, b: 0 } });
  });

  it('reads a version-1 file that has a groupIndexes field as damaged', () => {
    expect(parseLatch('{"version":1,"latched":true,"triggerPending":false,"groups":["a"],"groupIndexes":{"a":2}}')).toBeUndefined();
  });

  it('writes version 2, and reads back what it wrote, each ID with its own index', async () => {
    const { io, files } = fakeIo();
    const s = store(io);
    await s.addGroup('a', 2);
    await s.addGroup('b', 3);
    await s.addGroup('c', 0);
    expect(JSON.parse(files[FILE]!)).toEqual({ version: 2, latched: true, triggerPending: false, groups: ['a', 'b', 'c'], groupIndexes: { a: 2, b: 3, c: 0 } });
    expect(await store(io).load()).toEqual({ latched: true, triggerPending: false, groups: ['a', 'b', 'c'], groupIndexes: { a: 2, b: 3, c: 0 } });
    // the marker is version 2 too, with what the caller knew
    const g = lockedMain({ [FILE]: text(CLEAR) });
    await store(g.io).latch({ triggerPending: true, groups: ['x'], groupIndexes: { x: 3 } });
    expect(JSON.parse(g.files[MARKER]!)).toEqual({ version: 2, latched: true, triggerPending: true, groups: ['x'], groupIndexes: { x: 3 } });
  });

  it('reads a version-2 file whose groupIndexes is missing an ID, has an extra key, or holds a bad index as damaged', async () => {
    const bad = [
      v2(true, ['a', 'b'], { a: 2 }),
      v2(true, ['a'], { a: 2, b: 3 }),
      v2(true, ['a'], {}),
      v2(true, [], { a: 2 }),
      v2(true, ['a'], { b: 2 }),
      v2(true, ['a'], [2]),
      v2(true, ['a'], null),
      v2(true, ['a'], '2'),
      v2(true, ['a'], { a: -1 }),
      v2(true, ['a'], { a: 1001 }),
      v2(true, ['a'], { a: 1.5 }),
      v2(true, ['a'], { a: '2' }),
      v2(true, ['a'], { a: null }),
      v2(true, ['a'], { a: true }),
      v2(true, ['a'], { a: 2 ** 60 }),
      '{"version":2,"latched":true,"triggerPending":false,"groups":["a"]}',
      v2(true, ['a'], { a: 2 }, ',"extra":1'),
    ];
    for (const t of bad) {
      expect(parseLatch(t), t).toBeUndefined();
      const { io } = fakeIo({ [FILE]: t });
      const read = await store(io).load();
      expect(read.latched, t).toBe(true);
      expect(read.notice, t).toBe('damaged');
    }
    // the edges of a valid index
    expect(parseLatch(v2(true, ['a', 'b'], { a: 0, b: 1000 }))?.groupIndexes).toEqual({ a: 0, b: 1000 });
  });

  it('a marker is read with the file: both files\' groups are kept, each with its own index', async () => {
    const { io } = fakeIo({ [FILE]: text(st({ latched: false, triggerPending: false, groups: ['g1'], groupIndexes: { g1: 0 } })), [MARKER]: v2(true, ['g2'], { g2: 2 }), [MARKER2]: v2(true, ['g3'], { g3: 3 }) });
    expect(await store(io).load()).toEqual({ latched: true, triggerPending: false, groups: ['g1', 'g2', 'g3'], groupIndexes: { g1: 0, g2: 2, g3: 3 } });
  });

  it('a leftover temporary file is read with the file: both files\' groups are kept, each with its own index', async () => {
    const { io } = fakeIo({ [FILE]: v2(false, ['g1'], { g1: 0 }), [TMP]: v2(true, ['g2'], { g2: 3 }) });
    expect(await store(io).load()).toEqual({ latched: true, triggerPending: false, groups: ['g1', 'g2'], groupIndexes: { g1: 0, g2: 3 } });
  });

  it('an ID held with two indexes keeps the first source\'s: the file, then the leftover, then the markers', async () => {
    const a = fakeIo({ [FILE]: v2(false, ['g1'], { g1: 2 }), [TMP]: v2(true, ['g1'], { g1: 3 }), [MARKER]: v2(true, ['g1'], { g1: 0 }) });
    expect((await store(a.io).load()).groupIndexes).toEqual({ g1: 2 });
    const b = fakeIo({ [FILE]: v2(false, [], {}), [TMP]: v2(true, ['g1'], { g1: 3 }), [MARKER]: v2(true, ['g1'], { g1: 0 }), [MARKER2]: v2(true, ['g1'], { g1: 2 }) });
    expect((await store(b.io).load()).groupIndexes).toEqual({ g1: 3 });
    const c = fakeIo({ [FILE]: v2(false, [], {}), [MARKER]: v2(true, ['g1'], { g1: 0 }), [MARKER2]: v2(true, ['g1'], { g1: 2 }) });
    expect((await store(c.io).load()).groupIndexes).toEqual({ g1: 0 });
  });

  it('latch(known) keeps both the file\'s and the caller\'s groups and indexes, and an ID in both keeps the file\'s index', async () => {
    const { io, files } = fakeIo({ [FILE]: v2(false, ['g1', 'g2'], { g1: 2, g2: 0 }) });
    expect(await store(io).latch({ triggerPending: false, groups: ['g2', 'g3'], groupIndexes: { g2: 3, g3: 3 } })).toBe('file');
    expect(parseLatch(files[FILE]!)).toEqual({ latched: true, triggerPending: false, groups: ['g1', 'g2', 'g3'], groupIndexes: { g1: 2, g2: 0, g3: 3 } });
  });

  it('a marker written over a marker that parses keeps both groups and indexes, and an ID in both keeps the held marker\'s index', async () => {
    const known = { triggerPending: false, groups: ['g5', 'g7'], groupIndexes: { g5: 3, g7: 2 } };
    const expected = { version: 2, latched: true, triggerPending: false, groups: ['g1', 'g5', 'g7'], groupIndexes: { g1: 3, g5: 2, g7: 2 } };
    const g = lockedMain({ [FILE]: text(CLEAR), [MARKER]: v2(true, ['g1', 'g5'], { g1: 3, g5: 2 }) });
    await store(g.io).latch(known);
    expect(JSON.parse(g.files[MARKER]!)).toEqual(expected);
    const h = fakeIo({ [FILE]: text(CLEAR), [MARKER]: v2(true, ['g1', 'g5'], { g1: 3, g5: 2 }) });
    expect(store(h.io).latchSync(known)).toBe(true);
    expect(JSON.parse(h.files[MARKER]!)).toEqual(expected);
  });

  it('a caller\'s group with no valid index is dropped, one by one: the flag and the other groups stay', async () => {
    const g = lockedMain({ [FILE]: text(CLEAR) });
    await store(g.io).latch({ triggerPending: true, groups: ['a', 'b', 'c', 'd', 'e'], groupIndexes: { a: 2, b: -1, c: 1001, d: 1.5 } as Record<string, number> });
    expect(g.files[MARKER]).toBe(text(st({ latched: true, triggerPending: true, groups: ['a'], groupIndexes: { a: 2 } })));
    const h = lockedMain({ [FILE]: text(CLEAR) });
    await store(h.io).latch({ triggerPending: true, groups: ['a'] } as never);
    expect(h.files[MARKER]).toBe(text(st({ latched: true, triggerPending: true, groups: [], groupIndexes: {} })));
  });

  it('addGroup adds the ID with its index; an ID already held on the same index is a no-op', async () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR) });
    const s = store(io);
    await s.addGroup('a', 2);
    await s.addGroup('b', 3);
    await s.addGroup('a', 2);
    expect(parseLatch(files[FILE]!)).toEqual({ latched: false, triggerPending: false, groups: ['a', 'b'], groupIndexes: { a: 2, b: 3 } });
  });

  it('addGroup rejects an ID already held on another index (an ID never changes index), leaving the file as it was', async () => {
    const { io, files } = fakeIo({ [FILE]: text(CLEAR) });
    const s = store(io);
    await s.addGroup('a', 2);
    const before = files[FILE];
    await expect(s.addGroup('a', 3)).rejects.toThrow('already held on another exchange index');
    await expect(s.addGroup('a', 0)).rejects.toThrow('already held on another exchange index');
    expect(files[FILE]).toBe(before);
    expect(parseLatch(files[FILE]!)).toEqual({ latched: false, triggerPending: false, groups: ['a'], groupIndexes: { a: 2 } });
  });

  it('addGroup refuses an index that is not a whole number from 0 to 1000, writing nothing, even for a held ID', async () => {
    const { io, calls } = fakeIo({ [FILE]: text(CLEAR_G) });
    for (const bad of [-1, 1001, 1.5, NaN, Infinity, 2 ** 60, '2', null, undefined]) {
      await expect(store(io).addGroup('g1', bad as never), String(bad)).rejects.toThrow();
      await expect(store(io).addGroup('g2', bad as never), String(bad)).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });

  it('removeGroup drops the ID and its index, and nothing changes for an ID that is not held', async () => {
    const { io, files } = fakeIo({ [FILE]: v2(true, ['a', 'b'], { a: 2, b: 3 }) });
    const s = store(io);
    await s.removeGroup('a');
    await s.removeGroup('nope');
    expect(parseLatch(files[FILE]!)).toEqual({ latched: true, triggerPending: false, groups: ['b'], groupIndexes: { b: 3 } });
  });

  it('rearm and setTriggerPending keep the indexes', async () => {
    const { io, files } = fakeIo({ [FILE]: v2(true, ['a', 'b'], { a: 2, b: 3 }) });
    const s = store(io);
    await s.setTriggerPending(true);
    expect(parseLatch(files[FILE]!)?.groupIndexes).toEqual({ a: 2, b: 3 });
    await s.setTriggerPending(false);
    await s.rearm();
    expect(parseLatch(files[FILE]!)).toEqual({ latched: false, triggerPending: false, groups: ['a', 'b'], groupIndexes: { a: 2, b: 3 } });
  });
});

describe('parseLatch and isLatchState', () => {
  it('take only the saved shape', () => {
    expect(parseLatch('{"version":2,"latched":true,"triggerPending":false,"groups":["a"],"groupIndexes":{"a":0}}\n')).toEqual(st({ latched: true, triggerPending: false, groups: ['a'] }));
    expect(isLatchState(SET)).toBe(true);
    expect(isLatchState(st({ ...SET, groups: Array.from({ length: 1001 }, (_, i) => `g${i}`), groupIndexes: undefined }))).toBe(false);
    expect(isLatchState([])).toBe(false);
    expect(isLatchState(st({ ...SET, groups: ['x'.repeat(200)], groupIndexes: undefined }))).toBe(true);
    expect(isLatchState(st({ ...SET, groups: ['x'.repeat(201)], groupIndexes: undefined }))).toBe(false);
    expect(isLatchState({ ...SET, groups: ['a', 'a'], groupIndexes: { a: 0 } })).toBe(false);
    expect(parseLatch('{"version":1,"latched":true,"triggerPending":false,"groups":["a","a"]}\n')).toBeUndefined();
  });

  it('refuse a pending trigger with no latch', () => {
    expect(isLatchState(st({ latched: false, triggerPending: true, groups: [] }))).toBe(false);
    expect(isLatchState(st({ latched: true, triggerPending: true, groups: [] }))).toBe(true);
    expect(isLatchState(st({ latched: false, triggerPending: false, groups: [] }))).toBe(true);
    expect(parseLatch('{"version":1,"latched":false,"triggerPending":true,"groups":[]}')).toBeUndefined();
  });
});
