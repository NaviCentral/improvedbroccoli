/**
 * The margin (perps) feed's private messages (the perps phase's step 3; docs/kalshi-facts.md, "Perpetuals: orders, exit triggers and the
 * account"; Kalshi's `perps_asyncapi.yaml`, `marginFillPayload` and `marginUserOrderPayload`, read 2026-11-30): the readers the private
 * feed's frame parser takes (`parsePrivateFrame`, private-messages.ts) for the margin connection. The control frames and the
 * `order_group_updates` messages are the event feed's, so their reading is shared.
 *
 * Units, as the margin account's reads (margin-account.ts): prices and dollars in $0.000001 units, counts in 0.01-contract units (a
 * position after a fill is signed: negative is short). A fill or an order with a required field missing or unreadable throws, and the
 * frame parser turns that into a `bad` message the feed reports as possibly missed; an optional field that is unreadable throws too,
 * since a fill read in part is worse than one reported missed. As the event readers do, an ID sent empty reads as absent: an order Kalshi
 * placed itself (a liquidation, a fired exit trigger) may carry no client order ID. Nothing here is logged; `user_id` is never kept.
 */
import { parseDecimal, QUANTITY_SCALE } from '../money';
import { PERP_PRICE_SCALE } from '../kalshi/margin-parse';
import { compact, ms, opt, parsePrivateFrame, readGroup, req, reqStr, type Obj, type PrivateFrame, type PrivateGroupUpdate, type PrivateReaders } from './private-messages';

export type BookSide = 'bid' | 'ask';
/** `system`: a liquidation, a fired exit or trailing-stop trigger, or an auto-rebalance order; `user` for every other order. */
export type MarginOrderSource = 'user' | 'system';

/** One fill on the margin connection (`fill`). */
export interface MarginFill {
  tradeId: string;
  orderId: string;
  clientOrderId?: string;
  ticker: string;
  isTaker: boolean;
  side: BookSide;
  tsMs: number;
  /** $0.000001 units, per contract. */
  price: number;
  /** 0.01-contract units. */
  count: number;
  /** $0.000001 units; below 0 for a rebate (the perps fee schedule is unverified). */
  feeCost: number;
  /** The position after the fill, 0.01-contract units: positive long, negative short. */
  postPosition: number;
  subaccount?: number;
  /** Kalshi's word (`cross`, `isolated`, ...), kept as sent. */
  subaccountType?: string;
  orderSource: MarginOrderSource;
}

/** One order update on the margin connection (`user_order`). */
export interface MarginOrderUpdate {
  orderId: string;
  /** Absent when Kalshi sends none or an empty one (an order it placed itself may have none). */
  clientOrderId?: string;
  ticker: string;
  side: BookSide;
  /** $0.000001 units, per contract. */
  price: number;
  /** 0.01-contract units. */
  fillCount: number;
  remainingCount: number;
  orderGroupId?: string;
  /** Absent for an order with no expiry (Kalshi's 0 or none). */
  expirationTsMs?: number;
  /** Null when Kalshi sends null. */
  createdTsMs: number | null;
  lastUpdatedTsMs?: number;
  /** Kalshi's word (`Amend`, `MarginCancel`, `HaltCancel`, `SettlementBoundsCancel`, ...), kept as sent: Kalshi adds reasons. */
  lastUpdateReason?: string;
  subaccount?: number;
  subaccountType?: string;
  orderSource: MarginOrderSource;
}

export type MarginPrivateMessage = PrivateFrame<MarginFill, MarginOrderUpdate, PrivateGroupUpdate>;

const MAX_WORD = 40;

const side = (v: unknown): BookSide => {
  if (v === 'bid' || v === 'ask') return v;
  throw new TypeError('side');
};
const source = (v: unknown): MarginOrderSource => {
  if (v === 'user' || v === 'system') return v;
  throw new TypeError('order source');
};
const bool = (v: unknown): boolean => {
  if (typeof v === 'boolean') return v;
  throw new TypeError('boolean');
};
/** Decimal text at `scale`, either sign; a JSON number is refused (Kalshi sends these as strings). */
const decimalAt =
  (scale: number, nonNegative: boolean) =>
  (v: unknown): number => {
    if (typeof v !== 'string' || v === '') throw new TypeError('decimal');
    const n = parseDecimal(v, scale);
    if (nonNegative && n < 0) throw new TypeError('negative');
    return n === 0 ? 0 : n;
  };
const dollars = decimalAt(PERP_PRICE_SCALE, true);
const signedDollars = decimalAt(PERP_PRICE_SCALE, false);
const count = decimalAt(QUANTITY_SCALE, true);
const position = decimalAt(QUANTITY_SCALE, false);
const subaccountNumber = (v: unknown): number => {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 4095) return v;
  throw new TypeError('subaccount');
};
const word = (v: unknown): string => {
  if (typeof v === 'string' && v.length > 0 && v.length <= MAX_WORD && /^[A-Za-z_]+$/.test(v)) return v;
  throw new TypeError('word');
};
const text = (v: unknown): string => {
  if (typeof v === 'string' && v.length > 0 && v.length <= 200) return v;
  throw new TypeError('text');
};
/** An optional ID: absent, null or empty is undefined, as the event readers read one; otherwise 1 to 200 characters. */
const optId = (m: Obj, key: string): string | undefined => {
  const v = m[key];
  return v === undefined || v === null || v === '' ? undefined : text(v);
};
/** An expiry: 0 or absent is none. */
const optExpiry = (m: Obj, key: string): number | undefined => {
  const v = m[key];
  return v === undefined || v === null || v === 0 ? undefined : ms(v);
};

export function readMarginFill(m: Obj): MarginFill {
  return compact({
    tradeId: reqStr(m, 'trade_id'),
    orderId: reqStr(m, 'order_id'),
    clientOrderId: optId(m, 'client_order_id'),
    ticker: reqStr(m, 'market_ticker'),
    isTaker: req(m, 'is_taker', bool),
    side: req(m, 'side', side),
    tsMs: req(m, 'ts_ms', ms),
    price: req(m, 'price', dollars),
    count: req(m, 'count', count),
    feeCost: req(m, 'fee_cost', signedDollars),
    postPosition: req(m, 'post_position', position),
    subaccount: opt(m, 'subaccount', subaccountNumber),
    subaccountType: opt(m, 'subaccount_type', word),
    orderSource: req(m, 'order_source', source),
  });
}

export function readMarginOrder(m: Obj): MarginOrderUpdate {
  return compact({
    orderId: reqStr(m, 'order_id'),
    clientOrderId: optId(m, 'client_order_id'),
    ticker: reqStr(m, 'ticker'),
    side: req(m, 'side', side),
    price: req(m, 'price', dollars),
    fillCount: req(m, 'fill_count', count),
    remainingCount: req(m, 'remaining_count', count),
    orderGroupId: optId(m, 'order_group_id'),
    expirationTsMs: optExpiry(m, 'expiration_ts_ms'),
    // Required by Kalshi's spec, but it may be null: absent or null reads as null.
    createdTsMs: opt(m, 'created_ts_ms', ms) ?? null,
    lastUpdatedTsMs: opt(m, 'last_updated_ts_ms', ms),
    lastUpdateReason: opt(m, 'last_update_reason', word),
    subaccount: opt(m, 'subaccount_number', subaccountNumber),
    subaccountType: opt(m, 'subaccount_type', word),
    orderSource: req(m, 'order_source', source),
  });
}

/** The margin feed's readers: its own fill and order, the event feed's group update. */
export const MARGIN_READERS: PrivateReaders<MarginFill, MarginOrderUpdate, PrivateGroupUpdate> = { fill: readMarginFill, order: readMarginOrder, group: readGroup };

/** One frame of the margin feed. */
export function parseMarginPrivateMessage(raw: string): MarginPrivateMessage {
  return parsePrivateFrame(raw, MARGIN_READERS);
}
