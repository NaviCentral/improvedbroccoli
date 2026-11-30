/**
 * Which steps of a committed order the order client's answers, Kalshi's order reads and the private feed's order updates write (step
 * 7b; KaDesk's decision 26 point 4, under KaDesk's decision 25: an ending can't be undone, so an ending step is written only when it is sure):
 *  - `refused` only when the answer proves nothing was placed (KaDesk's decision 27, which narrows KaDesk's decision 26 point 4): improvedbroccoli refused it before
 *    sending anything (the order client's local refusals, status 0); Kalshi answered 400, 401, 403, 404 or 429; or Kalshi answered 409
 *    saying trading or the exchange is paused. Any other 409 (`order_already_exists`, an unlisted code, a body that couldn't be read: an
 *    open order holds the ID, perhaps the one just sent) and `insufficient_shard_balance` (which may have been done) write `unknown`;
 *  - `canceled` only when Kalshi confirms the cancel, or the private feed or Kalshi's order read reports the order canceled;
 *  - `executed` only when the private feed or Kalshi's order read reports it executed;
 *  - anything else (`order_already_exists`, an unknown outcome) writes `unknown`, and a cancel answer short of confirmed writes nothing:
 *    the order is looked up;
 *  - a `canceled` step carries `count`, the contracts the cancel took off (the part that didn't fill, 0.01 contracts; KaDesk's decision 58 point 2:
 *    the day's cost counts what can still cost money), only when that is known for sure: Kalshi's `reduced_by` for a confirmed cancel,
 *    and for an order read or a feed update the order's count (the larger of its initial count and fills plus remaining) less its fills.
 *    A figure that is not a whole number from 0 to the store's largest count is left out, and with no count nothing is given back.
 * Pure functions: the caller writes what they return, in order. An order is keyed by its `client_order_id` when that is a lower-case UUID
 * (improvedbroccoli's own make them so), else by `kalshi:<Kalshi's order ID>` (KaDesk's decision 24 point 3).
 */
import type { BatchCancelResult, CancelOutcome, CreateOutcome, KalshiOrder } from '../kalshi/orders';
import type { PrivateOrderUpdate } from '../live/private-messages';
import { LOWER_UUID, MAX_COUNT } from './order-events';
import type { OrderStepInput } from './types';

/** The store's key of an order: its `client_order_id` when that is a lower-case UUID, else `kalshi:<order ID>`. */
export function orderKeyOf(clientOrderId: string, orderId: string): string {
  return LOWER_UUID.test(clientOrderId) ? clientOrderId : `kalshi:${orderId}`;
}

/** A `canceled` step's `count` (0.01 contracts taken off): the figure only when it is a whole number from 0 to the store's largest count, else nothing. */
function takenOff(n: number): { count?: number } {
  return Number.isInteger(n) && n >= 0 && n <= MAX_COUNT ? { count: n } : {};
}

/** The contracts of an order that didn't fill (0.01 contracts): its count, as the reconciler sizes it, less its fills. */
function unfilled(o: { initialCount: number; fillCount: number; remainingCount: number }): number {
  return Math.max(o.initialCount, o.fillCount + o.remainingCount) - o.fillCount;
}

/** The statuses of a refusal that prove nothing was placed (KaDesk's decision 27): improvedbroccoli's own (0) and Kalshi's refusals before the exchange. */
const NOTHING_PLACED_STATUSES: ReadonlySet<number> = new Set([0, 400, 401, 403, 404, 429]);
/** A 409 proves nothing was placed only when it says trading or the exchange is paused. */
const NOTHING_PLACED_409_CODES: ReadonlySet<string> = new Set(['trading_is_paused', 'exchange_is_paused']);

/** Whether a create's refusal proves nothing was placed (KaDesk's decision 27). */
export function provesNothingPlaced(status: number, code: string): boolean {
  if (code === 'insufficient_shard_balance' || code === 'order_already_exists') return false;
  if (status === 409) return NOTHING_PLACED_409_CODES.has(code);
  return NOTHING_PLACED_STATUSES.has(status);
}

/**
 * After a create: placed → `accepted` with Kalshi's order ID (its fills and its end come from the feed, an immediate-or-cancel order's
 * too: the answer doesn't say whether anything rests, so it stays `accepted` until the feed or a lookup ends it); a refusal that proves
 * nothing was placed → `refused` with its code; any other refusal, and an unknown outcome → `unknown` (the order is looked up).
 */
export function stepsFromCreate(orderKey: string, outcome: CreateOutcome, atMs: number): OrderStepInput[] {
  if (outcome.kind === 'placed') return [{ orderKey, kind: 'accepted', atMs, orderId: outcome.orderId }];
  if (outcome.kind === 'refused' && provesNothingPlaced(outcome.status, outcome.code)) return [{ orderKey, kind: 'refused', atMs, code: outcome.code }];
  return [{ orderKey, kind: 'unknown', atMs }];
}

/** When a cancel of the order is sent (a cancel always names the Kalshi order ID it cancels). */
export function stepCancelAsked(orderKey: string, atMs: number, orderId: string): OrderStepInput {
  return { orderKey, kind: 'cancel-asked', atMs, orderId };
}

/** After a cancel: `canceled` only when Kalshi confirmed it; not found, refused or unknown write nothing (the order is looked up). */
export function stepsFromCancel(orderKey: string, outcome: CancelOutcome, atMs: number, orderId: string): OrderStepInput[] {
  if (outcome.kind !== 'canceled') return [];
  return [{ orderKey, kind: 'canceled', atMs, orderId, ...takenOff(outcome.reducedBy) }];
}

/** One order's result in a batch cancel (the kill switch's sweep): `canceled` only when Kalshi confirmed it; else nothing (looked up). */
export function stepsFromBatchCancel(orderKey: string, result: BatchCancelResult, atMs: number): OrderStepInput[] {
  if (result.kind !== 'canceled') return [];
  return [{ orderKey, kind: 'canceled', atMs, orderId: result.orderId, ...takenOff(result.reducedBy) }];
}

/** After Kalshi's order read: resting → `accepted`, canceled → `canceled`, executed → `executed`, each with its order ID. */
export function stepsFromOrderRead(orderKey: string, order: KalshiOrder, atMs: number): OrderStepInput[] {
  const kind = order.status === 'resting' ? 'accepted' : order.status === 'canceled' ? 'canceled' : order.status === 'executed' ? 'executed' : undefined;
  return kind === undefined ? [] : [{ orderKey, kind, atMs, orderId: order.orderId, ...(kind === 'canceled' ? takenOff(unfilled(order)) : {}) }];
}

/**
 * A private feed's order update: resting → `accepted`, canceled → `canceled`, executed → `executed`, each with its order ID, for the
 * order's key; an update of unknown status writes nothing.
 */
export function stepsFromFeed(update: PrivateOrderUpdate, atMs: number): OrderStepInput[] {
  const kind = update.status === 'resting' ? 'accepted' : update.status === 'canceled' ? 'canceled' : update.status === 'executed' ? 'executed' : undefined;
  if (kind === undefined) return [];
  return [{ orderKey: orderKeyOf(update.clientOrderId, update.orderId), kind, atMs, orderId: update.orderId, ...(kind === 'canceled' ? takenOff(unfilled(update)) : {}) }];
}
