import type { MainToCore } from '@improvedbroccoli/protocol';

type AuditMessage = Extract<MainToCore, { type: 'audit' }>;

/** The most rows kept while no core is running; past it the oldest is dropped. */
export const AUDIT_OUTBOX_MAX = 100;

export interface AuditOutbox {
  /** One of main's rows, now (its time taken from the clock here). Sent at once while a core is ready; else kept. Never throws. */
  add(row: { kind: AuditMessage['kind']; outcome: string; code?: string }): void;
  /** A core became ready: everything kept is sent, oldest first, then the outbox sends straight through. */
  coreReady(): void;
  /** The core went (died, restarting, stopping): rows are kept until the next `coreReady`. */
  coreGone(): void;
  /** Rows kept and not yet sent. */
  pending(): number;
}

/**
 * Main's audit rows on their way to the core (step 9c-iii, KaDesk's decision 43 point 6). While no core is ready they are kept (up to
 * `AUDIT_OUTBOX_MAX`, the oldest dropped first) with the time they happened, and sent in order at the next `coreReady`. A send that throws or
 * answers `false` keeps its row at the front and stops the sending until the next `coreReady`.
 */
export function createAuditOutbox(o: {
  send: (m: AuditMessage) => boolean | void;
  now?: () => number;
  log?: (line: string) => void;
}): AuditOutbox {
  const queue: AuditMessage[] = [];
  let ready = false;
  let flushing = false;
  let dropLogged = false;

  const log = (line: string): void => {
    try {
      o.log?.(line);
    } catch {
      /* a failing log must not stop the outbox */
    }
  };

  const time = (): number => {
    try {
      const t = (o.now ?? Date.now)();
      return typeof t === 'number' && Number.isFinite(t) ? t : Date.now();
    } catch {
      return Date.now();
    }
  };

  const flush = (): void => {
    if (flushing) return;
    flushing = true;
    try {
      while (ready && queue.length > 0) {
        let answer: boolean | void;
        try {
          answer = o.send(queue[0]!);
        } catch {
          ready = false;
          return;
        }
        if (answer === false) {
          ready = false;
          return;
        }
        queue.shift();
      }
    } finally {
      flushing = false;
    }
  };

  return {
    add(row) {
      try {
        const m: AuditMessage = { type: 'audit', atMs: time(), kind: row.kind, outcome: row.outcome };
        if (row.code !== undefined) m.code = row.code;
        queue.push(m);
        if (queue.length > AUDIT_OUTBOX_MAX) {
          queue.shift();
          if (!dropLogged) {
            dropLogged = true;
            log('audit rows were dropped while no core was running');
          }
        }
        flush();
      } catch {
        /* add never throws */
      }
    },
    coreReady() {
      ready = true;
      dropLogged = false;
      flush();
    },
    coreGone() {
      ready = false;
    },
    pending: () => queue.length,
  };
}
