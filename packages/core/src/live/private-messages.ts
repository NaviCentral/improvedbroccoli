/**
 * Kalshi's private WebSocket messages (the account's own fills, order updates and order-group updates), read into improvedbroccoli's own
 * shapes. The shapes were checked against docs.kalshi.com on 2026-11-17.
 *
 * Everything from the socket is untrusted, as in messages.ts: a message that is not valid JSON, lacks a required field, or has a
 * field of the wrong type or a number that is not a plain decimal is reported as `bad` with a short fixed reason (never any of the
 * text), so it is counted and dropped and cannot crash the core. Kalshi's error text is never kept: an error carries its numeric
 * code only.
 *
 * Units (money.ts), parsed exactly from Kalshi's decimal strings and never through a float: prices in $0.0001, counts in
 * 0.01 contracts, money (a fill's fee, an order's fill costs and fees) in $0.000001, times in Unix milliseconds. Every number
 * must arrive as a string, as Kalshi sends them; a JSON number is bad. Only `postPosition` may be negative; every other price,
 * count and amount of money must be zero or more, and a price must be from $0 to $1.
 *
 * Optional fields: absent, null (and, for the two optional IDs, the empty string) mean "not sent". A field that is sent and
 * cannot be read makes the message bad, because a fill or an order dropped quietly is worse than one counted, with three exceptions
 * that cost nothing: the legacy `action` of a fill, its `purchased_side` (the outcome side already says it) and its `book_side`
 * (the outcome side and the price say what was bought) are left out when missing or unreadable. An order update's `book_side`
 * stays required.
 *
 * A `bad` message says which kind of message it was (`what`: fill, order or group) whenever Kalshi's `type` was one of the three,
 * so the caller can count a dropped fill apart from a dropped order update; for anything else (not JSON, no type, an unreadable
 * `subscribed` or `error`) `what` is left out.
 *
 * A type the parser does not use is `ignored`: it carries the type (cut to 40 characters) and the top-level `sid` when that is a
 * safe integer (left out otherwise), so the feed can see that an unknown type arrived on one of its subscriptions (a type Kalshi
 * renamed or added on `fill` or `user_orders`) and signal a possible miss.
 */
import { parseMoney, parsePrice, parseQuantity } from '../money';

export interface PrivateFill {
  tradeId: string;
  orderId: string;
  clientOrderId?: string;
  ticker: string;
  isTaker: boolean;
  outcomeSide: 'yes' | 'no';
  /** Left out when missing, null or unreadable. */
  bookSide?: 'bid' | 'ask';
  purchasedSide?: 'yes' | 'no';
  /** Kalshi's legacy `action` text (buy, sell, sell_partial, sell_to_close), left out when empty or unreadable. */
  action?: string;
  /** $0.0001 units. */
  yesPrice: number;
  /** 0.01-contract units. */
  count: number;
  /** $0.000001 units. */
  fee: number;
  /** 0.01-contract units, signed. */
  postPosition?: number;
  /** Unix milliseconds: `ts_ms`, or `ts` (seconds) times 1000 when `ts_ms` is not sent. */
  tsMs: number;
  subaccount?: number;
  exchangeIndex?: number;
}

export interface PrivateOrderUpdate {
  orderId: string;
  clientOrderId: string;
  ticker: string;
  status: 'resting' | 'canceled' | 'executed' | 'unknown';
  outcomeSide?: 'yes' | 'no';
  bookSide: 'bid' | 'ask';
  /** $0.0001 units. */
  yesPrice: number;
  /** 0.01-contract units. */
  fillCount: number;
  remainingCount: number;
  initialCount: number;
  /** $0.000001 units. */
  takerFillCost?: number;
  makerFillCost?: number;
  takerFees?: number;
  makerFees?: number;
  orderGroupId?: string;
  /** One of Kalshi's reasons as sent, or "other" for any other text. */
  lastUpdateReason?: string;
  createdTsMs?: number;
  lastUpdatedTsMs?: number;
  subaccount?: number;
}

export interface PrivateGroupUpdate {
  eventType: 'created' | 'triggered' | 'reset' | 'deleted' | 'limit_updated';
  orderGroupId: string;
  /** 0.01-contract units; sent with `created` and `limit_updated` only. */
  contractsLimit?: number;
  tsMs?: number;
}

/**
 * One frame of a private feed, with its three channels' messages read by the given readers (`parsePrivateFrame`): the event feed's
 * (`PrivateMessage`), or the margin feed's (margin-private-messages.ts). The control frames are the same on both.
 */
export type PrivateFrame<F, O, G> =
  | { kind: 'subscribed'; id?: number; channel: string; sid: number }
  | { kind: 'ok'; id?: number; sid?: number }
  | { kind: 'unsubscribed'; id?: number; sid?: number }
  | { kind: 'error'; id?: number; sid?: number; code: number }
  | { kind: 'fill'; sid: number; fill: F }
  | { kind: 'order'; sid: number; order: O }
  | { kind: 'group'; sid: number; seq: number; update: G }
  /** A type the parser does not use: its name (cut to 40 characters) and the top-level `sid` when that is a safe integer, so the feed can tell which subscription it arrived on. */
  | { kind: 'ignored'; type: string; sid?: number }
  | { kind: 'bad'; reason: string; what?: 'fill' | 'order' | 'group' };

/** The event feed's frames. */
export type PrivateMessage = PrivateFrame<PrivateFill, PrivateOrderUpdate, PrivateGroupUpdate>;

/** How a feed reads its three channels' messages: each throws (`MissingField`, or any error) on a message it can't read. */
export interface PrivateReaders<F, O, G> {
  fill(m: Obj): F;
  order(m: Obj): O;
  group(m: Obj): G;
}

/** Kalshi's `last_update_reason` values; anything else is read as "other". */
export const UPDATE_REASONS: readonly string[] = [
  'Decrease',
  'Amend',
  'MarginCancel',
  'SelfTradeCancel',
  'ExpiryCancel',
  'CloseCancel',
  'HaltCancel',
  'Trade',
  'PostOnlyCrossCancel',
  'ReduceOnlyCancel',
  'SettlementBoundsCancel',
];

const GROUP_EVENTS = ['created', 'triggered', 'reset', 'deleted', 'limit_updated'] as const;
const ORDER_STATUSES = ['resting', 'canceled', 'executed', 'unknown'] as const;

/** The longest string kept. */
const MAX_STRING = 200;
/** The dearest a price can be: $1.00, in $0.0001 units. */
const MAX_PRICE = 10_000;
/** The highest subaccount number Kalshi allows. */
const MAX_SUBACCOUNT = 63;
/** `ts` is in seconds, so a positive safe integer below 1e11 (year 5138); a millisecond time is not one. */
const MAX_SECONDS = 1e11;

/** A required field is absent. Any other error thrown while reading is an unreadable value. */
export class MissingField extends Error {}

export type Obj = Record<string, unknown>;

const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const absent = (v: unknown): boolean => v === undefined || v === null;
const safeInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);

/** A required string of 1 to 200 characters. */
export function reqStr(o: Obj, key: string): string {
  const v = o[key];
  if (absent(v) || v === '') throw new MissingField();
  if (typeof v !== 'string' || v.length > MAX_STRING) throw new TypeError('string');
  return v;
}

/** An optional ID: absent, null or "" is undefined; otherwise a string of 1 to 200 characters. */
function optId(o: Obj, key: string): string | undefined {
  const v = o[key];
  if (absent(v) || v === '') return undefined;
  if (typeof v !== 'string' || v.length > MAX_STRING) throw new TypeError('string');
  return v;
}

function reqBool(o: Obj, key: string): boolean {
  const v = o[key];
  if (absent(v)) throw new MissingField();
  if (typeof v !== 'boolean') throw new TypeError('boolean');
  return v;
}

function side(v: unknown): 'yes' | 'no' {
  if (v === 'yes' || v === 'no') return v;
  throw new TypeError('side');
}

function bookSide(o: Obj): 'bid' | 'ask' {
  const v = o.book_side;
  if (absent(v)) throw new MissingField();
  if (v === 'bid' || v === 'ask') return v;
  throw new TypeError('book side');
}

/** A decimal string read exactly at `parse`'s scale. A JSON number is refused. The sign is the parser's; `signed` allows a negative. */
function decimal(v: unknown, parse: (text: string) => number, signed = false): number {
  if (typeof v !== 'string') throw new TypeError('decimal');
  const n = parse(v);
  if (!signed && n < 0) throw new RangeError('negative');
  return n;
}

const priceOf = (v: unknown): number => {
  const p = decimal(v, parsePrice);
  if (p > MAX_PRICE) throw new RangeError('price out of range');
  return p;
};

export function req<T>(o: Obj, key: string, read: (v: unknown) => T): T {
  const v = o[key];
  if (absent(v)) throw new MissingField();
  return read(v);
}

export function opt<T>(o: Obj, key: string, read: (v: unknown) => T): T | undefined {
  const v = o[key];
  return absent(v) ? undefined : read(v);
}

const qty = (v: unknown): number => decimal(v, parseQuantity);
const signedQty = (v: unknown): number => decimal(v, parseQuantity, true);
const money = (v: unknown): number => decimal(v, parseMoney);

/** A time in Unix milliseconds: a positive safe integer. */
export const ms = (v: unknown): number => {
  const n = safeInt(v);
  if (n === undefined || n <= 0) throw new TypeError('time');
  return n;
};

/** A subaccount number from 0 to 63. */
const subaccountOf = (v: unknown): number => {
  const n = safeInt(v);
  if (n === undefined || n < 0 || n > MAX_SUBACCOUNT) throw new RangeError('subaccount');
  return n;
};

const indexOf = (v: unknown): number => {
  const n = safeInt(v);
  if (n === undefined || n < 0) throw new RangeError('index');
  return n;
};

/** Drops the keys whose value is undefined, so an optional field is absent rather than set to undefined. */
export function compact<T extends object>(o: T): T {
  for (const k of Object.keys(o)) if ((o as Obj)[k] === undefined) delete (o as Obj)[k];
  return o;
}

function readFill(m: Obj): PrivateFill {
  // `outcome_side` is the current field; the older `side` stands in only when it is not sent.
  const outcomeSide = absent(m.outcome_side) ? req(m, 'side', side) : side(m.outcome_side);
  // `ts_ms` is the current time; the deprecated `ts` (seconds) stands in only when it is not sent.
  const tsMs = absent(m.ts_ms)
    ? req(m, 'ts', (v) => {
        const s = safeInt(v);
        if (s === undefined || s <= 0 || s >= MAX_SECONDS) throw new TypeError('seconds');
        return s * 1000;
      })
    : ms(m.ts_ms);
  return compact({
    tradeId: reqStr(m, 'trade_id'),
    orderId: reqStr(m, 'order_id'),
    clientOrderId: optId(m, 'client_order_id'),
    ticker: reqStr(m, 'market_ticker'),
    isTaker: reqBool(m, 'is_taker'),
    outcomeSide,
    bookSide: leniently(() => bookSide(m)),
    purchasedSide: leniently(() => opt(m, 'purchased_side', side)),
    action: leniently(() => {
      const v = m.action;
      return typeof v === 'string' && v.length > 0 && v.length <= MAX_STRING ? v : undefined;
    }),
    yesPrice: req(m, 'yes_price_dollars', priceOf),
    count: req(m, 'count_fp', qty),
    fee: req(m, 'fee_cost', money),
    postPosition: opt(m, 'post_position_fp', signedQty),
    tsMs,
    subaccount: opt(m, 'subaccount', subaccountOf),
    exchangeIndex: opt(m, 'exchange_index', indexOf),
  });
}

/** A field whose being unreadable costs nothing: it is left out. */
function leniently<T>(read: () => T | undefined): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function readOrder(m: Obj): PrivateOrderUpdate {
  const status = req(m, 'status', (v) => {
    if (typeof v !== 'string') throw new TypeError('status');
    return (ORDER_STATUSES as readonly string[]).includes(v) ? (v as PrivateOrderUpdate['status']) : 'unknown';
  });
  const reason = m.last_update_reason;
  return compact({
    orderId: reqStr(m, 'order_id'),
    clientOrderId: optId(m, 'client_order_id') ?? '',
    ticker: reqStr(m, 'ticker'),
    status,
    outcomeSide: opt(m, 'outcome_side', side),
    bookSide: bookSide(m),
    yesPrice: req(m, 'yes_price_dollars', priceOf),
    fillCount: req(m, 'fill_count_fp', qty),
    remainingCount: req(m, 'remaining_count_fp', qty),
    initialCount: req(m, 'initial_count_fp', qty),
    takerFillCost: opt(m, 'taker_fill_cost_dollars', money),
    makerFillCost: opt(m, 'maker_fill_cost_dollars', money),
    takerFees: opt(m, 'taker_fees_dollars', money),
    makerFees: opt(m, 'maker_fees_dollars', money),
    orderGroupId: optId(m, 'order_group_id'),
    lastUpdateReason: absent(reason) ? undefined : typeof reason === 'string' && UPDATE_REASONS.includes(reason) ? reason : 'other',
    createdTsMs: opt(m, 'created_ts_ms', ms),
    lastUpdatedTsMs: opt(m, 'last_updated_ts_ms', ms),
    subaccount: opt(m, 'subaccount_number', subaccountOf),
  });
}

export function readGroup(m: Obj): PrivateGroupUpdate {
  const eventType = req(m, 'event_type', (v) => {
    if (typeof v === 'string' && (GROUP_EVENTS as readonly string[]).includes(v)) return v as PrivateGroupUpdate['eventType'];
    throw new TypeError('event type');
  });
  return compact({
    eventType,
    orderGroupId: reqStr(m, 'order_group_id'),
    contractsLimit: opt(m, 'contracts_limit_fp', qty),
    tsMs: opt(m, 'ts_ms', ms),
  });
}

/** A bad message; `what` is left out (not set to undefined) when the type was not one of the three. */
const bad = <F, O, G>(reason: string, what?: 'fill' | 'order' | 'group'): PrivateFrame<F, O, G> => (what === undefined ? { kind: 'bad', reason } : { kind: 'bad', reason, what });

/** The event feed's readers. */
export const EVENT_READERS: PrivateReaders<PrivateFill, PrivateOrderUpdate, PrivateGroupUpdate> = { fill: readFill, order: readOrder, group: readGroup };

/** One frame of the event feed. */
export function parsePrivateMessage(text: string): PrivateMessage {
  return parsePrivateFrame(text, EVENT_READERS);
}

/** One frame, its three channels' messages read by `readers`. */
export function parsePrivateFrame<F, O, G>(text: string, readers: PrivateReaders<F, O, G>): PrivateFrame<F, O, G> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return bad('not JSON');
  }
  if (!isObject(data) || typeof data.type !== 'string') return bad('no type');
  const type = data.type;
  const what = type === 'fill' ? 'fill' : type === 'user_order' ? 'order' : type === 'order_group_updates' ? 'group' : undefined;
  const msg = isObject(data.msg) ? data.msg : undefined;
  const id = safeInt(data.id);
  const sid = safeInt(data.sid);

  try {
    switch (type) {
      case 'subscribed': {
        const channel = typeof msg?.channel === 'string' && msg.channel.length > 0 && msg.channel.length <= MAX_STRING ? msg.channel : undefined;
        const s = safeInt(msg?.sid);
        if (channel === undefined || s === undefined) return bad('subscribed: fields');
        return compact({ kind: 'subscribed' as const, id, channel, sid: s });
      }
      case 'ok':
        return compact({ kind: 'ok' as const, id, sid });
      case 'unsubscribed':
        return compact({ kind: 'unsubscribed' as const, id, sid });
      case 'error': {
        const code = safeInt(msg?.code);
        if (code === undefined) return bad('error: code'); // the error text is never read
        return compact({ kind: 'error' as const, id, sid, code });
      }
      case 'fill':
        if (sid === undefined || msg === undefined) return bad('fill: fields', what);
        return { kind: 'fill', sid, fill: readers.fill(msg) };
      case 'user_order':
        if (sid === undefined || msg === undefined) return bad('order: fields', what);
        return { kind: 'order', sid, order: readers.order(msg) };
      case 'order_group_updates': {
        const seq = safeInt(data.seq);
        if (sid === undefined || seq === undefined || seq < 1 || msg === undefined) return bad('group: fields', what);
        return { kind: 'group', sid, seq, update: readers.group(msg) };
      }
      default:
        return compact({ kind: 'ignored' as const, type: type.slice(0, 40), sid });
    }
  } catch (e) {
    // Only the three message types read fields that can throw. The reason names the kind, never a piece of the text.
    return bad(`${what}: ${e instanceof MissingField ? 'missing field' : 'unreadable value'}`, what);
  }
}

