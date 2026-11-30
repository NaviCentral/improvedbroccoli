/**
 * The message protocol between the core and its storage worker thread, and the
 * client the rest of the core uses. No other code touches SQLite: everything goes through the methods named in STORE_METHODS.
 *
 * The transport is anything with `postMessage` and `on('message')`, which a
 * worker thread and a `MessageChannel` port both have. Tests use a port pair
 * in one thread, or a small real worker script; the app uses the bundled worker
 * (`StorageClient.start`).
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { MigrateResult } from './migrations';
import type { DataEnvironment, MarketDataStore } from './store';

/**
 * The store methods callable over the worker boundary. The only way to reach SQLite.
 *
 * Two workers serve them: the WRITER owns the migrations and every write (the recorder's batches
 * included), the READER has a read-only connection and answers every query, so a heavy query never stalls a write.
 */
export const WRITER_METHODS = [
  'setMeta',
  // catalog
  'upsertSeries', 'upsertEvents', 'upsertMarkets', 'markUnseen',
  // candles
  'putCandles',
  // the track record's snapshots
  'insertSnapshots',
  // the recorder
  'putTrades', 'putBookSnapshots', 'openSpans', 'touchSpans', 'closeSpans', 'closeDanglingSpans', 'runRetentionStep', 'checkpointWal',
] as const;
export const READER_METHODS = [
  'schemaVersion', 'getMeta', 'quickCheck',
  // catalog
  'getMarketContext', 'searchMarkets', 'seriesRef', 'seriesOpenEvents', 'browseMarkets', 'catalogCategories', 'marketRows', 'catalogStats', 'missingEventTickers', 'missingSeriesTickers', 'existingTickers', 'staleTickers',
  // candles
  'getCandles', 'getCoverage', 'getDerivedCandles',
  // the track record's snapshots
  'snapshotsForSeries', 'snapshotKeys', 'snapshotRows',
  // the recorder
  'getTrades', 'getBookSnapshots', 'getBand', 'getSpans', 'fileStats',
] as const;
export const STORE_METHODS = [...WRITER_METHODS, ...READER_METHODS] as const;
/** Which worker a client talks to. No role means one worker that does both (tests, and the plain single-worker setup). */
export type StorageRole = 'writer' | 'reader';
export const methodsFor = (role: StorageRole | undefined): readonly StoreMethod[] =>
  role === 'writer' ? WRITER_METHODS : role === 'reader' ? READER_METHODS : STORE_METHODS;
export type StoreMethod = (typeof STORE_METHODS)[number];
export type StoreApi = Pick<MarketDataStore, StoreMethod>;

/** The same methods, each returning a promise. */
export type AsyncApi<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

export interface PortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
}

interface Request {
  id: number;
  method: string;
  args: unknown[];
}
type Response = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/** What a start did to the file's schema, for the log. Only a start that migrated reports one. */
export interface MigrationReport {
  from: number;
  to: number;
  /** The backup taken first, when there was one (never for a new file): its size in bytes, and how long it took in milliseconds. */
  backupBytes?: number;
  backupMs?: number;
  /** How long the whole migration took in milliseconds, the backup included. */
  migrateMs?: number;
}

/** The report of a migration, or undefined when the start migrated nothing. The backup's path is left out: it names the data folder. */
export function migrationReport(m: MigrateResult): MigrationReport | undefined {
  if (m.from === m.to) return undefined;
  return { from: m.from, to: m.to, backupBytes: m.backupBytes, backupMs: m.backupMs, migrateMs: m.migrateMs };
}

/** One line for the log, such as "migrated v5 to v6 in 1.2 s; backup 430.0 MB in 0.9 s". */
export function describeMigration(m: MigrationReport): string {
  if (m.from === 0) return `created at v${m.to}`;
  const size = m.backupBytes === undefined ? 'size unknown' : `${(m.backupBytes / 1e6).toFixed(1)} MB`;
  const backup = m.backupMs === undefined ? 'no backup' : `backup ${size} in ${(m.backupMs / 1000).toFixed(1)} s`;
  const total = m.migrateMs === undefined ? '' : ` in ${(m.migrateMs / 1000).toFixed(1)} s`;
  return `migrated v${m.from} to v${m.to}${total}; ${backup}`;
}

/** A report that came over the worker boundary, if it is well formed. It is only logged, so anything else is dropped. */
function readMigration(v: unknown): MigrationReport | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const r = v as Record<string, unknown>;
  const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
  if (!count(r.from) || !count(r.to)) return undefined;
  return {
    from: r.from,
    to: r.to,
    ...(count(r.backupBytes) ? { backupBytes: r.backupBytes } : {}),
    ...(count(r.backupMs) ? { backupMs: r.backupMs } : {}),
    ...(count(r.migrateMs) ? { migrateMs: r.migrateMs } : {}),
  };
}

/** Messages with no request id: the worker's startup result, and its answer to a shutdown. */
export type WorkerHello =
  | { type: 'ready'; schemaVersion: number; migration?: MigrationReport }
  | { type: 'fatal'; error: string }
  | { type: 'closed' };

/** What the worker tells the core once its store is open: the schema version and, if the start migrated, its report. */
export function readyHello(store: { readonly migration: MigrateResult; schemaVersion(): number }): WorkerHello {
  const migration = migrationReport(store.migration); // the reader never migrates, so it has none
  return { type: 'ready', schemaVersion: store.schemaVersion(), ...(migration ? { migration } : {}) };
}

/** What a failed start's error text shows in place of the data folder's path. */
export const DATA_DIR_PLACEHOLDER = '<data>';
/** What it shows in place of the user's home folder. */
export const HOME_DIR_PLACEHOLDER = '<home>';

/**
 * Every way a folder's path may appear in an error's text: as given, normalized the Windows way, and resolved, each with
 * backslashes, with forward slashes and with doubled backslashes, and without a trailing separator. Longest first, so a spelling
 * that contains another is not left half-replaced.
 */
function pathSpellings(dir: string): string[] {
  const out = new Set<string>();
  for (const base of [dir, path.win32.normalize(dir), path.resolve(dir)]) {
    const bare = base.length > 3 ? base.replace(/[\\/]+$/, '') : base;
    for (const v of [bare, bare.replaceAll('/', '\\')]) {
      out.add(v);
      out.add(v.replaceAll('\\', '/'));
      out.add(v.replaceAll('\\', '\\\\'));
    }
  }
  return [...out].filter((v) => v !== '').sort((a, b) => b.length - a.length);
}

function replaceSpellings(text: string, dir: string, placeholder: string): string {
  let out = text;
  for (const spelling of pathSpellings(dir)) {
    out = out.replace(new RegExp(spelling.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), placeholder);
  }
  return out;
}

/**
 * The text of a failed start's error with the data folder's path and the user's home folder taken out: the core logs it,
 * and a path names the user's account. A path is replaced however it is spelled (as given, normalized, resolved, with forward
 * slashes, with doubled backslashes), whatever the letter case, since Windows paths ignore it. The data folder goes first, so the
 * longer match wins when it lies inside the home folder. `homeDir` is for tests.
 */
export function redactDataDir(text: string, dataDir: string | undefined, homeDir: string | undefined = homedirOrUndefined()): string {
  let out = text;
  if (dataDir) out = replaceSpellings(out, dataDir, DATA_DIR_PLACEHOLDER);
  if (homeDir && homeDir.length > 3) out = replaceSpellings(out, homeDir, HOME_DIR_PLACEHOLDER);
  return out;
}

function homedirOrUndefined(): string | undefined {
  try {
    return homedir();
  } catch {
    return undefined;
  }
}

/** The message a worker sends when it can't start. Only the text of the error goes over, without the data folder's path. */
export function fatalHello(err: unknown, dataDir: string | undefined): WorkerHello {
  return { type: 'fatal', error: redactDataDir(err instanceof Error ? err.message : String(err), dataDir) };
}

/** Sent by the client to ask the worker to close the database cleanly. */
const SHUTDOWN = { type: 'shutdown' } as const;
/** How long `close()` waits for the worker to confirm before terminating it anyway. */
const CLOSE_TIMEOUT_MS = 2000;

function isRequest(m: unknown): m is Request {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  return typeof r.id === 'number' && typeof r.method === 'string' && Array.isArray(r.args);
}


/**
 * Runs inside the worker: answers requests with the store, and closes it on a
 * shutdown message. `close` is deliberately not in STORE_METHODS, so a request
 * can never reach it.
 */
export function serveStore(port: PortLike, store: StoreApi & { close(): void }, methods: readonly StoreMethod[] = STORE_METHODS): void {
  const isStoreMethod = (name: string): name is StoreMethod => (methods as readonly string[]).includes(name);
  port.on('message', (message) => {
    if ((message as { type?: unknown } | null)?.type === SHUTDOWN.type) {
      try {
        store.close();
      } catch {
        /* already closed: a repeated shutdown is harmless */
      }
      port.postMessage({ type: 'closed' } satisfies WorkerHello);
      return;
    }
    if (!isRequest(message)) return;
    const { id, method, args } = message;
    let response: Response;
    try {
      if (!isStoreMethod(method)) throw new Error(`unknown storage method: ${method.slice(0, 40)}`);
      const fn = store[method] as (...a: unknown[]) => unknown;
      response = { id, ok: true, result: fn.apply(store, args) };
    } catch (err) {
      response = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    port.postMessage(response);
  });
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  method: StoreMethod;
  /** When it was sent (ms), for the absolute cap. */
  sentAt: number;
}

/**
 * The worker answers calls one at a time, in order. If the OLDEST call has had no answer for this long, the worker is
 * wedged: it is stopped, and the supervisor restarts it. (Time spent queued behind a slow call is not counted: the
 * clock restarts whenever an answer arrives.)
 */
export const DEFAULT_CALL_TIMEOUT_MS = 60_000;
/** After the deadline passes, look once more this much later, in case an answer arrived during a sleep and is still unread. */
const WATCHDOG_GRACE_MS = 250;
/** No call may stay unanswered longer than this many times the limit, whatever else is being answered meanwhile. */
const ABSOLUTE_CAP_FACTOR = 10;
/** A full integrity check scans the whole file (hundreds of MB), so it gets longer. */
const SLOW_CALL_TIMEOUT_MS = 600_000;
const SLOW_METHODS: readonly StoreMethod[] = ['quickCheck'];

export interface StartOptions {
  /** Which worker this is: the writer migrates and writes, the reader reads. Default: one worker that does both. */
  role?: StorageRole;
  /** How long to wait for the worker to open and migrate the database (a migration of a large file takes a backup first). Default 120 s. */
  timeoutMs?: number;
  /**
   * Called once if the worker dies after it started (not on a deliberate close).
   * Every later call rejects; restarting is the caller's decision.
   */
  onDeath?: (error: Error) => void;
  /** Longest a single call may take before the worker is declared wedged and stopped. Default 60 s. */
  callTimeoutMs?: number;
}

export class StorageClient {
  readonly api: AsyncApi<StoreApi>;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private dead: Error | undefined;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private onDeath: ((error: Error) => void) | undefined;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  /** Ends a `close()` that is waiting for the worker's confirmation. */
  private wake: (() => void) | undefined;

  private constructor(
    private readonly port: PortLike,
    private readonly worker?: Worker,
    private readonly callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    private readonly methods: readonly StoreMethod[] = STORE_METHODS,
  ) {
    port.on('message', (m) => this.onMessage(m));
    // `then` and friends must stay undefined, or awaiting the proxy would hang.
    this.api = new Proxy({} as AsyncApi<StoreApi>, {
      get: (_target, name) =>
        typeof name === 'string' && (this.methods as readonly string[]).includes(name)
          ? (...args: unknown[]) => this.call(name as StoreMethod, args)
          : undefined,
    });
  }

  /** A client over an existing port. Used by tests with an in-thread `serveStore`. */
  static fromPort(port: PortLike, opts: { callTimeoutMs?: number; role?: StorageRole } = {}): StorageClient {
    return new StorageClient(port, undefined, opts.callTimeoutMs, methodsFor(opts.role));
  }

  /**
   * Starts the storage worker (a bundled script) and waits until it has opened and migrated the database. `migration` says what
   * the start migrated, when it did (only the writer migrates).
   */
  static start(
    workerPath: string,
    dataDir: string,
    environment: DataEnvironment,
    opts: StartOptions = {},
  ): Promise<{ client: StorageClient; schemaVersion: number; migration?: MigrationReport }> {
    const worker = new Worker(workerPath, { workerData: { dataDir, environment, role: opts.role } });
    return new Promise((resolve, reject) => {
      const client = new StorageClient(worker, worker, opts.callTimeoutMs, methodsFor(opts.role));
      let started = false;
      const fail = (err: Error) => {
        client.kill(err);
        void worker.terminate();
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error('storage worker did not start in time')), opts.timeoutMs ?? 120_000);
      worker.on('message', (m: unknown) => {
        const hello = m as Partial<WorkerHello> | null;
        if (hello?.type === 'ready' && typeof hello.schemaVersion === 'number' && !started) {
          started = true;
          clearTimeout(timer);
          client.onDeath = opts.onDeath;
          const migration = readMigration(hello.migration);
          resolve({ client, schemaVersion: hello.schemaVersion, ...(migration ? { migration } : {}) });
        } else if (hello?.type === 'fatal' && !started) {
          clearTimeout(timer);
          fail(new Error(`storage worker failed to start: ${String((hello as { error?: unknown }).error).slice(0, 300)}`));
        }
      });
      worker.on('error', (err) => {
        // The error is logged by the core, and its text may name the data folder or the home folder: no paths.
        const e = new Error(redactDataDir(err instanceof Error ? err.message : String(err), dataDir));
        if (started) client.kill(e);
        else {
          clearTimeout(timer);
          fail(e);
        }
      });
      worker.on('exit', (code) => {
        const e = new Error(`storage worker exited (code ${code})`);
        if (started) client.kill(e);
        else {
          clearTimeout(timer);
          fail(e);
        }
      });
    });
  }

  private call(method: StoreMethod, args: unknown[]): Promise<never> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method, sentAt: Date.now() });
      try {
        this.port.postMessage({ id, method, args } satisfies Request);
      } catch (err) {
        // For example an argument that can't be cloned. Don't leave the entry behind.
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.arm();
    });
  }

  /** Starts the watchdog for the oldest call in flight, if it isn't running. */
  private arm(): void {
    if (this.watchdog || this.dead) return;
    const oldest = this.pending.entries().next().value as [number, Pending] | undefined;
    if (!oldest) return;
    const [id, entry] = oldest;
    const base = SLOW_METHODS.includes(entry.method) ? Math.max(this.callTimeoutMs, SLOW_CALL_TIMEOUT_MS) : this.callTimeoutMs;
    // Answers to OTHER calls restart the clock, so a call whose reply was lost (while later calls kept being answered)
    // would never be noticed. An absolute cap, ten times the limit, counted from when it was sent, closes that gap.
    const left = ABSOLUTE_CAP_FACTOR * base - (Date.now() - entry.sentAt);
    const limit = Math.max(1, Math.min(base, left));
    this.watchdog = setTimeout(() => {
      // A last look, a moment later, before giving up on it.
      this.watchdog = setTimeout(() => {
        this.watchdog = undefined;
        if (this.pending.has(id)) this.wedged(entry.method);
        else this.arm();
      }, Math.min(WATCHDOG_GRACE_MS, limit));
      this.watchdog.unref?.();
    }, limit);
    this.watchdog.unref?.();
  }

  private disarm(): void {
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
  }

  /** The oldest call outlived its deadline: the worker is stuck. Fail everything, stop it, and report a death (the supervisor restarts it). */
  private wedged(method: string): void {
    this.kill(new Error(`storage call "${method}" timed out; the worker was stopped`));
    void this.worker?.terminate();
  }

  private onMessage(message: unknown): void {
    const m = message as (Partial<Response> & { type?: string }) | null;
    if (m?.type === 'closed') {
      this.wake?.();
      return;
    }
    if (!m || typeof m.id !== 'number') return; // the hello message, or noise
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    this.disarm(); // an answer arrived: the clock for the next oldest call starts now
    this.arm();
    if (m.ok) p.resolve((m as { result: unknown }).result);
    else p.reject(new Error((m as { error: string }).error));
  }

  /** Marks the client dead, fails everything in flight, and reports an unexpected death once. */
  private kill(err: Error): void {
    const firstDeath = !this.dead;
    this.dead ??= err;
    this.disarm();
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.wake?.(); // a worker that exits while we wait for its confirmation needs no more waiting
    if (firstDeath && !this.closing) {
      const cb = this.onDeath;
      this.onDeath = undefined;
      cb?.(err);
    }
  }

  /** Whether the watchdog is running (for tests: it must not be once nothing is pending). */
  get watching(): boolean {
    return this.watchdog !== undefined;
  }

  /** Calls sent and not yet answered. For tests. */
  get inFlight(): number {
    return this.pending.size;
  }

  /**
   * Asks the worker to close the database cleanly (checkpointing the WAL),
   * waits briefly for it to confirm, then stops it. Later calls reject.
   * Calling it again returns the same promise.
   */
  close(): Promise<void> {
    return (this.closePromise ??= this.doClose());
  }

  private async doClose(): Promise<void> {
    this.closing = true;
    if (!this.dead) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, CLOSE_TIMEOUT_MS);
        this.wake = done;
        try {
          this.port.postMessage(SHUTDOWN);
        } catch {
          done();
        }
      });
    }
    this.kill(new Error('storage client closed'));
    await this.worker?.terminate();
  }
}
