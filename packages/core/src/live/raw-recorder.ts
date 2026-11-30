/**
 * The raw recorder: writes every WebSocket frame the live feed receives (before it is parsed) and every command it sends, plus the
 * connection's events, as JSON Lines, so any session can be replayed. The private stream's recorder also takes the order path's REST
 * answers (`rest`, step 10b: one line per HTTP exchange, never a request header); the public stream's recorder never writes one
 * (`rest` there counts the line as dropped). A `rest` line's `t` is the answer's time (`atMs + ms`: the send time is `t - ms`), the
 * time the line is queued, so `t` and the file's order agree. It takes the window's subscription messages too (`page`, KaDesk's decision 66; the public recorder never writes one). The format and the rules are in docs/raw-feed.md (KaDesk's D17).
 *
 * Lines are queued in memory (synchronously, cheaply: no parsing, `m` is never altered) and appended once a second and at a clean
 * stop, to the file of their own UTC day and stream: `<root>/<environment>/raw/YYYY-MM-DD.<stream>.jsonl`. A failed write keeps the
 * lines queued; past a bound (lines or bytes) the oldest are dropped, counted, and written as a `dropped` gap once writing works
 * again. Nothing here throws into its caller after construction, and the log gets counts and fixed phrases only: never a frame's
 * contents or a path.
 *
 * **Seven days are kept, rolling** (decision 21, which replaced KaDesk's decision 17's "kept forever"): at its start, and again whenever the
 * UTC day changes, the recorder deletes its own stream's day files whose day is more than `keepDays` (7) days before today's, one file at a
 * time, so every line is kept at least seven days. Only names of exactly this stream's form (`YYYY-MM-DD.<stream>.jsonl`, a real date) are
 * touched: the other stream's, main's (`.main.jsonl`) and anything else are left alone. The clock guard: while nothing of this stream from
 * before this start is within `keepDays` + 1 days of the clock's today, the files from before this start are kept, since a clock set that far
 * ahead at a start would delete them all (this run's own files are named by the clock under suspicion, so they don't vouch for it); this
 * run's own files are still cleaned up, so a run after a long pause doesn't keep everything it writes. The guard doesn't stop a smaller error,
 * or a jump ahead later in a run once the older files are gone. A clean-up that fails is tried again an hour later.
 */
import { appendFile, mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { RestLine } from '../kalshi/rest-recorder';
import type { RawEvent, RawFrame } from './feed';

export type RawEnvironment = 'production';
export type RawStream = 'public' | 'private';

/** The few file system calls the recorder uses, so tests can inject a fake. */
export interface RawFs {
  mkdir(dir: string, options: { recursive: true }): Promise<unknown>;
  appendFile(file: string, data: string): Promise<void>;
  /** The names (not paths) in a folder. */
  readdir(dir: string): Promise<string[]>;
  /**
   * The last `maxBytes` bytes of a file as text; `truncated` says the file was longer (so the text may start mid-line). Resolves
   * undefined for an empty file.
   */
  readTail(file: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | undefined>;
  /** Deletes a file: a day's file older than the days kept. */
  unlink(file: string): Promise<void>;
}

export interface RawRecorderOptions {
  /**
   * The data root (the folder that holds one folder per environment). Files go in `<root>/<environment>/raw/`, the same folder
   * layout as the storage's `marketDataDir(root, environment)`.
   */
  root: string;
  environment: RawEnvironment;
  stream: RawStream;
  /** Milliseconds since the epoch. Default `Date.now`. */
  now?: () => number;
  /** How often queued lines are written. Default 1000. */
  flushMs?: number;
  /** The most lines held while writing fails; beyond it the oldest are dropped. Default 200 000. */
  maxPendingLines?: number;
  /** The most characters of queued lines held while writing fails; beyond it the oldest are dropped. Default 64 MiB. */
  maxPendingBytes?: number;
  /** The most characters written to a file in one append (a bigger batch is written in slices). Default 4 MiB. */
  maxAppendBytes?: number;
  fs?: RawFs;
  /** A line for the log: counts and fixed phrases only. */
  log?: (line: string) => void;
  /** A day's file is deleted once its UTC day is more than this many days before today's. Default 7 (decision 21). */
  keepDays?: number;
}

export interface RawRecorderStats {
  /** Lines appended to files (every kind, the recorder's own included). */
  linesWritten: number;
  /** Lines thrown away because writing kept failing and the queue was full (or that were lost unwritten). */
  linesDropped: number;
  /** Appends (or the start's look at the folder) that failed. */
  writeFailures: number;
  /** Lines waiting to be written (a batch being written included). */
  linesQueued: number;
}

/** How much of the end of the previous file `start` reads to find its last line. */
const TAIL_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;
/** The days kept by default: every line at least seven days (decision 21). */
export const RAW_KEEP_DAYS = 7;
/** After a clean-up that failed, the next try. */
const PRUNE_RETRY_MS = 3_600_000;
/** The latest time with a four-digit year, 9999-12-31T23:59:59.999Z. Times outside 0..MAX_T are replaced by the clock's. */
const MAX_T = 253_402_300_799_999;

export const nodeRawFs: RawFs = {
  mkdir: (dir, options) => mkdir(dir, options),
  appendFile: (file, data) => appendFile(file, data, 'utf8'),
  readdir: (dir) => readdir(dir),
  unlink: (file) => unlink(file),
  async readTail(file, maxBytes) {
    const fh = await open(file, 'r');
    try {
      const { size } = await fh.stat();
      if (size === 0) return undefined;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const { bytesRead } = await fh.read(buf, got, len - got, size - len + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      return { text: buf.subarray(0, got).toString('utf8'), truncated: size > len };
    } finally {
      await fh.close();
    }
  },
};

interface Entry {
  file: string;
  t: number;
  text: string;
}

/** What the feed's hook may give for an event: `RawEvent`, with the ping the recorder writes whether or not the feed's type lists it. */
type EventIn = RawEvent | { kind: 'ping'; atMs: number; connection: number };

const line = (obj: Record<string, unknown>): string => `${JSON.stringify(obj)}\n`;

const validT = (t: number): boolean => Number.isFinite(t) && t >= 0 && t <= MAX_T;

const REST_METHODS: ReadonlySet<unknown> = new Set(['GET', 'POST', 'PUT', 'DELETE']);
const REST_ERRS: ReadonlySet<unknown> = new Set(['network', 'aborted']);

/** Whether a REST line has the right type in every field (an absent optional field is fine, a wrong-typed one is not). */
function wellFormedRest(l: RestLine): boolean {
  if (typeof l !== 'object' || l === null) return false;
  return (
    typeof l.atMs === 'number' &&
    REST_METHODS.has(l.method) &&
    typeof l.path === 'string' &&
    typeof l.status === 'number' &&
    Number.isFinite(l.status) &&
    typeof l.ms === 'number' &&
    Number.isFinite(l.ms) &&
    (l.req === undefined || typeof l.req === 'string') &&
    (l.m === undefined || typeof l.m === 'string') &&
    (l.err === undefined || REST_ERRS.has(l.err))
  );
}

export class RawRecorder {
  private readonly rawDir: string;
  private readonly environment: RawEnvironment;
  private readonly stream: RawStream;
  private readonly nowFn: () => number;
  private readonly flushMs: number;
  private readonly maxPending: number;
  private readonly maxBytes: number;
  private readonly maxAppend: number;
  private readonly fs: RawFs;
  private readonly logFn: ((line: string) => void) | undefined;

  private queue: Entry[] = [];
  /** Index of the oldest live entry in `queue` (the front is dropped by moving this, not by shifting). */
  private head = 0;
  /** Characters of the live entries in `queue`. */
  private queueBytes = 0;
  /** Entries taken out of `queue` for a write in progress (counted apart from the bound: that batch was bounded when taken). */
  private inflight = 0;
  private running: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private startPromise: Promise<void> | undefined;
  private started = false;
  private stopped = false;
  private stopPromise: Promise<void> | undefined;
  private failing = false;
  private dropping = false;
  /** Files whose last line may be cut off (by a crash, or a failed append): the next append to them starts with a newline. */
  private readonly repair = new Set<string>();
  /** Files an append failed on, with the latest time of the lines in the failed batch: the next append writes a `write-failed` gap. */
  private readonly failedTo = new Map<string, number>();

  private droppedUnreported = 0;
  private droppedFirstT = 0;
  private written = 0;
  private dropped = 0;
  private failures = 0;

  private readonly keepDays: number;
  /** The UTC day (days since the epoch) of this start, the day the last clean-up of old files was for, and when a failed one is tried again. */
  private startDay = Number.NaN;
  private prunedDay = Number.NaN;
  private pruneRetryAtMs = Number.POSITIVE_INFINITY;
  private pruning: Promise<void> | undefined;
  private pruneFailing = false;
  private pruneSkipped = false;

  /** The UTC day last used for a file name: its start and end (ms) and the path. */
  private dayStart = Number.NaN;
  private dayEnd = Number.NaN;
  private dayFile = '';

  constructor(options: RawRecorderOptions) {
    if (options.environment !== 'production') {
      throw new Error('raw recorder: unknown environment');
    }
    if (options.stream !== 'public' && options.stream !== 'private') {
      throw new Error('raw recorder: unknown stream');
    }
    this.rawDir = path.join(options.root, options.environment, 'raw');
    this.environment = options.environment;
    this.stream = options.stream;
    this.nowFn = options.now ?? Date.now;
    this.flushMs = options.flushMs ?? 1000;
    this.maxPending = Math.max(1, options.maxPendingLines ?? 200_000);
    this.maxBytes = Math.max(1, options.maxPendingBytes ?? 64 * 1024 * 1024);
    this.maxAppend = Math.max(1, options.maxAppendBytes ?? 4 * 1024 * 1024);
    this.fs = options.fs ?? nodeRawFs;
    this.logFn = options.log;
    const keep = options.keepDays ?? RAW_KEEP_DAYS;
    this.keepDays = Number.isSafeInteger(keep) && keep >= 1 ? keep : RAW_KEEP_DAYS;
  }

  /**
   * Makes the folder, marks an unclean end of the previous file, writes `start`, and starts the flush timer. Never rejects. A second
   * call gives the first call's result and writes nothing more; after `stop` it does nothing.
   */
  start(): Promise<void> {
    if (this.startPromise !== undefined) return this.startPromise;
    if (this.stopped) return Promise.resolve();
    this.startPromise = this.doStart().catch(() => {
      this.noteFailure();
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    const head: Entry[] = [];
    const t = this.safeNow();
    this.startDay = Math.floor(t / DAY_MS);
    let folderOk = false;
    try {
      await this.fs.mkdir(this.rawDir, { recursive: true });
      folderOk = true;
    } catch {
      this.noteFailure();
    }
    if (folderOk) {
      const unclean = await this.findUncleanStop();
      if (unclean !== undefined) {
        head.push(this.entry(t, { t, k: 'gap', reason: 'unclean-stop', ...(unclean.from === undefined ? {} : { from: unclean.from }) }));
      }
    }
    head.push(this.entry(t, { t, k: 'start', env: this.environment, stream: this.stream }));
    // The recorder's own lines come before any frame queued while it was looking at the folder.
    const rest = this.queue.slice(this.head);
    this.queue = head.concat(rest);
    this.head = 0;
    this.queueBytes = this.queue.reduce((n, e) => n + e.text.length, 0);
    this.started = true;
    if (!this.stopped) {
      this.timer = setInterval(() => {
        if (this.running === undefined) void this.flush();
        this.maybePrune();
      }, this.flushMs);
      this.timer.unref();
    }
    await this.flush();
    if (folderOk) this.maybePrune();
  }

  /** Queues a frame received or a command sent. Never throws. */
  frame(f: RawFrame): void {
    if (this.stopped) return;
    try {
      const t = this.time(f.atMs);
      const obj: Record<string, unknown> = { t, k: f.direction === 'out' ? 'out' : 'in', c: f.connection, m: f.data };
      if (f.binary === true) obj.b = true;
      this.enqueue(this.entry(t, obj));
    } catch {
      this.lost(1);
    }
  }

  /** Queues a connection event. Never throws. */
  event(e: EventIn): void {
    if (this.stopped) return;
    try {
      const t = this.time(e.atMs);
      let obj: Record<string, unknown>;
      switch (e.kind) {
        case 'open':
          obj = { t, k: 'open', c: e.connection };
          break;
        case 'close':
          obj = { t, k: 'close', c: e.connection, ...(e.code === undefined ? {} : { code: e.code }) };
          break;
        case 'gap':
          obj = { t, k: 'gap', reason: 'seq', c: e.connection, sid: e.sid, expected: e.expected, got: e.got };
          break;
        case 'ping':
          obj = { t, k: 'ping', c: e.connection };
          break;
        default:
          return;
      }
      this.enqueue(this.entry(t, obj));
    } catch {
      this.lost(1);
    }
  }

  /**
   * Queues one HTTP exchange of the order path (step 10b): `{ t, k: 'rest', method, path, status, ms }` and, when given, `req`, `m`
   * and `err`; nothing else of the line is written. `t` is the answer's time, `atMs + ms` (the moment its text was read; the send
   * time is `t - ms`), so it agrees with the file's order and the UTC day file. Only the private stream's recorder takes it: on any
   * other stream nothing is written and the line is counted as dropped. A line with a wrong type in any field is dropped and
   * counted. Never throws.
   */
  rest(l: RestLine): void {
    if (this.stopped) return;
    try {
      if (this.stream !== 'private' || !wellFormedRest(l)) {
        this.lost(1);
        return;
      }
      const t = this.time(l.atMs + l.ms);
      const obj: Record<string, unknown> = { t, k: 'rest', method: l.method, path: l.path, status: l.status, ms: l.ms };
      if (l.req !== undefined) obj.req = l.req;
      if (l.m !== undefined) obj.m = l.m;
      if (l.err !== undefined) obj.err = l.err;
      this.enqueue(this.entry(t, obj));
    } catch {
      this.lost(1);
    }
  }

  /**
   * Queues one subscription message of the window (KaDesk's decision 66): `{ t, k: 'page', m }`, `m` the message's text as given. `t` is the clock's time, taken when the
   * message is queued. Only the private stream's recorder takes it: on any other stream nothing is written and the line is counted as dropped. A text that is not a
   * string is dropped and counted. Never throws.
   */
  page(m: string): void {
    if (this.stopped) return;
    try {
      if (this.stream !== 'private' || typeof m !== 'string') {
        this.lost(1);
        return;
      }
      const t = this.safeNow();
      this.enqueue(this.entry(t, { t, k: 'page', m }));
    } catch {
      this.lost(1);
    }
  }

  /** Appends the queued lines, one call per file (in slices when big), in order. One flush at a time. Never rejects. */
  flush(): Promise<void> {
    if (!this.started) return Promise.resolve();
    const prev = this.running;
    const p: Promise<void> = (prev === undefined ? this.writeQueued() : prev.then(() => this.writeQueued())).then(() => {
      if (this.running === p) this.running = undefined;
    });
    this.running = p;
    return p;
  }

  /**
   * Stops the timer, flushes, and writes `stop`; before `start` has finished it waits for it, then stops. Idempotent. Frames and
   * events after it are ignored. Never rejects.
   */
  stop(): Promise<void> {
    if (this.stopPromise !== undefined) return this.stopPromise;
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.stopPromise = (async () => {
      if (this.startPromise !== undefined) await this.startPromise;
      if (this.timer !== undefined) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
      if (!this.started) return;
      await this.flush();
      try {
        const t = this.safeNow();
        this.enqueue(this.entry(t, { t, k: 'stop' }));
      } catch {
        this.lost(1);
      }
      await this.flush();
    })();
    return this.stopPromise;
  }

  stats(): RawRecorderStats {
    return { linesWritten: this.written, linesDropped: this.dropped, writeFailures: this.failures, linesQueued: this.queue.length - this.head + this.inflight };
  }

  // ---- internals ----

  /** The clock's time, or `Date.now()` when the clock throws or gives something that is not a time. */
  private safeNow(): number {
    try {
      const t = Math.trunc(this.nowFn());
      if (validT(t)) return t;
    } catch {
      // fall through
    }
    return Date.now();
  }

  private time(atMs: number): number {
    const t = Math.trunc(atMs);
    return validT(t) ? t : this.safeNow();
  }

  /** The file of a time's UTC day, the last one's path being reused. `t` is a valid time. */
  private fileFor(t: number): string {
    if (t >= this.dayStart && t < this.dayEnd) return this.dayFile;
    const start = Math.floor(t / DAY_MS) * DAY_MS;
    const day = new Date(start).toISOString().slice(0, 10);
    this.dayFile = path.join(this.rawDir, `${day}.${this.stream}.jsonl`);
    this.dayStart = start;
    this.dayEnd = start + DAY_MS;
    return this.dayFile;
  }

  private entry(t: number, obj: Record<string, unknown>): Entry {
    return { file: this.fileFor(t), t, text: line(obj) };
  }

  private enqueue(e: Entry): void {
    this.queue.push(e);
    this.queueBytes += e.text.length;
    this.trim(true);
  }

  /** Drops the oldest queued lines (not those being written) while the queue is past either bound; `keepLast` keeps the newest. */
  private trim(keepLast: boolean): void {
    const floor = keepLast ? 1 : 0;
    let n = 0;
    let bytes = this.queueBytes;
    const count = this.queue.length - this.head;
    while (count - n > floor && (count - n > this.maxPending || bytes > this.maxBytes)) {
      const e = this.queue[this.head + n]!;
      if (this.droppedUnreported + n === 0 || e.t < this.droppedFirstT) this.droppedFirstT = e.t;
      bytes -= e.text.length;
      n += 1;
    }
    if (n === 0) return;
    this.head += n;
    this.queueBytes = bytes;
    this.droppedUnreported += n;
    this.dropped += n;
    if (!this.dropping) {
      this.dropping = true;
      this.log('raw recorder: dropping lines, the queue is full');
    }
    if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
  }

  private lost(n: number): void {
    this.dropped += n;
  }

  private log(text: string): void {
    try {
      this.logFn?.(text);
    } catch {
      // a failing log must not matter
    }
  }

  private noteFailure(): void {
    this.failures += 1;
    if (!this.failing) {
      this.failing = true;
      this.log('raw recorder: writing failed, lines are kept for the next try');
    }
  }

  /**
   * Looks at the end of the newest non-empty file of this stream. Undefined: nothing to mark. A folder or file that can't be read
   * gives a mark with no `from`, as does a file whose last whole line can't be found.
   */
  private async findUncleanStop(): Promise<{ from: number | undefined } | undefined> {
    let names: string[];
    try {
      names = await this.fs.readdir(this.rawDir);
    } catch {
      this.noteFailure();
      return { from: undefined };
    }
    const suffix = `.${this.stream}.jsonl`;
    const mine = names.filter((n) => n.length === 10 + suffix.length && n.endsWith(suffix) && /^\d{4}-\d{2}-\d{2}$/.test(n.slice(0, 10))).sort().reverse();
    for (const name of mine) {
      const file = path.join(this.rawDir, name);
      let tail: { text: string; truncated: boolean } | undefined;
      try {
        tail = await this.fs.readTail(file, TAIL_BYTES);
      } catch {
        this.noteFailure();
        return { from: undefined };
      }
      if (tail === undefined || tail.text.length === 0) continue; // an empty file says nothing: look at the one before
      const lines = tail.text.split('\n');
      const partial = lines.pop() !== ''; // after the last newline: empty, or a line the crash cut off
      if (partial) this.repair.add(file);
      if (tail.truncated) lines.shift(); // the first piece may be the end of a longer line
      let last: { k?: unknown; t?: unknown } | undefined;
      for (let i = lines.length - 1; i >= 0 && last === undefined; i--) {
        try {
          const o: unknown = JSON.parse(lines[i]!);
          if (typeof o === 'object' && o !== null && typeof (o as { t?: unknown }).t === 'number') last = o as { k?: unknown; t?: unknown };
        } catch {
          // a damaged line: look at the one before
        }
      }
      if (last !== undefined && last.k === 'stop' && !partial) return undefined;
      return { from: last === undefined ? undefined : (last.t as number) };
    }
    return undefined;
  }

  /** Starts a clean-up of old day files when today's has not had one (or a failed one is due again), unless one runs. Never throws. */
  private maybePrune(): void {
    if (this.stopped || this.pruning !== undefined || !Number.isFinite(this.startDay)) return;
    const now = this.safeNow();
    const today = Math.floor(now / DAY_MS);
    if (today === this.prunedDay && now < this.pruneRetryAtMs) return;
    this.prunedDay = today;
    this.pruneRetryAtMs = Number.POSITIVE_INFINITY;
    const run = this.prune(today).then(
      (ok) => {
        if (!ok) this.pruneRetryAtMs = now + PRUNE_RETRY_MS;
      },
      () => {
        this.pruneRetryAtMs = now + PRUNE_RETRY_MS;
      },
    );
    this.pruning = run.finally(() => {
      this.pruning = undefined;
    });
  }

  /**
   * Deletes this stream's day files more than `keepDays` before `today` (UTC days since the epoch), oldest first, one at a time. False when
   * the folder couldn't be read or a delete failed (said once until a clean-up goes through). Nothing is deleted under the clock guard.
   */
  private async prune(today: number): Promise<boolean> {
    let names: string[];
    try {
      names = await this.fs.readdir(this.rawDir);
    } catch {
      return this.pruneFailed();
    }
    const suffix = `.${this.stream}.jsonl`;
    const files: { name: string; day: number }[] = [];
    for (const name of names) {
      if (typeof name !== 'string' || name.length !== 10 + suffix.length || !name.endsWith(suffix)) continue;
      const ymd = name.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) continue;
      const ms = Date.parse(`${ymd}T00:00:00.000Z`);
      if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== ymd) continue; // not a real date
      files.push({ name, day: ms / DAY_MS });
    }
    let newestBefore = Number.NEGATIVE_INFINITY;
    for (const f of files) if (f.day < this.startDay && f.day > newestBefore) newestBefore = f.day;
    // The clock guard (see the header): the files from before this start are kept, this run's own still roll.
    const guarded = Number.isFinite(newestBefore) && today - newestBefore > this.keepDays + 1;
    if (guarded && !this.pruneSkipped) this.log(`raw recorder: ${this.stream} day files from before this start kept: none is within ${this.keepDays + 1} days of the clock`);
    this.pruneSkipped = guarded;
    const old = files.filter((f) => f.day < today - this.keepDays && (!guarded || f.day >= this.startDay)).sort((a, b) => a.day - b.day);
    let deleted = 0;
    let failed = false;
    for (const f of old) {
      if (this.stopped) break;
      try {
        await this.fs.unlink(path.join(this.rawDir, f.name));
        deleted += 1;
      } catch {
        failed = true;
      }
    }
    if (deleted > 0) this.log(`raw recorder: ${deleted} ${this.stream} day file(s) older than ${this.keepDays} days deleted`);
    if (failed) return this.pruneFailed();
    this.pruneFailing = false;
    return true;
  }

  private pruneFailed(): false {
    if (!this.pruneFailing) this.log(`raw recorder: an old ${this.stream} day file could not be deleted; trying again in an hour`);
    this.pruneFailing = true;
    return false;
  }

  /** Never rejects. */
  private async writeQueued(): Promise<void> {
    const batch = this.queue.slice(this.head);
    this.queue = [];
    this.head = 0;
    this.queueBytes = 0;
    this.inflight = batch.length;
    const droppedAtStart = this.dropped;
    let gap: Entry | undefined;
    let gapCount = 0;
    const gapFirstT = this.droppedFirstT;
    if (this.droppedUnreported > 0) {
      gapCount = this.droppedUnreported;
      this.droppedUnreported = 0;
      try {
        gap = this.entry(gapFirstT, { t: gapFirstT, k: 'gap', reason: 'dropped', count: gapCount });
        batch.unshift(gap);
      } catch {
        gap = undefined;
      }
    }
    const real = batch.length - (gap === undefined ? 0 : 1);
    let writtenReal = 0;
    let requeued = false;
    try {
      const groups = new Map<string, Entry[]>();
      for (const e of batch) {
        const g = groups.get(e.file);
        if (g === undefined) groups.set(e.file, [e]);
        else g.push(e);
      }
      const back: Entry[] = [];
      let gapFailed = false;
      let anyFailed = false;
      for (const [file, entries] of groups) {
        let i = 0;
        while (i < entries.length) {
          let j = i;
          let size = 0;
          while (j < entries.length && (j === i || size + entries[j]!.text.length <= this.maxAppend)) {
            size += entries[j]!.text.length;
            j += 1;
          }
          const slice = entries.slice(i, j);
          let prefix = '';
          let extra = 0;
          const failedTo = this.failedTo.get(file);
          if (this.repair.has(file) || failedTo !== undefined) prefix = '\n';
          if (failedTo !== undefined) {
            // Lines up to `to` may be in the file twice, or one of them cut off.
            prefix += line({ t: slice[0]!.t, k: 'gap', reason: 'write-failed', to: failedTo });
            extra = 1;
          }
          try {
            await this.fs.appendFile(file, prefix + slice.map((e) => e.text).join(''));
            this.repair.delete(file);
            this.failedTo.delete(file);
            this.written += slice.length + extra;
            writtenReal += slice.length - (gap !== undefined && slice.includes(gap) ? 1 : 0);
          } catch {
            this.noteFailure();
            anyFailed = true;
            this.repair.add(file);
            this.failedTo.set(file, Math.max(failedTo ?? 0, slice[slice.length - 1]!.t));
            for (const e of entries.slice(i)) {
              if (e === gap) gapFailed = true;
              else back.push(e);
            }
            break;
          }
          i = j;
        }
      }
      if (!anyFailed && this.failing) {
        this.failing = false;
        this.log('raw recorder: writing works again');
      }
      if (gapFailed) {
        this.droppedFirstT = gapFirstT; // older than anything dropped while the gap was being written
        this.droppedUnreported += gapCount;
      }
      this.queue = back.concat(this.queue.slice(this.head));
      this.head = 0;
      this.queueBytes += back.reduce((n, e) => n + e.text.length, 0);
      this.inflight = 0;
      requeued = true;
      this.trim(false);
      if (this.dropping && !anyFailed && this.dropped === droppedAtStart) {
        this.dropping = false;
        this.log('raw recorder: no longer dropping lines');
      }
    } catch {
      // never reached in practice; whatever is left of the batch is lost, not thrown
      this.inflight = 0;
      if (!requeued) this.lost(real - writtenReal);
      this.noteFailure();
    }
  }
}
