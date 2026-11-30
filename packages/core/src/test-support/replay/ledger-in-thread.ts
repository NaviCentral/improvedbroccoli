/**
 * A real ledger for the replay tests (test support, not shipped): `LedgerService` over a real `LedgerStore` on a file, with the worker's
 * end of a `MessageChannel` served in this thread (as ledger-end-to-end.test.ts does), so messages are structured-cloned as between
 * threads and nothing needs a built worker file. Calls wait for long enough that fake timers can run an hour on while a call is open.
 */
import { EventEmitter } from 'node:events';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { LedgerClient } from '../../ledger/ledger-client';
import { LedgerService } from '../../ledger/ledger-service';
import { LedgerStore } from '../../ledger/ledger-store';
import type { LedgerRequest, LedgerWorkerLike } from '../../ledger/types';
import { startLedgerWorker } from '../../ledger/worker-start';

/** How many calls are on the channel: posted to the worker's end and not yet answered (shared by the workers of one service, as a restart makes a new one). */
interface Traffic {
  inFlight: number;
}

/** The client's end of the channel as the worker handle the client expects: 'exit' when the port closes, terminate closes it. */
class PortWorker extends EventEmitter implements LedgerWorkerLike {
  private open = 0;
  constructor(
    private readonly port: MessagePort,
    private readonly traffic: Traffic,
  ) {
    super();
    port.on('message', (m: unknown) => {
      if (typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'result' && this.open > 0) {
        this.open -= 1;
        this.traffic.inFlight -= 1;
      }
      this.emit('message', m);
    });
    port.on('close', () => {
      this.traffic.inFlight -= this.open; // calls that will never be answered
      this.open = 0;
      this.emit('exit', 0);
    });
  }
  postMessage(message: LedgerRequest): void {
    this.port.postMessage(message);
    if (message.type === 'call') {
      this.open += 1;
      this.traffic.inFlight += 1;
    }
  }
  terminate(): Promise<number> {
    this.port.close();
    return Promise.resolve(0);
  }
}

/** The longest a timer may be (about 24.8 days): a call or a start never times out on the fake clock. */
const NEVER_MS = 2_000_000_000;

/**
 * The real `setImmediate`, taken when this module is loaded (before any test installs fake timers, which replace the global one): a turn of the
 * real event loop, which is what a message over the channel needs and what a fake-timer advance does not always give.
 */
const realSetImmediate = globalThis.setImmediate;
/**
 * The real monotonic clock, taken at the same moment and for the same reason: Vitest's fake timers also fake `process.hrtime` (and
 * `performance`), so a bound read from them would never pass while the fake clock stands still.
 */
const realNowNs: () => bigint = process.hrtime.bigint.bind(process.hrtime);
/** How long (real time) the ledger may stay busy before `untilIdle` gives up, unless the caller says otherwise. */
const IDLE_LIMIT_MS = 10_000;

/** The in-thread ledger, and a way to wait until it has nothing left to do. */
export type ReplayLedgerService = LedgerService & {
  /** Calls on the channel, posted and not yet answered. */
  requestsInFlight(): number;
  /**
   * Yields real turns of the event loop until no call is on the channel and no fill is queued (checked at the start of a turn, so the
   * answers' follow-up calls are on the channel by then), then once more to make sure it stays so. Throws, naming what is left, when
   * that does not happen within the idle limit (10 s by default) of real time: a write the ledger never finishes must fail the test, not hang it.
   */
  untilIdle(): Promise<void>;
};

const nextTurn = (): Promise<void> => new Promise<void>((resolve) => void realSetImmediate(resolve));

export function makeLedgerService(o: { file: string; environment: 'production'; log: (l: string) => void; idleLimitMs?: number }): ReplayLedgerService {
  const idleLimitMs = o.idleLimitMs ?? IDLE_LIMIT_MS;
  const traffic: Traffic = { inFlight: 0 };
  const spawn = (): LedgerWorkerLike => {
    const { port1, port2 } = new MessageChannel();
    const worker = new PortWorker(port2, traffic);
    startLedgerWorker(port1, { file: o.file, environment: o.environment }, (file, environment) => LedgerStore.open(file, environment));
    return worker;
  };
  const service = new LedgerService({
    environment: o.environment,
    file: o.file,
    spawn,
    log: o.log,
    startClient: (s) => LedgerClient.start(s, { startTimeoutMs: NEVER_MS, callTimeoutMs: NEVER_MS, backupTimeoutMs: NEVER_MS }),
  });
  const busy = (): boolean => traffic.inFlight > 0 || service.pending() > 0;
  const untilIdle = async (): Promise<void> => {
    const began = realNowNs();
    let quiet = 0;
    while (quiet < 2) {
      await nextTurn();
      if (!busy()) quiet += 1;
      else {
        quiet = 0;
        if (Number(realNowNs() - began) / 1e6 > idleLimitMs) {
          throw new Error(`the in-thread ledger was not idle after ${idleLimitMs} ms of real time: ${traffic.inFlight} call(s) on the channel, ${service.pending()} fill(s) queued`);
        }
      }
    }
  };
  return Object.assign(service, { requestsInFlight: () => traffic.inFlight, untilIdle });
}
