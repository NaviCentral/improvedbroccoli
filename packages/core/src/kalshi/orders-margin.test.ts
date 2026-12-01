import { describe, expect, it, vi } from 'vitest';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import {
  createMarginOrderClient,
  marginCountText,
  marginPriceText,
  MAX_MARGIN_COUNT,
  MAX_MARGIN_PRICE,
  parseMarginOrder,
  type MarginAmendRequest,
  type MarginOrderRequest,
} from './orders-margin';
import type { PriorityWriter, WritePriority } from './priority-writer';
import { Priority, TokenBucket } from './rate-limiter';

const KEY_ID = 'KEYID-SECRET-0001';
const READ_KEY_ID = 'READKEYID-SECRET-0002';
const SIG = 'SIGNATURE-SECRET-VALUE';
const NOW = 1_700_000_000_000;
const PROD = KALSHI_BASE_URLS.production;
const BASE_PATH = '/trade-api/v2';
const CID = 'cid-SECRET-1';
const CID2 = 'cid-SECRET-2';

type Reply = { status: number; body?: unknown; raw?: string; textFails?: boolean } | 'timeout' | 'network' | 'redirect' | 'text-fails' | 'text-fails-201';
type Seen = { path: string; method: string; headers: Record<string, string>; body: unknown; rawBody: string | undefined; redirect: string; signal: boolean };

const ok = (body: unknown, status = 200): Reply => ({ status, body });
const ERR = (code: string, status: number, details: unknown = 'SECRET-DETAILS', message = 'SECRET-MESSAGE'): Reply => ({ status, body: { error: { code, message, details } } });

const REQUEST: MarginOrderRequest = {
  ticker: 'KXBTCPERP',
  side: 'bid',
  price: 5_964_300,
  count: 100,
  timeInForce: 'good_till_canceled',
  postOnly: true,
  reduceOnly: false,
  selfTradePrevention: 'taker_at_cross',
  cancelOrderOnPause: true,
  clientOrderId: CID,
};
const CREATED = { order_id: 'mo-1', client_order_id: CID, fill_count: '0.00', remaining_count: '1.00', average_fill_price: '5.964300', average_fee_paid: '-0.000050' };
const ORDER = {
  order_id: 'mo-1',
  user_id: 'u-SECRET',
  client_order_id: CID,
  ticker: 'KXBTCPERP',
  side: 'bid',
  price: '5.9643',
  fill_count: '0.50',
  remaining_count: '1.50',
  last_update_reason: '',
  expiration_time: null,
  created_time: '2026-11-30T15:00:00Z',
  last_update_time: '2026-11-30T15:00:01Z',
  self_trade_prevention_type: 'taker_at_cross',
  cancel_order_on_pause: true,
  order_group_id: null,
  order_source: 'user',
  order_reason: '',
};
const AMEND: MarginAmendRequest = { orderId: 'mo-1', ticker: 'KXBTCPERP', side: 'bid', price: 5_960_000, filledCount: 50, remainingCount: 150, clientOrderId: CID, updatedClientOrderId: CID2, subaccount: 64 };

interface Setup {
  environment?: 'production';
  synthetic?: boolean;
  baseUrl?: string;
  trading?: boolean;
  read?: boolean;
  /** Runs inside the writer, after the queue wait and before the task. */
  onQueued?: () => void;
  /** Runs at each wait between attempts. */
  onSleep?: () => void;
  writerRejects?: boolean;
  signerThrows?: boolean;
  ordersAllowed?: () => boolean;
}

function setup(replies: Reply[], s: Setup = {}) {
  const seen: Seen[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const signed: string[] = [];
  const runs: { priority: WritePriority; cost: number }[] = [];
  let throttledCount = 0;
  let succeededCount = 0;
  const state = { trading: s.trading !== false, read: s.read !== false };
  const signer = {
    kind: 'ed25519' as const,
    sign: (message: string): string => {
      if (s.signerThrows) throw new Error('no signature');
      signed.push(message);
      return SIG;
    },
  };
  const writer: PriorityWriter = {
    run: async (priority, cost, task) => {
      if (s.writerRejects) throw new Error('the writer is stopped');
      runs.push({ priority, cost });
      s.onQueued?.();
      return task();
    },
    throttled: () => void (throttledCount += 1),
    succeeded: () => void (succeededCount += 1),
    capacity: () => 100,
    stop: () => undefined,
  };
  const readLimiter = new TokenBucket({ tokensPerSecond: 1000 });
  const acquire = vi.spyOn(readLimiter, 'acquire');
  const throttledRead = vi.spyOn(readLimiter, 'throttled');
  const client = createMarginOrderClient({
    environment: s.environment ?? 'production',
    synthetic: s.synthetic ?? false,
    baseUrl: s.baseUrl ?? PROD,
    tradingKey: () => (state.trading ? { signer, keyId: KEY_ID } : undefined),
    readKey: () => (state.read ? { signer, keyId: READ_KEY_ID } : undefined),
    ...(s.ordersAllowed === undefined ? {} : { ordersAllowed: s.ordersAllowed }),
    writer,
    readLimiter,
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
      s.onSleep?.();
    },
    log: (line) => void logs.push(line),
    fetch: async (url, init) => {
      const u = new URL(url);
      let body: unknown;
      try {
        body = init.body === undefined ? undefined : JSON.parse(init.body);
      } catch {
        body = 'unparsed';
      }
      seen.push({ path: u.pathname + u.search, method: init.method, headers: init.headers, body, rawBody: init.body, redirect: init.redirect, signal: init.signal instanceof AbortSignal });
      const r = replies.shift() ?? { status: 500, body: {} };
      if (r === 'timeout') throw new DOMException('timed out', 'TimeoutError');
      if (r === 'network') throw new TypeError('fetch failed');
      if (r === 'redirect') throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') });
      if (r === 'text-fails-201') return { status: 201, text: async () => Promise.reject(new Error('reset')) };
      if (r === 'text-fails') return { status: 200, text: async () => Promise.reject(new Error('reset')) };
      if (r.textFails) return { status: r.status, text: async () => Promise.reject(new Error('reset')) };
      return { status: r.status, text: async () => r.raw ?? JSON.stringify(r.body ?? {}) };
    },
  });
  return { client, seen, logs, sleeps, signed, runs, acquire, throttledRead, throttled: () => throttledCount, succeeded: () => succeededCount, state };
}

/** No log line carries a key, a signature, an ID, a price, Kalshi's message or details. */
function expectCleanLogs(logs: string[]): void {
  for (const line of logs) {
    expect(line.startsWith('perps order ')).toBe(true);
    for (const secret of ['SECRET', 'mo-1', 'mo-2', '5.96', 'u-']) expect(line).not.toContain(secret);
  }
}

describe('the address', () => {
  it("takes Kalshi's production address and a fake on this PC", () => {
    expect(() => setup([], { baseUrl: PROD })).not.toThrow();
    expect(() => setup([], { baseUrl: `${PROD}/` })).not.toThrow();
    expect(() => setup([], { baseUrl: 'http://127.0.0.1:5555/trade-api/v2' })).not.toThrow();
  });
  it('throws for a demo address, a look-alike host, plain http to Kalshi, an unreadable address, a query, or another environment', () => {
    expect(() => setup([], { baseUrl: 'https://external-api.demo.kalshi.co/trade-api/v2' })).toThrow(/can't use a demo address/);
    expect(() => setup([], { baseUrl: 'https://external-api.kalshi.com.evil.example/trade-api/v2' })).toThrow(/takes only/);
    expect(() => setup([], { baseUrl: 'http://external-api.kalshi.com/trade-api/v2' })).toThrow(/takes only/);
    expect(() => setup([], { baseUrl: 'not a url' })).toThrow(/cannot read/);
    expect(() => setup([], { baseUrl: `${PROD}?x=1` })).toThrow(/takes only/);
    expect(() => setup([], { environment: 'demo' as never })).toThrow(/needs its environment/);
  });
});

describe('the texts Kalshi is sent', () => {
  it('a price as dollars with 4 decimals, a count with 2', () => {
    expect([marginPriceText(5_964_300), marginPriceText(100), marginPriceText(97_123_400_000), marginPriceText(1_000_000)]).toEqual(['5.9643', '0.0001', '97123.4000', '1.0000']);
    expect([marginCountText(1), marginCountText(150), marginCountText(2500), marginCountText(0)]).toEqual(['0.01', '1.50', '25.00', '0.00']);
  });
});

describe('create: the request', () => {
  it('POSTs the margin orders path with the exact body, signed for that path with the trading key, through the writer at order priority and cost 10', async () => {
    const t = setup([ok(CREATED, 201)]);
    await t.client.create({ ...REQUEST, orderGroupId: 'grp-1', subaccount: 64 });
    expect(t.seen).toHaveLength(1);
    const s = t.seen[0]!;
    expect([s.method, s.path]).toEqual(['POST', `${BASE_PATH}/margin/orders`]);
    expect(s.body).toEqual({
      ticker: 'KXBTCPERP',
      client_order_id: CID,
      side: 'bid',
      count: '1.00',
      price: '5.9643',
      time_in_force: 'good_till_canceled',
      self_trade_prevention_type: 'taker_at_cross',
      post_only: true,
      reduce_only: false,
      cancel_order_on_pause: true,
      order_group_id: 'grp-1',
      subaccount: 64,
    });
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(s.headers['KALSHI-ACCESS-SIGNATURE']).toBe(SIG);
    expect(t.signed).toEqual([`${NOW}POST${BASE_PATH}/margin/orders`]);
    expect(s.headers['Content-Type']).toBe('application/json');
    expect([s.redirect, s.signal]).toEqual(['error', true]);
    expect(t.runs).toEqual([{ priority: 'order', cost: 10 }]);
  });
  it('names the account only when given one (0 included), and no group when none', async () => {
    const t = setup([ok(CREATED, 201), ok(CREATED, 201)]);
    await t.client.create(REQUEST);
    await t.client.create({ ...REQUEST, subaccount: 0 });
    expect('subaccount' in (t.seen[0]!.body as object)).toBe(false);
    expect('order_group_id' in (t.seen[0]!.body as object)).toBe(false);
    expect((t.seen[1]!.body as { subaccount: number }).subaccount).toBe(0);
  });
  it('sends reduce_only with immediate_or_cancel and fill_or_kill, and maker self-trade prevention', async () => {
    const t = setup([ok(CREATED, 201), ok(CREATED, 201)]);
    await t.client.create({ ...REQUEST, timeInForce: 'immediate_or_cancel', reduceOnly: true, postOnly: false, selfTradePrevention: 'maker' });
    await t.client.create({ ...REQUEST, timeInForce: 'fill_or_kill', reduceOnly: true, postOnly: false });
    expect(t.seen[0]!.body).toMatchObject({ time_in_force: 'immediate_or_cancel', reduce_only: true, post_only: false, self_trade_prevention_type: 'maker' });
    expect(t.seen[1]!.body).toMatchObject({ time_in_force: 'fill_or_kill', reduce_only: true });
  });
  it('reads the request once: a caller changing its object while the create waits changes nothing sent', async () => {
    const r = { ...REQUEST };
    const t = setup([ok(CREATED, 201)], { onQueued: () => Object.assign(r, { ticker: 'KXETHPERP', price: 100, count: 9999, side: 'ask' }) });
    await t.client.create(r);
    expect(t.seen[0]!.body).toMatchObject({ ticker: 'KXBTCPERP', price: '5.9643', count: '1.00', side: 'bid' });
  });
  it("refuses locally, with nothing queued or sent, a request that fails its own checks", async () => {
    const bad: Partial<Record<keyof MarginOrderRequest, unknown>>[] = [
      { price: 5_964_350 }, // not a whole $0.0001
      { price: 0 },
      { price: -100 },
      { price: MAX_MARGIN_PRICE + 100 },
      { price: '5.9643' },
      { count: 0 },
      { count: MAX_MARGIN_COUNT + 1 },
      { count: 1.5 },
      { reduceOnly: true }, // with good_till_canceled
      { clientOrderId: '' },
      { clientOrderId: 'x'.repeat(65) },
      { clientOrderId: 'bad id' },
      { ticker: '' },
      { ticker: 'KX BTC' },
      { side: 'yes' },
      { timeInForce: 'day' },
      { selfTradePrevention: 'none' },
      { postOnly: 'yes' },
      { cancelOrderOnPause: undefined },
      { orderGroupId: '' },
      { orderGroupId: 'g/1' },
      { subaccount: 4096 },
      { subaccount: -1 },
      { subaccount: 1.5 },
    ];
    for (const b of bad) {
      const t = setup([ok(CREATED, 201)]);
      expect(await t.client.create({ ...REQUEST, ...b } as MarginOrderRequest)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
      expect([t.seen.length, t.runs.length]).toEqual([0, 0]);
    }
    const t = setup([]);
    expect(await t.client.create(null as never)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
  });
});

describe('create: before anything is sent', () => {
  it('a synthetic client sends nothing', async () => {
    const t = setup([ok(CREATED, 201)], { synthetic: true });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'synthetic' });
    expect([t.seen.length, t.runs.length]).toEqual([0, 0]);
  });
  it('no trading key, or one that may not place orders (false, a throw, anything but true), is no-trading-key before the writer', async () => {
    for (const s of [{ trading: false }, { ordersAllowed: () => false }, { ordersAllowed: () => { throw new Error('x'); } }, { ordersAllowed: () => 'true' as never }] as Setup[]) {
      const t = setup([ok(CREATED, 201)], s);
      expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
      expect([t.seen.length, t.runs.length]).toEqual([0, 0]);
    }
  });
  it('takes the key again right before signing: removed, or no longer allowed to place orders, while the create waited, is no-trading-key and no request', async () => {
    const gone = setup([ok(CREATED, 201)], { onQueued: () => void (gone.state.trading = false) });
    expect(await gone.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(gone.seen).toHaveLength(0);
    let allowed = true;
    const narrowed = setup([ok(CREATED, 201)], { ordersAllowed: () => allowed, onQueued: () => void (allowed = false) });
    expect(await narrowed.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(narrowed.seen).toHaveLength(0);
  });
  it('a writer that refuses the run, or a signer that throws, is not-sent', async () => {
    const stopped = setup([ok(CREATED, 201)], { writerRejects: true });
    expect(await stopped.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    const unsigned = setup([ok(CREATED, 201)], { signerThrows: true });
    expect(await unsigned.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(unsigned.seen).toHaveLength(0);
  });
  it('asks mayStillSend inside the writer, after the wait: anything but true (a throw included) withdraws it, with no request', async () => {
    const order: string[] = [];
    const t = setup([ok(CREATED, 201), ok(CREATED, 201)], { onQueued: () => void order.push('queued') });
    expect(await t.client.create(REQUEST, { mayStillSend: () => (order.push('asked'), false) })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(order).toEqual(['queued', 'asked']);
    for (const mayStillSend of [() => { throw new Error('x'); }, () => 1 as never]) {
      expect(await t.client.create(REQUEST, { mayStillSend })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    }
    expect(t.seen).toHaveLength(0);
    expect(await t.client.create(REQUEST, { mayStillSend: () => true })).toMatchObject({ kind: 'placed' });
  });
});

describe('create: the outcome', () => {
  it('a 201 is placed, with what filled and what rests, the averages read leniently (a rebate below 0)', async () => {
    const t = setup([ok(CREATED, 201), ok({ order_id: 'mo-2', fill_count: '1.00', remaining_count: '0.00', average_fill_price: 'n/a' }, 201)]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'placed', orderId: 'mo-1', clientOrderId: CID, fillCount: 0, remainingCount: 100, averageFillPrice: 5_964_300, averageFee: -50 });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'placed', orderId: 'mo-2', fillCount: 100, remainingCount: 0 });
    expect([t.succeeded(), t.throttled()]).toEqual([2, 0]);
  });
  it('a 400, 401, 403, 404, 409 or 429 is refused with its code, lower-cased; a code Kalshi does not name is other', async () => {
    const cases: [Reply, number, string][] = [
      [ERR('insufficient_balance', 400), 400, 'insufficient_balance'],
      [ERR('NOTIONAL_RISK_LIMIT_EXCEEDED', 400), 400, 'notional_risk_limit_exceeded'],
      [ERR('TRADING_BLOCKED', 409), 409, 'trading_blocked'],
      [{ status: 409, raw: '' }, 409, 'other'], // an empty body was read: it goes by its status
      [ERR('fill_or_kill_insufficient_resting_volume', 409), 409, 'fill_or_kill_insufficient_resting_volume'],
      [ERR('market_version_mismatch', 409), 409, 'market_version_mismatch'],
      [ERR('stock_perps_insider_blocked', 403), 403, 'stock_perps_insider_blocked'],
      [ERR('invalid_order', 401), 401, 'unauthorized'],
      [ERR('invalid_order', 429), 429, 'too_many_requests'],
      [{ status: 404, raw: '' }, 404, 'not_found'],
      [ERR('mystery_code', 400), 400, 'other'],
      [ERR('bad code; with text', 400), 400, 'other'],
    ];
    for (const [reply, status, code] of cases) {
      const t = setup([reply]);
      expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status, code });
      expect([t.seen.length, t.sleeps.length]).toEqual([1, 0]);
      expectCleanLogs(t.logs);
    }
  });
  it("tells a post-only cross from another invalid_order, in Kalshi's details or message", async () => {
    const t = setup([ERR('invalid_order', 400, 'post only cross'), ERR('invalid_order', 400, { reason: 'post_only_cross' }), ERR('invalid_order', 400, '', 'Post-Only Cross'), ERR('invalid_order', 400)]);
    for (const code of ['post_only_cross', 'post_only_cross', 'post_only_cross', 'invalid_order']) expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code });
  });
  it('is never retried: anything else, or a refusal whose code says the outcome is unknown, is unknown after one request', async () => {
    const replies: Reply[] = [
      { status: 408, raw: '' },
      { status: 500 },
      { status: 503 },
      ERR('internal_server_error', 400),
      ERR('context_canceled', 409),
      ERR('deadline_exceeded', 429),
      ERR('service_unavailable', 404),
      ERR('order_already_exists', 409), // an order holds the ID, and it may be this one
      { status: 400, textFails: true }, // a body that failed mid-read hides its code
      { status: 409, textFails: true },
      'timeout',
      'network',
      'redirect',
      ok(CREATED, 200),
      ok(CREATED, 202),
      'text-fails-201',
      { status: 201, raw: 'not json' },
      ok({ ...CREATED, order_id: '' }, 201),
      ok({ ...CREATED, order_id: 'a/b' }, 201),
      ok({ ...CREATED, fill_count: 0 }, 201),
      ok({ ...CREATED, remaining_count: '-1.00' }, 201),
      ok({ ...CREATED, remaining_count: undefined }, 201),
      ok({ ...CREATED, client_order_id: CID2 }, 201), // about another order
      ok({ ...CREATED, fill_count: '0.50', remaining_count: '0.60' }, 201), // more than the 1.00 sent
    ];
    for (const reply of replies) {
      const t = setup([reply, ok(CREATED, 201)]);
      expect(await t.client.create(REQUEST)).toEqual({ kind: 'unknown' });
      expect([t.seen.length, t.sleeps.length]).toEqual([1, 0]);
      expectCleanLogs(t.logs);
    }
  });
  it('tells the writer: a 429 slows it, a 201 speeds it up, a refusal does neither', async () => {
    const t = setup([{ status: 429 }, ERR('invalid_price', 400)]);
    await t.client.create(REQUEST);
    await t.client.create(REQUEST);
    expect([t.throttled(), t.succeeded()]).toEqual([1, 0]);
  });
});

describe('amend', () => {
  it('POSTs the amend path with the account in the query, signed without it, and count as what filled plus what should rest', async () => {
    const t = setup([ok({ order_id: 'mo-1', fill_count: '0.30', remaining_count: '1.20' })]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'amended', orderId: 'mo-1', filledByAmend: 30, remainingCount: 120 });
    const s = t.seen[0]!;
    expect([s.method, s.path]).toEqual(['POST', `${BASE_PATH}/margin/orders/mo-1/amend?subaccount=64`]);
    expect(s.body).toEqual({ ticker: 'KXBTCPERP', side: 'bid', price: '5.9600', count: '2.00', client_order_id: CID, updated_client_order_id: CID2 });
    expect(t.signed).toEqual([`${NOW}POST${BASE_PATH}/margin/orders/mo-1/amend`]);
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(t.runs).toEqual([{ priority: 'order', cost: 10 }]);
  });
  it('leaves out the account and the client order IDs when not given', async () => {
    const t = setup([ok({ order_id: 'mo-1' })]);
    const { clientOrderId: _a, updatedClientOrderId: _b, subaccount: _c, ...plain } = AMEND;
    expect(await t.client.amend(plain)).toEqual({ kind: 'amended', orderId: 'mo-1' });
    expect(t.seen[0]!.path).toBe(`${BASE_PATH}/margin/orders/mo-1/amend`);
    expect(t.seen[0]!.body).toEqual({ ticker: 'KXBTCPERP', side: 'bid', price: '5.9600', count: '2.00' });
  });
  it('reads an absent or null count as unknown, never 0', async () => {
    const t = setup([ok({ order_id: 'mo-1', fill_count: null, remaining_count: '1.50' })]);
    const out = await t.client.amend(AMEND);
    expect(out).toEqual({ kind: 'amended', orderId: 'mo-1', remainingCount: 150 });
  });
  it('is unknown, after one request, for an answer about another order, a count it cannot read, counts above what was asked to rest, a 201, or no answer', async () => {
    const replies: Reply[] = [
      ok({ order_id: 'mo-2' }),
      ok({}),
      { status: 200, raw: 'x' },
      ok({ order_id: 'mo-1', remaining_count: '3.00' }),
      // Above the 1.50 asked to rest, though within the order's total of 2.00: alone, and with what the amend filled.
      ok({ order_id: 'mo-1', remaining_count: '1.60' }),
      ok({ order_id: 'mo-1', fill_count: '1.60' }),
      ok({ order_id: 'mo-1', fill_count: '0.50', remaining_count: '1.50' }),
      ok({ order_id: 'mo-1', fill_count: 1 }),
      ok({ order_id: 'mo-1' }, 201),
      { status: 500 },
      ERR('context_canceled', 400),
      'timeout',
    ];
    for (const reply of replies) {
      const t = setup([reply, ok({ order_id: 'mo-1' })]);
      expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
      expect(t.seen).toHaveLength(1);
      expectCleanLogs(t.logs);
    }
  });
  it('is refused like a create, and refused locally like one: synthetic, no key, a key that may not place orders', async () => {
    const t = setup([ERR('invalid_amend_quantity_for_order', 400), ERR('AMEND_ORDER_NO_OP', 400), ERR('ID_parse_error_order', 400), ERR('order_already_exists', 409), { status: 400, textFails: true }]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'refused', status: 400, code: 'invalid_amend_quantity_for_order' });
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'refused', status: 400, code: 'amend_order_no_op' });
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'refused', status: 400, code: 'invalid_parameters' });
    // On an amend it is the new client order ID that is in use: the amend did nothing.
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'refused', status: 409, code: 'order_already_exists' });
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
    for (const [s, code] of [[{ synthetic: true }, 'synthetic'], [{ trading: false }, 'no-trading-key'], [{ ordersAllowed: () => false }, 'no-trading-key']] as [Setup, string][]) {
      const u = setup([ok({ order_id: 'mo-1' })], s);
      expect(await u.client.amend(AMEND)).toEqual({ kind: 'refused', status: 0, code });
      expect(u.runs).toHaveLength(0);
    }
    const w = setup([ok({ order_id: 'mo-1' })]);
    expect(await w.client.amend(AMEND, { mayStillSend: () => false })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
  });
  it("refuses a request that fails its own checks, with nothing sent", async () => {
    const bad: Partial<Record<keyof MarginAmendRequest, unknown>>[] = [
      { remainingCount: 0 },
      { filledCount: -1 },
      { filledCount: MAX_MARGIN_COUNT, remainingCount: 1 },
      { price: 5_960_050 },
      { orderId: 'a/b' },
      { orderId: '' },
      { side: 'yes' },
      { updatedClientOrderId: 'bad id' },
      { subaccount: 4096 },
    ];
    for (const b of bad) {
      const t = setup([ok({ order_id: 'mo-1' })]);
      expect(await t.client.amend({ ...AMEND, ...b } as MarginAmendRequest)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
      expect(t.runs).toHaveLength(0);
    }
  });
});

describe('decrease', () => {
  it('POSTs reduce_to only, never reduce_by, at cancel priority and cost 1, the account in the query when given', async () => {
    const t = setup([ok({ order_id: 'mo-1', client_order_id: CID, remaining_count: '0.50' }), ok({ order_id: 'mo-1', remaining_count: '0.00' })]);
    expect(await t.client.decrease('mo-1', 50)).toEqual({ kind: 'decreased', remainingCount: 50 });
    expect(await t.client.decrease('mo-1', 0, { subaccount: 64, priority: 'kill' })).toEqual({ kind: 'decreased', remainingCount: 0 });
    expect(t.seen.map((s) => [s.method, s.path, s.body])).toEqual([
      ['POST', `${BASE_PATH}/margin/orders/mo-1/decrease`, { reduce_to: '0.50' }],
      ['POST', `${BASE_PATH}/margin/orders/mo-1/decrease?subaccount=64`, { reduce_to: '0.00' }],
    ]);
    expect(t.runs).toEqual([{ priority: 'cancel', cost: 1 }, { priority: 'kill', cost: 1 }]);
    expect(t.signed[1]).toBe(`${NOW}POST${BASE_PATH}/margin/orders/mo-1/decrease`);
  });
  it('is retried as a cancel is, and goes with a key that may not place orders', async () => {
    const t = setup([{ status: 503 }, ok({ order_id: 'mo-1', remaining_count: '0.50' })], { ordersAllowed: () => false });
    expect(await t.client.decrease('mo-1', 50)).toEqual({ kind: 'decreased', remainingCount: 50 });
    expect(t.sleeps).toEqual([500]);
  });
  it('an answer about another order, one it cannot read, or a 2xx that is not a 200, is unknown', async () => {
    const t = setup([ok({ order_id: 'mo-2', remaining_count: '0.50' }), ok({ order_id: 'mo-1' }), { status: 204, raw: '' }]);
    for (let i = 0; i < 3; i++) expect(await t.client.decrease('mo-1', 50)).toEqual({ kind: 'unknown' });
    expectCleanLogs(t.logs);
  });
  it('a 404 is not-found and a 4xx refused with its code (a no-op included), without a retry', async () => {
    const t = setup([{ status: 404, raw: '' }, ERR('invalid_amend_quantity_for_order', 400), ERR('AMEND_ORDER_NO_OP', 400)]);
    expect(await t.client.decrease('mo-1', 50)).toEqual({ kind: 'not-found' });
    expect(await t.client.decrease('mo-1', 50)).toEqual({ kind: 'refused', status: 400, code: 'invalid_amend_quantity_for_order' });
    expect(await t.client.decrease('mo-1', 50)).toEqual({ kind: 'refused', status: 400, code: 'amend_order_no_op' });
    expect([t.seen.length, t.sleeps.length]).toEqual([3, 0]);
  });
  it('after a lost attempt any answer but a 200 is unknown; 3 attempts lost, or a redirect, is unknown', async () => {
    for (const later of [{ status: 404 }, ERR('not_found', 400), ERR('permission_denied', 403)] as Reply[]) {
      for (const first of ['timeout', { status: 500 }] as Reply[]) {
        const t = setup([first, later]);
        expect(await t.client.decrease('mo-1', 50)).toEqual({ kind: 'unknown' });
      }
    }
    const spent = setup([{ status: 503 }, { status: 503 }, { status: 503 }, ok({ order_id: 'mo-1', remaining_count: '0.50' })]);
    expect(await spent.client.decrease('mo-1', 50)).toEqual({ kind: 'unknown' });
    expect([spent.seen.length, spent.sleeps]).toEqual([3, [500, 1000]]);
    const moved = setup(['redirect', ok({ order_id: 'mo-1', remaining_count: '0.50' })]);
    expect(await moved.client.decrease('mo-1', 50)).toEqual({ kind: 'unknown' });
    expect(moved.seen).toHaveLength(1);
  });
  it('a synthetic client, or no trading key, is refused before the writer', async () => {
    for (const [s, code] of [[{ synthetic: true }, 'synthetic'], [{ trading: false }, 'no-trading-key']] as [Setup, string][]) {
      const t = setup([ok({ order_id: 'mo-1', remaining_count: '0.50' })], s);
      expect(await t.client.decrease('mo-1', 50)).toEqual({ kind: 'refused', status: 0, code });
      expect(t.runs).toHaveLength(0);
    }
  });
  it('refuses a bad order ID, count, account or priority before the writer', async () => {
    const t = setup([]);
    for (const [id, to, q] of [['a/b', 50, {}], ['mo-1', -1, {}], ['mo-1', 1.5, {}], ['mo-1', MAX_MARGIN_COUNT + 1, {}], ['mo-1', 50, { subaccount: -1 }], ['mo-1', 50, { priority: 'order' }]] as [string, number, object][]) {
      expect(await t.client.decrease(id, to, q)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    }
    expect(t.runs).toHaveLength(0);
  });
});

describe('cancel', () => {
  it('DELETEs the order with no body, at cancel priority and cost 1, signed with the trading key; the account in the query when given', async () => {
    const t = setup([ok({ order_id: 'mo-1', client_order_id: CID, reduced_by: '0.60' }), ok({ order_id: 'mo-1', reduced_by: '1.00' })]);
    expect(await t.client.cancel('mo-1')).toEqual({ kind: 'canceled', reducedBy: 60 });
    expect(await t.client.cancel('mo-1', { subaccount: 0, priority: 'kill' })).toEqual({ kind: 'canceled', reducedBy: 100 });
    expectCleanLogs(t.logs);
    expect(t.seen.map((s) => [s.method, s.path, s.rawBody, s.headers['KALSHI-ACCESS-KEY']])).toEqual([
      ['DELETE', `${BASE_PATH}/margin/orders/mo-1`, undefined, KEY_ID],
      ['DELETE', `${BASE_PATH}/margin/orders/mo-1?subaccount=0`, undefined, KEY_ID],
    ]);
    expect(t.signed[1]).toBe(`${NOW}DELETE${BASE_PATH}/margin/orders/mo-1`);
    expect(t.runs).toEqual([{ priority: 'cancel', cost: 1 }, { priority: 'kill', cost: 1 }]);
  });
  it('goes with a key that may not place orders', async () => {
    const t = setup([ok({ order_id: 'mo-1', reduced_by: '1.00' })], { ordersAllowed: () => false });
    expect(await t.client.cancel('mo-1')).toEqual({ kind: 'canceled', reducedBy: 100 });
  });
  it('a 200 about another order, one it cannot read, or a 2xx that is not a 200, is unknown', async () => {
    const t = setup([ok({ order_id: 'mo-2', reduced_by: '1.00' }), ok({ order_id: 'mo-1' }), { status: 200, raw: 'x' }, { status: 204, raw: '' }]);
    for (let i = 0; i < 4; i++) expect(await t.client.cancel('mo-1')).toEqual({ kind: 'unknown' });
    expectCleanLogs(t.logs);
  });
  it('a writer that refuses the run, or a signer that throws, is not-sent: an outcome, never a throw', async () => {
    for (const s of [{ writerRejects: true }, { signerThrows: true }] as Setup[]) {
      const t = setup([ok({ order_id: 'mo-1', reduced_by: '1.00' })], s);
      expect(await t.client.cancel('mo-1')).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
      expect(t.seen).toHaveLength(0);
    }
  });
  it('a 404 or the not_found code is not-found, and another 4xx refused, without a retry', async () => {
    const t = setup([{ status: 404, raw: '' }, ERR('not_found', 400), ERR('permission_denied', 403)]);
    expect(await t.client.cancel('mo-1')).toEqual({ kind: 'not-found' });
    expect(await t.client.cancel('mo-1')).toEqual({ kind: 'not-found' });
    expect(await t.client.cancel('mo-1')).toEqual({ kind: 'refused', status: 403, code: 'permission_denied' });
    expect([t.seen.length, t.sleeps.length]).toEqual([3, 0]);
  });
  it('retries a 429, a 5xx, a 408, an unknown-outcome code, a timeout and no answer, 500 ms then 1 s apart, each attempt through the writer', async () => {
    const t = setup([{ status: 429 }, 'timeout', ok({ order_id: 'mo-1', reduced_by: '1.00' })]);
    expect(await t.client.cancel('mo-1')).toEqual({ kind: 'canceled', reducedBy: 100 });
    expect([t.seen.length, t.runs.length, t.throttled(), t.succeeded()]).toEqual([3, 3, 1, 1]);
    expect(t.sleeps).toEqual([500, 1000]);
    for (const reply of [{ status: 500 }, 'timeout', 'network', { status: 429 }, { status: 408, raw: '' }, ERR('context_canceled', 400)] as Reply[]) {
      const u = setup([reply, reply, reply, ok({ order_id: 'mo-1', reduced_by: '1.00' })]);
      expect(await u.client.cancel('mo-1')).toEqual({ kind: 'unknown' });
      expect([u.seen.length, u.sleeps]).toEqual([3, [500, 1000]]);
    }
  });
  it('a redirect is unknown at once', async () => {
    const t = setup(['redirect', ok({ order_id: 'mo-1', reduced_by: '1.00' })]);
    expect(await t.client.cancel('mo-1')).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
  });
  it('after a lost attempt any answer but a 200 is unknown (the lost one may have done it); after a 429 a 404 is still not-found', async () => {
    for (const later of [{ status: 404 }, ERR('not_found', 400), ERR('permission_denied', 403)] as Reply[]) {
      for (const first of ['timeout', { status: 500 }, ERR('context_canceled', 409)] as Reply[]) {
        const t = setup([first, later]);
        expect(await t.client.cancel('mo-1')).toEqual({ kind: 'unknown' });
      }
    }
    const slowed = setup([{ status: 429 }, { status: 404 }]);
    expect(await slowed.client.cancel('mo-1')).toEqual({ kind: 'not-found' });
  });
  it('a key gone between attempts is no-trading-key, unless an attempt was lost: then unknown', async () => {
    const slowed = setup([{ status: 429 }], { onSleep: () => void (slowed.state.trading = false) });
    expect(await slowed.client.cancel('mo-1')).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    const lost = setup(['timeout'], { onSleep: () => void (lost.state.trading = false) });
    expect(await lost.client.cancel('mo-1')).toEqual({ kind: 'unknown' });
  });
  it('refuses locally, before the writer: synthetic, no key, a bad order ID, account or priority', async () => {
    for (const [s, args, code] of [
      [{ synthetic: true }, ['mo-1'], 'synthetic'],
      [{ trading: false }, ['mo-1'], 'no-trading-key'],
      [{}, ['a/b'], 'bad-request'],
      [{}, ['mo-1', { subaccount: 4096 }], 'bad-request'],
      [{}, ['mo-1', { priority: 'order' }], 'bad-request'],
    ] as [Setup, [string, object?], string][]) {
      const t = setup([ok({ order_id: 'mo-1', reduced_by: '1.00' })], s);
      expect(await t.client.cancel(...(args as [string]))).toEqual({ kind: 'refused', status: 0, code });
      expect(t.runs).toHaveLength(0);
    }
  });
});

describe('the reads', () => {
  it('getOrder GETs the order with the read key, waits for the read limiter at cost 10, and reads it without the user id', async () => {
    const t = setup([ok({ order: ORDER })], { trading: false });
    const out = await t.client.getOrder('mo-1');
    expect(out).toEqual({
      kind: 'ok',
      order: { orderId: 'mo-1', clientOrderId: CID, ticker: 'KXBTCPERP', side: 'bid', price: 5_964_300, fillCount: 50, remainingCount: 150, lastUpdateReason: '', createdMs: Date.parse('2026-11-30T15:00:00Z'), orderSource: 'user' },
    });
    expect(JSON.stringify(out)).not.toContain('u-SECRET');
    expectCleanLogs(t.logs);
    expect([t.seen[0]!.method, t.seen[0]!.path, t.seen[0]!.headers['KALSHI-ACCESS-KEY']]).toEqual(['GET', `${BASE_PATH}/margin/orders/mo-1`, READ_KEY_ID]);
    expect(t.acquire).toHaveBeenCalledWith(10, Priority.Interactive);
    expect(t.runs).toHaveLength(0);
  });
  it('getOrder: a 404 is not-found, as the event client reads it; another 4xx fails with its code at once', async () => {
    const t = setup([{ status: 404, raw: '' }, ERR('not_found', 400), ERR('permission_denied', 403)]);
    expect(await t.client.getOrder('mo-1')).toEqual({ kind: 'not-found' });
    expect(await t.client.getOrder('mo-1')).toEqual({ kind: 'failed', code: 'not_found' });
    expect(await t.client.getOrder('mo-1')).toEqual({ kind: 'failed', code: 'permission_denied' });
    expect(t.sleeps).toEqual([]);
  });
  it('a read fails, never throws, when the limiter refuses it, on a redirect, a 2xx that is not a 200, five 5xx, or a signer that throws', async () => {
    const limited = setup([ok({ order: ORDER })]);
    limited.acquire.mockRejectedValueOnce(new Error('stopped'));
    expect(await limited.client.getOrder('mo-1')).toEqual({ kind: 'failed', code: 'other' });
    expect(limited.seen).toHaveLength(0);
    const cases: [Reply[], Setup, string, number][] = [
      [['redirect', ok({ order: ORDER })], {}, 'other', 1],
      [[{ status: 204, raw: '' }], {}, 'unreadable', 1],
      [[{ status: 500 }, { status: 502 }, { status: 503 }, { status: 500 }, { status: 500 }, ok({ order: ORDER })], {}, 'other', 5],
      [[ok({ order: ORDER })], { signerThrows: true }, 'not-sent', 0],
    ];
    for (const [replies, s, code, sent] of cases) {
      const t = setup(replies, s);
      expect(await t.client.getOrder('mo-1')).toEqual({ kind: 'failed', code });
      expect(t.seen).toHaveLength(sent);
      expectCleanLogs(t.logs);
    }
  });
  it('getOrder retries a 429, a 5xx, no answer and a body it cannot take, with backoff, 5 attempts in all', async () => {
    const t = setup([{ status: 429 }, { status: 500 }, 'network', 'text-fails', ok({ order: ORDER })]);
    expect(await t.client.getOrder('mo-1')).toMatchObject({ kind: 'ok' });
    expect(t.sleeps).toEqual([500, 1000, 2000, 4000]);
    expect(t.throttledRead).toHaveBeenCalledTimes(1);
    const u = setup([{ status: 429 }, { status: 429 }, { status: 429 }, { status: 429 }, { status: 429 }, ok({ order: ORDER })]);
    expect(await u.client.getOrder('mo-1')).toEqual({ kind: 'failed', code: 'too_many_requests' });
    expect(u.seen).toHaveLength(5);
  });
  it('getOrder fails unreadable for another order, a field it cannot read, or no order at all', async () => {
    for (const body of [{ order: { ...ORDER, order_id: 'mo-2' } }, { order: { ...ORDER, side: 'yes' } }, {}]) {
      const t = setup([ok(body)]);
      expect(await t.client.getOrder('mo-1')).toEqual({ kind: 'failed', code: 'unreadable' });
      expectCleanLogs(t.logs);
    }
  });
  it('the reads send nothing without the read key, in a synthetic run, or for a bad order ID', async () => {
    for (const [s, id, code] of [[{ read: false }, 'mo-1', 'no-read-key'], [{ synthetic: true }, 'mo-1', 'synthetic'], [{}, 'a/b', 'bad-request']] as [Setup, string, string][]) {
      const t = setup([ok({ order: ORDER }), ok({ orders: [] })], s);
      expect(await t.client.getOrder(id)).toEqual({ kind: 'failed', code });
      if (code !== 'bad-request') expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code });
      expect(t.seen).toHaveLength(0);
    }
  });
  it('getOrders sends each filter it is given, signed without the query, and counts an order it cannot read', async () => {
    const t = setup([ok({ orders: [ORDER, { ...ORDER, order_id: 'mo-2', price: '5.9643101' }, { ...ORDER, order_id: 'mo-3', side: 'ask' }], cursor: 'next' }), ok({ orders: [], cursor: null })]);
    const out = await t.client.getOrders({ ticker: 'KXBTCPERP', status: 'resting', minTs: 1, maxTs: 2, limit: 100, cursor: 'abc', subaccount: 64 });
    expect(out).toMatchObject({ kind: 'ok', cursor: 'next', skipped: 1 });
    expect(out.kind === 'ok' && out.orders.map((o) => [o.orderId, o.side])).toEqual([['mo-1', 'bid'], ['mo-3', 'ask']]);
    expect(t.seen[0]!.path).toBe(`${BASE_PATH}/margin/orders?ticker=KXBTCPERP&status=resting&min_ts=1&max_ts=2&limit=100&cursor=abc&subaccount=64`);
    expect(t.signed[0]).toBe(`${NOW}GET${BASE_PATH}/margin/orders`);
    expect(await t.client.getOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
    expect(t.seen[1]!.path).toBe(`${BASE_PATH}/margin/orders`);
    expectCleanLogs(t.logs);
  });
  it('getOrders refuses a bad filter with nothing sent, and fails unreadable for a page it cannot read', async () => {
    const t = setup([]);
    // A time in milliseconds would be read by Kalshi as one far ahead, and answered with an empty page.
    for (const q of [{ ticker: 'a b' }, { status: 'open' }, { minTs: -1 }, { maxTs: 1.5 }, { minTs: 1_800_000_000_000 }, { limit: 0 }, { limit: 1001 }, { subaccount: 4096 }, { cursor: 7 }]) {
      expect(await t.client.getOrders(q as never)).toEqual({ kind: 'failed', code: 'bad-request' });
    }
    expect(t.seen).toHaveLength(0);
    expect(await setup([ok({ orders: [] })]).client.getOrders({ minTs: 1_800_000_000 })).toMatchObject({ kind: 'ok' });
    for (const body of [{}, { orders: {} }, { orders: [], cursor: 7 }]) {
      const u = setup([ok(body)]);
      expect(await u.client.getOrders({})).toEqual({ kind: 'failed', code: 'unreadable' });
    }
    const refused = setup([ERR('invalid_parameters', 400)]);
    expect(await refused.client.getOrders({})).toEqual({ kind: 'failed', code: 'invalid_parameters' });
    expect(refused.seen).toHaveLength(1);
  });
});

describe('reading a margin order', () => {
  it('keeps the group, the source and why Kalshi placed it, and never the user id', () => {
    const o = parseMarginOrder({ ...ORDER, order_group_id: 'grp-1', order_source: 'system', order_reason: 'take_profit_stop_loss', last_update_reason: 'Fill', client_order_id: undefined, created_time: null });
    expect(o).toMatchObject({ orderGroupId: 'grp-1', orderSource: 'system', orderReason: 'take_profit_stop_loss', lastUpdateReason: 'Fill', clientOrderId: '', createdMs: null });
    expect(JSON.stringify(o)).not.toContain('u-SECRET');
  });
  it("is null, never read in part, when a field it needs can't be read", () => {
    const bad: Record<string, unknown>[] = [
      { order_id: '' },
      { order_id: 'a/b' },
      { ticker: 'KX BTC' },
      { side: 'yes' },
      { price: '5.9643001' }, // finer than $0.000001
      { price: 5.9643 }, // a JSON number is not exact
      { fill_count: '-0.50' },
      { remaining_count: undefined },
      { client_order_id: 7 },
      { last_update_reason: 'Cancel\nfake line' },
      { created_time: 'yesterday' },
    ];
    for (const b of bad) expect(parseMarginOrder({ ...ORDER, ...b })).toBeNull();
    expect(parseMarginOrder(null)).toBeNull();
  });
});
