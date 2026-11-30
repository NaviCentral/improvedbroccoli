import { describe, expect, it } from 'vitest';
import type { LatchFileIo } from './latch';
import { createTradingLockStore, tradingLockFileName } from './trading-lock';

const DIR = 'C:/fake/improvedbroccoli';
const FILE = `${DIR}/trading-lock-production.json`;
const TMP = `${FILE}.tmp`;

interface Fail {
  /** The error code every read throws, or null for an error with no code. */
  read?: string | null;
  /** With `read`: only this many reads fail, then they work again. */
  readTimes?: number;
  write?: string;
  writeTimes?: number;
  rename?: string;
  renameTimes?: number;
  /** The code every synchronous write throws. */
  writeSync?: string;
  /** The first write never settles until `release` is called. */
  hangWrite?: boolean;
  /** Each write takes a while, so overlapping saves would show. */
  slowWrite?: boolean;
}

function fakeIo(files: Record<string, string> = {}, fail: Fail = {}) {
  const calls: string[] = [];
  let reads = 0;
  let writes = 0;
  let renames = 0;
  let release: () => void = () => undefined;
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
      calls.push(`write ${p} ${text}`);
      writes++;
      if (fail.hangWrite && writes === 1) await new Promise<void>((resolve) => (release = resolve));
      if (fail.slowWrite) await new Promise((resolve) => setTimeout(resolve, 5));
      if (fail.write && (fail.writeTimes === undefined || writes <= fail.writeTimes)) throw Object.assign(new Error('write failed'), { code: fail.write });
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
      delete files[p];
    },
    readFileSync: () => {
      throw new Error('not used');
    },
    writeFileSync: (p, text) => {
      calls.push(`writeSync ${p} ${text}`);
      if (fail.writeSync) throw Object.assign(new Error('write failed'), { code: fail.writeSync });
      files[p] = text;
    },
    unlinkSync: () => {
      throw new Error('not used');
    },
  };
  return { io, files, calls, release: () => release() };
}

function store(io: LatchFileIo, extra: { synthetic?: boolean; opTimeoutMs?: number; tries?: number } = {}) {
  const sleeps: number[] = [];
  const s = createTradingLockStore({
    io,
    dir: DIR,
    environment: 'production',
    synthetic: extra.synthetic ?? false,
    opTimeoutMs: extra.opTimeoutMs,
    tries: extra.tries,
    retryMs: 7,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { s, sleeps };
}

const changes = (calls: string[]) => calls.filter((c) => !c.startsWith('read'));

describe('tradingLockFileName', () => {
  it('has a file of its own for a real run and for a simulated run', () => {
    expect(tradingLockFileName('production', false)).toBe('trading-lock-production.json');
    expect(tradingLockFileName('production', true)).toBe('trading-lock-synthetic-production.json');
  });

  it('is named like the latch file with the lock word in place of the latch', async () => {
    const { latchFileName } = await import('./latch');
    for (const synthetic of [false, true]) {
      expect(tradingLockFileName('production', synthetic)).toBe(latchFileName('production', synthetic).replace('latch', 'trading-lock'));
    }
  });

  it('reads and writes the file for its environment and run', async () => {
    const real = fakeIo({ [`${DIR}/trading-lock-production.json`]: '{"locked":true}' });
    expect(await store(real.io).s.load()).toEqual({ locked: true });
    const sim = fakeIo({ [`${DIR}/trading-lock-synthetic-production.json`]: '{"locked":true}' });
    expect(await store(sim.io, { synthetic: true }).s.load()).toEqual({ locked: true });
    // the real file is not the simulated one
    expect(await store(sim.io).s.load()).toEqual({ locked: false, notice: 'missing' });
    await store(sim.io, { synthetic: true }).s.save(false);
    expect(sim.files[`${DIR}/trading-lock-synthetic-production.json`]).toBe('{"locked":false}');
    expect(FILE in sim.files).toBe(false);
  });
});

describe('load', () => {
  it('reads unlocked, with the notice missing, when the file is missing', async () => {
    const { io } = fakeIo();
    expect(await store(io).s.load()).toEqual({ locked: false, notice: 'missing' });
  });

  it('reads unlocked, missing, when only an unlocked leftover is there', async () => {
    expect(await store(fakeIo({ [TMP]: '{"locked":false}' }).io).s.load()).toEqual({ locked: false, notice: 'missing' });
  });

  it('has no notice for a file that is there, and the notice missing does not hide a damaged leftover', async () => {
    expect(await store(fakeIo({ [FILE]: '{"locked":false}' }).io).s.load()).toEqual({ locked: false });
    expect(await store(fakeIo({ [TMP]: 'junk' }).io).s.load()).toEqual({ locked: true, notice: 'damaged' });
  });

  it('reads locked with no notice when the file is missing and the leftover says locked', async () => {
    expect(await store(fakeIo({ [TMP]: '{"locked":true}' }).io).s.load()).toEqual({ locked: true });
  });

  it('reads what was saved', async () => {
    expect(await store(fakeIo({ [FILE]: '{"locked":false}' }).io).s.load()).toEqual({ locked: false });
    expect(await store(fakeIo({ [FILE]: '{"locked":true}' }).io).s.load()).toEqual({ locked: true });
    expect(await store(fakeIo({ [FILE]: '{"locked":true}\n' }).io).s.load()).toEqual({ locked: true });
  });

  it.each([
    ['not JSON', 'locked'],
    ['half a file', '{"loc'],
    ['empty', ''],
    ['an array', '[true]'],
    ['null', 'null'],
    ['a boolean', 'true'],
    ['locked not a boolean', '{"locked":"true"}'],
    ['locked a number', '{"locked":1}'],
    ['locked missing', '{}'],
    ['an extra key', '{"locked":false,"x":1}'],
    ['another key', '{"lock":false}'],
  ])('reads locked, damaged, for %s', async (_name, text) => {
    expect(await store(fakeIo({ [FILE]: text }).io).s.load()).toEqual({ locked: true, notice: 'damaged' });
  });

  it('reads locked, unreadable, after the tries when the file can not be read', async () => {
    const { io, calls } = fakeIo({ [FILE]: '{"locked":false}' }, { read: 'EBUSY' });
    const { s, sleeps } = store(io);
    expect(await s.load()).toEqual({ locked: true, notice: 'unreadable' });
    // five tries of the file, and five of the leftover, with a pause between tries
    expect(calls.filter((c) => c === `read ${FILE}`)).toHaveLength(5);
    expect(sleeps.slice(0, 4)).toEqual([7, 7, 7, 7]);
  });

  it('reads locked, unreadable, for an error with no code', async () => {
    const { io } = fakeIo({ [FILE]: '{"locked":false}' }, { read: null });
    expect(await store(io).s.load()).toEqual({ locked: true, notice: 'unreadable' });
  });

  it('uses a read that succeeds on a later try', async () => {
    const { io, calls } = fakeIo({ [FILE]: '{"locked":false}' }, { read: 'EBUSY', readTimes: 2 });
    expect(await store(io).s.load()).toEqual({ locked: false });
    expect(calls.filter((c) => c === `read ${FILE}`)).toHaveLength(3);
  });

  it('honours the number of tries', async () => {
    const { io, calls } = fakeIo({}, { read: 'EBUSY' });
    await store(io, { tries: 2 }).s.load();
    expect(calls.filter((c) => c === `read ${FILE}`)).toHaveLength(2);
  });

  it('tries a read once when the tries are 1 (not at least 2)', async () => {
    const { io, calls } = fakeIo({}, { read: 'EBUSY' });
    const { s, sleeps } = store(io, { tries: 1 });
    expect(await s.load()).toEqual({ locked: true, notice: 'unreadable' });
    expect(calls.filter((c) => c === `read ${FILE}`)).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('cuts a read off at the time limit it is given, not the default', async () => {
    const { io } = fakeIo();
    io.readFile = () => new Promise<string>(() => undefined);
    const slow = Symbol('slow');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      store(io, { opTimeoutMs: 10 }).s.load(),
      new Promise<symbol>((resolve) => {
        timer = setTimeout(() => resolve(slow), 1000);
      }),
    ]);
    clearTimeout(timer);
    expect(result).toEqual({ locked: true, notice: 'unreadable' });
  });

  it('reads locked, unreadable, even when the wait between tries throws', async () => {
    const { io } = fakeIo({}, { read: 'EBUSY' });
    const s = createTradingLockStore({
      io,
      dir: DIR,
      environment: 'production',
      synthetic: false,
      sleep: async () => {
        throw new Error('sleep failed');
      },
    });
    expect(await s.load()).toEqual({ locked: true, notice: 'unreadable' });
  });

  it('does not try a read again when it timed out', async () => {
    let reads = 0;
    const { io } = fakeIo();
    io.readFile = () => {
      reads++;
      return new Promise<string>(() => undefined);
    };
    expect(await store(io, { opTimeoutMs: 10 }).s.load()).toEqual({ locked: true, notice: 'unreadable' });
    expect(reads).toBe(2); // the file once and the leftover once
  });

  it('lets a leftover temporary file that says locked win over an unlocked file', async () => {
    const { io } = fakeIo({ [FILE]: '{"locked":false}', [TMP]: '{"locked":true}' });
    expect(await store(io).s.load()).toEqual({ locked: true });
  });

  it('reads a leftover temporary file that says locked when the file is missing', async () => {
    expect(await store(fakeIo({ [TMP]: '{"locked":true}' }).io).s.load()).toEqual({ locked: true });
  });

  it('lets an unlocked leftover change nothing when the file says locked', async () => {
    const { io } = fakeIo({ [FILE]: '{"locked":true}', [TMP]: '{"locked":false}' });
    expect(await store(io).s.load()).toEqual({ locked: true });
  });

  it('reads unlocked when both say unlocked', async () => {
    const { io } = fakeIo({ [FILE]: '{"locked":false}', [TMP]: '{"locked":false}' });
    expect(await store(io).s.load()).toEqual({ locked: false });
  });

  it('reads locked, damaged, for a damaged leftover beside an unlocked file', async () => {
    const { io } = fakeIo({ [FILE]: '{"locked":false}', [TMP]: '{"loc' });
    expect(await store(io).s.load()).toEqual({ locked: true, notice: 'damaged' });
  });

  it('reads locked, unreadable, for a leftover that can not be read', async () => {
    const { io } = fakeIo({ [FILE]: '{"locked":false}' });
    const inner = io.readFile;
    io.readFile = (p) => (p === TMP ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).s.load()).toEqual({ locked: true, notice: 'unreadable' });
  });

  it('keeps unreadable over a damaged leftover that is read after it', async () => {
    const { io } = fakeIo({ [TMP]: 'junk' });
    const inner = io.readFile;
    io.readFile = (p) => (p === FILE ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).s.load()).toEqual({ locked: true, notice: 'unreadable' });
  });

  it('keeps unreadable over damaged', async () => {
    const { io } = fakeIo({ [FILE]: 'junk' });
    const inner = io.readFile;
    io.readFile = (p) => (p === TMP ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).s.load()).toEqual({ locked: true, notice: 'unreadable' });
  });
});

describe('save', () => {
  it('writes the temporary file, then renames it over the file, and nothing else', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: '{"locked":false}' });
    expect(await store(io).s.save(true)).toBe(true);
    expect(changes(calls)).toEqual([`write ${TMP} {"locked":true}`, `rename ${TMP} -> ${FILE}`]);
    expect(files).toEqual({ [FILE]: '{"locked":true}' });
  });

  it('saves exactly the two shapes and reads them back', async () => {
    const { io, files } = fakeIo();
    const { s } = store(io);
    expect(await s.save(true)).toBe(true);
    expect(files[FILE]).toBe('{"locked":true}');
    expect(await s.load()).toEqual({ locked: true });
    expect(await s.save(false)).toBe(true);
    expect(files[FILE]).toBe('{"locked":false}');
    expect(await s.load()).toEqual({ locked: false });
  });

  it('retries a busy write and a busy rename', async () => {
    const { io, files, sleeps } = (() => {
      const f = fakeIo({}, { write: 'EBUSY', writeTimes: 2, rename: 'EPERM', renameTimes: 3 });
      return { ...f, sleeps: store(f.io) };
    })();
    expect(await sleeps.s.save(true)).toBe(true);
    expect(files[FILE]).toBe('{"locked":true}');
    expect(sleeps.sleeps).toEqual([7, 7, 7, 7, 7]);
  });

  it('retries a refused (EACCES) write', async () => {
    const { io, files } = fakeIo({}, { write: 'EACCES', writeTimes: 1 });
    expect(await store(io).s.save(false)).toBe(true);
    expect(files[FILE]).toBe('{"locked":false}');
  });

  it('gives false after the tries when the write stays busy', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: '{"locked":false}' }, { write: 'EBUSY' });
    expect(await store(io).s.save(true)).toBe(false);
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(5);
    expect(changes(calls).some((c) => c.startsWith('rename'))).toBe(false);
    expect(files[FILE]).toBe('{"locked":false}');
  });

  it('gives false after the tries when the rename stays busy, and removes nothing', async () => {
    const { io, calls } = fakeIo({ [FILE]: '{"locked":false}' }, { rename: 'EBUSY' });
    expect(await store(io).s.save(true)).toBe(false);
    expect(calls.filter((c) => c.startsWith('rename'))).toHaveLength(5);
    expect(calls.some((c) => c.startsWith('unlink'))).toBe(false);
  });

  it('does not retry any other error', async () => {
    const { io, calls } = fakeIo({}, { write: 'ENOSPC' });
    expect(await store(io).s.save(true)).toBe(false);
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(1);
  });

  it('gives false when an operation times out, and refuses saves until it settles', async () => {
    const f = fakeIo({}, { hangWrite: true });
    const { s } = store(f.io, { opTimeoutMs: 10 });
    expect(await s.save(true)).toBe(false);
    const before = f.calls.length;
    // the hung write may still land, so a save now touches no file
    expect(await s.save(true)).toBe(false);
    expect(f.calls.length).toBe(before);
    // reads go on
    expect(await s.load()).toEqual({ locked: false, notice: 'missing' });
    f.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await s.save(true)).toBe(true);
    expect(f.files[FILE]).toBe('{"locked":true}');
  });

  it('runs two saves in order, one at a time', async () => {
    const { io, files, calls } = fakeIo({}, { slowWrite: true });
    const { s } = store(io);
    const first = s.save(true);
    const second = s.save(false);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(changes(calls)).toEqual([
      `write ${TMP} {"locked":true}`,
      `rename ${TMP} -> ${FILE}`,
      `write ${TMP} {"locked":false}`,
      `rename ${TMP} -> ${FILE}`,
    ]);
    expect(files[FILE]).toBe('{"locked":false}');
  });

  it('runs a later save after an earlier one failed', async () => {
    const { io, files } = fakeIo({}, { write: 'ENOSPC', writeTimes: 1 });
    const { s } = store(io);
    expect(await s.save(true)).toBe(false);
    expect(await s.save(true)).toBe(true);
    expect(files[FILE]).toBe('{"locked":true}');
  });

  it('runs a read after a save, in order', async () => {
    const { io } = fakeIo({}, { slowWrite: true });
    const { s } = store(io);
    const saved = s.save(true);
    const loaded = s.load();
    expect(await saved).toBe(true);
    expect(await loaded).toEqual({ locked: true });
  });

  it('refuses a value that is not a boolean, without touching a file', async () => {
    const { io, calls } = fakeIo();
    expect(await store(io).s.save('yes' as unknown as boolean)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('lockSync(), the last attempt at quit', () => {
  it('writes the temporary file only, with no rename, and answers true', () => {
    const { io, files, calls } = fakeIo({ [FILE]: '{"locked":false}' });
    expect(store(io).s.lockSync()).toBe(true);
    expect(calls).toEqual([`writeSync ${TMP} {"locked":true}`]);
    expect(files).toEqual({ [FILE]: '{"locked":false}', [TMP]: '{"locked":true}' });
  });

  it('is what load then reads as locked, even over an unlocked file', async () => {
    const { io } = fakeIo({ [FILE]: '{"locked":false}' });
    const { s } = store(io);
    expect(s.lockSync()).toBe(true);
    expect(await s.load()).toEqual({ locked: true });
    // and with no file at all
    const b = fakeIo();
    expect(store(b.io).s.lockSync()).toBe(true);
    expect(await store(b.io).s.load()).toEqual({ locked: true });
  });

  it('can be called twice', () => {
    const { io, files } = fakeIo();
    const { s } = store(io);
    expect(s.lockSync()).toBe(true);
    expect(s.lockSync()).toBe(true);
    expect(files[TMP]).toBe('{"locked":true}');
  });

  it('answers false on a throw, and never throws', () => {
    expect(store(fakeIo({}, { writeSync: 'EIO' }).io).s.lockSync()).toBe(false);
    const io = fakeIo().io;
    io.writeFileSync = () => {
      throw 'not an error';
    };
    expect(store(io).s.lockSync()).toBe(false);
    expect(store({ ...fakeIo().io, writeFileSync: undefined as never }).s.lockSync()).toBe(false);
  });

  it('works while an async save is pending or stuck, and does not wait for it', async () => {
    const f = fakeIo({}, { hangWrite: true });
    const { s } = store(f.io, { opTimeoutMs: 10 });
    const pending = s.save(true);
    expect(s.lockSync()).toBe(true);
    expect(f.files[TMP]).toBe('{"locked":true}');
    expect(await pending).toBe(false); // timed out; the sync write did not need it
    expect(s.lockSync()).toBe(true); // the store is stuck, and the sync write still goes
    f.release();
  });

  it('does not touch the file, a rename or an unlink', () => {
    const { io, calls } = fakeIo({ [FILE]: '{"locked":false}' });
    store(io).s.lockSync();
    expect(calls.some((c) => c.startsWith('rename') || c.startsWith('unlink') || c.startsWith('write ') || c.includes(` ${FILE} `))).toBe(false);
  });
});

describe('never throws', () => {
  it('answers false and locked when every operation throws synchronously', async () => {
    const { io } = fakeIo();
    const boom = (): never => {
      throw Object.assign(new Error('boom'), { code: 'EIO' });
    };
    io.readFile = boom;
    io.writeFile = boom;
    io.rename = boom;
    const { s } = store(io);
    expect(await s.load()).toEqual({ locked: true, notice: 'unreadable' });
    expect(await s.save(true)).toBe(false);
    expect(s.lockSync()).toBe(true); // the sync write is its own operation
  });

  it('reads a non-string result as unreadable', async () => {
    const { io } = fakeIo();
    io.readFile = async () => 5 as unknown as string;
    expect(await store(io).s.load()).toEqual({ locked: true, notice: 'unreadable' });
  });
});
