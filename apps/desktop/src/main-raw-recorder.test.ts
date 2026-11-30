import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '@improvedbroccoli/kalshi-keys';
import { createMainRawRecorder, type MainRawFs, type MainRawRecorderOptions } from './main-raw-recorder';

type Init = Parameters<FetchLike>[1];
const URL_OF = 'https://external-api.kalshi.com/trade-api/v2/portfolio/order_groups/og-1/trigger?x=1';
const PATH_OF = '/trade-api/v2/portfolio/order_groups/og-1/trigger?x=1';
const ANSWER = '{"account":"SYNTHETIC-ANSWER-TEXT"}';
const T0 = Date.UTC(2026, 10, 22, 10, 0, 0);

const init = (over: Partial<Init> = {}): Init => ({
  method: 'PUT',
  headers: { 'KALSHI-ACCESS-KEY': 'SECRET-KEY-ID', 'KALSHI-ACCESS-SIGNATURE': 'SECRET-SIGNATURE', 'Content-Type': 'application/json' },
  body: '{}',
  redirect: 'error',
  ...over,
});

/** A fetch that answers with `text` and `status`. */
const answering =
  (text: string, status = 200): FetchLike =>
  async () => ({ status, ok: status >= 200 && status < 300, text: async () => text });

/** A fake file system that keeps what is appended, per file, in order. */
function fakeFs() {
  const files = new Map<string, string>();
  const events: string[] = [];
  const fs: MainRawFs = {
    mkdir: async () => undefined,
    appendFile: async (file, data) => {
      events.push(`append ${path.basename(file)}`);
      files.set(file, (files.get(file) ?? '') + data);
    },
  };
  const lines = (name: string): Record<string, unknown>[] => {
    const file = [...files.keys()].find((f) => path.basename(f) === name);
    return file === undefined ? [] : files.get(file)!.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
  };
  return { fs, files, events, lines };
}

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
/** Lets queued writes finish (they are never awaited by the call, so a test waits for them). */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
};

/** The answer's text, or 'LATE' when it hasn't come within half a second (a write the caller waited on would be that late). */
const textWithin = async (res: { text(): Promise<string> }): Promise<string> => Promise.race([res.text(), tick(500).then(() => 'LATE')]);

function make(over: Partial<MainRawRecorderOptions> = {}) {
  const f = fakeFs();
  let clock = T0;
  const logs: string[] = [];
  const rec = createMainRawRecorder({
    dataRoot: path.join('C:', 'synthetic-data'),
    environment: 'production',
    synthetic: false,
    now: () => clock,
    fs: f.fs,
    log: (l) => logs.push(l),
    writeTimeoutMs: 30,
    stopWaitMs: 30,
    ...over,
  });
  return { rec, f, logs, setClock: (t: number) => (clock = t) };
}

describe('the lines main writes', () => {
  it('a start line, a rest line per call and a stop line, in the format of the core raw files', async () => {
    const { rec, f } = make();
    const wrapped = rec.wrapFetch(answering(ANSWER));
    const res = await wrapped(URL_OF, init());
    expect(await res.text()).toBe(ANSWER);
    await settle();
    await rec.stop();
    const lines = f.lines('2026-11-22.main.jsonl');
    expect(lines).toEqual([
      { t: T0, k: 'start', env: 'production', stream: 'main' },
      { t: T0, k: 'rest', method: 'PUT', path: PATH_OF, status: 200, ms: 0, req: '{}', m: ANSWER },
      { t: T0, k: 'stop' },
    ]);
    expect(Object.keys(lines[0]!)).toEqual(['t', 'k', 'env', 'stream']);
    expect(Object.keys(lines[1]!)).toEqual(['t', 'k', 'method', 'path', 'status', 'ms', 'req', 'm']);
  });

  it('writes only one start line however many calls are made, and one stop line however often stop is called', async () => {
    const { rec, f } = make();
    const wrapped = rec.wrapFetch(answering('{}'));
    for (let i = 0; i < 3; i++) await (await wrapped(URL_OF, init())).text();
    await settle();
    await rec.stop();
    await rec.stop();
    const kinds = f.lines('2026-11-22.main.jsonl').map((l) => l.k);
    expect(kinds).toEqual(['start', 'rest', 'rest', 'rest', 'stop']);
  });

  it('puts a clock that ticks between the send and the answer into ms, and the answer time in t', async () => {
    const { rec, f, setClock } = make();
    const wrapped = rec.wrapFetch(async () => {
      setClock(T0 + 250);
      return { status: 200, ok: true, text: async () => '{}' };
    });
    await (await wrapped(URL_OF, init())).text();
    await settle();
    const rest = f.lines('2026-11-22.main.jsonl').find((l) => l.k === 'rest')!;
    expect(rest.ms).toBe(250);
    expect(rest.t).toBe(T0 + 250);
    expect(f.lines('2026-11-22.main.jsonl')[0]).toEqual({ t: T0, k: 'start', env: 'production', stream: 'main' });
  });

  it('records a call that failed with status 0 and a fixed word, and throws the same error again', async () => {
    const { rec, f, logs } = make();
    const boom = new Error('SECRET-ERROR-TEXT');
    const wrapped = rec.wrapFetch(async () => {
      throw boom;
    });
    await expect(wrapped(URL_OF, init())).rejects.toBe(boom);
    await settle();
    const rest = f.lines('2026-11-22.main.jsonl').find((l) => l.k === 'rest')!;
    expect(rest).toEqual({ t: T0, k: 'rest', method: 'PUT', path: PATH_OF, status: 0, ms: 0, req: '{}', err: 'network' });
    expect(JSON.stringify([...f.files.values()])).not.toContain('SECRET-ERROR-TEXT');
    expect(logs.join('\n')).not.toContain('SECRET-ERROR-TEXT');
  });

  it('records an abort as aborted: by the error name, or by the call signal having aborted', async () => {
    const { rec, f } = make();
    const named = rec.wrapFetch(async () => {
      throw Object.assign(new Error('x'), { name: 'TimeoutError' });
    });
    await expect(named(URL_OF, init())).rejects.toThrow();
    const controller = new AbortController();
    const bySignal = rec.wrapFetch(async () => {
      controller.abort();
      throw new Error('the request was aborted');
    });
    await expect(bySignal(URL_OF, init({ signal: controller.signal }))).rejects.toThrow();
    await settle();
    const abortName = rec.wrapFetch(async () => {
      throw Object.assign(new Error('x'), { name: 'AbortError' });
    });
    await expect(abortName(URL_OF, init())).rejects.toThrow();
    const byCause = rec.wrapFetch(async () => {
      throw Object.assign(new Error('x'), { cause: Object.assign(new Error('y'), { name: 'AbortError' }) });
    });
    await expect(byCause(URL_OF, init())).rejects.toThrow();
    await settle();
    const errs = f.lines('2026-11-22.main.jsonl').filter((l) => l.k === 'rest').map((l) => l.err);
    expect(errs).toEqual(['aborted', 'aborted', 'aborted', 'aborted']);
  });

  it("records a refused status with Kalshi's text exactly as received", async () => {
    const { rec, f } = make();
    const text = '{"error":{"code":"order_group_not_found"}} ';
    expect(await (await rec.wrapFetch(answering(text, 404))(URL_OF, init())).text()).toBe(text);
    await settle();
    const rest = f.lines('2026-11-22.main.jsonl').find((l) => l.k === 'rest')!;
    expect(rest.status).toBe(404);
    expect(rest.m).toBe(text);
  });

  it('records an answer whose text could not be read with its status and no text, and the reading still fails for the caller', async () => {
    const { rec, f } = make();
    const broken = new Error('unreadable');
    const wrapped = rec.wrapFetch(async () => ({ status: 200, ok: true, text: async () => Promise.reject(broken) }));
    const res = await wrapped(URL_OF, init());
    await expect(res.text()).rejects.toBe(broken);
    await settle();
    const rest = f.lines('2026-11-22.main.jsonl').find((l) => l.k === 'rest')!;
    expect(rest.status).toBe(200);
    expect('m' in rest).toBe(false);
    expect('err' in rest).toBe(false);
  });

  it('records a redirect with its status and no text (the call never reads one)', async () => {
    const { rec, f } = make();
    const read = vi.fn(async () => 'never read');
    const res = await rec.wrapFetch(async () => ({ status: 307, ok: false, text: read }))(URL_OF, init());
    expect(res.status).toBe(307);
    await settle();
    const rest = f.lines('2026-11-22.main.jsonl').find((l) => l.k === 'rest')!;
    expect(rest.status).toBe(307);
    expect('m' in rest).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('leaves out req when the call has no string body, and records a reset like a trigger', async () => {
    const { rec, f } = make();
    const url = 'https://external-api.kalshi.com/trade-api/v2/portfolio/order_groups/og-1/reset';
    await (await rec.wrapFetch(answering('{}'))(url, init({ body: undefined }))).text();
    await settle();
    const rest = f.lines('2026-11-22.main.jsonl').find((l) => l.k === 'rest')!;
    expect(rest.path).toBe('/trade-api/v2/portfolio/order_groups/og-1/reset');
    expect('req' in rest).toBe(false);
  });

  it('never records a request header, nor anything of the address but its path and query', async () => {
    const { rec, f } = make();
    await (await rec.wrapFetch(answering(ANSWER))(URL_OF, init())).text();
    await settle();
    await rec.stop();
    const all = [...f.files.values()].join('');
    for (const secret of ['SECRET-KEY-ID', 'SECRET-SIGNATURE', 'KALSHI-ACCESS', 'external-api', 'https://', 'headers']) expect(all).not.toContain(secret);
  });
});

describe('the file name', () => {
  it('is the UTC day of the line, so a call answered after midnight goes to the next day while its start stays in the first', async () => {
    const { rec, f, setClock } = make();
    const eve = Date.UTC(2026, 10, 21, 23, 59, 59, 900);
    setClock(eve);
    const wrapped = rec.wrapFetch(async () => {
      setClock(eve + 300); // answered at 00:00:00.200 on the 22nd
      return { status: 200, ok: true, text: async () => '{}' };
    });
    await (await wrapped(URL_OF, init())).text();
    await settle();
    expect(f.lines('2026-11-21.main.jsonl').map((l) => l.k)).toEqual(['start']);
    expect(f.lines('2026-11-22.main.jsonl').map((l) => l.k)).toEqual(['rest']);
    expect([...f.files.keys()].every((p) => p.endsWith('.main.jsonl'))).toBe(true);
  });

  it("is in the environment's raw folder under the data folder, and the stream is main", async () => {
    const { rec, f } = make({ environment: 'production' });
    await (await rec.wrapFetch(answering('{}'))(URL_OF, init())).text();
    await settle();
    const file = [...f.files.keys()][0]!;
    expect(file).toBe(path.join('C:', 'synthetic-data', 'production', 'raw', '2026-11-22.main.jsonl'));
    expect(f.lines('2026-11-22.main.jsonl')[0]).toMatchObject({ env: 'production', stream: 'main' });
  });
});

describe('an environment other than production', () => {
  it('writes nothing, whatever the data folder', async () => {
    const { rec, f } = make({ environment: 'demo' as unknown as 'production' });
    expect(rec.enabled).toBe(false);
    await (await rec.wrapFetch(answering('{}'))(URL_OF, init())).text();
    await rec.stop();
    expect(f.files.size).toBe(0);
  });
});

describe('after the call, never in its way', () => {
  it('writes nothing until the answer has been read, and the answer is the one the fetch gave', async () => {
    const { rec, f } = make();
    let release!: (t: string) => void;
    const slowText = new Promise<string>((r) => (release = r));
    const res = await rec.wrapFetch(async () => ({ status: 200, ok: true, text: () => slowText }))(URL_OF, init());
    await settle();
    expect(f.events).toEqual([]); // the call has not returned its text: nothing is written yet
    const reading = res.text();
    release(ANSWER);
    expect(await reading).toBe(ANSWER);
    await settle();
    expect(f.events.length).toBeGreaterThan(0);
  });

  it('writes nothing for a call that has not returned yet', async () => {
    const { rec, f } = make();
    const never = new Promise<never>(() => undefined);
    void rec.wrapFetch(() => never)(URL_OF, init());
    await settle();
    expect(f.events).toEqual([]);
  });

  it('is not delayed, and not changed, by a write that never resolves', async () => {
    const hang: MainRawFs = { mkdir: async () => undefined, appendFile: () => new Promise<void>(() => undefined) };
    const { rec } = make({ fs: hang, writeTimeoutMs: 60_000 });
    const wrapped = rec.wrapFetch(answering(ANSWER));
    for (let i = 0; i < 3; i++) {
      const res = await wrapped(URL_OF, init());
      expect(res.status).toBe(200);
      expect(await textWithin(res)).toBe(ANSWER);
      await settle();
    }
    const started = Date.now();
    await rec.stop(); // bounded: it gives up on the hung write
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("throws a failed call's error without waiting for a write that never resolves", async () => {
    const hang: MainRawFs = { mkdir: async () => undefined, appendFile: () => new Promise<void>(() => undefined) };
    const { rec } = make({ fs: hang, writeTimeoutMs: 60_000 });
    const boom = new Error('boom');
    const wrapped = rec.wrapFetch(async () => {
      throw boom;
    });
    const outcome = await Promise.race([wrapped(URL_OF, init()).then(() => 'RESOLVED', (e: unknown) => e), tick(500).then(() => 'LATE')]);
    expect(outcome).toBe(boom);
    await rec.stop();
  });

  it('is not delayed, and not changed, by a folder that never gets made', async () => {
    const hang: MainRawFs = { mkdir: () => new Promise<unknown>(() => undefined), appendFile: async () => undefined };
    const { rec } = make({ fs: hang, writeTimeoutMs: 60_000 });
    const res = await rec.wrapFetch(answering(ANSWER))(URL_OF, init());
    expect(await textWithin(res)).toBe(ANSWER);
    await rec.stop();
  });

  it.each([
    ['an append that rejects', { mkdir: async () => undefined, appendFile: async () => Promise.reject(new Error('SECRET-DISK')) }],
    [
      'an append that throws at once',
      {
        mkdir: async () => undefined,
        appendFile: () => {
          throw new Error('SECRET-DISK');
        },
      },
    ],
    ['a folder that cannot be made', { mkdir: async () => Promise.reject(new Error('SECRET-DISK')), appendFile: async () => undefined }],
  ] as [string, MainRawFs][])('is not changed by %s, and the loss is logged once, in a fixed phrase', async (_name, failing) => {
    const { rec, logs } = make({ fs: failing });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const wrapped = rec.wrapFetch(answering(ANSWER));
      for (let i = 0; i < 3; i++) {
        const res = await wrapped(URL_OF, init());
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(ANSWER);
      }
      await settle();
      await rec.stop();
      await settle();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(logs).toEqual(['main raw recorder: a line could not be written and is lost']);
  });

  it('keeps recording after a lost write: the next line is written, after a line break that keeps it apart from a cut-off one', async () => {
    const f = fakeFs();
    let failNext = true;
    const fs: MainRawFs = {
      mkdir: async () => undefined,
      appendFile: async (file, data) => {
        if (failNext) {
          failNext = false;
          throw new Error('disk');
        }
        return f.fs.appendFile(file, data);
      },
    };
    const { rec } = make({ fs });
    const wrapped = rec.wrapFetch(answering('{}'));
    await (await wrapped(URL_OF, init())).text();
    await settle();
    await (await wrapped(URL_OF, init())).text();
    await settle();
    const text = [...f.files.values()].join('');
    // the lost line was the start: it is written first before the next line
    const kinds = text.split('\n').filter((l) => l !== '').map((l) => (JSON.parse(l) as { k: string }).k);
    expect(kinds[0]).toBe('start');
    expect(kinds).toContain('rest');
    expect(text.startsWith('\n')).toBe(true);
  });

  it('gives up on a write that hangs, and writes the lines after it once it has settled (the start written late is not written again)', async () => {
    const f = fakeFs();
    let first = true;
    let land!: () => void;
    const fs: MainRawFs = {
      mkdir: async () => undefined,
      appendFile: (file, data) => {
        if (first) {
          first = false;
          return new Promise<void>((resolve) => {
            land = () => {
              void f.fs.appendFile(file, data).then(resolve);
            };
          });
        }
        return f.fs.appendFile(file, data);
      },
    };
    const { rec } = make({ fs, writeTimeoutMs: 20 });
    const wrapped = rec.wrapFetch(answering('{}'));
    await (await wrapped(URL_OF, init())).text();
    await tick(100);
    land();
    await tick(10);
    await (await wrapped(URL_OF, init())).text();
    await tick(100);
    const kinds = f.lines('2026-11-22.main.jsonl').map((l) => l.k);
    expect(kinds).toEqual(['start', 'gap', 'rest']); // the first rest line was lost while the start's write hung
    expect(f.lines('2026-11-22.main.jsonl')[1]).toEqual({ t: T0, k: 'gap', reason: 'dropped', count: 1 });
  });

  it('calls the file system once while a timed-out write has not settled, however many lines come, and counts them; it writes again once the write has settled, the gap first', async () => {
    const f = fakeFs();
    const appendFile = vi.fn<MainRawFs['appendFile']>();
    let land!: () => void;
    appendFile.mockImplementationOnce(
      (file, data) =>
        new Promise<void>((resolve) => {
          land = () => {
            void f.fs.appendFile(file, data).then(resolve);
          };
        }),
    );
    appendFile.mockImplementation((file, data) => f.fs.appendFile(file, data));
    const { rec } = make({ fs: { mkdir: async () => undefined, appendFile }, writeTimeoutMs: 20 });
    const wrapped = rec.wrapFetch(answering('{}'));
    for (let i = 0; i < 3; i++) {
      await (await wrapped(URL_OF, init())).text();
      await tick(40);
    }
    expect(appendFile).toHaveBeenCalledTimes(1);
    land();
    await tick(10);
    await (await wrapped(URL_OF, init())).text();
    await (await wrapped(URL_OF, init())).text();
    await rec.stop();
    const lines = f.lines('2026-11-22.main.jsonl');
    expect(lines.map((l) => l.k)).toEqual(['start', 'gap', 'rest', 'rest', 'stop']);
    expect(lines[1]).toMatchObject({ reason: 'dropped', count: 3 }); // no second gap: the count was taken off when it was written
    expect(appendFile).toHaveBeenCalledTimes(5);
  });

  it('writes the lines lost to a full queue as a gap before the next line written, and lost lines and written lines add up', async () => {
    const f = fakeFs();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const fs: MainRawFs = { mkdir: async () => undefined, appendFile: async (file, data) => (await gate, f.fs.appendFile(file, data)) };
    const { rec } = make({ fs, writeTimeoutMs: 60_000, maxPendingLines: 5 });
    const wrapped = rec.wrapFetch(answering('{}'));
    for (let i = 0; i < 50; i++) await (await wrapped(URL_OF, init())).text();
    open();
    await rec.stop();
    const lines = f.lines('2026-11-22.main.jsonl');
    const gaps = lines.filter((l) => l.k === 'gap');
    expect(gaps).toHaveLength(1);
    expect(lines.findIndex((l) => l.k === 'gap')).toBe(1); // right after the start
    expect(gaps[0]!.reason).toBe('dropped');
    expect(lines.filter((l) => l.k === 'rest').length + (gaps[0]!.count as number)).toBe(50);
    expect(lines[lines.length - 1]).toMatchObject({ k: 'stop' });
  });

  it('writes a gap for a line whose write failed before the next line, and keeps the count when the gap line itself could not be written', async () => {
    const f = fakeFs();
    let n = 0;
    const fs: MainRawFs = {
      mkdir: async () => undefined,
      appendFile: async (file, data) => {
        n++;
        if (n === 2 || n === 3) throw new Error('disk'); // the first rest line, then the first gap line
        return f.fs.appendFile(file, data);
      },
    };
    const { rec } = make({ fs });
    const wrapped = rec.wrapFetch(answering('{}'));
    for (let i = 0; i < 3; i++) {
      await (await wrapped(URL_OF, init())).text();
      await settle();
    }
    expect(f.lines('2026-11-22.main.jsonl').map((l) => [l.k, l.count])).toEqual([
      ['start', undefined],
      ['rest', undefined],
      ['gap', 1],
      ['rest', undefined],
    ]);
  });

  it('writes the gap before its stop line when lines were lost and nothing came after them', async () => {
    const f = fakeFs();
    let n = 0;
    const fs: MainRawFs = {
      mkdir: async () => undefined,
      appendFile: async (file, data) => {
        n++;
        if (n === 2) throw new Error('disk');
        return f.fs.appendFile(file, data);
      },
    };
    const { rec } = make({ fs });
    await (await rec.wrapFetch(answering('{}'))(URL_OF, init())).text();
    await settle();
    await rec.stop();
    expect(f.lines('2026-11-22.main.jsonl').map((l) => [l.k, l.count])).toEqual([
      ['start', undefined],
      ['gap', 1],
      ['stop', undefined],
    ]);
  });

  it('holds only a bounded number of lines while the disk is stuck', async () => {
    const hang: MainRawFs = { mkdir: async () => undefined, appendFile: () => new Promise<void>(() => undefined) };
    const { rec } = make({ fs: hang, writeTimeoutMs: 60_000, maxPendingLines: 5 });
    const wrapped = rec.wrapFetch(answering('{}'));
    for (let i = 0; i < 50; i++) expect(await textWithin(await wrapped(URL_OF, init()))).toBe('{}');
    // nothing to assert on memory directly: the calls all went through, and stop gives up after its bound
    const started = Date.now();
    await rec.stop();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('is not thrown into by a log that throws, nor by a clock that throws', async () => {
    const { rec } = make({
      fs: { mkdir: async () => Promise.reject(new Error('x')), appendFile: async () => undefined },
      log: () => {
        throw new Error('log broke');
      },
      now: () => {
        throw new Error('clock broke');
      },
    });
    const res = await rec.wrapFetch(answering(ANSWER))(URL_OF, init());
    expect(await res.text()).toBe(ANSWER);
    await settle();
    await rec.stop();
  });
});

describe('stop', () => {
  it('writes no stop line when nothing was written in the run, and no line after stop', async () => {
    const { rec, f } = make();
    await rec.stop();
    await (await rec.wrapFetch(answering('{}'))(URL_OF, init())).text();
    await settle();
    expect(f.events).toEqual([]);
  });

  it('puts its line after the lines still being written', async () => {
    const { rec, f } = make();
    const wrapped = rec.wrapFetch(answering('{}'));
    await (await wrapped(URL_OF, init())).text();
    await rec.stop(); // no settle: the rest line is still queued
    expect(f.lines('2026-11-22.main.jsonl').map((l) => l.k)).toEqual(['start', 'rest', 'stop']);
  });

  it('is never rejected', async () => {
    const { rec } = make({ fs: { mkdir: async () => Promise.reject(new Error('x')), appendFile: async () => Promise.reject(new Error('x')) } });
    await (await rec.wrapFetch(answering('{}'))(URL_OF, init())).text();
    await expect(rec.stop()).resolves.toBeUndefined();
  });
});

describe('when nothing is written', () => {
  it.each([
    ['a simulated run', { synthetic: true }],
    ['no data folder', { dataRoot: undefined }],
    ['an empty data folder', { dataRoot: '' }],
  ] as [string, Partial<MainRawRecorderOptions>][])('in %s: the fetch is handed back as it is and no file call is made', async (_name, over) => {
    const spyFs: MainRawFs = { mkdir: vi.fn(async () => undefined), appendFile: vi.fn(async () => undefined) };
    const { rec } = make({ fs: spyFs, ...over });
    const inner = answering(ANSWER);
    expect(rec.enabled).toBe(false);
    expect(rec.wrapFetch(inner)).toBe(inner);
    await (await rec.wrapFetch(inner)(URL_OF, init())).text();
    await rec.stop();
    await settle();
    expect(spyFs.mkdir).not.toHaveBeenCalled();
    expect(spyFs.appendFile).not.toHaveBeenCalled();
  });
});

describe('the real file system (a temporary folder)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('makes <data>/<environment>/raw/ and appends JSON lines to the day file', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'improvedbroccoli-main-raw-'));
    dirs.push(root);
    const rec = createMainRawRecorder({ dataRoot: root, environment: 'production', synthetic: false, now: () => T0 });
    const wrapped = rec.wrapFetch(answering(ANSWER));
    await (await wrapped(URL_OF, init())).text();
    await (await wrapped(URL_OF, init())).text();
    await rec.stop();
    const dir = path.join(root, 'production', 'raw');
    expect(readdirSync(dir)).toEqual(['2026-11-22.main.jsonl']);
    const text = readFileSync(path.join(dir, '2026-11-22.main.jsonl'), 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(text.split('\n').filter((l) => l !== '').map((l) => (JSON.parse(l) as { k: string }).k)).toEqual(['start', 'rest', 'rest', 'stop']);
  });

  it('appends to a file a previous run left, never rewriting it', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'improvedbroccoli-main-raw-'));
    dirs.push(root);
    for (let run = 0; run < 2; run++) {
      const rec = createMainRawRecorder({ dataRoot: root, environment: 'production', synthetic: false, now: () => T0 + run });
      await (await rec.wrapFetch(answering('{}'))(URL_OF, init())).text();
      await rec.stop();
    }
    const text = readFileSync(path.join(root, 'production', 'raw', '2026-11-22.main.jsonl'), 'utf8');
    expect(text.split('\n').filter((l) => l !== '').map((l) => (JSON.parse(l) as { k: string }).k)).toEqual(['start', 'rest', 'stop', 'start', 'rest', 'stop']);
  });
});

describe("main's wiring (main.ts, read as text)", () => {
  const main = readFileSync(path.join(__dirname, 'main.ts'), 'utf8');

  it('builds the recorder with the data folder, the run environment and its simulated flag', () => {
    expect(main).toMatch(/createMainRawRecorder\(\{\s*dataRoot: dataDir,\s*environment,\s*synthetic,/);
  });

  it("gives the key service the recorder's wrapper, only when it is enabled", () => {
    expect(main).toContain('...(mainRawRecorder?.enabled ? { wrapGroupFetch: mainRawRecorder.wrapFetch } : {}),');
  });

  it("stops the recorder after the core's shutdown answer", () => {
    expect(main).toContain('.finally(() => mainRawRecorder?.stop())');
    expect(main.indexOf('coreShutdownDone = resolve;')).toBeLessThan(main.indexOf('.finally(() => mainRawRecorder?.stop())'));
  });
});
