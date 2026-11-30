import { describe, expect, it } from 'vitest';
import type { LatchFileIo } from './latch';
import { createProductionOrdersStore, productionOrdersFileName } from './production-orders';

const DIR = 'C:/fake/improvedbroccoli';
const FILE = `${DIR}/production-orders.json`;
const TMP = `${FILE}.tmp`;
const ON = '{"version":1,"on":true}';
const OFF = '{"version":1,"on":false}';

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
  /** The code every delete throws (with `unlinkTimes`, only that many). */
  unlink?: string;
  unlinkTimes?: number;
  /** The code every synchronous delete throws. */
  unlinkSync?: string;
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
  let unlinks = 0;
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
      unlinks++;
      if (fail.unlink && (fail.unlinkTimes === undefined || unlinks <= fail.unlinkTimes)) throw Object.assign(new Error('unlink failed'), { code: fail.unlink });
      if (!(p in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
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
    unlinkSync: (p) => {
      calls.push(`unlinkSync ${p}`);
      if (fail.unlinkSync) throw Object.assign(new Error('unlink failed'), { code: fail.unlinkSync });
      if (!(p in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      delete files[p];
    },
  };
  return { io, files, calls, release: () => release() };
}

function store(io: LatchFileIo, extra: { synthetic?: boolean; opTimeoutMs?: number; tries?: number } = {}) {
  const sleeps: number[] = [];
  const s = createProductionOrdersStore({
    io,
    dir: DIR,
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

describe('productionOrdersFileName', () => {
  it('has its own file for a simulated run', () => {
    expect(productionOrdersFileName(false)).toBe('production-orders.json');
    expect(productionOrdersFileName(true)).toBe('production-orders-synthetic.json');
  });

  it('reads and writes the file for its run only', async () => {
    const sim = fakeIo({ [`${DIR}/production-orders-synthetic.json`]: ON });
    expect(await store(sim.io, { synthetic: true }).s.load()).toEqual({ on: true });
    // the real run's file is not the simulated one
    expect(await store(sim.io).s.load()).toEqual({ on: false, notice: 'missing' });
    await store(sim.io, { synthetic: true }).s.save(false);
    expect(sim.files[`${DIR}/production-orders-synthetic.json`]).toBe(OFF);
    expect(FILE in sim.files).toBe(false);
  });
});

describe('load', () => {
  it('reads off, with the notice missing, when the file is missing', async () => {
    expect(await store(fakeIo().io).s.load()).toEqual({ on: false, notice: 'missing' });
  });

  it('reads off, missing, when only an on leftover is there', async () => {
    expect(await store(fakeIo({ [TMP]: ON }).io).s.load()).toEqual({ on: false, notice: 'missing' });
  });

  it('has no notice for a file that is there, and the notice missing does not hide a damaged leftover', async () => {
    expect(await store(fakeIo({ [FILE]: OFF }).io).s.load()).toEqual({ on: false });
    expect(await store(fakeIo({ [TMP]: 'junk' }).io).s.load()).toEqual({ on: false, notice: 'damaged' });
  });

  it('reads what was saved', async () => {
    expect(await store(fakeIo({ [FILE]: ON }).io).s.load()).toEqual({ on: true });
    expect(await store(fakeIo({ [FILE]: OFF }).io).s.load()).toEqual({ on: false });
    expect(await store(fakeIo({ [FILE]: `${ON}\n` }).io).s.load()).toEqual({ on: true });
    expect(await store(fakeIo({ [FILE]: '{"on":true,"version":1}' }).io).s.load()).toEqual({ on: true });
  });

  it.each([
    ['not JSON', 'on'],
    ['half a file', '{"ver'],
    ['empty', ''],
    ['an array', '[true]'],
    ['null', 'null'],
    ['a boolean', 'true'],
    ['on not a boolean', '{"version":1,"on":"true"}'],
    ['on a number', '{"version":1,"on":1}'],
    ['on missing', '{"version":1}'],
    ['version missing', '{"on":true}'],
    ['another version', '{"version":2,"on":true}'],
    ['the version a string', '{"version":"1","on":true}'],
    ['an extra key', '{"version":1,"on":true,"x":1}'],
    ['another key', '{"version":1,"yes":true}'],
    ['the old lock shape', '{"locked":false}'],
  ])('reads off, damaged, for %s', async (_name, text) => {
    expect(await store(fakeIo({ [FILE]: text }).io).s.load()).toEqual({ on: false, notice: 'damaged' });
  });

  it('reads off, unreadable, after the tries when the file can not be read', async () => {
    const { io, calls } = fakeIo({ [FILE]: ON }, { read: 'EBUSY' });
    const { s, sleeps } = store(io);
    expect(await s.load()).toEqual({ on: false, notice: 'unreadable' });
    // five tries of the file, and five of the leftover, with a pause between tries
    expect(calls.filter((c) => c === `read ${FILE}`)).toHaveLength(5);
    expect(sleeps.slice(0, 4)).toEqual([7, 7, 7, 7]);
  });

  it('reads off, unreadable, for an error with no code', async () => {
    const { io } = fakeIo({ [FILE]: ON }, { read: null });
    expect(await store(io).s.load()).toEqual({ on: false, notice: 'unreadable' });
  });

  it('uses a read that succeeds on a later try', async () => {
    const { io, calls } = fakeIo({ [FILE]: ON }, { read: 'EBUSY', readTimes: 2 });
    expect(await store(io).s.load()).toEqual({ on: true });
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
    expect(await s.load()).toEqual({ on: false, notice: 'unreadable' });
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
    expect(result).toEqual({ on: false, notice: 'unreadable' });
  });

  it('reads off, unreadable, even when the wait between tries throws', async () => {
    const { io } = fakeIo({}, { read: 'EBUSY' });
    const s = createProductionOrdersStore({
      io,
      dir: DIR,
      synthetic: false,
      sleep: async () => {
        throw new Error('sleep failed');
      },
    });
    expect(await s.load()).toEqual({ on: false, notice: 'unreadable' });
  });

  it('does not try a read again when it timed out', async () => {
    let reads = 0;
    const { io } = fakeIo();
    io.readFile = () => {
      reads++;
      return new Promise<string>(() => undefined);
    };
    expect(await store(io, { opTimeoutMs: 10 }).s.load()).toEqual({ on: false, notice: 'unreadable' });
    expect(reads).toBe(2); // the file once and the leftover once
  });

  it('lets a leftover temporary file that says off win over an on file', async () => {
    expect(await store(fakeIo({ [FILE]: ON, [TMP]: OFF }).io).s.load()).toEqual({ on: false });
  });

  it('lets an on leftover change nothing when the file says off', async () => {
    expect(await store(fakeIo({ [FILE]: OFF, [TMP]: ON }).io).s.load()).toEqual({ on: false });
  });

  it('reads on when both say on, and when the file says on with no leftover', async () => {
    expect(await store(fakeIo({ [FILE]: ON, [TMP]: ON }).io).s.load()).toEqual({ on: true });
    expect(await store(fakeIo({ [FILE]: ON }).io).s.load()).toEqual({ on: true });
  });

  it('reads off, damaged, for a damaged leftover beside an on file', async () => {
    expect(await store(fakeIo({ [FILE]: ON, [TMP]: '{"ver' }).io).s.load()).toEqual({ on: false, notice: 'damaged' });
  });

  it('reads off, unreadable, for a leftover that can not be read, beside an on file', async () => {
    const { io } = fakeIo({ [FILE]: ON });
    const inner = io.readFile;
    io.readFile = (p) => (p === TMP ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).s.load()).toEqual({ on: false, notice: 'unreadable' });
  });

  it('reads off, unreadable, for a file that can not be read, beside an on leftover', async () => {
    const { io } = fakeIo({ [TMP]: ON });
    const inner = io.readFile;
    io.readFile = (p) => (p === FILE ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).s.load()).toEqual({ on: false, notice: 'unreadable' });
  });

  it('keeps unreadable over a damaged leftover that is read after it', async () => {
    const { io } = fakeIo({ [TMP]: 'junk' });
    const inner = io.readFile;
    io.readFile = (p) => (p === FILE ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).s.load()).toEqual({ on: false, notice: 'unreadable' });
  });

  it('keeps unreadable over damaged', async () => {
    const { io } = fakeIo({ [FILE]: 'junk' });
    const inner = io.readFile;
    io.readFile = (p) => (p === TMP ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).s.load()).toEqual({ on: false, notice: 'unreadable' });
  });
});

describe('save', () => {
  it('writes the temporary file, then renames it over the file, and nothing else', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: OFF });
    expect(await store(io).s.save(true)).toBe(true);
    expect(changes(calls)).toEqual([`write ${TMP} ${ON}`, `rename ${TMP} -> ${FILE}`]);
    expect(files).toEqual({ [FILE]: ON });
  });

  it('saves exactly the two shapes and reads them back', async () => {
    const { io, files } = fakeIo();
    const { s } = store(io);
    expect(await s.save(true)).toBe(true);
    expect(files[FILE]).toBe('{"version":1,"on":true}');
    expect(await s.load()).toEqual({ on: true });
    expect(await s.save(false)).toBe(true);
    expect(files[FILE]).toBe('{"version":1,"on":false}');
    expect(await s.load()).toEqual({ on: false });
  });

  it('retries a busy write and a busy rename', async () => {
    const f = fakeIo({}, { write: 'EBUSY', writeTimes: 2, rename: 'EPERM', renameTimes: 3 });
    const { s, sleeps } = store(f.io);
    expect(await s.save(true)).toBe(true);
    expect(f.files[FILE]).toBe(ON);
    expect(sleeps).toEqual([7, 7, 7, 7, 7]);
  });

  it('retries a refused (EACCES) write', async () => {
    const { io, files } = fakeIo({}, { write: 'EACCES', writeTimes: 1 });
    expect(await store(io).s.save(false)).toBe(true);
    expect(files[FILE]).toBe(OFF);
  });

  it('gives false after the tries when the write stays busy', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: OFF }, { write: 'EBUSY' });
    expect(await store(io).s.save(true)).toBe(false);
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(5);
    expect(changes(calls).some((c) => c.startsWith('rename'))).toBe(false);
    expect(files[FILE]).toBe(OFF);
  });

  it('gives false after the tries when the rename stays busy, and removes nothing', async () => {
    const { io, calls } = fakeIo({ [FILE]: OFF }, { rename: 'EBUSY' });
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
    expect(await s.load()).toEqual({ on: false, notice: 'missing' });
    f.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await s.save(true)).toBe(true);
    expect(f.files[FILE]).toBe(ON);
  });

  it('runs two saves in order, one at a time', async () => {
    const { io, files, calls } = fakeIo({}, { slowWrite: true });
    const { s } = store(io);
    const first = s.save(true);
    const second = s.save(false);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(changes(calls)).toEqual([`write ${TMP} ${ON}`, `rename ${TMP} -> ${FILE}`, `write ${TMP} ${OFF}`, `rename ${TMP} -> ${FILE}`]);
    expect(files[FILE]).toBe(OFF);
  });

  it('runs a later save after an earlier one failed', async () => {
    const { io, files } = fakeIo({}, { write: 'ENOSPC', writeTimes: 1 });
    const { s } = store(io);
    expect(await s.save(true)).toBe(false);
    expect(await s.save(true)).toBe(true);
    expect(files[FILE]).toBe(ON);
  });

  it('runs a read after a save, in order', async () => {
    const { io } = fakeIo({}, { slowWrite: true });
    const { s } = store(io);
    const saved = s.save(true);
    const loaded = s.load();
    expect(await saved).toBe(true);
    expect(await loaded).toEqual({ on: true });
  });

  it('refuses a value that is not a boolean, without touching a file', async () => {
    const { io, calls } = fakeIo();
    expect(await store(io).s.save('yes' as unknown as boolean)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('an off that can not be written deletes the file', () => {
  it('deletes the file when the off its temporary write fails, so the next load starts off', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: ON }, { write: 'ENOSPC' });
    const { s } = store(io);
    expect(await s.save(false)).toBe(false); // the off is not written: the holder still tries again
    expect(changes(calls)).toEqual([`write ${TMP} ${OFF}`, `unlink ${FILE}`]);
    expect(FILE in files).toBe(false);
    expect(await s.load()).toEqual({ on: false, notice: 'missing' });
  });

  it('deletes the file after a busy write has used its tries, and beside an on leftover still reads off', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: ON, [TMP]: ON }, { write: 'EBUSY' });
    const { s } = store(io);
    expect(await s.save(false)).toBe(false);
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(5);
    expect(FILE in files).toBe(false);
    expect(await s.load()).toEqual({ on: false, notice: 'missing' });
  });

  it('deletes the file when the off its temporary write is cut off', async () => {
    const f = fakeIo({ [FILE]: ON }, { hangWrite: true });
    const { s } = store(f.io, { opTimeoutMs: 10 });
    expect(await s.save(false)).toBe(false);
    expect(FILE in f.files).toBe(false);
    f.release();
  });

  it('tries a busy delete again', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: ON }, { write: 'ENOSPC', unlink: 'EBUSY', unlinkTimes: 2 });
    const { s } = store(io);
    expect(await s.save(false)).toBe(false);
    expect(calls.filter((c) => c.startsWith('unlink'))).toHaveLength(3);
    expect(FILE in files).toBe(false);
  });

  it('answers false and never throws when the delete fails too, and the file is as before', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: ON }, { write: 'ENOSPC', unlink: 'EIO' });
    const { s } = store(io);
    expect(await s.save(false)).toBe(false);
    expect(calls.filter((c) => c.startsWith('unlink'))).toHaveLength(1); // not a busy error: not tried again
    expect(files).toEqual({ [FILE]: ON });
    // a delete that throws synchronously, or a file already gone, is the same
    io.unlink = () => {
      throw 'not an error';
    };
    expect(await s.save(false)).toBe(false);
    expect(await store(fakeIo({}, { write: 'ENOSPC' }).io).s.save(false)).toBe(false);
    // and later saves still run
    io.writeFile = async (p, text) => void (files[p] = text);
    expect(await s.save(false)).toBe(true);
    expect(files[FILE]).toBe(OFF);
  });

  it('leaves the file as it was when a turn-on its write fails: a turn-on never deletes', async () => {
    for (const before of [OFF, ON]) {
      const { io, files, calls } = fakeIo({ [FILE]: before }, { write: 'ENOSPC' });
      expect(await store(io).s.save(true)).toBe(false);
      expect(calls.some((c) => c.startsWith('unlink'))).toBe(false);
      expect(files).toEqual({ [FILE]: before });
    }
  });

  it('deletes nothing when only the rename of an off fails: its temporary file says off', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: ON }, { rename: 'EIO' });
    const { s } = store(io);
    expect(await s.save(false)).toBe(false);
    expect(calls.some((c) => c.startsWith('unlink'))).toBe(false);
    expect(files).toEqual({ [FILE]: ON, [TMP]: OFF });
    expect(await s.load()).toEqual({ on: false });
  });

  it('deletes nothing when a save is refused while an operation is stuck', async () => {
    const f = fakeIo({ [FILE]: ON }, { hangWrite: true });
    const { s } = store(f.io, { opTimeoutMs: 10 });
    expect(await s.save(true)).toBe(false); // the turn-on its write is cut off: stuck
    const before = f.calls.length;
    expect(await s.save(false)).toBe(false);
    expect(f.calls.length).toBe(before);
    expect(f.files[FILE]).toBe(ON);
    f.release();
  });
});

describe('offSync(), the last attempt at quit', () => {
  it('writes the temporary file only, with no rename, and answers true', () => {
    const { io, files, calls } = fakeIo({ [FILE]: ON });
    expect(store(io).s.offSync()).toBe(true);
    expect(calls).toEqual([`writeSync ${TMP} ${OFF}`]);
    expect(files).toEqual({ [FILE]: ON, [TMP]: OFF });
  });

  it('is what load then reads as off, even over an on file', async () => {
    const { io } = fakeIo({ [FILE]: ON });
    const { s } = store(io);
    expect(s.offSync()).toBe(true);
    expect(await s.load()).toEqual({ on: false });
  });

  it('can be called twice', () => {
    const { io, files } = fakeIo();
    const { s } = store(io);
    expect(s.offSync()).toBe(true);
    expect(s.offSync()).toBe(true);
    expect(files[TMP]).toBe(OFF);
  });

  it('answers false on a throw, and never throws', () => {
    expect(store(fakeIo({}, { writeSync: 'EIO' }).io).s.offSync()).toBe(false);
    const io = fakeIo().io;
    io.writeFileSync = () => {
      throw 'not an error';
    };
    expect(store(io).s.offSync()).toBe(false);
    expect(store({ ...fakeIo().io, writeFileSync: undefined as never }).s.offSync()).toBe(false);
  });

  it('works while an async save is pending or stuck, and does not wait for it', async () => {
    const f = fakeIo({}, { hangWrite: true });
    const { s } = store(f.io, { opTimeoutMs: 10 });
    const pending = s.save(true);
    expect(s.offSync()).toBe(true);
    expect(f.files[TMP]).toBe(OFF);
    expect(await pending).toBe(false); // timed out; the sync write did not need it
    expect(s.offSync()).toBe(true); // the store is stuck, and the sync write still goes
    f.release();
  });

  it('deletes the file when its write fails, so the next load starts off, and answers false', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: ON }, { writeSync: 'EIO' });
    const { s } = store(io);
    expect(s.offSync()).toBe(false);
    expect(calls).toEqual([`writeSync ${TMP} ${OFF}`, `unlinkSync ${FILE}`]);
    expect(files).toEqual({});
    expect(await s.load()).toEqual({ on: false, notice: 'missing' });
  });

  it('answers false and never throws when the delete fails too, and the file is as before', () => {
    const { io, files } = fakeIo({ [FILE]: ON }, { writeSync: 'EIO', unlinkSync: 'EBUSY' });
    expect(store(io).s.offSync()).toBe(false);
    expect(files).toEqual({ [FILE]: ON });
    io.unlinkSync = () => {
      throw 'not an error';
    };
    expect(store(io).s.offSync()).toBe(false);
    expect(store({ ...io, unlinkSync: undefined as never }).s.offSync()).toBe(false);
    expect(files).toEqual({ [FILE]: ON });
  });

  it('does not touch the file, a rename or an unlink', () => {
    const { io, calls } = fakeIo({ [FILE]: ON });
    store(io).s.offSync();
    expect(calls.some((c) => c.startsWith('rename') || c.startsWith('unlink') || c.startsWith('write ') || c.includes(` ${FILE} `))).toBe(false);
  });
});

describe('never throws', () => {
  it('answers false and off when every operation throws synchronously', async () => {
    const { io } = fakeIo();
    const boom = (): never => {
      throw Object.assign(new Error('boom'), { code: 'EIO' });
    };
    io.readFile = boom;
    io.writeFile = boom;
    io.rename = boom;
    const { s } = store(io);
    expect(await s.load()).toEqual({ on: false, notice: 'unreadable' });
    expect(await s.save(true)).toBe(false);
    expect(s.offSync()).toBe(true); // the sync write is its own operation
  });

  it('reads a non-string result as unreadable', async () => {
    const { io } = fakeIo();
    io.readFile = async () => 5 as unknown as string;
    expect(await store(io).s.load()).toEqual({ on: false, notice: 'unreadable' });
  });
});
