/**
 * The owner's production-orders setting, saved by main (KaDesk's decision 51 point 3; docs/stopping.md). It is the switch that turns production orders on
 * (Kenning's decision 38): main keeps it in a file of its own (the shape of the trading lock's file, `trading-lock.ts`), so it holds while
 * the core is hung, restarting or dead, and across restarts of the app.
 *
 * What the file holds: `{"version":1,"on":true}` or `{"version":1,"on":false}`, nothing else. The file is `production-orders.json`, and a
 * simulated run has its own, `production-orders-synthetic.json`, so a simulated run never changes what a real run reads.
 *
 * Reads fail closed: the setting reads ON only when the file says exactly that. (The holder starts on from a clean read of on, so production
 * orders stay on across restarts, fluffyfiesta's decision 15 cut 6; any notice starts it off.) A missing file reads off, with the notice `missing`. A file
 * that can't be read (after the tries) reads off with the notice `unreadable`; one that isn't exactly the saved shape (not JSON, not an
 * object, another version, an extra key, `on` not a boolean) reads off with the notice `damaged`. A temporary file left behind by a crash is
 * read too, and the stricter wins: the setting reads on only if the file says on and the temporary file is missing or says on as well.
 *
 * Writes go to a temporary file first (main's file operations flush it to disk before it resolves, `LatchFileIo.writeFile`), then a rename
 * over the file, so a crash leaves the old file or the new one whole. A busy file (EPERM, EBUSY, EACCES) is tried again, and every operation
 * is cut off after `opTimeoutMs`. Changes run one at a time, in order. An operation that timed out may still finish later, so while one
 * hasn't settled, a save is refused without touching a file (it answers false, and the holder tries again); reads go on.
 *
 * An off whose temporary file can't be written (after the tries, or cut off) deletes the file instead, so the next start doesn't read the
 * on the owner turned off: a missing file reads off. The save still answers false (the off isn't written, and the holder tries again), and
 * a delete that fails too changes nothing more. A turn-on never deletes, and an off whose rename fails deletes nothing (its temporary file
 * says off, and the stricter wins).
 *
 * The last attempt at quit, `offSync()`: when an off is in memory but not saved, the quit would lose it and the file would be left saying on.
 * `offSync()` writes `{"version":1,"on":false}` straight to the temporary file, synchronously, whatever is pending and without a rename: `load`
 * reads a leftover temporary file too, and the stricter wins, so the file reads off. When that write fails, it deletes the file instead,
 * synchronously (a missing file reads off). True once the temporary file is written, false otherwise (deleted or not); it never throws.
 *
 * Guarded path (guarded-paths.txt): a change here needs the owner's approval and a fresh-eyes review. Logs, where a caller writes them,
 * are fixed phrases only.
 */
import { OP_TIMEOUT_MS, RETRY_MS, TRIES, type LatchFileIo } from './latch';

/**
 * Why a read isn't a plain saved setting: `missing` (no file), `unreadable` (a read error other than a missing file, after the tries) or
 * `damaged` (not the saved shape). Every one of them reads off.
 */
export type ProductionOrdersNotice = 'missing' | 'unreadable' | 'damaged';

export interface ProductionOrdersRead {
  on: boolean;
  notice?: ProductionOrdersNotice;
}

export interface ProductionOrdersStore {
  /** Reads the saved setting. Never throws. */
  load(): Promise<ProductionOrdersRead>;
  /** Saves the setting; true once saved, false when it couldn't be (the holder keeps the state in memory and tries again). An off whose temporary file can't be written deletes the file instead (see the header). Never throws. */
  save(on: boolean): Promise<boolean>;
  /** For the last attempt at quit only: writes `{"version":1,"on":false}` to the temporary file, synchronously, whatever is pending, or deletes the file when that write fails. True once written, false otherwise. Never throws. */
  offSync(): boolean;
}

/** The setting's file name for a run: its own in a simulated run. */
export function productionOrdersFileName(synthetic: boolean): string {
  return synthetic ? 'production-orders-synthetic.json' : 'production-orders.json';
}

export interface ProductionOrdersStoreOptions {
  io: LatchFileIo;
  /** The folder the file is in (Electron's user-data folder, beside the latch's file); it must already exist. */
  dir: string;
  /** Whether this is a simulated run, which keeps its own file. */
  synthetic: boolean;
  /** The longest one file operation may take, in milliseconds (default the latch's). */
  opTimeoutMs?: number;
  /** How many times a failed read or a busy write is tried in all (default the latch's). */
  tries?: number;
  /** The pause between tries, in milliseconds (default the latch's). */
  retryMs?: number;
  /** Waits this many milliseconds; tests pass one that doesn't wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** The saved setting in a file's text, or undefined if it isn't exactly `{"version": 1, "on": <boolean>}`. */
function parseSetting(text: string): boolean | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  const { version, on } = value as Record<string, unknown>;
  return keys.length === 2 && version === 1 && typeof on === 'boolean' ? on : undefined;
}

/** The text a save writes. */
const settingText = (on: boolean): string => JSON.stringify({ version: 1, on });

/** Joins with a forward slash, as the latch store does. */
const join = (dir: string, name: string): string => `${dir.replace(/[\\/]+$/, '')}/${name}`;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** What one read of one file found. */
type Found = { kind: 'text'; text: string } | { kind: 'missing' } | { kind: 'error' };

export function createProductionOrdersStore(o: ProductionOrdersStoreOptions): ProductionOrdersStore {
  const raw = o.io;
  const opTimeoutMs = o.opTimeoutMs ?? OP_TIMEOUT_MS;
  const tries = Math.max(1, o.tries ?? TRIES);
  const retryMs = o.retryMs ?? RETRY_MS;
  const sleep = o.sleep ?? realSleep;
  const file = join(o.dir, productionOrdersFileName(o.synthetic));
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

  async function read(): Promise<ProductionOrdersRead> {
    let notice: ProductionOrdersNotice | undefined;
    let fileMissing = false;
    /** What the file said (`on`, `off`, or `bad` when unreadable or damaged), and the same for the temporary file. */
    let fileSays: 'on' | 'off' | 'bad' | 'missing' = 'missing';
    let tmpSays: 'on' | 'off' | 'bad' | 'missing' = 'missing';
    // The file, then the temporary file a crash may have left: each can only make the result stricter.
    for (const path of [file, tmp]) {
      const found = await find(path);
      let says: 'on' | 'off' | 'bad' | 'missing';
      if (found.kind === 'missing') {
        if (path === file) fileMissing = true;
        says = 'missing';
      } else if (found.kind === 'error') {
        notice = 'unreadable';
        says = 'bad';
      } else {
        const parsed = parseSetting(found.text);
        if (parsed === undefined) {
          notice ??= 'damaged';
          says = 'bad';
        } else {
          says = parsed ? 'on' : 'off';
        }
      }
      if (path === file) fileSays = says;
      else tmpSays = says;
    }
    const on = fileSays === 'on' && (tmpSays === 'on' || tmpSays === 'missing');
    if (!notice && fileMissing) notice = 'missing';
    return notice ? { on, notice } : { on };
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

  /** An off that couldn't be written: the file is deleted (a busy delete tried again), so the next start reads it missing, which is off. A delete that fails too changes nothing more. Never throws. */
  async function dropFile(): Promise<void> {
    try {
      await retrying(() => raw.unlink(file));
    } catch {
      // nothing more to do: the save answers false, as when nothing was deleted
    }
  }

  async function write(on: boolean): Promise<boolean> {
    if (typeof on !== 'boolean' || stuck > 0) return false;
    try {
      await retrying(() => raw.writeFile(tmp, settingText(on)));
    } catch {
      // the file may still say on: an off deletes it instead. A turn-on never deletes.
      if (on === false) await dropFile();
      return false;
    }
    try {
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
        return { on: false, notice: 'unreadable' };
      }
    },
    save: (on) => serial(() => write(on)).catch(() => false),
    offSync: () => {
      try {
        raw.writeFileSync(tmp, settingText(false));
        return true;
      } catch {
        // the file may still say on: it is deleted instead. A delete that fails too changes nothing more.
        try {
          raw.unlinkSync(file);
        } catch {
          // nothing more to do
        }
        return false;
      }
    },
  };
}
