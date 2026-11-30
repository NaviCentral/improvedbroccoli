/**
 * Writes the steps of the committed orders as the private feed reports them (step 7b; KaDesk's decision 26; order-steps.ts says which steps). The
 * gateway (step 9) will hand it the order client's answers the same way (`record`).
 *
 * The steps are written one at a time, in the order they came, through the ledger service. A step that names a Kalshi order ID is first
 * matched to the order whose rows named that order ID, if any (`orderKeyFor`), whatever its key, so an order improvedbroccoli made still gets its
 * steps from an update without its `client_order_id`, and an order the reconciler added under `kalshi:<order ID>` gets them too. Else a
 * step keyed by a client order ID the store holds for another Kalshi order ID (one reused by another order) is keyed
 * `kalshi:<order ID>` instead, so it is kept apart. A step the ledger can't take yet (not ready, gone, a failed write) stays first in line and is
 * tried again after a growing wait (1 s, doubling to 30 s), so a step is never written out of order. A step refused for good (an order or
 * a request that can't be read, or asked in a way the ledger can't take) is dropped with a line. A step for an order the store doesn't
 * hold (`not-committed`) is handed to the order reconciler (`onNotCommitted`, step 7b-ii), which reads the order and adds it; one keyed
 * like improvedbroccoli's (a UUID) is said in a line too, since improvedbroccoli commits its own before it sends (another tool may use UUIDs as well). A step
 * written after the order had ended (`after-end`) and one naming a second Kalshi order ID (`other-order-id`) are kept by the store and
 * said in a line, since they mean the feed and the store disagree; an amended row after the end (KaDesk's decision 28) still counts in the day's
 * cost, so it says no line.
 *
 * The line is bounded (10,000 steps): past that the newest is dropped, with a line, rather than memory growing without end; the order
 * then stays open in the store, the safe side, until it is looked up. A step dropped (that way, or refused for good) is told
 * (`onDropped`), so the order reconciler checks the day again. At `stop` the steps not yet sent to the ledger are counted in a
 * line and dropped (the one in flight may still be written): the next start reads every order the store holds as open and writes what
 * Kalshi reports (step 7b-ii). The gateway must not act on an order's state while the tracker still holds a step for it (`holds`), and
 * an order whose steps were dropped counts as unresolved until it is looked up. Lines are fixed phrases: never an order ID, key, ticker
 * or count but the number of steps.
 */
import type { PrivateEvent } from '../live-wiring';
import { LOWER_UUID } from './order-events';
import { stepsFromFeed } from './order-steps';
import type { CommittedOrder, OrderStepInput, OrderStepResult } from './types';

/** The part of the ledger service the tracker uses. */
export type TrackerLedger = {
  addOrderStep(input: OrderStepInput): Promise<OrderStepResult>;
  orderKeyFor(orderId: string): Promise<string | undefined>;
  getOrder(orderKey: string): Promise<CommittedOrder | undefined>;
};

export interface OrderTrackerOptions {
  ledger: TrackerLedger;
  log: (line: string) => void;
  now?: () => number;
  /** The first wait before a step is tried again (default 1000), doubling to `retryMaxMs` (default 30000). */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** The most steps held (default 10000). */
  maxQueue?: number;
  /** Told of a step for an order the store doesn't hold, when it names a Kalshi order ID (step 7b-ii adds the order). */
  onNotCommitted?: (step: OrderStepInput) => void;
  /** Told when a step is dropped (refused for good, or the line full; not at `stop`): the order reconciler checks the day again (step 7b-ii). */
  onDropped?: () => void;
}

/** Refusals that would come again however often the step is sent: the step is dropped. */
const PERMANENT = new Set([
  'an order could not be read',
  'a request could not be read',
  'the ledger was asked something it does not do',
  'the ledger could not be asked',
  'the ledger could not post its answer',
]);
const LINE_EVERY_MS = 60_000;

type Limited = 'retry' | 'piling' | 'unreadable' | 'status' | 'missing';

export class OrderTracker {
  private readonly o: OrderTrackerOptions;
  private readonly now: () => number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly maxQueue: number;
  private readonly queue: OrderStepInput[] = [];
  private busy = false;
  private stopped = false;
  private waitMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly lastLineAt = new Map<Limited, number>();

  constructor(o: OrderTrackerOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.baseMs = o.retryBaseMs ?? 1000;
    this.maxMs = o.retryMaxMs ?? 30_000;
    this.maxQueue = o.maxQueue ?? 10_000;
    this.waitMs = this.baseMs;
  }

  /** The private feed's listener: an order update becomes its steps. Never throws. */
  onPrivate(e: PrivateEvent): void {
    try {
      if (e.kind !== 'order') return;
      const steps = stepsFromFeed(e.order, this.now());
      if (steps.length === 0) {
        this.sayLimited('status', 'ledger: an order update had a status improvedbroccoli does not know; nothing was recorded');
        return;
      }
      this.record(steps);
    } catch {
      try {
        this.sayLimited('unreadable', 'ledger: an order update could not be read');
      } catch {
        // a clock that throws: the listener still never throws
      }
    }
  }

  /** Queues steps, in order, and writes them one at a time. Ignored after `stop`. Never throws. */
  record(steps: readonly OrderStepInput[]): void {
    if (this.stopped) return;
    for (const step of steps) {
      if (this.queue.length >= this.maxQueue) {
        this.sayLimited('piling', 'ledger: order updates are piling up; the newest are dropped');
        this.dropped();
        break;
      }
      this.queue.push(step);
    }
    this.pump();
  }

  /** The steps not yet written. */
  pending(): number {
    return this.queue.length;
  }

  /** Whether a step for this order key is still waiting to be written (the gateway waits before acting on the order's state). */
  holds(orderKey: string): boolean {
    return this.queue.some((s) => s.orderKey === orderKey);
  }

  /** Stops writing; the steps not yet sent are counted in a line and dropped. Never throws. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const left = this.queue.length - (this.busy ? 1 : 0);
    this.queue.length = 0;
    if (left > 0) this.say(`ledger: ${left} order updates not yet recorded at shutdown`);
  }

  private pump(): void {
    if (this.stopped || this.busy || this.timer !== undefined || this.queue.length === 0) return;
    const head = this.queue[0]!;
    this.busy = true;
    this.write(head)
      .then(
        (result) => this.settled(head, { ok: true, result }),
        (err: unknown) => this.settled(head, { ok: false, err }),
      )
      .catch(() => this.recover());
  }

  /** Writes one step; one naming a Kalshi order ID is first matched to the order that named it, else kept apart from another order's client order ID. */
  private async write(step: OrderStepInput): Promise<OrderStepResult> {
    let s = step;
    if (s.orderId !== undefined) {
      const key = await this.o.ledger.orderKeyFor(s.orderId);
      if (key !== undefined) s = { ...s, orderKey: key };
      else if (!s.orderKey.startsWith('kalshi:')) {
        const held = await this.o.ledger.getOrder(s.orderKey);
        if (held?.orderId !== undefined && held.orderId !== s.orderId) s = { ...s, orderKey: `kalshi:${s.orderId}` };
      }
    }
    return this.o.ledger.addOrderStep(s);
  }

  private settled(head: OrderStepInput, outcome: { ok: true; result: OrderStepResult } | { ok: false; err: unknown }): void {
    this.busy = false;
    if (this.stopped) return;
    if (outcome.ok) {
      this.queue.shift();
      this.waitMs = this.baseMs;
      // An amended row after the end still counts in the day's cost (KaDesk's decision 28): no line for it. Any other row after the end is kept and
      // leaves the order's state alone; it changes the day's cost only as a canceled row with a smaller count (KaDesk's decision 58 point 2: the
      // give-back follows the smallest), so the line's "does not count" means it doesn't change the order's state.
      if (outcome.result === 'after-end' && head.kind !== 'amended') this.say('ledger: an order update came after its order had ended; it is kept but does not count');
      else if (outcome.result === 'other-order-id') this.say('ledger: an order update named a second Kalshi order ID for one order');
      else if (outcome.result === 'not-committed') {
        if (LOWER_UUID.test(head.orderKey)) this.sayLimited('missing', "ledger: an order update came for an order keyed like improvedbroccoli's that the store does not hold; it is looked up");
        if (head.orderId !== undefined) {
          try {
            this.o.onNotCommitted?.(head);
          } catch {
            // the order is looked up at the next start's check
          }
        }
      }
    } else {
      const message = outcome.err instanceof Error ? outcome.err.message : undefined;
      if (message !== undefined && PERMANENT.has(message)) {
        this.queue.shift();
        this.say('ledger: an order update could not be recorded');
        this.dropped();
      } else {
        this.sayLimited('retry', 'ledger: order updates could not be recorded yet; trying again');
        this.retryLater();
        return;
      }
    }
    this.pump();
  }

  /** A step's answer could not be handled (a fault here, not the ledger's): the head stays, and is tried again after a wait. */
  private recover(): void {
    this.busy = false;
    if (!this.stopped) this.retryLater();
  }

  private retryLater(): void {
    if (this.timer !== undefined) return;
    const wait = this.waitMs;
    this.waitMs = Math.min(this.maxMs, this.waitMs * 2);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, wait);
    this.timer.unref?.();
  }

  /** A step is gone for good: the reconciler is told, so the day is checked again. A throw from it is ignored. */
  private dropped(): void {
    try {
      this.o.onDropped?.();
    } catch {
      // the next start's check reads the day again
    }
  }

  private sayLimited(which: Limited, line: string): void {
    const t = this.now();
    const last = this.lastLineAt.get(which);
    if (last !== undefined && t >= last && t - last < LINE_EVERY_MS) return;
    this.lastLineAt.set(which, t);
    this.say(line);
  }

  private say(line: string): void {
    try {
      this.o.log(line);
    } catch {
      // a failing log must not stop the tracker
    }
  }
}
