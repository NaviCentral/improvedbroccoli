import { describe, expect, it } from 'vitest';
import { createOrderGroupsStore, isExchangeIndex, MAX_EXCHANGE_INDEX, MAX_GROUPS, orderGroupsFileName } from './order-groups-file';
import type { StateFileIo } from './state-file';

const DIR = 'C:/fake/improvedbroccoli';
const FILE = `${DIR}/order-groups-production.json`;
const TMP = `${FILE}.tmp`;

const entries = (groups: [string, number][]) => groups.map(([id, exchangeIndex]) => ({ id, exchangeIndex }));
/** A saved file's text for these groups, oldest first, with no margin group: version 2, as the store writes it. */
const saved = (...groups: [string, number][]): string => JSON.stringify({ version: 2, groups: entries(groups) });
/** A saved file's text holding the margin group `margin` beside these groups. */
const savedM = (margin: string, ...groups: [string, number][]): string => JSON.stringify({ version: 2, groups: entries(groups), marginGroup: margin });
/** A version 1 file's text (written before the margin group): these groups, nothing else. */
const savedV1 = (...groups: [string, number][]): string => JSON.stringify({ version: 1, groups: entries(groups) });

/** `n` distinct groups, all on index 0. */
const many = (n: number, prefix = 'g'): [string, number][] => Array.from({ length: n }, (_, i) => [`${prefix}-${i}`, 0]);

const NONE = { groups: [], groupIndexes: {} };

interface Fail {
  /** The error code every read throws, or null for an error with no code. */
  read?: string | null;
  /** With `read`: only this many reads fail, then they work again. */
  readTimes?: number;
  write?: string;
  writeTimes?: number;
  rename?: string;
  renameTimes?: number;
  /** The first write never settles until `release` is called. */
  hangWrite?: boolean;
  /** Each write takes a while, so overlapping changes would show. */
  slowWrite?: boolean;
}

function fakeIo(files: Record<string, string> = {}, fail: Fail = {}) {
  const calls: string[] = [];
  let reads = 0;
  let writes = 0;
  let renames = 0;
  let release: () => void = () => undefined;
  const io: StateFileIo = {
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
    writeFileSync: () => {
      throw new Error('not used');
    },
    unlinkSync: () => {
      throw new Error('not used');
    },
  };
  return { io, files, calls, release: () => release() };
}

function store(io: StateFileIo, extra: { synthetic?: boolean; opTimeoutMs?: number } = {}) {
  return createOrderGroupsStore({ io, dir: DIR, environment: 'production', synthetic: extra.synthetic ?? false, opTimeoutMs: extra.opTimeoutMs, retryMs: 0 });
}

/** Every call but the reads. */
const changes = (calls: string[]) => calls.filter((c) => !c.startsWith('read'));

describe('isExchangeIndex', () => {
  it('takes a whole number from 0 to 1000 and nothing else', () => {
    expect(MAX_EXCHANGE_INDEX).toBe(1000);
    for (const n of [0, 1, 999, 1000]) expect(isExchangeIndex(n)).toBe(true);
    for (const n of [-1, 1001, 1.5, Number.NaN, Infinity, '0', null, undefined, 2 ** 53]) expect(isExchangeIndex(n)).toBe(false);
  });
});

describe('orderGroupsFileName', () => {
  it('has a file of its own for a real run and for a simulated run', () => {
    expect(orderGroupsFileName('production', false)).toBe('order-groups-production.json');
    expect(orderGroupsFileName('production', true)).toBe('order-groups-synthetic-production.json');
  });

  it('reads and writes the file for its environment and run', async () => {
    const SIM = `${DIR}/order-groups-synthetic-production.json`;
    const f = fakeIo({ [SIM]: saved(['g-sim', 2]) });
    expect(await store(f.io, { synthetic: true }).load()).toEqual({ groups: ['g-sim'], groupIndexes: { 'g-sim': 2 } });
    // the real file is not the simulated one
    expect(await store(f.io).load()).toEqual({ ...NONE, notice: 'missing' });
    expect(await store(f.io, { synthetic: true }).add('g-two', 0)).toBe(true);
    expect(f.files[SIM]).toBe(saved(['g-sim', 2], ['g-two', 0]));
    expect(FILE in f.files).toBe(false);
  });

  it('takes a folder with a trailing slash or backslash', async () => {
    for (const dir of [`${DIR}/`, `${DIR}\\`]) {
      const f = fakeIo({ [FILE]: saved(['g-a', 0]) });
      const s = createOrderGroupsStore({ io: f.io, dir, environment: 'production', synthetic: false, retryMs: 0 });
      expect((await s.load()).groups).toEqual(['g-a']);
    }
  });
});

describe('load', () => {
  it('reads no groups, with the notice missing, when the file is missing', async () => {
    expect(await store(fakeIo().io).load()).toEqual({ ...NONE, notice: 'missing' });
  });

  it('reads what was saved, oldest first, each group with its index, and no notice', async () => {
    const { io } = fakeIo({ [FILE]: saved(['g-b', 3], ['g-a', 0], ['c_1', 1000]) });
    expect(await store(io).load()).toEqual({ groups: ['g-b', 'g-a', 'c_1'], groupIndexes: { 'g-b': 3, 'g-a': 0, c_1: 1000 } });
  });

  it('reads a saved file with no groups as no groups and no notice, and takes a trailing newline', async () => {
    expect(await store(fakeIo({ [FILE]: saved() }).io).load()).toEqual(NONE);
    expect(await store(fakeIo({ [FILE]: `${saved(['g-a', 1])}\n` }).io).load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 1 } });
  });

  it('takes the limits themselves: a 200-character ID, index 0 and 1000, and exactly MAX_GROUPS groups', async () => {
    const long = 'a'.repeat(200);
    expect((await store(fakeIo({ [FILE]: saved([long, 0], ['g-x', 1000]) }).io).load()).groups).toEqual([long, 'g-x']);
    expect(MAX_GROUPS).toBe(1000);
    const full = await store(fakeIo({ [FILE]: saved(...many(MAX_GROUPS)) }).io).load();
    expect(full.groups).toHaveLength(MAX_GROUPS);
    expect(full.notice).toBeUndefined();
  });

  it.each([
    ['not JSON', 'groups'],
    ['half a file', saved(['g-a', 0]).slice(0, 20)],
    ['empty', ''],
    ['an array', '[]'],
    ['null', 'null'],
    ['version 3', JSON.stringify({ version: 3, groups: [] })],
    ['version 0', JSON.stringify({ version: 0, groups: [] })],
    ['version as text', JSON.stringify({ version: '1', groups: [] })],
    ['version 2 as text', JSON.stringify({ version: '2', groups: [] })],
    ['a margin group in a version 1 file', JSON.stringify({ version: 1, groups: [], marginGroup: 'm-1' })],
    ['an empty margin group', savedM('')],
    ['a margin group of 201 characters', savedM('m'.repeat(201))],
    ['a margin group with a space', savedM('m 1')],
    ['a margin group that is a number', JSON.stringify({ version: 2, groups: [], marginGroup: 5 })],
    ['a margin group that is null', JSON.stringify({ version: 2, groups: [], marginGroup: null })],
    ['a version 2 file with an extra key', JSON.stringify({ version: 2, groups: [], marginGroup: 'm-1', latched: true })],
    ['a version 2 file with no groups key', JSON.stringify({ version: 2, marginGroup: 'm-1' })],
    ['a version 2 file with a bad group beside a good margin group', savedM('m-1', ['g a', 0])],
    ['no version', JSON.stringify({ groups: [] })],
    ['no groups', JSON.stringify({ version: 1 })],
    ['an extra key', JSON.stringify({ version: 1, groups: [], latched: true })],
    ['groups not a list', JSON.stringify({ version: 1, groups: { 'g-a': 0 } })],
    ['a group that is a bare ID', JSON.stringify({ version: 1, groups: ['g-a'] })],
    ['a group with no index', JSON.stringify({ version: 1, groups: [{ id: 'g-a' }] })],
    ['a group with an extra key', JSON.stringify({ version: 1, groups: [{ id: 'g-a', exchangeIndex: 0, x: 1 }] })],
    ['an empty ID', saved(['', 0])],
    ['an ID of 201 characters', saved(['a'.repeat(201), 0])],
    ['an ID with a space', saved(['g a', 0])],
    ['an ID with a slash', saved(['g/a', 0])],
    ['an ID that is a number', JSON.stringify({ version: 1, groups: [{ id: 5, exchangeIndex: 0 }] })],
    ['an index below 0', saved(['g-a', -1])],
    ['an index above 1000', saved(['g-a', 1001])],
    ['an index that is not whole', saved(['g-a', 1.5])],
    ['an index as text', JSON.stringify({ version: 1, groups: [{ id: 'g-a', exchangeIndex: '0' }] })],
    ['an ID twice', saved(['g-a', 0], ['g-a', 0])],
    ['more than MAX_GROUPS groups', saved(...many(MAX_GROUPS + 1))],
  ])('reads no groups, damaged, for %s', async (_name, text) => {
    expect(await store(fakeIo({ [FILE]: text }).io).load()).toEqual({ ...NONE, notice: 'damaged' });
  });

  it('reads no groups, unreadable, after five tries when the file can not be read', async () => {
    const { io, calls } = fakeIo({ [FILE]: saved(['g-a', 0]) }, { read: 'EBUSY' });
    expect(await store(io).load()).toEqual({ ...NONE, notice: 'unreadable' });
    expect(calls.filter((c) => c === `read ${FILE}`)).toHaveLength(5);
  });

  it('reads no groups, unreadable, for an error with no code', async () => {
    expect(await store(fakeIo({ [FILE]: saved(['g-a', 0]) }, { read: null }).io).load()).toEqual({ ...NONE, notice: 'unreadable' });
  });

  it('uses a read that succeeds on a later try', async () => {
    const { io, calls } = fakeIo({ [FILE]: saved(['g-a', 0]) }, { read: 'EBUSY', readTimes: 2 });
    expect(await store(io).load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 0 } });
    expect(calls.filter((c) => c === `read ${FILE}`)).toHaveLength(3);
  });

  it('does not try a read again when it timed out, and reads unreadable', async () => {
    let reads = 0;
    const { io } = fakeIo();
    io.readFile = () => {
      reads++;
      return new Promise<string>(() => undefined);
    };
    expect(await store(io, { opTimeoutMs: 10 }).load()).toEqual({ ...NONE, notice: 'unreadable' });
    expect(reads).toBe(1);
  });

  it('reads a non-string result as unreadable', async () => {
    const { io } = fakeIo();
    io.readFile = async () => 5 as unknown as string;
    expect(await store(io).load()).toEqual({ ...NONE, notice: 'unreadable' });
  });

  it("adds a leftover temporary file's groups after the file's, keeping the file's index for an ID in both", async () => {
    const { io } = fakeIo({ [FILE]: saved(['g-a', 1], ['g-b', 2]), [TMP]: saved(['g-b', 7], ['g-c', 3]) });
    expect(await store(io).load()).toEqual({ groups: ['g-a', 'g-b', 'g-c'], groupIndexes: { 'g-a': 1, 'g-b': 2, 'g-c': 3 } });
  });

  it("reads a leftover's groups, with no notice, when the file is missing", async () => {
    expect(await store(fakeIo({ [TMP]: saved(['g-a', 4]) }).io).load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 4 } });
  });

  it('reads missing when the file is missing and a leftover holds no groups', async () => {
    expect(await store(fakeIo({ [TMP]: saved() }).io).load()).toEqual({ ...NONE, notice: 'missing' });
  });

  it("keeps the file's groups beside a damaged leftover, with the notice damaged", async () => {
    const { io } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: '{"vers' });
    expect(await store(io).load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 0 }, notice: 'damaged' });
    // and missing does not hide a damaged leftover
    expect(await store(fakeIo({ [TMP]: 'junk' }).io).load()).toEqual({ ...NONE, notice: 'damaged' });
  });

  it("reads a good leftover's groups beside a damaged file, with the notice damaged", async () => {
    const { io } = fakeIo({ [FILE]: 'junk', [TMP]: saved(['g-a', 5]) });
    expect(await store(io).load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 5 }, notice: 'damaged' });
  });

  it('reads no groups, unreadable, when a leftover can not be read, whatever the file holds', async () => {
    const { io } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: saved(['g-b', 0]) });
    const inner = io.readFile;
    io.readFile = (p) => (p === TMP ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).load()).toEqual({ ...NONE, notice: 'unreadable' });
  });

  it("never reads more than MAX_GROUPS: a leftover's extra groups past it are dropped", async () => {
    const { io } = fakeIo({ [FILE]: saved(...many(MAX_GROUPS - 1)), [TMP]: saved(['n-1', 0], ['n-2', 0]) });
    const read = await store(io).load();
    expect(read.groups).toHaveLength(MAX_GROUPS);
    expect(read.groups.at(-1)).toBe('n-1');
    expect(Object.keys(read.groupIndexes)).toHaveLength(MAX_GROUPS);
    expect(read.notice).toBeUndefined();
  });

  it('never rejects, reading unreadable, when every operation throws synchronously', async () => {
    const { io } = fakeIo();
    const boom = (): never => {
      throw Object.assign(new Error('boom'), { code: 'EIO' });
    };
    io.readFile = boom;
    io.writeFile = boom;
    io.rename = boom;
    const s = store(io);
    expect(await s.load()).toEqual({ ...NONE, notice: 'unreadable' });
    expect(await s.add('g-a', 0)).toBe(false);
    expect(await s.remove('g-a')).toBe(false);
  });

  it('gives a fresh copy each time', async () => {
    const { io } = fakeIo({ [FILE]: saved(['g-a', 0]) });
    const s = store(io);
    const first = await s.load();
    first.groups.push('g-x');
    first.groupIndexes['g-x'] = 1;
    expect(await s.load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 0 } });
  });
});

describe('add', () => {
  it('writes the temporary file, then renames it over the file, and nothing else', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 0]) });
    expect(await store(io).add('g-b', 4)).toBe(true);
    const text = saved(['g-a', 0], ['g-b', 4]);
    expect(changes(calls)).toEqual([`write ${TMP} ${text}`, `rename ${TMP} -> ${FILE}`]);
    expect(files).toEqual({ [FILE]: text });
    expect(text).toBe('{"version":2,"groups":[{"id":"g-a","exchangeIndex":0},{"id":"g-b","exchangeIndex":4}]}');
  });

  it('saves the first group into a missing file, and the groups read back in the order they were added', async () => {
    const { io } = fakeIo();
    const s = store(io);
    expect(await s.add('g-b', 1)).toBe(true);
    expect(await s.add('g-a', 0)).toBe(true);
    expect(await s.load()).toEqual({ groups: ['g-b', 'g-a'], groupIndexes: { 'g-b': 1, 'g-a': 0 } });
  });

  it('answers true without a write for an ID already held on the same index', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 2]) });
    expect(await store(io).add('g-a', 2)).toBe(true);
    expect(changes(calls)).toEqual([]);
    expect(files[FILE]).toBe(saved(['g-a', 2]));
  });

  it('refuses an ID already held on another index, writing nothing', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 2]) });
    expect(await store(io).add('g-a', 3)).toBe(false);
    expect(changes(calls)).toEqual([]);
    expect(files[FILE]).toBe(saved(['g-a', 2]));
  });

  it.each([
    ['an empty ID', '', 0],
    ['an ID of 201 characters', 'a'.repeat(201), 0],
    ['an ID with a space', 'g a', 0],
    ['an ID that is not a string', 5 as unknown as string, 0],
    ['an index below 0', 'g-a', -1],
    ['an index above 1000', 'g-a', 1001],
    ['an index that is not whole', 'g-a', 0.5],
    ['an index that is not a number', 'g-a', '0' as unknown as number],
  ])('refuses %s, touching no file', async (_name, id, index) => {
    const { io, calls } = fakeIo();
    expect(await store(io).add(id, index)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('refuses a group past MAX_GROUPS, writing nothing, and takes the last one up to it', async () => {
    const full = fakeIo({ [FILE]: saved(...many(MAX_GROUPS)) });
    expect(await store(full.io).add('g-new', 0)).toBe(false);
    expect(changes(full.calls)).toEqual([]);
    const almost = fakeIo({ [FILE]: saved(...many(MAX_GROUPS - 1)) });
    const s = store(almost.io);
    expect(await s.add('g-new', 0)).toBe(true);
    expect((await s.load()).groups).toHaveLength(MAX_GROUPS);
  });

  it('never writes over a file that can not be read', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 0]) }, { read: 'EBUSY' });
    expect(await store(io).add('g-b', 0)).toBe(false);
    expect(changes(calls)).toEqual([]);
    expect(files[FILE]).toBe(saved(['g-a', 0]));
  });

  it('never writes over a leftover that can not be read', async () => {
    const { io, calls } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: saved(['g-b', 0]) });
    const inner = io.readFile;
    io.readFile = (p) => (p === TMP ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
    expect(await store(io).add('g-c', 0)).toBe(false);
    expect(changes(calls)).toEqual([]);
  });

  it('replaces a damaged file with one holding only the change', async () => {
    const { io, files } = fakeIo({ [FILE]: '{"version":1,"groups":[{"id":"g-a"' });
    const s = store(io);
    expect(await s.add('g-b', 3)).toBe(true);
    expect(files[FILE]).toBe(saved(['g-b', 3]));
    expect(await s.load()).toEqual({ groups: ['g-b'], groupIndexes: { 'g-b': 3 } });
  });

  it("writes a leftover's groups into the file with the change", async () => {
    const { io, files } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: saved(['g-a', 0], ['g-b', 1]) });
    expect(await store(io).add('g-c', 2)).toBe(true);
    expect(files).toEqual({ [FILE]: saved(['g-a', 0], ['g-b', 1], ['g-c', 2]) });
  });

  it('folds a leftover into the file before answering true for a group held only there', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: saved(['g-a', 0], ['g-b', 1]) });
    expect(await store(io).add('g-b', 1)).toBe(true);
    const text = saved(['g-a', 0], ['g-b', 1]);
    expect(changes(calls)).toEqual([`write ${TMP} ${text}`, `rename ${TMP} -> ${FILE}`]);
    expect(files).toEqual({ [FILE]: text });
  });

  it('answers false when the fold of a leftover can not be saved', async () => {
    const { io } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: saved(['g-a', 0], ['g-b', 1]) }, { rename: 'ENOSPC' });
    expect(await store(io).add('g-b', 1)).toBe(false);
  });

  it('tries a busy write and a busy rename again', async () => {
    const { io, files, calls } = fakeIo({}, { write: 'EBUSY', writeTimes: 2, rename: 'EPERM', renameTimes: 3 });
    expect(await store(io).add('g-a', 0)).toBe(true);
    expect(files[FILE]).toBe(saved(['g-a', 0]));
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(3);
    expect(calls.filter((c) => c.startsWith('rename'))).toHaveLength(4);
  });

  it('tries a refused (EACCES) write again', async () => {
    const { io, files } = fakeIo({}, { write: 'EACCES', writeTimes: 1 });
    expect(await store(io).add('g-a', 0)).toBe(true);
    expect(files[FILE]).toBe(saved(['g-a', 0]));
  });

  it('answers false after five tries when the write stays busy, with no rename', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 0]) }, { write: 'EBUSY' });
    expect(await store(io).add('g-b', 0)).toBe(false);
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(5);
    expect(calls.some((c) => c.startsWith('rename'))).toBe(false);
    expect(files[FILE]).toBe(saved(['g-a', 0]));
  });

  it('answers false after five tries when the rename stays busy, and removes nothing', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 0]) }, { rename: 'EBUSY' });
    expect(await store(io).add('g-b', 0)).toBe(false);
    expect(calls.filter((c) => c.startsWith('rename'))).toHaveLength(5);
    expect(calls.some((c) => c.startsWith('unlink'))).toBe(false);
    expect(files[FILE]).toBe(saved(['g-a', 0]));
  });

  it('does not try any other error again', async () => {
    const { io, calls } = fakeIo({}, { write: 'ENOSPC' });
    expect(await store(io).add('g-a', 0)).toBe(false);
    expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(1);
  });

  it('answers false when an operation times out, and refuses every change, touching no file, until it settles', async () => {
    const f = fakeIo({}, { hangWrite: true });
    const s = store(f.io, { opTimeoutMs: 10 });
    expect(await s.add('g-a', 0)).toBe(false);
    const before = f.calls.length;
    // the hung write may still land, so a change now touches no file
    expect(await s.add('g-b', 0)).toBe(false);
    expect(await s.remove('g-a')).toBe(false);
    expect(f.calls.length).toBe(before);
    // reads go on
    expect(await s.load()).toEqual({ ...NONE, notice: 'missing' });
    // the late write lands in the temporary file, which a read then takes as a leftover
    f.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await s.load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 0 } });
    expect(await s.add('g-b', 1)).toBe(true);
    expect(f.files).toEqual({ [FILE]: saved(['g-a', 0], ['g-b', 1]) });
  });

  it('runs two changes in order, one at a time', async () => {
    const { io, files, calls } = fakeIo({}, { slowWrite: true });
    const s = store(io);
    const first = s.add('g-a', 0);
    const second = s.add('g-b', 1);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(changes(calls)).toEqual([
      `write ${TMP} ${saved(['g-a', 0])}`,
      `rename ${TMP} -> ${FILE}`,
      `write ${TMP} ${saved(['g-a', 0], ['g-b', 1])}`,
      `rename ${TMP} -> ${FILE}`,
    ]);
    expect(files[FILE]).toBe(saved(['g-a', 0], ['g-b', 1]));
  });

  it('answers a refused change in its turn', async () => {
    const { io } = fakeIo({}, { slowWrite: true });
    const s = store(io);
    const order: string[] = [];
    const first = s.add('g-a', 0).then(() => order.push('first'));
    const refused = s.add('', 0).then(() => order.push('refused'));
    await Promise.all([first, refused]);
    expect(order).toEqual(['first', 'refused']);
  });

  it('runs a later change after an earlier one failed', async () => {
    const { io, files } = fakeIo({}, { write: 'ENOSPC', writeTimes: 1 });
    const s = store(io);
    expect(await s.add('g-a', 0)).toBe(false);
    expect(await s.add('g-a', 0)).toBe(true);
    expect(files[FILE]).toBe(saved(['g-a', 0]));
  });

  it('runs a read after a change, in order', async () => {
    const { io } = fakeIo({}, { slowWrite: true });
    const s = store(io);
    const added = s.add('g-a', 0);
    const loaded = s.load();
    expect(await added).toBe(true);
    expect(await loaded).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 0 } });
  });
});

describe('remove', () => {
  it('drops the group and keeps the others in order', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 0], ['g-b', 1], ['g-c', 2]) });
    expect(await store(io).remove('g-b')).toBe(true);
    const text = saved(['g-a', 0], ['g-c', 2]);
    expect(changes(calls)).toEqual([`write ${TMP} ${text}`, `rename ${TMP} -> ${FILE}`]);
    expect(files).toEqual({ [FILE]: text });
  });

  it('saves a file with no groups when the last one goes', async () => {
    const { io, files } = fakeIo({ [FILE]: saved(['g-a', 0]) });
    const s = store(io);
    expect(await s.remove('g-a')).toBe(true);
    expect(files[FILE]).toBe('{"version":2,"groups":[]}');
    expect(await s.load()).toEqual(NONE);
  });

  it('answers true without a write for an ID not held', async () => {
    for (const files of [{ [FILE]: saved(['g-a', 0]) }, {}] as Record<string, string>[]) {
      const f = fakeIo(files);
      expect(await store(f.io).remove('g-z')).toBe(true);
      expect(changes(f.calls)).toEqual([]);
    }
  });

  it('leaves a damaged file alone for an ID not held (it reads no groups)', async () => {
    const { io, files, calls } = fakeIo({ [FILE]: 'junk' });
    expect(await store(io).remove('g-a')).toBe(true);
    expect(changes(calls)).toEqual([]);
    expect(files[FILE]).toBe('junk');
  });

  it('folds a leftover into the file for an ID not held', async () => {
    const { io, files } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: saved(['g-a', 0], ['g-b', 1]) });
    expect(await store(io).remove('g-z')).toBe(true);
    expect(files).toEqual({ [FILE]: saved(['g-a', 0], ['g-b', 1]) });
  });

  it("drops a group held only in a leftover, and writes the leftover's other groups", async () => {
    const { io, files } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: saved(['g-a', 0], ['g-b', 1]) });
    expect(await store(io).remove('g-a')).toBe(true);
    expect(files).toEqual({ [FILE]: saved(['g-b', 1]) });
  });

  it('never writes over a file that can not be read', async () => {
    const { io, calls } = fakeIo({ [FILE]: saved(['g-a', 0]) }, { read: 'EBUSY' });
    expect(await store(io).remove('g-a')).toBe(false);
    expect(changes(calls)).toEqual([]);
  });

  it('answers false when the change can not be saved', async () => {
    const { io, files } = fakeIo({ [FILE]: saved(['g-a', 0]) }, { rename: 'ENOSPC' });
    expect(await store(io).remove('g-a')).toBe(false);
    expect(files[FILE]).toBe(saved(['g-a', 0]));
  });
});

describe('the margin group (decision 40, 83a)', () => {
  describe('load', () => {
    it("reads a version 2 file's margin group beside its groups", async () => {
      const { io } = fakeIo({ [FILE]: savedM('m-1', ['g-a', 2]) });
      expect(await store(io).load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 2 }, marginGroup: 'm-1' });
    });

    it('reads a version 1 file with no margin group, its groups as before', async () => {
      const read = await store(fakeIo({ [FILE]: savedV1(['g-a', 1], ['g-b', 0]) }).io).load();
      expect(read).toEqual({ groups: ['g-a', 'g-b'], groupIndexes: { 'g-a': 1, 'g-b': 0 } });
      expect('marginGroup' in read).toBe(false);
      expect(await store(fakeIo({ [FILE]: savedV1() }).io).load()).toEqual(NONE);
    });

    it('reads a version 2 file with no margin group as none, and leaves the key out of the read', async () => {
      const read = await store(fakeIo({ [FILE]: saved(['g-a', 0]) }).io).load();
      expect(read).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 0 } });
      expect('marginGroup' in read).toBe(false);
    });

    it('takes a 200-character margin group', async () => {
      const long = 'm'.repeat(200);
      expect((await store(fakeIo({ [FILE]: savedM(long) }).io).load()).marginGroup).toBe(long);
    });

    it('reads a file holding only a margin group with no notice, and a missing file whose leftover holds only one likewise', async () => {
      expect(await store(fakeIo({ [FILE]: savedM('m-1') }).io).load()).toEqual({ ...NONE, marginGroup: 'm-1' });
      expect(await store(fakeIo({ [TMP]: savedM('m-1') }).io).load()).toEqual({ ...NONE, marginGroup: 'm-1' });
    });

    it("keeps the file's margin group when a leftover has another", async () => {
      const { io } = fakeIo({ [FILE]: savedM('m-file', ['g-a', 0]), [TMP]: savedM('m-left', ['g-b', 1]) });
      expect(await store(io).load()).toEqual({ groups: ['g-a', 'g-b'], groupIndexes: { 'g-a': 0, 'g-b': 1 }, marginGroup: 'm-file' });
    });

    it("takes a leftover's margin group when the file has none, version 1 or 2", async () => {
      for (const text of [saved(['g-a', 0]), savedV1(['g-a', 0])]) {
        const { io } = fakeIo({ [FILE]: text, [TMP]: savedM('m-left', ['g-a', 0]) });
        expect(await store(io).load()).toEqual({ groups: ['g-a'], groupIndexes: { 'g-a': 0 }, marginGroup: 'm-left' });
      }
    });

    it("keeps the file's margin group when the leftover has none", async () => {
      const { io } = fakeIo({ [FILE]: savedM('m-file'), [TMP]: saved(['g-b', 1]) });
      expect(await store(io).load()).toEqual({ groups: ['g-b'], groupIndexes: { 'g-b': 1 }, marginGroup: 'm-file' });
    });

    it("takes a good leftover's margin group beside a damaged file, with the notice damaged", async () => {
      const { io } = fakeIo({ [FILE]: 'junk', [TMP]: savedM('m-left') });
      expect(await store(io).load()).toEqual({ ...NONE, marginGroup: 'm-left', notice: 'damaged' });
    });

    it("keeps the file's margin group beside a damaged leftover, with the notice damaged", async () => {
      const { io } = fakeIo({ [FILE]: savedM('m-file'), [TMP]: '{"version":2,"gro' });
      expect(await store(io).load()).toEqual({ ...NONE, marginGroup: 'm-file', notice: 'damaged' });
    });

    it('reads no margin group, unreadable, when the file or a leftover can not be read', async () => {
      expect(await store(fakeIo({ [FILE]: savedM('m-1') }, { read: 'EBUSY' }).io).load()).toEqual({ ...NONE, notice: 'unreadable' });
      const { io } = fakeIo({ [FILE]: savedM('m-1'), [TMP]: savedM('m-2') });
      const inner = io.readFile;
      io.readFile = (p) => (p === TMP ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
      expect(await store(io).load()).toEqual({ ...NONE, notice: 'unreadable' });
    });
  });

  describe('setMarginGroup', () => {
    it('writes the temporary file, then renames it over the file, keeping the groups, and nothing else', async () => {
      const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 0], ['g-b', 3]) });
      expect(await store(io).setMarginGroup('m-1')).toBe(true);
      const text = savedM('m-1', ['g-a', 0], ['g-b', 3]);
      expect(changes(calls)).toEqual([`write ${TMP} ${text}`, `rename ${TMP} -> ${FILE}`]);
      expect(files).toEqual({ [FILE]: text });
      expect(text).toBe('{"version":2,"groups":[{"id":"g-a","exchangeIndex":0},{"id":"g-b","exchangeIndex":3}],"marginGroup":"m-1"}');
    });

    it('saves into a missing file, and reads back', async () => {
      const { io, files } = fakeIo();
      const s = store(io);
      expect(await s.setMarginGroup('m-1')).toBe(true);
      expect(files[FILE]).toBe('{"version":2,"groups":[],"marginGroup":"m-1"}');
      expect(await s.load()).toEqual({ ...NONE, marginGroup: 'm-1' });
    });

    it('replaces the margin group held: one slot', async () => {
      const { io, files } = fakeIo({ [FILE]: savedM('m-old', ['g-a', 0]) });
      const s = store(io);
      expect(await s.setMarginGroup('m-new')).toBe(true);
      expect(files[FILE]).toBe(savedM('m-new', ['g-a', 0]));
      expect((await s.load()).marginGroup).toBe('m-new');
    });

    it('undefined drops the margin group, leaving the key out of the file', async () => {
      const { io, files } = fakeIo({ [FILE]: savedM('m-old', ['g-a', 0]) });
      expect(await store(io).setMarginGroup(undefined)).toBe(true);
      expect(files[FILE]).toBe(saved(['g-a', 0]));
      expect(files[FILE]).not.toContain('marginGroup');
    });

    it('answers true without a write for the margin group already held, and for undefined when none is held', async () => {
      for (const [text, id] of [
        [savedM('m-1', ['g-a', 0]), 'm-1'],
        [saved(['g-a', 0]), undefined],
        [savedV1(['g-a', 0]), undefined],
      ] as [string, string | undefined][]) {
        const { io, files, calls } = fakeIo({ [FILE]: text });
        expect(await store(io).setMarginGroup(id)).toBe(true);
        expect(changes(calls)).toEqual([]);
        expect(files[FILE]).toBe(text);
      }
    });

    it('folds a leftover into the file before answering true for the margin group held only there', async () => {
      const { io, files, calls } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: savedM('m-1', ['g-a', 0]) });
      expect(await store(io).setMarginGroup('m-1')).toBe(true);
      const text = savedM('m-1', ['g-a', 0]);
      expect(changes(calls)).toEqual([`write ${TMP} ${text}`, `rename ${TMP} -> ${FILE}`]);
      expect(files).toEqual({ [FILE]: text });
    });

    it("writes a leftover's groups into the file with the change", async () => {
      const { io, files } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: saved(['g-a', 0], ['g-b', 1]) });
      expect(await store(io).setMarginGroup('m-1')).toBe(true);
      expect(files).toEqual({ [FILE]: savedM('m-1', ['g-a', 0], ['g-b', 1]) });
    });

    it.each([
      ['an empty ID', ''],
      ['an ID of 201 characters', 'm'.repeat(201)],
      ['an ID with a space', 'm 1'],
      ['an ID with a slash', 'm/1'],
      ['an ID that is a number', 5 as unknown as string],
      ['an ID that is null', null as unknown as string],
    ])('refuses %s, touching no file', async (_name, id) => {
      const { io, calls } = fakeIo({ [FILE]: savedM('m-1') });
      expect(await store(io).setMarginGroup(id)).toBe(false);
      expect(calls).toEqual([]);
    });

    it('never writes over a file, or a leftover, that can not be read', async () => {
      const busy = fakeIo({ [FILE]: savedM('m-1', ['g-a', 0]) }, { read: 'EBUSY' });
      expect(await store(busy.io).setMarginGroup('m-2')).toBe(false);
      expect(changes(busy.calls)).toEqual([]);
      expect(busy.files[FILE]).toBe(savedM('m-1', ['g-a', 0]));
      const { io, calls } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: savedM('m-1') });
      const inner = io.readFile;
      io.readFile = (p) => (p === TMP ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : inner(p));
      expect(await store(io).setMarginGroup('m-2')).toBe(false);
      expect(changes(calls)).toEqual([]);
    });

    it('replaces a damaged file with one holding only the change', async () => {
      const { io, files } = fakeIo({ [FILE]: '{"version":2,"groups":[{"id":"g-a"' });
      expect(await store(io).setMarginGroup('m-1')).toBe(true);
      expect(files[FILE]).toBe(savedM('m-1'));
    });

    it('answers false when the change can not be saved, and leaves the file as it was', async () => {
      const { io, files } = fakeIo({ [FILE]: savedM('m-1', ['g-a', 0]) }, { rename: 'ENOSPC' });
      expect(await store(io).setMarginGroup('m-2')).toBe(false);
      expect(files[FILE]).toBe(savedM('m-1', ['g-a', 0]));
    });

    it('tries a busy write again', async () => {
      const { io, files, calls } = fakeIo({}, { write: 'EBUSY', writeTimes: 2 });
      expect(await store(io).setMarginGroup('m-1')).toBe(true);
      expect(files[FILE]).toBe(savedM('m-1'));
      expect(calls.filter((c) => c.startsWith('write'))).toHaveLength(3);
    });

    it('is refused, touching no file, while an operation that timed out has not settled', async () => {
      const f = fakeIo({}, { hangWrite: true });
      const s = store(f.io, { opTimeoutMs: 10 });
      expect(await s.add('g-a', 0)).toBe(false);
      const before = f.calls.length;
      expect(await s.setMarginGroup('m-1')).toBe(false);
      expect(f.calls.length).toBe(before);
      f.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await s.setMarginGroup('m-1')).toBe(true);
      expect(f.files).toEqual({ [FILE]: savedM('m-1', ['g-a', 0]) });
    });

    it('never rejects when every operation throws synchronously', async () => {
      const { io } = fakeIo();
      const boom = (): never => {
        throw Object.assign(new Error('boom'), { code: 'EIO' });
      };
      io.readFile = boom;
      io.writeFile = boom;
      io.rename = boom;
      expect(await store(io).setMarginGroup('m-1')).toBe(false);
    });
  });

  describe('with the other changes', () => {
    it('add and remove keep the margin group', async () => {
      const { io, files } = fakeIo({ [FILE]: savedM('m-1', ['g-a', 0]) });
      const s = store(io);
      expect(await s.add('g-b', 2)).toBe(true);
      expect(files[FILE]).toBe(savedM('m-1', ['g-a', 0], ['g-b', 2]));
      expect(await s.remove('g-a')).toBe(true);
      expect(files[FILE]).toBe(savedM('m-1', ['g-b', 2]));
    });

    it('a version 1 file is written as version 2 at the next change, its groups kept', async () => {
      const { io, files } = fakeIo({ [FILE]: savedV1(['g-a', 1]) });
      expect(await store(io).add('g-b', 0)).toBe(true);
      expect(files[FILE]).toBe(saved(['g-a', 1], ['g-b', 0]));
    });

    it("a leftover's margin group is folded in by an add when the file has none", async () => {
      const { io, files } = fakeIo({ [FILE]: saved(['g-a', 0]), [TMP]: savedM('m-1', ['g-a', 0]) });
      expect(await store(io).add('g-b', 1)).toBe(true);
      expect(files).toEqual({ [FILE]: savedM('m-1', ['g-a', 0], ['g-b', 1]) });
    });

    it('runs with the others one at a time, in order', async () => {
      const { io, files, calls } = fakeIo({}, { slowWrite: true });
      const s = store(io);
      const results = await Promise.all([s.add('g-a', 0), s.setMarginGroup('m-1'), s.remove('g-a'), s.setMarginGroup('m-2')]);
      expect(results).toEqual([true, true, true, true]);
      expect(changes(calls).filter((c) => c.startsWith('write'))).toEqual([
        `write ${TMP} ${saved(['g-a', 0])}`,
        `write ${TMP} ${savedM('m-1', ['g-a', 0])}`,
        `write ${TMP} ${savedM('m-1')}`,
        `write ${TMP} ${savedM('m-2')}`,
      ]);
      expect(files[FILE]).toBe(savedM('m-2'));
    });
  });
});
