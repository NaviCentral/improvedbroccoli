/**
 * The trading lock, saved by main (docs/stopping.md, "The trading lock"; KaDesk's decision 43 point 4). Main keeps it in a file of its own in
 * its user-data folder, so the lock holds while the core is hung, restarting or dead, and across restarts of the app.
 *
 * What the file holds: `{"locked":true}` or `{"locked":false}`, nothing else. One file per environment, `trading-lock-<environment>.json`,
 * and a simulated run has its own (`trading-lock-synthetic-<environment>.json`), so a simulated run never changes what a real run reads.
 *
 * Reads fail closed. A missing file means never locked, and reads unlocked, with the notice `missing` so the caller can log it. A file that can't be read (after the tries) reads LOCKED with
 * the notice `unreadable`; one that isn't exactly the saved shape reads LOCKED with the notice `damaged`. A temporary file left behind by
 * a crash is read too, and the stricter wins: locked if either file is locked, unreadable or damaged.
 *
 * Writes go to a temporary file first (main's file operations flush it to disk before it resolves, `StateFileIo.writeFile`), then a
 * rename over the file, so a crash leaves the old file or the new one whole. A busy file (EPERM, EBUSY, EACCES) is tried again, and every
 * operation is cut off after `opTimeoutMs`. Changes run one at a time, in order. A save removes nothing: a leftover temporary file can
 * only make the lock tighter, and the next save replaces it. An operation that timed out may still finish later, so while one hasn't
 * settled, a save is refused without touching a file (it answers false, and main tries again); reads go on.
 *
 * The last attempt at quit, `lockSync()`: when a lock is in memory but not saved (its save failed and waits for a retry), the quit would
 * lose it and the next start would read unlocked. `lockSync()` writes `{"locked":true}` straight to the temporary file, synchronously
 * (`StateFileIo.writeFileSync`), whatever is pending and without a rename: `load` reads a leftover temporary file too, and the stricter
 * wins, so the next start reads locked. True once written, false on any throw; it never throws.
 *
 * Guarded path (guarded-paths.txt): a change here needs the owner's approval and a fresh-eyes review. Logs, where a caller writes them,
 * are fixed phrases only.
 */
import type { Environment } from '@improvedbroccoli/protocol';
import { OP_TIMEOUT_MS, RETRY_MS, TRIES, type StateFileIo } from './state-file';

/**
 * Why a read isn't a plain saved lock: `missing` (no file, and nothing locked in a leftover: reads unlocked), `unreadable` (a read error
 * other than a missing file, after the tries) or `damaged` (not the saved shape). The last two read locked.
 */
export type TradingLockNotice = 'missing' | 'unreadable' | 'damaged';

export interface TradingLockRead {
  locked: boolean;
  notice?: TradingLockNotice;
}

export interface TradingLockStore {
  /** Reads the saved lock. Never throws. */
  load(): Promise<TradingLockRead>;
  /** Saves the lock; true once saved, false when it couldn't be (main keeps the state in memory and tries again). Never throws. */
  save(locked: boolean): Promise<boolean>;
  /** For the last attempt at quit only: writes `{"locked":true}` to the temporary file, synchronously, whatever is pending. True once written, false on any throw. Never throws. */
  lockSync(): boolean;
}

/** The lock's file name for a run: the production file, and its own in a simulated run. */
export function tradingLockFileName(environment: Environment, synthetic: boolean): string {
  return synthetic ? `trading-lock-synthetic-${environment}.json` : `trading-lock-${environment}.json`;
}

export interface TradingLockOptions {
  io: StateFileIo;
  /** The folder the file is in (Electron's user-data folder); it must already exist. */
  dir: string;
  environment: Environment;
  /** Whether this is a simulated run, which keeps its own file. */
  synthetic: boolean;
  /** The longest one file operation may take, in milliseconds (default `OP_TIMEOUT_MS`). */
  opTimeoutMs?: number;
  /** How many times a failed read or a busy write is tried in all (default `TRIES`). */
  tries?: number;
  /** The pause between tries, in milliseconds (default `RETRY_MS`). */
  retryMs?: number;
  /** Waits this many milliseconds; tests pass one that doesn't wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** The saved lock in a file's text, or undefined if it isn't exactly `{"locked": <boolean>}`. */
function parseLock(text: string): boolean | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  const { locked } = value as Record<string, unknown>;
  return keys.length === 1 && keys[0] === 'locked' && typeof locked === 'boolean' ? locked : undefined;
}

/** Joins with a forward slash, as Windows takes it and as the tests' fake files are keyed. */
const join = (dir: string, name: string): string => `${dir.replace(/[\\/]+$/, '')}/${name}`;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** What one read of one file found. */
type Found = { kind: 'text'; text: string } | { kind: 'missing' } | { kind: 'error' };

export function createTradingLockStore(o: TradingLockOptions): TradingLockStore {
  const raw = o.io;
  const opTimeoutMs = o.opTimeoutMs ?? OP_TIMEOUT_MS;
  const tries = Math.max(1, o.tries ?? TRIES);
  const retryMs = o.retryMs ?? RETRY_MS;
  const sleep = o.sleep ?? realSleep;
  const file = join(o.dir, tradingLockFileName(o.environment, o.synthetic));
  const tmp = `${file}.tmp`;

  // How many operations timed out and haven't settled yet: while it is above zero, a save is refused (see the header).
  let stuck = 0;

  /** One file operation, given up on after `opTimeoutMs` with the code ETIMEDOUT (which nothing tries again). */
  function timed<T>(op: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let over = false;
      let timedOut = false;
      const handle = setTimeout(() => {
        if (over) return;
        over = true;
        timedOut = true;
        stuck++;
        reject(Object.assign(new Error('the file operation timed out'), { code: 'ETIMEDOUT' }));
      }, opTimeoutMs);
      const settle = (done: () => void): void => {
        if (timedOut) stuck--;
        if (over) return;
        over = true;
        clearTimeout(handle);
        done();
      };
      let started: Promise<T>;
      try {
        started = op();
      } catch (err) {
        settle(() => reject(err));
        return;
      }
      started.then(
        (value) => settle(() => resolve(value)),
        (err) => settle(() => reject(err)),
      );
    });
  }

  // Changes run one at a time, in order.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  /** One file, read up to `tries` times while it fails with anything but "missing" (a transient error may pass). A read that timed out is not tried again. */
  async function find(path: string): Promise<Found> {
    for (let attempt = 1; ; attempt++) {
      try {
        const text = await timed(() => raw.readFile(path));
        if (typeof text === 'string') return { kind: 'text', text };
      } catch (err) {
        if (codeOf(err) === 'ENOENT') return { kind: 'missing' };
        if (codeOf(err) === 'ETIMEDOUT') return { kind: 'error' };
      }
      if (attempt >= tries) return { kind: 'error' };
      await sleep(retryMs);
    }
  }

  async function read(): Promise<TradingLockRead> {
    let locked = false;
    let notice: TradingLockNotice | undefined;
    let fileMissing = false;
    // The file, then the temporary file a crash may have left: each can only make the result stricter.
    for (const path of [file, tmp]) {
      const found = await find(path);
      if (found.kind === 'missing') {
        if (path === file) fileMissing = true;
        continue;
      }
      if (found.kind === 'error') {
        locked = true;
        notice = 'unreadable';
        continue;
      }
      const parsed = parseLock(found.text);
      if (parsed === undefined) {
        locked = true;
        notice ??= 'damaged';
      } else if (parsed) {
        locked = true;
      }
    }
    if (!locked && fileMissing) notice = 'missing';
    return notice ? { locked, notice } : { locked };
  }

  /** An operation tried again while the system says the file is busy or refused (EPERM, EBUSY, EACCES), up to `tries` times; any other error ends it at once. */
  async function retrying(op: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await timed(op);
        return;
      } catch (err) {
        const code = codeOf(err);
        if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt >= tries) throw err;
      }
      await sleep(retryMs);
    }
  }

  async function write(locked: boolean): Promise<boolean> {
    if (typeof locked !== 'boolean' || stuck > 0) return false;
    try {
      await retrying(() => raw.writeFile(tmp, JSON.stringify({ locked })));
      await retrying(() => raw.rename(tmp, file));
      return true;
    } catch {
      return false;
    }
  }

  return {
    load: async () => {
      try {
        return await serial(read);
      } catch {
        return { locked: true, notice: 'unreadable' };
      }
    },
    save: (locked) => serial(() => write(locked)).catch(() => false),
    lockSync: () => {
      try {
        raw.writeFileSync(tmp, JSON.stringify({ locked: true }));
        return true;
      } catch {
        return false;
      }
    },
  };
}
