/**
 * Main's raw recorder (KaDesk's decision 65 point 2; docs/raw-feed.md, "Where"; docs/stopping.md, "As built (step 8a)"): the kill switch's trigger and
 * reset of the order group are written to a daily file of main's own, in the environment's raw folder beside the core's files:
 * `<data>/<environment>/raw/YYYY-MM-DD.main.jsonl`, the UTC day of each line's `t`. The format is the core's raw files' (docs/raw-feed.md,
 * "The format"): a `start` line (`env`, `stream: 'main'`) when main first writes in a run, one `rest` line per call (`method`, `path` and
 * query, `status` (0 when no answer came), `ms`, `req` (the body as sent), `m` (the answer's text exactly as received), `err` (`network`
 * or `aborted`)), and a `stop` line at a clean shutdown. Never a request header: the signed headers are handed to `fetch` in
 * `init.headers`, which this module never reads. Files are only appended to. Main can't import the core's recorder (the app and the
 * core are separate bundles), so this is a small file of its own with plain Node appends.
 *
 * It is the kill switch's, so it must never hold the kill switch back. Each line is recorded AFTER its call has returned or failed (the
 * wrapped fetch hands the caller the answer it would have had, then queues the line); the write is never awaited by the trigger and
 * nothing in here can throw into it; a write that fails, hangs or finds the queue full costs the line, quietly (one fixed log line at most
 * for a failure; the audit log still has the latch and the re-arm). Only one write is ever in flight: after a write timed out, the file system
 * is not called again until that write has settled (a hung write holds one of the few threads Node's file calls share, and the kill switch
 * reads its key through the same ones), and the lines that come meanwhile are lost. Every lost line is counted, and the next line written is
 * preceded by a `gap` line (`reason: 'dropped'`, `count`), so a replay judges the run not clean. Nothing is written in a simulated run or when
 * main has no data folder. The answers carry the account's data: they stay in this local file and never reach a log (the log gets fixed phrases only).
 */
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { FetchLike } from '@improvedbroccoli/kalshi-keys';

export type MainRawEnvironment = 'production';

/** The few file system calls the recorder uses, so tests can inject a fake. */
export interface MainRawFs {
  mkdir(dir: string, options: { recursive: true }): Promise<unknown>;
  appendFile(file: string, data: string): Promise<void>;
}

export const nodeMainRawFs: MainRawFs = {
  mkdir: (dir, options) => mkdir(dir, options),
  appendFile: (file, data) => appendFile(file, data, 'utf8'),
};

export interface MainRawRecorderOptions {
  /** The data folder (the folder that holds one folder per environment); undefined when main has none: nothing is written. */
  dataRoot: string | undefined;
  environment: MainRawEnvironment;
  /** A simulated run (IMPROVEDBROCCOLI_SYNTHETIC): nothing is written. */
  synthetic: boolean;
  /** Milliseconds since the epoch. Default `Date.now`. */
  now?: () => number;
  fs?: MainRawFs;
  /** A fixed phrase for the log: never a line's contents or a path. */
  log?: (line: string) => void;
  /** The longest one write is waited for before its line is given up and the next goes. Default 5000. */
  writeTimeoutMs?: number;
  /** The longest `stop()` waits for the lines still being written, and then again for its own line. Default 1000. */
  stopWaitMs?: number;
  /** The most lines held while a write is slow or failing; beyond it the oldest are lost. Default 100. */
  maxPendingLines?: number;
}

export interface MainRawRecorder {
  /** Whether it writes at all (false in a simulated run, or with no data folder). */
  readonly enabled: boolean;
  /**
   * Wraps a fetch so each exchange is recorded after it has returned or failed. The caller gets exactly the answer, or the error, it
   * would have had, at the same time (the answer's text is read once, by the caller, and recorded as read). A disabled recorder returns
   * the fetch as it is.
   */
  wrapFetch(inner: FetchLike): FetchLike;
  /** Writes `stop` (if anything was written this run) after the lines in flight: it waits at most `stopWaitMs` for them and `stopWaitMs` for its own write. Never rejects. */
  stop(): Promise<void>;
}

/** One exchange, as `record` takes it (the core's order-path `RestLine`, with the same fields). */
interface MainRestLine {
  /** When the request was sent (ms); the line's `t` is `atMs + ms`, the time the answer's text was read. */
  atMs: number;
  method: string;
  path: string;
  req?: string;
  status: number;
  m?: string;
  err?: 'network' | 'aborted';
  ms: number;
}

interface Entry {
  /** The line's own time (its `t`). */
  t: number;
  file: string;
  text: string;
  isStart: boolean;
}

const DAY_MS = 86_400_000;
const MAX_T = 253_402_300_799_999;
const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'DELETE']);

const validT = (t: number): boolean => Number.isFinite(t) && t >= 0 && t <= MAX_T;
const lineOf = (obj: Record<string, unknown>): string => `${JSON.stringify(obj)}\n`;

/** The URL's path and query without the scheme and host, or undefined for one that is neither a URL nor a path. */
function pathOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url.startsWith('/') ? url.split('#')[0] : undefined;
  }
}

/** A fixed word for a failure: an abort or a timeout is `aborted`, anything else `network`. Nothing of the error's text is kept. */
function whyFailed(err: unknown, signal: AbortSignal | undefined): 'network' | 'aborted' {
  try {
    const nameOf = (e: unknown): unknown => (e && typeof e === 'object' ? (e as { name?: unknown }).name : undefined);
    const isAbort = (e: unknown): boolean => nameOf(e) === 'AbortError' || nameOf(e) === 'TimeoutError';
    const cause = err && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
    return isAbort(err) || isAbort(cause) || signal?.aborted === true ? 'aborted' : 'network';
  } catch {
    return 'network';
  }
}

export function createMainRawRecorder(o: MainRawRecorderOptions): MainRawRecorder {
  const enabled = !o.synthetic && typeof o.dataRoot === 'string' && o.dataRoot !== '' && o.environment === 'production';
  if (!enabled) {
    return { enabled: false, wrapFetch: (inner) => inner, stop: () => Promise.resolve() };
  }

  const rawDir = path.join(o.dataRoot as string, o.environment, 'raw');
  const nowFn = o.now ?? Date.now;
  const fsApi = o.fs ?? nodeMainRawFs;
  const writeTimeoutMs = o.writeTimeoutMs ?? 5000;
  const stopWaitMs = o.stopWaitMs ?? 1000;
  const maxPending = Math.max(1, o.maxPendingLines ?? 100);

  const log = (text: string): void => {
    try {
      o.log?.(text);
    } catch {
      // a failing log must not matter
    }
  };

  const queue: Entry[] = [];
  let pumping: Promise<void> | undefined;
  let startQueued = false;
  let startWritten = false;
  let startEntry: Entry | undefined;
  let folderMade = false;
  let stopped = false;
  let failing = false;
  /** A write that timed out has not settled yet: the file system is not called again until it has. */
  let hung = false;
  /** Lines lost and not yet written as a `gap` line. */
  let droppedCount = 0;
  /** Files an append failed on: the next append to them begins with a line break, so a cut-off line isn't glued to the next one. */
  const repair = new Set<string>();

  const safeNow = (): number => {
    try {
      const t = Math.trunc(nowFn());
      if (validT(t)) return t;
    } catch {
      // fall through
    }
    return Date.now();
  };

  /** The file of a time's UTC day. `t` is a valid time. */
  const fileFor = (t: number): string => {
    const day = new Date(Math.floor(t / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
    return path.join(rawDir, `${day}.main.jsonl`);
  };

  const entry = (t: number, obj: Record<string, unknown>, isStart = false): Entry => ({ t, file: fileFor(t), text: lineOf(obj), isStart });

  /** Waits for a promise for at most `ms`; true if it settled in time (a rejection counts as a failure, not a throw). */
  const settledIn = async (p: Promise<unknown>, ms: number): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([p.then(() => true as const), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  };

  const noteFailure = (): void => {
    if (!failing) {
      failing = true;
      log('main raw recorder: a line could not be written and is lost');
    }
  };

  /** One append (the folder made first, once). Throws on a failure. */
  const writeOne = async (e: Entry): Promise<void> => {
    if (!folderMade) {
      await fsApi.mkdir(rawDir, { recursive: true });
      folderMade = true;
    }
    const prefix = repair.has(e.file) ? '\n' : '';
    try {
      await fsApi.appendFile(e.file, prefix + e.text);
    } catch (err) {
      repair.add(e.file);
      throw err;
    }
    repair.delete(e.file);
  };

  /**
   * Writes one entry within the write timeout; false for a failure, a timeout, or a write still in flight from before (the file system is
   * not called then). The caller counts the line lost. A write that timed out and lands later still counts as written for the `start`
   * (so it isn't written twice).
   */
  const writeWithin = async (e: Entry): Promise<boolean> => {
    if (hung) return false;
    const p = writeOne(e);
    let pending = true;
    p.then(
      () => {
        pending = false;
        hung = false;
        if (e.isStart) startWritten = true;
      },
      () => {
        pending = false;
        hung = false;
      },
    );
    let ok = false;
    try {
      ok = await settledIn(p, writeTimeoutMs);
    } catch {
      ok = false;
    }
    if (!ok && pending) hung = true;
    if (ok) {
      if (failing) {
        failing = false;
        log('main raw recorder: writing works again');
      }
      if (e.isStart) startWritten = true;
    } else {
      noteFailure();
    }
    return ok;
  };

  /** A line that was not written, or never will be: counted for the `gap` line. A lost `start` is not (it is written again). */
  const lose = (e: Entry): void => {
    if (!e.isStart) droppedCount++;
    noteFailure();
  };

  /**
   * Writes an entry: the run's `start` first when its own write was lost, then the `gap` line for the lines lost so far (at the entry's own
   * time and in its file), then the entry. Never rejects. The count is taken off only when the gap line was written.
   */
  const writeFull = async (e: Entry): Promise<void> => {
    if (!e.isStart && startEntry !== undefined && !startWritten) await writeWithin(startEntry);
    if (!e.isStart && droppedCount > 0 && !hung) {
      const count = droppedCount;
      if (await writeWithin(entry(e.t, { t: e.t, k: 'gap', reason: 'dropped', count }))) droppedCount -= count;
    }
    if (!(await writeWithin(e))) lose(e);
  };

  /** Writes what is queued, one line at a time, in order. Never rejects. */
  const pump = (): void => {
    if (pumping !== undefined) return;
    // Started on a later turn, so `pumping` is set before the loop can finish.
    pumping = Promise.resolve().then(async () => {
      try {
        while (queue.length > 0) {
          await writeFull(queue.shift()!);
        }
      } catch {
        // never reached in practice
      } finally {
        pumping = undefined;
        if (queue.length > 0) pump();
      }
    });
  };

  const enqueue = (e: Entry): void => {
    queue.push(e);
    if (queue.length > maxPending) {
      // The oldest line that isn't the run's `start` is lost.
      const i = queue.findIndex((q) => !q.isStart);
      if (i >= 0) {
        queue.splice(i, 1);
        droppedCount++;
      }
      noteFailure();
    }
    pump();
  };

  /** Queues one exchange (and the run's `start` before the first). Never throws. */
  const record = (l: MainRestLine): void => {
    try {
      if (stopped) return;
      if (typeof l.atMs !== 'number' || typeof l.ms !== 'number' || !Number.isFinite(l.ms) || typeof l.status !== 'number' || !Number.isFinite(l.status)) return;
      if (!METHODS.has(l.method) || typeof l.path !== 'string') return;
      const raw = Math.trunc(l.atMs + l.ms);
      const t = validT(raw) ? raw : safeNow();
      if (!startQueued) {
        startQueued = true;
        // The start is no later than the first call's send time, so it is first in the merged order.
        const sent = Math.trunc(l.atMs);
        const st = validT(sent) && sent <= t ? sent : t;
        startEntry = entry(st, { t: st, k: 'start', env: o.environment, stream: 'main' }, true);
        enqueue(startEntry);
      }
      const obj: Record<string, unknown> = { t, k: 'rest', method: l.method, path: l.path, status: l.status, ms: l.ms };
      if (l.req !== undefined) obj.req = l.req;
      if (l.m !== undefined) obj.m = l.m;
      if (l.err !== undefined) obj.err = l.err;
      enqueue(entry(t, obj));
    } catch {
      // a line that can't be queued is lost; nothing else depends on it
    }
  };

  const wrapFetch = (inner: FetchLike): FetchLike => {
    return async (url, init) => {
      let atMs: number;
      try {
        atMs = safeNow();
      } catch {
        atMs = Date.now();
      }
      const p = pathOf(url);
      const method = init?.method;
      const req = typeof init?.body === 'string' ? init.body : undefined;
      const signal = init?.signal;
      const sinceSent = (): number => {
        try {
          return Math.max(0, safeNow() - atMs);
        } catch {
          return 0;
        }
      };
      const note = (status: number, m: string | undefined, err: 'network' | 'aborted' | undefined): void => {
        try {
          if (p === undefined || typeof method !== 'string') return;
          record({ atMs, method, path: p, ...(req === undefined ? {} : { req }), status, ...(m === undefined ? {} : { m }), ...(err === undefined ? {} : { err }), ms: sinceSent() });
        } catch {
          // never in the caller's way
        }
      };
      let res: Awaited<ReturnType<FetchLike>>;
      try {
        res = await inner(url, init);
      } catch (error) {
        note(0, undefined, whyFailed(error, signal));
        throw error;
      }
      const status = res.status;
      // A redirect's text is never read by the caller: it is recorded here, with no text.
      if (typeof status === 'number' && status >= 300 && status < 400) {
        note(status, undefined, undefined);
        return res;
      }
      let recorded = false;
      const once = (m: string | undefined): void => {
        if (recorded) return;
        recorded = true;
        note(status, m, undefined);
      };
      return {
        status,
        ok: res.ok,
        text: async () => {
          let text: string;
          try {
            text = await res.text();
          } catch (error) {
            once(undefined);
            throw error;
          }
          once(text);
          return text;
        },
      };
    };
  };

  const stop = async (): Promise<void> => {
    try {
      if (stopped) return;
      stopped = true;
      if (!startQueued) return; // nothing was written this run: no start, so no stop
      if (pumping !== undefined) await settledIn(pumping, stopWaitMs);
      const t = safeNow();
      await settledIn(writeFull(entry(t, { t, k: 'stop' })), stopWaitMs);
    } catch {
      // a stop that can't be written is lost
    }
  };

  return { enabled: true, wrapFetch, stop };
}
