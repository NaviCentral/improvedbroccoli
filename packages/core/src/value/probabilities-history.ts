/**
 * `probabilities-history.jsonl` in the data folder: one line per change of the owner's probabilities or method, with
 * its time, so the owner's numbers at any past moment can be rebuilt later. Appended to, never rewritten (a rewrite could lose
 * what it can't prove it keeps), and flushed to disk per append like the snapshot file.
 *
 *   {"v":1,"t":1760000000,"event":"KX-1","market":"KX-1-A","value":455}   (value null: cleared)
 *   {"v":1,"t":1760000000,"event":"KX-1","method":"shin"}
 *
 * An append the disk refuses is kept, in order, and tried again once a minute and with the next append, so a busy file costs
 * nothing but a delay. The file is never read here (a reader should skip a leading byte-order mark, which some tools write).
 *
 * **A batch can be written twice.** A fault after the bytes reached the disk (a failed `sync` or `close`) is taken for a refusal,
 * so the same lines are kept and written again later. That is harmless: each line says what a value became (or which method was
 * chosen), it doesn't add to anything, so a repeated line, with the same time, rebuilds the same state as the first one.
 *
 * **Lines are lost on an unclean exit.** A history line is held in memory until a write succeeds, so an unclean exit, or a final
 * flush at shutdown that fails (for example a virus scanner holding the file), loses the lines not yet written, with only a log
 * line saying so. The probabilities file itself is saved first, so the owner's numbers are never lost, only part of their history.
 *
 * **The queue never stays rejected.** A timer or a logger that throws is caught where it is called, so one fault can't stop every
 * later append and `flush`.
 */
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import type { FairMethod } from '@improvedbroccoli/protocol';

export const HISTORY_FILE = 'probabilities-history.jsonl';
export const HISTORY_RETRY_MS = 60_000;
const FILE_VERSION = 1;

/** One change: `t` is Unix seconds. */
export type HistoryChange =
  | { t: number; event: string; market: string; value: number | null }
  | { t: number; event: string; method: FairMethod };

/** The line's text, newline included. */
export function historyLineText(change: HistoryChange): string {
  const body = 'method' in change ? { event: change.event, method: change.method } : { event: change.event, market: change.market, value: change.value };
  return `${JSON.stringify({ v: FILE_VERSION, t: change.t, ...body })}\n`;
}

export interface ProbabilitiesHistory {
  /** Appends one line per change, after the lines still waiting, and resolves once they are on disk or kept for the retry. Never rejects. */
  append(changes: readonly HistoryChange[]): Promise<void>;
  /** Makes the last retry of the lines waiting, behind every append asked for so far. Waits only for the file; never rejects. */
  flush(): Promise<void>;
  /** Stops the once-a-minute retry and keeps it from being armed again. Idempotent. */
  stop(): void;
}

export interface ProbabilitiesHistoryOptions {
  dir: string;
  /** A fixed phrase about something that went wrong (counts only: no tickers, no values). */
  log?: (line: string) => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

export function createProbabilitiesHistory(o: ProbabilitiesHistoryOptions): ProbabilitiesHistory {
  const file = path.join(o.dir, HISTORY_FILE);
  /** Lines the file refused, in the order they were asked for. */
  const waiting: string[] = [];
  /** Appends run one at a time, in the order asked, so two callers' lines never interleave. It never rejects. */
  let queue: Promise<void> = Promise.resolve();
  let timer: unknown = null;
  let stopped = false;

  /** A logger that fails must not lose the lines or reject the append. */
  function log(line: string): void {
    try {
      o.log?.(line);
    } catch {
      // nothing to do: the lines are kept either way
    }
  }

  function clearRetry(): void {
    const handle = timer;
    timer = null;
    if (handle === null) return;
    try {
      o.clearTimer(handle);
    } catch {
      // a timer that can't be cleared fires once more at worst, and finds nothing waiting or tries once more
    }
  }

  async function write(text: string): Promise<void> {
    await mkdir(o.dir, { recursive: true });
    // 'a+': every write goes to the end, and the last byte can be read first.
    const handle = await open(file, 'a+');
    try {
      const { size } = await handle.stat();
      let lead = '';
      if (size > 0) {
        // A last line with no newline is a write that was cut short (a crash, a power cut). Without a newline first, the new line
        // would be glued to it and both would be lost; with one, only the torn line is.
        const last = Buffer.alloc(1);
        await handle.read(last, 0, 1, size - 1);
        if (last[0] !== 0x0a) lead = '\n';
      }
      await handle.appendFile(lead + text, 'utf8');
      // Flushed to disk before the caller goes on: a change can't be remembered again once it is lost.
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  function armRetry(): void {
    if (timer !== null || stopped || waiting.length === 0) return;
    try {
      timer = o.setTimer(() => {
        timer = null;
        void run([]);
      }, HISTORY_RETRY_MS);
    } catch {
      // No retry then; the lines stay in `waiting` and the next append or the final flush writes them.
      timer = null;
    }
  }

  /** Appends the waiting lines and `extra` in one go. A refusal puts them all back, in order, and arms the retry. */
  function run(extra: string[]): Promise<void> {
    const turn = queue.then(async () => {
      const batch = [...waiting.splice(0), ...extra];
      if (batch.length === 0) return;
      try {
        await write(batch.join(''));
      } catch {
        waiting.unshift(...batch);
        armRetry();
        // Said after arming, so it is true: after `stop()` (the final flush) nothing will try again.
        const lines = `${waiting.length} line${waiting.length === 1 ? '' : 's'}`;
        log(timer !== null ? `probabilities history: ${lines} could not be written, they will be tried again` : `probabilities history: ${lines} could not be written`);
        return;
      }
      clearRetry();
    });
    // The turn is guarded: whatever goes wrong inside it, the next one still runs and nobody is rejected.
    const done = turn.catch(() => undefined);
    queue = done;
    return done;
  }

  return {
    append(changes) {
      // The lines are made and queued in this turn, before the caller's next await, so a flush asked for after this call is behind them.
      return run(changes.map(historyLineText));
    },
    flush() {
      return run([]);
    },
    stop() {
      stopped = true;
      clearRetry();
    },
  };
}
