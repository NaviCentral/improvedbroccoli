/**
 * Kalshi's order REST calls (docs/order-entry.md; Kalshi's V2 order API, verified on docs.kalshi.com on 2026-11-17): create, amend, cancel, batch
 * cancel, and the two order reads. Guarded: this is the only code that sends an order. Nothing here decides whether an order may go (the
 * gateway does, later); this client only refuses what it cannot or must not send, and tells apart what Kalshi did and what it may have done.
 *
 * - **Before anything is sent**, a call is refused locally: a synthetic client, a missing key,
 *   a group's create with no trading account (`no-subaccount`), a request that fails its own checks (an order's `subaccount` must be an
 *   integer 0 to 63), a batch the write bucket can't hold. Nothing goes out and the key isn't asked for beyond that.
 *   The key is taken again at send time, inside the writer's task, right before signing: a key removed while a write waited means
 *   `no-trading-key` and no request. A writer that rejects the run (stopped, no timer) or a signer that throws is `not-sent`: no request.
 * - **Writes go through the priority writer** (create: priority 'order', cost 10; cancel: cost 2; batch cancel: cost 2 per order). They are
 *   signed with the trading key; reads are signed with the read key (a trade-only key can't list orders) and go through the read limiter.
 *   After a write that got a 2xx answer the client calls `writer.succeeded()`; after a 429 it calls `writer.throttled()`.
 * - **A create is never retried.** A 201 is placed (only `order_id`, `fill_count` and `remaining_count` can fail it; the averages are read
 *   leniently and never decide the outcome). A 4xx of the statuses Kalshi documents as stopping before the exchange (400, 401, 403, 404, 409,
 *   429) is refused (nothing was placed), unless its code says the outcome is unknown. Anything else (a 408, a 5xx, any other status, a code
 *   like `context_canceled`, a timeout, a network error, a refused redirect, a 201 whose body can't be read) is `unknown`: look the order up
 *   before any resend (order-entry.md, "The order ID and the retry rule"). A 201 means accepted, not resting: `remainingCount` says what rests.
 *   A queued create can be withdrawn (`mayStillSend`, asked right before it is signed and sent).
 * - **Cancels are retried** on a 429, a 5xx, a 408, an unknown-outcome code, a timeout or a network error: up to 3 attempts, 500 ms and then
 *   1 s apart. After that, `unknown`. When an attempt was lost (no answer, a 5xx, a 408 or an unknown-outcome code) a later `not_found`
 *   proves nothing (the lost attempt may have canceled it), so it is `unknown` too. **Because a cancel gives up after 3 attempts, a sweep
 *   (the kill switch's, reconciliation's) must loop on `unknown` itself, and on `refused` with `exchange_is_paused`.** A `not-found` is
 *   its own outcome, and proves nothing alone: the order may have closed, or the request reached the wrong shard; verify with `getOrder`
 *   before counting the order gone.
 * - **An amend** (fluffyfiesta's decision 26 point 2; Kalshi's Amend Order V2, read on docs.kalshi.com on 2026-11-27; `OrderAmender`, apart from
 *   `OrderClient`, and not used by the gateway yet) moves a resting order: `POST /portfolio/events/orders/{order_id}/amend?subaccount=<n>` with
 *   `ticker`, `side`, `price` and `count`, where `count` is the order's TOTAL, what has filled plus what should rest after the amend (the client
 *   adds the two it is given: a fill count that is behind Kalshi's can only make less rest, never more), and, when given, `client_order_id` (the
 *   order's own, which Kalshi checks against the path's) and `updated_client_order_id`. No `expiration_time` (the expiry is kept) and no
 *   `exchange_index` (Kalshi routes by the ticker), as a create sends neither. It goes as a create does: the trading key while it may place orders
 *   (`ordersAllowed`, early and at send time), priority 'order' (an amend can raise an order or move it toward the market, so it waits behind
 *   kills and cancels), cost 10 (Kalshi's default: its rate-limit page puts amends in the write bucket and gives no cost; unverified),
 *   withdrawable (`mayStillSend`), and never retried. A 200 is amended: its `order_id` must be the one asked for (Kalshi's known defect of
 *   2026-05-21: an amend's answer can describe another order), and its `fill_count` (what the amend itself filled) and `remaining_count`
 *   (what rests after it) are optional (Kalshi gives them only when something filled or the resting size changed): absent is unknown, never 0;
 *   present and unreadable, or more than the remainder asked (either alone or the two together), is `unknown`. The answer gives no status or
 *   price: read the order for them. A 4xx of create's refusal statuses is refused, with Kalshi's amend codes beside create's
 *   (`AmendErrorCode`), unless its body failed mid-read (its code, perhaps an unknown-outcome one, can't be read: unlike a create's, that is
 *   `unknown`); the rest, as for a create, is `unknown`: look the order up before anything else is sent for it.
 * - **Reads** are retried like the read client's: a 429, a 5xx and a network error with backoff, a 4xx not at all.
 * - **Fill reads** (step 10a, KaDesk's decision 48; `FillReader`, apart from `OrderClient`): `GET /portfolio/fills` and `GET /historical/fills`, one page
 *   each, every subaccount (no `subaccount` is sent), read as the order lists are; an item that doesn't parse (`fills-map.ts`) is counted in `skipped`.
 * - **Order groups** (step 8a; Kalshi's order-group API, verified on docs.kalshi.com on 2026-11-18): create, get, list, trigger, reset and
 *   delete, in the trading account (step 12b, KaDesk's decisions 56 and 57), all sent through the priority writer. A create names the account
 *   (`subaccount`, from `options.account`, and `exchange_index`, the shard it is for, Kenning's decision 39) and is refused `no-subaccount` when the core has none (only a subaccount
 *   from main that isn't one; with none named, improvedbroccoli trades in the primary account, 0, KaDesk's decision 59), before it is queued and again at send time: the account is read inside the
 *   writer's task in the same tick as the key, so the body's account and the signing key are of one moment, and one that has gone invalid by
 *   then sends nothing. The reads ask for `subaccount=<the account>` when it is an integer 0 to 63, else
 *   `subaccount=0` (phase 1's group lives in the primary account; left out, Kalshi reads every subaccount); the writes name no account, so
 *   Kalshi applies the key's own, and stopping is never refused for want of one. An order's create names its own `subaccount` (an integer 0 to 63
 *   on the request, checked here; the gateway decides which). The writes are signed with the
 *   trading key; the get and the list with the read key, since the trade-only trading key can't read groups (Kalshi answered 403 in a check of
 *   2026-11-18), so the reads also go in production, as improvedbroccoli's other reads do. Kalshi's rate limits put order groups in the write
 *   bucket without telling the reads apart, so the reads go as writes too, the cautious side; each costs 10, Kalshi's default (unverified).
 *   Priorities: a trigger 'kill'; a get, a list and a delete (which cancels the group's orders) 'cancel'; a create and a reset 'order'. Counts are in 0.01-contract units, as everywhere here: a create takes whole contracts
 *   only. The writes name the exchange index in the body (create) or the query `exchange_index=<n>` (the others), never signed (the signer strips the query); an invalid index (not a safe integer 0 to 1000) is `bad-request`, nothing sent; the reads take none. The reads, the trigger, the reset and the delete are retried as a cancel is (a 429, a 5xx, a 408, an unknown-outcome code, no
 *   answer); after a lost attempt any 4xx is `unknown`. A create is retried only after a 429: after a lost attempt it is `unknown` (a group may
 *   have been made: list the groups before making another; Kalshi keeps up to 100,000 a user and its docs say nothing of clearing them). A
 *   404 carries its code: only `order_group_not_found` says Kalshi has no such group on the index the call names (Kenning's decision 39) (a route Kalshi lacks, or another subaccount's group,
 *   is a 404 too). Like a cancel, a trigger gives up after 3 attempts: its caller loops on `unknown`, and on `refused` with
 *   `exchange_is_paused`. The trigger, the reset and the delete are on `OrderGroupAdmin`, apart from `OrderClient`, so the code that trades
 *   (the gateway, reconciliation) never holds them: improvedbroccoli's own trigger and reset are main's (KaDesk's decision 30), and the core's are a production check's. The limit's update (`updateGroupLimit`, step 13b: the caps' lift raises the limit and its end lowers it) is on `OrderClient`, for
 *   the group keeper: `PUT .../limit?subaccount=<the account, the reads' rule>&exchange_index=<n>`, the body `{ contracts_limit: <whole contracts> }`, the trading
 *   key, priority 'cancel', retried and answered as a trigger is.
 * - **Logging** is fixed phrases with the call's name, the status and a code from the list (otherwise 'other'). The order-group calls also
 *   give Kalshi's own code when it is a plain lowercase word the list doesn't know (`Kalshi's code insufficient_scope`), as main's key calls
 *   do. Never Kalshi's message or details, an order's contents, a key ID or a header.
 */
import { addressVerdict, authHeaders, REST_SCHEMES } from '@improvedbroccoli/kalshi-sign';
import type { Environment } from '@improvedbroccoli/protocol';
import type { PrivateFill } from '../live/private-messages';
import type { TradingKey } from '../trading-keys';
import { parseExactDecimal, toPlainDecimal } from './decimal';
import { parseRestFill } from './fills-map';
import { countText, priceText, type BookSide } from './orders-map';
import { isoToMs } from './parse';
import type { PriorityWriter, WritePriority } from './priority-writer';
import { Priority, type TokenBucket } from './rate-limiter';

export type OrderErrorCode =
  | 'order_already_exists'
  | 'trading_is_paused'
  | 'exchange_is_paused'
  | 'market_inactive'
  | 'insufficient_balance'
  | 'insufficient_shard_balance'
  | 'invalid_order'
  | 'invalid_parameters'
  | 'invalid_price'
  | 'invalid_order_size'
  | 'too_many_open_orders'
  | 'exceeded_order_group_contracts_limit'
  | 'too_many_orders_in_batch'
  | 'market_not_found'
  | 'order_group_not_found'
  | 'not_found'
  | 'permission_denied'
  | 'too_many_requests'
  | 'post_only_cross'
  | 'unauthorized'
  | 'other';

/** Why a call was refused without any request. `no-subaccount`: no trading account (a group's create only; the gateway refuses an order for it). */
export type LocalRefusal =
  | 'no-trading-key'
  | 'no-read-key'
  | 'synthetic'
  | 'production-off'
  | 'no-subaccount'
  | 'bad-request'
  | 'too-large'
  | 'withdrawn'
  | 'not-sent';

export interface OrderRequest {
  ticker: string;
  bookSide: BookSide;
  /** $0.0001 units, an integer from 1 to 9999. */
  yesPrice: number;
  /** 0.01-contract units, a positive safe integer of at most `MAX_CREATE_COUNT`. */
  count: number;
  timeInForce: 'good_till_canceled' | 'immediate_or_cancel';
  postOnly: boolean;
  reduceOnly: boolean;
  cancelOrderOnPause: boolean;
  clientOrderId: string;
  orderGroupId?: string;
  /** The account the order is placed in: an integer 0 (the primary) to 63, sent as Kalshi's `subaccount`; anything else is refused `bad-request`. */
  subaccount: number;
}

export type CreateOutcome =
  | { kind: 'placed'; orderId: string; clientOrderId?: string; fillCount: number; remainingCount: number; averageFillPrice?: number; averageFee?: number; tsMs: number }
  /**
   * Nothing was placed: Kalshi refused it before the exchange, or it was not sent. For a 409 `order_already_exists` an open order holds
   * the ID: look it up, and do not resend.
   */
  | { kind: 'refused'; status: number; code: OrderErrorCode | LocalRefusal }
  | { kind: 'unknown' }; // it may or may not have been placed: look it up before any resend

export type CancelOutcome =
  | { kind: 'canceled'; reducedBy: number }
  /** Kalshi's `not_found`. Proves nothing alone: the order may have closed, or the request reached the wrong shard. The caller must verify with `getOrder` before counting the order gone. */
  | { kind: 'not-found' }
  | { kind: 'refused'; status: number; code: OrderErrorCode | LocalRefusal }
  | { kind: 'unknown' };

/**
 * A resting order moved by Kalshi's amend (fluffyfiesta's decision 26 point 2). Kalshi's `count` is the order's total: `filledCount + remainingCount`, which
 * the client adds. Units are create's.
 */
export interface AmendRequest {
  /** Kalshi's order ID (the path's). */
  orderId: string;
  /** The order's market, as on the order (Kalshi refuses another: `order_ticker_mismatch`). */
  ticker: string;
  /** The order's side, as on the order (`order_side_mismatch` otherwise). */
  bookSide: BookSide;
  /** The new price, $0.0001 units, an integer from 1 to 9999. */
  yesPrice: number;
  /** What the order has filled so far, as the caller last knew it: 0.01-contract units, a safe integer of 0 or more. */
  filledCount: number;
  /** What should rest after the amend: 0.01-contract units, a positive safe integer; with `filledCount`, at most `MAX_CREATE_COUNT`. */
  remainingCount: number;
  /** The order's own client order ID, when known: Kalshi refuses the amend if it is another order's (`order_id_and_client_order_id_mismatch`). */
  clientOrderId?: string;
  /** A new client order ID for the order after the amend; it must not be another open order's (`order_already_exists`). */
  updatedClientOrderId?: string;
  /** The order's account: an integer 0 (the primary) to 63, sent as the query's `subaccount` (left out, Kalshi takes 0); anything else is `bad-request`. */
  subaccount: number;
}

/** Kalshi's codes an amend may be refused with, beside create's (Kalshi's order_errors page, read 2026-11-27). Only an amend's answer is read for them. */
export type AmendErrorCode =
  | OrderErrorCode
  /** The total is below what has filled, or otherwise invalid for the order's fill state: recompute from the order's counts. */
  | 'invalid_amend_quantity_for_order'
  | 'order_ticker_mismatch'
  | 'order_side_mismatch'
  | 'order_id_and_client_order_id_mismatch'
  /**
   * The amend would change nothing: the order's price, total, expiry and client order ID are already as sent. What rests may be less than
   * asked (a `filledCount` behind Kalshi's makes the same total leave less resting): read the order.
   */
  | 'AMEND_ORDER_NO_OP'
  /** The order being amended has expired. */
  | 'EXPIRED_TIMESTAMP'
  /** The account may not place or amend this order. */
  | 'TRADING_BLOCKED';

export type AmendOutcome =
  /**
   * Kalshi amended it (a 200 naming the order asked for): the price and total asked now stand. `filledByAmend` is what the amend itself filled
   * by crossing the book (not the order's total fills) and `remainingCount` what rests after it, 0.01-contract units; Kalshi gives them only
   * when something filled or the resting size changed, so each is left out otherwise: unknown, never 0. The answer gives no status: read the
   * order (`getOrder`, the private feed) for it.
   */
  | { kind: 'amended'; orderId: string; clientOrderId?: string; filledByAmend?: number; remainingCount?: number; averageFillPrice?: number; averageFee?: number; tsMs: number }
  /**
   * Nothing was amended: Kalshi refused it before the exchange, or it was not sent. A `not_found` may mean the order filled, was canceled or
   * expired, or the request reached another shard or account: read the order before acting on it.
   */
  | { kind: 'refused'; status: number; code: AmendErrorCode | LocalRefusal }
  /** It may or may not have been amended: look the order up before sending anything else for it, never resend blind. */
  | { kind: 'unknown' };

/** The amend (fluffyfiesta's decision 26 point 2), kept off `OrderClient` so its stand-ins need no change until the gateway uses it. */
export interface OrderAmender {
  /** `mayStillSend` is create's: asked right before signing and sending; false (or a throw) gives { kind: 'refused', status: 0, code: 'withdrawn' } and no request. */
  amend(r: AmendRequest, opts?: { mayStillSend?: () => boolean }): Promise<AmendOutcome>;
}

export interface BatchCancelEntry {
  orderId: string;
  marketTicker: string;
}
/** An entry's `not-found` is as a single cancel's: verify with `getOrder` before counting the order gone. */
export type BatchCancelResult =
  | { orderId: string; kind: 'canceled'; reducedBy: number }
  | { orderId: string; kind: 'not-found' }
  | { orderId: string; kind: 'refused'; code: OrderErrorCode }
  | { orderId: string; kind: 'unknown' };
export type BatchCancelOutcome =
  | { kind: 'done'; results: BatchCancelResult[] }
  | { kind: 'refused'; status: number; code: OrderErrorCode | LocalRefusal }
  | { kind: 'unknown' };

export interface KalshiOrder {
  orderId: string;
  clientOrderId: string;
  ticker: string;
  bookSide: BookSide;
  status: 'resting' | 'canceled' | 'executed';
  /** $0.0001 units. */
  yesPrice: number;
  /** 0.01-contract units. */
  fillCount: number;
  remainingCount: number;
  initialCount: number;
  orderGroupId?: string;
  /** `created_time` in Unix milliseconds, when Kalshi gives one in the strict ISO form with a zone (it may be null). */
  createdTimeMs?: number;
  /** `subaccount_number` (0 for the primary account), when Kalshi gives one. */
  subaccount?: number;
  /** `exchange_index`, the shard the order rests on, when Kalshi gives a valid one (docs.kalshi.com get-orders, verified 2026-11-23): absent is unknown, never 0 (shard funding's holds). */
  exchangeIndex?: number;
  /**
   * What the order's fills have cost and the fees charged on them so far, $0.000001 units (`taker_fill_cost_dollars`,
   * `maker_fill_cost_dollars`, `taker_fees_dollars`, `maker_fees_dollars`), each when Kalshi gives a readable one: absent is unknown,
   * never 0 (step 7b-iv, KaDesk's decision 28 point 3).
   */
  takerFillCost?: number;
  makerFillCost?: number;
  takerFees?: number;
  makerFees?: number;
}

/**
 * Kalshi's historical cutoff (`GET /historical/cutoff`): orders canceled or executed before `orders_updated_ts` are only in
 * `GET /historical/orders`, and fills before `trades_created_ts` only in `GET /historical/fills` (step 10a; KaDesk's decision 48). `tradesCreatedMs` is
 * left out when Kalshi's answer lacks it or it can't be read.
 */
export type CutoffRead = { kind: 'ok'; ordersUpdatedMs: number; tradesCreatedMs?: number } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };

/**
 * One page query of fills, every subaccount (no `subaccount` parameter is sent). `minTs` is Unix SECONDS, a whole number >= 0 (Kalshi's docs
 * give "Unix timestamp" without the unit: unverified; the catch-up's 10-minute overlap and dedupe make either reading safe).
 */
export interface FillsQuery {
  minTs?: number;
  cursor?: string;
  /** 1 to 1000. */
  limit?: number;
}
/** A fill read over REST: parsed into the private feed's shape, with the item's JSON (`JSON.stringify` of the item as received). */
export interface RestFill {
  fill: PrivateFill;
  raw: string;
}
/** `skipped` counts the items of the page that did not parse. */
export type FillsRead = { kind: 'ok'; fills: RestFill[]; cursor: string; skipped: number } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };
/** The fill reads (step 10a; KaDesk's decision 48), kept off `OrderClient` so its stand-ins need no change. */
export interface FillReader {
  /** `GET /portfolio/fills`, one page. */
  getFills(q: FillsQuery): Promise<FillsRead>;
  /** `GET /historical/fills` (fills before Kalshi's cutoff for fills), one page. */
  getHistoricalFills(q: FillsQuery): Promise<FillsRead>;
  /** `GET /historical/cutoff` (the same call `OrderClient` has). */
  historicalCutoff(): Promise<CutoffRead>;
}

/** `skipped` counts the orders of the page that did not parse: a "not found" from a page with `skipped > 0` proves nothing. */
export type OrdersRead = { kind: 'ok'; orders: KalshiOrder[]; cursor: string; skipped: number } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };
/** A `not-found` proves nothing alone, and neither does a `resting` read just after a cancel: Kalshi's reads lag its writes. */
export type OrderRead = { kind: 'ok'; order: KalshiOrder } | { kind: 'not-found' } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };

export type OrderFetch = (
  url: string,
  init: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect: 'error' },
) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * An order group as Kalshi reads it (step 8a; docs/stopping.md, "The order group, Kalshi's backstop"). Kalshi's reads give no "triggered"
 * state (verified 2026-11-18): `autoCancel` is `is_auto_cancel_enabled`, whose meaning Kalshi's docs don't give (a production check can read it
 * before and after a trigger).
 */
export interface KalshiOrderGroup {
  id: string;
  autoCancel: boolean;
  /** Its orders' IDs (a get gives them; a list doesn't). */
  orderIds?: string[];
  /** `contracts_limit_fp`, in 0.01-contract units (200 is 2 contracts), when Kalshi gives a readable one. */
  contractsLimit?: number;
  /** `exchange_index`, when Kalshi gives a valid one (Kenning's decision 39); left out otherwise. */
  exchangeIndex?: number;
}
export type GroupCreated =
  | { kind: 'created'; orderGroupId: string }
  | { kind: 'refused'; status: number; code: OrderErrorCode | LocalRefusal }
  /** No answer worth reading: a group may have been made, empty. List the groups before making another. */
  | { kind: 'unknown' };
/** A 404 carries its code: only `order_group_not_found` says Kalshi has no such group. */
export type GroupRead =
  | { kind: 'ok'; group: KalshiOrderGroup }
  | { kind: 'not-found'; code: OrderErrorCode }
  | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };
export type GroupsRead = { kind: 'ok'; groups: KalshiOrderGroup[] } | { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' };
/** A trigger, a reset or a delete. Any 4xx after a lost attempt is `unknown`; a 404 otherwise is `not-found` with its code. */
export type GroupDone =
  | { kind: 'done' }
  | { kind: 'not-found'; code: OrderErrorCode }
  | { kind: 'refused'; status: number; code: OrderErrorCode | LocalRefusal }
  | { kind: 'unknown' };

export interface OrderClient {
  /** `mayStillSend` is asked right before signing and sending (after the queue wait): false gives { kind: 'refused', status: 0, code: 'withdrawn' } and no request. A throw counts as false. */
  create(r: OrderRequest, opts?: { mayStillSend?: () => boolean }): Promise<CreateOutcome>;
  cancel(orderId: string, marketTicker: string, priority?: 'cancel' | 'kill'): Promise<CancelOutcome>;
  /** Repeated order IDs are dropped silently, the first kept. */
  batchCancel(entries: BatchCancelEntry[], priority?: 'cancel' | 'kill'): Promise<BatchCancelOutcome>;
  /**
   * `GET /portfolio/orders`, one page. `eventTicker` filters by one event (Kalshi's `event_ticker`). `subaccount` names the account (0, the
   * primary, to 63): left out, Kalshi lists every subaccount's orders, so a read that feeds a cap or never-flip names it (docs/positions.md,
   * "Which account").
   */
  getOrders(q: { ticker?: string; eventTicker?: string; status?: 'resting' | 'canceled' | 'executed'; minTs?: number; cursor?: string; limit?: number; subaccount?: number }): Promise<OrdersRead>;
  getOrder(orderId: string): Promise<OrderRead>;
  /** `GET /historical/orders` (orders canceled or executed before the cutoff): the same orders as `getOrders` reads, one page. `ticker` filters by market and `subaccount` names the account (0, the primary, to 63), each checked as `getOrders` checks it. */
  getHistoricalOrders(q: { ticker?: string; minTs?: number; cursor?: string; limit?: number; subaccount?: number }): Promise<OrdersRead>;
  /** `GET /historical/cutoff`: where the cutoff for orders is now. */
  historicalCutoff(): Promise<CutoffRead>;
  /**
   * The order-group calls the core may use (step 8a; under `/portfolio/order_groups`, the trading account; the module header's "Order groups").
   * `contractsLimit` is in 0.01-contract units, whole contracts only: 100 (1 contract) to `MAX_GROUP_LIMIT`. `exchangeIndex` is the exchange shard the
   * group lives on (Kenning's decision 39): an integer 0 to 1000, else a local `bad-request` and nothing is sent. Every write names it; the reads take none.
   */
  createGroup(contractsLimit: number, exchangeIndex: number): Promise<GroupCreated>;
  getGroup(orderGroupId: string): Promise<GroupRead>;
  listGroups(): Promise<GroupsRead>;
  /**
   * `PUT /portfolio/order_groups/{id}/limit` (step 13b): the group's limit, in 0.01-contract units, whole contracts only (100 to `MAX_GROUP_LIMIT`).
   * Names the trading account as the group reads do. The group keeper raises the limit while the caps are lifted and lowers it again after.
   * Kalshi triggers the group at once if the new limit is already reached. The outcomes are a trigger's (`GroupDone`).
   */
  updateGroupLimit(orderGroupId: string, contractsLimit: number, exchangeIndex: number): Promise<GroupDone>;
}

/**
 * The calls that change a group's state, kept off `OrderClient` so the code that trades never holds them: improvedbroccoli's own trigger and reset are
 * main's (KaDesk's decision 30 point 5), and a reset or a delete from the core could undo the backstop without the owner. Only a production check of the
 * order-group calls takes them.
 */
export interface OrderGroupAdmin {
  triggerGroup(orderGroupId: string, exchangeIndex: number): Promise<GroupDone>;
  resetGroup(orderGroupId: string, exchangeIndex: number): Promise<GroupDone>;
  deleteGroup(orderGroupId: string, exchangeIndex: number): Promise<GroupDone>;
}

export interface OrderClientOptions {
  environment: Environment;
  /** A synthetic run sends nothing: every call is refused `synthetic`. */
  synthetic: boolean;
  /** Checked as the read client checks its address (`addressVerdict`); a bad one throws here. Taken without a trailing slash. */
  baseUrl: string;
  fetch: OrderFetch;
  tradingKey: () => TradingKey | undefined;
  readKey: () => TradingKey | undefined;
  /**
   * Whether the trading key may place orders (the core's keys, `ordersAllowed()`; false when main handed the key for cancels only). Asked at an
   * order's create and at an amend, early and again right before signing. Given, anything but exactly `true` (a throw included) refuses the
   * create or the amend `no-trading-key` with nothing sent. It never touches a cancel, a batch cancel or an order group call. Absent: no check.
   */
  ordersAllowed?: () => boolean;
  /**
   * The trading account, asked at use time (step 12b): an integer 0 to 63, or undefined for none; a throw counts as undefined. A group's
   * create names it and is refused `no-subaccount` without one; the group reads name it, or the primary account (0) without one. An order's
   * create does not ask for it: the request carries its own `subaccount`.
   */
  account: () => number | undefined;
  writer: PriorityWriter;
  readLimiter: TokenBucket;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /**
   * The clock for the signature's timestamp, in milliseconds: in a real run, Kalshi's time by the core's measured offset (step 9c-i). Default
   * `Date.now`. It also stands in for a create's missing `ts_ms`; the code that reads that time trusts it only near the PC's clock.
   */
  now?: () => number;
  /** Injectable for tests: the wait between retries. */
  sleep?: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

/** What one create costs the write bucket, and one cancel (per order). */
export const CREATE_COST = 10;
export const CANCEL_COST = 2;
/** What one amend costs: Kalshi's default, as a create's (its endpoint-cost list, the authoritative list of non-default costs, had no entry for the amend on 2026-11-27: docs/kalshi-facts.md). */
export const AMEND_COST = 10;
/** Each order-group call: Kalshi's default cost (its docs give none for these; unverified, 2026-11-18). */
export const GROUP_COST = 10;
/** The largest contracts limit Kalshi's guide gives for a group, 1,000,000 contracts, in 0.01-contract units. */
export const MAX_GROUP_LIMIT = 100_000_000;
/** Cancels (single and batch) are tried this many times in all, 500 ms apart and then 1 s. */
export const CANCEL_ATTEMPTS = 3;
/** The read client's rule: the first try and 4 retries. */
export const READ_ATTEMPTS = 5;
export const RETRY_BASE_MS = 500;
export const DEFAULT_TIMEOUT_MS = 15_000;
/** A sanity ceiling on one create's count, in 0.01-contract units (10,000 contracts). The gateway's caps stay primary. */
export const MAX_CREATE_COUNT = 1_000_000;
/**
 * Token costs of the reads. Kalshi's docs give no cost for these reads (unverified, 2026-11-18); most requests cost the default of 10,
 * so the two historical reads are taken at 10.
 */
const READ_COSTS = { 'get-orders': 10, 'get-order': 2, 'get-historical-orders': 10, 'get-cutoff': 10, 'get-fills': 10, 'get-historical-fills': 10 } as const;
type ReadCall = keyof typeof READ_COSTS;

/** Kalshi's error codes we know, the table in docs/order-entry.md. Anything else a body says is 'other'. */
const SERVER_CODES: ReadonlySet<string> = new Set<OrderErrorCode>([
  'order_already_exists',
  'trading_is_paused',
  'exchange_is_paused',
  'market_inactive',
  'insufficient_balance',
  'insufficient_shard_balance',
  'invalid_order',
  'invalid_parameters',
  'invalid_price',
  'invalid_order_size',
  'too_many_open_orders',
  'exceeded_order_group_contracts_limit',
  'too_many_orders_in_batch',
  'market_not_found',
  'order_group_not_found',
  'not_found',
  'permission_denied',
  'too_many_requests',
]);

/** Codes (Kalshi's order_errors page) that say the exchange may still have processed the request, at any status. A 408 says the same. */
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set(['context_canceled', 'deadline_exceeded', 'context_deadline_exceeded', 'service_unavailable', 'internal_server_error']);

/** The statuses Kalshi documents as stopping before the exchange: the only ones a create's refusal (and an amend's) may have. */
const CREATE_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 409, 429]);

/** Kalshi's amend codes (`AmendErrorCode` beside create's): read only from an amend's answer, so no other call's outcome changes. */
const AMEND_CODES: ReadonlySet<string> = new Set<AmendErrorCode>([
  'invalid_amend_quantity_for_order',
  'order_ticker_mismatch',
  'order_side_mismatch',
  'order_id_and_client_order_id_mismatch',
  'AMEND_ORDER_NO_OP',
  'EXPIRED_TIMESTAMP',
  'TRADING_BLOCKED',
]);

// What improvedbroccoli makes itself is checked strictly: the client order ID, and a create's ticker.
const CLIENT_ORDER_ID = /^[A-Za-z0-9_\-:+=/]{1,64}$/;
const TICKER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// What Kalshi issued (order IDs, order group IDs, the tickers of cancels and reads) is only checked for being sane text: `encodeURIComponent`
// protects the path, and a pattern here could refuse a whole kill sweep for one odd ID.
/** A Kalshi-issued ID or a ticker: 1 to 200 characters with no control character, and never `.` or `..` (a URL parser would collapse it as a path segment). */
const KALSHI_ID = /^(?!\.{1,2}$)[^\p{Cc}]{1,200}$/u;
/** An order group's ID: letters, digits, `_` and `-` (Kalshi's are UUID-like), 1 to 200, as main's key service checks it. */
export const GROUP_ID = /^[A-Za-z0-9_-]{1,200}$/;
const POST_ONLY_CROSS = /post[ _-]?only[ _-]?cross/i;

type Call =
  | 'create'
  | 'amend'
  | 'cancel'
  | 'batch-cancel'
  | 'get-orders'
  | 'get-order'
  | 'get-historical-orders'
  | 'get-cutoff'
  | 'get-fills'
  | 'get-historical-fills'
  | 'group-create'
  | 'group-get'
  | 'group-list'
  | 'group-trigger'
  | 'group-reset'
  | 'group-delete'
  | 'group-update';
/**
 * What one request came to: an answer (the body is undefined if it couldn't be read), nothing (timeout, network error), a refused redirect,
 * or a local refusal (no request was made: a key gone, a signer that threw, a writer that did not run it, a withdrawn create).
 */
type Wire = { kind: 'answer'; status: number; body: string | undefined } | { kind: 'no-answer' } | { kind: 'redirect' } | { kind: 'local'; code: LocalRefusal };
type Answer = { status: number; body: string | undefined };

function checkAddress(baseUrl: string, environment: Environment): void {
  const verdict = addressVerdict(baseUrl, environment, REST_SCHEMES);
  if (verdict === 'taken') return;
  if (verdict === 'unreadable') throw new Error(`a ${environment} order client was given an address it cannot read`);
  if (verdict === 'other-environment') {
    throw new Error(`a ${environment} order client can't use a demo address`);
  }
  throw new Error(`a ${environment} order client takes only an https address on Kalshi's ${environment} domain, or an http one on this PC for a test's fake`);
}

/** As the read client does: Node's fetch rejects a refused redirect with a message or cause that mentions it. */
function isRedirectRefusal(err: unknown): boolean {
  const text = (e: unknown): string => (e instanceof Error ? e.message : '');
  return /redirect/i.test(text(err)) || /redirect/i.test(text((err as { cause?: unknown } | null)?.cause));
}

/** An account number Kalshi has: an integer from 0 (the primary) to 63. */
function isAccount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 63;
}

/** An exchange index Kalshi has: a safe integer from 0 to 1000 (Kenning's decision 39). */
function isExchangeIndex(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1000;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Kalshi's fixed-point text (or a plain JSON number) as whole units of 10^-digits: exact, not negative, safe. Null for anything else. */
function fixedUnits(v: unknown, digits: number): number | null {
  const plain = toPlainDecimal(v);
  if (plain === null) return null;
  const d = parseExactDecimal(plain);
  if (d === null || d.units < 0n) return null;
  let units = d.units;
  if (d.scale > digits) {
    const extra = 10n ** BigInt(d.scale - digits);
    if (units % extra !== 0n) return null; // finer than one unit: not representable
    units /= extra;
  } else {
    units *= 10n ** BigInt(digits - d.scale);
  }
  return units > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(units);
}
const priceUnits = (v: unknown): number | null => fixedUnits(v, 4);
/**
 * A dollar amount as $0.000001 units when it is there and exact, else undefined (absent, null or unreadable: unknown, never 0). `unreadable`
 * is told of one that is there but can't be read, so the caller can say so.
 */
function optionalMoney(v: unknown, unreadable: () => void): number | undefined {
  if (v === undefined || v === null) return undefined;
  let units: number | null = null;
  try {
    units = fixedUnits(v, 6);
  } catch {
    units = null;
  }
  if (units === null) unreadable();
  return units ?? undefined;
}
const countUnits = (v: unknown): number | null => fixedUnits(v, 2);

/** A price or fee as $0.0001 units, rounded to the nearest unit (Kalshi's averages have up to 6 decimals), or null when it doesn't parse. For a figure that never decides an outcome. */
function lenientPriceUnits(v: unknown): number | null {
  try {
    const plain = toPlainDecimal(v);
    if (plain === null) return null;
    const d = parseExactDecimal(plain);
    if (d === null || d.units < 0n) return null;
    let units = d.units;
    if (d.scale > 4) {
      const div = 10n ** BigInt(d.scale - 4);
      units = (units + div / 2n) / div;
    } else {
      units *= 10n ** BigInt(4 - d.scale);
    }
    return units > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(units);
  } catch {
    return null;
  }
}

/** The `error` object of an error body (or the body itself, for a malformed one). */
function errorBody(body: string | undefined): Record<string, unknown> {
  const parsed = parseJson(body);
  return isRecord(parsed) && isRecord(parsed.error) ? parsed.error : isRecord(parsed) ? parsed : {};
}

/** Kalshi's own error code when it is a plain lowercase word (`insufficient_scope`), for a group call's log line; never its message. */
function kalshiCode(body: string | undefined): string | undefined {
  const code = errorBody(body).code;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{1,40}$/.test(code) ? code : undefined;
}

/** The error code a refused call maps to. A 401 is 'unauthorized' and a 429 'too_many_requests' whatever the body says. */
function codeOf(status: number, body: string | undefined): OrderErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 429) return 'too_many_requests';
  const err = errorBody(body);
  const code = err.code;
  if (code === 'invalid_order') {
    const text = [err.details, err.message].map((x) => (typeof x === 'string' ? x : isRecord(x) || Array.isArray(x) ? safeStringify(x) : '')).join(' ');
    if (POST_ONLY_CROSS.test(text)) return 'post_only_cross';
  }
  if (typeof code === 'string' && SERVER_CODES.has(code)) return code as OrderErrorCode;
  return status === 404 ? 'not_found' : 'other';
}

/**
 * The code a refused amend maps to: a 401 and a 429 as `codeOf` says, then an amend code of the list, a code starting `ID_parse_error` (a
 * malformed client order ID, old or new) as `invalid_parameters` (a create's code for one), and otherwise `codeOf`'s.
 */
function amendCodeOf(status: number, body: string | undefined): AmendErrorCode {
  if (status === 401 || status === 429) return codeOf(status, body);
  const code = errorBody(body).code;
  if (typeof code === 'string') {
    if (AMEND_CODES.has(code)) return code as AmendErrorCode;
    if (code.startsWith('ID_parse_error')) return 'invalid_parameters';
  }
  return codeOf(status, body);
}

/** A 4xx or 5xx that says the exchange may still have processed the request: a 408, or a code of `UNKNOWN_OUTCOME_CODES`. */
function outcomeUnknown(status: number, body: string | undefined): boolean {
  if (status < 400) return false;
  if (status === 408) return true;
  const code = errorBody(body).code;
  return typeof code === 'string' && UNKNOWN_OUTCOME_CODES.has(code);
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

/** An order of a read. Null when it doesn't parse; the caller counts those, they are never dropped silently. */
function parseOrder(v: unknown, unreadableMoney: () => void = () => undefined): KalshiOrder | null {
  if (!isRecord(v)) return null;
  const { order_id, client_order_id, ticker, book_side, status, order_group_id } = v;
  if (typeof order_id !== 'string' || order_id === '') return null;
  if (client_order_id !== undefined && client_order_id !== null && typeof client_order_id !== 'string') return null;
  if (typeof ticker !== 'string' || ticker === '') return null;
  if (book_side !== 'bid' && book_side !== 'ask') return null;
  if (status !== 'resting' && status !== 'canceled' && status !== 'executed') return null;
  if (order_group_id !== undefined && order_group_id !== null && typeof order_group_id !== 'string') return null;
  const yesPrice = priceUnits(v.yes_price_dollars);
  const fillCount = countUnits(v.fill_count_fp);
  const remainingCount = countUnits(v.remaining_count_fp);
  const initialCount = countUnits(v.initial_count_fp);
  if (yesPrice === null || fillCount === null || remainingCount === null || initialCount === null) return null;
  const order: KalshiOrder = {
    orderId: order_id,
    clientOrderId: typeof client_order_id === 'string' ? client_order_id : '',
    ticker,
    bookSide: book_side,
    status,
    yesPrice,
    fillCount,
    remainingCount,
    initialCount,
  };
  if (typeof order_group_id === 'string' && order_group_id !== '') order.orderGroupId = order_group_id;
  // The fills' costs and fees are read leniently: one that can't be read is unknown, and the order still counts.
  const takerFillCost = optionalMoney(v.taker_fill_cost_dollars, unreadableMoney);
  if (takerFillCost !== undefined) order.takerFillCost = takerFillCost;
  const makerFillCost = optionalMoney(v.maker_fill_cost_dollars, unreadableMoney);
  if (makerFillCost !== undefined) order.makerFillCost = makerFillCost;
  const takerFees = optionalMoney(v.taker_fees_dollars, unreadableMoney);
  if (takerFees !== undefined) order.takerFees = takerFees;
  const makerFees = optionalMoney(v.maker_fees_dollars, unreadableMoney);
  if (makerFees !== undefined) order.makerFees = makerFees;
  const created = isoToMs(v.created_time);
  if (created !== null && created >= 0) order.createdTimeMs = created;
  const sub = v.subaccount_number;
  if (typeof sub === 'number' && Number.isSafeInteger(sub) && sub >= 0 && sub <= 63) order.subaccount = sub;
  if (isExchangeIndex(v.exchange_index)) order.exchangeIndex = v.exchange_index;
  return order;
}

/**
 * A 201's body. Only `order_id`, `fill_count` and `remaining_count` can fail it: an order that Kalshi accepted must not be called
 * unknown because a figure beside them is odd. The averages are rounded to the nearest $0.0001 or left out; a missing `ts_ms` is the
 * client's signing clock (Kalshi's time by the measured offset in a real run).
 */
function parseCreated(text: string | undefined, now: () => number): Extract<CreateOutcome, { kind: 'placed' }> | null {
  const v = parseJson(text);
  if (!isRecord(v)) return null;
  const { order_id, client_order_id, ts_ms } = v;
  if (typeof order_id !== 'string' || order_id === '') return null;
  const fillCount = countUnits(v.fill_count);
  const remainingCount = countUnits(v.remaining_count);
  if (fillCount === null || remainingCount === null) return null;
  const tsMs = typeof ts_ms === 'number' && Number.isFinite(ts_ms) && ts_ms >= 0 ? ts_ms : now();
  const placed: Extract<CreateOutcome, { kind: 'placed' }> = { kind: 'placed', orderId: order_id, fillCount, remainingCount, tsMs };
  if (typeof client_order_id === 'string') placed.clientOrderId = client_order_id;
  if (v.average_fill_price !== undefined && v.average_fill_price !== null) {
    const p = lenientPriceUnits(v.average_fill_price);
    if (p !== null) placed.averageFillPrice = p;
  }
  if (v.average_fee_paid !== undefined && v.average_fee_paid !== null) {
    const f = lenientPriceUnits(v.average_fee_paid);
    if (f !== null) placed.averageFee = f;
  }
  return placed;
}

/**
 * An amend's 200 (a flat object: `order_id` and `ts_ms`, and the rest only when it applies). `another-order` when its `order_id` is not the one
 * asked for (Kalshi's known defect: the answer may describe another order, so its figures are not this one's); `unreadable` when there is no
 * `order_id`, or a `fill_count` or `remaining_count` is there but can't be read (absent or null is left out: unknown, never 0). `more-than-asked`
 * when the two counts given (either alone, or their sum when both are there) exceed the `remainingAsked` of the request: what the amend filled
 * and what rests after it come out of the remainder asked (less when the caller's fill count was behind Kalshi's), so a correct answer can't
 * hold more. The averages are read leniently and a missing `ts_ms` is the signing clock, as a create's.
 */
function parseAmended(
  text: string | undefined,
  orderId: string,
  remainingAsked: number,
  now: () => number,
): Extract<AmendOutcome, { kind: 'amended' }> | 'unreadable' | 'another-order' | 'more-than-asked' {
  const v = parseJson(text);
  if (!isRecord(v)) return 'unreadable';
  const { order_id, client_order_id, ts_ms } = v;
  if (typeof order_id !== 'string' || order_id === '') return 'unreadable';
  if (order_id !== orderId) return 'another-order';
  const tsMs = typeof ts_ms === 'number' && Number.isFinite(ts_ms) && ts_ms >= 0 ? ts_ms : now();
  const amended: Extract<AmendOutcome, { kind: 'amended' }> = { kind: 'amended', orderId: order_id, tsMs };
  if (v.fill_count !== undefined && v.fill_count !== null) {
    const filled = countUnits(v.fill_count);
    if (filled === null) return 'unreadable';
    amended.filledByAmend = filled;
  }
  if (v.remaining_count !== undefined && v.remaining_count !== null) {
    const remaining = countUnits(v.remaining_count);
    if (remaining === null) return 'unreadable';
    amended.remainingCount = remaining;
  }
  if ((amended.filledByAmend ?? 0) + (amended.remainingCount ?? 0) > remainingAsked) return 'more-than-asked';
  if (typeof client_order_id === 'string') amended.clientOrderId = client_order_id;
  if (v.average_fill_price !== undefined && v.average_fill_price !== null) {
    const p = lenientPriceUnits(v.average_fill_price);
    if (p !== null) amended.averageFillPrice = p;
  }
  if (v.average_fee_paid !== undefined && v.average_fee_paid !== null) {
    const f = lenientPriceUnits(v.average_fee_paid);
    if (f !== null) amended.averageFee = f;
  }
  return amended;
}

export function createOrderClient(o: OrderClientOptions): OrderClient & OrderGroupAdmin & FillReader & OrderAmender {
  if (o?.environment !== 'production') throw new Error('the order client needs its environment: production');
  const baseUrl = o.baseUrl.replace(/\/+$/, '');
  checkAddress(baseUrl, o.environment);
  // The signed path is the full URL path without the query: the base URL's own path, then the route (as the read client signs).
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { writer, readLimiter } = o;

  const log = (call: Call, text: string): void => {
    try {
      o.log(`order ${call}: ${text}`);
    } catch {
      // a line that can't be written is lost
    }
  };
  const throttled = (): void => {
    try {
      writer.throttled();
    } catch {
      // the writer slows itself; nothing else depends on it
    }
  };
  const succeeded = (): void => {
    try {
      writer.succeeded();
    } catch {
      // the writer's rate only climbs back more slowly
    }
  };
  /** What a write's answer tells the writer: a 429 slows it, a 2xx speeds it up, nothing else does. */
  const tellWriter = (wire: Wire): void => {
    if (wire.kind !== 'answer') return;
    if (wire.status === 429) throttled();
    else if (wire.status >= 200 && wire.status < 300) succeeded();
  };

  const refusedLocally = (call: Call, code: LocalRefusal): { kind: 'refused'; status: number; code: LocalRefusal } => {
    log(call, `refused locally (${code})`);
    return { kind: 'refused', status: 0, code };
  };

  /** The refusals before any request, in order: synthetic, no trading key. */
  const writeKey = (): TradingKey | LocalRefusal => {
    if (o.synthetic) return 'synthetic';
    const key = safeKey(o.tradingKey);
    return key ?? 'no-trading-key';
  };
  /** An order's create takes the trading key only while the key may place orders (`ordersAllowed`; a throw is no). */
  const createKey = (): TradingKey | LocalRefusal => {
    if (o.synthetic) return 'synthetic';
    if (o.ordersAllowed !== undefined) {
      try {
        if ((o.ordersAllowed() as unknown) !== true) return 'no-trading-key';
      } catch {
        return 'no-trading-key';
      }
    }
    return writeKey();
  };
  const readKey = (): TradingKey | LocalRefusal => {
    if (o.synthetic) return 'synthetic';
    return safeKey(o.readKey) ?? 'no-read-key';
  };

  /**
   * One request. The key is taken here, right before signing (a write waits in the writer's queue first), and headers are fresh for every
   * attempt. A key that is gone or a signer that throws is a local refusal: nothing was sent.
   */
  const send = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, keyNow: () => TradingKey | LocalRefusal, body?: unknown): Promise<Wire> => {
    const key = keyNow();
    if (typeof key === 'string') return { kind: 'local', code: key };
    let url: string;
    let init: Parameters<OrderFetch>[1];
    try {
      const text = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': 'improvedbroccoli',
        ...(text === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...authHeaders(key.signer, key.keyId, method, `${basePath}${route}`, now()),
      };
      init = { method, headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' };
      if (text !== undefined) init.body = text;
      url = `${baseUrl}${route}`;
    } catch {
      return { kind: 'local', code: 'not-sent' };
    }
    try {
      const res = await o.fetch(url, init);
      const answer = await res.text().catch(() => undefined);
      return { kind: 'answer', status: res.status, body: answer };
    } catch (err) {
      return isRedirectRefusal(err) ? { kind: 'redirect' } : { kind: 'no-answer' };
    }
  };

  /**
   * A write that may be retried (cancels). Returns the answer that ended it, or undefined when it ended without one worth reading: no answer
   * on any attempt, a refused redirect, a local refusal (`local`: nothing was sent, and it is not retried), or a 429, a 5xx, a 408 or an
   * unknown-outcome code on the last attempt. `lost` says whether an attempt got no answer, a 5xx, a 408 or an unknown-outcome code (its
   * effect is unknown, unlike a 429's, which Kalshi refused before doing anything). With `retryLost` false, a lost attempt ends it at once (a
   * group's create, which a second attempt could repeat); a 429 is still retried.
   */
  const writeWithRetry = async (
    call: Call,
    priority: WritePriority,
    cost: number,
    request: () => Promise<Wire>,
    retryLost = true,
  ): Promise<{ answer: Answer | undefined; lost: boolean; local?: LocalRefusal }> => {
    let lost = false;
    for (let attempt = 0; attempt < CANCEL_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
      let wire: Wire;
      try {
        wire = await writer.run(priority, cost, request);
      } catch {
        wire = { kind: 'local', code: 'not-sent' };
      }
      if (wire.kind === 'local') return { answer: undefined, lost, local: wire.code };
      if (wire.kind === 'redirect') {
        log(call, 'a redirect was refused; outcome unknown');
        return { answer: undefined, lost: true };
      }
      tellWriter(wire);
      const attemptLost = wire.kind === 'no-answer' || wire.status >= 500 || outcomeUnknown(wire.status, wire.body);
      const retryable = attemptLost || (wire.kind === 'answer' && wire.status === 429);
      if (!retryable) return { answer: wire as Answer, lost };
      if (attemptLost) lost = true;
      const what = wire.kind === 'no-answer' ? 'no answer' : `answer ${wire.status}`;
      if (attemptLost && !retryLost) {
        log(call, `${what}; outcome unknown`);
        return { answer: undefined, lost };
      }
      log(call, attempt + 1 < CANCEL_ATTEMPTS ? `${what}; trying again` : `${what}; outcome unknown`);
    }
    return { answer: undefined, lost };
  };

  /** How a cancel or batch cancel that ended without an answer is told: not sent (and nothing lost earlier) is a local refusal, anything else unknown. */
  const endedWithoutAnswer = (call: Call, lost: boolean, local: LocalRefusal | undefined): { kind: 'refused'; status: number; code: LocalRefusal } | { kind: 'unknown' } => {
    if (local === undefined) return { kind: 'unknown' };
    if (lost) {
      log(call, `not sent (${local}) after a lost attempt; outcome unknown`);
      return { kind: 'unknown' };
    }
    return refusedLocally(call, local);
  };

  /**
   * A read, retried as the read client retries: a 429, a 5xx and a network error with backoff; a 4xx at once. It waits for the read limiter at
   * `priority`: interactive for the order reads, background for the fill reads (step 10a: the catch-up must not hold back what the owner is looking at).
   */
  const readWithRetry = async (
    call: ReadCall,
    route: string,
    key: TradingKey,
    priority: Priority = Priority.Interactive,
  ): Promise<{ answer: Answer } | { failed: OrderErrorCode | LocalRefusal | 'unreadable' }> => {
    let last: OrderErrorCode = 'other';
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(Math.min(30_000, RETRY_BASE_MS * 2 ** (attempt - 1)));
      try {
        await readLimiter.acquire(READ_COSTS[call], priority);
      } catch {
        log(call, 'the read limiter refused it');
        return { failed: 'other' };
      }
      let wire = await send('GET', route, () => key);
      // An answer whose body can't be read is a network failure, retried like one.
      if (wire.kind === 'answer' && wire.status === 200 && wire.body === undefined) wire = { kind: 'no-answer' };
      if (wire.kind === 'local') {
        log(call, `not sent (${wire.code})`);
        return { failed: wire.code };
      }
      if (wire.kind === 'redirect') {
        log(call, 'a redirect was refused');
        return { failed: 'other' };
      }
      if (wire.kind === 'answer') {
        if (wire.status === 200 && wire.body !== undefined) {
          readLimiter.succeeded?.();
          return { answer: wire };
        }
        if (wire.status === 429) readLimiter.throttled?.();
        if (wire.status < 400) {
          log(call, `answer ${wire.status} could not be used`);
          return { failed: 'unreadable' };
        }
        if (wire.status < 500 && wire.status !== 429) return { answer: wire };
        last = wire.status === 429 ? 'too_many_requests' : 'other';
        log(call, `answer ${wire.status}; ${attempt + 1 < READ_ATTEMPTS ? 'trying again' : 'giving up'}`);
      } else {
        last = 'other';
        log(call, `no answer; ${attempt + 1 < READ_ATTEMPTS ? 'trying again' : 'giving up'}`);
      }
    }
    return { failed: last };
  };

  const failedRead = (call: ReadCall, status: number, code: OrderErrorCode | LocalRefusal | 'unreadable'): { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' } => {
    log(call, `read failed (${status}, ${code})`);
    return { kind: 'failed', code };
  };

  // ---- the calls ----------------------------------------------------------------------------------------------------------------

  const validCreate = (r: OrderRequest): { body: Record<string, unknown> } | undefined => {
    try {
      if (!isRecord(r)) return undefined;
      if (typeof r.ticker !== 'string' || !TICKER.test(r.ticker)) return undefined;
      if (r.bookSide !== 'bid' && r.bookSide !== 'ask') return undefined;
      if (r.timeInForce !== 'good_till_canceled' && r.timeInForce !== 'immediate_or_cancel') return undefined;
      if (typeof r.postOnly !== 'boolean' || typeof r.reduceOnly !== 'boolean' || typeof r.cancelOrderOnPause !== 'boolean') return undefined;
      if (r.reduceOnly && r.timeInForce !== 'immediate_or_cancel') return undefined;
      if (typeof r.clientOrderId !== 'string' || !CLIENT_ORDER_ID.test(r.clientOrderId)) return undefined;
      if (r.orderGroupId !== undefined && (typeof r.orderGroupId !== 'string' || !KALSHI_ID.test(r.orderGroupId))) return undefined;
      if (typeof r.count === 'number' && r.count > MAX_CREATE_COUNT) return undefined;
      if (!isAccount(r.subaccount)) return undefined;
      const price = priceText(r.yesPrice);
      const count = countText(r.count);
      const body: Record<string, unknown> = {
        ticker: r.ticker,
        side: r.bookSide,
        count,
        price,
        time_in_force: r.timeInForce,
        self_trade_prevention_type: 'taker_at_cross',
        client_order_id: r.clientOrderId,
        subaccount: r.subaccount,
      };
      // Options are sent only when set: Kalshi's defaults are off, and `reduce_only` is refused outside immediate-or-cancel.
      if (r.postOnly) body.post_only = true;
      if (r.reduceOnly) body.reduce_only = true;
      if (r.cancelOrderOnPause) body.cancel_order_on_pause = true;
      if (r.orderGroupId !== undefined) body.order_group_id = r.orderGroupId;
      return { body };
    } catch {
      return undefined; // priceText and countText throw a RangeError for a value out of range
    }
  };

  /** Asked inside the writer's task, right before signing: a throw counts as no. */
  const stillWanted = (opts: { mayStillSend?: () => boolean } | undefined): boolean => {
    const ask = opts?.mayStillSend;
    if (typeof ask !== 'function') return true;
    try {
      return ask() === true;
    } catch {
      return false;
    }
  };

  const create = async (r: OrderRequest, opts?: { mayStillSend?: () => boolean }): Promise<CreateOutcome> => {
    const early = createKey();
    if (typeof early === 'string') return refusedLocally('create', early);
    const valid = validCreate(r);
    if (!valid) return refusedLocally('create', 'bad-request');
    let wire: Wire;
    try {
      wire = await writer.run('order', CREATE_COST, async (): Promise<Wire> => {
        if (!stillWanted(opts)) return { kind: 'local', code: 'withdrawn' };
        return send('POST', '/portfolio/events/orders', createKey, valid.body);
      });
    } catch {
      wire = { kind: 'local', code: 'not-sent' };
    }
    if (wire.kind === 'local') return refusedLocally('create', wire.code);
    if (wire.kind === 'redirect') {
      log('create', 'a redirect was refused; outcome unknown');
      return { kind: 'unknown' };
    }
    if (wire.kind === 'no-answer') {
      log('create', 'no answer; outcome unknown');
      return { kind: 'unknown' };
    }
    tellWriter(wire);
    if (wire.status === 201) {
      const placed = parseCreated(wire.body, now);
      if (placed) return placed;
      log('create', 'the answer 201 could not be read; outcome unknown');
      return { kind: 'unknown' };
    }
    if (CREATE_REFUSAL_STATUSES.has(wire.status) && !outcomeUnknown(wire.status, wire.body)) {
      const code = codeOf(wire.status, wire.body);
      log('create', `Kalshi refused it (${wire.status}, ${code})`);
      return { kind: 'refused', status: wire.status, code };
    }
    log('create', `answer ${wire.status}; outcome unknown`);
    return { kind: 'unknown' };
  };

  /** An amend's route and body, or undefined when the request fails its own checks (nothing is sent). */
  const validAmend = (r: AmendRequest): { route: string; body: Record<string, unknown> } | undefined => {
    try {
      if (!isRecord(r)) return undefined;
      if (typeof r.orderId !== 'string' || !KALSHI_ID.test(r.orderId)) return undefined;
      if (typeof r.ticker !== 'string' || !TICKER.test(r.ticker)) return undefined;
      if (r.bookSide !== 'bid' && r.bookSide !== 'ask') return undefined;
      if (typeof r.filledCount !== 'number' || !Number.isSafeInteger(r.filledCount) || r.filledCount < 0) return undefined;
      if (typeof r.remainingCount !== 'number' || !Number.isSafeInteger(r.remainingCount) || r.remainingCount < 1) return undefined;
      if (r.clientOrderId !== undefined && (typeof r.clientOrderId !== 'string' || !CLIENT_ORDER_ID.test(r.clientOrderId))) return undefined;
      if (r.updatedClientOrderId !== undefined && (typeof r.updatedClientOrderId !== 'string' || !CLIENT_ORDER_ID.test(r.updatedClientOrderId))) return undefined;
      if (!isAccount(r.subaccount)) return undefined;
      // Kalshi's count is the order's total: what has filled plus what should rest after the amend.
      const total = r.filledCount + r.remainingCount;
      if (total > MAX_CREATE_COUNT) return undefined;
      const body: Record<string, unknown> = { ticker: r.ticker, side: r.bookSide, price: priceText(r.yesPrice), count: countText(total) };
      if (r.clientOrderId !== undefined) body.client_order_id = r.clientOrderId;
      if (r.updatedClientOrderId !== undefined) body.updated_client_order_id = r.updatedClientOrderId;
      return { route: `/portfolio/events/orders/${encodeURIComponent(r.orderId)}/amend?subaccount=${r.subaccount}`, body };
    } catch {
      return undefined; // priceText and countText throw a RangeError for a value out of range
    }
  };

  const amend = async (r: AmendRequest, opts?: { mayStillSend?: () => boolean }): Promise<AmendOutcome> => {
    const early = createKey();
    if (typeof early === 'string') return refusedLocally('amend', early);
    const valid = validAmend(r);
    if (!valid) return refusedLocally('amend', 'bad-request');
    let wire: Wire;
    try {
      wire = await writer.run('order', AMEND_COST, async (): Promise<Wire> => {
        if (!stillWanted(opts)) return { kind: 'local', code: 'withdrawn' };
        return send('POST', valid.route, createKey, valid.body);
      });
    } catch {
      wire = { kind: 'local', code: 'not-sent' };
    }
    if (wire.kind === 'local') return refusedLocally('amend', wire.code);
    // Sent, with no answer to read (a timeout, a network error, a refused redirect): it may have been amended.
    if (wire.kind !== 'answer') {
      log('amend', `${wire.kind === 'redirect' ? 'a redirect was refused' : 'no answer'}; outcome unknown`);
      return { kind: 'unknown' };
    }
    tellWriter(wire);
    if (wire.status === 200) {
      const amended = parseAmended(wire.body, r.orderId, r.remainingCount, now);
      if (typeof amended !== 'string') return amended;
      log(
        'amend',
        amended === 'another-order'
          ? 'the answer 200 named another order; outcome unknown'
          : amended === 'more-than-asked'
            ? 'the answer 200 counted more than the amend asked; outcome unknown'
            : 'the answer 200 could not be read; outcome unknown',
      );
      return { kind: 'unknown' };
    }
    // A body that failed mid-read hides its code, and a refusal status with an unknown-outcome code is unknown: so is this. An empty body
    // was read, and is as its status says.
    if (wire.body === undefined) {
      log('amend', `the answer ${wire.status} could not be read; outcome unknown`);
      return { kind: 'unknown' };
    }
    if (CREATE_REFUSAL_STATUSES.has(wire.status) && !outcomeUnknown(wire.status, wire.body)) {
      const code = amendCodeOf(wire.status, wire.body);
      log('amend', `Kalshi refused it (${wire.status}, ${code})`);
      return { kind: 'refused', status: wire.status, code };
    }
    log('amend', `answer ${wire.status}; outcome unknown`);
    return { kind: 'unknown' };
  };

  const cancel = async (orderId: string, marketTicker: string, priority: 'cancel' | 'kill' = 'cancel'): Promise<CancelOutcome> => {
    const early = writeKey();
    if (typeof early === 'string') return refusedLocally('cancel', early);
    if (typeof orderId !== 'string' || !KALSHI_ID.test(orderId) || typeof marketTicker !== 'string' || !KALSHI_ID.test(marketTicker) || (priority !== 'cancel' && priority !== 'kill')) {
      return refusedLocally('cancel', 'bad-request');
    }
    const route = `/portfolio/events/orders/${encodeURIComponent(orderId)}?market_ticker=${encodeURIComponent(marketTicker)}`;
    const { answer, lost, local } = await writeWithRetry('cancel', priority, CANCEL_COST, () => send('DELETE', route, writeKey));
    if (!answer) return endedWithoutAnswer('cancel', lost, local);
    if (answer.status === 200) {
      const v = parseJson(answer.body);
      const reducedBy = isRecord(v) ? countUnits(v.reduced_by) : null;
      if (reducedBy !== null) return { kind: 'canceled', reducedBy };
      log('cancel', 'the answer 200 could not be read; outcome unknown');
      return { kind: 'unknown' };
    }
    if (answer.status >= 400 && answer.status < 500) {
      const code = codeOf(answer.status, answer.body);
      // The cancel may have been done on a shard that was out of balance: nothing is proven.
      if (code === 'insufficient_shard_balance') {
        log('cancel', `answer ${answer.status} (${code}); outcome unknown`);
        return { kind: 'unknown' };
      }
      if (code === 'not_found') {
        // An earlier attempt that got no answer may be what canceled it: a later "not found" then proves nothing.
        if (lost) {
          log('cancel', 'not found after a lost attempt; outcome unknown');
          return { kind: 'unknown' };
        }
        log('cancel', `Kalshi says not found (${answer.status})`);
        return { kind: 'not-found' };
      }
      log('cancel', `Kalshi refused it (${answer.status}, ${code})`);
      return { kind: 'refused', status: answer.status, code };
    }
    log('cancel', `answer ${answer.status}; outcome unknown`);
    return { kind: 'unknown' };
  };

  const batchCancel = async (entries: BatchCancelEntry[], priority: 'cancel' | 'kill' = 'cancel'): Promise<BatchCancelOutcome> => {
    const early = writeKey();
    if (typeof early === 'string') return refusedLocally('batch-cancel', early);
    if (!Array.isArray(entries) || (priority !== 'cancel' && priority !== 'kill')) return refusedLocally('batch-cancel', 'bad-request');
    // A repeated order ID is dropped, the first kept: one repeat must not refuse the whole sweep.
    const seen = new Set<string>();
    const unique: BatchCancelEntry[] = [];
    for (const e of entries) {
      if (!isRecord(e) || typeof e.orderId !== 'string' || !KALSHI_ID.test(e.orderId) || typeof e.marketTicker !== 'string' || !KALSHI_ID.test(e.marketTicker)) {
        return refusedLocally('batch-cancel', 'bad-request');
      }
      if (seen.has(e.orderId)) continue;
      seen.add(e.orderId);
      unique.push(e);
    }
    if (unique.length === 0) return refusedLocally('batch-cancel', 'bad-request');
    const cost = CANCEL_COST * unique.length;
    if (cost > writer.capacity()) return refusedLocally('batch-cancel', 'too-large');
    const body = { orders: unique.map((e) => ({ order_id: e.orderId, market_ticker: e.marketTicker })) };
    const { answer, lost, local } = await writeWithRetry('batch-cancel', priority, cost, () => send('DELETE', '/portfolio/events/orders/batched', writeKey, body));
    if (!answer) return endedWithoutAnswer('batch-cancel', lost, local);
    if (answer.status === 200) {
      const v = parseJson(answer.body);
      if (!isRecord(v) || !Array.isArray(v.orders)) {
        log('batch-cancel', 'the answer 200 could not be read; outcome unknown');
        return { kind: 'unknown' };
      }
      const byId = new Map<string, unknown>();
      for (const item of v.orders) if (isRecord(item) && typeof item.order_id === 'string' && !byId.has(item.order_id)) byId.set(item.order_id, item);
      const results = unique.map((e): BatchCancelResult => {
        const item = byId.get(e.orderId);
        if (!isRecord(item)) return { orderId: e.orderId, kind: 'unknown' };
        if (item.error !== undefined && item.error !== null) {
          // Only a code on the list is proof that nothing was done; a timeout-type error, or one without a code, is not.
          const code = isRecord(item.error) ? item.error.code : undefined;
          if (typeof code !== 'string' || !SERVER_CODES.has(code) || code === 'insufficient_shard_balance') return { orderId: e.orderId, kind: 'unknown' };
          if (code === 'not_found') return lost ? { orderId: e.orderId, kind: 'unknown' } : { orderId: e.orderId, kind: 'not-found' };
          return { orderId: e.orderId, kind: 'refused', code: code as OrderErrorCode };
        }
        const reducedBy = countUnits(item.reduced_by);
        return reducedBy === null ? { orderId: e.orderId, kind: 'unknown' } : { orderId: e.orderId, kind: 'canceled', reducedBy };
      });
      const refused = results.filter((x) => x.kind === 'refused').length;
      const notFound = results.filter((x) => x.kind === 'not-found').length;
      const unknown = results.filter((x) => x.kind === 'unknown').length;
      if (refused + notFound + unknown > 0) log('batch-cancel', `done, with ${refused} refused, ${notFound} not found and ${unknown} unknown of ${results.length}`);
      return { kind: 'done', results };
    }
    if (answer.status >= 400 && answer.status < 500) {
      const code = codeOf(answer.status, answer.body);
      if (code === 'insufficient_shard_balance') {
        log('batch-cancel', `answer ${answer.status} (${code}); outcome unknown`);
        return { kind: 'unknown' };
      }
      if (lost && code === 'not_found') {
        log('batch-cancel', 'not found after a lost attempt; outcome unknown');
        return { kind: 'unknown' };
      }
      log('batch-cancel', `Kalshi refused it (${answer.status}, ${code})`);
      return { kind: 'refused', status: answer.status, code };
    }
    log('batch-cancel', `answer ${answer.status}; outcome unknown`);
    return { kind: 'unknown' };
  };

  /** One page of an order list, `GET /portfolio/orders` or `GET /historical/orders` (the same query and answer): the query checked, the page read and parsed. */
  const listOrders = async (call: 'get-orders' | 'get-historical-orders', path: string, q: Parameters<OrderClient['getOrders']>[0]): Promise<OrdersRead> => {
    const key = readKey();
    if (typeof key === 'string') {
      log(call, `refused locally (${key})`);
      return { kind: 'failed', code: key };
    }
    const qs = new URLSearchParams();
    const bad =
      !isRecord(q) ||
      (q.ticker !== undefined && (typeof q.ticker !== 'string' || !KALSHI_ID.test(q.ticker))) ||
      (q.eventTicker !== undefined && (typeof q.eventTicker !== 'string' || !KALSHI_ID.test(q.eventTicker) || q.eventTicker.includes(','))) ||
      (q.subaccount !== undefined && (typeof q.subaccount !== 'number' || !Number.isInteger(q.subaccount) || q.subaccount < 0 || q.subaccount > 63)) ||
      (q.status !== undefined && q.status !== 'resting' && q.status !== 'canceled' && q.status !== 'executed') ||
      (q.minTs !== undefined && (typeof q.minTs !== 'number' || !Number.isSafeInteger(q.minTs) || q.minTs < 0)) ||
      (q.cursor !== undefined && (typeof q.cursor !== 'string' || q.cursor.length > 2000)) ||
      (q.limit !== undefined && (typeof q.limit !== 'number' || !Number.isInteger(q.limit) || q.limit < 1 || q.limit > 1000));
    if (bad) {
      log(call, 'refused locally (bad-request)');
      return { kind: 'failed', code: 'bad-request' };
    }
    if (q.ticker !== undefined) qs.set('ticker', q.ticker);
    if (q.eventTicker !== undefined) qs.set('event_ticker', q.eventTicker);
    if (q.status !== undefined) qs.set('status', q.status);
    if (q.minTs !== undefined) qs.set('min_ts', String(q.minTs));
    if (q.cursor !== undefined && q.cursor !== '') qs.set('cursor', q.cursor);
    if (q.limit !== undefined) qs.set('limit', String(q.limit));
    if (q.subaccount !== undefined) qs.set('subaccount', String(q.subaccount));
    const route = `${path}${qs.size > 0 ? `?${qs}` : ''}`;
    const read = await readWithRetry(call, route, key);
    if ('failed' in read) return failedRead(call, 0, read.failed);
    if (read.answer.status !== 200) return failedRead(call, read.answer.status, codeOf(read.answer.status, read.answer.body));
    const v = parseJson(read.answer.body);
    if (!isRecord(v) || !Array.isArray(v.orders) || (v.cursor !== undefined && v.cursor !== null && typeof v.cursor !== 'string')) {
      return failedRead(call, 200, 'unreadable');
    }
    // An order that doesn't parse is counted, not fatal: the page still tells what it can. With `skipped > 0`, "not found" proves nothing.
    const orders: KalshiOrder[] = [];
    let skipped = 0;
    let unreadableMoney = 0;
    for (const item of v.orders) {
      const order = parseOrder(item, () => {
        unreadableMoney += 1;
      });
      if (order) orders.push(order);
      else skipped += 1;
    }
    if (skipped > 0) log(call, `${skipped} of ${v.orders.length} orders could not be read`);
    if (unreadableMoney > 0) log(call, `${unreadableMoney} fill costs or fees could not be read`);
    return { kind: 'ok', orders, cursor: typeof v.cursor === 'string' ? v.cursor : '', skipped };
  };

  const getOrders: OrderClient['getOrders'] = (q) => listOrders('get-orders', '/portfolio/orders', q);

  /**
   * One page of a fill list, `GET /portfolio/fills` or `GET /historical/fills` (the same query and answer), written as `listOrders` is: the
   * query checked, the page read and parsed, an item that doesn't parse counted. Every subaccount is read: no `subaccount` is sent. The
   * query is only `min_ts` (Unix seconds), `cursor` and `limit`.
   */
  const listFills = async (call: 'get-fills' | 'get-historical-fills', path: string, q: FillsQuery): Promise<FillsRead> => {
    const key = readKey();
    if (typeof key === 'string') {
      log(call, `refused locally (${key})`);
      return { kind: 'failed', code: key };
    }
    const bad =
      !isRecord(q) ||
      (q.minTs !== undefined && (typeof q.minTs !== 'number' || !Number.isSafeInteger(q.minTs) || q.minTs < 0)) ||
      (q.cursor !== undefined && (typeof q.cursor !== 'string' || q.cursor.length > 2000)) ||
      (q.limit !== undefined && (typeof q.limit !== 'number' || !Number.isInteger(q.limit) || q.limit < 1 || q.limit > 1000));
    if (bad) {
      log(call, 'refused locally (bad-request)');
      return { kind: 'failed', code: 'bad-request' };
    }
    const qs = new URLSearchParams();
    if (q.minTs !== undefined) qs.set('min_ts', String(q.minTs));
    if (typeof q.cursor === 'string' && q.cursor !== '') qs.set('cursor', q.cursor);
    if (q.limit !== undefined) qs.set('limit', String(q.limit));
    const route = `${path}${qs.size > 0 ? `?${qs}` : ''}`;
    const read = await readWithRetry(call, route, key, Priority.Background);
    if ('failed' in read) return failedRead(call, 0, read.failed);
    if (read.answer.status !== 200) return failedRead(call, read.answer.status, codeOf(read.answer.status, read.answer.body));
    const v = parseJson(read.answer.body);
    if (!isRecord(v) || !Array.isArray(v.fills) || (v.cursor !== undefined && v.cursor !== null && typeof v.cursor !== 'string')) {
      return failedRead(call, 200, 'unreadable');
    }
    // A fill that doesn't parse is counted, not fatal: the caller records the others and treats the round as failed.
    const fills: RestFill[] = [];
    let skipped = 0;
    for (const item of v.fills) {
      const fill = parseRestFill(item);
      const raw = fill ? safeStringify(item) : '';
      if (fill && raw !== '') fills.push({ fill, raw });
      else skipped += 1;
    }
    if (skipped > 0) log(call, `${skipped} of ${v.fills.length} fills could not be read`);
    return { kind: 'ok', fills, cursor: typeof v.cursor === 'string' ? v.cursor : '', skipped };
  };

  const getFills: FillReader['getFills'] = (q) => listFills('get-fills', '/portfolio/fills', q);
  const getHistoricalFills: FillReader['getHistoricalFills'] = (q) => listFills('get-historical-fills', '/historical/fills', q);

  const getOrder: OrderClient['getOrder'] = async (orderId) => {
    const key = readKey();
    if (typeof key === 'string') {
      log('get-order', `refused locally (${key})`);
      return { kind: 'failed', code: key };
    }
    if (typeof orderId !== 'string' || !KALSHI_ID.test(orderId)) {
      log('get-order', 'refused locally (bad-request)');
      return { kind: 'failed', code: 'bad-request' };
    }
    const read = await readWithRetry('get-order', `/portfolio/orders/${encodeURIComponent(orderId)}`, key);
    if ('failed' in read) return failedRead('get-order', 0, read.failed);
    if (read.answer.status === 404) {
      log('get-order', 'not found (404)');
      return { kind: 'not-found' };
    }
    if (read.answer.status !== 200) return failedRead('get-order', read.answer.status, codeOf(read.answer.status, read.answer.body));
    const v = parseJson(read.answer.body);
    let unreadableMoney = 0;
    const order = isRecord(v)
      ? parseOrder(v.order, () => {
          unreadableMoney += 1;
        })
      : null;
    if (unreadableMoney > 0) log('get-order', `${unreadableMoney} fill costs or fees could not be read`);
    return order ? { kind: 'ok', order } : failedRead('get-order', 200, 'unreadable');
  };

  /** One page of `GET /historical/orders` (orders canceled or executed before the cutoff), read and parsed as `getOrders` reads its list. */
  const getHistoricalOrders: OrderClient['getHistoricalOrders'] = (q) => listOrders('get-historical-orders', '/historical/orders', q);

  /** `GET /historical/cutoff`'s `orders_updated_ts` as Unix milliseconds, and `trades_created_ts` too when it is there and readable (left out otherwise). */
  const historicalCutoff: OrderClient['historicalCutoff'] = async () => {
    const key = readKey();
    if (typeof key === 'string') {
      log('get-cutoff', `refused locally (${key})`);
      return { kind: 'failed', code: key };
    }
    const read = await readWithRetry('get-cutoff', '/historical/cutoff', key);
    if ('failed' in read) return failedRead('get-cutoff', 0, read.failed);
    if (read.answer.status !== 200) return failedRead('get-cutoff', read.answer.status, codeOf(read.answer.status, read.answer.body));
    const v = parseJson(read.answer.body);
    const ts = isRecord(v) ? isoToMs(v.orders_updated_ts) : null;
    if (ts === null || ts < 0) return failedRead('get-cutoff', 200, 'unreadable');
    const trades = isRecord(v) ? isoToMs(v.trades_created_ts) : null;
    if (trades !== null && trades >= 0) return { kind: 'ok', ordersUpdatedMs: ts, tradesCreatedMs: trades };
    // Absent is silent; present but unreadable is left out and noted (the fill catch-up then cannot tell where the historical fills end).
    if (isRecord(v) && v.trades_created_ts !== undefined) log('get-cutoff', 'trades_created_ts could not be read');
    return { kind: 'ok', ordersUpdatedMs: ts };
  };

  // ---- order groups (step 8a)

  /**
   * A group's fields as Kalshi gives them, or null when its ID or `is_auto_cancel_enabled` can't be read. `id` is the ID asked for (a get) or the
   * item's own `id` (a list). With `withOrders`, a missing or null `orders` is an empty group; a present one must be a list of order IDs.
   */
  const parseGroup = (v: unknown, id: unknown, withOrders: boolean): KalshiOrderGroup | null => {
    if (!isRecord(v)) return null;
    if (typeof id !== 'string' || !GROUP_ID.test(id) || typeof v.is_auto_cancel_enabled !== 'boolean') return null;
    const group: KalshiOrderGroup = { id, autoCancel: v.is_auto_cancel_enabled };
    if (withOrders) {
      const orders = v.orders ?? [];
      if (!Array.isArray(orders) || !orders.every((x) => typeof x === 'string' && KALSHI_ID.test(x))) return null;
      group.orderIds = [...(orders as string[])];
    }
    if (v.contracts_limit_fp !== undefined && v.contracts_limit_fp !== null) {
      const limit = countUnits(v.contracts_limit_fp);
      if (limit !== null) group.contractsLimit = limit;
    }
    if (isExchangeIndex(v.exchange_index)) group.exchangeIndex = v.exchange_index;
    return group;
  };

  /** A group's route. The trigger, reset and delete name no account: Kalshi applies the key's own (a restricted key acts in its subaccount); the limit's update names it. */
  const groupRoute = (orderGroupId: string, tail = ''): string => `/portfolio/order_groups/${encodeURIComponent(orderGroupId)}${tail}`;

  /** The trading account, or undefined: none given, a throw, or not an integer 0 to 63. */
  const tradingAccount = (): number | undefined => {
    try {
      const a = o.account();
      return isAccount(a) ? a : undefined;
    } catch {
      return undefined;
    }
  };
  /**
   * The query of a group read: the trading account when there is one, else the primary account (`subaccount=0`, where phase 1's group
   * lives). Left out, Kalshi reads every subaccount, and a get of a group made in another account answers 404.
   */
  const groupReadQuery = (): string => `?subaccount=${tradingAccount() ?? 0}`;

  /**
   * The checks before any group call: the key's refusals (the trading key's for a write; the read key's for a read, since the trade-only
   * trading key can't read groups: Kalshi answered 403 in a check of 2026-11-18), then the group ID's form (letters, digits, `_` and
   * `-`, 1 to 200).
   */
  const groupEarly = (keyNow: () => TradingKey | LocalRefusal, ...orderGroupId: [] | [unknown]): LocalRefusal | undefined => {
    const early = keyNow();
    if (typeof early === 'string') return early;
    if (orderGroupId.length > 0 && (typeof orderGroupId[0] !== 'string' || !GROUP_ID.test(orderGroupId[0]))) return 'bad-request';
    return undefined;
  };

  /** A group call's code for its log line: the code from the list, and Kalshi's own code when it is a plain word the list doesn't know. */
  const shownCode = (code: OrderErrorCode, body: string | undefined): string => {
    const own = kalshiCode(body);
    return own !== undefined && own !== code ? `${code}, Kalshi's code ${own}` : code;
  };

  const createGroup: OrderClient['createGroup'] = async (contractsLimit, exchangeIndex) => {
    const early = groupEarly(writeKey);
    if (early !== undefined) return refusedLocally('group-create', early);
    if (tradingAccount() === undefined) return refusedLocally('group-create', 'no-subaccount'); // refused before anything is queued; asked again at send time
    if (
      typeof contractsLimit !== 'number' ||
      !Number.isSafeInteger(contractsLimit) ||
      contractsLimit < 100 ||
      contractsLimit > MAX_GROUP_LIMIT ||
      contractsLimit % 100 !== 0
    ) {
      return refusedLocally('group-create', 'bad-request');
    }
    if (!isExchangeIndex(exchangeIndex)) return refusedLocally('group-create', 'bad-request');
    // Never retried after a lost attempt: a second create could make a second group, and the first would be left without its ID.
    const { answer, lost, local } = await writeWithRetry(
      'group-create',
      'order',
      GROUP_COST,
      async (): Promise<Wire> => {
        // The account is read at send time, inside the writer's task, in the same tick as the key `send` takes: a keys change while the create
        // waited in the queue can't leave the body's account and the signing key from two moments. One that is no longer valid sends nothing.
        const sendAccount = tradingAccount();
        if (sendAccount === undefined) return { kind: 'local', code: 'no-subaccount' };
        return send('POST', '/portfolio/order_groups/create', writeKey, { contracts_limit: contractsLimit / 100, subaccount: sendAccount, exchange_index: exchangeIndex });
      },
      false,
    );
    if (!answer) return endedWithoutAnswer('group-create', lost, local);
    if (answer.status === 200 || answer.status === 201) {
      const v = parseJson(answer.body);
      const id = isRecord(v) ? v.order_group_id : undefined;
      if (typeof id === 'string' && GROUP_ID.test(id)) {
        log('group-create', 'created');
        return { kind: 'created', orderGroupId: id };
      }
      log('group-create', `the answer ${answer.status} gave no group ID of the expected form; outcome unknown`);
      return { kind: 'unknown' };
    }
    if (answer.status >= 400 && answer.status < 500) {
      const code = codeOf(answer.status, answer.body);
      log('group-create', `Kalshi refused it (${answer.status}, ${shownCode(code, answer.body)})`);
      return { kind: 'refused', status: answer.status, code };
    }
    log('group-create', `answer ${answer.status}; outcome unknown`);
    return { kind: 'unknown' };
  };

  /** A group read that failed: logged, with its code. */
  const groupReadFailed = (call: Call, why: string, code: OrderErrorCode | LocalRefusal | 'unreadable'): { kind: 'failed'; code: OrderErrorCode | LocalRefusal | 'unreadable' } => {
    log(call, `read failed (${why})`);
    return { kind: 'failed', code };
  };

  const getGroup: OrderClient['getGroup'] = async (orderGroupId) => {
    const early = groupEarly(readKey, orderGroupId);
    if (early !== undefined) {
      log('group-get', `refused locally (${early})`);
      return { kind: 'failed', code: early };
    }
    // The account is read at send time, inside the writer's task (as the create reads it): a keys change while the read waited in the queue can't name the old account.
    const { answer, local } = await writeWithRetry('group-get', 'cancel', GROUP_COST, () => send('GET', `${groupRoute(orderGroupId)}${groupReadQuery()}`, readKey));
    if (!answer) return groupReadFailed('group-get', local !== undefined ? local : 'no answer', local ?? 'other');
    if (answer.status === 404) {
      const code = codeOf(answer.status, answer.body);
      log('group-get', `not found (404, ${shownCode(code, answer.body)})`);
      return { kind: 'not-found', code };
    }
    if (answer.status !== 200) {
      const code = codeOf(answer.status, answer.body);
      return groupReadFailed('group-get', `${answer.status}, ${shownCode(code, answer.body)}`, code);
    }
    const group = parseGroup(parseJson(answer.body), orderGroupId, true);
    if (group === null) return groupReadFailed('group-get', '200, unreadable', 'unreadable');
    return { kind: 'ok', group };
  };

  const listGroups: OrderClient['listGroups'] = async () => {
    const early = groupEarly(readKey);
    if (early !== undefined) {
      log('group-list', `refused locally (${early})`);
      return { kind: 'failed', code: early };
    }
    // The account is read at send time, as getGroup's is.
    const { answer, local } = await writeWithRetry('group-list', 'cancel', GROUP_COST, () => send('GET', `/portfolio/order_groups${groupReadQuery()}`, readKey));
    if (!answer) return groupReadFailed('group-list', local !== undefined ? local : 'no answer', local ?? 'other');
    if (answer.status !== 200) {
      const code = codeOf(answer.status, answer.body);
      return groupReadFailed('group-list', `${answer.status}, ${shownCode(code, answer.body)}`, code);
    }
    const v = parseJson(answer.body);
    // An account with no group may answer without the list, or with null: that is an empty list. A list of another type is unreadable.
    const items = isRecord(v) ? (v.order_groups ?? []) : undefined;
    if (!Array.isArray(items)) return groupReadFailed('group-list', '200, unreadable', 'unreadable');
    const groups: KalshiOrderGroup[] = [];
    for (const item of items) {
      const group = parseGroup(item, isRecord(item) ? item.id : undefined, false);
      if (group === null) return groupReadFailed('group-list', '200, unreadable', 'unreadable');
      groups.push(group);
    }
    return { kind: 'ok', groups };
  };

  /**
   * A trigger, a reset or a delete: 200 is done. After a lost attempt any 4xx proves nothing (the lost attempt may have done it), so it is
   * unknown; otherwise a 404 is not-found, with its code, and another 4xx is refused. The rest is unknown.
   */
  const groupChange = async (call: 'group-trigger' | 'group-reset' | 'group-delete', orderGroupId: string, exchangeIndex: number): Promise<GroupDone> => {
    const early = groupEarly(writeKey, orderGroupId);
    if (early !== undefined) return refusedLocally(call, early);
    if (!isExchangeIndex(exchangeIndex)) return refusedLocally(call, 'bad-request');
    // The index goes in the query (Kenning's decision 39); the signature covers the path without it.
    const query = `?exchange_index=${exchangeIndex}`;
    const request =
      call === 'group-delete'
        ? () => send('DELETE', `${groupRoute(orderGroupId)}${query}`, writeKey)
        : // An empty JSON body, so the request carries `Content-Type: application/json`: Kalshi refused a trigger and a reset sent with no body
          // (400 `invalid_content_type`, a check of 2026-11-18), though its docs mark the body optional.
          () => send('PUT', `${groupRoute(orderGroupId, call === 'group-trigger' ? '/trigger' : '/reset')}${query}`, writeKey, {});
    const priority: WritePriority = call === 'group-trigger' ? 'kill' : call === 'group-delete' ? 'cancel' : 'order';
    return groupWrite(call, priority, request);
  };

  /** The sending and the answer of a group write: a trigger, a reset, a delete or a limit's update (the outcomes of `groupChange`'s comment). */
  const groupWrite = async (call: 'group-trigger' | 'group-reset' | 'group-delete' | 'group-update', priority: WritePriority, request: () => Promise<Wire>): Promise<GroupDone> => {
    const { answer, lost, local } = await writeWithRetry(call, priority, GROUP_COST, request);
    if (!answer) return endedWithoutAnswer(call, lost, local);
    if (answer.status === 200) {
      log(call, 'done');
      return { kind: 'done' };
    }
    if (answer.status >= 400 && answer.status < 500) {
      const code = codeOf(answer.status, answer.body);
      if (lost) {
        log(call, `answer ${answer.status} (${shownCode(code, answer.body)}) after a lost attempt; outcome unknown`);
        return { kind: 'unknown' };
      }
      if (answer.status === 404) {
        log(call, `Kalshi says not found (404, ${shownCode(code, answer.body)})`);
        return { kind: 'not-found', code };
      }
      log(call, `Kalshi refused it (${answer.status}, ${shownCode(code, answer.body)})`);
      return { kind: 'refused', status: answer.status, code };
    }
    log(call, `answer ${answer.status}; outcome unknown`);
    return { kind: 'unknown' };
  };

  /**
   * The limit of a group, raised or lowered (step 13b, KaDesk's decision 59 point 5: the caps' lift raises the backstop's limit, and its end lowers it).
   * `PUT /portfolio/order_groups/{id}/limit?subaccount=<account>` with `{ contracts_limit: <whole contracts> }`, signed with the trading key. The
   * account is the group reads' rule, read at send time inside the writer's task. Kalshi triggers the group at once when the new limit is already
   * reached (and cancels its orders). The outcomes are a trigger's. The priority is 'cancel': it can tighten the backstop, and it never waits
   * behind the orders it guards.
   */
  const updateGroupLimit: OrderClient['updateGroupLimit'] = async (orderGroupId, contractsLimit, exchangeIndex) => {
    const early = groupEarly(writeKey, orderGroupId);
    if (early !== undefined) return refusedLocally('group-update', early);
    if (!isExchangeIndex(exchangeIndex)) return refusedLocally('group-update', 'bad-request');
    // Whole contracts, from 1 contract to the most Kalshi's guide gives (in 0.01-contract units).
    const wholeContracts = typeof contractsLimit === 'number' && Number.isSafeInteger(contractsLimit) && contractsLimit >= 100 && contractsLimit <= MAX_GROUP_LIMIT && contractsLimit % 100 === 0;
    if (!wholeContracts) return refusedLocally('group-update', 'bad-request');
    return groupWrite('group-update', 'cancel', () => send('PUT', groupRoute(orderGroupId, `/limit${groupReadQuery()}&exchange_index=${exchangeIndex}`), writeKey, { contracts_limit: contractsLimit / 100 }));
  };

  const triggerGroup: OrderGroupAdmin['triggerGroup'] = (orderGroupId, exchangeIndex) => groupChange('group-trigger', orderGroupId, exchangeIndex);
  const resetGroup: OrderGroupAdmin['resetGroup'] = (orderGroupId, exchangeIndex) => groupChange('group-reset', orderGroupId, exchangeIndex);
  const deleteGroup: OrderGroupAdmin['deleteGroup'] = (orderGroupId, exchangeIndex) => groupChange('group-delete', orderGroupId, exchangeIndex);

  return {
    create,
    amend,
    cancel,
    batchCancel,
    getOrders,
    getOrder,
    getHistoricalOrders,
    historicalCutoff,
    getFills,
    getHistoricalFills,
    createGroup,
    getGroup,
    listGroups,
    updateGroupLimit,
    triggerGroup,
    resetGroup,
    deleteGroup,
  };
}

function safeKey(read: () => TradingKey | undefined): TradingKey | undefined {
  try {
    const key = read();
    return key && key.signer && typeof key.keyId === 'string' && key.keyId !== '' ? key : undefined;
  } catch {
    return undefined;
  }
}
