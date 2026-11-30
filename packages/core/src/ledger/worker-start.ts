/**
 * What the ledger's worker thread does at start (worker.ts calls it): check what it was given, open the ledger file, tell the core
 * it is ready, then serve calls one at a time in the order they arrive. A function of its own so a test can run the real start
 * without a worker thread.
 *
 * Every text that leaves here is a fixed phrase: never SQLite's message, which can hold a path or data. The phrases a call can fail with:
 *  - 'a fill could not be read', 'a record could not be read' (a malformed account record), 'a request could not be read' (a bad
 *    argument to a query such as `fillsSince`), 'an order could not be read' (a malformed order or step, step 7a) and 'the order key is
 *    taken by another order', 'the order is not awaiting a resend' and 'the order is dated before the latest day committed' (step 7a's
 *    refusals of a commit) and 'an audit row could not be read' (a malformed audit row, step 9c-iii): asking again fails again (permanent). A fill or a record is counted as unreadable and the caller carries on;
 *    an order refused this way must not be sent;
 *  - 'the ledger was asked something it does not do': an unknown method or arguments that are not a list (permanent);
 *  - 'the ledger could not post its answer': the result could not be sent back (permanent: the same call gives the same result);
 *  - 'the ledger could not write': any other store failure (a full disk, an I/O error, a busy lock). A passing failure: the fill is
 *    fine, so the caller keeps it and tries again.
 * A failed start reports 'the ledger file belongs to the other environment', 'the ledger file is newer than this improvedbroccoli',
 * 'the ledger was given no file or environment' or 'the ledger file could not be opened'.
 */
import { LEDGER_METHODS, type LedgerApi, type LedgerEnvironment, type LedgerMethod, type LedgerReply } from './types';
import { LedgerStore } from './ledger-store';

/** The part of a port the worker uses: a worker's `parentPort`, or one end of a `MessageChannel`. */
export interface LedgerPortLike {
  postMessage(message: LedgerReply): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  close?(): void;
}

type OpenedLedger = Pick<LedgerApi, LedgerMethod> & { close(): void };

const WRONG_ENVIRONMENT = 'the ledger file belongs to the other environment';
const NEWER_FILE = 'the ledger file is newer than this improvedbroccoli';
/** The store's permanent messages, passed through exactly as they are; any other store throw is a passing failure. */
const PERMANENT_STORE_MESSAGES: readonly string[] = [
  'a fill could not be read',
  'a record could not be read',
  'a request could not be read',
  'an order could not be read',
  'an audit row could not be read',
  'the order key is taken by another order',
  'the order is not awaiting a resend',
  'the order is dated before the latest day committed',
];

const REASON_NO_DATA = 'the ledger was given no file or environment';
const REASON_NOT_OPENED = 'the ledger file could not be opened';
const ERROR_NOT_A_METHOD = 'the ledger was asked something it does not do';
const ERROR_COULD_NOT_WRITE = 'the ledger could not write';
const ERROR_NOT_POSTED = 'the ledger could not post its answer';

const isMethod = (name: unknown): name is LedgerMethod => typeof name === 'string' && (LEDGER_METHODS as readonly string[]).includes(name);

function closePort(port: LedgerPortLike): void {
  try {
    port.close?.();
  } catch {
    /* already closed */
  }
}

/** The fixed reason a failed open is reported with: the two known messages as they are, anything else a general phrase. */
function openFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : undefined;
  return message === WRONG_ENVIRONMENT || message === NEWER_FILE ? message : REASON_NOT_OPENED;
}

/**
 * Starts the ledger for the given `data` (a `LedgerWorkerData`, checked here since it comes over the worker boundary as plain data)
 * and reports to the core through `port`. `open` is the store's opener; a test supplies its own.
 */
export function startLedgerWorker(
  port: LedgerPortLike,
  data: unknown,
  open: (file: string, environment: LedgerEnvironment) => OpenedLedger = (file, environment) => LedgerStore.open(file, environment),
): void {
  const d = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  if (typeof d.file !== 'string' || d.file === '' || d.environment !== 'production') {
    port.postMessage({ type: 'failed', reason: REASON_NO_DATA });
    closePort(port);
    return;
  }
  let store: OpenedLedger;
  try {
    store = open(d.file, d.environment);
  } catch (err) {
    port.postMessage({ type: 'failed', reason: openFailure(err) });
    closePort(port);
    return;
  }

  let closed = false;
  port.on('message', (message) => {
    if (closed || typeof message !== 'object' || message === null) return;
    const m = message as Record<string, unknown>;
    if (m.type === 'close') {
      closed = true;
      try {
        store.close();
      } catch {
        /* already closed */
      }
      port.postMessage({ type: 'closed' });
      closePort(port);
      return;
    }
    if (m.type !== 'call' || typeof m.id !== 'number') return;
    const id = m.id;
    if (!isMethod(m.method) || !Array.isArray(m.args)) {
      port.postMessage({ type: 'result', id, ok: false, error: ERROR_NOT_A_METHOD });
      return;
    }
    let reply: LedgerReply;
    try {
      const fn = store[m.method] as (...args: unknown[]) => unknown;
      reply = { type: 'result', id, ok: true, value: fn.apply(store, m.args) };
    } catch (err) {
      const message = err instanceof Error ? err.message : undefined;
      const error = message !== undefined && PERMANENT_STORE_MESSAGES.includes(message) ? message : ERROR_COULD_NOT_WRITE;
      reply = { type: 'result', id, ok: false, error };
    }
    try {
      port.postMessage(reply);
    } catch {
      // A value that cannot be cloned: the store's own values always can, but the core must not wait forever.
      port.postMessage({ type: 'result', id, ok: false, error: ERROR_NOT_POSTED });
    }
  });
  let schemaVersion: number;
  try {
    schemaVersion = store.schemaVersion();
  } catch {
    closed = true;
    try {
      store.close();
    } catch {
      /* already closed */
    }
    port.postMessage({ type: 'failed', reason: REASON_NOT_OPENED });
    closePort(port);
    return;
  }
  port.postMessage({ type: 'ready', schemaVersion });
}
