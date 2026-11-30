/**
 * StorageClient's worker lifecycle, run against REAL worker threads. The scripts
 * below are tiny stand-ins for the bundled worker (the real one needs a build).
 */
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { MessageChannel, type Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { DATA_DIR_PLACEHOLDER, describeMigration, fatalHello, HOME_DIR_PLACEHOLDER, readyHello, redactDataDir, serveStore, StorageClient } from './rpc';
import { MARKETDATA_MIGRATIONS, MarketDataStore } from './store';
import { useTempDir } from '../test-support/temp-dir';

const tmp = useTempDir('improvedbroccoli-worker-');

async function script(name: string, body: string): Promise<string> {
  const file = tmp.file(`${name}.cjs`);
  await writeFile(file, `const { parentPort } = require('node:worker_threads');\n${body}`);
  return file;
}

/** A well-behaved worker: ready, answers schemaVersion, can be told to crash, confirms shutdown. */
const GOOD = `
parentPort.postMessage({ type: 'ready', schemaVersion: 7 });
parentPort.on('message', (m) => {
  if (m.type === 'shutdown') return parentPort.postMessage({ type: 'closed' });
  if (m.method === 'getMeta') process.exit(3); // dies with a request in flight
  if (m.method === 'schemaVersion') parentPort.postMessage({ id: m.id, ok: true, result: 7 });
});`;

describe('StorageClient.start', () => {
  it('resolves once the worker says it is ready, and then serves calls', async () => {
    const { client, schemaVersion } = await StorageClient.start(await script('good', GOOD), tmp.dir, 'production');
    expect(schemaVersion).toBe(7);
    expect(await client.api.schemaVersion()).toBe(7);
    await client.close();
  });

  it('rejects with the worker’s own message when it reports a fatal error', async () => {
    const file = await script('fatal', `parentPort.postMessage({ type: 'fatal', error: 'disk is full' });`);
    await expect(StorageClient.start(file, tmp.dir, 'production')).rejects.toThrow(/failed to start: disk is full/);
  });

  it('rejects when the worker never answers', async () => {
    const file = await script('silent', `setInterval(() => {}, 1000);`);
    await expect(StorageClient.start(file, tmp.dir, 'production', { timeoutMs: 100 })).rejects.toThrow(/did not start in time/);
  });

  it('rejects when the worker throws while loading', async () => {
    const file = await script('throws', `throw new Error('boom at load');`);
    await expect(StorageClient.start(file, tmp.dir, 'production')).rejects.toThrow(/boom at load/);
  });

  it('redacts the data folder and the home folder from a worker that crashes while loading', async () => {
    const data = tmp.file('data');
    const file = await script(
      'crashes-with-paths',
      "throw new Error('cannot open ' + require('node:worker_threads').workerData.dataDir + '\\\\marketdata.db from ' + require('node:os').homedir());",
    );
    const err = await StorageClient.start(file, data, 'production').then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain(DATA_DIR_PLACEHOLDER);
    expect(err!.message.toLowerCase()).not.toContain(data.toLowerCase());
    expect(err!.message.toLowerCase()).not.toContain(homedir().toLowerCase());
  });

  it('redacts the paths from a worker that crashes after it was ready, too', async () => {
    const data = tmp.file('data');
    const file = await script(
      'crashes-late',
      `parentPort.postMessage({ type: 'ready', schemaVersion: 7 });
setTimeout(() => { throw new Error('lost ' + require('node:worker_threads').workerData.dataDir); }, 50);`,
    );
    const deaths: Error[] = [];
    const { client } = await StorageClient.start(file, data, 'production', { onDeath: (e) => deaths.push(e) });
    await vi.waitFor(() => expect(deaths).toHaveLength(1));
    expect(deaths[0]!.message).toContain(DATA_DIR_PLACEHOLDER);
    expect(deaths[0]!.message.toLowerCase()).not.toContain(data.toLowerCase());
    await client.close();
  });

  it('rejects when the worker exits before it is ready', async () => {
    const file = await script('exits', `process.exit(2);`);
    await expect(StorageClient.start(file, tmp.dir, 'production')).rejects.toThrow(/exited/);
  });

  it("passes on what the worker's start migrated, and drops a report that is not well formed", async () => {
    const hello = (migration: string) =>
      `parentPort.postMessage({ type: 'ready', schemaVersion: 6, migration: ${migration} });
parentPort.on('message', (m) => { if (m.type === 'shutdown') parentPort.postMessage({ type: 'closed' }); });`;
    const migrated = await StorageClient.start(await script('migrated', hello('{ from: 5, to: 6, backupBytes: 430123456, backupMs: 912, migrateMs: 1234 }')), tmp.dir, 'production');
    expect(migrated.migration).toEqual({ from: 5, to: 6, backupBytes: 430_123_456, backupMs: 912, migrateMs: 1234 });
    await migrated.client.close();
    const odd = await StorageClient.start(await script('odd', hello("{ from: 5, to: 6, backupBytes: -1, backupMs: 'slow', migrateMs: 1.5 }")), tmp.dir, 'production');
    expect(odd.migration).toEqual({ from: 5, to: 6 }); // the numbers that make no sense are left out
    await odd.client.close();
    const bad = await StorageClient.start(await script('bad', hello("{ from: 'v5' }")), tmp.dir, 'production');
    expect(bad.migration).toBeUndefined();
    await bad.client.close();
    // The backup's path names the data folder: it is never passed on, whatever the worker sends.
    const path5 = await StorageClient.start(await script('path', hello("{ from: 5, to: 6, backup: 'C:\\\\x' }")), tmp.dir, 'production'); // (the worker's source reads 'C:\\x')
    expect(path5.migration).toEqual({ from: 5, to: 6 });
    expect('backup' in path5.migration!).toBe(false);
    await path5.client.close();
    const none = await StorageClient.start(await script('none', GOOD), tmp.dir, 'production');
    expect('migration' in none).toBe(false);
    await none.client.close();
  });
});

describe('describeMigration (the log line)', () => {
  it('names both versions, and gives the backup in MB and seconds', () => {
    const line = describeMigration({ from: 5, to: 6, backupBytes: 430_123_456, backupMs: 912, migrateMs: 1234 });
    for (const part of ['v5', 'v6', '430.1 MB', '0.9 s', 'in 1.2 s;']) expect(line).toContain(part);
    expect(describeMigration({ from: 5, to: 6, backupMs: 3570 })).toContain('3.6 s'); // a size that could not be read
    expect(describeMigration({ from: 0, to: 6 })).not.toMatch(/backup|MB/); // a new file: nothing to back up
  });
});

describe('the ready hello (what the worker tells the core once its store is open)', () => {
  it('carries the schema version, and what the start migrated with no path, from a migrated store', async () => {
    const store = await MarketDataStore.open(tmp.dir, 'production', MARKETDATA_MIGRATIONS.slice(0, 5)); // a file made at v5
    store.close();
    const migrated = await MarketDataStore.open(tmp.dir, 'production');
    try {
      expect(migrated.migration.backup).toBeDefined(); // the store knows the path...
      const hello = readyHello(migrated);
      expect(hello).toEqual({
        type: 'ready',
        schemaVersion: MARKETDATA_MIGRATIONS.length,
        migration: { from: 5, to: MARKETDATA_MIGRATIONS.length, backupBytes: migrated.migration.backupBytes, backupMs: migrated.migration.backupMs, migrateMs: migrated.migration.migrateMs },
      });
      expect(JSON.stringify(hello)).not.toContain(tmp.dir); // ...the hello does not
      expect('backup' in (hello as { migration: object }).migration).toBe(false);
    } finally {
      migrated.close();
    }
    const again = await MarketDataStore.open(tmp.dir, 'production'); // nothing left to migrate
    try {
      expect(readyHello(again)).toEqual({ type: 'ready', schemaVersion: MARKETDATA_MIGRATIONS.length });
    } finally {
      again.close();
    }
  });
});

describe("a failed start's error text", () => {
  const folder = 'C:\\Users\\someone\\AppData\\Roaming\\improvedbroccoli';
  it('has the data folder replaced, however the path is spelled', () => {
    const text = [
      `unable to open database file: ${folder}\\marketdata.db`,
      `at ${folder.replaceAll('\\', '/')}/marketdata.db-wal`,
      `JSON: ${folder.replaceAll('\\', '\\\\')}\\\\marketdata.db`,
      `lower: ${folder.toLowerCase()}\\x`,
    ].join('\n');
    const out = redactDataDir(text, folder);
    expect(out).not.toMatch(/someone|AppData/i);
    expect(out.split(DATA_DIR_PLACEHOLDER)).toHaveLength(5); // four of them
    expect(out).toContain(`${DATA_DIR_PLACEHOLDER}\\marketdata.db`); // what else the message said is kept
    expect(redactDataDir('no path here', folder)).toBe('no path here');
    expect(redactDataDir('a (b) [c] path', 'a (b) [c]')).toBe(`${DATA_DIR_PLACEHOLDER} path`); // regex characters in a path mean themselves
  });

  it('has the normalized and the resolved spellings replaced too, each as backslashes, forward slashes and doubled backslashes', () => {
    const messy = 'C:\\Users\\someone\\.\\AppData\\..\\AppData\\Roaming\\improvedbroccoli\\';
    const clean = 'C:\\Users\\someone\\AppData\\Roaming\\improvedbroccoli'; // path.win32.normalize(messy), without the trailing separator
    const text = [
      `a: ${clean}\\marketdata.db`,
      `b: ${clean.replaceAll('\\', '/')}/marketdata.db`,
      `c: ${clean.replaceAll('\\', '\\\\')}\\\\marketdata.db`,
      `d: ${clean.toUpperCase()}\\X`,
    ].join('\n');
    const out = redactDataDir(text, messy, '');
    expect(out).not.toMatch(/someone|AppData/i);
    expect(out.split(DATA_DIR_PLACEHOLDER)).toHaveLength(5);
  });

  it('has a relative folder replaced as it is resolved, in all three forms', () => {
    const resolved = path.resolve('some-rel-dir');
    const text = [resolved, resolved.replaceAll('\\', '/'), resolved.replaceAll('\\', '\\\\')].map((t) => `open ${t}\\x`).join('\n');
    const out = redactDataDir(text, 'some-rel-dir', '');
    expect(out.toLowerCase()).not.toContain('some-rel-dir');
    expect(out.split(DATA_DIR_PLACEHOLDER)).toHaveLength(4);
  });

  it('has the home folder replaced in all its spellings, and the data folder first when it lies inside it', () => {
    const home = 'C:\\Users\\someone';
    const text = [
      `cwd ${home}\\projects`,
      `cwd ${home.replaceAll('\\', '/')}/projects`,
      `cwd ${home.replaceAll('\\', '\\\\')}\\\\projects`,
      `cwd ${home.toLowerCase()}\\projects`,
      `db ${home}\\AppData\\Roaming\\improvedbroccoli\\marketdata.db`,
    ].join('\n');
    const out = redactDataDir(text, `${home}\\AppData\\Roaming\\improvedbroccoli`, home);
    expect(out).not.toMatch(/someone|AppData/i);
    expect(out.split(HOME_DIR_PLACEHOLDER)).toHaveLength(5); // four of them
    expect(out).toContain(`db ${DATA_DIR_PLACEHOLDER}\\marketdata.db`); // the longer match won: the data folder, not the home
    expect(redactDataDir('a (b) path', undefined, 'a (b)')).toBe(`${HOME_DIR_PLACEHOLDER} path`); // regex characters mean themselves
    expect(redactDataDir('no path here', folder, home)).toBe('no path here');
  });

  it('uses the real home folder by default', () => {
    expect(redactDataDir(`in ${homedir()}\\x`, undefined)).toBe(`in ${HOME_DIR_PLACEHOLDER}\\x`);
  });

  it("is what the worker's fatal message carries, for an Error or anything thrown", () => {
    expect(fatalHello(new Error(`cannot open ${folder}\\marketdata.db`), folder)).toEqual({
      type: 'fatal',
      error: `cannot open ${DATA_DIR_PLACEHOLDER}\\marketdata.db`,
    });
    expect(fatalHello(`bad ${folder}`, folder)).toEqual({ type: 'fatal', error: `bad ${DATA_DIR_PLACEHOLDER}` });
    expect(fatalHello(new Error('no data directory given'), undefined)).toEqual({ type: 'fatal', error: 'no data directory given' });
  });
});

describe('a worker that dies after it started', () => {
  it('fails the call in flight, reports the death once, and rejects later calls', async () => {
    const deaths: Error[] = [];
    const { client } = await StorageClient.start(await script('dies', GOOD), tmp.dir, 'production', {
      onDeath: (e) => deaths.push(e),
    });
    await expect(client.api.getMeta('x')).rejects.toThrow(/exited \(code 3\)/); // the worker exits mid-request
    expect(deaths).toHaveLength(1);
    await expect(client.api.schemaVersion()).rejects.toThrow(/exited/);
    expect(deaths).toHaveLength(1); // not reported again
  });

  it('does not report a deliberate close as a death', async () => {
    const deaths: Error[] = [];
    const { client } = await StorageClient.start(await script('quiet', GOOD), tmp.dir, 'production', {
      onDeath: (e) => deaths.push(e),
    });
    await client.close();
    expect(deaths).toEqual([]);
    await expect(client.api.schemaVersion()).rejects.toThrow(/closed/);
  });

  it('still stops a worker that never confirms the shutdown', async () => {
    const file = await script(
      'deaf',
      `parentPort.postMessage({ type: 'ready', schemaVersion: 1 }); parentPort.on('message', () => {});`,
    );
    const { client } = await StorageClient.start(file, tmp.dir, 'production');
    const worker = (client as unknown as { worker?: Worker }).worker;
    expect(worker?.threadId).toBeGreaterThan(0); // alive
    // Only the timers are faked, and only once the worker is up: the worker and its termination stay real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const terminate = vi.spyOn(worker as Worker, 'terminate');
    try {
      let closed = false;
      const closing = client.close().then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(1999); // the 2 s grace period (CLOSE_TIMEOUT_MS) has not run out
      expect(closed).toBe(false);
      expect(terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1); // now it has: the client stops the worker anyway
      expect(terminate).toHaveBeenCalledTimes(1);
      await closing;
      expect(closed).toBe(true);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(worker?.threadId).toBe(-1); // terminated
    } finally {
      vi.useRealTimers();
    }
  }, 10_000);
});

describe('close', () => {
  it('returns at once if the worker exits while it is waiting, instead of waiting out the grace period', async () => {
    // Exits as soon as it hears the shutdown message, without confirming it.
    const file = await script(
      'exit-on-shutdown',
      `parentPort.postMessage({ type: 'ready', schemaVersion: 1 });
       parentPort.on('message', (m) => { if (m.type === 'shutdown') process.exit(0); });`,
    );
    const { client } = await StorageClient.start(file, tmp.dir, 'production');
    const started = Date.now();
    await client.close();
    expect(Date.now() - started).toBeLessThan(1900); // not the full 2 s grace period
  }, 10_000);

  it('returns the same promise when called twice, so neither caller waits longer than the other', async () => {
    const { client } = await StorageClient.start(await script('twice', GOOD), tmp.dir, 'production');
    const a = client.close();
    const b = client.close();
    expect(b).toBe(a);
    await a;
  });

  it('survives a second shutdown message reaching an already-closed store', async () => {
    const store = await MarketDataStore.open(tmp.dir, 'production');
    const { port1, port2 } = new MessageChannel();
    serveStore(port1, store);
    const closed: unknown[] = [];
    port2.on('message', (m) => closed.push(m));
    port2.postMessage({ type: 'shutdown' });
    port2.postMessage({ type: 'shutdown' }); // must not throw inside the worker
    // Wait for both replies rather than a fixed time: closing the store takes longer on a slow machine (CI).
    await vi.waitFor(() => expect(closed).toEqual([{ type: 'closed' }, { type: 'closed' }]), { timeout: 5_000 });
    port1.close();
    port2.close();
  });
});

describe('clean shutdown', () => {
  it('closes the database when asked, so the WAL is checkpointed', async () => {
    const store = await MarketDataStore.open(tmp.dir, 'production');
    const { port1, port2 } = new MessageChannel();
    serveStore(port1, store);
    const client = StorageClient.fromPort(port2);
    await client.api.setMeta('k', 'v');
    await client.close();
    expect(() => store.getMeta('k')).toThrow(/not open/); // the store really was closed
    port1.close();
    port2.close();
  });

  it('does not let a request reach close()', async () => {
    const store = await MarketDataStore.open(tmp.dir, 'production');
    const { port1, port2 } = new MessageChannel();
    serveStore(port1, store);
    const reply = new Promise<{ ok: boolean }>((resolve) => {
      port2.on('message', (m: { id?: number; ok: boolean }) => {
        if (m.id === 5) resolve(m);
      });
    });
    port2.postMessage({ id: 5, method: 'close', args: [] });
    expect((await reply).ok).toBe(false);
    expect(store.schemaVersion()).toBeGreaterThan(0); // still open
    store.close();
    port1.close();
    port2.close();
  });
});

describe('a call that never gets an answer', () => {
  it('stops the worker, fails every call waiting, and reports one death', async () => {
    const deaths: Error[] = [];
    // Answers nothing but the hello: a wedged worker.
    const file = await script('wedged', `parentPort.postMessage({ type: 'ready', schemaVersion: 1 }); setInterval(() => {}, 1000);`);
    const { client } = await StorageClient.start(file, tmp.dir, 'production', { callTimeoutMs: 80, onDeath: (e) => deaths.push(e) });
    const a = client.api.getMeta('a');
    const b = client.api.getMeta('b');
    await expect(a).rejects.toThrow(/timed out/);
    await expect(b).rejects.toThrow(/timed out/);
    expect(client.inFlight).toBe(0);
    expect(deaths).toHaveLength(1);
    expect(deaths[0]!.message).toMatch(/getMeta.*timed out/);
    await expect(client.api.schemaVersion()).rejects.toThrow(/timed out/); // later calls fail at once
    await new Promise((r) => setTimeout(r, 50)); // the terminated worker's exit must not report a second death
    expect(deaths).toHaveLength(1);
  });

  it('does not count the time a call spends queued behind slower ones', async () => {
    // Answers each call 120 ms after the one before: six calls take 720 ms in all, far beyond the 150 ms deadline plus its
    // 250 ms grace, yet each is answered well inside it. A per-call timer, or a clock that never restarted, would kill it.
    const file = await script(
      'slow-serial',
      `parentPort.postMessage({ type: 'ready', schemaVersion: 1 });
       let chain = Promise.resolve();
       parentPort.on('message', (m) => {
         if (m.type === 'shutdown') return parentPort.postMessage({ type: 'closed' });
         chain = chain.then(() => new Promise((r) => setTimeout(() => { parentPort.postMessage({ id: m.id, ok: true, result: m.id }); r(); }, 120)));
       });`,
    );
    const deaths: Error[] = [];
    const { client } = await StorageClient.start(file, tmp.dir, 'production', { callTimeoutMs: 150, onDeath: (e) => deaths.push(e) });
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map(() => client.api.getMeta('k')));
    expect(results).toHaveLength(6);
    expect(deaths).toEqual([]);
    await client.close();
  });

  it('still stops a worker whose OLDEST call gets no answer, even with calls queued behind it', async () => {
    const file = await script('wedged2', `parentPort.postMessage({ type: 'ready', schemaVersion: 1 }); setInterval(() => {}, 1000);`);
    const { client } = await StorageClient.start(file, tmp.dir, 'production', { callTimeoutMs: 100 });
    const calls = [client.api.getMeta('a'), client.api.getMeta('b'), client.api.getMeta('c')];
    for (const c of calls) await expect(c).rejects.toThrow(/timed out/);
  });

  it('is not fooled by answers to other calls: a call whose reply is lost is still caught by the absolute cap', async () => {
    // Answers everything except the call for 'lost'.
    const file = await script(
      'loses-one',
      `parentPort.postMessage({ type: 'ready', schemaVersion: 1 });
       parentPort.on('message', (m) => {
         if (m.type === 'shutdown') return parentPort.postMessage({ type: 'closed' });
         if (m.method === 'getMeta' && m.args[0] === 'lost') return;
         parentPort.postMessage({ id: m.id, ok: true, result: 1 });
       });`,
    );
    const deaths: Error[] = [];
    const { client } = await StorageClient.start(file, tmp.dir, 'production', { callTimeoutMs: 40, onDeath: (e) => deaths.push(e) }); // cap: 400 ms
    const lost = client.api.getMeta('lost');
    let caught: unknown;
    void lost.catch((e: unknown) => (caught = e));
    const started = Date.now();
    // Keep the worker busy with calls it answers, each restarting the clock, for well over the plain deadline.
    while (!caught && Date.now() - started < 3000) {
      await client.api.schemaVersion().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/timed out/);
    expect(Date.now() - started).toBeGreaterThan(300); // not before the cap
    expect(deaths).toHaveLength(1);
  }, 10_000);

  it('leaves no watchdog running once nothing is pending, and none after a close or a death', async () => {
    const store = await MarketDataStore.open(tmp.dir, 'production');
    const { port1, port2 } = new MessageChannel();
    serveStore(port1, store);
    const client = StorageClient.fromPort(port2, { callTimeoutMs: 80 });
    expect(client.watching).toBe(false);
    const pending = client.api.setMeta('k', 'v');
    expect(client.watching).toBe(true); // armed while a call is pending
    await pending;
    expect(client.watching).toBe(false); // and disarmed when it is answered
    await Promise.all([client.api.getMeta('k'), client.api.getMeta('k'), client.api.getMeta('k')]);
    expect(client.watching).toBe(false);
    await client.close();
    expect(client.watching).toBe(false);
    port1.close();
    port2.close();
  });

  it('leaves no watchdog running after a wedged worker is stopped', async () => {
    const file = await script('wedged3', `parentPort.postMessage({ type: 'ready', schemaVersion: 1 }); setInterval(() => {}, 1000);`);
    const { client } = await StorageClient.start(file, tmp.dir, 'production', { callTimeoutMs: 60 });
    await expect(client.api.getMeta('a')).rejects.toThrow(/timed out/);
    expect(client.watching).toBe(false);
  });
});

describe('call', () => {
  it('does not leak when an argument cannot be sent', async () => {
    const store = await MarketDataStore.open(tmp.dir, 'production');
    const { port1, port2 } = new MessageChannel();
    serveStore(port1, store);
    const client = StorageClient.fromPort(port2);
    // A function can't be structured-cloned, so postMessage throws.
    await expect(client.api.setMeta('k', (() => 1) as unknown as string)).rejects.toThrow();
    expect(client.inFlight).toBe(0); // the failed call left no entry behind
    expect(await client.api.schemaVersion()).toBeGreaterThan(0); // the client still works
    await client.close();
    port1.close();
    port2.close();
  });
});

describe("StorageClient.start's environment", () => {
  it('hands the worker the environment it is started for', async () => {
    const file = await script('says-env', "throw new Error('environment ' + require('node:worker_threads').workerData.environment);");
    await expect(StorageClient.start(file, tmp.dir, 'production')).rejects.toThrow(/environment production/);
  });
});
