/**
 * Main's log file (docs/desktop.md, "The log file"): every line main prints to its terminal is also appended to a daily file the owner
 * follows with CMTrace.exe, `%LOCALAPPDATA%\improvedbroccoli\logs\improvedbroccoli-YYYY-MM-DD.log` (the local day), in CMTrace's line format
 * (`<![LOG[message]LOG]!><time="HH:mm:ss.fff+300" date="MM-dd-yyyy" component="main" context="" type="1" thread="<pid>" file="">`, CRLF
 * line endings). Nothing is written in a simulated run (IMPROVEDBROCCOLI_SYNTHETIC) or when there is no LOCALAPPDATA, the same discipline as main's
 * raw recorder (main-raw-recorder.ts). It holds the lines main prints and nothing else: event lines, never account data.
 *
 * Which lines reach the terminal: main's own `[main] ...` lines and the `[core] ...` diagnostics main prints for the core's messages (the
 * core's own log lines are sent to main as diagnostics, packages/core/src/core-log.ts) are all console calls, so `teeConsole` tees
 * `console.log`, `console.error`, `console.warn` and `console.info`. Nothing written straight to the process's stdout or stderr (an uncaught
 * exception's report, a native module's output) is covered.
 *
 * It must never hold anything up (the kill switch, the hotkey and a quit never wait on it): `write` only queues, one append is in flight
 * at a time, the queue is bounded, and a write that fails, or a line that finds the queue full, is dropped and counted; the next write that
 * works begins with one `log file: <n> lines dropped` entry. At most one line about a failure goes to the terminal per run. A day change
 * opens the next day's file. Retention runs only through the same one-at-a-time pump as the appends. Files older than `keepDays` (30) are deleted at start and at each day change, by the date in the exact name
 * `improvedbroccoli-YYYY-MM-DD.log` only; nothing else in the folder is touched.
 */
import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { format } from 'node:util';

export type LogComponent = 'main' | 'core';

/** The few file system calls the log file uses, so tests can inject a fake. */
export interface LogFs {
  mkdir(dir: string, options: { recursive: true }): Promise<unknown>;
  appendFile(file: string, data: string): Promise<void>;
  readdir(dir: string): Promise<string[]>;
  unlink(file: string): Promise<void>;
}

export const nodeLogFs: LogFs = {
  mkdir: (dir, options) => mkdir(dir, options),
  appendFile: (file, data) => appendFile(file, data, 'utf8'),
  readdir: (dir) => readdir(dir),
  unlink: (file) => unlink(file),
};

/**
 * The words that set an entry's type in CMTrace (case-insensitive, whole words): an error (type 3) when the message has one of the first
 * list, else a warning (type 2) when it has one of the second, else information (type 1).
 */
export const SEVERITY_WORDS = {
  error: ['failed', 'could not', 'error', 'unreadable', 'damaged', 'crashed', 'unresponsive', 'giving up'],
  warning: ['refused', 'refusing', 'latched', 'stale', 'gap', 'missed', 'trying again', 'retry', 'problem', 'did not'],
} as const;

const wordsPattern = (words: readonly string[]): RegExp => new RegExp(`\\b(?:${words.join('|')})\\b`, 'i');
const ERROR_RE = wordsPattern(SEVERITY_WORDS.error);
const WARNING_RE = wordsPattern(SEVERITY_WORDS.warning);
/** "not latched" is the good state, not a warning: it is taken out before the warning words are looked for. */
const NOT_LATCHED_RE = /\bnot latched\b/gi;

/** CMTrace's type for a message: 3 error, 2 warning, 1 information. */
export function severityOf(message: string): 1 | 2 | 3 {
  if (ERROR_RE.test(message)) return 3;
  if (WARNING_RE.test(message.replace(NOT_LATCHED_RE, ''))) return 2;
  return 1;
}

const CLOSING_MARKER = ']LOG]!>';

/** A message safe inside one CMTrace line: newlines become spaces, and the closing marker loses its `>`. */
export function safeMessage(message: string): string {
  let m = message.replace(/\r\n|\r|\n/g, ' ');
  while (m.includes(CLOSING_MARKER)) m = m.split(CLOSING_MARKER).join(']LOG]!');
  return m;
}

const p2 = (n: number): string => String(n).padStart(2, '0');
const p3 = (n: number): string => String(n).padStart(3, '0');

/** The local day of a date, `YYYY-MM-DD` (the file's name). */
export function dayOf(d: Date): string {
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** The bias as CMTrace writes it: a sign and the minutes of the time zone's offset (US Eastern standard time, getTimezoneOffset() 300, is `+300`). */
export function biasOf(offsetMinutes: number): string {
  return `${offsetMinutes < 0 ? '-' : '+'}${Math.abs(Math.trunc(offsetMinutes))}`;
}

/** One entry in CMTrace's format, without the line ending. */
export function formatEntry(o: { message: string; component: LogComponent; at: Date; pid: number; offsetMinutes: number }): string {
  const { at } = o;
  const time = `${p2(at.getHours())}:${p2(at.getMinutes())}:${p2(at.getSeconds())}.${p3(at.getMilliseconds())}${biasOf(o.offsetMinutes)}`;
  const date = `${p2(at.getMonth() + 1)}-${p2(at.getDate())}-${at.getFullYear()}`;
  return `<![LOG[${safeMessage(o.message)}]LOG]!><time="${time}" date="${date}" component="${o.component}" context="" type="${severityOf(o.message)}" thread="${o.pid}" file="">`;
}

const FILE_NAME_RE = /^improvedbroccoli-(\d{4})-(\d{2})-(\d{2})\.log$/;
const DAY_MS = 86_400_000;

/** The folder: `%LOCALAPPDATA%\improvedbroccoli\logs`, or undefined when LOCALAPPDATA is missing or empty (then no file is written). */
export function improvedbroccoliLogDir(env: Record<string, string | undefined>): string | undefined {
  const base = env.LOCALAPPDATA;
  return typeof base === 'string' && base !== '' ? path.join(base, 'improvedbroccoli', 'logs') : undefined;
}

export interface LogFileOptions {
  /** The folder of the daily files; undefined when there is none: nothing is written. */
  dir: string | undefined;
  /** A simulated run (IMPROVEDBROCCOLI_SYNTHETIC): nothing is written. */
  synthetic: boolean;
  /** Milliseconds since the epoch. Default `Date.now`. */
  now?: () => number;
  /** The process ID written as each entry's thread. Default `process.pid`. */
  pid?: number;
  /** Files whose date is more than this many days before today are deleted. Default 30. */
  keepDays?: number;
  fs?: LogFs;
  /** The time zone's offset in minutes for a date, as `Date.prototype.getTimezoneOffset()` gives it (the default). */
  timezoneOffset?: (d: Date) => number;
  /** The most lines held while a write is slow or failing; a line that finds the queue full is lost. Default 1000. */
  maxQueuedLines?: number;
  /** The one line about a failure (a fixed phrase, never a path or a line's contents), for the terminal. */
  log?: (line: string) => void;
}

export interface LogFile {
  /** Whether it writes at all (false in a simulated run, or with no folder). */
  readonly enabled: boolean;
  /**
   * Queues one line as it was printed. Its component is its prefix (`[main] ` or `[core] `, left out of the message), else `fallback`. A line
   * with nothing but spaces is not written. Never throws and never waits.
   */
  write(printed: string, fallback?: LogComponent): void;
  /** Waits for the queued lines to be written, at most `maxMs` (default 1000). Never rejects. */
  flush(maxMs?: number): Promise<void>;
}

export function createLogFile(o: LogFileOptions): LogFile {
  const dir = o.dir;
  if (o.synthetic || typeof dir !== 'string' || dir === '') {
    return { enabled: false, write: () => undefined, flush: () => Promise.resolve() };
  }

  const nowFn = o.now ?? Date.now;
  const pid = o.pid ?? process.pid;
  const keepDays = o.keepDays ?? 30;
  const fsApi = o.fs ?? nodeLogFs;
  const offsetOf = o.timezoneOffset ?? ((d: Date) => d.getTimezoneOffset());
  const maxQueued = Math.max(1, o.maxQueuedLines ?? 1000);

  interface Queued {
    seq: number;
    day: string;
    at: Date;
    text: string;
  }
  const queue: Queued[] = [];
  let pumping: Promise<void> | undefined;
  let seq = 0;
  /** The lines lost and not yet reported, and where the notice goes: stamped with the first drop's time, after the line with sequence number `afterSeq`. */
  let dropped = 0;
  let dropMark: { at: Date; afterSeq: number } | undefined;
  /** Days whose old files are still to be deleted; each is done by the pump, between appends. */
  const retainOwed: Date[] = [];
  let folderMade = false;
  let failureSaid = false;
  let lastDay: string | undefined;

  const safeLog = (line: string): void => {
    try {
      o.log?.(line);
    } catch {
      // a failing log must not matter
    }
  };

  const noteFailure = (): void => {
    if (failureSaid) return;
    failureSaid = true;
    safeLog('log file: could not be written; lines are dropped until it can be');
  };

  const safeNow = (): Date => {
    try {
      const d = new Date(nowFn());
      if (Number.isFinite(d.getTime())) return d;
    } catch {
      // fall through
    }
    return new Date();
  };

  const entryOf = (message: string, component: LogComponent, at: Date): Queued => {
    let offsetMinutes = 0;
    try {
      const v = offsetOf(at);
      if (Number.isFinite(v)) offsetMinutes = v;
    } catch {
      // a time zone that can't be read is written as UTC's offset
    }
    return { seq: 0, day: dayOf(at), at, text: `${formatEntry({ message, component, at, pid, offsetMinutes })}\r\n` };
  };

  /** Deletes the daily files older than keepDays (by the date in the name, the exact pattern only). Never rejects. */
  const retain = async (today: Date): Promise<void> => {
    try {
      const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
      const names = await fsApi.readdir(dir);
      for (const name of names) {
        const m = FILE_NAME_RE.exec(name);
        if (!m) continue;
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const d = Number(m[3]);
        const fileUtc = Date.UTC(y, mo - 1, d);
        const check = new Date(fileUtc);
        if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) continue; // not a real date
        if ((todayUtc - fileUtc) / DAY_MS <= keepDays) continue;
        try {
          await fsApi.unlink(path.join(dir, name));
        } catch {
          // a file that can't be deleted stays; the next day change tries again
        }
      }
    } catch {
      // no folder yet, or it can't be read: nothing to delete
    }
  };

  const rollDay = (day: string, at: Date): void => {
    if (day === lastDay) return;
    lastDay = day;
    retainOwed.push(at);
  };

  const noteDrop = (n: number, at: Date, afterSeq: number): void => {
    dropped += n;
    dropMark ??= { at, afterSeq };
  };

  /** Writes the entries of the first queued line's day in one append, with the dropped-lines notice where it belongs when one is owed. Never rejects. */
  const writeBatch = async (): Promise<void> => {
    const first = queue[0]!;
    const batch: Queued[] = [];
    while (queue.length > 0 && queue[0]!.day === first.day) batch.push(queue.shift()!);
    const owed = dropped;
    const mark = dropMark;
    dropped = 0;
    dropMark = undefined;
    let text = '';
    let noticeOwed = owed > 0 && mark !== undefined;
    const notice = (): string => entryOf(`log file: ${owed} lines dropped`, 'main', mark!.at).text;
    for (const e of batch) {
      if (noticeOwed && e.seq > mark!.afterSeq) {
        text += notice();
        noticeOwed = false;
      }
      text += e.text;
    }
    let written = owed > 0 && mark !== undefined && !noticeOwed;
    if (noticeOwed && (queue.length === 0 || queue[0]!.seq > mark!.afterSeq)) {
      text += notice();
      written = true;
    }
    try {
      if (!folderMade) {
        await fsApi.mkdir(dir, { recursive: true });
        folderMade = true;
      }
      await fsApi.appendFile(path.join(dir, `improvedbroccoli-${first.day}.log`), text);
      if (!written && owed > 0) {
        // the lines that came before the drop are still queued (another day's): the notice waits for them
        dropped += owed;
        dropMark = mark;
      }
    } catch {
      folderMade = false; // the folder is made again before the next try
      // what was owed is owed again (its mark is the earlier), and the batch's lines are lost
      dropped += owed;
      dropMark = mark ?? dropMark;
      noteDrop(batch.length, first.at, batch[batch.length - 1]!.seq);
      noteFailure();
    }
  };

  const pump = (): void => {
    if (pumping !== undefined) return;
    // Started on a later turn, so `pumping` is set before the loop can finish.
    pumping = Promise.resolve().then(async () => {
      try {
        while (retainOwed.length > 0 || queue.length > 0) {
          const today = retainOwed.shift();
          if (today !== undefined) await retain(today); // before the day's first append, never while one is pending
          else await writeBatch();
        }
      } catch {
        // never reached in practice
      } finally {
        pumping = undefined;
        if (retainOwed.length > 0 || queue.length > 0) pump();
      }
    });
  };

  const write = (printed: string, fallback: LogComponent = 'main'): void => {
    try {
      if (typeof printed !== 'string') return;
      const m = /^\[(main|core)\] ?/.exec(printed);
      const component: LogComponent = m ? (m[1] as LogComponent) : fallback;
      const message = m ? printed.slice(m[0].length) : printed;
      if (message.trim() === '') return;
      const at = safeNow();
      const e = entryOf(message, component, at);
      rollDay(e.day, at);
      if (queue.length >= maxQueued) {
        noteDrop(1, at, seq); // every queued line came before it
        noteFailure();
        pump();
        return;
      }
      e.seq = ++seq;
      queue.push(e);
      pump();
    } catch {
      // a line that can't be queued is lost; nothing else depends on it
    }
  };

  const drained = async (): Promise<void> => {
    while (pumping !== undefined) await pumping;
  };

  const flush = async (maxMs = 1000): Promise<void> => {
    try {
      if (pumping === undefined) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, maxMs));
      });
      try {
        await Promise.race([drained(), timedOut]);
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // a flush never fails the quit
    }
  };

  // At start: the first day is known and the old files go (through the pump, ahead of the first append).
  const start = safeNow();
  lastDay = dayOf(start);
  retainOwed.push(start);
  pump();

  return { enabled: true, write, flush };
}

/** The console calls main's terminal output comes from. */
const TEE_METHODS = ['log', 'error', 'warn', 'info'] as const;

/**
 * Makes every `console.log`, `console.error`, `console.warn` and `console.info` of `target` also go to the log file, after it has gone to the
 * terminal as before (same arguments, same output; the line written is what the console prints for them; its component is its `[main]` or
 * `[core]` prefix, else main). The file write is in a `finally`, so a terminal write that throws still reaches the file; nothing in the
 * file's path can throw into the caller.
 */
export function teeConsole(target: { [K in (typeof TEE_METHODS)[number]]: (...args: unknown[]) => void }, file: LogFile): void {
  for (const method of TEE_METHODS) {
    const original = target[method];
    target[method] = (...args: unknown[]): void => {
      try {
        original.apply(target, args);
      } finally {
        try {
          file.write(format(...args));
        } catch {
          // never in the way of a log line
        }
      }
    };
  }
}
