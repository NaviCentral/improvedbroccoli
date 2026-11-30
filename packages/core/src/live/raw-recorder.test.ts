import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { marketDataDir } from '../storage/store';
import type { RestLine } from '../kalshi/rest-recorder';
import type { RawEvent, RawFrame } from './feed';
import { nodeRawFs, RawRecorder, type RawFs, type RawRecorderOptions } from './raw-recorder';

const ROOT = 'data';
const RAW = path.join(ROOT, 'production', 'raw');
const DAY1 = Date.UTC(2026, 10, 17, 12, 0, 0); // 2026-11-17
const DAY2 = Date.UTC(2026, 10, 18, 0, 0, 1); // 2026-11-18
const file = (day: string, stream = 'public'): string => path.join(RAW, `${day}.${stream}.jsonl`);

/** An in-memory file system with switches to make writes (or everything) fail. */
function fakeFs(initial: Record<string, string> = {}) {
  const st = {
    files: new Map<string, string>(Object.entries(initial)),
    dirs: [] as string[],
    appends: [] as { file: string; data: string }[],
    failAppend: false,
    failAll: false,
    failReaddir: false,
    failTail: false,
    /** When set, an append is cut off after this many characters (written, then rejected), once. */
    partialOnce: undefined as number | undefined,
    appendCalls: 0,
    /** When set, every append (or mkdir, for `mkdirGate`) waits for it before doing anything. */
    gate: undefined as Promise<void> | undefined,
    mkdirGate: undefined as Promise<void> | undefined,
    /** The files deleted, in order, and a switch to make deletes fail. */
    unlinked: [] as string[],
    failUnlink: false,
  };
  const fs: RawFs = {
    async mkdir(dir) {
      if (st.mkdirGate) await st.mkdirGate;
      if (st.failAll) throw new Error('mkdir down');
      st.dirs.push(dir);
    },
    async appendFile(f, data) {
      st.appendCalls += 1;
      if (st.gate) await st.gate;
      if (st.partialOnce !== undefined) {
        const n = st.partialOnce;
        st.partialOnce = undefined;
        st.files.set(f, (st.files.get(f) ?? '') + data.slice(0, n));
        throw new Error('cut off');
      }
      if (st.failAll || st.failAppend) throw new Error('disk full');
      st.appends.push({ file: f, data });
      st.files.set(f, (st.files.get(f) ?? '') + data);
    },
    async readdir(dir) {
      if (st.failAll || st.failReaddir) throw new Error('readdir down');
      return [...st.files.keys()].filter((k) => path.dirname(k) === dir).map((k) => path.basename(k));
    },
    async readTail(f, maxBytes) {
      const text = st.files.get(f);
      if (text === undefined || st.failTail) throw new Error('missing');
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0) return undefined;
      return { text: buf.subarray(Math.max(0, buf.length - maxBytes)).toString('utf8'), truncated: buf.length > maxBytes };
    },
    async unlink(f) {
      if (st.failAll || st.failUnlink) throw new Error('in use');
      if (!st.files.has(f)) throw new Error('missing');
      st.unlinked.push(f);
      st.files.delete(f);
    },
  };
  return { st, fs };
}

/** A promise that is settled by hand. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const frame = (over: Partial<RawFrame> = {}): RawFrame => ({ atMs: DAY1, connection: 1, direction: 'in', data: '{"type":"x"}', binary: false, ...over });
const lines = (st: { files: Map<string, string> }, f: string): string[] => (st.files.get(f) ?? '').split('\n').filter((l) => l !== '');
const parsed = (st: { files: Map<string, string> }, f: string): Record<string, unknown>[] => lines(st, f).map((l) => JSON.parse(l) as Record<string, unknown>);

describe('RawRecorder', () => {
  let clock: number;
  let fake: ReturnType<typeof fakeFs>;
  let logs: string[];
  const make = (over: Partial<RawRecorderOptions> = {}): RawRecorder =>
    new RawRecorder({ root: ROOT, environment: 'production', stream: 'public', now: () => clock, fs: fake.fs, log: (l) => logs.push(l), ...over });

  beforeEach(() => {
    vi.useFakeTimers();
    clock = DAY1;
    fake = fakeFs();
    logs = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('lines', () => {
    it('writes each kind as its exact JSON line', async () => {
      const r = make();
      await r.start();
      r.frame(frame({ atMs: DAY1 + 1, data: '{"type":"subscribed","sid":3}' }));
      r.frame(frame({ atMs: DAY1 + 2, direction: 'out', data: '{"id":1,"cmd":"subscribe"}' }));
      r.event({ kind: 'open', atMs: DAY1 + 3, connection: 1 });
      r.event({ kind: 'close', atMs: DAY1 + 4, connection: 1, code: 1006 });
      r.event({ kind: 'close', atMs: DAY1 + 5, connection: 2 });
      r.event({ kind: 'gap', atMs: DAY1 + 6, connection: 2, sid: 7, expected: 10, got: 12 });
      await r.flush();
      expect(lines(fake.st, file('2026-11-17'))).toEqual([
        `{"t":${DAY1},"k":"start","env":"production","stream":"public"}`,
        `{"t":${DAY1 + 1},"k":"in","c":1,"m":"{\\"type\\":\\"subscribed\\",\\"sid\\":3}"}`,
        `{"t":${DAY1 + 2},"k":"out","c":1,"m":"{\\"id\\":1,\\"cmd\\":\\"subscribe\\"}"}`,
        `{"t":${DAY1 + 3},"k":"open","c":1}`,
        `{"t":${DAY1 + 4},"k":"close","c":1,"code":1006}`,
        `{"t":${DAY1 + 5},"k":"close","c":2}`,
        `{"t":${DAY1 + 6},"k":"gap","reason":"seq","c":2,"sid":7,"expected":10,"got":12}`,
      ]);
    });

    it('marks a binary frame with b: true and records its text unchanged', async () => {
      const r = make();
      await r.start();
      r.frame(frame({ atMs: DAY1 + 1, data: 'AAECAw==', binary: true }));
      await r.flush();
      expect(lines(fake.st, file('2026-11-17'))[1]).toBe(`{"t":${DAY1 + 1},"k":"in","c":1,"m":"AAECAw==","b":true}`);
    });

    it('records unusual characters and malformed frames as received', async () => {
      const odd = ['not json {', '', 'tab\t"quote" back\\slash\nnewline', 'é 日本語 😀', 'lone \ud800 surrogate', '   \u0000 ctl'];
      const r = make();
      await r.start();
      for (const [i, data] of odd.entries()) r.frame(frame({ atMs: DAY1 + i, data }));
      await r.flush();
      const got = parsed(fake.st, file('2026-11-17')).slice(1);
      expect(got.map((o) => o.m)).toEqual(odd);
      // every record is one physical line
      expect(lines(fake.st, file('2026-11-17'))).toHaveLength(1 + odd.length);
    });
  });

  describe('files', () => {
    it('names the file by UTC day and stream, in <root>/<environment>/raw, and splits at midnight UTC', async () => {
      const r = make({ stream: 'private' });
      await r.start();
      expect(fake.st.dirs).toEqual([RAW]);
      r.frame(frame({ atMs: Date.UTC(2026, 10, 17, 23, 59, 59, 999) }));
      r.frame(frame({ atMs: Date.UTC(2026, 10, 18, 0, 0, 0, 0) }));
      await r.flush();
      expect([...fake.st.files.keys()].sort()).toEqual([file('2026-11-17', 'private'), file('2026-11-18', 'private')]);
      expect(parsed(fake.st, file('2026-11-17', 'private')).map((o) => o.k)).toEqual(['start', 'in']);
      expect(parsed(fake.st, file('2026-11-18', 'private')).map((o) => o.k)).toEqual(['in']);
    });

    it('uses a line\'s own time for its day, not the clock', async () => {
      const r = make();
      await r.start();
      clock = DAY2;
      r.frame(frame({ atMs: DAY1 + 5 }));
      await r.flush();
      expect(lines(fake.st, file('2026-11-18'))).toEqual([]);
      expect(lines(fake.st, file('2026-11-17'))).toHaveLength(2);
    });
  });

  describe('flushing', () => {
    it('writes once a second, not before, with one append per file per flush', async () => {
      const r = make();
      await r.start();
      fake.st.appends.length = 0;
      r.frame(frame({ atMs: DAY1 + 1 }));
      r.frame(frame({ atMs: DAY1 + 2 }));
      r.frame(frame({ atMs: DAY2 }));
      await vi.advanceTimersByTimeAsync(999);
      expect(fake.st.appends).toEqual([]);
      expect(r.stats().linesQueued).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.st.appends.map((a) => a.file)).toEqual([file('2026-11-17'), file('2026-11-18')]);
      expect(fake.st.appends[0]!.data.split('\n').filter(Boolean)).toHaveLength(2);
      expect(r.stats().linesQueued).toBe(0);
      r.frame(frame({ atMs: DAY2 + 1 }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(fake.st.appends).toHaveLength(3);
      await r.stop();
    });

    it('does not append when nothing is queued', async () => {
      const r = make({ flushMs: 100 });
      await r.start();
      fake.st.appends.length = 0;
      await vi.advanceTimersByTimeAsync(1000);
      expect(fake.st.appends).toEqual([]);
      await r.stop();
    });

    it('does not keep the process alive (the timer is unref\'d)', async () => {
      const spy = vi.spyOn(globalThis, 'setInterval');
      const r = make();
      await r.start();
      const timer = spy.mock.results[0]!.value as { hasRef?: () => boolean };
      if (timer.hasRef !== undefined) expect(timer.hasRef()).toBe(false);
      spy.mockRestore();
      await r.stop();
    });

    it('keeps the order of lines in a file across flushes', async () => {
      const r = make();
      await r.start();
      for (let i = 0; i < 5; i++) {
        r.frame(frame({ atMs: DAY1 + i, data: String(i) }));
        if (i === 2) await r.flush();
      }
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).slice(1).map((o) => o.m)).toEqual(['0', '1', '2', '3', '4']);
    });
  });

  describe('start', () => {
    it('writes a start line with env and stream, and no unclean-stop with no previous file', async () => {
      const r = make({ environment: 'production', stream: 'private' });
      await r.start();
      expect(lines(fake.st, path.join(ROOT, 'production', 'raw', '2026-11-17.private.jsonl'))).toEqual([`{"t":${DAY1},"k":"start","env":"production","stream":"private"}`]);
    });

    it('writes an unclean-stop gap from the last line\'s time when the newest file does not end in stop', async () => {
      const last = DAY1 - 5000;
      fake = fakeFs({
        [file('2026-11-15')]: `{"t":1,"k":"start","env":"production","stream":"public"}\n{"t":2,"k":"stop"}\n`,
        [file('2026-11-16')]: `{"t":${last - 10},"k":"start","env":"production","stream":"public"}\n{"t":${last},"k":"in","c":1,"m":"x"}\n`,
        [file('2026-11-17', 'private')]: `{"t":99,"k":"in","c":1,"m":"other stream"}\n`,
      });
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17'))).toEqual([
        { t: DAY1, k: 'gap', reason: 'unclean-stop', from: last },
        { t: DAY1, k: 'start', env: 'production', stream: 'public' },
      ]);
    });

    it('writes none when the newest file ends in stop', async () => {
      fake = fakeFs({ [file('2026-11-16')]: `{"t":1,"k":"in","c":1,"m":"x"}\n{"t":2,"k":"stop"}\n` });
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start']);
    });

    it('reads only the tail of a big file', async () => {
      const big = `{"t":1,"k":"in","c":1,"m":"${'x'.repeat(300_000)}"}\n{"t":777,"k":"in","c":1,"m":"y"}\n`;
      fake = fakeFs({ [file('2026-11-16')]: big });
      const tails: number[] = [];
      const inner = fake.fs.readTail;
      fake.fs.readTail = (f, n) => {
        tails.push(n);
        return inner(f, n);
      };
      const r = make();
      await r.start();
      expect(tails).toHaveLength(1);
      expect(tails[0]).toBeLessThanOrEqual(64 * 1024);
      expect(parsed(fake.st, file('2026-11-17'))[0]).toEqual({ t: DAY1, k: 'gap', reason: 'unclean-stop', from: 777 });
    });

    it('treats a line cut off by a crash as unclean, takes from the last whole line, and starts the next append on a new line', async () => {
      fake = fakeFs({ [file('2026-11-17')]: `{"t":${DAY1 - 50},"k":"in","c":1,"m":"x"}\n{"t":${DAY1 - 10},"k":"in","c":1,"m":"cut` });
      const r = make();
      await r.start();
      const got = lines(fake.st, file('2026-11-17'));
      expect(got).toHaveLength(4);
      expect(got[1]).toBe(`{"t":${DAY1 - 10},"k":"in","c":1,"m":"cut`);
      expect(JSON.parse(got[2]!)).toEqual({ t: DAY1, k: 'gap', reason: 'unclean-stop', from: DAY1 - 50 });
      expect(JSON.parse(got[3]!)).toMatchObject({ k: 'start' });
    });

    it('survives an unwritable folder: counts a failure, skips the look at the old file, and still queues its start line', async () => {
      fake.st.failAll = true;
      const r = make();
      await r.start();
      expect(r.stats().writeFailures).toBeGreaterThan(0);
      expect(r.stats().linesQueued).toBe(1);
      fake.st.failAll = false;
      await r.flush();
      // the failed first append leaves a mark, as any failed append does
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['gap', 'start']);
      await r.stop();
    });
  });

  describe('stop', () => {
    it('flushes, writes a stop line, and stops the timer', async () => {
      const r = make();
      await r.start();
      clock = DAY1 + 500;
      r.frame(frame({ atMs: DAY1 + 100 }));
      await r.stop();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start', 'in', 'stop']);
      expect(lines(fake.st, file('2026-11-17')).at(-1)).toBe(`{"t":${DAY1 + 500},"k":"stop"}`);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('is idempotent, and ignores frames and events afterwards', async () => {
      const r = make();
      await r.start();
      const a = r.stop();
      const b = r.stop();
      await Promise.all([a, b]);
      await r.stop();
      r.frame(frame());
      r.event({ kind: 'open', atMs: DAY1, connection: 3 });
      await r.flush();
      await vi.advanceTimersByTimeAsync(5000);
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start', 'stop']);
      expect(r.stats().linesQueued).toBe(0);
    });

    it('a start after a clean stop writes no unclean-stop', async () => {
      const r = make();
      await r.start();
      await r.stop();
      clock = DAY1 + 60_000;
      const r2 = make();
      await r2.start();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start', 'stop', 'start']);
      await r2.stop();
    });
  });

  describe('write failures', () => {
    it('keeps the lines, in order, for the next flush', async () => {
      const r = make();
      await r.start();
      fake.st.failAppend = true;
      r.frame(frame({ atMs: DAY1 + 1, data: 'a' }));
      await r.flush();
      r.frame(frame({ atMs: DAY1 + 2, data: 'b' }));
      await r.flush();
      expect(r.stats().writeFailures).toBe(2);
      expect(r.stats().linesQueued).toBe(2);
      r.frame(frame({ atMs: DAY1 + 3, data: 'c' }));
      fake.st.failAppend = false;
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.m)).toEqual([undefined, undefined, 'a', 'b', 'c']); // the start line, a write-failed gap, then the frames
      expect(r.stats().linesQueued).toBe(0);
      expect(logs).toEqual(['raw recorder: writing failed, lines are kept for the next try', 'raw recorder: writing works again']);
    });

    it('a failing file does not hold back the other file', async () => {
      const r = make();
      await r.start();
      const inner = fake.fs.appendFile;
      fake.fs.appendFile = (f, d) => (f === file('2026-11-17') ? Promise.reject(new Error('x')) : inner(f, d));
      r.frame(frame({ atMs: DAY1 + 1, data: 'a' }));
      r.frame(frame({ atMs: DAY2, data: 'b' }));
      await r.flush();
      expect(parsed(fake.st, file('2026-11-18')).map((o) => o.m)).toEqual(['b']);
      expect(r.stats().linesQueued).toBe(1);
      fake.fs.appendFile = inner;
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.m)).toEqual([undefined, undefined, 'a']);
    });

    it('drops the oldest past the bound and writes a dropped gap first once writing works again', async () => {
      const r = make({ maxPendingLines: 3 });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 5; i++) r.frame(frame({ atMs: DAY1 + 10 + i, data: String(i) }));
      expect(r.stats()).toMatchObject({ linesDropped: 2, linesQueued: 3 });
      await r.flush(); // fails, still 3 kept
      expect(r.stats()).toMatchObject({ linesDropped: 2, linesQueued: 3 });
      r.frame(frame({ atMs: DAY1 + 15, data: '5' }));
      expect(r.stats()).toMatchObject({ linesDropped: 3, linesQueued: 3 });
      fake.st.failAppend = false;
      await r.flush();
      const got = parsed(fake.st, file('2026-11-17'));
      expect(got.filter((o) => o.reason === 'dropped')).toEqual([{ t: DAY1 + 10, k: 'gap', reason: 'dropped', count: 3 }]);
      expect(got.filter((o) => o.k === 'in').map((o) => o.m)).toEqual(['3', '4', '5']);
      // the gap is written once
      r.frame(frame({ atMs: DAY1 + 20 }));
      await r.flush();
      expect(lines(fake.st, file('2026-11-17')).filter((l) => l.includes('"dropped"'))).toHaveLength(1);
    });

    it('keeps the dropped count when the gap\'s own write fails', async () => {
      const r = make({ maxPendingLines: 2 });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 4; i++) r.frame(frame({ atMs: DAY1 + 10 + i, data: String(i) }));
      await r.flush();
      await r.flush();
      fake.st.failAppend = false;
      await r.flush();
      const gaps = parsed(fake.st, file('2026-11-17')).filter((o) => o.reason === 'dropped');
      expect(gaps).toEqual([{ t: DAY1 + 10, k: 'gap', reason: 'dropped', count: 2 }]);
    });
  });

  describe('the folder', () => {
    it('is <root>/<environment>/raw, the same as the storage market data folder', async () => {
      fake = fakeFs();
      const r = make({ environment: 'production' });
      await r.start();
      expect(fake.st.dirs).toEqual([path.join(marketDataDir(ROOT, 'production'), 'raw')]);
      expect([...fake.st.files.keys()]).toEqual([path.join(ROOT, 'production', 'raw', '2026-11-17.public.jsonl')]);
    });

    it('writes a ping event as its line', async () => {
      const r = make();
      await r.start();
      r.event({ kind: 'ping', atMs: DAY1 + 7, connection: 2 } as unknown as RawEvent);
      await r.flush();
      expect(lines(fake.st, file('2026-11-17')).at(-1)).toBe(`{"t":${DAY1 + 7},"k":"ping","c":2}`);
    });
  });

  describe('a failed append that leaves a cut-off line', () => {
    it('starts the retry on a new line, after a write-failed gap for the range', async () => {
      const r = make();
      await r.start();
      r.frame(frame({ atMs: DAY1 + 1, data: 'a' }));
      r.frame(frame({ atMs: DAY1 + 2, data: 'b' }));
      fake.st.partialOnce = 20;
      await r.flush();
      expect(r.stats().writeFailures).toBe(1);
      r.frame(frame({ atMs: DAY1 + 3, data: 'c' }));
      await r.flush();
      const all = lines(fake.st, file('2026-11-17'));
      const bad = all.filter((l) => {
        try {
          JSON.parse(l);
          return false;
        } catch {
          return true;
        }
      });
      expect(bad).toEqual([all[1]]);
      expect(all[1]!.length).toBeLessThan(21);
      const ok = all.filter((l) => !bad.includes(l)).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(ok.map((o) => o.k)).toEqual(['start', 'gap', 'in', 'in', 'in']);
      expect(ok[1]).toEqual({ t: DAY1 + 1, k: 'gap', reason: 'write-failed', to: DAY1 + 2 });
      expect(ok.slice(2).map((o) => o.m)).toEqual(['a', 'b', 'c']);
      // later appends carry no more marks
      r.frame(frame({ atMs: DAY1 + 4, data: 'd' }));
      await r.flush();
      expect(fake.st.appends.at(-1)!.data.startsWith('{')).toBe(true);
      expect(lines(fake.st, file('2026-11-17')).filter((l) => l.includes('write-failed'))).toHaveLength(1);
    });

    it('counts the write-failed gap line among the lines written', async () => {
      const r = make();
      await r.start();
      expect(r.stats().linesWritten).toBe(1);
      fake.st.failAppend = true;
      r.frame(frame({ atMs: DAY1 + 1, data: 'a' }));
      await r.flush();
      fake.st.failAppend = false;
      await r.flush();
      expect(lines(fake.st, file('2026-11-17'))).toHaveLength(3); // the start line, the gap and the frame
      expect(r.stats().linesWritten).toBe(3);
    });

    it('covers the latest time of all the failed batches, not just the last one\'s', async () => {
      const r = make();
      await r.start();
      fake.st.failAppend = true;
      r.frame(frame({ atMs: DAY1 + 10, data: 'a' }));
      await r.flush();
      r.frame(frame({ atMs: DAY1 + 2, data: 'b' })); // a frame's time is its own, so a later batch can end earlier
      await r.flush();
      fake.st.failAppend = false;
      await r.flush();
      const gaps = parsed(fake.st, file('2026-11-17')).filter((o) => o.k === 'gap');
      expect(gaps).toEqual([{ t: DAY1 + 10, k: 'gap', reason: 'write-failed', to: DAY1 + 10 }]);
    });

    it('covers the latest failed batch when appends fail more than once', async () => {
      const r = make();
      await r.start();
      fake.st.failAppend = true;
      r.frame(frame({ atMs: DAY1 + 1, data: 'a' }));
      await r.flush();
      r.frame(frame({ atMs: DAY1 + 2, data: 'b' }));
      await r.flush();
      fake.st.failAppend = false;
      await r.flush();
      const gaps = parsed(fake.st, file('2026-11-17')).filter((o) => o.k === 'gap');
      expect(gaps).toEqual([{ t: DAY1 + 1, k: 'gap', reason: 'write-failed', to: DAY1 + 2 }]);
    });
  });

  describe('the queue bounds', () => {
    const L = (data: string, t = DAY1 + 10): number => `${JSON.stringify({ t, k: 'in', c: 1, m: data })}\n`.length;

    it('drops the oldest past the byte bound, and writes a dropped gap', async () => {
      const r = make({ maxPendingBytes: 3 * L('0123456789') });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 5; i++) r.frame(frame({ atMs: DAY1 + 10 + i, data: `01234567${i}${i}` }));
      expect(r.stats()).toMatchObject({ linesDropped: 2, linesQueued: 3 });
      fake.st.failAppend = false;
      await r.flush();
      const got = parsed(fake.st, file('2026-11-17'));
      expect(got[1]).toEqual({ t: DAY1 + 10, k: 'gap', reason: 'dropped', count: 2 });
      expect(got.slice(2).map((o) => o.m)).toEqual(['0123456722', '0123456733', '0123456744']);
    });

    it('counts the bytes of the lines put back after a failed write toward the byte bound', async () => {
      const r = make({ maxPendingBytes: 3 * L('0123456789') });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 3; i++) r.frame(frame({ atMs: DAY1 + 10 + i, data: `01234567${i}${i}` }));
      expect(r.stats()).toMatchObject({ linesDropped: 0, linesQueued: 3 }); // exactly at the bound
      await r.flush(); // fails: the three are put back
      expect(r.stats()).toMatchObject({ linesDropped: 0, linesQueued: 3 });
      r.frame(frame({ atMs: DAY1 + 13, data: '0123456733' }));
      expect(r.stats()).toMatchObject({ linesDropped: 1, linesQueued: 3 });
    });

    it('keeps a single line bigger than the byte bound', async () => {
      const r = make({ maxPendingBytes: 10 });
      await r.start();
      r.frame(frame({ atMs: DAY1 + 1, data: 'x'.repeat(100) }));
      expect(r.stats()).toMatchObject({ linesDropped: 0, linesQueued: 1 });
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start', 'in']);
    });

    it('writes a big batch in slices, one append each, in order', async () => {
      const r = make({ maxAppendBytes: 2 * L('0') });
      await r.start();
      fake.st.appends.length = 0;
      for (let i = 0; i < 5; i++) r.frame(frame({ atMs: DAY1 + 10 + i, data: String(i) }));
      await r.flush();
      expect(fake.st.appends.map((a) => a.data.split('\n').filter(Boolean).length)).toEqual([2, 2, 1]);
      expect(parsed(fake.st, file('2026-11-17')).slice(1).map((o) => o.m)).toEqual(['0', '1', '2', '3', '4']);
    });

    it('puts the lines of a failed slice and those after it back, and keeps the ones written', async () => {
      const r = make({ maxAppendBytes: 2 * L('0') });
      await r.start();
      for (let i = 0; i < 5; i++) r.frame(frame({ atMs: DAY1 + 10 + i, data: String(i) }));
      const inner = fake.fs.appendFile;
      let calls = 0;
      fake.fs.appendFile = (f, d) => (++calls === 2 ? Promise.reject(new Error('x')) : inner(f, d));
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).slice(1).map((o) => o.m)).toEqual(['0', '1']);
      expect(r.stats().linesQueued).toBe(3);
      fake.fs.appendFile = inner;
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).filter((o) => o.k === 'in').map((o) => o.m)).toEqual(['0', '1', '2', '3', '4']);
    });

    it('dates a combined dropped gap from the oldest dropped line when its write fails while more were dropped', async () => {
      const r = make({ maxPendingLines: 2 });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 4; i++) r.frame(frame({ atMs: DAY1 + 10 + i, data: String(i) })); // drops +10, +11
      const gate = deferred();
      fake.st.gate = gate.promise;
      const p = r.flush(); // the gap and +12, +13 are in flight
      for (let i = 0; i < 3; i++) r.frame(frame({ atMs: DAY1 + 20 + i, data: `n${i}` })); // drops +20
      expect(r.stats().linesDropped).toBe(3);
      gate.resolve();
      await p; // fails: the gap goes back, and +12, +13 are dropped for the room
      fake.st.gate = undefined;
      fake.st.failAppend = false;
      expect(r.stats().linesDropped).toBe(5);
      await r.flush();
      const got = parsed(fake.st, file('2026-11-17'));
      expect(got.filter((o) => o.reason === 'dropped')).toEqual([{ t: DAY1 + 10, k: 'gap', reason: 'dropped', count: 5 }]);
      expect(got.filter((o) => o.k === 'in').map((o) => o.m)).toEqual(['n1', 'n2']);
    });

    it('logs that lines are being dropped once when it begins and once when it ends', async () => {
      const begins = (): number => logs.filter((l) => l === 'raw recorder: dropping lines, the queue is full').length;
      const ends = (): number => logs.filter((l) => l === 'raw recorder: no longer dropping lines').length;
      const r = make({ maxPendingLines: 2 });
      await r.start();
      fake.st.failAppend = true;
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 4; i++) r.frame(frame({ atMs: DAY1 + 10 + round * 10 + i }));
        await r.flush();
      }
      expect(begins()).toBe(1);
      expect(ends()).toBe(0);
      fake.st.failAppend = false;
      await r.flush();
      await r.flush();
      expect(begins()).toBe(1);
      expect(ends()).toBe(1);
      // a second spell logs again
      fake.st.failAppend = true;
      for (let i = 0; i < 4; i++) r.frame(frame({ atMs: DAY1 + 100 + i }));
      expect(begins()).toBe(2);
    });
  });

  describe('a write in flight', () => {
    it('does not end a dropping spell when more lines were dropped while its write was in flight', async () => {
      const begins = (): number => logs.filter((l) => l === 'raw recorder: dropping lines, the queue is full').length;
      const ends = (): number => logs.filter((l) => l === 'raw recorder: no longer dropping lines').length;
      const r = make({ maxPendingLines: 2 });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 4; i++) r.frame(frame({ atMs: DAY1 + 10 + i }));
      expect(begins()).toBe(1);
      fake.st.failAppend = false;
      const gate = deferred();
      fake.st.gate = gate.promise;
      const p = r.flush();
      for (let i = 0; i < 3; i++) r.frame(frame({ atMs: DAY1 + 20 + i })); // one more is dropped meanwhile
      expect(r.stats().linesDropped).toBe(3);
      gate.resolve();
      await p;
      fake.st.gate = undefined;
      expect(ends()).toBe(0);
      await r.flush(); // nothing dropped during this one
      expect(ends()).toBe(1);
      expect(begins()).toBe(1);
    });

    it('never runs two flushes at the same time: the second appends only after the first is done', async () => {
      const r = make();
      await r.start();
      const inner = fake.fs.appendFile;
      let active = 0;
      let most = 0;
      fake.fs.appendFile = async (f, d) => {
        active += 1;
        most = Math.max(most, active);
        try {
          await new Promise((res) => setTimeout(res, 50));
          await inner(f, d);
        } finally {
          active -= 1;
        }
      };
      r.frame(frame({ atMs: DAY1 + 1, data: 'a' }));
      const p1 = r.flush();
      r.frame(frame({ atMs: DAY1 + 2, data: 'b' }));
      const p2 = r.flush();
      expect(active).toBe(1); // the second flush is waiting for the first
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([p1, p2]);
      expect(most).toBe(1);
      expect(parsed(fake.st, file('2026-11-17')).slice(1).map((o) => o.m)).toEqual(['a', 'b']);
    });

    it('does not drop frames that arrive meanwhile, and writes them next', async () => {
      const r = make({ maxPendingLines: 3 });
      await r.start();
      for (let i = 0; i < 3; i++) r.frame(frame({ atMs: DAY1 + 10 + i, data: `a${i}` }));
      const gate = deferred();
      fake.st.gate = gate.promise;
      const p = r.flush();
      for (let i = 0; i < 3; i++) r.frame(frame({ atMs: DAY1 + 20 + i, data: `b${i}` }));
      expect(r.stats()).toMatchObject({ linesDropped: 0, linesQueued: 6 });
      gate.resolve();
      await p;
      fake.st.gate = undefined;
      expect(r.stats()).toMatchObject({ linesDropped: 0, linesQueued: 3 });
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).slice(1).map((o) => o.m)).toEqual(['a0', 'a1', 'a2', 'b0', 'b1', 'b2']);
    });

    it('does not start another flush from the timer while one runs', async () => {
      const r = make({ flushMs: 100 });
      await r.start();
      r.frame(frame({ atMs: DAY1 + 1 }));
      const gate = deferred();
      fake.st.gate = gate.promise;
      fake.st.appendCalls = 0;
      await vi.advanceTimersByTimeAsync(100);
      expect(fake.st.appendCalls).toBe(1);
      r.frame(frame({ atMs: DAY1 + 2 }));
      await vi.advanceTimersByTimeAsync(500);
      expect(fake.st.appendCalls).toBe(1);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(fake.st.appendCalls).toBe(2);
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start', 'in', 'in']);
      await r.stop();
    });

    it('stop during a failing flush resolves, keeps what could not be written, and stops the timer', async () => {
      const r = make({ flushMs: 100 });
      await r.start();
      fake.st.failAppend = true;
      r.frame(frame({ atMs: DAY1 + 1 }));
      const gate = deferred();
      fake.st.gate = gate.promise;
      const f = r.flush();
      const s = r.stop();
      gate.resolve();
      await Promise.all([f, s]);
      expect(r.stats().linesQueued).toBe(2); // the frame, and the stop line
      expect(r.stats().writeFailures).toBeGreaterThanOrEqual(2);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('start and stop in odd orders', () => {
    it('a second start writes no second start line and leaves one timer', async () => {
      const r = make();
      await Promise.all([r.start(), r.start()]);
      await r.start();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start']);
      expect(vi.getTimerCount()).toBe(1);
      await r.stop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stop before start has finished waits for it, loses no frame, and leaves no timer', async () => {
      const gate = deferred();
      fake.st.mkdirGate = gate.promise;
      const r = make();
      const s = r.start();
      r.frame(frame({ atMs: DAY1 + 1, data: 'early' }));
      const p = r.stop();
      r.frame(frame({ atMs: DAY1 + 2, data: 'late' })); // after stop: ignored
      gate.resolve();
      await Promise.all([s, p]);
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start', 'in', 'stop']);
      expect(parsed(fake.st, file('2026-11-17'))[1]!.m).toBe('early');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stop before start was called writes nothing, and a start after it does nothing', async () => {
      const r = make();
      await r.stop();
      await r.start();
      expect(fake.st.files.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, 1e20, -1e20, undefined])('a clock that gives %s never makes start reject', async (bad) => {
      const r = make({ now: () => bad as number });
      await expect(r.start()).resolves.toBeUndefined();
      await r.stop();
      const all = [...fake.st.files.values()].join('');
      const got = all.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { t: number; k: string });
      expect(got.map((o) => o.k)).toEqual(['start', 'stop']);
      for (const o of got) expect(Number.isFinite(o.t)).toBe(true);
    });

    it('a frame with a time that is not a time is recorded with the clock\'s time', async () => {
      const r = make();
      await r.start();
      clock = DAY1 + 500;
      for (const atMs of [Number.NaN, Number.POSITIVE_INFINITY, -5, 1e20]) r.frame(frame({ atMs, data: String(atMs) }));
      await r.flush();
      expect(r.stats().linesDropped).toBe(0);
      expect([...fake.st.files.keys()]).toEqual([file('2026-11-17')]);
      expect(parsed(fake.st, file('2026-11-17')).slice(1).map((o) => [o.t, o.m])).toEqual([
        [DAY1 + 500, 'NaN'],
        [DAY1 + 500, 'Infinity'],
        [DAY1 + 500, '-5'],
        [DAY1 + 500, '100000000000000000000'],
      ]);
    });

    it('a clock that throws never makes start reject', async () => {
      const r = make({
        now: () => {
          throw new Error('clock');
        },
      });
      await expect(r.start()).resolves.toBeUndefined();
      await r.stop();
      expect(r.stats().linesWritten).toBe(2);
    });
  });

  describe('unclean-stop edges', () => {
    it('writes the gap with no from when the folder can\'t be listed', async () => {
      fake.st.failReaddir = true;
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17'))).toEqual([
        { t: DAY1, k: 'gap', reason: 'unclean-stop' },
        { t: DAY1, k: 'start', env: 'production', stream: 'public' },
      ]);
      expect(r.stats().writeFailures).toBe(1);
    });

    it('writes the gap with no from when the newest file can\'t be read', async () => {
      fake = fakeFs({ [file('2026-11-16')]: `{"t":5,"k":"in","c":1,"m":"x"}\n` });
      fake.st.failTail = true;
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17'))[0]).toEqual({ t: DAY1, k: 'gap', reason: 'unclean-stop' });
    });

    it('falls back to the next newest file when the newest is empty', async () => {
      fake = fakeFs({ [file('2026-11-15')]: `{"t":1,"k":"start","env":"production","stream":"public"}\n{"t":42,"k":"in","c":1,"m":"x"}\n`, [file('2026-11-16')]: '' });
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17'))[0]).toEqual({ t: DAY1, k: 'gap', reason: 'unclean-stop', from: 42 });
    });

    it('writes no gap when every file is empty', async () => {
      fake = fakeFs({ [file('2026-11-16')]: '' });
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start']);
    });

    it('ignores a file whose name has more than the date, the stream and the extension', async () => {
      fake = fakeFs({
        [file('2026-11-15')]: `{"t":1,"k":"in","c":1,"m":"x"}\n{"t":2,"k":"stop"}\n`,
        [path.join(RAW, '2026-11-16x.public.jsonl')]: `{"t":50,"k":"in","c":1,"m":"not ours"}\n`,
      });
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start']);
    });

    it('does not trust the first piece of a truncated tail, even when it happens to be a whole line', async () => {
      const head = '{"t":2,"k":"in","c":1,"m":"';
      const whole = `${head}${'x'.repeat(64 * 1024 - head.length - 3)}"}\n`; // exactly the tail's size
      expect(whole.length).toBe(64 * 1024);
      fake = fakeFs({ [file('2026-11-16')]: `{"t":1,"k":"start","env":"production","stream":"public"}\n${whole}` });
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17'))[0]).toEqual({ t: DAY1, k: 'gap', reason: 'unclean-stop' });
    });

    it('takes a stop line followed by a cut-off piece for an unclean end, from the stop line\'s time', async () => {
      fake = fakeFs({ [file('2026-11-17')]: `{"t":1,"k":"in","c":1,"m":"x"}\n{"t":2,"k":"stop"}\n{"t":3,"k":"in","c":1,"m":"cu` });
      const r = make();
      await r.start();
      const got = lines(fake.st, file('2026-11-17'));
      expect(got).toHaveLength(5); // the three old lines, the gap and the start line
      expect(JSON.parse(got[3]!)).toEqual({ t: DAY1, k: 'gap', reason: 'unclean-stop', from: 2 });
    });

    it('skips a damaged whole line and takes `from` from the whole line before it', async () => {
      fake = fakeFs({ [file('2026-11-16')]: `{"t":5,"k":"in","c":1,"m":"x"}\nthis is not json\n` });
      const r = make();
      await r.start();
      expect(r.stats().writeFailures).toBe(0);
      expect(parsed(fake.st, file('2026-11-17'))).toEqual([
        { t: DAY1, k: 'gap', reason: 'unclean-stop', from: 5 },
        { t: DAY1, k: 'start', env: 'production', stream: 'public' },
      ]);
    });

    it('leaves `from` out when the last line is longer than the tail read', async () => {
      fake = fakeFs({ [file('2026-11-16')]: `{"t":1,"k":"start","env":"production","stream":"public"}\n{"t":2,"k":"in","c":1,"m":"${'x'.repeat(70_000)}"}\n` });
      const r = make();
      await r.start();
      expect(parsed(fake.st, file('2026-11-17'))[0]).toEqual({ t: DAY1, k: 'gap', reason: 'unclean-stop' });
    });
  });

  describe('seven days kept, rolling (decision 21)', () => {
    const DAY = 86_400_000;
    const old = (day: string, stream = 'public', text = '{"t":1,"k":"stop"}\n'): [string, string] => [file(day, stream), text];
    /** Lets the clean-up that `start` or a tick began run to its end. */
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };

    it("at the start, deletes this stream's day files more than 7 days before today, oldest first, and touches nothing else", async () => {
      // today is 2026-11-17: 2026-11-10 is 7 days before and stays; 2026-11-09 and older go
      fake = fakeFs(Object.fromEntries([
        old('2026-11-16'), old('2026-11-10'), old('2026-11-09'), old('2026-11-01'),
        old('2026-11-01', 'private'), [path.join(RAW, '2026-11-01.main.jsonl'), 'x\n'], [path.join(RAW, 'notes.txt'), 'x\n'],
        [path.join(RAW, '2026-02-30.public.jsonl'), 'x\n'], [path.join(RAW, '2026-11-01.public.jsonl.bak'), 'x\n'],
      ]));
      const r = make();
      await r.start();
      await settle();
      expect(fake.st.unlinked).toEqual([file('2026-11-01'), file('2026-11-09')]);
      expect([...fake.st.files.keys()].sort()).toEqual([
        path.join(RAW, '2026-02-30.public.jsonl'), path.join(RAW, '2026-11-01.main.jsonl'), file('2026-11-01', 'private'),
        path.join(RAW, '2026-11-01.public.jsonl.bak'), file('2026-11-10'), file('2026-11-16'), file('2026-11-17'), path.join(RAW, 'notes.txt'),
      ].sort());
      expect(logs).toContain('raw recorder: 2 public day file(s) older than 7 days deleted');
      await r.stop();
    });

    it("the private stream's recorder deletes only private day files", async () => {
      fake = fakeFs(Object.fromEntries([old('2026-11-01'), old('2026-11-01', 'private'), old('2026-11-16', 'private')]));
      const r = make({ stream: 'private' });
      await r.start();
      await settle();
      expect(fake.st.unlinked).toEqual([file('2026-11-01', 'private')]);
      await r.stop();
    });

    it('when the UTC day changes, the next tick deletes the file that has just aged past the seven days', async () => {
      fake = fakeFs(Object.fromEntries([old('2026-11-10'), old('2026-11-11')]));
      const r = make({ flushMs: 1000 });
      await r.start();
      await settle();
      expect(fake.st.unlinked).toEqual([]);
      clock = DAY2; // 2026-11-18 00:00:01
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
      expect(fake.st.unlinked).toEqual([file('2026-11-10')]);
      await vi.advanceTimersByTimeAsync(5000); // the same day: no other clean-up
      expect(fake.st.unlinked).toEqual([file('2026-11-10')]);
      await r.stop();
    });

    it('keeps the files from before this start while none is within 8 days of the clock, says so once, and still rolls its own', async () => {
      fake = fakeFs(Object.fromEntries([old('2026-11-08'), old('2026-10-01')])); // 9 and 47 days before 2026-11-17
      const r = make({ flushMs: 1000 });
      await r.start();
      await settle();
      expect(fake.st.unlinked).toEqual([]);
      for (let d = 1; d <= 8; d++) {
        clock = DAY1 + d * DAY; // a week and a day later, the start's own file (2026-11-17) is more than 7 days old
        await vi.advanceTimersByTimeAsync(1000);
        await settle();
      }
      expect(fake.st.unlinked).toEqual([file('2026-11-17')]); // this run's own, by the same clock; the two from before the start stay
      expect(fake.st.files.has(file('2026-11-08'))).toBe(true);
      expect(fake.st.files.has(file('2026-10-01'))).toBe(true);
      expect(logs.filter((l) => l === 'raw recorder: public day files from before this start kept: none is within 8 days of the clock')).toHaveLength(1);
      await r.stop();
    });

    it('a file from 8 days before vouches for the clock: the older ones go', async () => {
      fake = fakeFs(Object.fromEntries([old('2026-11-09'), old('2026-10-01')])); // 8 and 47 days before
      const r = make();
      await r.start();
      await settle();
      expect(fake.st.unlinked).toEqual([file('2026-10-01'), file('2026-11-09')]);
      expect(logs.some((l) => l.includes('from before this start kept'))).toBe(false);
      await r.stop();
    });

    it('its lines fit the log of 120 characters', () => {
      expect('raw recorder: private day files from before this start kept: none is within 8 days of the clock'.length).toBeLessThanOrEqual(120);
      expect('raw recorder: an old private day file could not be deleted; trying again in an hour'.length).toBeLessThanOrEqual(120);
    });

    it('a delete that fails is said once and tried again an hour later, not at every tick', async () => {
      fake = fakeFs(Object.fromEntries([old('2026-11-16'), old('2026-11-01')]));
      fake.st.failUnlink = true;
      const r = make({ flushMs: 1000 });
      await r.start();
      await settle();
      const failed = () => logs.filter((l) => l === 'raw recorder: an old public day file could not be deleted; trying again in an hour').length;
      expect(failed()).toBe(1);
      clock += 30 * 60_000;
      await vi.advanceTimersByTimeAsync(5000);
      await settle();
      expect(failed()).toBe(1);
      expect(fake.st.files.has(file('2026-11-01'))).toBe(true);
      fake.st.failUnlink = false;
      clock += 31 * 60_000; // past the hour
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
      expect(fake.st.unlinked).toEqual([file('2026-11-01')]);
      expect(failed()).toBe(1);
      await r.stop();
    });

    it('keeps another number of days when told to', async () => {
      fake = fakeFs(Object.fromEntries([old('2026-11-14'), old('2026-11-13')]));
      const r = make({ keepDays: 3 });
      await r.start();
      await settle();
      expect(fake.st.unlinked).toEqual([file('2026-11-13')]);
      await r.stop();
    });
  });

  describe('never throwing', () => {
    it('frame, event and the timer never surface a throwing fs or clock', async () => {
      const boom = (): never => {
        throw new Error('boom');
      };
      const bad: RawFs = { mkdir: boom, appendFile: boom, readdir: boom, readTail: boom, unlink: boom };
      const r = new RawRecorder({ root: ROOT, environment: 'production', stream: 'public', now: () => clock, fs: bad, log: boom, flushMs: 10 });
      await expect(r.start()).resolves.toBeUndefined();
      expect(() => {
        r.frame(frame());
        r.frame(frame({ atMs: Number.NaN }));
        r.frame({ atMs: DAY1, connection: 1, direction: 'in', data: undefined as unknown as string, binary: false });
        r.event({ kind: 'open', atMs: DAY1, connection: 1 });
        r.event({ kind: 'open', atMs: Number.POSITIVE_INFINITY, connection: 1 });
        r.event(undefined as unknown as RawEvent);
      }).not.toThrow();
      await vi.advanceTimersByTimeAsync(100);
      await expect(r.flush()).resolves.toBeUndefined();
      expect(r.stats().writeFailures).toBeGreaterThan(0);
      await expect(r.stop()).resolves.toBeUndefined();
    });

    it('a frame that cannot be read does not throw into the caller, and is counted as lost', async () => {
      const r = make();
      await r.start();
      expect(() => r.frame(undefined as unknown as RawFrame)).not.toThrow();
      expect(r.stats().linesDropped).toBe(1);
      r.frame(frame({ atMs: DAY1 + 1 }));
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start', 'in']);
    });

    it('a log that throws changes nothing: lines are still kept, counted and dropped as without it', async () => {
      const r = make({
        maxPendingLines: 2,
        log: () => {
          throw new Error('log down');
        },
      });
      await r.start();
      fake.st.failAppend = true;
      r.frame(frame({ atMs: DAY1 + 1, data: 'a' }));
      await r.flush();
      expect(r.stats()).toMatchObject({ linesQueued: 1, linesDropped: 0, writeFailures: 1 });
      for (const [i, data] of ['b', 'c', 'd'].entries()) r.frame(frame({ atMs: DAY1 + 2 + i, data }));
      expect(r.stats()).toMatchObject({ linesQueued: 2, linesDropped: 2 });
      fake.st.failAppend = false;
      await r.flush();
      expect(parsed(fake.st, file('2026-11-17')).filter((o) => o.k === 'in').map((o) => o.m)).toEqual(['c', 'd']);
    });

    it('a rejecting fs in the timer is counted, not unhandled', async () => {
      const r = make({ flushMs: 10 });
      await r.start();
      fake.st.failAppend = true;
      r.frame(frame());
      const failures = r.stats().writeFailures;
      await vi.advanceTimersByTimeAsync(100);
      expect(r.stats().writeFailures).toBeGreaterThan(failures);
      expect(r.stats().linesQueued).toBe(1);
      fake.st.failAppend = false;
      await r.stop();
    });

    it('refuses an unknown environment or stream when constructed', () => {
      expect(() => make({ environment: 'prod' as never })).toThrow('unknown environment');
      expect(() => make({ environment: 'demo' as never })).toThrow('unknown environment');
      expect(() => make({ environment: undefined as never })).toThrow('unknown environment');
      expect(() => make({ stream: 'both' as never })).toThrow('unknown stream');
    });
  });

  describe('rest lines', () => {
    const restLine = (over: Partial<RestLine> = {}): RestLine => ({
      atMs: DAY1 + 1,
      method: 'POST',
      path: '/trade-api/v2/portfolio/orders',
      req: '{"ticker":"KXT","count":1}',
      status: 201,
      m: '{"order":{"order_id":"abc"}}',
      ms: 42,
      ...over,
    });
    // `rest` is only taken by the private stream's recorder; `t` is the answer's time, `atMs + ms`.
    const mk = (over: Partial<RawRecorderOptions> = {}): RawRecorder => make({ stream: 'private', ...over });
    const pf = (day: string): string => file(day, 'private');

    it('writes a line with each field, and none extra, its t the answer\'s time (atMs + ms)', async () => {
      const r = mk();
      await r.start();
      r.rest({ ...restLine({ err: 'aborted' }), headers: { 'KALSHI-ACCESS-KEY': 'SECRET' }, extra: 1 } as RestLine);
      await r.flush();
      expect(lines(fake.st, pf('2026-11-17'))[1]).toBe(
        `{"t":${DAY1 + 1 + 42},"k":"rest","method":"POST","path":"/trade-api/v2/portfolio/orders","status":201,"ms":42,"req":"{\\"ticker\\":\\"KXT\\",\\"count\\":1}","m":"{\\"order\\":{\\"order_id\\":\\"abc\\"}}","err":"aborted"}`,
      );
    });

    it('leaves out req, m and err when absent', async () => {
      const r = mk();
      await r.start();
      r.rest({ atMs: DAY1 + 2, method: 'GET', path: '/trade-api/v2/portfolio/positions?limit=1', status: 0, ms: 7, err: 'network' });
      r.rest({ atMs: DAY1 + 3, method: 'DELETE', path: '/trade-api/v2/portfolio/orders/x', status: 200, ms: 3 });
      r.rest({ ...restLine({ atMs: DAY1 + 4 }), req: undefined, m: undefined, err: undefined });
      await r.flush();
      expect(lines(fake.st, pf('2026-11-17')).slice(1)).toEqual([
        `{"t":${DAY1 + 9},"k":"rest","method":"GET","path":"/trade-api/v2/portfolio/positions?limit=1","status":0,"ms":7,"err":"network"}`,
        `{"t":${DAY1 + 6},"k":"rest","method":"DELETE","path":"/trade-api/v2/portfolio/orders/x","status":200,"ms":3}`,
        `{"t":${DAY1 + 46},"k":"rest","method":"POST","path":"/trade-api/v2/portfolio/orders","status":201,"ms":42}`,
      ]);
    });

    it('is written in order with frames and events, its t (the answer\'s time) agreeing with the file\'s order', async () => {
      const r = mk();
      await r.start();
      // A request sent at +1 (50 ms) is still out when a frame arrives at +20; its answer, at +51, is queued after the frame.
      r.frame(frame({ atMs: DAY1 + 20 }));
      r.rest(restLine({ atMs: DAY1 + 1, ms: 50 }));
      r.event({ kind: 'open', atMs: DAY1 + 60, connection: 1 });
      // A quick request sent at +70 (5 ms) answered at +75, before the frame at +80.
      r.rest(restLine({ atMs: DAY1 + 70, ms: 5 }));
      r.frame(frame({ atMs: DAY1 + 80 }));
      await r.flush();
      const got = parsed(fake.st, pf('2026-11-17'));
      expect(got.map((o) => o.k)).toEqual(['start', 'in', 'rest', 'open', 'rest', 'in']);
      expect(got.slice(1).map((o) => o.t)).toEqual([DAY1 + 20, DAY1 + 51, DAY1 + 60, DAY1 + 75, DAY1 + 80]);
      const ts = got.slice(1).map((o) => o.t as number);
      expect(ts).toEqual([...ts].sort((a, b) => a - b)); // t and the file's order agree
      expect(got[2]!.ms).toBe(50); // the send time is t - ms
      expect(fake.st.appends.length).toBeLessThanOrEqual(2); // the start's flush and this one: one append per file
    });

    it('goes to the file of the UTC day of its t (the answer\'s time)', async () => {
      const r = mk();
      await r.start();
      r.rest(restLine({ atMs: Date.UTC(2026, 10, 17, 23, 59, 59, 900), ms: 50 })); // answered at 23:59:59.950
      r.rest(restLine({ atMs: Date.UTC(2026, 10, 17, 23, 59, 59, 990), ms: 20 })); // sent on the 17th, answered at 00:00:00.010 on the 18th
      await r.flush();
      expect(parsed(fake.st, pf('2026-11-17')).map((o) => o.k)).toEqual(['start', 'rest']);
      expect(parsed(fake.st, pf('2026-11-18')).map((o) => [o.k, o.t])).toEqual([['rest', Date.UTC(2026, 10, 18, 0, 0, 0, 10)]]);
    });

    it('writes nothing on the public stream and counts the line as dropped', async () => {
      const r = make({ stream: 'public' });
      await r.start();
      expect(() => r.rest(restLine())).not.toThrow();
      r.rest(restLine({ atMs: DAY1 + 2 }));
      await r.flush();
      expect(r.stats()).toMatchObject({ linesDropped: 2, linesQueued: 0 });
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start']);
      expect(fake.st.files.has(pf('2026-11-17'))).toBe(false);
    });

    it('counts toward the written lines and the queue bounds like the others', async () => {
      const r = mk({ maxPendingLines: 2 });
      await r.start();
      fake.st.failAppend = true;
      r.rest(restLine({ atMs: DAY1 + 1, m: 'a' }));
      await r.flush();
      expect(r.stats()).toMatchObject({ linesQueued: 1, writeFailures: 1 });
      for (const [i, m] of ['b', 'c', 'd'].entries()) r.rest(restLine({ atMs: DAY1 + 2 + i, m }));
      expect(r.stats()).toMatchObject({ linesQueued: 2, linesDropped: 2 });
      fake.st.failAppend = false;
      await r.flush();
      expect(parsed(fake.st, pf('2026-11-17')).filter((o) => o.k === 'rest').map((o) => o.m)).toEqual(['c', 'd']);
    });

    it('drops a malformed line, counted, nothing thrown, and goes on', async () => {
      const r = mk();
      await r.start();
      const bad: unknown[] = [
        restLine({ atMs: '1' as never }),
        restLine({ method: 'PATCH' as never }),
        restLine({ method: undefined as never }),
        restLine({ path: 5 as never }),
        restLine({ status: '200' as never }),
        restLine({ status: Number.NaN }),
        restLine({ ms: '3' as never }),
        restLine({ ms: Number.POSITIVE_INFINITY }),
        restLine({ req: 5 as never }),
        restLine({ req: null as never }),
        restLine({ m: {} as never }),
        restLine({ err: 'boom' as never }),
        restLine({ err: null as never }),
        undefined,
        null,
        'x',
      ];
      for (const b of bad) expect(() => r.rest(b as RestLine)).not.toThrow();
      expect(r.stats().linesDropped).toBe(bad.length);
      r.rest(restLine());
      await r.flush();
      expect(parsed(fake.st, pf('2026-11-17')).map((o) => o.k)).toEqual(['start', 'rest']);
    });

    it('is ignored after stop', async () => {
      const r = mk();
      await r.start();
      await r.stop();
      r.rest(restLine());
      r.rest(undefined as unknown as RestLine);
      await r.flush();
      expect(r.stats()).toMatchObject({ linesQueued: 0, linesDropped: 0 });
      expect(parsed(fake.st, pf('2026-11-17')).map((o) => o.k)).toEqual(['start', 'stop']);
    });

    it('puts no line content in any log', async () => {
      const r = mk({ maxPendingLines: 2 });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 5; i++) r.rest(restLine({ atMs: DAY1 + i, path: `/SECRETPATH${i}`, req: `SECRETREQ${i}`, m: `SECRETBODY${i}` }));
      r.rest(restLine({ status: 'SECRETSTATUS' as never, m: 'SECRETBODY' }));
      await r.flush();
      fake.st.failAppend = false;
      await r.flush();
      await r.stop();
      expect(logs.length).toBeGreaterThan(0);
      for (const l of logs) {
        expect(l).not.toContain('SECRET');
        expect(l).not.toContain('trade-api');
      }
    });
  });

  // The window's subscription messages (KaDesk's decision 66): a `page` line, the private stream only.
  describe('page lines', () => {
    const MSG = '{"type":"live-subscribe","id":3,"ticker":"KXT-1","periodMinutes":60,"book":true}';
    const mk = (over: Partial<RawRecorderOptions> = {}): RawRecorder => make({ stream: 'private', ...over });
    const pf = (day: string): string => file(day, 'private');

    it("writes `{ t, k: 'page', m }`, t the clock's time when the line is queued, m the text unchanged, and no other field", async () => {
      const r = mk();
      await r.start();
      clock = DAY1 + 5;
      r.page(MSG);
      await r.flush();
      expect(lines(fake.st, pf('2026-11-17'))[1]).toBe(`{"t":${DAY1 + 5},"k":"page","m":${JSON.stringify(MSG)}}`);
    });

    it('is written in order with frames and events, to the file of the UTC day of its t', async () => {
      const r = mk();
      await r.start();
      clock = DAY1 + 1;
      r.page('{"type":"event-subscribe","id":1}');
      r.frame(frame({ atMs: DAY1 + 2 }));
      clock = DAY1 + 3;
      r.page('{"type":"event-unsubscribe","id":1}');
      await r.flush();
      expect(parsed(fake.st, pf('2026-11-17')).map((o) => [o.k, o.t])).toEqual([['start', DAY1], ['page', DAY1 + 1], ['in', DAY1 + 2], ['page', DAY1 + 3]]);
      clock = Date.UTC(2026, 10, 18, 0, 0, 0, 5);
      r.page('{"type":"account-subscribe","id":2}');
      await r.flush();
      expect(parsed(fake.st, pf('2026-11-18')).map((o) => [o.k, o.t])).toEqual([['page', Date.UTC(2026, 10, 18, 0, 0, 0, 5)]]);
    });

    it('writes nothing on the public stream and counts the line as dropped', async () => {
      const r = make({ stream: 'public' });
      await r.start();
      expect(() => r.page(MSG)).not.toThrow();
      await r.flush();
      expect(r.stats()).toMatchObject({ linesDropped: 1, linesQueued: 0 });
      expect(parsed(fake.st, file('2026-11-17')).map((o) => o.k)).toEqual(['start']);
      expect(fake.st.files.has(pf('2026-11-17'))).toBe(false);
    });

    it('drops a text that is not a string, counted, and writes nothing after the stop', async () => {
      const r = mk();
      await r.start();
      r.page(42 as never);
      expect(r.stats().linesDropped).toBe(1);
      await r.stop();
      r.page(MSG);
      await r.flush();
      expect(parsed(fake.st, pf('2026-11-17')).map((o) => o.k)).toEqual(['start', 'stop']);
    });

    it('is queued, kept through a failed write, and counted toward the bound like the others', async () => {
      const r = mk({ maxPendingLines: 2 });
      await r.start();
      fake.st.failAppend = true;
      r.page('{"type":"live-subscribe","id":1}');
      await r.flush();
      expect(r.stats()).toMatchObject({ linesQueued: 1, writeFailures: 1 });
      r.page('{"type":"live-subscribe","id":2}');
      r.page('{"type":"live-subscribe","id":3}'); // past the bound: the oldest is dropped
      expect(r.stats().linesDropped).toBe(1);
      fake.st.failAppend = false;
      await r.flush();
      expect(parsed(fake.st, pf('2026-11-17')).filter((o) => o.k === 'page').map((o) => o.m)).toEqual(['{"type":"live-subscribe","id":2}', '{"type":"live-subscribe","id":3}']);
    });

    it('puts no message text in a log', async () => {
      const r = mk({ maxPendingLines: 1 });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 4; i++) r.page(`SECRETMESSAGE${i}`);
      await r.flush();
      fake.st.failAppend = false;
      await r.flush();
      await r.stop();
      expect(logs.length).toBeGreaterThan(0);
      for (const l of logs) expect(l).not.toContain('SECRET');
    });
  });

  describe('logs', () => {
    it('hold counts and fixed phrases only, never a frame\'s contents or a path', async () => {
      const secret = 'SECRET-FRAME-CONTENT-KXBTC';
      const r = make({ maxPendingLines: 2, root: path.join('data', 'SECRETDIR') });
      await r.start();
      fake.st.failAppend = true;
      for (let i = 0; i < 5; i++) r.frame(frame({ data: `${secret}${i}` }));
      await r.flush();
      fake.st.failAppend = false;
      await r.flush();
      await r.stop();
      expect(logs.length).toBeGreaterThan(0);
      for (const l of logs) {
        expect(l).not.toContain('SECRET');
        expect(l).not.toContain('KXBTC');
        expect(l).not.toContain('jsonl');
        expect(l).not.toContain('disk full');
      }
    });
  });
});

describe('RawRecorder on a real disk', () => {
  const tmp = useTempDir('improvedbroccoli-raw-');

  it('writes, marks an unclean end, and reads the tail with the default file system', async () => {
    vi.useRealTimers();
    const t0 = Date.UTC(2026, 10, 17, 1, 0, 0);
    const r = new RawRecorder({ root: tmp.dir, environment: 'production', stream: 'public', now: () => t0, fs: nodeRawFs });
    await r.start();
    r.frame(frame({ atMs: t0 + 1, data: 'é😀' }));
    await r.flush(); // no stop: a crash
    const r2 = new RawRecorder({ root: tmp.dir, environment: 'production', stream: 'public', now: () => t0 + 5000, fs: nodeRawFs });
    await r2.start();
    await r2.stop();
    const { readFile } = await import('node:fs/promises');
    const got = (await readFile(path.join(tmp.dir, 'production', 'raw', '2026-11-17.public.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(got.map((o) => o.k)).toEqual(['start', 'in', 'gap', 'start', 'stop']);
    expect(got[1]!.m).toBe('é😀');
    expect(got[2]).toEqual({ t: t0 + 5000, k: 'gap', reason: 'unclean-stop', from: t0 + 1 });
    await r.stop();
  });
});
