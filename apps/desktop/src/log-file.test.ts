// The log file (log-file.ts): the CMTrace format, the bias, the severity words, the escaping, the day roll, the retention, a failing write, the bounded quit flush,
// the simulated run, and the console calls that reach it. Fake file system throughout, one real temporary folder at the end.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SEVERITY_WORDS, biasOf, createLogFile, improvedbroccoliLogDir, safeMessage, severityOf, teeConsole, type LogFile, type LogFs } from './log-file';

const DIR = path.join('C:', 'logs');
const T0 = new Date(2026, 10, 23, 9, 5, 7, 42).getTime(); // local time
const entry = (message: string, o: { component?: string; type?: number; time?: string; date?: string; pid?: number } = {}): string =>
  `<![LOG[${message}]LOG]!><time="${o.time ?? '09:05:07.042+300'}" date="${o.date ?? '11-23-2026'}" component="${o.component ?? 'main'}" context="" type="${o.type ?? 1}" thread="${o.pid ?? 4242}" file="">\r\n`;

/** A file system in memory; `failAppend` and `gate` shape the appends. */
function fakeFs(names: string[] = []) {
  const files = new Map<string, string>();
  const state = { failAppend: false, gate: undefined as Promise<void> | undefined, removed: [] as string[], readdirs: 0, calls: 0, never: false, order: [] as string[], appending: false, overlap: false };
  const fs: LogFs = {
    mkdir: async () => {
      state.calls++;
    },
    appendFile: async (file, data) => {
      state.calls++;
      state.order.push('append');
      if (state.never) return new Promise<void>(() => undefined);
      state.appending = true;
      try {
        if (state.gate) await state.gate;
        if (state.failAppend) throw new Error('disk full');
        files.set(file, (files.get(file) ?? '') + data);
      } finally {
        state.appending = false;
      }
    },
    readdir: async () => {
      state.readdirs++;
      state.order.push('readdir');
      if (state.appending) state.overlap = true;
      return names;
    },
    unlink: async (file) => {
      state.removed.push(path.basename(file));
    },
  };
  return { fs, files, state };
}

const make = (fs: LogFs, o: { now?: () => number; offset?: number; log?: (l: string) => void; maxQueuedLines?: number; keepDays?: number } = {}): LogFile =>
  createLogFile({ dir: DIR, synthetic: false, fs, now: o.now ?? (() => T0), pid: 4242, timezoneOffset: () => o.offset ?? 300, ...o });
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('the format', () => {
  it('writes CMTrace lines with CRLF, the component from the prefix (left out of the message) and the pid as the thread', async () => {
    const { fs, files } = fakeFs();
    const log = make(fs);
    log.write('[main] core ready');
    log.write('[core] live feed live: connected');
    log.write('no prefix at all');
    log.write('   ');
    await log.flush();
    expect(files.get(path.join(DIR, 'improvedbroccoli-2026-11-23.log'))).toBe(entry('core ready') + entry('live feed live: connected', { component: 'core' }) + entry('no prefix at all'));
  });

  it('writes the bias as a sign and the minutes: +300 for US Eastern standard time, a minus for a zone east of UTC', async () => {
    expect(biasOf(300)).toBe('+300');
    expect(biasOf(-60)).toBe('-60');
    expect(biasOf(0)).toBe('+0');
    const east = fakeFs();
    const log = make(east.fs, { offset: -60 });
    log.write('[main] x');
    await log.flush();
    expect([...east.files.values()][0]).toBe(entry('x', { time: '09:05:07.042-60' }));
  });

  it('types an entry by its words: errors 3, warnings 2, else 1 (whole words, any case)', () => {
    for (const word of SEVERITY_WORDS.error) expect(severityOf(`it ${word.toUpperCase()} here`), word).toBe(3);
    for (const word of SEVERITY_WORDS.warning) expect(severityOf(`it ${word} here`), word).toBe(2);
    for (const m of ['it failed', 'we could not', 'An ERROR came', 'file unreadable', 'file damaged', 'the core crashed', 'window unresponsive', 'giving up on it']) expect(severityOf(m), m).toBe(3);
    for (const m of ['refused', 'Refusing to start', 'a stale read', 'a gap', 'missed one', 'trying again', 'will retry', 'catalog PROBLEM', 'it Did Not start']) expect(severityOf(m), m).toBe(2);
    for (const m of ['core ready', 'errors are counted', 'gaps', 'retrying', 'unfailed', 'core could notify', 'did nothing', 'problems', 'crashes']) expect(severityOf(m), m).toBe(1);
    expect(severityOf('refused after it failed')).toBe(3);
  });

  it("types the kill switch's lines (decision 43) by the same words: a press and its steps are information, a retry a warning, a failure an error", () => {
    expect(SEVERITY_WORDS.warning).not.toContain('latched'); // nothing logs the latch any more
    // main's kill switch (kill-switch.ts) and the core's answers to it (core-control.ts), as main writes them
    for (const m of [
      'kill switch pressed (tray)',
      'kill switch pressed (an order group tripped)',
      'kill switch pressed (a trip found at start)',
      'kill switch: every order group is triggered',
      "kill switch: the core found none of improvedbroccoli's orders resting",
      'kill switch: done; 2 order group(s) reset; trading goes on',
      'kill switch: stopping; cancelling the resting orders',
      "kill switch: nothing of improvedbroccoli's rests; main resets the order groups",
      'kill switch: the press is over; orders go again',
    ]) expect(severityOf(m), m).toBe(1);
    expect(severityOf('kill switch: order group triggers: 1 confirmed, 1 to retry')).toBe(2);
    expect(severityOf('kill switch: order group resets: 0 confirmed, 2 to retry')).toBe(2);
    expect(severityOf('kill switch: a trigger round failed; trying again')).toBe(3);
    expect(severityOf('kill switch: the next round could not be armed')).toBe(3);
  });

  it('makes a message safe: newlines become spaces and the closing marker loses its ">"', () => {
    expect(safeMessage('a\r\nb\nc\rd')).toBe('a b c d');
    expect(safeMessage('x]LOG]!>y')).toBe('x]LOG]!y');
    expect(safeMessage(']LOG]]LOG]!>!>')).not.toContain(']LOG]!>');
  });
});

describe('where it writes', () => {
  it('writes nothing in a simulated run or with no folder, and touches no file', async () => {
    const { fs, state } = fakeFs();
    for (const o of [{ dir: DIR, synthetic: true }, { dir: undefined, synthetic: false }, { dir: '', synthetic: false }]) {
      const log = createLogFile({ ...o, fs, now: () => T0 });
      expect(log.enabled).toBe(false);
      log.write('[main] x');
      await log.flush();
    }
    await tick();
    expect(state.calls + state.readdirs).toBe(0);
  });

  it('puts the folder under LOCALAPPDATA, and none without it', () => {
    expect(improvedbroccoliLogDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' })).toBe(path.join('C:\\Users\\x\\AppData\\Local', 'improvedbroccoli', 'logs'));
    expect(improvedbroccoliLogDir({})).toBeUndefined();
    expect(improvedbroccoliLogDir({ LOCALAPPDATA: '' })).toBeUndefined();
  });

  it('opens the next local day\u2019s file at a day change, and looks for old files again', async () => {
    const { fs, files, state } = fakeFs();
    let t = T0;
    const log = make(fs, { now: () => t });
    log.write('[main] before midnight');
    t = new Date(2026, 10, 24, 0, 0, 1, 5).getTime();
    log.write('[main] after midnight');
    await log.flush();
    expect(files.get(path.join(DIR, 'improvedbroccoli-2026-11-23.log'))).toBe(entry('before midnight'));
    expect(files.get(path.join(DIR, 'improvedbroccoli-2026-11-24.log'))).toBe(entry('after midnight', { time: '00:00:01.005+300', date: '11-24-2026' }));
    expect(state.readdirs).toBe(2);
  });
});

describe('retention', () => {
  it('deletes only exact-pattern files dated more than 30 days back, leaving everything else alone', async () => {
    const names = [
      'improvedbroccoli-2026-10-23.log', // 31 days old: goes
      'improvedbroccoli-2020-01-01.log', // goes
      'improvedbroccoli-2026-10-24.log', // 30 days old: stays
      'improvedbroccoli-2026-11-23.log', // today
      'improvedbroccoli-2026-11-30.log', // a later date
      'improvedbroccoli-2026-13-40.log', // not a date
      'improvedbroccoli-2020-01-01.log.bak',
      'ximprovedbroccoli-2020-01-01.log',
      'improvedbroccoli-2020-01-01.LOG',
      'notes.txt',
    ];
    const { fs, state } = fakeFs(names);
    make(fs, { keepDays: 30 });
    await tick();
    expect(state.removed.sort()).toEqual(['improvedbroccoli-2020-01-01.log', 'improvedbroccoli-2026-10-23.log']);
  });

  it('runs through the same pump as the appends: before the first append, never while one is pending', async () => {
    const { fs, state } = fakeFs(['improvedbroccoli-2020-01-01.log']);
    let t = T0;
    let release: () => void = () => undefined;
    state.gate = new Promise<void>((r) => (release = r));
    const log = make(fs, { now: () => t });
    log.write('[main] one');
    await tick();
    t = new Date(2026, 10, 24, 0, 0, 1).getTime();
    log.write('[main] after midnight'); // the append of 'one' is still pending: the day's retention waits for it
    await tick();
    expect(state.order).toEqual(['readdir', 'append']);
    release();
    await log.flush();
    expect(state.order).toEqual(['readdir', 'append', 'readdir', 'append']);
    expect(state.overlap).toBe(false);
  });
});

describe('never in the way', () => {
  it('drops a line whose write failed, counts it, says so once on the terminal, and writes the count when writing works again', async () => {
    const { fs, files, state } = fakeFs();
    const said = vi.fn();
    const log = make(fs, { log: said });
    state.failAppend = true;
    expect(() => {
      log.write('[main] a');
      log.write('[main] b');
    }).not.toThrow();
    await log.flush();
    log.write('[main] c');
    await log.flush();
    expect(said).toHaveBeenCalledTimes(1);
    expect(said.mock.calls[0]![0]).toMatch(/could not be written/);
    state.failAppend = false;
    log.write('[main] d');
    await log.flush();
    expect([...files.values()][0]).toBe(entry('log file: 3 lines dropped') + entry('d'));
    expect(said).toHaveBeenCalledTimes(1);
  });

  it('drops lines that find the queue full, and counts them', async () => {
    const { fs, files, state } = fakeFs();
    let release: () => void = () => undefined;
    state.gate = new Promise<void>((r) => (release = r));
    const log = make(fs, { maxQueuedLines: 2, log: () => undefined });
    for (const n of ['1', '2', '3', '4', '5']) log.write(`[main] ${n}`);
    release();
    await log.flush();
    log.write('[main] 6');
    await log.flush();
    expect([...files.values()][0]).toBe(entry('1') + entry('2') + entry('log file: 3 lines dropped') + entry('6'));
  });

  it('flushes at a quit for at most the time given (a window), even when the file system never answers, and for 1000 ms by default', async () => {
    const { fs, state } = fakeFs();
    state.never = true;
    const log = make(fs);
    log.write('[main] exiting');
    const began = performance.now();
    await log.flush(60);
    const took = performance.now() - began;
    expect(took).toBeGreaterThanOrEqual(50);
    expect(took).toBeLessThan(500);
    await make(fakeFs().fs).flush(60); // nothing queued: at once

    vi.useFakeTimers();
    try {
      let done = false;
      const pending = log.flush().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await pending;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes the dropped-lines notice after the lines that came before the drop, stamped with the first drop\u2019s time', async () => {
    const { fs, files } = fakeFs();
    let t = T0;
    const log = make(fs, { now: () => t, maxQueuedLines: 2, log: () => undefined });
    log.write('[main] 1');
    log.write('[main] 2');
    t = T0 + 5000;
    log.write('[main] 3'); // dropped, at 09:05:12
    t = T0 + 9000;
    log.write('[main] 4'); // dropped
    await log.flush();
    t = T0 + 20000;
    log.write('[main] 5');
    await log.flush();
    expect([...files.values()][0]).toBe(entry('1') + entry('2') + entry('log file: 2 lines dropped', { time: '09:05:12.042+300' }) + entry('5', { time: '09:05:27.042+300' }));
  });
});

describe('the console calls that reach it', () => {
  const stub = () => {
    const lines: Array<[string, string | undefined]> = [];
    const file: LogFile = { enabled: true, write: (l, c) => void lines.push([l, c]), flush: () => Promise.resolve() };
    return { lines, file };
  };
  const consoleOf = () => ({ log: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() });

  it('tees log, error, warn and info: the terminal gets the same arguments, the file the line the console prints', () => {
    const { lines, file } = stub();
    const target = consoleOf();
    const originals = { ...target };
    teeConsole(target, file);
    target.log('[main] core %s', 'ready', 5);
    target.error('[core] boom');
    target.warn('careful');
    target.info('[main] fyi');
    expect(originals.log).toHaveBeenCalledWith('[main] core %s', 'ready', 5);
    expect(originals.error).toHaveBeenCalledWith('[core] boom');
    expect(originals.warn).toHaveBeenCalledWith('careful');
    expect(originals.info).toHaveBeenCalledWith('[main] fyi');
    expect(lines).toEqual([['[main] core ready 5', undefined], ['[core] boom', undefined], ['careful', undefined], ['[main] fyi', undefined]]);
  });

  it('still reaches the file when the terminal write throws', () => {
    const { lines, file } = stub();
    const target = { ...consoleOf(), log: vi.fn((..._a: unknown[]) => { throw new Error('EPIPE'); }) };
    teeConsole(target, file);
    expect(() => target.log('[main] x')).toThrow('EPIPE');
    expect(lines).toEqual([['[main] x', undefined]]);
  });

  it('a log call terminates with a failing file system and a full queue, and the terminal copy is always printed', async () => {
    const { fs, state } = fakeFs();
    state.failAppend = true;
    const printed: string[] = [];
    const target = { ...consoleOf(), log: (...a: unknown[]) => void printed.push(String(a[0])) };
    const file = make(fs, { maxQueuedLines: 3, log: (l) => target.log(`[main] ${l}`) });
    teeConsole(target, file);
    for (let i = 0; i < 50; i++) target.log(`[main] line ${i}`);
    await file.flush();
    for (let i = 50; i < 60; i++) target.log(`[main] line ${i}`);
    await file.flush();
    expect(printed.filter((l) => l.startsWith('[main] line '))).toHaveLength(60);
    expect(printed.filter((l) => l.includes('could not be written'))).toHaveLength(1);
  });
});

describe('the real file system (a temporary folder)', () => {
  it('makes the folder and appends CRLF lines to the day\u2019s file', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'improvedbroccoli-log-'));
    try {
      const dir = path.join(root, 'improvedbroccoli', 'logs');
      const log = createLogFile({ dir, synthetic: false, now: () => T0, pid: 4242, timezoneOffset: () => 300 });
      log.write('[main] one');
      log.write('[core] two');
      await log.flush();
      expect(readFileSync(path.join(dir, 'improvedbroccoli-2026-11-23.log'), 'utf8')).toBe(entry('one') + entry('two', { component: 'core' }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
