import { describe, expect, it, vi } from 'vitest';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import {
  createMarginOrderClient,
  marginCountText,
  marginPriceText,
  MAX_MARGIN_COUNT,
  MAX_MARGIN_PRICE,
  parseExitTrigger,
  parseMarginOrder,
  type ExitTriggerRequest,
  type MarginAmendRequest,
  type MarginOrderClient,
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
    for (const secret of ['SECRET', 'mo-1', 'mo-2', 'trig-', 'grp-', '5.96', '5.90', '6.10', 'u-']) expect(line).not.toContain(secret);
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
  it("logs Kalshi's own code beside 'other' when it is a plain word the list doesn't know, and nothing else of the body (the owner's 114a)", async () => {
    const t = setup([
      ERR('some_new_reason', 400),
      ERR('bad "code" 7f3a9c11', 400),
      { status: 400, body: { error: 'SECRET-TEXT 7f3a9c11' } },
      { status: 400, body: 'SECRET plain text 7f3a9c11' },
      ERR('invalid_price', 400),
    ]);
    for (let i = 0; i < 4; i += 1) expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'other' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'invalid_price' });
    expect(t.logs).toEqual([
      "perps order create: refused (400, other, Kalshi's code some_new_reason)",
      "perps order create: refused (400, other, Kalshi's code isn't a plain word)",
      'perps order create: refused (400, other, no code in the body)',
      'perps order create: refused (400, other, no code in the body)',
      'perps order create: refused (400, invalid_price)',
    ]);
    for (const line of t.logs) expect(line).not.toMatch(/SECRET|7f3a9c11/);
  });
  it("also names a code of letters, digits, spaces and _-.: up to 80 characters, lower-cased, in the line only: what it maps to is unchanged (decision 51's 135a)", async () => {
    const eighty = `A${'b'.repeat(79)}`;
    const t = setup([
      ERR('Position-Not-Open: v2.1', 400),
      ERR(eighty, 400),
      ERR(`${eighty}c`, 400),
      ERR('7_starts_with_a_digit', 400),
      ERR('has/slash', 400),
      ERR('has\nnewline', 400),
      ERR('Not Found 2', 404),
    ]);
    for (let i = 0; i < 6; i += 1) expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'other' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 404, code: 'not_found' });
    expect(t.logs).toEqual([
      "perps order create: refused (400, other, Kalshi's code position-not-open: v2.1)",
      `perps order create: refused (400, other, Kalshi's code ${eighty.toLowerCase()})`,
      "perps order create: refused (400, other, Kalshi's code isn't a plain word)",
      "perps order create: refused (400, other, Kalshi's code isn't a plain word)",
      "perps order create: refused (400, other, Kalshi's code isn't a plain word)",
      "perps order create: refused (400, other, Kalshi's code isn't a plain word)",
      "perps order create: refused (404, not_found, Kalshi's code not found 2)",
    ]);
    for (const line of t.logs) expect(line).not.toContain('SECRET');
  });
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
  it("names Kalshi's own code in a refusal's line when the list doesn't know it (the owner's 114a)", async () => {
    const t = setup([ERR('some_new_reason', 400)]);
    expect(await t.client.cancel('mo-1')).toEqual({ kind: 'refused', status: 400, code: 'other' });
    expect(t.logs).toEqual(["perps order cancel: refused (400, other, Kalshi's code some_new_reason)"]);
  });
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
  it('a 4xx whose body failed mid-read is a lost attempt (its code may have said the outcome is unknown): retried, and never refused or not-found after it', async () => {
    const retried = setup([{ status: 400, body: {}, textFails: true }, ok({ order_id: 'mo-1', reduced_by: '1.00' })]);
    expect(await retried.client.cancel('mo-1')).toEqual({ kind: 'canceled', reducedBy: 100 });
    expect(retried.sleeps).toEqual([500]);
    expect(await setup([{ status: 400, body: {}, textFails: true }, { status: 404, raw: '' }]).client.cancel('mo-1')).toEqual({ kind: 'unknown' });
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

const BRACKET: ExitTriggerRequest = { ticker: 'KXBTCPERP', kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: 6_100_000 };
const TRIGGER = {
  id: 'trig-1',
  ticker: 'KXBTCPERP',
  kind: 'bracket',
  status: 'active',
  stop_loss_price: '5.9000',
  take_profit_price: '6.1000',
  count: '0.00',
  filled_count: '0.00',
  created_time: '2026-11-30T15:00:00Z',
  updated_time: '2026-11-30T15:00:01Z',
};
const TRAILING = {
  ...TRIGGER,
  id: 'trig-2',
  kind: 'trailing',
  stop_loss_price: undefined,
  take_profit_price: undefined,
  trail_amount: '0.0500',
  watermark_price: '5.964300',
  effective_stop_price: '5.914300',
};
const READ_BRACKET = {
  id: 'trig-1',
  ticker: 'KXBTCPERP',
  kind: 'bracket',
  status: 'active',
  stopLossPrice: 5_900_000,
  takeProfitPrice: 6_100_000,
  count: 0,
  filledCount: 0,
  createdMs: Date.parse('2026-11-30T15:00:00Z'),
  updatedMs: Date.parse('2026-11-30T15:00:01Z'),
};

describe('reading an exit trigger', () => {
  it('reads a price or trail that is empty or 0 as absent, and keeps why it ended, the leg that fired and its order', () => {
    expect(parseExitTrigger({ ...TRIGGER, take_profit_price: '0.0000', trail_amount: '0', trail_bps: 0 })).toEqual({
      ...READ_BRACKET,
      takeProfitPrice: undefined,
    });
    expect(parseExitTrigger({ ...TRIGGER, take_profit_price: '', trail_amount: '' })).toEqual({ ...READ_BRACKET, takeProfitPrice: undefined });
    const fired = parseExitTrigger({
      ...TRIGGER,
      status: 'filled',
      status_reason: 'position_closed',
      triggered_leg: 'stop_loss',
      triggered_order_id: 'mo-9',
      filled_count: '1.00',
    });
    expect(fired).toMatchObject({ status: 'filled', statusReason: 'position_closed', triggeredLeg: 'stop_loss', triggeredOrderId: 'mo-9', filledCount: 100 });
    expect(parseExitTrigger({ ...TRIGGER, created_time: null, updated_time: undefined })).toMatchObject({ createdMs: null, updatedMs: null });
  });
  it("is null, never read in part, when a field it needs, or a price, trail or time it gives, can't be read", () => {
    const bad = [
      { ...TRIGGER, id: '' },
      { ...TRIGGER, ticker: 'KX BTC' },
      { ...TRIGGER, kind: 'stop' },
      { ...TRIGGER, status: 'armed' },
      { ...TRIGGER, count: undefined },
      { ...TRIGGER, filled_count: 1 },
      { ...TRIGGER, stop_loss_price: 5.9 },
      { ...TRIGGER, take_profit_price: '-6.10' },
      { ...TRIGGER, trail_amount: 'x' },
      { ...TRIGGER, trail_bps: '50' },
      { ...TRIGGER, trail_bps: 10_000 },
      { ...TRIGGER, watermark_price: 'x' },
      { ...TRIGGER, created_time: 'yesterday' },
      'x',
    ];
    for (const v of bad) expect(parseExitTrigger(v)).toBeNull();
  });
});

const CROSS_PATH = `${BASE_PATH}/margin/cross/positions/KXBTCPERP/exit_trigger`;
const ACCOUNT = { subaccount: 7 };
const STOP_ONLY: ExitTriggerRequest = { ticker: 'KXBTCPERP', kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null };
/** Accounts that aren't a numbered perps subaccount (1 to 63): the primary, past 63, not an integer, not a number, none. */
const BAD_ACCOUNTS: unknown[] = [
  undefined,
  null,
  {},
  { subaccount: 0 },
  { subaccount: 64 },
  { subaccount: -1 },
  { subaccount: 1.5 },
  { subaccount: '7' },
  { subaccount: Number.NaN },
];

describe('the cross exit trigger: set', () => {
  it("PUTs the bracket to the position's path, the subaccount in the query, signed for the path without it with the trading key, at order priority and cost 10, and gives the trigger back", async () => {
    const t = setup([ok({ ...TRIGGER, client_trigger_id: '' })]);
    expect(await t.client.setCrossExitTrigger(BRACKET, ACCOUNT)).toEqual({ kind: 'set', trigger: READ_BRACKET });
    const s = t.seen[0]!;
    expect([s.method, s.path]).toEqual(['PUT', `${CROSS_PATH}?subaccount=7`]);
    expect(s.body).toEqual({ kind: 'bracket', stop_loss_price: '5.9000', take_profit_price: '6.1000' });
    expect(t.signed).toEqual([`${NOW}PUT${CROSS_PATH}`]);
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(t.runs).toEqual([{ priority: 'order', cost: 10 }]);
    expect(t.succeeded()).toBe(1);
    expect(t.logs).toEqual(['perps order set-cross-trigger: set (active)']);
    expectCleanLogs(t.logs);
  });
  it('leaves a null take-profit out of the body (Kalshi clears it), never sends a count, an anchor or a client trigger ID, and names subaccounts 1 and 63', async () => {
    const t = setup([ok({ ...TRIGGER, take_profit_price: undefined }), ok(TRIGGER), ok(TRIGGER), ok({ ...TRIGGER, take_profit_price: '0.0000' })]);
    expect(await t.client.setCrossExitTrigger(STOP_ONLY, ACCOUNT)).toEqual({ kind: 'set', trigger: { ...READ_BRACKET, takeProfitPrice: undefined } });
    expect((await t.client.setCrossExitTrigger(BRACKET, { subaccount: 1 })).kind).toBe('set');
    expect((await t.client.setCrossExitTrigger(BRACKET, { subaccount: 63 })).kind).toBe('set');
    expect(t.seen.map((x) => [x.path, x.body])).toEqual([
      [`${CROSS_PATH}?subaccount=7`, { kind: 'bracket', stop_loss_price: '5.9000' }],
      [`${CROSS_PATH}?subaccount=1`, { kind: 'bracket', stop_loss_price: '5.9000', take_profit_price: '6.1000' }],
      [`${CROSS_PATH}?subaccount=63`, { kind: 'bracket', stop_loss_price: '5.9000', take_profit_price: '6.1000' }],
    ]);
    // A take-profit Kalshi answers as 0 is none (its prices are strictly positive), never a take-profit at 0.
    expect(await t.client.setCrossExitTrigger(STOP_ONLY, ACCOUNT)).toEqual({ kind: 'set', trigger: { ...READ_BRACKET, takeProfitPrice: undefined } });
  });
  it('gives a trigger that is not active as Kalshi answered it: its status says whether it protects the position', async () => {
    const t = setup([ok({ ...TRIGGER, status: 'failed', status_reason: 'order_rejected' })]);
    const out = await t.client.setCrossExitTrigger(BRACKET, ACCOUNT);
    expect(out.kind === 'set' && [out.trigger.status, out.trigger.statusReason]).toEqual(['failed', 'order_rejected']);
  });
  it('is unknown, after one request, for an answer that is not the trigger sent (a part of the position included), one it cannot read, a 2xx not a 200, a 5xx or no answer', async () => {
    const cases: [ExitTriggerRequest, Reply][] = [
      [BRACKET, ok({ ...TRIGGER, ticker: 'KXETHPERP' })],
      [BRACKET, ok({ ...TRIGGER, kind: 'trailing' })],
      [BRACKET, ok({ ...TRIGGER, stop_loss_price: '5.8000' })],
      [BRACKET, ok({ ...TRIGGER, take_profit_price: null })],
      // A take-profit left on, though the set cleared it.
      [STOP_ONLY, ok(TRIGGER)],
      [BRACKET, ok({ ...TRIGGER, trail_amount: '0.0500' })],
      [BRACKET, ok({ ...TRIGGER, trail_bps: 50 })],
      // A bracket on part of the position, not the whole-position one sent.
      [BRACKET, ok({ ...TRIGGER, count: '1.00' })],
      [BRACKET, ok({ ...TRIGGER, count: undefined })],
      [BRACKET, ok({ ...TRIGGER, id: undefined })],
      [BRACKET, ok({ ...TRIGGER, status: 'armed' })],
      [BRACKET, { status: 200, raw: 'x' }],
      [BRACKET, ok(TRIGGER, 201)],
      [BRACKET, { status: 500 }],
      [BRACKET, ERR('context_canceled', 400)],
      [BRACKET, { status: 400, body: {}, textFails: true }],
      [BRACKET, 'timeout'],
      [BRACKET, 'redirect'],
    ];
    for (const [request, reply] of cases) {
      const t = setup([reply, ok(TRIGGER)]);
      expect(await t.client.setCrossExitTrigger(request, ACCOUNT)).toEqual({ kind: 'unknown' });
      expect(t.seen).toHaveLength(1);
      expectCleanLogs(t.logs);
    }
  });
  it("is refused with Kalshi's code (a price the mark has passed, a stop past liquidation, no position), and by its status for legs Kalshi refuses with no stable code", async () => {
    const t = setup([
      ERR('stop_loss_already_breached', 400),
      ERR('take_profit_already_breached', 400),
      ERR('stop_loss_past_liquidation', 400),
      { status: 404, raw: '' },
      // A stop-loss equal to the take-profit, or legs on the wrong sides: a 400 whose code isn't a stable identifier.
      ERR('legs_wrong_side', 400),
      ERR('Stop Loss Equals Take Profit', 400),
    ]);
    for (const code of ['stop_loss_already_breached', 'take_profit_already_breached', 'stop_loss_past_liquidation']) {
      expect(await t.client.setCrossExitTrigger(BRACKET, ACCOUNT)).toEqual({ kind: 'refused', status: 400, code });
    }
    expect(await t.client.setCrossExitTrigger(BRACKET, ACCOUNT)).toEqual({ kind: 'refused', status: 404, code: 'not_found' });
    expect(await t.client.setCrossExitTrigger(BRACKET, ACCOUNT)).toEqual({ kind: 'refused', status: 400, code: 'other' });
    expect(await t.client.setCrossExitTrigger(BRACKET, ACCOUNT)).toEqual({ kind: 'refused', status: 400, code: 'other' });
    expect(t.seen).toHaveLength(6);
    expectCleanLogs(t.logs);
    // Kalshi's code is named in the line when a log line may show it (decision 51's 135a): check 5f-2's refusal was unnamed.
    expect(t.logs.at(-1)).toBe("perps order set-cross-trigger: refused (400, other, Kalshi's code stop loss equals take profit)");
  });
  it('is refused locally before the writer, as a create: synthetic, no key, a key that may not place orders; withdrawn when it may no longer go', async () => {
    for (const [s, code] of [[{ synthetic: true }, 'synthetic'], [{ trading: false }, 'no-trading-key'], [{ ordersAllowed: () => false }, 'no-trading-key']] as [Setup, string][]) {
      const t = setup([ok(TRIGGER)], s);
      expect(await t.client.setCrossExitTrigger(BRACKET, ACCOUNT)).toEqual({ kind: 'refused', status: 0, code });
      expect(t.runs).toHaveLength(0);
    }
    const w = setup([ok(TRIGGER)]);
    expect(await w.client.setCrossExitTrigger(BRACKET, ACCOUNT, { mayStillSend: () => false })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(w.seen).toHaveLength(0);
    let allowed = true;
    const late = setup([ok(TRIGGER)], { ordersAllowed: () => allowed, onQueued: () => void (allowed = false) });
    expect(await late.client.setCrossExitTrigger(BRACKET, ACCOUNT)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(late.seen).toHaveLength(0);
  });
  it('refuses a trailing stop (until step 8), a bracket without its stop-loss, a request that fails its own checks, and an account not a numbered subaccount, with nothing sent', async () => {
    const t = setup([]);
    const bad: unknown[] = [
      null,
      { ...BRACKET, ticker: 'KX BTC' },
      { ...BRACKET, kind: 'stop' },
      { ticker: 'KXBTCPERP', kind: 'trailing', trailAmount: 50_000 },
      { ticker: 'KXBTCPERP', kind: 'trailing', trailBps: 50 },
      { ...BRACKET, kind: 'trailing' },
      { ticker: 'KXBTCPERP', kind: 'bracket' },
      // The stop-loss is a price: null or left out would leave the position without its stop.
      { ...BRACKET, stopLossPrice: null },
      { ticker: 'KXBTCPERP', kind: 'bracket', takeProfitPrice: 6_100_000 },
      { ...BRACKET, stopLossPrice: null, takeProfitPrice: null },
      // A take-profit left out or undefined: Kalshi would clear it unasked.
      { ticker: 'KXBTCPERP', kind: 'bracket', stopLossPrice: 5_900_000 },
      { ...BRACKET, takeProfitPrice: undefined },
      { ...BRACKET, trailAmount: 50_000 },
      { ...BRACKET, trailBps: 50 },
      { ...BRACKET, stopLossPrice: 5_900_050 },
      { ...BRACKET, takeProfitPrice: 0 },
      { ...BRACKET, stopLossPrice: MAX_MARGIN_PRICE + 100 },
    ];
    for (const r of bad)
      expect(await t.client.setCrossExitTrigger(r as ExitTriggerRequest, ACCOUNT)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    for (const q of BAD_ACCOUNTS)
      expect(await t.client.setCrossExitTrigger(BRACKET, q as { subaccount: number })).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(t.runs).toHaveLength(0);
    expectCleanLogs(t.logs);
  });
});

describe("the cross exit trigger: one position's writes in turn", () => {
  it("sends a position's set only once its delete has ended, every attempt of it; another subaccount's, or another market's, goes at once", async () => {
    const t = setup(['timeout', { status: 204, raw: '' }, ok(TRIGGER)]);
    const [deleted, set] = await Promise.all([t.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT), t.client.setCrossExitTrigger(BRACKET, ACCOUNT)]);
    expect([deleted, set]).toEqual([{ kind: 'deleted' }, { kind: 'set', trigger: READ_BRACKET }]);
    expect(t.seen.map((x) => x.method)).toEqual(['DELETE', 'DELETE', 'PUT']);
    const other = setup(['timeout', ok(TRIGGER), { status: 204, raw: '' }]);
    await Promise.all([other.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT), other.client.setCrossExitTrigger(BRACKET, { subaccount: 8 })]);
    expect(other.seen.map((x) => [x.method, x.path])).toEqual([
      ['DELETE', `${CROSS_PATH}?subaccount=7`],
      ['PUT', `${CROSS_PATH}?subaccount=8`],
      ['DELETE', `${CROSS_PATH}?subaccount=7`],
    ]);
    const market = setup(['timeout', ok({ ...TRIGGER, ticker: 'KXETHPERP' }), { status: 204, raw: '' }]);
    await Promise.all([
      market.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT),
      market.client.setCrossExitTrigger({ ...BRACKET, ticker: 'KXETHPERP' }, ACCOUNT),
    ]);
    expect(market.seen.map((x) => [x.method, x.path])).toEqual([
      ['DELETE', `${CROSS_PATH}?subaccount=7`],
      ['PUT', `${BASE_PATH}/margin/cross/positions/KXETHPERP/exit_trigger?subaccount=7`],
      ['DELETE', `${CROSS_PATH}?subaccount=7`],
    ]);
  });
  it('a set that waited is withdrawn by what holds when its turn comes', async () => {
    let still = true;
    const t = setup(['timeout', { status: 204, raw: '' }], { onSleep: () => void (still = false) });
    const [, set] = await Promise.all([
      t.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT),
      t.client.setCrossExitTrigger(BRACKET, ACCOUNT, { mayStillSend: () => still }),
    ]);
    expect(set).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(t.seen.map((x) => x.method)).toEqual(['DELETE', 'DELETE']);
  });
});

describe('the cross exit trigger: delete', () => {
  it("DELETEs the position's triggers, the subaccount in the query and the kind when given, with the trading key, at order priority and cost 10, signed without the query", async () => {
    const t = setup(
      [
        { status: 204, raw: '' },
        { status: 204, raw: '' },
        { status: 204, raw: '' },
      ],
      { ordersAllowed: () => true },
    );
    expect(await t.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'deleted' });
    expect(await t.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT, 'bracket')).toEqual({ kind: 'deleted' });
    expect(await t.client.deleteCrossExitTriggers('KXBTCPERP', { subaccount: 63 }, 'trailing')).toEqual({ kind: 'deleted' });
    expect(t.seen.map((x) => [x.method, x.path, x.rawBody, x.headers['KALSHI-ACCESS-KEY']])).toEqual([
      ['DELETE', `${CROSS_PATH}?subaccount=7`, undefined, KEY_ID],
      ['DELETE', `${CROSS_PATH}?subaccount=7&kind=bracket`, undefined, KEY_ID],
      ['DELETE', `${CROSS_PATH}?subaccount=63&kind=trailing`, undefined, KEY_ID],
    ]);
    expect(t.signed).toEqual([`${NOW}DELETE${CROSS_PATH}`, `${NOW}DELETE${CROSS_PATH}`, `${NOW}DELETE${CROSS_PATH}`]);
    expect(t.runs).toEqual([
      { priority: 'order', cost: 10 },
      { priority: 'order', cost: 10 },
      { priority: 'order', cost: 10 },
    ]);
    expect(t.logs).toEqual([
      'perps order delete-cross-trigger: deleted',
      'perps order delete-cross-trigger: deleted',
      'perps order delete-cross-trigger: deleted',
    ]);
  });
  it('is retried as a cancel is; a 200 is unknown; after a lost attempt anything but a 204 is unknown; a 4xx is refused at once', async () => {
    const retried = setup([{ status: 503 }, { status: 204, raw: '' }]);
    expect(await retried.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'deleted' });
    expect(retried.sleeps).toEqual([500]);
    const lost = setup(['timeout', 'network', 'timeout']);
    expect(await lost.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'unknown' });
    expect([lost.seen.length, lost.sleeps]).toEqual([3, [500, 1000]]);
    expect(await setup([ok({})]).client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'unknown' });
    expect(await setup(['timeout', ERR('permission_denied', 403)]).client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'unknown' });
    expect(await setup(['redirect']).client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'unknown' });
    const refused = setup([ERR('invalid_parameters', 400)]);
    expect(await refused.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'refused', status: 400, code: 'invalid_parameters' });
    expect(refused.seen).toHaveLength(1);
    expectCleanLogs(refused.logs);
  });
  it('a 404 is not-found, never deleted; after a lost attempt it is unknown', async () => {
    expect(await setup([{ status: 404, raw: '' }]).client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'not-found' });
    expect(await setup(['timeout', { status: 404, raw: '' }]).client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'unknown' });
  });
  it('is refused locally before the writer: synthetic, no key, a key that may not place orders (it would leave the position bare), a bad ticker, kind or account', async () => {
    for (const [s, code] of [
      [{ synthetic: true }, 'synthetic'],
      [{ trading: false }, 'no-trading-key'],
      [{ ordersAllowed: () => false }, 'no-trading-key'],
    ] as [Setup, string][]) {
      const t = setup([{ status: 204, raw: '' }], s);
      expect(await t.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'refused', status: 0, code });
      expect(t.runs).toHaveLength(0);
    }
    let allowed = true;
    const late = setup([{ status: 204, raw: '' }], { ordersAllowed: () => allowed, onQueued: () => void (allowed = false) });
    expect(await late.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(late.seen).toHaveLength(0);
    const t = setup([]);
    expect(await t.client.deleteCrossExitTriggers('KX/BTC', ACCOUNT)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(await t.client.deleteCrossExitTriggers('KXBTCPERP', ACCOUNT, 'stop' as never)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    for (const q of BAD_ACCOUNTS)
      expect(await t.client.deleteCrossExitTriggers('KXBTCPERP', q as { subaccount: number })).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(t.runs).toHaveLength(0);
  });
});

describe('the cross exit trigger: read', () => {
  it('GETs with the read key, the subaccount and the kind in the query, signed without it, waits for the read limiter, and reads each trigger, a part bracket and its fills too', async () => {
    const part = { ...TRIGGER, id: 'trig-3', count: '0.50', filled_count: '0.25', client_trigger_id: 'ctid-SECRET', anchor_order_id: 'mo-1' };
    const t = setup([ok({ exit_triggers: [TRIGGER, part, TRAILING] }), ok({ exit_triggers: [TRAILING] }), ok({ exit_triggers: [] })]);
    const all = await t.client.getCrossExitTriggers('KXBTCPERP', ACCOUNT);
    expect(all.kind === 'ok' && [all.triggers.map((x) => [x.id, x.kind, x.count, x.filledCount]), all.skipped]).toEqual([
      [
        ['trig-1', 'bracket', 0, 0],
        ['trig-3', 'bracket', 50, 25],
        ['trig-2', 'trailing', 0, 0],
      ],
      0,
    ]);
    const trailing = await t.client.getCrossExitTriggers('KXBTCPERP', ACCOUNT, 'trailing');
    expect(trailing.kind === 'ok' && trailing.triggers.map((x) => x.id)).toEqual(['trig-2']);
    expect(await t.client.getCrossExitTriggers('KXBTCPERP', { subaccount: 1 }, 'bracket')).toEqual({ kind: 'ok', triggers: [], skipped: 0 });
    expect(t.seen.map((x) => [x.method, x.path, x.headers['KALSHI-ACCESS-KEY']])).toEqual([
      ['GET', `${CROSS_PATH}?subaccount=7`, READ_KEY_ID],
      ['GET', `${CROSS_PATH}?subaccount=7&kind=trailing`, READ_KEY_ID],
      ['GET', `${CROSS_PATH}?subaccount=1&kind=bracket`, READ_KEY_ID],
    ]);
    expect(t.signed).toEqual([`${NOW}GET${CROSS_PATH}`, `${NOW}GET${CROSS_PATH}`, `${NOW}GET${CROSS_PATH}`]);
    expect(t.acquire).toHaveBeenCalledWith(10, Priority.Interactive);
    expect(t.runs).toHaveLength(0);
  });
  it('retries a 5xx and no answer', async () => {
    const t = setup([{ status: 503 }, 'network', ok({ exit_triggers: [TRIGGER] })]);
    const read = await t.client.getCrossExitTriggers('KXBTCPERP', ACCOUNT);
    expect(read.kind === 'ok' && read.triggers.length).toBe(1);
    expect(t.seen).toHaveLength(3);
    expect(t.sleeps).toEqual([500, 1000]);
  });
  it('counts a trigger it cannot read; fails whole for one of another market or kind, an answer with no list, or a 4xx with its code', async () => {
    const counted = setup([ok({ exit_triggers: [TRIGGER, { ...TRIGGER, stop_loss_price: 'x' }] })]);
    const read = await counted.client.getCrossExitTriggers('KXBTCPERP', ACCOUNT);
    expect(read.kind === 'ok' && [read.triggers.length, read.skipped]).toEqual([1, 1]);
    expect(counted.logs).toEqual(['perps order get-cross-triggers: 1 trigger(s) could not be read']);
    const failing: [Reply, string, 'bracket' | undefined][] = [
      [ok({ exit_triggers: [{ ...TRIGGER, ticker: 'KXETHPERP' }] }), 'unreadable', undefined],
      [ok({ exit_triggers: [TRAILING] }), 'unreadable', 'bracket'],
      [ok({ exit_triggers: null }), 'unreadable', undefined],
      [ok({}), 'unreadable', undefined],
      [ERR('invalid_parameters', 400), 'invalid_parameters', undefined],
      [ERR('permission_denied', 403), 'permission_denied', undefined],
      [{ status: 404, raw: '' }, 'not_found', undefined],
    ];
    for (const [reply, code, kind] of failing) {
      const t = setup([reply]);
      expect(await t.client.getCrossExitTriggers('KXBTCPERP', ACCOUNT, kind)).toEqual({ kind: 'failed', code });
      expect(t.seen).toHaveLength(1);
      expectCleanLogs(t.logs);
    }
  });
  it('sends nothing without the read key, in a synthetic run, or for a bad ticker, kind or account', async () => {
    expect(await setup([], { read: false }).client.getCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(await setup([], { synthetic: true }).client.getCrossExitTriggers('KXBTCPERP', ACCOUNT)).toEqual({ kind: 'failed', code: 'synthetic' });
    const t = setup([]);
    expect(await t.client.getCrossExitTriggers('KX BTC', ACCOUNT)).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(await t.client.getCrossExitTriggers('KXBTCPERP', ACCOUNT, 'all' as never)).toEqual({ kind: 'failed', code: 'bad-request' });
    for (const q of BAD_ACCOUNTS)
      expect(await t.client.getCrossExitTriggers('KXBTCPERP', q as { subaccount: number })).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(t.seen).toHaveLength(0);
    expectCleanLogs(t.logs);
  });
});

const GROUPS_PATH = `${BASE_PATH}/margin/order_groups`;
const GROUP_PATH = `${GROUPS_PATH}/grp-1`;
const GROUP = { is_auto_cancel_enabled: true, contracts_limit_fp: '2.00', orders: ['mo-1', 'mo-2'] };

describe('the margin order groups: create', () => {
  it('POSTs the limit in whole contracts, the account only when given, with the trading key (one held for cancels only too), at order priority and cost 10', async () => {
    const t = setup([ok({ order_group_id: 'grp-1', subaccount: 0 }, 201), ok({ order_group_id: 'grp-2', subaccount: 0 }, 201)], { ordersAllowed: () => false });
    expect(await t.client.createGroup(200)).toEqual({ kind: 'created', orderGroupId: 'grp-1', subaccount: 0 });
    expect(await t.client.createGroup(300, { subaccount: 0 })).toEqual({ kind: 'created', orderGroupId: 'grp-2', subaccount: 0 });
    expect(t.seen.map((x) => [x.method, x.path, x.body, x.headers['KALSHI-ACCESS-KEY']])).toEqual([
      ['POST', `${GROUPS_PATH}/create`, { contracts_limit: 2 }, KEY_ID],
      ['POST', `${GROUPS_PATH}/create`, { contracts_limit: 3, subaccount: 0 }, KEY_ID],
    ]);
    expect(t.signed[0]).toBe(`${NOW}POST${GROUPS_PATH}/create`);
    expect(t.runs).toEqual([{ priority: 'order', cost: 10 }, { priority: 'order', cost: 10 }]);
    expectCleanLogs(t.logs);
  });
  it('is sent once: unknown for an answer with no ID it can read, one in another account than asked, another 2xx, a 5xx, an unknown-outcome code or no answer', async () => {
    // A group made in another account than asked, or in one the answer doesn't name, keeps its ID: the caller can delete it.
    const cases: [Reply, number | undefined, object][] = [
      [ok({ subaccount: 0 }, 201), undefined, { kind: 'unknown' }],
      [ok({ order_group_id: 'a/b' }, 201), undefined, { kind: 'unknown' }],
      [ok({ order_group_id: 'grp-1', subaccount: 1 }, 201), 0, { kind: 'unknown', orderGroupId: 'grp-1' }],
      [ok({ order_group_id: 'grp-1' }, 201), 0, { kind: 'unknown', orderGroupId: 'grp-1' }],
      [ok({ order_group_id: 'grp-1' }, 202), undefined, { kind: 'unknown' }],
      [{ status: 503 }, undefined, { kind: 'unknown' }],
      [ERR('context_canceled', 400), undefined, { kind: 'unknown' }],
      ['timeout', undefined, { kind: 'unknown' }],
    ];
    for (const [reply, subaccount, outcome] of cases) {
      const t = setup([reply, ok({ order_group_id: 'grp-1', subaccount: 0 }, 201)]);
      expect(await t.client.createGroup(200, subaccount === undefined ? {} : { subaccount })).toEqual(outcome);
      expect([t.seen.length, t.sleeps.length]).toEqual([1, 0]);
      expectCleanLogs(t.logs);
    }
  });
  it('is refused with its code, a 429 included (nothing made), and refused locally: synthetic, no key, a limit not in whole contracts, a bad account', async () => {
    const t = setup([ERR('invalid_parameters', 400), { status: 429 }]);
    expect(await t.client.createGroup(200)).toEqual({ kind: 'refused', status: 400, code: 'invalid_parameters' });
    expect(await t.client.createGroup(200)).toEqual({ kind: 'refused', status: 429, code: 'too_many_requests' });
    for (const [s, code] of [[{ synthetic: true }, 'synthetic'], [{ trading: false }, 'no-trading-key']] as [Setup, string][]) {
      expect(await setup([], s).client.createGroup(200)).toEqual({ kind: 'refused', status: 0, code });
    }
    const bad = setup([]);
    for (const [limit, q] of [[0, {}], [50, {}], [150, {}], [MAX_MARGIN_COUNT + 100, {}], [200, { subaccount: -1 }], [200, null]] as [number, object][]) {
      expect(await bad.client.createGroup(limit, q as never)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    }
    expect(bad.runs).toHaveLength(0);
  });
});

describe('the margin order groups: reads', () => {
  it('getGroup GETs with the read key, through the writer at cancel priority and cost 10, the primary account when none is given, and reads its orders', async () => {
    const t = setup([ok(GROUP), ok({ is_auto_cancel_enabled: false, orders: null })], { ordersAllowed: () => false });
    expect(await t.client.getGroup('grp-1')).toEqual({ kind: 'ok', group: { id: 'grp-1', autoCancel: true, contractsLimit: 200, orderIds: ['mo-1', 'mo-2'] } });
    expect(await t.client.getGroup('grp-1', { subaccount: 3 })).toEqual({ kind: 'ok', group: { id: 'grp-1', autoCancel: false, orderIds: [] } });
    expect(t.seen.map((x) => [x.method, x.path, x.headers['KALSHI-ACCESS-KEY']])).toEqual([
      ['GET', `${GROUP_PATH}?subaccount=0`, READ_KEY_ID],
      ['GET', `${GROUP_PATH}?subaccount=3`, READ_KEY_ID],
    ]);
    expect(t.signed[1]).toBe(`${NOW}GET${GROUP_PATH}`);
    expect(t.runs).toEqual([{ priority: 'cancel', cost: 10 }, { priority: 'cancel', cost: 10 }]);
  });
  it('getGroup: a 404 is not-found with its code; it fails for orders it cannot read or that are missing, another 4xx, three 5xx, or no read key', async () => {
    const t = setup([
      ERR('order_group_not_found', 404),
      { status: 404, raw: '' },
      ok({ ...GROUP, orders: ['mo-1', 7] }),
      ok({ orders: [] }),
      ok({ is_auto_cancel_enabled: true, contracts_limit_fp: '2.00' }),
      ERR('permission_denied', 403),
      ERR('insufficient_scope', 403),
    ]);
    expect(await t.client.getGroup('grp-1')).toEqual({ kind: 'not-found', code: 'order_group_not_found' });
    expect(await t.client.getGroup('grp-1')).toEqual({ kind: 'not-found', code: 'not_found' });
    expect(await t.client.getGroup('grp-1')).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(await t.client.getGroup('grp-1')).toEqual({ kind: 'failed', code: 'unreadable' });
    // `orders` is required: a missing list could hide the group's resting orders.
    expect(await t.client.getGroup('grp-1')).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(await t.client.getGroup('grp-1')).toEqual({ kind: 'failed', code: 'permission_denied' });
    // Kalshi's own plain-word code the list doesn't know is logged beside it, as the event client's group calls log it.
    expect(await t.client.getGroup('grp-1')).toEqual({ kind: 'failed', code: 'other' });
    expect(t.logs.at(-1)).toBe("perps order group-get: read failed (403, other, Kalshi's code insufficient_scope)");
    const down = setup([{ status: 503 }, { status: 503 }, { status: 503 }, ok(GROUP)]);
    expect(await down.client.getGroup('grp-1')).toEqual({ kind: 'failed', code: 'other' });
    expect(down.seen).toHaveLength(3);
    expect(await setup([], { read: false }).client.getGroup('grp-1')).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(await setup([]).client.getGroup('a/b')).toEqual({ kind: 'failed', code: 'bad-request' });
    expectCleanLogs(t.logs);
  });
  it('listGroups reads each group through the writer at cancel priority, takes no list or null as none, and fails whole for a group it cannot read', async () => {
    const t = setup([
      ok({ order_groups: [{ id: 'grp-1', is_auto_cancel_enabled: true, contracts_limit_fp: '2.00' }, { id: 'grp-2', is_auto_cancel_enabled: false }] }),
      ok({}),
      ok({ order_groups: null }),
      ok({ order_groups: [{ id: 'grp-1', is_auto_cancel_enabled: true }, { id: 'grp-2' }] }),
      ok({ order_groups: 'x' }),
      ok({ order_groups: [{ is_auto_cancel_enabled: true }] }),
      ok({ order_groups: [{ id: 'a/b', is_auto_cancel_enabled: true }] }),
    ]);
    expect(await t.client.listGroups({ subaccount: 0 })).toEqual({
      kind: 'ok',
      groups: [
        { id: 'grp-1', autoCancel: true, contractsLimit: 200 },
        { id: 'grp-2', autoCancel: false },
      ],
    });
    expect(await t.client.listGroups()).toEqual({ kind: 'ok', groups: [] });
    expect(await t.client.listGroups()).toEqual({ kind: 'ok', groups: [] });
    for (let i = 0; i < 4; i++) expect(await t.client.listGroups()).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(t.seen.map((x) => [x.path, x.headers['KALSHI-ACCESS-KEY']]).slice(0, 3)).toEqual([
      [`${GROUPS_PATH}?subaccount=0`, READ_KEY_ID],
      [`${GROUPS_PATH}?subaccount=0`, READ_KEY_ID],
      [`${GROUPS_PATH}?subaccount=0`, READ_KEY_ID],
    ]);
    expect(t.runs.every((r) => r.priority === 'cancel' && r.cost === 10)).toBe(true);
    expect(t.runs).toHaveLength(7);
    expectCleanLogs(t.logs);
  });
  it('listGroups: a refusal, three 5xx or no read key fails, never reads as no groups', async () => {
    expect(await setup([ERR('permission_denied', 403)]).client.listGroups()).toEqual({ kind: 'failed', code: 'permission_denied' });
    expect(await setup([{ status: 400, body: { error: {} } }]).client.listGroups()).toEqual({ kind: 'failed', code: 'other' });
    const down = setup([{ status: 503 }, { status: 503 }, { status: 503 }, ok({})]);
    expect(await down.client.listGroups()).toEqual({ kind: 'failed', code: 'other' });
    expect(down.seen).toHaveLength(3);
    expect(await setup([], { read: false }).client.listGroups()).toEqual({ kind: 'failed', code: 'no-read-key' });
  });
});

describe('the margin order groups: trigger, reset, delete and the limit', () => {
  it('a trigger PUTs an empty JSON body at kill priority, with the trading key even when it is held for cancels only; a reset at order priority', async () => {
    const t = setup([ok({}), ok({})], { ordersAllowed: () => false });
    expect(await t.client.triggerGroup('grp-1')).toEqual({ kind: 'done' });
    expect(await t.client.resetGroup('grp-1', { subaccount: 2 })).toEqual({ kind: 'done' });
    expect(t.seen.map((x) => [x.method, x.path, x.rawBody, x.headers['KALSHI-ACCESS-KEY'], x.headers['Content-Type']])).toEqual([
      ['PUT', `${GROUP_PATH}/trigger`, '{}', KEY_ID, 'application/json'],
      ['PUT', `${GROUP_PATH}/reset?subaccount=2`, '{}', KEY_ID, 'application/json'],
    ]);
    expect(t.signed).toEqual([`${NOW}PUT${GROUP_PATH}/trigger`, `${NOW}PUT${GROUP_PATH}/reset`]);
    expect(t.runs).toEqual([{ priority: 'kill', cost: 10 }, { priority: 'order', cost: 10 }]);
  });
  it('a delete DELETEs with no body at cancel priority; the limit PUTs whole contracts at cancel priority; both with the trading key, one held for cancels only too', async () => {
    const t = setup([ok({}), ok({})], { ordersAllowed: () => false });
    expect(await t.client.deleteGroup('grp-1', { subaccount: 0 })).toEqual({ kind: 'done' });
    expect(await t.client.updateGroupLimit('grp-1', 300)).toEqual({ kind: 'done' });
    expect(t.seen.map((x) => [x.method, x.path, x.body, x.headers['KALSHI-ACCESS-KEY']])).toEqual([
      ['DELETE', `${GROUP_PATH}?subaccount=0`, undefined, KEY_ID],
      ['PUT', `${GROUP_PATH}/limit`, { contracts_limit: 3 }, KEY_ID],
    ]);
    expect(t.runs).toEqual([{ priority: 'cancel', cost: 10 }, { priority: 'cancel', cost: 10 }]);
  });
  it('is retried as a cancel is; a 404 is not-found with its code, another 4xx refused; after a lost attempt any 4xx is unknown; another 2xx is unknown', async () => {
    const retried = setup([{ status: 503 }, ok({})]);
    expect(await retried.client.triggerGroup('grp-1')).toEqual({ kind: 'done' });
    expect(retried.sleeps).toEqual([500]);
    const t = setup([ERR('order_group_not_found', 404), ERR('invalid_parameters', 400), { status: 204, raw: '' }]);
    expect(await t.client.triggerGroup('grp-1')).toEqual({ kind: 'not-found', code: 'order_group_not_found' });
    expect(await t.client.deleteGroup('grp-1')).toEqual({ kind: 'refused', status: 400, code: 'invalid_parameters' });
    expect(await t.client.resetGroup('grp-1')).toEqual({ kind: 'unknown' });
    expect(t.sleeps).toHaveLength(0);
    for (const later of [ERR('order_group_not_found', 404), ERR('invalid_parameters', 400)]) {
      expect(await setup(['timeout', later]).client.deleteGroup('grp-1')).toEqual({ kind: 'unknown' });
    }
    expect(await setup([{ status: 503 }, { status: 503 }, { status: 503 }]).client.triggerGroup('grp-1')).toEqual({ kind: 'unknown' });
    expectCleanLogs(t.logs);
  });
  it("a trigger overtaking a reset between its attempts stops it: the reset sends nothing more, and is unknown (its lost attempt may land)", async () => {
    let trigger: Promise<unknown> | undefined;
    const t = setup(['timeout', ok({}), ok({})], { onSleep: () => void (trigger = t.client.triggerGroup('grp-1')) });
    expect(await t.client.resetGroup('grp-1')).toEqual({ kind: 'unknown' });
    expect(await trigger).toEqual({ kind: 'done' });
    expect(t.seen.map((x) => x.path)).toEqual([`${GROUP_PATH}/reset`, `${GROUP_PATH}/trigger`]);
  });
  it("a trigger overtaking a limit's update in the queue stops it: withdrawn, nothing sent; a reset after a trigger goes", async () => {
    let trigger: Promise<unknown> | undefined;
    let started = false;
    // The flag is set first: the trigger's own turn in the writer runs this hook too.
    const t = setup([ok({}), ok({})], {
      onQueued: () => {
        if (started) return;
        started = true;
        trigger = t.client.triggerGroup('grp-1');
      },
    });
    expect(await t.client.updateGroupLimit('grp-1', 500)).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(await trigger).toEqual({ kind: 'done' });
    expect(await t.client.resetGroup('grp-1')).toEqual({ kind: 'done' });
    expect(t.seen.map((x) => x.path)).toEqual([`${GROUP_PATH}/trigger`, `${GROUP_PATH}/reset`]);
  });
  it("one group's limit updates go one after another, every attempt of each; another group's goes at once", async () => {
    const t = setup(['timeout', ok({}), ok({}), ok({})]);
    await Promise.all([t.client.updateGroupLimit('grp-1', 300), t.client.updateGroupLimit('grp-1', 200), t.client.updateGroupLimit('grp-2', 400)]);
    expect(t.seen.map((x) => [x.path, x.body])).toEqual([
      [`${GROUP_PATH}/limit`, { contracts_limit: 3 }],
      [`${GROUPS_PATH}/grp-2/limit`, { contracts_limit: 4 }],
      [`${GROUP_PATH}/limit`, { contracts_limit: 3 }],
      [`${GROUP_PATH}/limit`, { contracts_limit: 2 }],
    ]);
  });
  it("logs Kalshi's own code beside the one it maps to, when the list doesn't know it", async () => {
    const t = setup([ERR('insufficient_scope', 403)]);
    expect(await t.client.triggerGroup('grp-1')).toEqual({ kind: 'refused', status: 403, code: 'other' });
    expect(t.logs).toEqual(["perps order group-trigger: refused (403, other, Kalshi's code insufficient_scope)"]);
  });
  it('keeps the trigger, the reset, the delete and the limit off the trading interface', () => {
    const trading: MarginOrderClient = setup([]).client;
    // @ts-expect-error the code that trades never holds a group's trigger
    expect(typeof trading.triggerGroup).toBe('function');
    // @ts-expect-error nor its reset
    expect(typeof trading.resetGroup).toBe('function');
    // @ts-expect-error nor its delete
    expect(typeof trading.deleteGroup).toBe('function');
    // @ts-expect-error nor its limit's update
    expect(typeof trading.updateGroupLimit).toBe('function');
  });
  it('is refused locally before the writer: synthetic, no key, a bad group ID, account or limit; a key gone after a lost attempt is unknown', async () => {
    for (const [s, code] of [[{ synthetic: true }, 'synthetic'], [{ trading: false }, 'no-trading-key']] as [Setup, string][]) {
      const t = setup([], s);
      expect(await t.client.triggerGroup('grp-1')).toEqual({ kind: 'refused', status: 0, code });
      expect(await t.client.updateGroupLimit('grp-1', 200)).toEqual({ kind: 'refused', status: 0, code });
      expect(t.runs).toHaveLength(0);
    }
    const t = setup([]);
    expect(await t.client.deleteGroup('a/b')).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(await t.client.resetGroup('grp-1', { subaccount: 4096 })).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(await t.client.updateGroupLimit('grp-1', 250)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(t.runs).toHaveLength(0);
    const gone = setup(['timeout'], { onSleep: () => void (gone.state.trading = false) });
    expect(await gone.client.triggerGroup('grp-1')).toEqual({ kind: 'unknown' });
  });
});
