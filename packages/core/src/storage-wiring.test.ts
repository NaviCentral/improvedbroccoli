import path from 'node:path';
import type { CoreToMain } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { describeStorage, startStorage } from './storage-wiring';
import type { StorageEvent, StorageService, StorageServiceOptions } from './storage/service';

/** A stand-in for the service: it keeps the options it was built with, so a test can play the supervisors' events. */
function harness(over: { beginThrows?: boolean; beginRejects?: boolean; stop?: () => Promise<void>; throwingLog?: boolean; onWriterReady?: () => void; onAllUp?: () => void } = {}) {
  const toMain: CoreToMain[] = [];
  const logs: string[] = [];
  const state = { opts: undefined as StorageServiceOptions | undefined, begins: 0, stops: 0 };
  const makeService = (opts: StorageServiceOptions): StorageService => {
    state.opts = opts;
    return {
      begin: () => {
        state.begins += 1;
        if (over.beginThrows) throw new Error('begin failed');
        if (over.beginRejects) return Promise.reject(new Error('begin rejected'));
        return Promise.resolve();
      },
      stop: () => {
        state.stops += 1;
        return over.stop ? over.stop() : Promise.resolve();
      },
    } as unknown as StorageService;
  };
  const make = (environment: 'production' = 'production') =>
    startStorage({
      dataDir: path.join(path.sep, 'data'),
      environment,
      workerPath: 'storage-worker.cjs',
      log: (l) => {
        if (over.throwingLog) throw new Error('log failed');
        logs.push(l);
      },
      toMain: (m) => toMain.push(m),
      makeService,
      onWriterReady: over.onWriterReady,
      onAllUp: over.onAllUp,
    });
  const emit = (e: StorageEvent): void => state.opts!.onEvent!(e);
  return { make, state, toMain, logs, emit };
}

const E = (e: object): StorageEvent => e as StorageEvent;

describe('starting the storage', () => {
  it("builds the service for production's own folder with that environment and starts the writer", () => {
    const environment = 'production';
    const h = harness();
    const handle = h.make(environment);
    expect(h.state.opts).toMatchObject({
      environment,
      dataDir: path.join(path.sep, 'data', environment),
      workerPath: 'storage-worker.cjs',
    });
    expect(h.state.begins).toBe(1);
    expect(handle.service).toBeDefined();
  });

  it('survives a start that throws or rejects', async () => {
    for (const over of [{ beginThrows: true }, { beginRejects: true }]) {
      const h = harness(over);
      h.make();
      await new Promise((r) => setImmediate(r));
      expect(h.logs).toContain('storage: the start failed');
    }
  });
});

describe('the storage events', () => {
  it('marks a worker down on a restart even without a death before it (the supervisor sends died first today)', () => {
    const h = harness();
    h.make();
    h.emit(E({ type: 'ready', role: 'writer', schemaVersion: 7, restarts: 0 }));
    h.emit(E({ type: 'ready', role: 'reader', schemaVersion: 7, restarts: 0 }));
    h.emit(E({ type: 'restarting', role: 'reader', inMs: 1000 }));
    h.emit(E({ type: 'ready', role: 'writer', schemaVersion: 7, restarts: 0 }));
    expect(h.toMain.map((m) => (m.type === 'storage' ? m.ok : undefined))).toEqual([false, true, false, false]);
  });

  it('reach main as fixed phrases, with ok true only while the writer and the reader are both up', () => {
    const h = harness();
    h.make();
    h.emit(E({ type: 'ready', role: 'writer', schemaVersion: 7, restarts: 0 })); // the reader is not up yet
    h.emit(E({ type: 'ready', role: 'reader', schemaVersion: 7, restarts: 0 }));
    h.emit(E({ type: 'died', role: 'writer', error: 'worker exited: EBUSY' }));
    h.emit(E({ type: 'restarting', role: 'writer', inMs: 1000 }));
    h.emit(E({ type: 'ready', role: 'writer', schemaVersion: 7, restarts: 1 }));
    h.emit(E({ type: 'gave-up', role: 'reader', error: 'nothing useful' }));
    expect(h.toMain).toEqual([
      { type: 'storage', ok: false, detail: 'storage writer ready' },
      { type: 'storage', ok: true, detail: 'storage reader ready' },
      { type: 'storage', ok: false, detail: 'storage writer died: EBUSY' },
      { type: 'storage', ok: false, detail: 'storage writer restarting' },
      { type: 'storage', ok: true, detail: 'storage writer ready' },
      { type: 'storage', ok: false, detail: 'storage reader gave up: unspecified' },
    ]);
    expect(h.logs).toEqual([]); // one copy: main prints each event
  });

  it('keep ok false when the reader gave up and the writer then reports ready', () => {
    const h = harness();
    h.make();
    h.emit(E({ type: 'ready', role: 'writer', schemaVersion: 7, restarts: 0 }));
    h.emit(E({ type: 'gave-up', role: 'reader', error: 'x' }));
    h.emit(E({ type: 'ready', role: 'writer', schemaVersion: 7, restarts: 1 }));
    expect(h.toMain.at(-1)).toEqual({ type: 'storage', ok: false, detail: 'storage writer ready' });
  });

  it('a start that migrated is told in the log only, as numbers, and not to main', () => {
    const h = harness();
    h.make();
    h.emit(E({ type: 'ready', role: 'writer', schemaVersion: 6, restarts: 0, migration: { from: 5, to: 6, backupBytes: 430_000_000, backupMs: 900, migrateMs: 1200 } }));
    expect(h.logs).toEqual(['storage writer: migrated v5 to v6 in 1.2 s; backup 430.0 MB in 0.9 s']);
    expect(h.toMain).toEqual([{ type: 'storage', ok: false, detail: 'storage writer ready' }]);
  });

  it('name a file of the other environment as a wrong environment, without the message text', () => {
    const h = harness();
    h.make();
    const text = 'storage worker failed to start: this market-data file is for demo, not production: each environment keeps its own data folder';
    h.emit(E({ type: 'died', role: 'writer', error: text }));
    h.emit(E({ type: 'gave-up', role: 'writer', error: text }));
    const details = h.toMain.map((m) => (m as { detail: string }).detail);
    expect(details).toEqual(['storage writer died: wrong environment', 'storage writer gave up: wrong environment']);
    for (const t of [...details, ...h.logs]) expect(t).not.toMatch(/market-data|demo|production|keeps/);
  });

  it('never carry a path or the text of an error message, only a listed code', () => {
    const planted = String.raw`C:\Users\someone\AppData\Roaming\improvedbroccoli\production\marketdata.db: SQLITE_BUSY while opening /home/x/secret.key`;
    const h = harness();
    h.make();
    h.emit(E({ type: 'died', role: 'writer', error: planted }));
    h.emit(E({ type: 'gave-up', role: 'writer', error: planted.replace('SQLITE_BUSY', 'FATALSECRETWORD') }));
    h.emit(E({ type: 'died', role: 'reader', error: 'the worker timed out starting' }));
    const details = h.toMain.map((m) => (m as { detail: string }).detail);
    expect(details).toEqual(['storage writer died: SQLITE_BUSY', 'storage writer gave up: unspecified', 'storage reader died: timeout']);
    for (const text of [...details, ...h.logs]) {
      expect(text).not.toMatch(/Users|AppData|marketdata|secret|[\\/]/);
    }
  });

  it('are described the same way by describeStorage, and an unknown kind of event still gets a fixed phrase', () => {
    expect(describeStorage(E({ type: 'restarting', role: 'reader', inMs: 5 }))).toBe('storage reader restarting');
    expect(describeStorage(E({ type: 'mystery', role: 'writer' }))).toBe('storage writer event');
  });

  it('are not broken by a logger that throws', () => {
    const h = harness({ throwingLog: true });
    h.make();
    expect(() => h.emit(E({ type: 'ready', role: 'writer', schemaVersion: 7, restarts: 0 }))).not.toThrow();
    expect(h.toMain).toHaveLength(1);
  });

  it('do not pass a failure of main on to the supervisor', () => {
    const logs: string[] = [];
    let opts: StorageServiceOptions | undefined;
    startStorage({
      dataDir: path.join(path.sep, 'data'),
      environment: 'production',
      workerPath: 'w.cjs',
      log: (l) => logs.push(l),
      toMain: () => {
        throw new Error('port closed');
      },
      makeService: (o) => {
        opts = o;
        return { begin: () => Promise.resolve(), stop: () => Promise.resolve() } as unknown as StorageService;
      },
    });
    expect(() => opts!.onEvent!(E({ type: 'ready', role: 'writer', schemaVersion: 7, restarts: 0 }))).not.toThrow();
    expect(logs).toEqual(['storage: an event could not be reported']);
  });
});

describe('the writer-ready callback', () => {
  const ready = (role: 'writer' | 'reader', restarts = 0) => E({ type: 'ready', role, schemaVersion: 7, restarts });

  it('is called at every ready of the writer, the first start and each restart, and not before it', () => {
    let calls = 0;
    const h = harness({ onWriterReady: () => (calls += 1) });
    h.make();
    expect(calls).toBe(0);
    h.emit(ready('writer'));
    expect(calls).toBe(1);
    h.emit(E({ type: 'died', role: 'writer', error: 'x' }));
    h.emit(E({ type: 'restarting', role: 'writer', inMs: 1000 }));
    expect(calls).toBe(1);
    h.emit(ready('writer', 1));
    expect(calls).toBe(2);
  });

  it('is not called for the reader, nor for a death, a restart or a giving up', () => {
    let calls = 0;
    const h = harness({ onWriterReady: () => (calls += 1) });
    h.make();
    h.emit(ready('reader'));
    h.emit(E({ type: 'died', role: 'writer', error: 'x' }));
    h.emit(E({ type: 'restarting', role: 'writer', inMs: 1 }));
    h.emit(E({ type: 'gave-up', role: 'writer', error: 'x' }));
    expect(calls).toBe(0);
  });

  it('is called after main was told, and a callback that throws breaks nothing and is logged', () => {
    const h = harness({
      onWriterReady: () => {
        throw new Error('C:\\secret\\path failed');
      },
    });
    h.make();
    expect(() => h.emit(ready('writer'))).not.toThrow();
    expect(h.toMain).toEqual([{ type: 'storage', ok: false, detail: 'storage writer ready' }]);
    expect(h.logs).toEqual(['storage: the writer-ready callback failed']);
  });

  it('is still called when the report to main fails', () => {
    let calls = 0;
    let opts: StorageServiceOptions | undefined;
    startStorage({
      dataDir: path.join(path.sep, 'data'),
      environment: 'production',
      workerPath: 'w.cjs',
      log: () => undefined,
      toMain: () => {
        throw new Error('port closed');
      },
      onWriterReady: () => (calls += 1),
      makeService: (o) => {
        opts = o;
        return { begin: () => Promise.resolve(), stop: () => Promise.resolve() } as unknown as StorageService;
      },
    });
    opts!.onEvent!(ready('writer'));
    expect(calls).toBe(1);
  });

  it('is optional', () => {
    const h = harness();
    h.make();
    expect(() => h.emit(ready('writer'))).not.toThrow();
  });
});

describe('the all-up callback', () => {
  const ready = (role: 'writer' | 'reader', restarts = 0) => E({ type: 'ready', role, schemaVersion: 7, restarts });

  it('is not called on the writer ready alone, and is called when the reader is up too', () => {
    let calls = 0;
    const h = harness({ onAllUp: () => (calls += 1) });
    h.make();
    h.emit(ready('writer'));
    expect(calls).toBe(0);
    h.emit(ready('reader'));
    expect(calls).toBe(1);
  });

  it('is not called on the reader ready while the writer is down, nor for a death, a restart or a giving up', () => {
    let calls = 0;
    const h = harness({ onAllUp: () => (calls += 1) });
    h.make();
    h.emit(ready('reader'));
    h.emit(E({ type: 'died', role: 'writer', error: 'x' }));
    h.emit(E({ type: 'restarting', role: 'writer', inMs: 1 }));
    h.emit(E({ type: 'gave-up', role: 'writer', error: 'x' }));
    expect(calls).toBe(0);
  });

  it('is called again when a worker that died comes back up', () => {
    let calls = 0;
    const h = harness({ onAllUp: () => (calls += 1) });
    h.make();
    h.emit(ready('writer'));
    h.emit(ready('reader'));
    expect(calls).toBe(1);
    h.emit(E({ type: 'died', role: 'reader', error: 'x' }));
    h.emit(E({ type: 'restarting', role: 'reader', inMs: 1000 }));
    expect(calls).toBe(1);
    h.emit(ready('reader', 1));
    expect(calls).toBe(2);
    h.emit(E({ type: 'died', role: 'writer', error: 'x' }));
    h.emit(ready('writer', 1)); // the reader is still up
    expect(calls).toBe(3);
  });

  it('a callback that throws breaks nothing, is logged, and does not keep the writer-ready callback or the report to main from running', () => {
    let writerCalls = 0;
    const h = harness({
      onWriterReady: () => (writerCalls += 1),
      onAllUp: () => {
        throw new Error('C:\\secret\\path failed');
      },
    });
    h.make();
    h.emit(ready('reader'));
    expect(() => h.emit(ready('writer'))).not.toThrow();
    expect(writerCalls).toBe(1);
    expect(h.toMain.at(-1)).toEqual({ type: 'storage', ok: true, detail: 'storage writer ready' });
    expect(h.logs).toEqual(['storage: the all-up callback failed']);
  });

  it('is still called when the report to main fails', () => {
    let calls = 0;
    let opts: StorageServiceOptions | undefined;
    startStorage({
      dataDir: path.join(path.sep, 'data'),
      environment: 'production',
      workerPath: 'w.cjs',
      log: () => undefined,
      toMain: () => {
        throw new Error('port closed');
      },
      onAllUp: () => (calls += 1),
      makeService: (o) => {
        opts = o;
        return { begin: () => Promise.resolve(), stop: () => Promise.resolve() } as unknown as StorageService;
      },
    });
    opts!.onEvent!(ready('writer'));
    opts!.onEvent!(ready('reader'));
    expect(calls).toBe(1);
  });
});

describe('stopping the storage', () => {
  it('stops the service, and a second call waits for the first rather than stopping again', async () => {
    const h = harness();
    const handle = h.make();
    await Promise.all([handle.stop(), handle.stop()]);
    expect(h.state.stops).toBe(1);
  });

  it('never rejects, and says so only in the log', async () => {
    const h = harness({ stop: () => Promise.reject(new Error('C:\\secret path failed')) });
    const handle = h.make();
    await expect(handle.stop()).resolves.toBeUndefined();
    expect(h.logs).toEqual(['storage: stopping failed']);
  });

  it('never rejects when the service throws at once or the logger throws', async () => {
    const h = harness({
      stop: () => {
        throw new Error('sync failure');
      },
      throwingLog: true,
    });
    await expect(h.make().stop()).resolves.toBeUndefined();
  });
});
