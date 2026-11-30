/**
 * Queues the audit log's rows and writes them to the ledger (step 9c-iii; KaDesk's decision 43 point 6). The gateway and the core's control hand it
 * a row for each order action and each stop the owner sets or clears (`add`); it never throws and never waits for the ledger.
 *
 * The rows are written one at a time, in the order they came, through the ledger service. A row the ledger can't take yet (it isn't ready,
 * or the write failed for a passing reason) stays first in line and is tried again after a growing wait (1 s, doubling to 30 s), so a row is
 * never written out of order and the rows behind it wait. A row refused for good (the store says it is not a valid row, or the ledger was
 * asked in a way it can't take) is dropped with a line. The line is bounded (10,000 rows): past that the newest are dropped, with a line,
 * rather than memory growing without end. At `stop` nothing more is written; what is queued stays unwritten (`pending` says how many, for the
 * shutdown's line). Lines are fixed phrases: never a row's content, and each at most once a minute.
 */
import type { AuditAddResult, AuditInput } from './types';

export interface AuditWriter {
  /** Queues one row; never throws. Rows are written in the order they came. */
  add(row: AuditInput): void;
  /** The rows not yet written (for the shutdown's line). */
  pending(): number;
  /** No more writes; what is queued stays unwritten. */
  stop(): void;
}

export const AUDIT_QUEUE_MAX = 10_000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const LINE_EVERY_MS = 60_000;

/** Refusals that would come again however often the row is sent: the row is dropped. Any other failure is treated as passing. */
const PERMANENT = new Set([
  'an audit row could not be read',
  'the ledger was asked something it does not do',
  'the ledger could not be asked',
  'the ledger could not post its answer',
]);

const LINE_DROPPED = 'ledger: an audit row could not be recorded';
const LINE_PILING = 'ledger: audit rows are piling up; the newest are dropped';

export interface AuditWriterOptions {
  ledger: { addAudit(input: AuditInput): Promise<AuditAddResult>; isReady(): boolean };
  log: (line: string) => void;
  now?: () => number;
  /** Test seams; default to `setTimeout` (unref'd) and `clearTimeout`. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createAuditWriter(o: AuditWriterOptions): AuditWriter {
  const now = o.now ?? Date.now;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  const queue: AuditInput[] = [];
  let busy = false;
  let stopped = false;
  let timer: unknown;
  let waiting = false;
  let waitMs = RETRY_BASE_MS;
  const lastLineAt = new Map<string, number>();

  const say = (line: string): void => {
    try {
      const t = now();
      const last = lastLineAt.get(line);
      if (last !== undefined && t >= last && t - last < LINE_EVERY_MS) return;
      lastLineAt.set(line, t);
      o.log(line);
    } catch {
      // a failing log or clock must not stop the writer
    }
  };

  const retryLater = (): void => {
    if (waiting) return;
    waiting = true;
    const wait = waitMs;
    waitMs = Math.min(RETRY_MAX_MS, waitMs * 2);
    try {
      timer = setTimer(() => {
        waiting = false;
        timer = undefined;
        pump();
      }, wait);
    } catch {
      waiting = false; // no timer: the next `add` tries again
    }
  };

  const settled = (outcome: { ok: true } | { ok: false; err: unknown }): void => {
    busy = false;
    if (stopped) return;
    if (outcome.ok) {
      queue.shift();
      waitMs = RETRY_BASE_MS;
    } else {
      const message = outcome.err instanceof Error ? outcome.err.message : undefined;
      if (message !== undefined && PERMANENT.has(message)) {
        queue.shift();
        say(LINE_DROPPED);
      } else {
        retryLater();
        return;
      }
    }
    pump();
  };

  function pump(): void {
    if (stopped || busy || waiting || queue.length === 0) return;
    let ready = false;
    try {
      ready = o.ledger.isReady();
    } catch {
      ready = false;
    }
    if (!ready) {
      retryLater();
      return;
    }
    const head = queue[0]!;
    busy = true;
    let p: Promise<AuditAddResult>;
    try {
      p = Promise.resolve(o.ledger.addAudit(head));
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      () => settled({ ok: true }),
      (err: unknown) => settled({ ok: false, err }),
    ).catch(() => {
      // a fault handling the answer: the head stays and is tried again after a wait
      busy = false;
      if (!stopped) retryLater();
    });
  }

  return {
    add(row) {
      try {
        if (stopped) return;
        if (queue.length >= AUDIT_QUEUE_MAX) {
          say(LINE_PILING);
          return;
        }
        queue.push({ ...row });
        pump();
      } catch {
        // add never throws
      }
    },
    pending: () => queue.length,
    stop() {
      stopped = true;
      if (timer !== undefined) {
        try {
          clearTimer(timer);
        } catch {
          // already cleared
        }
      }
      timer = undefined;
      waiting = false;
    },
  };
}
