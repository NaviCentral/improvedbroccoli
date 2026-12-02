/**
 * Kalshi's margin (perps) order calls (the perps phase's step 4; docs/kalshi-facts.md, "Perpetuals: orders, exit triggers and the account";
 * Kalshi's `perps_openapi.yaml` and margin guide, read 2026-11-30): create, amend, decrease and cancel a margin order, and the two order reads
 * an unknown outcome needs; set, read and delete a cross position's exit trigger in a numbered subaccount; and the margin order groups.
 * Guarded: with the event
 * client (orders.ts), the only code that sends an order. Nothing here decides whether an order may go (the perps gateway does); this client
 * refuses only what it cannot or must not send, and tells apart what Kalshi did from what it may have done. It follows the event client's
 * rules, which have traded in production; it shares none of its code, so the event path is untouched.
 *
 * - **Before anything is sent**, a call is refused locally (`status` 0, nothing sent): a synthetic client, a request that fails its own checks
 *   (`bad-request`), no key. The key is taken again inside the writer's task, right before signing: a key removed while a write waited is
 *   `no-trading-key` and no request; a writer that refuses the run, or a signer that throws, is `not-sent`.
 * - **Writes** go through the perps priority writer (Kalshi's perps write bucket is its own) and are signed with the trading key, the money key;
 *   a create, an amend, and an exit trigger's set or delete only while the key may place orders (`ordersAllowed`, asked early and again at
 *   send time). Reads are signed with the read key and wait for the perps read limiter. After a write's 2xx the writer is told `succeeded()`,
 *   after a 429 `throttled()`.
 * - **A create is never retried.** A 201 is placed (its `order_id`, `fill_count` and `remaining_count` must read, the two counts no more
 *   than was sent, and a `client_order_id` it gives must be the one sent; the averages are read leniently and never decide the outcome). A 400,
 *   401, 403, 404, 409 or 429 is refused (nothing was placed), unless its code says the outcome is unknown or its body couldn't be read. A
 *   create's `order_already_exists` is `unknown` too: an order holds the ID, and it may be this one. Anything else (a 408, a 5xx, a timeout,
 *   no answer, a refused redirect, a 201 that can't be read) is `unknown`: look the order up by its client order ID before anything is sent
 *   for it again.
 *   A queued create can be withdrawn (`mayStillSend`, asked right before signing).
 * - **An amend is never retried either,** and goes as a create does. Its `count` is the order's total, what has filled plus what should rest
 *   (the client adds the two): the margin guide says the order lifecycle works as on event contracts, where that is the rule (unverified on
 *   margin itself). A 200 must name the order asked for, or it is `unknown`; its counts are optional (absent is unknown, never 0).
 *   Its `fill_count` is what the amend itself filled as it crossed the book, not the order's fills: a count, or the two together, above what
 *   was asked to rest is `unknown`, as on the event client, whichever way margin reads `count`.
 * - **A decrease sends `reduce_to` only,** never `reduce_by`, so sending it twice can't take off twice: it is retried as a cancel is. A
 *   cancel is retried on a 429, a 5xx, a 408, an unknown-outcome code, a 4xx whose body failed mid-read (its code may have been one), a
 *   timeout or no answer: 3 attempts, 500 ms then 1 s apart, then `unknown`. After a lost attempt any answer but a 200 is `unknown` (the
 *   lost attempt may have done it; stricter than the event client, which reports a later refusal as one). A `not-found` (a 404, or the `not_found` code) proves nothing alone either: read the order before counting it gone. A
 *   sweep loops on `unknown` itself.
 * - **The cross exit trigger** (`/margin/cross/positions/{ticker}/exit_trigger`, Kalshi's stop; decisions 49 and 50: the app's perps trade
 *   on cross margin in a numbered subaccount of its own, and this is their stop). Each call names that subaccount, 1 to 63, in the query
 *   (`?subaccount=N`; left out, Kalshi would use the primary account); any other is `bad-request`, as is a trailing stop's set until step 8.
 * - **A set** is a `PUT` of the whole-position bracket: no `count`, no `anchor_order_id` and no `client_trigger_id` (Kalshi refuses that on
 *   such a write), so it replaces the position's whole-position bracket, and **a leg it leaves out is cleared**. Its stop-loss is a price;
 *   its take-profit a price, or `null` to clear it on purpose, left out of the body so Kalshi clears it; a leg left out or `undefined` is
 *   `bad-request`. A set goes as a create does: only while the key may place orders (a trigger places an order when it fires), sent once,
 *   and a 200 that isn't the trigger sent (its market, kind and legs, no trail, and `count` 0, the whole position) is `unknown`: read the
 *   triggers before setting again. A `set` gives the trigger as Kalshi held it when it answered; only an `active` one protects the
 *   position. A stop-loss equal to the take-profit, or legs on the wrong sides, are a 400 whose code Kalshi doesn't keep stable: refused,
 *   by its status.
 * - **A delete** (`DELETE` on the collection) cancels every trigger on the position, or every one of a kind, partial and anchored brackets
 *   included. It is retried as a cancel is (3 attempts), but it only ever takes a stop away: it goes only while the key may place orders,
 *   as a set does, so a key held for cancels only can't leave a position bare that it couldn't protect again; and at order priority,
 *   behind cancels. Only a 204 is `deleted` (Kalshi answers 204 even when nothing was live); a 200 is `unknown`, and after a lost attempt
 *   anything but a 204 is `unknown`.
 * - **One trigger write per position at a time:** a set and a delete of the same position, its market in its subaccount (a delete with all
 *   its attempts), go one after another, never side by side, so an older write can't land after a newer one; a market's positions in two
 *   subaccounts are apart. A lost attempt Kalshi applies late still can: after a delete that was retried or came back `unknown`, a later
 *   set counts only once a read of the triggers shows it.
 * - **A read of the triggers** fails whole for a trigger of another market or kind, and counts one it can't read: with `skipped > 0`, no
 *   stop in the list proves nothing.
 * - **Margin order groups** (`/margin/order_groups`, Kalshi's backstop: a contracts limit over a rolling 15 s, and a trigger that cancels
 *   the group's orders and refuses new ones in it until a reset; a group may hold orders on any perps market) go as the event client's
 *   do. Every write is signed with the trading key, even one held for cancels only, so a trigger always goes. The get and the list use the
 *   read key but go through the writer, since Kalshi counts order-group calls as writes (on event contracts; unverified on margin).
 *   Priorities: a trigger `kill`; a get, a list, a delete (which cancels the group's orders) and a limit's update `cancel`; a create and a
 *   reset `order`. Each costs 10, Kalshi's default (unverified). A create is sent once: after no answer a group may have been made, so list
 *   the groups before making another. The rest are retried as a cancel is, and after a lost attempt any 4xx is `unknown`. A 404 carries
 *   its code: only `order_group_not_found` says Kalshi has no such group, and only in the account the call names, so a kill switch names
 *   the group's own account (the one its create answered). A trigger and a reset send an empty JSON body (Kalshi refused an event group's
 *   sent with none). Reads lag writes: a get or a list just after a create or a delete proves nothing alone.
 * - **A group's trigger always wins.** A reset or a limit's update that a trigger of the same group overtook (in the queue, or between its
 *   attempts) sends nothing more: `withdrawn` if no attempt was lost, else `unknown`. After a reset that came back `unknown`, the kill switch
 *   triggers again: Kalshi may apply a lost attempt late. One group's resets and limit updates go one after another; a trigger never waits.
 * - **Who holds what:** the trigger, the reset, the delete and the limit's update are on `MarginOrderGroupAdmin`, apart from
 *   `MarginOrderClient`, so the code that trades never holds them: a reset, a delete or a raised limit (which may un-trigger a group,
 *   unverified) could undo the backstop without the owner; the perps margin group keeper (perps/margin-group-keeper.ts) makes and checks
 *   a group, and its trigger and reset are step 6's. Whether a trigger also takes away a position's exit trigger is unverified (decision
 *   32's check).
 * - **The account:** an order names `subaccount` only when the request gives one (0 to 4095); left out, Kalshi uses the primary account. A
 *   cancel, a decrease, an amend and the order-group writes name it in the query (a group's create, in the body) when given; left out,
 *   Kalshi uses the primary account (a key restricted to a subaccount, its own). A group read always names one, the primary account when
 *   none is given, so a group call left without one means the same account throughout. An API order opens a cross position in the
 *   account it names (decision 32's check, docs/perps-checks.md, "Check 5e-3"); the app's perps name a numbered subaccount of its own
 *   (decisions 49 and 50).
 * - **Units:** prices and dollars in $0.000001 units, sent as dollar text with 4 decimals (Kalshi takes 2 to 4; a price that isn't a whole
 *   $0.0001 is `bad-request`); counts in 0.01-contract units, sent with 2 decimals (a group's limit, as a JSON integer of whole contracts).
 * - **Logging** is fixed phrases (prefix `perps order `): the call, the outcome and the code it maps to, with Kalshi's own code when it is
 *   a plain word the list doesn't know (the owner's 114a), or letters, digits, spaces and `_-.:` up to 80 characters (decision 51's 135a).
 *   Never a price, a count, an ID, a key, Kalshi's message or its details: nothing but the body's `code` is read for a line, and a code
 *   could carry a digit only as Kalshi wrote it there (135a accepts that).
 */
import { addressVerdict, authHeaders, REST_SCHEMES } from '@improvedbroccoli/kalshi-sign';
import type { Environment } from '@improvedbroccoli/protocol';
import { parseDecimal, QUANTITY_SCALE } from '../money';
import type { TradingKey } from '../trading-keys';
import { PERP_PRICE_SCALE } from './margin-parse';
import type { OrderFetch } from './orders';
import { isoToMs } from './parse';
import type { PriorityWriter, WritePriority } from './priority-writer';
import { Priority, type TokenBucket } from './rate-limiter';

export type MarginSide = 'bid' | 'ask';
export type MarginTimeInForce = 'good_till_canceled' | 'immediate_or_cancel' | 'fill_or_kill';
export type SelfTradePrevention = 'taker_at_cross' | 'maker';

/** Kalshi's codes for a margin order's refusal (its margin guide, "Order rejections"), lower-cased; `post_only_cross` is `invalid_order` with that detail. */
export type MarginOrderErrorCode =
  | 'invalid_order'
  | 'post_only_cross'
  | 'invalid_price'
  | 'invalid_order_size'
  | 'invalid_amend_quantity_for_order'
  | 'insufficient_balance'
  | 'notional_risk_limit_exceeded'
  | 'exceeded_order_group_contracts_limit'
  | 'stock_perps_insider_blocked'
  | 'fill_or_kill_insufficient_resting_volume'
  | 'market_inactive'
  | 'trading_is_paused'
  | 'exchange_is_paused'
  | 'market_version_mismatch'
  | 'stock_perps_application_required'
  | 'stock_perps_confirmation_required'
  | 'trading_blocked'
  | 'order_already_exists'
  /** An amend or a decrease that would change nothing: the order is already as asked (Kalshi's words for event contracts; unverified on margin). Still a refusal. */
  | 'amend_order_no_op'
  | 'order_ticker_mismatch'
  | 'order_side_mismatch'
  | 'order_id_and_client_order_id_mismatch'
  | 'expired_timestamp'
  /** An exit trigger's refusals (the margin guide, "Exit triggers"): a price the mark has passed by more than 2%, a stop past the estimated liquidation price, and, on an isolated position, a resting order that would close it. */
  | 'take_profit_already_breached'
  | 'stop_loss_already_breached'
  | 'stop_loss_past_liquidation'
  | 'close_order_blocks_exit_trigger'
  /** The only 404 code that says Kalshi has no such order group (a route it lacks is a 404 too). */
  | 'order_group_not_found'
  | 'invalid_parameters'
  | 'missing_parameters'
  | 'not_found'
  | 'permission_denied'
  | 'too_many_requests'
  | 'unauthorized'
  | 'other';

/** Why a call was refused without any request. */
export type MarginLocalRefusal = 'no-trading-key' | 'no-read-key' | 'synthetic' | 'bad-request' | 'withdrawn' | 'not-sent';

export interface MarginOrderRequest {
  ticker: string;
  side: MarginSide;
  /** $0.000001 units per contract: a positive safe integer that is a whole $0.0001, at most `MAX_MARGIN_PRICE`. */
  price: number;
  /** 0.01-contract units: a positive safe integer of at most `MAX_MARGIN_COUNT`. Whether fractions are allowed is the market's (`fractional_trading_enabled`): Kalshi refuses otherwise. */
  count: number;
  timeInForce: MarginTimeInForce;
  postOnly: boolean;
  /** Only with `immediate_or_cancel` or `fill_or_kill` (Kalshi refuses it otherwise, so this client does too). */
  reduceOnly: boolean;
  selfTradePrevention: SelfTradePrevention;
  cancelOrderOnPause: boolean;
  /** 1 to 64 of letters, digits, `_`, `-`, `:`, `+`, `=` and `/`. */
  clientOrderId: string;
  orderGroupId?: string;
  /** Sent as `subaccount` when given: an integer 0 to 4095. Left out: Kalshi's default, the primary account. */
  subaccount?: number;
}

export type MarginRefused = { kind: 'refused'; status: number; code: MarginOrderErrorCode | MarginLocalRefusal };

export type MarginCreateOutcome =
  /** Accepted, not resting: `remainingCount` says what rests. */
  | { kind: 'placed'; orderId: string; clientOrderId?: string; fillCount: number; remainingCount: number; averageFillPrice?: number; averageFee?: number }
  | MarginRefused
  /** It may or may not have been placed: look it up by its client order ID before any resend. */
  | { kind: 'unknown' };

export type MarginCancelOutcome = { kind: 'canceled'; reducedBy: number } | { kind: 'not-found' } | MarginRefused | { kind: 'unknown' };
export type MarginDecreaseOutcome = { kind: 'decreased'; remainingCount: number } | { kind: 'not-found' } | MarginRefused | { kind: 'unknown' };

export interface MarginAmendRequest {
  orderId: string;
  /** The order's market and side, as on the order. */
  ticker: string;
  side: MarginSide;
  /** The new price, as a create's. */
  price: number;
  /** What has filled, and what should rest after the amend: Kalshi's `count` is their sum. 0.01-contract units. */
  filledCount: number;
  remainingCount: number;
  clientOrderId?: string;
  updatedClientOrderId?: string;
  subaccount?: number;
}
/** `filledByAmend` is what the amend itself filled as it crossed the book, not the order's fills; `remainingCount` is what rests after it. */
export type MarginAmendOutcome = { kind: 'amended'; orderId: string; filledByAmend?: number; remainingCount?: number } | MarginRefused | { kind: 'unknown' };

/** A margin order as Kalshi's reads give it (`MarginOrder`). It has no status: what rests is `remainingCount`. `user_id` is never kept. */
export interface KalshiMarginOrder {
  orderId: string;
  /** Empty when Kalshi gives none (an order it placed itself may have none). */
  clientOrderId: string;
  ticker: string;
  side: MarginSide;
  price: number;
  fillCount: number;
  remainingCount: number;
  /** Kalshi's word, as sent (`''` for none). */
  lastUpdateReason: string;
  createdMs: number | null;
  orderGroupId?: string;
  /** `user` or `system`. */
  orderSource?: string;
  /** Why a `system` order was placed (`liquidation`, `take_profit_stop_loss`, `auto_rebalance`). */
  orderReason?: string;
}

/** A `not-found` proves nothing alone, and neither does an order read with something resting just after a cancel: Kalshi's reads lag its writes. */
export type MarginOrderRead = { kind: 'ok'; order: KalshiMarginOrder } | { kind: 'not-found' } | { kind: 'failed'; code: MarginOrderErrorCode | MarginLocalRefusal | 'unreadable' };
/** `skipped` counts the orders of the page that did not parse: an order missing from a page with `skipped > 0` proves nothing. */
export type MarginOrdersRead =
  | { kind: 'ok'; orders: KalshiMarginOrder[]; cursor: string; skipped: number }
  | { kind: 'failed'; code: MarginOrderErrorCode | MarginLocalRefusal | 'unreadable' };

export type ExitTriggerKind = 'bracket' | 'trailing';
/** Kalshi's words. Only `active` protects the position now; `filled`, `failed` and `canceled` are ended. */
export type ExitTriggerStatus = 'pending_on_entry' | 'active' | 'filled' | 'failed' | 'canceled' | 'unknown';

/**
 * An exit trigger to set. Prices are a create's ($0.000001 units, a whole $0.0001): Kalshi's mark price per contract. A bracket names both
 * legs (Kalshi clears a leg it isn't sent, so none is ever left out by mistake): its stop-loss a price, its take-profit a price or `null`
 * to clear it. A trailing stop (`trailAmount`, a distance in dollars as a price, or `trailBps`) is refused until step 8.
 */
export type ExitTriggerRequest =
  | { ticker: string; kind: 'bracket'; stopLossPrice: number | null; takeProfitPrice: number | null }
  | { ticker: string; kind: 'trailing'; trailAmount?: number; trailBps?: number };

/** An exit trigger as Kalshi gives it (`ExitTrigger`). A price or a trail that is empty or 0 reads as absent: Kalshi's are strictly positive. */
export interface KalshiExitTrigger {
  id: string;
  ticker: string;
  kind: ExitTriggerKind;
  status: ExitTriggerStatus;
  /** Kalshi's word for why it ended (`user_canceled`, `position_closed`, `order_rejected`, ...). */
  statusReason?: string;
  /** The bracket's leg that fired last. */
  triggeredLeg?: 'stop_loss' | 'take_profit';
  /** The order it placed when it fired last. */
  triggeredOrderId?: string;
  stopLossPrice?: number;
  takeProfitPrice?: number;
  trailAmount?: number;
  trailBps?: number;
  /** A trailing stop's most favourable mark so far, and the stop it gives. */
  watermarkPrice?: number;
  effectiveStopPrice?: number;
  /** 0.01-contract units; 0 is the whole position. */
  count: number;
  filledCount: number;
  createdMs: number | null;
  updatedMs: number | null;
}
/** `set`: the trigger as Kalshi held it when it answered. Only an `active` one protects the position: the caller checks `status`. */
export type ExitTriggerSetOutcome = { kind: 'set'; trigger: KalshiExitTrigger } | MarginRefused | { kind: 'unknown' };
/** A `not-found` (a 404, which Kalshi doesn't document for the delete) proves nothing alone: read the triggers. */
export type ExitTriggerDeleteOutcome = { kind: 'deleted' } | { kind: 'not-found' } | MarginRefused | { kind: 'unknown' };
/** `skipped` counts the triggers that did not parse: with `skipped > 0` a missing trigger proves nothing. Reads lag writes. */
export type ExitTriggersRead =
  | { kind: 'ok'; triggers: KalshiExitTrigger[]; skipped: number }
  | { kind: 'failed'; code: MarginOrderErrorCode | MarginLocalRefusal | 'unreadable' };

/**
 * A margin order group as Kalshi reads it. `autoCancel` is `is_auto_cancel_enabled`, whose meaning Kalshi's docs don't give (the event
 * groups' reads showed no "triggered" state).
 */
export interface KalshiMarginOrderGroup {
  id: string;
  autoCancel: boolean;
  /** Its orders' IDs: a get gives them, a list doesn't. */
  orderIds?: string[];
  /** `contracts_limit_fp`, in 0.01-contract units, when Kalshi gives a readable one. */
  contractsLimit?: number;
}
/**
 * `unknown`: a group may have been made, empty; list the groups before making another. With `orderGroupId`, one was made but its answer didn't
 * name the account asked for: delete it, or read it in that account.
 */
export type MarginGroupCreated = { kind: 'created'; orderGroupId: string; subaccount?: number } | MarginRefused | { kind: 'unknown'; orderGroupId?: string };
/** A 404 carries its code: only `order_group_not_found` says Kalshi has no such group in the account the call names. Reads lag writes. */
export type MarginGroupRead =
  | { kind: 'ok'; group: KalshiMarginOrderGroup }
  | { kind: 'not-found'; code: MarginOrderErrorCode }
  | { kind: 'failed'; code: MarginOrderErrorCode | MarginLocalRefusal | 'unreadable' };
export type MarginGroupsRead = { kind: 'ok'; groups: KalshiMarginOrderGroup[] } | { kind: 'failed'; code: MarginOrderErrorCode | MarginLocalRefusal | 'unreadable' };
/** A trigger, a reset, a delete or a limit's update. After a lost attempt any 4xx is `unknown`; otherwise a 404 is `not-found`, with its code. */
export type MarginGroupDone = { kind: 'done' } | { kind: 'not-found'; code: MarginOrderErrorCode } | MarginRefused | { kind: 'unknown' };
/** A group call's account: `subaccount` 0 to 4095 when given (Kalshi documents 0 to 63). Left out, a write goes to the primary account (a key restricted to a subaccount: its own) and a read names the primary account. */
export type MarginGroupAccount = { subaccount?: number };

export interface MarginOrderClient {
  create(r: MarginOrderRequest, opts?: { mayStillSend?: () => boolean }): Promise<MarginCreateOutcome>;
  amend(r: MarginAmendRequest, opts?: { mayStillSend?: () => boolean }): Promise<MarginAmendOutcome>;
  /**
   * Reduces a resting order to `reduceTo` (0.01-contract units, at least 0) with Kalshi's `reduce_to`: what should rest, not what has filled
   * plus what should rest as an amend's count is (on event contracts a `reduce_to` above what rests is refused; unverified on margin).
   */
  decrease(orderId: string, reduceTo: number, q?: { subaccount?: number; priority?: 'cancel' | 'kill' }): Promise<MarginDecreaseOutcome>;
  cancel(orderId: string, q?: { subaccount?: number; priority?: 'cancel' | 'kill' }): Promise<MarginCancelOutcome>;
  getOrder(orderId: string): Promise<MarginOrderRead>;
  /**
   * `GET /margin/orders`, one page. `subaccount` left out: every subaccount's orders, isolated ones included (unverified for isolated ones).
   * `minTs` and `maxTs` are Unix SECONDS (Kalshi's perps query times are; its spec says only "Unix timestamp"): a value past `MAX_QUERY_SECONDS`
   * is milliseconds by mistake and is refused, since Kalshi would answer an empty page for it.
   */
  getOrders(q: { ticker?: string; status?: 'resting' | 'canceled' | 'executed'; minTs?: number; maxTs?: number; cursor?: string; limit?: number; subaccount?: number }): Promise<MarginOrdersRead>;
  /**
   * Sets the cross position's whole-position bracket in `q.subaccount` (1 to 63), replacing the one there: no count, no anchor. A bracket
   * only, its stop-loss a price; a `null` take-profit is left out, so Kalshi clears it. Sent once, as a create.
   */
  setCrossExitTrigger(r: ExitTriggerRequest, q: { subaccount: number }, opts?: { mayStillSend?: () => boolean }): Promise<ExitTriggerSetOutcome>;
  /** The cross position's live triggers in `q.subaccount`, of `kind` or every kind. */
  getCrossExitTriggers(ticker: string, q: { subaccount: number }, kind?: ExitTriggerKind): Promise<ExitTriggersRead>;
  /**
   * Cancels every trigger on the cross position in `q.subaccount`, of `kind` when given; the position itself is untouched. Retried, as a
   * cancel, but only while the key may place orders. After one retried or `unknown`, a later set counts only once a read shows it.
   */
  deleteCrossExitTriggers(ticker: string, q: { subaccount: number }, kind?: ExitTriggerKind): Promise<ExitTriggerDeleteOutcome>;
  /** `POST /margin/order_groups/create`: a group of `contractsLimit` (0.01-contract units, whole contracts: 100 to `MAX_MARGIN_COUNT`). Sent once. */
  createGroup(contractsLimit: number, q?: MarginGroupAccount): Promise<MarginGroupCreated>;
  getGroup(orderGroupId: string, q?: MarginGroupAccount): Promise<MarginGroupRead>;
  listGroups(q?: MarginGroupAccount): Promise<MarginGroupsRead>;
}

/**
 * The calls that change a group's state, kept off `MarginOrderClient` so the code that trades never holds them: a reset, a delete or a raised
 * limit from it could undo the backstop without the owner (no perps group keeper is decided). The kill switch and a production check of the
 * group calls take them. A trigger overtaking a reset or a limit's update of its group stops it (the header's "A group's trigger always wins").
 */
export interface MarginOrderGroupAdmin {
  triggerGroup(orderGroupId: string, q?: MarginGroupAccount): Promise<MarginGroupDone>;
  resetGroup(orderGroupId: string, q?: MarginGroupAccount): Promise<MarginGroupDone>;
  deleteGroup(orderGroupId: string, q?: MarginGroupAccount): Promise<MarginGroupDone>;
  /** `PUT /margin/order_groups/{id}/limit`: whole contracts, as a create's. Kalshi triggers the group at once if the new limit is already reached. */
  updateGroupLimit(orderGroupId: string, contractsLimit: number, q?: MarginGroupAccount): Promise<MarginGroupDone>;
}

export interface MarginOrderClientOptions {
  environment: Environment;
  /** A synthetic run sends nothing: every call is refused `synthetic`. */
  synthetic: boolean;
  /** Checked as the read client checks its address (`addressVerdict`); a bad one throws here. Taken without a trailing slash. */
  baseUrl: string;
  fetch: OrderFetch;
  /** The money key (`write::trade`, `write::transfer`), asked at send time. */
  tradingKey: () => TradingKey | undefined;
  readKey: () => TradingKey | undefined;
  /** Whether the trading key may place orders: asked at a create, an amend, and an exit trigger's set or delete, early and right before signing. Anything but exactly `true` (a throw included) is `no-trading-key`. Absent: no check. */
  ordersAllowed?: () => boolean;
  /** The perps write bucket's writer (its own: Kalshi's perps bucket is apart from the event one). */
  writer: PriorityWriter;
  /** The perps read limiter. */
  readLimiter: TokenBucket;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /** The signature's clock, in ms: Kalshi's time by the measured offset in a real run. Default `Date.now`. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

/** What each write costs the perps write bucket: Kalshi's default 10, and 1 for a cancel or a decrease by ID (its rate-limit page, read 2026-11-30). */
export const MARGIN_CREATE_COST = 10;
export const MARGIN_AMEND_COST = 10;
export const MARGIN_CANCEL_COST = 1;
export const MARGIN_DECREASE_COST = 1;
export const MARGIN_EXIT_TRIGGER_COST = 10;
/** Each order-group call, the reads included (Kalshi counts them as writes): Kalshi's default (unverified). */
export const MARGIN_GROUP_COST = 10;
const READ_COST = 10;
export const MARGIN_WRITE_ATTEMPTS = 3;
const READ_ATTEMPTS = 5;
const RETRY_BASE_MS = 500;
const DEFAULT_TIMEOUT_MS = 15_000;
/** $1,000,000 a contract: far above any perp's price, a last guard on a slip in the caller's units. */
export const MAX_MARGIN_PRICE = 1_000_000_000_000;
/** 10,000 contracts, in 0.01-contract units: the same last guard on a count. */
export const MAX_MARGIN_COUNT = 1_000_000;
const MAX_SUBACCOUNT = 4095;
/** A numbered perps subaccount: 1 to 63 (Kalshi's spec; 0 is the primary account, which the app's cross stop never names). */
const MAX_PERPS_SUBACCOUNT = 63;
const MAX_ORDERS_LIMIT = 1000;
const MAX_TRAIL_BPS = 9999;
/** The year 2286 in Unix seconds: anything larger is a time in milliseconds. */
export const MAX_QUERY_SECONDS = 10_000_000_000;

const CLIENT_ORDER_ID = /^[A-Za-z0-9_\-:+=/]{1,64}$/;
const TICKER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const KALSHI_ID = /^[A-Za-z0-9_-]{1,200}$/;
const PLAIN_WORD = /^[A-Za-z][A-Za-z_]{0,60}$/;
/** A code a log line may name though it isn't a plain word (decision 51's 135a): letters, digits, spaces and `_-.:`, up to 80 characters. */
const SHOWABLE_CODE = /^[A-Za-z][A-Za-z0-9 _.:-]{0,79}$/;
const POST_ONLY_CROSS = /post[ _-]?only[ _-]?cross/i;
/** Codes that say the exchange may have processed the request, at any status. */
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set(['context_canceled', 'deadline_exceeded', 'context_deadline_exceeded', 'service_unavailable', 'internal_server_error']);
/** The statuses that stop a create or an amend before the exchange. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 409, 429]);
const TRIGGER_STATUSES: ReadonlySet<string> = new Set<ExitTriggerStatus>(['pending_on_entry', 'active', 'filled', 'failed', 'canceled', 'unknown']);
const KNOWN_CODES: ReadonlySet<string> = new Set<MarginOrderErrorCode>([
  'invalid_order',
  'invalid_price',
  'invalid_order_size',
  'invalid_amend_quantity_for_order',
  'insufficient_balance',
  'notional_risk_limit_exceeded',
  'exceeded_order_group_contracts_limit',
  'stock_perps_insider_blocked',
  'fill_or_kill_insufficient_resting_volume',
  'market_inactive',
  'trading_is_paused',
  'exchange_is_paused',
  'market_version_mismatch',
  'stock_perps_application_required',
  'stock_perps_confirmation_required',
  'trading_blocked',
  'order_already_exists',
  'amend_order_no_op',
  'order_ticker_mismatch',
  'order_side_mismatch',
  'order_id_and_client_order_id_mismatch',
  'expired_timestamp',
  'take_profit_already_breached',
  'stop_loss_already_breached',
  'stop_loss_past_liquidation',
  'close_order_blocks_exit_trigger',
  'order_group_not_found',
  'invalid_parameters',
  'missing_parameters',
  'not_found',
  'permission_denied',
]);

type Wire = { kind: 'answer'; status: number; body: string | undefined } | { kind: 'no-answer' } | { kind: 'redirect' } | { kind: 'local'; code: MarginLocalRefusal };
type Answer = { status: number; body: string | undefined };
type Call =
  | 'create'
  | 'amend'
  | 'decrease'
  | 'cancel'
  | 'get-order'
  | 'get-orders'
  | 'set-cross-trigger'
  | 'delete-cross-trigger'
  | 'get-cross-triggers'
  | 'group-create'
  | 'group-get'
  | 'group-list'
  | 'group-trigger'
  | 'group-reset'
  | 'group-delete'
  | 'group-update';
type GroupWrite = 'group-trigger' | 'group-reset' | 'group-delete' | 'group-update';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isAccount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_SUBACCOUNT;
/** The cross stop's account: `{ subaccount }`, a numbered perps subaccount. */
const isCrossAccount = (q: unknown): q is { subaccount: number } =>
  isRecord(q) && typeof q.subaccount === 'number' && Number.isInteger(q.subaccount) && q.subaccount >= 1 && q.subaccount <= MAX_PERPS_SUBACCOUNT;
const isCount = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= MAX_MARGIN_COUNT;
const isPrice = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_MARGIN_PRICE && v % 100 === 0;
const isTrailBps = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_TRAIL_BPS;
const isTriggerKind = (v: unknown): v is ExitTriggerKind => v === 'bracket' || v === 'trailing';
/** A group's limit: whole contracts, in 0.01-contract units. */
const isGroupLimit = (v: unknown): v is number => isCount(v, 100) && v % 100 === 0;

/** $0.000001 units as dollar text with 4 decimals (the price is a whole $0.0001: checked by `isPrice`). */
export function marginPriceText(micro: number): string {
  const tenThousandths = micro / 100;
  const whole = Math.floor(tenThousandths / 10_000);
  const frac = tenThousandths % 10_000;
  return `${whole}.${String(frac).padStart(4, '0')}`;
}
/** 0.01-contract units as count text with 2 decimals. */
export function marginCountText(units: number): string {
  return `${Math.floor(units / 100)}.${String(units % 100).padStart(2, '0')}`;
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined || text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Decimal text at `scale`, never a JSON number; null when it can't be read or is below 0. */
function unitsOf(v: unknown, scale: number): number | null {
  if (typeof v !== 'string' || v === '') return null;
  try {
    const n = parseDecimal(v, scale);
    return n < 0 ? null : n;
  } catch {
    return null;
  }
}
const countOf = (v: unknown): number | null => unitsOf(v, QUANTITY_SCALE);
const priceOf = (v: unknown): number | null => unitsOf(v, PERP_PRICE_SCALE);
/** A signed dollar amount (a fee may be a rebate); null when it can't be read. */
function signedDollarsOf(v: unknown): number | null {
  if (typeof v !== 'string' || v === '') return null;
  try {
    return parseDecimal(v, PERP_PRICE_SCALE);
  } catch {
    return null;
  }
}

function errorBody(body: string | undefined): Record<string, unknown> {
  const parsed = parseJson(body);
  if (!isRecord(parsed)) return {};
  return isRecord(parsed.error) ? parsed.error : parsed;
}

/** Kalshi's code, lower-cased (it sends `NOTIONAL_RISK_LIMIT_EXCEEDED` and `TRADING_BLOCKED` upper-cased), when it is a plain word. */
function kalshiCode(body: string | undefined): string | undefined {
  const code = errorBody(body).code;
  return typeof code === 'string' && PLAIN_WORD.test(code) ? code.toLowerCase() : undefined;
}

/** The code a refusal maps to: a 401 is `unauthorized` and a 429 `too_many_requests` whatever the body says; a 404 with no code Kalshi names is `not_found`. */
function codeOf(status: number, body: string | undefined): MarginOrderErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 429) return 'too_many_requests';
  const code = kalshiCode(body);
  if (code === 'invalid_order') {
    const err = errorBody(body);
    const text = [err.details, err.message].map((x) => (typeof x === 'string' ? x : isRecord(x) || Array.isArray(x) ? safeStringify(x) : '')).join(' ');
    if (POST_ONLY_CROSS.test(text)) return 'post_only_cross';
  }
  if (code !== undefined && KNOWN_CODES.has(code)) return code as MarginOrderErrorCode;
  if (code !== undefined && code.startsWith('id_parse_error')) return 'invalid_parameters';
  return status === 404 ? 'not_found' : 'other';
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

function outcomeUnknown(status: number, body: string | undefined): boolean {
  if (status < 400) return false;
  if (status === 408) return true;
  const code = kalshiCode(body);
  return code !== undefined && UNKNOWN_OUTCOME_CODES.has(code);
}

function safeKey(read: () => TradingKey | undefined): TradingKey | undefined {
  try {
    const key = read();
    return key && key.signer && typeof key.keyId === 'string' && key.keyId !== '' ? key : undefined;
  } catch {
    return undefined;
  }
}

function isRedirectRefusal(err: unknown): boolean {
  const cause = isRecord(err) ? (err as { cause?: unknown }).cause : undefined;
  const text = `${err instanceof Error ? err.message : ''} ${cause instanceof Error ? cause.message : ''}`;
  return /redirect/i.test(text);
}

/** A margin order from a read; null when a required field can't be read (it is counted, never guessed). */
export function parseMarginOrder(v: unknown): KalshiMarginOrder | null {
  if (!isRecord(v)) return null;
  const { order_id, client_order_id, ticker, side, price, fill_count, remaining_count, last_update_reason, created_time, order_group_id, order_source, order_reason } = v;
  if (typeof order_id !== 'string' || !KALSHI_ID.test(order_id)) return null;
  if (typeof ticker !== 'string' || !TICKER.test(ticker)) return null;
  if (side !== 'bid' && side !== 'ask') return null;
  const p = priceOf(price);
  const filled = countOf(fill_count);
  const remaining = countOf(remaining_count);
  if (p === null || filled === null || remaining === null) return null;
  if (client_order_id !== undefined && client_order_id !== null && typeof client_order_id !== 'string') return null;
  const reason = last_update_reason === undefined || last_update_reason === null ? '' : last_update_reason;
  if (typeof reason !== 'string' || (reason !== '' && !PLAIN_WORD.test(reason))) return null;
  let createdMs: number | null = null;
  if (created_time !== undefined && created_time !== null) {
    const ms = typeof created_time === 'string' ? isoToMs(created_time) : null;
    if (ms === null || ms === undefined) return null;
    createdMs = ms;
  }
  const order: KalshiMarginOrder = {
    orderId: order_id,
    clientOrderId: typeof client_order_id === 'string' ? client_order_id : '',
    ticker,
    side,
    price: p,
    fillCount: filled,
    remainingCount: remaining,
    lastUpdateReason: reason,
    createdMs,
  };
  if (typeof order_group_id === 'string' && order_group_id !== '') order.orderGroupId = order_group_id;
  if (typeof order_source === 'string' && PLAIN_WORD.test(order_source)) order.orderSource = order_source;
  if (typeof order_reason === 'string' && PLAIN_WORD.test(order_reason)) order.orderReason = order_reason;
  return order;
}

/** A trigger's price that may be absent: `undefined` when absent, null, empty or 0 (Kalshi's prices are strictly positive); null when it can't be read. */
function triggerPriceOf(v: unknown): number | undefined | null {
  if (v === undefined || v === null || v === '') return undefined;
  const n = priceOf(v);
  if (n === null) return null;
  return n === 0 ? undefined : n;
}

/** An exit trigger from an answer; null when a field it needs, or a price or trail it gives, can't be read (counted, never guessed). */
export function parseExitTrigger(v: unknown): KalshiExitTrigger | null {
  if (!isRecord(v)) return null;
  const { id, ticker, kind, status, status_reason, triggered_leg, triggered_order_id, trail_bps, count, filled_count, created_time, updated_time } = v;
  if (typeof id !== 'string' || !KALSHI_ID.test(id)) return null;
  if (typeof ticker !== 'string' || !TICKER.test(ticker)) return null;
  if (!isTriggerKind(kind)) return null;
  if (typeof status !== 'string' || !TRIGGER_STATUSES.has(status)) return null;
  const c = countOf(count);
  const filled = countOf(filled_count);
  if (c === null || filled === null) return null;
  const times: (number | null)[] = [];
  for (const t of [created_time, updated_time]) {
    if (t === undefined || t === null) {
      times.push(null);
      continue;
    }
    const ms = typeof t === 'string' ? isoToMs(t) : null;
    if (ms === null || ms === undefined) return null;
    times.push(ms);
  }
  const trigger: KalshiExitTrigger = { id, ticker, kind, status: status as ExitTriggerStatus, count: c, filledCount: filled, createdMs: times[0] ?? null, updatedMs: times[1] ?? null };
  const prices = [
    ['stop_loss_price', 'stopLossPrice'],
    ['take_profit_price', 'takeProfitPrice'],
    ['trail_amount', 'trailAmount'],
    ['watermark_price', 'watermarkPrice'],
    ['effective_stop_price', 'effectiveStopPrice'],
  ] as const;
  for (const [key, field] of prices) {
    const n = triggerPriceOf(v[key]);
    if (n === null) return null;
    if (n !== undefined) trigger[field] = n;
  }
  if (trail_bps !== undefined && trail_bps !== null && trail_bps !== 0) {
    if (!isTrailBps(trail_bps)) return null;
    trigger.trailBps = trail_bps;
  }
  if (typeof status_reason === 'string' && PLAIN_WORD.test(status_reason)) trigger.statusReason = status_reason;
  if (triggered_leg === 'stop_loss' || triggered_leg === 'take_profit') trigger.triggeredLeg = triggered_leg;
  if (typeof triggered_order_id === 'string' && KALSHI_ID.test(triggered_order_id)) trigger.triggeredOrderId = triggered_order_id;
  return trigger;
}

/**
 * A group's fields, or null when its ID or `is_auto_cancel_enabled` can't be read. `id` is the ID asked for (a get) or the item's own (a list).
 * With `withOrders`, a null `orders` is an empty group (a Go nil slice); a missing one is unreadable (Kalshi's spec requires it), and a present
 * one must be a list of order IDs.
 */
function parseMarginGroup(v: unknown, id: unknown, withOrders: boolean): KalshiMarginOrderGroup | null {
  if (!isRecord(v)) return null;
  if (typeof id !== 'string' || !KALSHI_ID.test(id) || typeof v.is_auto_cancel_enabled !== 'boolean') return null;
  const group: KalshiMarginOrderGroup = { id, autoCancel: v.is_auto_cancel_enabled };
  if (withOrders) {
    const orders = v.orders === null ? [] : v.orders;
    if (!Array.isArray(orders) || !orders.every((x) => typeof x === 'string' && KALSHI_ID.test(x))) return null;
    group.orderIds = [...(orders as string[])];
  }
  const limit = countOf(v.contracts_limit_fp);
  if (limit !== null) group.contractsLimit = limit;
  return group;
}

export function createMarginOrderClient(o: MarginOrderClientOptions): MarginOrderClient & MarginOrderGroupAdmin {
  if (o?.environment !== 'production') throw new Error('the perps order client needs its environment: production');
  const baseUrl = o.baseUrl.replace(/\/+$/, '');
  const verdict = addressVerdict(baseUrl, o.environment, REST_SCHEMES);
  if (verdict === 'unreadable') throw new Error(`a ${o.environment} perps order client was given an address it cannot read`);
  if (verdict === 'other-environment') throw new Error(`a ${o.environment} perps order client can't use a demo address`);
  if (verdict !== 'taken') throw new Error(`a ${o.environment} perps order client takes only an https address on Kalshi's ${o.environment} domain, or an http one on this PC for a test's fake`);
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { writer, readLimiter } = o;

  const log = (call: Call, text: string): void => {
    try {
      o.log(`perps order ${call}: ${text}`);
    } catch {
      // a line that can't be written is lost
    }
  };
  const tellWriter = (wire: Wire): void => {
    if (wire.kind !== 'answer') return;
    try {
      if (wire.status === 429) writer.throttled();
      else if (wire.status >= 200 && wire.status < 300) writer.succeeded();
    } catch {
      // the writer paces itself; nothing depends on this
    }
  };
  const refusedLocally = (call: Call, code: MarginLocalRefusal): MarginRefused => {
    log(call, `refused locally (${code})`);
    return { kind: 'refused', status: 0, code };
  };

  const mayPlace = (): boolean => {
    if (o.ordersAllowed === undefined) return true;
    try {
      return (o.ordersAllowed() as unknown) === true;
    } catch {
      return false;
    }
  };
  const writeKey = (): TradingKey | MarginLocalRefusal => (o.synthetic ? 'synthetic' : (safeKey(o.tradingKey) ?? 'no-trading-key'));
  const placeKey = (): TradingKey | MarginLocalRefusal => (o.synthetic ? 'synthetic' : mayPlace() ? writeKey() : 'no-trading-key');
  const readKey = (): TradingKey | MarginLocalRefusal => (o.synthetic ? 'synthetic' : (safeKey(o.readKey) ?? 'no-read-key'));

  /** One request: the key taken here, right before signing; fresh headers every attempt. */
  const send = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, keyNow: () => TradingKey | MarginLocalRefusal, body?: unknown): Promise<Wire> => {
    const key = keyNow();
    if (typeof key === 'string') return { kind: 'local', code: key };
    let url: string;
    let init: Parameters<OrderFetch>[1];
    try {
      const text = body === undefined ? undefined : JSON.stringify(body);
      // The signed path is the URL's path without its query.
      const signedPath = `${basePath}${route.split('?')[0]}`;
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': 'improvedbroccoli',
        ...(text === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...authHeaders(key.signer, key.keyId, method, signedPath, now()),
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

  /** A write sent once (a create, an amend). `mayStillSend`, asked inside the writer's turn, can withdraw it; a throw counts as no. */
  const writeOnce = async (call: Call, priority: WritePriority, cost: number, request: () => Promise<Wire>, mayStillSend?: () => boolean): Promise<Wire> => {
    let wire: Wire;
    try {
      wire = await writer.run(priority, cost, async () => {
        if (mayStillSend !== undefined) {
          let still = false;
          try {
            still = (mayStillSend() as unknown) === true;
          } catch {
            still = false;
          }
          if (!still) return { kind: 'local', code: 'withdrawn' } as Wire;
        }
        return request();
      });
    } catch {
      wire = { kind: 'local', code: 'not-sent' };
    }
    tellWriter(wire);
    if (wire.kind === 'redirect') log(call, 'a redirect was refused; outcome unknown');
    else if (wire.kind === 'no-answer') log(call, 'no answer; outcome unknown');
    return wire;
  };

  /** A write that may be retried (a cancel, a decrease). The answer that ended it, or none: `lost` says whether an attempt's effect is unknown. */
  const writeWithRetry = async (call: Call, priority: WritePriority, cost: number, request: () => Promise<Wire>): Promise<{ answer?: Answer; lost: boolean; local?: MarginLocalRefusal }> => {
    let lost = false;
    for (let attempt = 0; attempt < MARGIN_WRITE_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
      let wire: Wire;
      try {
        wire = await writer.run(priority, cost, request);
      } catch {
        wire = { kind: 'local', code: 'not-sent' };
      }
      if (wire.kind === 'local') return { lost, local: wire.code };
      if (wire.kind === 'redirect') {
        log(call, 'a redirect was refused; outcome unknown');
        return { lost: true };
      }
      tellWriter(wire);
      // A 4xx whose body failed mid-read hides its code, which could have said the outcome is unknown.
      const attemptLost = wire.kind === 'no-answer' || wire.status >= 500 || (wire.status >= 400 && wire.body === undefined) || outcomeUnknown(wire.status, wire.body);
      const retryable = attemptLost || (wire.kind === 'answer' && wire.status === 429);
      if (!retryable) return { answer: wire as Answer, lost };
      if (attemptLost) lost = true;
      const what = wire.kind === 'no-answer' ? 'no answer' : `answer ${wire.status}`;
      log(call, attempt + 1 < MARGIN_WRITE_ATTEMPTS ? `${what}; trying again` : `${what}; outcome unknown`);
    }
    return { lost };
  };

  /** A read, retried on a 429, a 5xx and no answer, with backoff; a 4xx at once. */
  const readWithRetry = async (call: Call, route: string): Promise<{ answer: Answer } | { failed: MarginOrderErrorCode | MarginLocalRefusal | 'unreadable' }> => {
    const key = readKey();
    if (typeof key === 'string') {
      log(call, `not sent (${key})`);
      return { failed: key };
    }
    let last: MarginOrderErrorCode = 'other';
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(Math.min(30_000, RETRY_BASE_MS * 2 ** (attempt - 1)));
      try {
        await readLimiter.acquire(READ_COST, Priority.Interactive);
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
        if (wire.status === 200) {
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

  /** A cancel's or a decrease's answer that isn't a 200, or none: not-found, refused, or unknown. After a lost attempt, anything but a 200 is unknown. */
  const endOfRetried = (call: Call, answer: Answer | undefined, lost: boolean, local: MarginLocalRefusal | undefined): { kind: 'not-found' } | MarginRefused | { kind: 'unknown' } => {
    if (answer === undefined) {
      if (local === undefined) return { kind: 'unknown' };
      if (lost) {
        log(call, `not sent (${local}) after a lost attempt; outcome unknown`);
        return { kind: 'unknown' };
      }
      return refusedLocally(call, local);
    }
    if (answer.status < 400 || answer.status >= 500) {
      log(call, `answer ${answer.status}; outcome unknown`);
      return { kind: 'unknown' };
    }
    const code = codeOf(answer.status, answer.body);
    if (lost) {
      // The lost attempt may have done it: a later not-found or refusal proves nothing.
      log(call, `answer ${answer.status} after a lost attempt; outcome unknown`);
      return { kind: 'unknown' };
    }
    if (code === 'not_found') {
      log(call, 'not found');
      return { kind: 'not-found' };
    }
    log(call, `refused (${answer.status}, ${shownCode(code, answer.body)})`);
    return { kind: 'refused', status: answer.status, code };
  };
  /** A cancel's or a decrease's checks before it queues: its priority and account, and a key that may write. */
  const retriedEarly = (priority: unknown, subaccount: unknown): MarginLocalRefusal | undefined => {
    if (priority !== undefined && priority !== 'cancel' && priority !== 'kill') return 'bad-request';
    if (subaccount !== undefined && !isAccount(subaccount)) return 'bad-request';
    const key = writeKey();
    return typeof key === 'string' ? key : undefined;
  };

  const accountQuery = (subaccount: number | undefined): string => (subaccount === undefined ? '' : `?subaccount=${subaccount}`);
  /**
   * Writes that share a key, one after another: each waits for the one before it to end (a retried write with all its attempts). A position's
   * exit-trigger writes share one, and so do a group's resets and limit updates.
   */
  const turns = new Map<string, Promise<void>>();
  const inTurn = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const before = turns.get(key) ?? Promise.resolve();
    const run = before.then(task);
    const after = run.then(
      () => undefined,
      () => undefined,
    );
    turns.set(key, after);
    void after.then(() => {
      if (turns.get(key) === after) turns.delete(key);
    });
    return run;
  };
  /** A cross position is its market in its subaccount: apart from the market's position in another subaccount. */
  const crossExitTurn = (ticker: string, subaccount: number): string => `cross-exit:${subaccount}:${ticker.toUpperCase()}`;
  const groupTurn = (orderGroupId: string): string => `group:${orderGroupId}`;
  /** Each group's triggers so far: a reset or a limit's update that one overtook sends nothing more. */
  const groupTriggers = new Map<string, number>();
  const triggersOf = (orderGroupId: string): number => groupTriggers.get(orderGroupId) ?? 0;
  /** A request that sends nothing once a trigger of its group has come since `seen`. */
  const unlessTriggered = (orderGroupId: string, seen: number, request: () => Promise<Wire>) => (): Promise<Wire> =>
    triggersOf(orderGroupId) !== seen ? Promise.resolve<Wire>({ kind: 'local', code: 'withdrawn' }) : request();
  /** A group call's checks before it queues: its account, the group's ID when it names one, then the key. */
  const groupEarly = (keyNow: () => TradingKey | MarginLocalRefusal, q: unknown, ...orderGroupId: [] | [unknown]): MarginLocalRefusal | undefined => {
    if (!isRecord(q) || (q.subaccount !== undefined && !isAccount(q.subaccount))) return 'bad-request';
    if (orderGroupId.length > 0 && (typeof orderGroupId[0] !== 'string' || !KALSHI_ID.test(orderGroupId[0]))) return 'bad-request';
    const key = keyNow();
    return typeof key === 'string' ? key : undefined;
  };
  const groupRoute = (orderGroupId: string, tail: string, subaccount: number | undefined): string =>
    `/margin/order_groups/${encodeURIComponent(orderGroupId)}${tail}${accountQuery(subaccount)}`;
  /**
   * A refusal's code for its log line: the code, and Kalshi's own when it is a plain word the list doesn't know (as the event client's group
   * calls log it; the owner's 114a), or letters, digits, spaces and `_-.:` up to 80 characters (decision 51's 135a: only the log line names
   * it; what the refusal maps to is the plain word's). An `other` with neither says which case it was, a code that isn't a plain word or
   * none in the body, in a fixed phrase: never a message, details, an ID or a value.
   */
  const shownCode = (code: MarginOrderErrorCode, body: string | undefined): string => {
    const raw = errorBody(body).code;
    const own = kalshiCode(body) ?? (typeof raw === 'string' && SHOWABLE_CODE.test(raw) ? raw.toLowerCase() : undefined);
    if (own !== undefined) return own !== code ? `${code}, Kalshi's code ${own}` : code;
    if (code !== 'other') return code;
    return typeof errorBody(body).code === 'string' ? `${code}, Kalshi's code isn't a plain word` : `${code}, no code in the body`;
  };
  /** A group read that failed: logged, with its code. */
  const groupReadFailed = (call: Call, why: string, code: MarginOrderErrorCode | MarginLocalRefusal | 'unreadable'): { kind: 'failed'; code: MarginOrderErrorCode | MarginLocalRefusal | 'unreadable' } => {
    log(call, `read failed (${why})`);
    return { kind: 'failed', code };
  };
  /**
   * A trigger, a reset, a delete or a limit's update, retried as a cancel is: a 200 is done. After a lost attempt any 4xx proves nothing (the
   * lost attempt may have done it), so it is unknown; otherwise a 404 is not-found, with its code, and another 4xx refused. The rest is unknown.
   */
  const groupWrite = async (call: GroupWrite, priority: WritePriority, request: () => Promise<Wire>): Promise<MarginGroupDone> => {
    const { answer, lost, local } = await writeWithRetry(call, priority, MARGIN_GROUP_COST, request);
    if (answer?.status === 200) {
      log(call, 'done');
      return { kind: 'done' };
    }
    if (answer === undefined) {
      if (local === undefined) return { kind: 'unknown' };
      if (lost) {
        log(call, `not sent (${local}) after a lost attempt; outcome unknown`);
        return { kind: 'unknown' };
      }
      return refusedLocally(call, local);
    }
    if (answer.status >= 400 && answer.status < 500) {
      const code = codeOf(answer.status, answer.body);
      if (lost) {
        log(call, `answer ${answer.status} after a lost attempt; outcome unknown`);
        return { kind: 'unknown' };
      }
      if (answer.status === 404) {
        log(call, `not found (404, ${shownCode(code, answer.body)})`);
        return { kind: 'not-found', code };
      }
      log(call, `refused (${answer.status}, ${shownCode(code, answer.body)})`);
      return { kind: 'refused', status: answer.status, code };
    }
    log(call, `answer ${answer.status}; outcome unknown`);
    return { kind: 'unknown' };
  };
  /** A trigger, a reset or a delete: the checks, then the write. */
  const groupChange = async (call: 'group-trigger' | 'group-reset' | 'group-delete', orderGroupId: string, q: MarginGroupAccount = {}): Promise<MarginGroupDone> => {
    const early = groupEarly(writeKey, q, orderGroupId);
    if (early !== undefined) return refusedLocally(call, early);
    const account = q.subaccount;
    if (call === 'group-delete') return groupWrite(call, 'cancel', () => send('DELETE', groupRoute(orderGroupId, '', account), writeKey));
    // An empty JSON body, so the request carries `Content-Type: application/json`: Kalshi refused an event group's trigger and reset sent with none.
    if (call === 'group-trigger') {
      // Counted before it queues: a reset or a limit's update of the group still waiting, or between its attempts, sends nothing more.
      groupTriggers.set(orderGroupId, triggersOf(orderGroupId) + 1);
      return groupWrite(call, 'kill', () => send('PUT', groupRoute(orderGroupId, '/trigger', account), writeKey, {}));
    }
    const seen = triggersOf(orderGroupId);
    return inTurn(groupTurn(orderGroupId), () =>
      groupWrite(call, 'order', unlessTriggered(orderGroupId, seen, () => send('PUT', groupRoute(orderGroupId, '/reset', account), writeKey, {}))),
    );
  };
  /** The cross route always names the subaccount: left out, Kalshi would use the primary account. Signed without the query, as every route. */
  const crossTriggerRoute = (ticker: string, subaccount: number, kind: ExitTriggerKind | undefined): string =>
    `/margin/cross/positions/${encodeURIComponent(ticker)}/exit_trigger?subaccount=${subaccount}${kind === undefined ? '' : `&kind=${kind}`}`;
  /** A create's, an amend's or a trigger set's answer that isn't a 2xx: refused, or unknown. */
  const refusedOrUnknown = (call: Call, wire: Wire): MarginRefused | { kind: 'unknown' } => {
    if (wire.kind === 'local') return refusedLocally(call, wire.code);
    if (wire.kind !== 'answer') return { kind: 'unknown' };
    // A body that failed mid-read hides its code, which could have said the outcome is unknown. An empty body was read, and goes by its status.
    if (wire.body === undefined) {
      log(call, `answer ${wire.status} could not be read; outcome unknown`);
      return { kind: 'unknown' };
    }
    if (REFUSAL_STATUSES.has(wire.status) && !outcomeUnknown(wire.status, wire.body)) {
      const code = codeOf(wire.status, wire.body);
      if (call === 'create' && code === 'order_already_exists') {
        log(call, 'an order holds its client order ID; outcome unknown');
        return { kind: 'unknown' };
      }
      // Kalshi's own code goes into the line when the client doesn't map it (114a, and decision 51's 135a): the body's `code` alone.
      log(call, `refused (${wire.status}, ${shownCode(code, wire.body)})`);
      return { kind: 'refused', status: wire.status, code };
    }
    log(call, `answer ${wire.status}; outcome unknown`);
    return { kind: 'unknown' };
  };

  return {
    async create(r, opts) {
      if (!isRecord(r)) return refusedLocally('create', 'bad-request');
      if (typeof r.ticker !== 'string' || !TICKER.test(r.ticker)) return refusedLocally('create', 'bad-request');
      if (r.side !== 'bid' && r.side !== 'ask') return refusedLocally('create', 'bad-request');
      if (!isPrice(r.price) || !isCount(r.count, 1)) return refusedLocally('create', 'bad-request');
      if (r.timeInForce !== 'good_till_canceled' && r.timeInForce !== 'immediate_or_cancel' && r.timeInForce !== 'fill_or_kill') return refusedLocally('create', 'bad-request');
      if (typeof r.postOnly !== 'boolean' || typeof r.reduceOnly !== 'boolean' || typeof r.cancelOrderOnPause !== 'boolean') return refusedLocally('create', 'bad-request');
      if (r.reduceOnly && r.timeInForce === 'good_till_canceled') return refusedLocally('create', 'bad-request');
      if (r.selfTradePrevention !== 'taker_at_cross' && r.selfTradePrevention !== 'maker') return refusedLocally('create', 'bad-request');
      if (typeof r.clientOrderId !== 'string' || !CLIENT_ORDER_ID.test(r.clientOrderId)) return refusedLocally('create', 'bad-request');
      if (r.orderGroupId !== undefined && (typeof r.orderGroupId !== 'string' || !KALSHI_ID.test(r.orderGroupId))) return refusedLocally('create', 'bad-request');
      if (r.subaccount !== undefined && !isAccount(r.subaccount)) return refusedLocally('create', 'bad-request');
      // Read once: a caller changing its object while the create waits changes nothing.
      const sentId = r.clientOrderId;
      const sentCount = r.count;
      const body: Record<string, unknown> = {
        ticker: r.ticker,
        client_order_id: r.clientOrderId,
        side: r.side,
        count: marginCountText(r.count),
        price: marginPriceText(r.price),
        time_in_force: r.timeInForce,
        self_trade_prevention_type: r.selfTradePrevention,
        post_only: r.postOnly,
        reduce_only: r.reduceOnly,
        cancel_order_on_pause: r.cancelOrderOnPause,
        ...(r.orderGroupId === undefined ? {} : { order_group_id: r.orderGroupId }),
        ...(r.subaccount === undefined ? {} : { subaccount: r.subaccount }),
      };
      const early = placeKey();
      if (typeof early === 'string') return refusedLocally('create', early);
      const wire = await writeOnce('create', 'order', MARGIN_CREATE_COST, () => send('POST', '/margin/orders', placeKey, body), opts?.mayStillSend);
      if (wire.kind === 'answer' && wire.status === 201) {
        const parsed = parseJson(wire.body);
        const orderId = isRecord(parsed) ? parsed.order_id : undefined;
        const filled = isRecord(parsed) ? countOf(parsed.fill_count) : null;
        const remaining = isRecord(parsed) ? countOf(parsed.remaining_count) : null;
        if (!isRecord(parsed) || typeof orderId !== 'string' || !KALSHI_ID.test(orderId) || filled === null || remaining === null) {
          log('create', 'answer 201 could not be read; outcome unknown');
          return { kind: 'unknown' };
        }
        // An answer about another order, or counting more than was sent, proves nothing about this one.
        const answeredId = parsed.client_order_id;
        if ((answeredId !== undefined && answeredId !== null && answeredId !== '' && answeredId !== sentId) || filled + remaining > sentCount) {
          log('create', 'answer 201 does not match the order sent; outcome unknown');
          return { kind: 'unknown' };
        }
        const placed: Extract<MarginCreateOutcome, { kind: 'placed' }> = { kind: 'placed', orderId, fillCount: filled, remainingCount: remaining };
        if (typeof parsed.client_order_id === 'string' && parsed.client_order_id !== '') placed.clientOrderId = parsed.client_order_id;
        const avgPrice = priceOf(parsed.average_fill_price);
        if (avgPrice !== null) placed.averageFillPrice = avgPrice;
        const avgFee = signedDollarsOf(parsed.average_fee_paid);
        if (avgFee !== null) placed.averageFee = avgFee;
        log('create', 'placed');
        return placed;
      }
      if (wire.kind === 'answer' && wire.status >= 200 && wire.status < 300) {
        log('create', `answer ${wire.status}; outcome unknown`);
        return { kind: 'unknown' };
      }
      return refusedOrUnknown('create', wire);
    },

    async amend(r, opts) {
      if (!isRecord(r)) return refusedLocally('amend', 'bad-request');
      if (typeof r.orderId !== 'string' || !KALSHI_ID.test(r.orderId)) return refusedLocally('amend', 'bad-request');
      if (typeof r.ticker !== 'string' || !TICKER.test(r.ticker)) return refusedLocally('amend', 'bad-request');
      if (r.side !== 'bid' && r.side !== 'ask') return refusedLocally('amend', 'bad-request');
      if (!isPrice(r.price) || !isCount(r.filledCount, 0) || !isCount(r.remainingCount, 1)) return refusedLocally('amend', 'bad-request');
      const total = r.filledCount + r.remainingCount;
      if (total > MAX_MARGIN_COUNT) return refusedLocally('amend', 'bad-request');
      // Read once: a caller changing its object while the amend waits changes nothing.
      const askedRemaining = r.remainingCount;
      for (const id of [r.clientOrderId, r.updatedClientOrderId]) {
        if (id !== undefined && (typeof id !== 'string' || !CLIENT_ORDER_ID.test(id))) return refusedLocally('amend', 'bad-request');
      }
      if (r.subaccount !== undefined && !isAccount(r.subaccount)) return refusedLocally('amend', 'bad-request');
      const orderId = r.orderId;
      const body: Record<string, unknown> = {
        ticker: r.ticker,
        side: r.side,
        price: marginPriceText(r.price),
        count: marginCountText(total),
        ...(r.clientOrderId === undefined ? {} : { client_order_id: r.clientOrderId }),
        ...(r.updatedClientOrderId === undefined ? {} : { updated_client_order_id: r.updatedClientOrderId }),
      };
      const route = `/margin/orders/${encodeURIComponent(orderId)}/amend${accountQuery(r.subaccount)}`;
      const early = placeKey();
      if (typeof early === 'string') return refusedLocally('amend', early);
      const wire = await writeOnce('amend', 'order', MARGIN_AMEND_COST, () => send('POST', route, placeKey, body), opts?.mayStillSend);
      if (wire.kind === 'answer' && wire.status >= 200 && wire.status < 300) {
        const parsed = parseJson(wire.body);
        // The answer must name the order asked for: an answer about another order is not an answer.
        if (wire.status !== 200 || !isRecord(parsed) || parsed.order_id !== orderId) {
          log('amend', `answer ${wire.status} could not be read; outcome unknown`);
          return { kind: 'unknown' };
        }
        const amended: Extract<MarginAmendOutcome, { kind: 'amended' }> = { kind: 'amended', orderId };
        for (const [key, field] of [['fill_count', 'filledByAmend'], ['remaining_count', 'remainingCount']] as const) {
          const v = parsed[key];
          // Absent is unknown, never 0.
          if (v === undefined || v === null) continue;
          const n = countOf(v);
          if (n === null) {
            log('amend', 'answer 200 has a count that could not be read; outcome unknown');
            return { kind: 'unknown' };
          }
          amended[field] = n;
        }
        // What the amend filled and what rests after it add up to no more than was asked to rest, or the answer proves nothing.
        if ((amended.filledByAmend ?? 0) + (amended.remainingCount ?? 0) > askedRemaining) {
          log('amend', 'answer 200 counted more than the amend asked; outcome unknown');
          return { kind: 'unknown' };
        }
        log('amend', 'amended');
        return amended;
      }
      return refusedOrUnknown('amend', wire);
    },

    async decrease(orderId, reduceTo, q = {}) {
      if (typeof orderId !== 'string' || !KALSHI_ID.test(orderId) || !isCount(reduceTo, 0) || !isRecord(q)) return refusedLocally('decrease', 'bad-request');
      const early = retriedEarly(q.priority, q.subaccount);
      if (early !== undefined) return refusedLocally('decrease', early);
      const route = `/margin/orders/${encodeURIComponent(orderId)}/decrease${accountQuery(q.subaccount)}`;
      const body = { reduce_to: marginCountText(reduceTo) };
      const { answer, lost, local } = await writeWithRetry('decrease', q.priority ?? 'cancel', MARGIN_DECREASE_COST, () => send('POST', route, writeKey, body));
      if (answer?.status === 200) {
        const parsed = parseJson(answer.body);
        const remaining = isRecord(parsed) ? countOf(parsed.remaining_count) : null;
        if (!isRecord(parsed) || parsed.order_id !== orderId || remaining === null) {
          log('decrease', 'answer 200 could not be read; outcome unknown');
          return { kind: 'unknown' };
        }
        log('decrease', 'decreased');
        return { kind: 'decreased', remainingCount: remaining };
      }
      return endOfRetried('decrease', answer, lost, local);
    },

    async cancel(orderId, q = {}) {
      if (typeof orderId !== 'string' || !KALSHI_ID.test(orderId) || !isRecord(q)) return refusedLocally('cancel', 'bad-request');
      const early = retriedEarly(q.priority, q.subaccount);
      if (early !== undefined) return refusedLocally('cancel', early);
      const route = `/margin/orders/${encodeURIComponent(orderId)}${accountQuery(q.subaccount)}`;
      const { answer, lost, local } = await writeWithRetry('cancel', q.priority ?? 'cancel', MARGIN_CANCEL_COST, () => send('DELETE', route, writeKey));
      if (answer?.status === 200) {
        const parsed = parseJson(answer.body);
        const reducedBy = isRecord(parsed) ? countOf(parsed.reduced_by) : null;
        if (!isRecord(parsed) || parsed.order_id !== orderId || reducedBy === null) {
          log('cancel', 'answer 200 could not be read; outcome unknown');
          return { kind: 'unknown' };
        }
        log('cancel', 'canceled');
        return { kind: 'canceled', reducedBy };
      }
      return endOfRetried('cancel', answer, lost, local);
    },

    async getOrder(orderId) {
      if (typeof orderId !== 'string' || !KALSHI_ID.test(orderId)) {
        log('get-order', 'not sent (bad-request)');
        return { kind: 'failed', code: 'bad-request' };
      }
      const got = await readWithRetry('get-order', `/margin/orders/${encodeURIComponent(orderId)}`);
      if ('failed' in got) return { kind: 'failed', code: got.failed };
      if (got.answer.status === 404) return { kind: 'not-found' };
      if (got.answer.status !== 200) {
        const code = codeOf(got.answer.status, got.answer.body);
        log('get-order', `read failed (${got.answer.status}, ${code})`);
        return { kind: 'failed', code };
      }
      const parsed = parseJson(got.answer.body);
      const order = isRecord(parsed) ? parseMarginOrder(parsed.order) : null;
      if (order === null || order.orderId !== orderId) {
        log('get-order', 'the answer could not be read');
        return { kind: 'failed', code: 'unreadable' };
      }
      return { kind: 'ok', order };
    },

    async getOrders(q) {
      const params = new URLSearchParams();
      if (!isRecord(q)) return { kind: 'failed', code: 'bad-request' };
      if (q.ticker !== undefined) {
        if (typeof q.ticker !== 'string' || !TICKER.test(q.ticker)) return { kind: 'failed', code: 'bad-request' };
        params.set('ticker', q.ticker);
      }
      if (q.status !== undefined) {
        if (q.status !== 'resting' && q.status !== 'canceled' && q.status !== 'executed') return { kind: 'failed', code: 'bad-request' };
        params.set('status', q.status);
      }
      for (const [key, v] of [['min_ts', q.minTs], ['max_ts', q.maxTs]] as const) {
        if (v === undefined) continue;
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > MAX_QUERY_SECONDS) return { kind: 'failed', code: 'bad-request' };
        params.set(key, String(v));
      }
      if (q.limit !== undefined) {
        if (typeof q.limit !== 'number' || !Number.isInteger(q.limit) || q.limit < 1 || q.limit > MAX_ORDERS_LIMIT) return { kind: 'failed', code: 'bad-request' };
        params.set('limit', String(q.limit));
      }
      if (q.cursor !== undefined && q.cursor !== '') {
        if (typeof q.cursor !== 'string' || q.cursor.length > 2000) return { kind: 'failed', code: 'bad-request' };
        params.set('cursor', q.cursor);
      }
      if (q.subaccount !== undefined) {
        if (!isAccount(q.subaccount)) return { kind: 'failed', code: 'bad-request' };
        params.set('subaccount', String(q.subaccount));
      }
      const query = params.toString();
      const got = await readWithRetry('get-orders', `/margin/orders${query === '' ? '' : `?${query}`}`);
      if ('failed' in got) return { kind: 'failed', code: got.failed };
      if (got.answer.status !== 200) {
        const code = codeOf(got.answer.status, got.answer.body);
        log('get-orders', `read failed (${got.answer.status}, ${code})`);
        return { kind: 'failed', code };
      }
      const parsed = parseJson(got.answer.body);
      if (!isRecord(parsed) || !Array.isArray(parsed.orders) || (parsed.cursor !== undefined && parsed.cursor !== null && typeof parsed.cursor !== 'string')) {
        log('get-orders', 'the answer could not be read');
        return { kind: 'failed', code: 'unreadable' };
      }
      const orders: KalshiMarginOrder[] = [];
      let skipped = 0;
      for (const item of parsed.orders as unknown[]) {
        const order = parseMarginOrder(item);
        if (order === null) skipped += 1;
        else orders.push(order);
      }
      if (skipped > 0) log('get-orders', `${skipped} order(s) could not be read`);
      return { kind: 'ok', orders, cursor: typeof parsed.cursor === 'string' ? parsed.cursor : '', skipped };
    },

    async setCrossExitTrigger(r, q, opts) {
      if (!isRecord(r) || typeof r.ticker !== 'string' || !TICKER.test(r.ticker)) return refusedLocally('set-cross-trigger', 'bad-request');
      if (!isCrossAccount(q)) return refusedLocally('set-cross-trigger', 'bad-request');
      // A bracket only, for now: a trailing stop waits for step 8.
      if (r.kind !== 'bracket') return refusedLocally('set-cross-trigger', 'bad-request');
      const x = r as Record<string, unknown>;
      if (x.trailAmount !== undefined || x.trailBps !== undefined) return refusedLocally('set-cross-trigger', 'bad-request');
      // The stop-loss is a price. The take-profit is a price, or null to clear it on purpose; left out or undefined, Kalshi would clear it unasked.
      const stopLoss = x.stopLossPrice;
      const takeProfit = x.takeProfitPrice;
      if (!isPrice(stopLoss)) return refusedLocally('set-cross-trigger', 'bad-request');
      if (takeProfit !== null && !isPrice(takeProfit)) return refusedLocally('set-cross-trigger', 'bad-request');
      // Read once: a caller changing its objects while the set waits changes nothing.
      const sent = { ticker: r.ticker, subaccount: q.subaccount, stopLossPrice: stopLoss, takeProfitPrice: takeProfit === null ? undefined : takeProfit };
      // The whole position: no count, no anchor, and no client trigger ID (Kalshi refuses one on any write but a count or anchored create).
      const body: Record<string, unknown> = {
        kind: 'bracket',
        stop_loss_price: marginPriceText(sent.stopLossPrice),
        ...(sent.takeProfitPrice === undefined ? {} : { take_profit_price: marginPriceText(sent.takeProfitPrice) }),
      };
      const route = crossTriggerRoute(sent.ticker, sent.subaccount, undefined);
      const early = placeKey();
      if (typeof early === 'string') return refusedLocally('set-cross-trigger', early);
      const wire = await inTurn(crossExitTurn(sent.ticker, sent.subaccount), () =>
        writeOnce('set-cross-trigger', 'order', MARGIN_EXIT_TRIGGER_COST, () => send('PUT', route, placeKey, body), opts?.mayStillSend),
      );
      if (wire.kind === 'answer' && wire.status >= 200 && wire.status < 300) {
        const trigger = wire.status === 200 ? parseExitTrigger(parseJson(wire.body)) : null;
        if (trigger === null) {
          log('set-cross-trigger', `answer ${wire.status} could not be read; outcome unknown`);
          return { kind: 'unknown' };
        }
        // An answer that isn't the trigger sent (another market or kind, a leg changed, kept or added, a trail, a part of the position) proves nothing about this one.
        if (
          trigger.ticker !== sent.ticker ||
          trigger.kind !== 'bracket' ||
          trigger.stopLossPrice !== sent.stopLossPrice ||
          trigger.takeProfitPrice !== sent.takeProfitPrice ||
          trigger.trailAmount !== undefined ||
          trigger.trailBps !== undefined ||
          trigger.count !== 0
        ) {
          log('set-cross-trigger', 'answer 200 does not match the trigger sent; outcome unknown');
          return { kind: 'unknown' };
        }
        log('set-cross-trigger', `set (${trigger.status})`);
        return { kind: 'set', trigger };
      }
      return refusedOrUnknown('set-cross-trigger', wire);
    },

    async deleteCrossExitTriggers(ticker, q, kind) {
      if (typeof ticker !== 'string' || !TICKER.test(ticker) || (kind !== undefined && !isTriggerKind(kind)))
        return refusedLocally('delete-cross-trigger', 'bad-request');
      if (!isCrossAccount(q)) return refusedLocally('delete-cross-trigger', 'bad-request');
      const account = q.subaccount;
      // It only ever takes a stop away: only while the key may place orders, so a position is never left bare by a key that couldn't set one again.
      const early = placeKey();
      if (typeof early === 'string') return refusedLocally('delete-cross-trigger', early);
      const route = crossTriggerRoute(ticker, account, kind);
      const { answer, lost, local } = await inTurn(crossExitTurn(ticker, account), () =>
        writeWithRetry('delete-cross-trigger', 'order', MARGIN_EXIT_TRIGGER_COST, () => send('DELETE', route, placeKey)),
      );
      if (answer?.status === 204) {
        log('delete-cross-trigger', 'deleted');
        return { kind: 'deleted' };
      }
      return endOfRetried('delete-cross-trigger', answer, lost, local);
    },

    async getCrossExitTriggers(ticker, q, kind) {
      if (typeof ticker !== 'string' || !TICKER.test(ticker) || (kind !== undefined && !isTriggerKind(kind)) || !isCrossAccount(q)) {
        log('get-cross-triggers', 'not sent (bad-request)');
        return { kind: 'failed', code: 'bad-request' };
      }
      const got = await readWithRetry('get-cross-triggers', crossTriggerRoute(ticker, q.subaccount, kind));
      if ('failed' in got) return { kind: 'failed', code: got.failed };
      if (got.answer.status !== 200) {
        const code = codeOf(got.answer.status, got.answer.body);
        log('get-cross-triggers', `read failed (${got.answer.status}, ${code})`);
        return { kind: 'failed', code };
      }
      const parsed = parseJson(got.answer.body);
      if (!isRecord(parsed) || !Array.isArray(parsed.exit_triggers)) {
        log('get-cross-triggers', 'the answer could not be read');
        return { kind: 'failed', code: 'unreadable' };
      }
      const triggers: KalshiExitTrigger[] = [];
      let unread = 0;
      for (const item of parsed.exit_triggers as unknown[]) {
        const trigger = parseExitTrigger(item);
        if (trigger === null) {
          unread += 1;
          continue;
        }
        // A trigger of another market or kind: the answer isn't about this position.
        if (trigger.ticker !== ticker || (kind !== undefined && trigger.kind !== kind)) {
          log('get-cross-triggers', 'the answer names another market or kind');
          return { kind: 'failed', code: 'unreadable' };
        }
        triggers.push(trigger);
      }
      if (unread > 0) log('get-cross-triggers', `${unread} trigger(s) could not be read`);
      return { kind: 'ok', triggers, skipped: unread };
    },

    async createGroup(contractsLimit, q = {}) {
      const early = groupEarly(writeKey, q);
      if (early !== undefined) return refusedLocally('group-create', early);
      if (!isGroupLimit(contractsLimit)) return refusedLocally('group-create', 'bad-request');
      // Read once: a caller changing its object while the create waits changes nothing.
      const sentAccount = q.subaccount;
      const body = { contracts_limit: contractsLimit / 100, ...(sentAccount === undefined ? {} : { subaccount: sentAccount }) };
      // Never resent: a second create could make a second group, and the first would be left without its ID.
      const wire = await writeOnce('group-create', 'order', MARGIN_GROUP_COST, () => send('POST', '/margin/order_groups/create', writeKey, body));
      if (wire.kind === 'answer' && (wire.status === 200 || wire.status === 201)) {
        const v = parseJson(wire.body);
        const id = isRecord(v) ? v.order_group_id : undefined;
        if (!isRecord(v) || typeof id !== 'string' || !KALSHI_ID.test(id)) {
          log('group-create', `answer ${wire.status} gave no group ID it could read; outcome unknown`);
          return { kind: 'unknown' };
        }
        const answered = isAccount(v.subaccount) ? v.subaccount : undefined;
        // A group in another account than the one asked for can't hold that account's orders.
        if (sentAccount !== undefined && answered !== sentAccount) {
          log('group-create', answered === undefined ? 'the answer gives no account it could read; outcome unknown' : 'the answer names another account; outcome unknown');
          return { kind: 'unknown', orderGroupId: id };
        }
        log('group-create', 'created');
        return { kind: 'created', orderGroupId: id, ...(answered === undefined ? {} : { subaccount: answered }) };
      }
      if (wire.kind === 'answer' && wire.status >= 200 && wire.status < 300) {
        log('group-create', `answer ${wire.status}; outcome unknown`);
        return { kind: 'unknown' };
      }
      return refusedOrUnknown('group-create', wire);
    },

    async getGroup(orderGroupId, q = {}) {
      const early = groupEarly(readKey, q, orderGroupId);
      if (early !== undefined) return groupReadFailed('group-get', `not sent, ${early}`, early);
      // The primary account when none is given, as the writes go: left out, Kalshi would read every account.
      const route = groupRoute(orderGroupId, '', q.subaccount ?? 0);
      const { answer, local } = await writeWithRetry('group-get', 'cancel', MARGIN_GROUP_COST, () => send('GET', route, readKey));
      if (answer === undefined) return groupReadFailed('group-get', local ?? 'no answer', local ?? 'other');
      if (answer.status === 404) {
        const code = codeOf(answer.status, answer.body);
        log('group-get', `not found (404, ${shownCode(code, answer.body)})`);
        return { kind: 'not-found', code };
      }
      if (answer.status !== 200) {
        const code = codeOf(answer.status, answer.body);
        return groupReadFailed('group-get', `${answer.status}, ${shownCode(code, answer.body)}`, code);
      }
      const group = parseMarginGroup(parseJson(answer.body), orderGroupId, true);
      if (group === null) return groupReadFailed('group-get', '200, unreadable', 'unreadable');
      return { kind: 'ok', group };
    },

    async listGroups(q = {}) {
      const early = groupEarly(readKey, q);
      if (early !== undefined) return groupReadFailed('group-list', `not sent, ${early}`, early);
      // The primary account when none is given, as getGroup's.
      const route = `/margin/order_groups${accountQuery(q.subaccount ?? 0)}`;
      const { answer, local } = await writeWithRetry('group-list', 'cancel', MARGIN_GROUP_COST, () => send('GET', route, readKey));
      if (answer === undefined) return groupReadFailed('group-list', local ?? 'no answer', local ?? 'other');
      if (answer.status !== 200) {
        const code = codeOf(answer.status, answer.body);
        return groupReadFailed('group-list', `${answer.status}, ${shownCode(code, answer.body)}`, code);
      }
      const v = parseJson(answer.body);
      // No group may answer without the list, or with null: an empty list (Kalshi's spec requires no field here). Another type is unreadable.
      const items = isRecord(v) ? (v.order_groups ?? []) : undefined;
      if (!Array.isArray(items)) return groupReadFailed('group-list', '200, unreadable', 'unreadable');
      const groups: KalshiMarginOrderGroup[] = [];
      for (const item of items as unknown[]) {
        // One group it can't read fails the list: a missing group could be the one a caller looks for.
        const group = parseMarginGroup(item, isRecord(item) ? item.id : undefined, false);
        if (group === null) return groupReadFailed('group-list', '200, unreadable', 'unreadable');
        groups.push(group);
      }
      return { kind: 'ok', groups };
    },

    async updateGroupLimit(orderGroupId, contractsLimit, q = {}) {
      const early = groupEarly(writeKey, q, orderGroupId);
      if (early !== undefined) return refusedLocally('group-update', early);
      if (!isGroupLimit(contractsLimit)) return refusedLocally('group-update', 'bad-request');
      const route = groupRoute(orderGroupId, '/limit', q.subaccount);
      const body = { contracts_limit: contractsLimit / 100 };
      const seen = triggersOf(orderGroupId);
      // 'cancel': it can tighten the backstop, and it never waits behind the orders it guards. A trigger overtaking it stops it.
      return inTurn(groupTurn(orderGroupId), () => groupWrite('group-update', 'cancel', unlessTriggered(orderGroupId, seen, () => send('PUT', route, writeKey, body))));
    },

    triggerGroup: (orderGroupId, q) => groupChange('group-trigger', orderGroupId, q),
    resetGroup: (orderGroupId, q) => groupChange('group-reset', orderGroupId, q),
    deleteGroup: (orderGroupId, q) => groupChange('group-delete', orderGroupId, q),
  };
}
