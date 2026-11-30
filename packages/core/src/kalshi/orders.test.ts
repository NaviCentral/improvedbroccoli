import { describe, expect, it, vi } from 'vitest';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import {
  createOrderClient,
  GROUP_COST,
  MAX_GROUP_LIMIT,
  type BatchCancelOutcome,
  type CancelOutcome,
  type CreateOutcome,
  type FillReader,
  type OrderClient,
  type OrderGroupAdmin,
  type OrderRequest,
} from './orders';
import { Priority, TokenBucket } from './rate-limiter';
import type { PriorityWriter, WritePriority } from './priority-writer';

const KEY_ID = 'KEYID-SECRET-0001';
const READ_KEY_ID = 'READKEYID-SECRET-0002';
const SIG = 'SIGNATURE-SECRET-VALUE';
const signer = { kind: 'ed25519' as const, sign: () => SIG };
const tradingKey = { signer, keyId: KEY_ID };
const readKey = { signer, keyId: READ_KEY_ID };
const PROD = KALSHI_BASE_URLS.production;
const BASE_PATH = '/trade-api/v2';

type Reply = { status: number; body?: unknown; raw?: string } | 'timeout' | 'network' | 'redirect' | 'text-fails' | 'text-fails-201';
type Seen = { url: string; path: string; method: string; headers: Record<string, string>; body: unknown; rawBody: string | undefined; redirect: string; signal: boolean };

function ok(body: unknown, status = 200): Reply {
  return { status, body };
}
const ERR = (code: string, status: number, details: unknown = 'SECRET-DETAILS'): Reply => ({ status, body: { error: { code, message: 'SECRET-MESSAGE', details } } });

const REQUEST: OrderRequest = {
  ticker: 'KXTEST-26NOV17-T50',
  bookSide: 'bid',
  yesPrice: 5600,
  count: 100,
  timeInForce: 'good_till_canceled',
  postOnly: true,
  reduceOnly: false,
  cancelOrderOnPause: true,
  clientOrderId: '3f2c8e1a-0b7d-4c52-9a6e-1d2f3a4b5c6d',
  subaccount: 0,
};
const CREATED = { order_id: 'ord-1', client_order_id: REQUEST.clientOrderId, fill_count: '0.00', remaining_count: '1.00', ts_ms: 1_700_000_000_000 };
const ORDER = {
  order_id: 'ord-1',
  client_order_id: 'cid-1',
  ticker: 'KXTEST-26NOV17-T50',
  book_side: 'bid',
  status: 'resting',
  yes_price_dollars: '0.5600',
  fill_count_fp: '0.00',
  remaining_count_fp: '1.00',
  initial_count_fp: '1.00',
  order_group_id: 'grp-1',
};

interface Setup {
  environment?: 'production';
  synthetic?: boolean;
  baseUrl?: string;
  trading?: boolean;
  read?: boolean;
  /** The trading account the client is given. Default: the primary account, 0. */
  account?: () => number | undefined;
  capacity?: number;
  timeoutMs?: number;
  /** Runs inside the writer, after the queue wait and before the task: what happens while a write waits. */
  onQueued?: () => void;
  /** The writer rejects every run. */
  writerRejects?: boolean;
  /** The signer throws. */
  signerThrows?: boolean;
  /** The client's `ordersAllowed` option (the trading key held for cancels only says false). Absent: not given. */
  ordersAllowed?: () => boolean;
}

function setup(replies: Reply[], s: Setup = {}) {
  const seen: Seen[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const runs: { priority: WritePriority; cost: number }[] = [];
  let throttledCount = 0;
  let succeededCount = 0;
  const state = { trading: s.trading !== false, read: s.read !== false };
  const useSigner = s.signerThrows
    ? {
        kind: 'ed25519' as const,
        sign: (): string => {
          throw new Error('no signature');
        },
      }
    : signer;
  const writer: PriorityWriter = {
    run: async (priority, cost, task) => {
      if (s.writerRejects) throw new Error('the writer is stopped');
      runs.push({ priority, cost });
      s.onQueued?.();
      return task();
    },
    throttled: () => void (throttledCount += 1),
    succeeded: () => void (succeededCount += 1),
    capacity: () => s.capacity ?? 100,
    stop: () => undefined,
  };
  const readLimiter = new TokenBucket({ tokensPerSecond: 1000 });
  const acquire = vi.spyOn(readLimiter, 'acquire');
  const throttledRead = vi.spyOn(readLimiter, 'throttled');
  const succeededRead = vi.spyOn(readLimiter, 'succeeded');
  const client: OrderClient & OrderGroupAdmin & FillReader = createOrderClient({
    environment: s.environment ?? 'production',
    synthetic: s.synthetic ?? false,
    baseUrl: s.baseUrl ?? PROD,
    tradingKey: () => (state.trading ? { signer: useSigner, keyId: KEY_ID } : undefined),
    readKey: () => (state.read ? { signer: useSigner, keyId: READ_KEY_ID } : undefined),
    account: s.account ?? (() => 0),
    ...(s.ordersAllowed === undefined ? {} : { ordersAllowed: s.ordersAllowed }),
    writer,
    readLimiter,
    timeoutMs: s.timeoutMs,
    sleep: async (ms) => void sleeps.push(ms),
    log: (line) => void logs.push(line),
    fetch: async (url, init) => {
      const u = new URL(url);
      let body: unknown;
      try {
        body = init.body === undefined ? undefined : JSON.parse(init.body);
      } catch {
        body = 'unparsed';
      }
      seen.push({ url, path: u.pathname + u.search, method: init.method, headers: init.headers, body, rawBody: init.body, redirect: init.redirect, signal: init.signal instanceof AbortSignal });
      const r = replies.shift() ?? { status: 500, body: {} };
      if (r === 'timeout') throw new DOMException('timed out', 'TimeoutError');
      if (r === 'network') throw new TypeError('fetch failed');
      if (r === 'redirect') throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') });
      if (r === 'text-fails-201') return { status: 201, text: async () => Promise.reject(new Error('reset')) };
      if (r === 'text-fails') return { status: 200, text: async () => Promise.reject(new Error('reset')) };
      return { status: r.status, text: async () => r.raw ?? JSON.stringify(r.body ?? {}) };
    },
  });
  return { client, seen, logs, sleeps, runs, acquire, throttledRead, succeededRead, throttled: () => throttledCount, succeeded: () => succeededCount, state, replies };
}

const sigPresent = (h: Record<string, string>) => typeof h['KALSHI-ACCESS-SIGNATURE'] === 'string' && h['KALSHI-ACCESS-SIGNATURE']!.length > 0;

describe('the address', () => {
  it('takes the production address and a loopback fake', () => {
    expect(() => setup([], { baseUrl: PROD })).not.toThrow();
    expect(() => setup([], { baseUrl: 'http://127.0.0.1:5555/trade-api/v2' })).not.toThrow();
    expect(() => setup([], { baseUrl: `${PROD}/` })).not.toThrow();
  });
  it('throws at construction for the demo address, a look-alike host, plain http to Kalshi, an unreadable address or a query', () => {
    expect(() => setup([], { environment: 'production', baseUrl: 'https://external-api.demo.kalshi.co/trade-api/v2' })).toThrow(/can't use a demo address/);
    expect(() => setup([], { baseUrl: 'https://external-api.demo.kalshi.co.evil.example/trade-api/v2' })).toThrow(/takes only/);
    expect(() => setup([], { baseUrl: 'http://external-api.kalshi.com/trade-api/v2' })).toThrow(/takes only/);
    expect(() => setup([], { baseUrl: 'not a url' })).toThrow(/cannot read/);
    expect(() => setup([], { baseUrl: `${PROD}?x=1` })).toThrow(/takes only/);
  });
  it('throws for an environment that is not production', () => {
    expect(() => setup([], { environment: 'staging' as never })).toThrow(/needs its environment/);
    expect(() => setup([], { environment: 'demo' as never })).toThrow(/needs its environment/);
  });
});

describe('create: the request', () => {
  it('POSTs the exact path and body with the fixed-point texts, taker_at_cross and the trading key', async () => {
    const t = setup([ok(CREATED, 201)]);
    await t.client.create({ ...REQUEST, orderGroupId: 'grp-1' });
    expect(t.seen).toHaveLength(1);
    const s = t.seen[0]!;
    expect(s.method).toBe('POST');
    expect(s.path).toBe(`${BASE_PATH}/portfolio/events/orders`);
    expect(s.body).toEqual({
      ticker: 'KXTEST-26NOV17-T50',
      side: 'bid',
      count: '1.00',
      price: '0.5600',
      time_in_force: 'good_till_canceled',
      self_trade_prevention_type: 'taker_at_cross',
      client_order_id: REQUEST.clientOrderId,
      subaccount: 0,
      post_only: true,
      cancel_order_on_pause: true,
      order_group_id: 'grp-1',
    });
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(sigPresent(s.headers)).toBe(true);
    expect(s.headers['KALSHI-ACCESS-TIMESTAMP']).toMatch(/^\d+$/);
    expect(s.headers['Content-Type']).toBe('application/json');
    expect(s.redirect).toBe('error');
    expect(s.signal).toBe(true);
  });
  it('goes through the writer with priority order and cost 10', async () => {
    const t = setup([ok(CREATED, 201)]);
    await t.client.create(REQUEST);
    expect(t.runs).toEqual([{ priority: 'order', cost: 10 }]);
  });
  it('leaves out the options that are off, and sends reduce_only with immediate_or_cancel', async () => {
    const t = setup([ok(CREATED, 201), ok(CREATED, 201)]);
    await t.client.create({ ...REQUEST, postOnly: false, cancelOrderOnPause: false });
    expect(Object.keys(t.seen[0]!.body as object).sort()).toEqual(['client_order_id', 'count', 'price', 'self_trade_prevention_type', 'side', 'subaccount', 'ticker', 'time_in_force']);
    await t.client.create({ ...REQUEST, bookSide: 'ask', timeInForce: 'immediate_or_cancel', postOnly: false, reduceOnly: true, yesPrice: 1, count: 1 });
    expect(t.seen[1]!.body).toMatchObject({ side: 'ask', time_in_force: 'immediate_or_cancel', reduce_only: true, price: '0.0001', count: '0.01' });
  });
  it('signs timestamp + METHOD + the full path (verified with a recording signer)', async () => {
    const signed: string[] = [];
    const rec = { kind: 'ed25519' as const, sign: (text: string) => (signed.push(text), 'sig') };
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 200, text: async () => JSON.stringify({ reduced_by: '1.00' }) }),
      tradingKey: () => ({ signer: rec, keyId: KEY_ID }),
      readKey: () => ({ signer: rec, keyId: READ_KEY_ID }),
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      now: () => 1_234_567,
      log: () => undefined,
    });
    await client.create(REQUEST);
    await client.cancel('ord-1', 'KXTEST-1');
    await client.batchCancel([{ orderId: 'a', marketTicker: 'KXTEST-1' }]);
    await client.getOrders({ ticker: 'KXTEST-1' });
    expect(signed).toEqual([
      `1234567POST${BASE_PATH}/portfolio/events/orders`,
      `1234567DELETE${BASE_PATH}/portfolio/events/orders/ord-1`,
      `1234567DELETE${BASE_PATH}/portfolio/events/orders/batched`,
      `1234567GET${BASE_PATH}/portfolio/orders`,
    ]);
  });
});

describe('the base address', () => {
  it('drops a trailing slash from the address, in the URL and in the signed path', async () => {
    const t = setup([ok({ reduced_by: '1.00' })], { baseUrl: `${PROD}/` });
    await t.client.cancel('ord-1', 'KX-1');
    expect(t.seen[0]!.url).toBe(`${PROD}/portfolio/events/orders/ord-1?market_ticker=KX-1`);
    const signed: string[] = [];
    const rec = { kind: 'ed25519' as const, sign: (text: string) => (signed.push(text), 'sig') };
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: `${PROD}/`,
      fetch: async () => ({ status: 200, text: async () => JSON.stringify({ reduced_by: '1.00' }) }),
      tradingKey: () => ({ signer: rec, keyId: KEY_ID }),
      readKey: () => undefined,
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      now: () => 7,
      log: () => undefined,
    });
    await client.cancel('ord-1', 'KX-1');
    expect(signed).toEqual([`7DELETE${BASE_PATH}/portfolio/events/orders/ord-1`]);
  });
  it('signs and sends to a loopback fake with no path as given', async () => {
    const t = setup([ok({ reduced_by: '1.00' })], { baseUrl: 'http://127.0.0.1:4321' });
    await t.client.cancel('ord-1', 'KX-1');
    expect(t.seen[0]!.url).toBe('http://127.0.0.1:4321/portfolio/events/orders/ord-1?market_ticker=KX-1');
  });
});

describe('create: the outcome', () => {
  it('a 201 is placed, with the counts and prices in their units', async () => {
    const t = setup([ok({ ...CREATED, fill_count: '0.40', remaining_count: '0.60', average_fill_price: '0.5500', average_fee_paid: '0.0200' }, 201)]);
    expect(await t.client.create(REQUEST)).toEqual({
      kind: 'placed',
      orderId: 'ord-1',
      clientOrderId: REQUEST.clientOrderId,
      fillCount: 40,
      remainingCount: 60,
      averageFillPrice: 5500,
      averageFee: 200,
      tsMs: 1_700_000_000_000,
    });
  });
  it('a 201 without the optional fields leaves them out, and a fully filled one has remaining 0', async () => {
    const t = setup([ok({ order_id: 'o2', fill_count: '1.00', remaining_count: '0.00', ts_ms: 5 }, 201)]);
    const out = (await t.client.create(REQUEST)) as Extract<CreateOutcome, { kind: 'placed' }>;
    expect(out).toEqual({ kind: 'placed', orderId: 'o2', fillCount: 100, remainingCount: 0, tsMs: 5 });
    expect('averageFee' in out).toBe(false);
  });
  it.each([
    ['not JSON', { status: 201, raw: 'oops' }],
    ['no order_id', ok({ ...CREATED, order_id: undefined }, 201)],
    ['an empty order_id', ok({ ...CREATED, order_id: '' }, 201)],
    ['a count that is not a decimal', ok({ ...CREATED, remaining_count: 'abc' }, 201)],
    ['a count with a sign', ok({ ...CREATED, fill_count: '-1.00' }, 201)],
    ['a count finer than 0.01', ok({ ...CREATED, fill_count: '0.001' }, 201)],
    ['an array', ok([], 201)],
  ] as [string, Reply][])('a 201 with %s is unknown', async (_name, reply) => {
    const t = setup([reply]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'unknown' });
  });
  it('a 201 with an average of 6 decimals is placed, rounded to the nearest $0.0001', async () => {
    const t = setup([
      ok({ ...CREATED, average_fill_price: '0.556667', average_fee_paid: '0.014999' }, 201),
      ok({ ...CREATED, average_fill_price: '0.55665', average_fee_paid: '0.0000004' }, 201),
    ]);
    expect(await t.client.create(REQUEST)).toMatchObject({ kind: 'placed', orderId: 'ord-1', averageFillPrice: 5567, averageFee: 150 });
    expect(await t.client.create(REQUEST)).toMatchObject({ kind: 'placed', averageFillPrice: 5567, averageFee: 0 });
  });
  it('an average that does not parse is left out, and never fails the 201; neither does a missing ts_ms or a client order ID that is not text', async () => {
    const t = setup([
      ok({ ...CREATED, average_fill_price: 'x', average_fee_paid: '-1.00' }, 201),
      ok({ ...CREATED, average_fill_price: '1e999', ts_ms: undefined, client_order_id: 5 }, 201),
    ]);
    const a = await t.client.create(REQUEST);
    expect(a).toEqual({ kind: 'placed', orderId: 'ord-1', clientOrderId: REQUEST.clientOrderId, fillCount: 0, remainingCount: 100, tsMs: 1_700_000_000_000 });
    const b = (await t.client.create(REQUEST)) as Extract<CreateOutcome, { kind: 'placed' }>;
    expect(b.kind).toBe('placed');
    expect('averageFillPrice' in b).toBe(false);
    expect('clientOrderId' in b).toBe(false);
    expect(b.tsMs).toBeGreaterThan(1_700_000_000_000); // the client's own clock
  });
  it('a 201 whose body cannot be read is unknown', async () => {
    const t = setup(['text-fails-201']);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
  });
  it('a 200 is not a 201: unknown', async () => {
    const t = setup([ok(CREATED, 200)]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'unknown' });
  });
  it('a 4xx is refused with its status and code', async () => {
    const t = setup([ERR('order_already_exists', 409), ERR('insufficient_balance', 400), ERR('market_not_found', 404), ERR('permission_denied', 403)]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 409, code: 'order_already_exists' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'insufficient_balance' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 404, code: 'market_not_found' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 403, code: 'permission_denied' });
  });
  it('a 429 is refused too_many_requests and slows the writer, even with an empty body', async () => {
    const t = setup([{ status: 429, raw: '' }]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 429, code: 'too_many_requests' });
    expect(t.throttled()).toBe(1);
    expect(t.seen).toHaveLength(1);
  });
  it('other refusals do not slow the writer', async () => {
    const t = setup([ERR('invalid_price', 400)]);
    await t.client.create(REQUEST);
    expect(t.throttled()).toBe(0);
  });
  it('a 401 is unauthorized, whatever the body says', async () => {
    const t = setup([ERR('permission_denied', 401)]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 401, code: 'unauthorized' });
  });
  it('a code that is not in the list is other, as is an unreadable error body', async () => {
    const t = setup([ERR('brand_new_code', 400), { status: 400, raw: '<html>' }, { status: 400, body: { code: 'invalid_order_size' } }]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'other' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'other' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'invalid_order_size' }); // a top-level code for a malformed body
  });
  it('maps every code in the table', async () => {
    const table: [string, number][] = [
      ['order_already_exists', 409], ['trading_is_paused', 409], ['exchange_is_paused', 409], ['market_inactive', 409], ['insufficient_balance', 400],
      ['invalid_order', 400], ['invalid_parameters', 400], ['invalid_price', 400], ['invalid_order_size', 400], ['too_many_open_orders', 400],
      ['exceeded_order_group_contracts_limit', 400], ['too_many_orders_in_batch', 400], ['insufficient_shard_balance', 404], ['market_not_found', 404], ['order_group_not_found', 404],
      ['not_found', 404], ['permission_denied', 403], ['too_many_requests', 429],
    ];
    const t = setup(table.map(([code, status]) => ERR(code, status)));
    for (const [code, status] of table) expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status, code });
  });
  it('invalid_order with details "post only cross" is post_only_cross, and other invalid_order is not', async () => {
    const t = setup([ERR('invalid_order', 400, 'post only cross'), ERR('invalid_order', 400, 'Post-Only Cross'), ERR('invalid_order', 400, 'something else'), ERR('invalid_price', 400, 'post only cross')]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'post_only_cross' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'post_only_cross' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'invalid_order' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'invalid_price' });
  });
  it('post only cross is found in details that are an object too', async () => {
    const t = setup([ERR('invalid_order', 400, { reason: 'post only cross' })]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 400, code: 'post_only_cross' });
  });
  it.each([
    ['a 500', { status: 500, body: {} }],
    ['a 503', { status: 503, raw: 'down' }],
    ['a timeout', 'timeout'],
    ['a network error', 'network'],
    ['a redirect error', 'redirect'],
    ['a 3xx', { status: 302, raw: '' }],
  ] as [string, Reply][])('%s is unknown, with exactly one request (a create is never retried)', async (_name, reply) => {
    const t = setup([reply, ok(CREATED, 201)]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
    expect(t.runs).toHaveLength(1);
  });
  it.each([
    ['a 408 with context_canceled', { status: 408, body: { error: { code: 'context_canceled' } } }],
    ['a bare 408', { status: 408, raw: '' }],
    ['a 400 with internal_server_error', ERR('internal_server_error', 400)],
    ['a 409 with deadline_exceeded', ERR('deadline_exceeded', 409)],
    ['a 404 with context_deadline_exceeded', ERR('context_deadline_exceeded', 404)],
    ['a 403 with service_unavailable', ERR('service_unavailable', 403)],
    ['a 429 with service_unavailable', ERR('service_unavailable', 429)],
    ['a 401 with context_canceled', ERR('context_canceled', 401)],
    ['a 410', { status: 410, body: {} }],
    ['a 418', { status: 418, body: { error: { code: 'invalid_order' } } }],
    ['a 422', { status: 422, body: {} }],
  ] as [string, Reply][])('%s is unknown, not refused (the exchange may still have processed it)', async (_name, reply) => {
    const t = setup([reply, ok(CREATED, 201)]);
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
  });
  it('a 5xx does not slow the writer, and a writer that refuses to run it gives not-sent', async () => {
    const t = setup([{ status: 500 }]);
    await t.client.create(REQUEST);
    expect(t.throttled()).toBe(0);
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 201, text: async () => JSON.stringify(CREATED) }),
      tradingKey: () => tradingKey,
      readKey: () => readKey,
      writer: { run: async () => Promise.reject(new Error('the writer is stopped')), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => undefined,
    });
    expect(await client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
  });
  it('times out after timeoutMs through an abort signal', async () => {
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      timeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
      tradingKey: () => tradingKey,
      readKey: () => readKey,
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => undefined,
    });
    expect(await client.create(REQUEST)).toEqual({ kind: 'unknown' });
  });
});

describe('local refusals', () => {
  const noRequest = (t: ReturnType<typeof setup>) => {
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
  };
  it('a synthetic client refuses every call, and sends nothing', async () => {
    const t = setup([], { synthetic: true });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'synthetic' });
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'refused', status: 0, code: 'synthetic' });
    expect(await t.client.batchCancel([{ orderId: 'o', marketTicker: 'KX-1' }])).toEqual({ kind: 'refused', status: 0, code: 'synthetic' });
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'synthetic' });
    noRequest(t);
  });
  it('a synthetic client refuses before it looks at the keys or the request', async () => {
    const t = setup([], { synthetic: true, trading: false, read: false });
    expect(await t.client.create({ ...REQUEST, ticker: '' })).toMatchObject({ code: 'synthetic' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'synthetic' });
  });
  it('a missing trading key refuses the writes, a missing read key the reads', async () => {
    const t = setup([], { trading: false, read: false });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(await t.client.batchCancel([{ orderId: 'o', marketTicker: 'KX-1' }])).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'no-read-key' });
    noRequest(t);
  });
  it('a trading key alone does not read, and a read key alone does not write', async () => {
    const a = setup([], { read: false });
    expect(await a.client.getOrder('o')).toEqual({ kind: 'failed', code: 'no-read-key' });
    const b = setup([], { trading: false });
    expect(await b.client.create(REQUEST)).toMatchObject({ code: 'no-trading-key' });
  });
  it('a key source that throws counts as no key', async () => {
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => Promise.reject(new Error('never')),
      tradingKey: () => {
        throw new Error('boom');
      },
      readKey: () => {
        throw new Error('boom');
      },
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => undefined,
    });
    expect(await client.create(REQUEST)).toMatchObject({ code: 'no-trading-key' });
    expect(await client.getOrder('o')).toEqual({ kind: 'failed', code: 'no-read-key' });
  });
  it.each<[string, Partial<OrderRequest>]>([
    ['an empty ticker', { ticker: '' }],
    ['a ticker with a space', { ticker: 'KX 1' }],
    ['a ticker with a slash', { ticker: 'KX/1' }],
    ['a price of 0', { yesPrice: 0 }],
    ['a price of 10000', { yesPrice: 10_000 }],
    ['a fractional price', { yesPrice: 55.5 }],
    ['a NaN price', { yesPrice: Number.NaN }],
    ['a count of 0', { count: 0 }],
    ['a negative count', { count: -100 }],
    ['a fractional count', { count: 1.5 }],
    ['an empty client order ID', { clientOrderId: '' }],
    ['a client order ID of 65 characters', { clientOrderId: 'a'.repeat(65) }],
    ['a client order ID with a space', { clientOrderId: 'abc def' }],
    ['a client order ID with a dot', { clientOrderId: 'abc.def' }],
    ['reduce_only without immediate_or_cancel', { reduceOnly: true }],
    ['a side that is neither bid nor ask', { bookSide: 'yes' as never }],
    ['a time in force of fill_or_kill', { timeInForce: 'fill_or_kill' as never }],
    ['a post_only that is not a boolean', { postOnly: 'yes' as never }],
    ['an empty order group ID', { orderGroupId: '' }],
    ['an order group ID with a control character', { orderGroupId: 'a\nb' }],
    ['a count over the ceiling of 10,000 contracts', { count: 1_000_001 }],
    ['a subaccount of -1', { subaccount: -1 }],
    ['a subaccount of 64', { subaccount: 64 }],
    ['a subaccount of 1.5', { subaccount: 1.5 }],
    ['a subaccount of "1" (text)', { subaccount: '1' as never }],
    ['a subaccount of NaN', { subaccount: Number.NaN }],
    ['a subaccount of Infinity', { subaccount: Number.POSITIVE_INFINITY }],
    ['a subaccount of null', { subaccount: null as never }],
    ['no subaccount', { subaccount: undefined as never }],
  ])('refuses %s as bad-request without a request', async (_name, change) => {
    const t = setup([ok(CREATED, 201)]);
    expect(await t.client.create({ ...REQUEST, ...change })).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    noRequest(t);
  });
  it.each([0, 1, 2, 63])('sends the order`s own subaccount, %s, as body.subaccount (not the client`s account)', async (subaccount) => {
    const t = setup([ok(CREATED, 201)], { account: () => 5 });
    expect(await t.client.create({ ...REQUEST, subaccount })).toMatchObject({ kind: 'placed' });
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]!.body).toMatchObject({ subaccount });
  });
  it('does not refuse an order create for the client`s account: undefined, a throw, or another account change nothing', async () => {
    const t = setup([ok(CREATED, 201), ok(CREATED, 201)], {
      account: () => {
        throw new Error('boom');
      },
    });
    expect(await t.client.create({ ...REQUEST, subaccount: 2 })).toMatchObject({ kind: 'placed' });
    const u = setup([ok(CREATED, 201)], { account: () => undefined });
    expect(await u.client.create({ ...REQUEST, subaccount: 2 })).toMatchObject({ kind: 'placed' });
    expect(u.seen[0]!.body).toMatchObject({ subaccount: 2 });
  });
  it('takes a count of exactly the ceiling, and an order group ID of any sane text', async () => {
    const t = setup([ok(CREATED, 201), ok(CREATED, 201)]);
    expect(await t.client.create({ ...REQUEST, count: 1_000_000 })).toMatchObject({ kind: 'placed' });
    expect(t.seen[0]!.body).toMatchObject({ count: '10000.00' });
    expect(await t.client.create({ ...REQUEST, orderGroupId: 'grp.1:a/b c' })).toMatchObject({ kind: 'placed' });
    expect(t.seen[1]!.body).toMatchObject({ order_group_id: 'grp.1:a/b c' });
  });
  it('takes a client order ID of 64 characters from the allowed set, and every allowed character', async () => {
    const t = setup([ok(CREATED, 201), ok(CREATED, 201)]);
    expect(await t.client.create({ ...REQUEST, clientOrderId: 'a'.repeat(64) })).toMatchObject({ kind: 'placed' });
    expect(await t.client.create({ ...REQUEST, clientOrderId: 'aZ09_-:+=/' })).toMatchObject({ kind: 'placed' });
  });
  it('refuses a cancel with a bad order ID or ticker, or an unknown priority', async () => {
    const t = setup([]);
    expect(await t.client.cancel('', 'KX-1')).toMatchObject({ code: 'bad-request' });
    expect(await t.client.cancel('a\nb', 'KX-1')).toMatchObject({ code: 'bad-request' });
    expect(await t.client.cancel('x'.repeat(201), 'KX-1')).toMatchObject({ code: 'bad-request' });
    expect(await t.client.cancel('o', 'K\u0000X')).toMatchObject({ code: 'bad-request' });
    expect(await t.client.cancel('o', '')).toMatchObject({ code: 'bad-request' });
    expect(await t.client.cancel('o', 'KX-1', 'order' as never)).toMatchObject({ code: 'bad-request' });
    noRequest(t);
  });
  it('refuses a batch that is empty as bad-request, one that costs more than the writer holds as too-large, and a malformed entry as bad-request', async () => {
    const t = setup([], { capacity: 10 });
    expect(await t.client.batchCancel([])).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    const six = Array.from({ length: 6 }, (_v, i) => ({ orderId: `o${i}`, marketTicker: 'KX-1' }));
    expect(await t.client.batchCancel(six)).toEqual({ kind: 'refused', status: 0, code: 'too-large' });
    expect(await t.client.batchCancel([{ orderId: '', marketTicker: 'KX-1' }])).toMatchObject({ code: 'bad-request' });
    expect(await t.client.batchCancel([{ orderId: 'o', marketTicker: '' }])).toMatchObject({ code: 'bad-request' });
    expect(await t.client.batchCancel([{ orderId: 'o\n', marketTicker: 'KX-1' }])).toMatchObject({ code: 'bad-request' });
    expect(await t.client.batchCancel([{ orderId: 'o'.repeat(201), marketTicker: 'KX-1' }])).toMatchObject({ code: 'bad-request' });
    expect(await t.client.batchCancel([null as never])).toMatchObject({ code: 'bad-request' });
    noRequest(t);
  });
  it('drops a repeated order ID silently, keeping the first, and costs only the entries kept', async () => {
    const t = setup([ok({ orders: [{ order_id: 'o', reduced_by: '1.00' }, { order_id: 'p', reduced_by: '2.00' }] })], { capacity: 4 });
    const out = await t.client.batchCancel([
      { orderId: 'o', marketTicker: 'KX-1' },
      { orderId: 'o', marketTicker: 'KX-9' },
      { orderId: 'p', marketTicker: 'KX-2' },
      { orderId: 'p', marketTicker: 'KX-2' },
    ]);
    expect(out).toEqual({ kind: 'done', results: [{ orderId: 'o', kind: 'canceled', reducedBy: 100 }, { orderId: 'p', kind: 'canceled', reducedBy: 200 }] });
    expect(t.seen[0]!.body).toEqual({ orders: [{ order_id: 'o', market_ticker: 'KX-1' }, { order_id: 'p', market_ticker: 'KX-2' }] });
    expect(t.runs).toEqual([{ priority: 'cancel', cost: 4 }]);
  });
  it('takes any sane order ID and ticker on the kill path (no pattern), and encodes them in the path', async () => {
    const t = setup([ok({ reduced_by: '1.00' }), ok({ orders: [{ order_id: 'a.b:c d/e', reduced_by: '1.00' }] })]);
    expect(await t.client.cancel('ord.1:x y/z', 'KX 1.2')).toEqual({ kind: 'canceled', reducedBy: 100 });
    expect(t.seen[0]!.path).toBe(`${BASE_PATH}/portfolio/events/orders/ord.1%3Ax%20y%2Fz?market_ticker=KX%201.2`);
    expect(await t.client.batchCancel([{ orderId: 'a.b:c d/e', marketTicker: 'KX 1.2' }], 'kill')).toMatchObject({ kind: 'done' });
    expect(t.seen[1]!.body).toEqual({ orders: [{ order_id: 'a.b:c d/e', market_ticker: 'KX 1.2' }] });
  });
  it('takes a batch that costs exactly the writer capacity', async () => {
    const t = setup([ok({ orders: Array.from({ length: 5 }, (_v, i) => ({ order_id: `o${i}`, reduced_by: '1.00' })) })], { capacity: 10 });
    const five = Array.from({ length: 5 }, (_v, i) => ({ orderId: `o${i}`, marketTicker: 'KX-1' }));
    expect(await t.client.batchCancel(five)).toMatchObject({ kind: 'done' });
    expect(t.runs).toEqual([{ priority: 'cancel', cost: 10 }]);
  });
  it('refuses a read with a bad query or order ID without a request', async () => {
    const t = setup([]);
    for (const q of [{ ticker: '' }, { ticker: 'a\nb' }, { ticker: 'x'.repeat(201) }, { status: 'open' as never }, { minTs: -1 }, { minTs: 1.5 }, { limit: 0 }, { limit: 1001 }, { limit: 2.5 }]) {
      expect(await t.client.getOrders(q)).toEqual({ kind: 'failed', code: 'bad-request' });
    }
    expect(await t.client.getOrder('')).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(await t.client.getOrder('a\nb')).toEqual({ kind: 'failed', code: 'bad-request' });
    noRequest(t);
    expect(t.acquire).not.toHaveBeenCalled();
  });
});

describe('cancel', () => {
  it('DELETEs the order with its market ticker in the query and returns reducedBy', async () => {
    const t = setup([ok({ order_id: 'ord-1', client_order_id: 'c', reduced_by: '0.60', ts_ms: 1 })]);
    expect(await t.client.cancel('ord-1', 'KXTEST-26NOV17-T50')).toEqual({ kind: 'canceled', reducedBy: 60 });
    const s = t.seen[0]!;
    expect(s.method).toBe('DELETE');
    expect(s.path).toBe(`${BASE_PATH}/portfolio/events/orders/ord-1?market_ticker=KXTEST-26NOV17-T50`);
    expect(s.rawBody).toBeUndefined();
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(sigPresent(s.headers)).toBe(true);
    expect(s.redirect).toBe('error');
    expect(t.runs).toEqual([{ priority: 'cancel', cost: 2 }]);
  });
  it('uses the given priority', async () => {
    const t = setup([ok({ reduced_by: '1.00' })]);
    await t.client.cancel('o', 'KX-1', 'kill');
    expect(t.runs).toEqual([{ priority: 'kill', cost: 2 }]);
  });
  it('a 200 whose reduced_by cannot be read is unknown', async () => {
    const t = setup([ok({ order_id: 'o' }), { status: 200, raw: 'x' }]);
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
  });
  it('a 404 (or a not_found code) is its own outcome, not-found, without a retry', async () => {
    const t = setup([{ status: 404, raw: '' }, ERR('not_found', 404), ERR('not_found', 400)]);
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'not-found' });
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'not-found' });
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'not-found' });
    expect(t.seen).toHaveLength(3);
  });
  it('insufficient_shard_balance on a cancel is unknown, without a retry', async () => {
    const t = setup([ERR('insufficient_shard_balance', 404)]);
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
  });
  it('another 4xx is refused with its code, without a retry', async () => {
    const t = setup([ERR('permission_denied', 403)]);
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'refused', status: 403, code: 'permission_denied' });
    expect(t.seen).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
  });
  it('retries a 429, a 5xx, a timeout and a network error, 500 ms and then 1 s apart, and succeeds', async () => {
    const t = setup([{ status: 429 }, 'timeout', ok({ reduced_by: '1.00' })]);
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'canceled', reducedBy: 100 });
    expect(t.seen).toHaveLength(3);
    expect(t.sleeps).toEqual([500, 1000]);
    expect(t.runs).toHaveLength(3); // each attempt pays the writer
    const u = setup([{ status: 503 }, 'network', ok({ reduced_by: '1.00' })]);
    expect(await u.client.cancel('o', 'KX-1')).toEqual({ kind: 'canceled', reducedBy: 100 });
  });
  it('gives up after 3 attempts: unknown', async () => {
    for (const reply of [{ status: 500 }, 'timeout', 'network', { status: 429 }] as Reply[]) {
      const t = setup([reply, reply, reply, ok({ reduced_by: '1.00' })]);
      expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
      expect(t.seen).toHaveLength(3);
      expect(t.sleeps).toEqual([500, 1000]);
    }
  });
  it('calls throttled on each 429, and not on a 5xx', async () => {
    const t = setup([{ status: 429 }, { status: 429 }, { status: 500 }]);
    await t.client.cancel('o', 'KX-1');
    expect(t.throttled()).toBe(2);
  });
  it('a 429 that ends the retries is unknown, not refused', async () => {
    const t = setup([{ status: 429 }, { status: 429 }, { status: 429 }]);
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
  });
  it('does not retry a redirect: unknown at once', async () => {
    const t = setup(['redirect', ok({ reduced_by: '1.00' })]);
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
  });
  it('a 404 after a lost attempt is unknown (the lost one may have canceled it), but after a 429 it is not-found', async () => {
    const lost = setup(['timeout', { status: 404 }]);
    expect(await lost.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
    const slowed = setup([{ status: 429 }, { status: 404 }]);
    expect(await slowed.client.cancel('o', 'KX-1')).toEqual({ kind: 'not-found' });
    const other = setup([{ status: 500 }, ERR('permission_denied', 403)]);
    expect(await other.client.cancel('o', 'KX-1')).toEqual({ kind: 'refused', status: 403, code: 'permission_denied' });
  });
  it('a 408 or an unknown-outcome code is no answer: retried, lost, and unknown after 3 attempts', async () => {
    for (const reply of [{ status: 408, body: { error: { code: 'context_canceled' } } }, { status: 408, raw: '' }, ERR('internal_server_error', 400), ERR('deadline_exceeded', 409), ERR('service_unavailable', 404)] as Reply[]) {
      const t = setup([reply, reply, reply, ok({ reduced_by: '1.00' })]);
      expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
      expect(t.seen).toHaveLength(3);
      expect(t.sleeps).toEqual([500, 1000]);
    }
    const u = setup([{ status: 408, raw: '' }, ok({ reduced_by: '1.00' })]);
    expect(await u.client.cancel('o', 'KX-1')).toEqual({ kind: 'canceled', reducedBy: 100 });
    expect(u.seen).toHaveLength(2);
  });
  it('a 404 after a 408 or an unknown-outcome code is unknown, not not-found', async () => {
    for (const first of [{ status: 408, body: { error: { code: 'context_canceled' } } }, ERR('internal_server_error', 400)] as Reply[]) {
      const t = setup([first, { status: 404 }]);
      expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
      expect(t.seen).toHaveLength(2);
    }
  });
  it('encodes the order ID and the ticker', async () => {
    const t = setup([ok({ reduced_by: '1.00' })]);
    await t.client.cancel('ord-1', 'KX.T-1');
    expect(t.seen[0]!.path).toBe(`${BASE_PATH}/portfolio/events/orders/ord-1?market_ticker=KX.T-1`);
  });
});

describe('batch cancel', () => {
  const entries = [
    { orderId: 'o1', marketTicker: 'KX-1' },
    { orderId: 'o2', marketTicker: 'KX-2' },
    { orderId: 'o3', marketTicker: 'KX-3' },
  ];
  it('DELETEs /batched with the orders in the body, at cost 2 each, and maps each entry', async () => {
    const t = setup([
      ok({
        orders: [
          { order_id: 'o1', reduced_by: '1.50', client_order_id: 'c1', ts_ms: 5 },
          { order_id: 'o2', reduced_by: '0.00', error: { code: 'not_found', message: 'SECRET-MESSAGE', details: 'SECRET-DETAILS' } },
          { order_id: 'o3', reduced_by: '0.00', error: { code: 'timeout', message: 'SECRET-MESSAGE' } },
        ],
      }),
    ]);
    const out = await t.client.batchCancel(entries, 'kill');
    expect(out).toEqual({
      kind: 'done',
      results: [
        { orderId: 'o1', kind: 'canceled', reducedBy: 150 },
        { orderId: 'o2', kind: 'not-found' },
        { orderId: 'o3', kind: 'unknown' },
      ],
    });
    const s = t.seen[0]!;
    expect(s.method).toBe('DELETE');
    expect(s.path).toBe(`${BASE_PATH}/portfolio/events/orders/batched`);
    expect(s.body).toEqual({ orders: [{ order_id: 'o1', market_ticker: 'KX-1' }, { order_id: 'o2', market_ticker: 'KX-2' }, { order_id: 'o3', market_ticker: 'KX-3' }] });
    expect(s.headers['Content-Type']).toBe('application/json');
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(sigPresent(s.headers)).toBe(true);
    expect(s.redirect).toBe('error');
    expect(t.runs).toEqual([{ priority: 'kill', cost: 6 }]);
  });
  it('maps an entry error without a code, with a code not on the list, or a missing entry, to unknown; a code on the list is refused', async () => {
    const t = setup([
      ok({
        orders: [
          { order_id: 'o1', error: { message: 'm' } },
          { order_id: 'o2', error: 'text' },
          // o3 is missing from the answer
        ],
      }),
      ok({ orders: [{ order_id: 'o1', error: { code: 'invalid_order_size' } }, { order_id: 'o2', error: { code: 'brand_new' } }, { order_id: 'o3', reduced_by: 'x' }] }),
    ]);
    expect(await t.client.batchCancel(entries)).toEqual({
      kind: 'done',
      results: [{ orderId: 'o1', kind: 'unknown' }, { orderId: 'o2', kind: 'unknown' }, { orderId: 'o3', kind: 'unknown' }],
    });
    expect(await t.client.batchCancel(entries)).toEqual({
      kind: 'done',
      results: [{ orderId: 'o1', kind: 'refused', code: 'invalid_order_size' }, { orderId: 'o2', kind: 'unknown' }, { orderId: 'o3', kind: 'unknown' }],
    });
  });
  it('matches entries by order ID, whatever the order of the answer', async () => {
    const t = setup([ok({ orders: [{ order_id: 'o2', reduced_by: '2.00' }, { order_id: 'o1', reduced_by: '1.00' }, { order_id: 'o3', reduced_by: '3.00' }] })]);
    const out = (await t.client.batchCancel(entries)) as Extract<BatchCancelOutcome, { kind: 'done' }>;
    expect(out.results.map((r) => [r.orderId, r.kind === 'canceled' ? r.reducedBy : -1])).toEqual([['o1', 100], ['o2', 200], ['o3', 300]]);
  });
  it('a 200 without an orders list or with a body that is not JSON is unknown', async () => {
    const t = setup([ok({}), { status: 200, raw: 'x' }]);
    expect(await t.client.batchCancel(entries)).toEqual({ kind: 'unknown' });
    expect(await t.client.batchCancel(entries)).toEqual({ kind: 'unknown' });
  });
  it('a 4xx is refused whole, with its code and without a retry (too_many_orders_in_batch included)', async () => {
    const t = setup([ERR('too_many_orders_in_batch', 400), ERR('permission_denied', 403)]);
    expect(await t.client.batchCancel(entries)).toEqual({ kind: 'refused', status: 400, code: 'too_many_orders_in_batch' });
    expect(await t.client.batchCancel(entries)).toEqual({ kind: 'refused', status: 403, code: 'permission_denied' });
    expect(t.seen).toHaveLength(2);
  });
  it('retries a 429, a 5xx, a timeout and a network error, up to 3 attempts, and calls throttled on a 429', async () => {
    const t = setup([{ status: 429 }, 'network', ok({ orders: [{ order_id: 'o1', reduced_by: '1.00' }] })]);
    expect(await t.client.batchCancel([entries[0]!])).toMatchObject({ kind: 'done' });
    expect(t.seen).toHaveLength(3);
    expect(t.sleeps).toEqual([500, 1000]);
    expect(t.throttled()).toBe(1);
    expect(t.runs).toEqual([{ priority: 'cancel', cost: 2 }, { priority: 'cancel', cost: 2 }, { priority: 'cancel', cost: 2 }]);
    const u = setup([{ status: 500 }, 'timeout', { status: 502 }]);
    expect(await u.client.batchCancel(entries)).toEqual({ kind: 'unknown' });
    expect(u.seen).toHaveLength(3);
  });
  it('after a lost attempt a not_found entry is unknown, and a whole 404 is unknown', async () => {
    const t = setup(['timeout', ok({ orders: [{ order_id: 'o1', error: { code: 'not_found' } }, { order_id: 'o2', error: { code: 'permission_denied' } }] })]);
    expect(await t.client.batchCancel(entries.slice(0, 2))).toEqual({ kind: 'done', results: [{ orderId: 'o1', kind: 'unknown' }, { orderId: 'o2', kind: 'refused', code: 'permission_denied' }] });
    const u = setup([{ status: 500 }, { status: 404 }]);
    expect(await u.client.batchCancel(entries)).toEqual({ kind: 'unknown' });
  });
  it('a 408 or an unknown-outcome code is no answer: retried, lost, and unknown after 3 attempts; a 404 after one is unknown', async () => {
    for (const reply of [{ status: 408, body: { error: { code: 'context_canceled' } } }, { status: 408, raw: '' }, ERR('internal_server_error', 400)] as Reply[]) {
      const t = setup([reply, reply, reply, ok({ orders: [{ order_id: 'o1', reduced_by: '1.00' }] })]);
      expect(await t.client.batchCancel(entries)).toEqual({ kind: 'unknown' });
      expect(t.seen).toHaveLength(3);
      expect(t.sleeps).toEqual([500, 1000]);
    }
    for (const first of [{ status: 408, raw: '' }, ERR('internal_server_error', 400)] as Reply[]) {
      const u = setup([first, { status: 404 }]);
      expect(await u.client.batchCancel(entries)).toEqual({ kind: 'unknown' });
      const v = setup([first, ok({ orders: [{ order_id: 'o1', error: { code: 'not_found' } }] })]);
      expect(await v.client.batchCancel([entries[0]!])).toEqual({ kind: 'done', results: [{ orderId: 'o1', kind: 'unknown' }] });
    }
  });
  it('an entry error of insufficient_shard_balance is unknown, and so is a whole one; a not_found entry with no lost attempt is not-found', async () => {
    const t = setup([
      ok({ orders: [{ order_id: 'o1', error: { code: 'insufficient_shard_balance' } }, { order_id: 'o2', error: { code: 'not_found' } }, { order_id: 'o3', error: { code: 'service_unavailable' } }] }),
      ERR('insufficient_shard_balance', 404),
    ]);
    expect(await t.client.batchCancel(entries)).toEqual({ kind: 'done', results: [{ orderId: 'o1', kind: 'unknown' }, { orderId: 'o2', kind: 'not-found' }, { orderId: 'o3', kind: 'unknown' }] });
    expect(await t.client.batchCancel(entries)).toEqual({ kind: 'unknown' });
  });
});

describe('reads', () => {
  it('getOrders sends the filters in the query, signs with the read key and takes 10 tokens at interactive priority', async () => {
    const t = setup([ok({ orders: [ORDER], cursor: 'next' })]);
    const out = await t.client.getOrders({ ticker: 'KXTEST-26NOV17-T50', status: 'resting', minTs: 1_700_000_000, cursor: 'abc', limit: 200 });
    expect(out).toEqual({
      kind: 'ok',
      cursor: 'next',
      skipped: 0,
      orders: [
        {
          orderId: 'ord-1',
          clientOrderId: 'cid-1',
          ticker: 'KXTEST-26NOV17-T50',
          bookSide: 'bid',
          status: 'resting',
          yesPrice: 5600,
          fillCount: 0,
          remainingCount: 100,
          initialCount: 100,
          orderGroupId: 'grp-1',
        },
      ],
    });
    const s = t.seen[0]!;
    expect(s.method).toBe('GET');
    expect(s.path).toBe(`${BASE_PATH}/portfolio/orders?ticker=KXTEST-26NOV17-T50&status=resting&min_ts=1700000000&cursor=abc&limit=200`);
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
    expect(sigPresent(s.headers)).toBe(true);
    expect(s.rawBody).toBeUndefined();
    expect(s.redirect).toBe('error');
    expect(t.acquire).toHaveBeenCalledWith(10, 0);
    expect(t.succeededRead).toHaveBeenCalledTimes(1);
    expect(t.runs).toEqual([]); // reads do not use the write bucket
  });
  it('getOrders with no filters has no query, and an empty or missing cursor is ""', async () => {
    const t = setup([ok({ orders: [] }), ok({ orders: [], cursor: '' })]);
    expect(await t.client.getOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
    expect(t.seen[0]!.path).toBe(`${BASE_PATH}/portfolio/orders`);
    expect(await t.client.getOrders({ cursor: '' })).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
    expect(t.seen[1]!.path).toBe(`${BASE_PATH}/portfolio/orders`);
  });
  it('getOrders sends eventTicker as event_ticker and subaccount as subaccount, 0 included, and neither when absent', async () => {
    const t = setup([ok({ orders: [] }), ok({ orders: [] }), ok({ orders: [] }), ok({ orders: [] })]);
    await t.client.getOrders({ eventTicker: 'KXTEST-26NOV17', subaccount: 3 });
    expect(t.seen[0]!.path).toBe(`${BASE_PATH}/portfolio/orders?event_ticker=KXTEST-26NOV17&subaccount=3`);
    await t.client.getOrders({ subaccount: 0 });
    expect(t.seen[1]!.path).toBe(`${BASE_PATH}/portfolio/orders?subaccount=0`);
    await t.client.getOrders({ eventTicker: 'KXTEST-26NOV17' });
    expect(t.seen[2]!.path).toBe(`${BASE_PATH}/portfolio/orders?event_ticker=KXTEST-26NOV17`);
    await t.client.getOrders({ ticker: 'KXTEST-26NOV17-T50', status: 'resting', subaccount: 63 });
    expect(t.seen[3]!.path).toBe(`${BASE_PATH}/portfolio/orders?ticker=KXTEST-26NOV17-T50&status=resting&subaccount=63`);
    for (const s of t.seen) expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
  });
  it('refuses a getOrders eventTicker or subaccount that is bad, without a request', async () => {
    const t = setup([]);
    const bad = [
      { eventTicker: '' },
      { eventTicker: 'a,b' },
      { eventTicker: 'KXTEST-1,KXTEST-2' },
      { eventTicker: 'a\nb' },
      { eventTicker: 'x'.repeat(201) },
      { eventTicker: 5 as never },
      { subaccount: -1 },
      { subaccount: 64 },
      { subaccount: 1.5 },
      { subaccount: Number.NaN },
      { subaccount: Number.POSITIVE_INFINITY },
      { subaccount: '1' as never },
      { eventTicker: 'KXTEST-26NOV17', subaccount: 64 },
      { eventTicker: 'a,b', subaccount: 1 },
    ];
    for (const q of bad) {
      expect(await t.client.getOrders(q), JSON.stringify(q)).toEqual({ kind: 'failed', code: 'bad-request' });
    }
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    expect(t.acquire).not.toHaveBeenCalled();
  });
  it('getOrder GETs the order, signs with the read key and takes 2 tokens', async () => {
    const t = setup([ok({ order: { ...ORDER, status: 'executed', fill_count_fp: '1.00', remaining_count_fp: '0.00', order_group_id: undefined, client_order_id: undefined } })]);
    const out = await t.client.getOrder('ord-1');
    expect(out).toEqual({
      kind: 'ok',
      order: { orderId: 'ord-1', clientOrderId: '', ticker: 'KXTEST-26NOV17-T50', bookSide: 'bid', status: 'executed', yesPrice: 5600, fillCount: 100, remainingCount: 0, initialCount: 100 },
    });
    const s = t.seen[0]!;
    expect(s.method).toBe('GET');
    expect(s.path).toBe(`${BASE_PATH}/portfolio/orders/ord-1`);
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
    expect(t.acquire).toHaveBeenCalledWith(2, 0);
  });
  it('getOrder: a 404 is not-found, without a retry', async () => {
    const t = setup([{ status: 404, raw: '' }]);
    expect(await t.client.getOrder('ord-1')).toEqual({ kind: 'not-found' });
    expect(t.seen).toHaveLength(1);
  });
  it('a 404 on getOrders is a failure not_found; another 4xx fails at once with its code', async () => {
    const t = setup([{ status: 404 }, ERR('permission_denied', 403), { status: 401 }]);
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'not_found' });
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'permission_denied' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'unauthorized' });
    expect(t.seen).toHaveLength(3);
    expect(t.sleeps).toEqual([]);
  });
  it('retries a 429, a 5xx, a network error and a body that cannot be read, with backoff, and slows the limiter on a 429', async () => {
    const t = setup([{ status: 429 }, { status: 503 }, 'network', 'text-fails', ok({ orders: [], cursor: '' })]);
    expect(await t.client.getOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
    expect(t.seen).toHaveLength(5);
    expect(t.sleeps).toEqual([500, 1000, 2000, 4000]);
    expect(t.throttledRead).toHaveBeenCalledTimes(1);
    expect(t.acquire).toHaveBeenCalledTimes(5);
  });
  it('gives up after 5 attempts: failed, with too_many_requests after a 429 and other otherwise', async () => {
    const t = setup(Array.from({ length: 5 }, () => ({ status: 429 }) as Reply));
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'too_many_requests' });
    expect(t.seen).toHaveLength(5);
    const u = setup(Array.from({ length: 5 }, () => ({ status: 500 }) as Reply));
    expect(await u.client.getOrders({})).toEqual({ kind: 'failed', code: 'other' });
    const v = setup(Array.from({ length: 5 }, () => 'timeout' as Reply));
    expect(await v.client.getOrders({})).toEqual({ kind: 'failed', code: 'other' });
  });
  it('does not retry a redirect', async () => {
    const t = setup(['redirect', ok({ orders: [] })]);
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'other' });
    expect(t.seen).toHaveLength(1);
  });
  it.each([
    ['not JSON', { status: 200, raw: 'x' }],
    ['no orders list', ok({ cursor: '' })],
    ['a cursor that is not a string', ok({ orders: [], cursor: 5 })],
  ] as [string, Reply][])('a read with %s is unreadable', async (_name, reply) => {
    const t = setup([reply, reply]);
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(t.seen).toHaveLength(1);
  });
  it.each([
    ['an order without an ID', { ...ORDER, order_id: undefined }],
    ['an order without a ticker', { ...ORDER, ticker: undefined }],
    ['an order with an empty ticker', { ...ORDER, ticker: '' }],
    ['an order group ID that is a number', { ...ORDER, order_group_id: 5 }],
    ['an order with another side', { ...ORDER, book_side: 'yes' }],
    ['an order with another status', { ...ORDER, status: 'pending' }],
    ['a price that is not a decimal', { ...ORDER, yes_price_dollars: 'x' }],
    ['a price finer than $0.0001', { ...ORDER, yes_price_dollars: '0.56001' }],
    ['a negative count', { ...ORDER, fill_count_fp: '-1.00' }],
    ['a count finer than 0.01', { ...ORDER, remaining_count_fp: '1.001' }],
    ['a missing count', { ...ORDER, initial_count_fp: undefined }],
    ['a client order ID that is a number', { ...ORDER, client_order_id: 5 }],
    ['something that is not an object', 'x'],
  ])('getOrders reports an order with %s as skipped, and returns the others', async (_name, bad) => {
    const t = setup([ok({ orders: [bad, { ...ORDER, order_id: 'good' }], cursor: 'c' }), ok({ orders: [bad] })]);
    const out = await t.client.getOrders({});
    expect(out).toMatchObject({ kind: 'ok', cursor: 'c', skipped: 1, orders: [{ orderId: 'good' }] });
    expect(await t.client.getOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 1 });
    expect(t.logs).toEqual(['order get-orders: 1 of 2 orders could not be read', 'order get-orders: 1 of 1 orders could not be read']);
    expect(t.seen).toHaveLength(2);
  });
  it('getOrder with a body that has no order, or a bad one, is unreadable', async () => {
    const t = setup([ok({}), ok({ order: { ...ORDER, status: 'x' } }), { status: 200, raw: 'x' }]);
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'unreadable' });
  });
});

describe('parsing', () => {
  it('reads prices into $0.0001 units and counts into 0.01 units, exactly', async () => {
    const t = setup([
      ok({
        orders: [
          { ...ORDER, yes_price_dollars: '0.0001', fill_count_fp: '0.01', remaining_count_fp: '12.30', initial_count_fp: '12.31' },
          { ...ORDER, order_id: 'o9', yes_price_dollars: '0.9999', fill_count_fp: '1000000.00', remaining_count_fp: '0', initial_count_fp: '1000000' },
        ],
      }),
    ]);
    const out = await t.client.getOrders({});
    expect(out).toMatchObject({
      kind: 'ok',
      orders: [
        { yesPrice: 1, fillCount: 1, remainingCount: 1230, initialCount: 1231 },
        { yesPrice: 9999, fillCount: 100_000_000, remainingCount: 0, initialCount: 100_000_000 },
      ],
    });
  });
  it('takes trailing zeros beyond the unit and a plain JSON number, and refuses an exponent or a count too big to be safe', async () => {
    const t = setup([
      ok({ orders: [{ ...ORDER, yes_price_dollars: '0.560000', fill_count_fp: 1, remaining_count_fp: '0.500', initial_count_fp: '1.5' }] }),
      ok({ orders: [{ ...ORDER, fill_count_fp: '1e2' }] }),
      ok({ orders: [{ ...ORDER, fill_count_fp: '99999999999999999999.00' }] }),
    ]);
    expect(await t.client.getOrders({})).toMatchObject({ kind: 'ok', orders: [{ yesPrice: 5600, fillCount: 100, remainingCount: 50, initialCount: 150 }] });
    expect(await t.client.getOrders({})).toMatchObject({ kind: 'ok', orders: [{ fillCount: 10_000 }] }); // toPlainDecimal reads an exponent exactly
    expect(await t.client.getOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 1 });
  });
  it('keeps an order group ID only when it is not empty', async () => {
    const t = setup([ok({ orders: [{ ...ORDER, order_group_id: '' }, { ...ORDER, order_group_id: null }] })]);
    const out = await t.client.getOrders({});
    expect(out.kind === 'ok' && out.orders.map((o) => 'orderGroupId' in o)).toEqual([false, false]);
  });
});

describe('parsing: the fills\' costs and fees', () => {
  const FIELDS = [
    ['taker_fill_cost_dollars', 'takerFillCost'],
    ['maker_fill_cost_dollars', 'makerFillCost'],
    ['taker_fees_dollars', 'takerFees'],
    ['maker_fees_dollars', 'makerFees'],
  ] as const;
  const MONEY_KEYS = ['takerFillCost', 'makerFillCost', 'takerFees', 'makerFees'];
  /** The order's keys that are one of the four money figures. */
  const moneyKeys = (o: object) => Object.keys(o).filter((k) => MONEY_KEYS.includes(k));

  describe.each(FIELDS)('%s', (wire, key) => {
    it.each([
      ['0.5600', 560_000],
      ['12.345678', 12_345_678],
      ['0', 0],
      ['0.000000', 0],
      ['0.000001', 1],
      ['1', 1_000_000],
      ['1.00', 1_000_000],
      ['0.5600000', 560_000], // zeros beyond the unit
      ['9007199254.740991', Number.MAX_SAFE_INTEGER],
    ])('reads %s as %d units, into %s alone, through getOrders and getOrder', async (text, units) => {
      const t = setup([ok({ orders: [{ ...ORDER, [wire]: text }] }), ok({ order: { ...ORDER, [wire]: text } })]);
      const list = await t.client.getOrders({});
      expect(list).toEqual({ kind: 'ok', orders: [{ ...expectedBase(), [key]: units }], cursor: '', skipped: 0 });
      const one = await t.client.getOrder('ord-1');
      expect(one).toEqual({ kind: 'ok', order: { ...expectedBase(), [key]: units } });
      expect(list.kind === 'ok' && moneyKeys(list.orders[0]!)).toEqual([key]);
    });

    it('a JSON number is read like its text, and an exponent exactly (toPlainDecimal takes both)', async () => {
      const t = setup([ok({ orders: [{ ...ORDER, [wire]: 0.56 }, { ...ORDER, [wire]: '1e2' }, { ...ORDER, [wire]: '1e-6' }, { ...ORDER, [wire]: 3 }] })]);
      const out = await t.client.getOrders({});
      expect(out).toMatchObject({ kind: 'ok', skipped: 0 });
      expect(out.kind === 'ok' && out.orders.map((o) => (o as unknown as Record<string, unknown>)[key])).toEqual([560_000, 100_000_000, 1, 3_000_000]);
    });

    it.each([
      ['absent', undefined],
      ['null', null],
    ])('%s is left out, and the order is still taken, and nothing is logged', async (_name, bad) => {
      const t = setup([ok({ orders: [{ ...ORDER, [wire]: bad }] }), ok({ order: { ...ORDER, [wire]: bad } })]);
      const list = await t.client.getOrders({});
      expect(list).toEqual({ kind: 'ok', orders: [expectedBase()], cursor: '', skipped: 0 });
      expect(list.kind === 'ok' && key in list.orders[0]!).toBe(false);
      const one = await t.client.getOrder('ord-1');
      expect(one).toEqual({ kind: 'ok', order: expectedBase() });
      expect(t.logs).toEqual([]);
    });

    it.each([
      ['text that is not a decimal', 'abc'],
      ['a negative', '-0.01'],
      ['finer than 6 decimals', '0.0000001'],
      ['finer than 6 decimals, in an exponent', '1e-7'],
      ['a number finer than 6 decimals', 1e-7],
      ['empty', ''],
      ['a plus sign', '+1'],
      ['spaces around', ' 1 '],
      ['a bare dot', '.5'],
      ['a dollar sign', '$1.00'],
      ['an unsafe figure', '9007199254.740992'],
      ['an exponent too long to read', '1e999999'],
      ['true', true],
      ['an object', { a: 1 }],
      ['a list', ['1']],
      ['a negative number', -1],
      ['NaN text', 'NaN'],
    ])('%s is left out, and the order is still taken, with the other fields, and one line is logged', async (_name, bad) => {
      const t = setup([ok({ orders: [{ ...ORDER, [wire]: bad }] }), ok({ order: { ...ORDER, [wire]: bad } })]);
      const list = await t.client.getOrders({});
      expect(list).toEqual({ kind: 'ok', orders: [expectedBase()], cursor: '', skipped: 0 });
      expect(list.kind === 'ok' && key in list.orders[0]!).toBe(false);
      const one = await t.client.getOrder('ord-1');
      expect(one).toEqual({ kind: 'ok', order: expectedBase() });
      expect(t.logs).toEqual(['order get-orders: 1 fill costs or fees could not be read', 'order get-order: 1 fill costs or fees could not be read']);
    });

    it('an unreadable one leaves out only itself: the other three are still read', async () => {
      const others = Object.fromEntries(FIELDS.filter(([w]) => w !== wire).map(([w], i) => [w, `0.0${i + 1}`]));
      const t = setup([ok({ orders: [{ ...ORDER, ...others, [wire]: 'abc' }] })]);
      const out = await t.client.getOrders({});
      expect(out).toMatchObject({ kind: 'ok', skipped: 0 });
      const o = out.kind === 'ok' ? (out.orders[0] as unknown as Record<string, unknown>) : {};
      expect(key in o).toBe(false);
      expect(moneyKeys(o)).toHaveLength(3);
      expect(t.logs).toEqual(['order get-orders: 1 fill costs or fees could not be read']);
    });
  });

  it('reads all four together, each into its own key, through getOrders and getOrder', async () => {
    const wire = { taker_fill_cost_dollars: '0.5600', maker_fill_cost_dollars: '12.345678', taker_fees_dollars: '0.000001', maker_fees_dollars: '1' };
    const units = { takerFillCost: 560_000, makerFillCost: 12_345_678, takerFees: 1, makerFees: 1_000_000 };
    const t = setup([ok({ orders: [{ ...ORDER, ...wire }, { ...ORDER, order_id: 'o2' }] }), ok({ order: { ...ORDER, ...wire } })]);
    expect(await t.client.getOrders({})).toEqual({
      kind: 'ok',
      orders: [
        { ...expectedBase(), ...units },
        { ...expectedBase(), orderId: 'o2' },
      ],
      cursor: '',
      skipped: 0,
    });
    expect(await t.client.getOrder('ord-1')).toEqual({ kind: 'ok', order: { ...expectedBase(), ...units } });
  });

  it('keeps a zero as a figure (0, not left out), beside ones that are left out', async () => {
    const t = setup([ok({ orders: [{ ...ORDER, taker_fill_cost_dollars: '0', maker_fill_cost_dollars: null, taker_fees_dollars: '0.00', maker_fees_dollars: 'x' }] })]);
    expect(await t.client.getOrders({})).toEqual({ kind: 'ok', orders: [{ ...expectedBase(), takerFillCost: 0, takerFees: 0 }], cursor: '', skipped: 0 });
  });

  it('an order with none of the four has none of the keys', async () => {
    const t = setup([ok({ orders: [ORDER] })]);
    const out = await t.client.getOrders({});
    expect(out.kind === 'ok' && moneyKeys(out.orders[0]!)).toEqual([]);
  });

  it('a bad figure does not cost the order its other fields (group, prices, counts)', async () => {
    const t = setup([ok({ orders: [{ ...ORDER, taker_fees_dollars: '-1', maker_fees_dollars: '0.07' }] })]);
    expect(await t.client.getOrders({})).toEqual({ kind: 'ok', orders: [{ ...expectedBase(), makerFees: 70_000 }], cursor: '', skipped: 0 });
  });
});

describe('logging: fill costs and fees that could not be read', () => {
  const HIST = (extra: Record<string, unknown> = {}) => ({ ...ORDER, status: 'canceled', created_time: '2023-11-14T22:13:20Z', subaccount_number: 0, ...extra });
  const LINE = (call: string, n: number) => `order ${call}: ${n} fill costs or fees could not be read`;

  it('one unreadable field logs 1, through getOrders', async () => {
    const t = setup([ok({ orders: [{ ...ORDER, taker_fees_dollars: 'abc' }] })]);
    expect(await t.client.getOrders({})).toMatchObject({ kind: 'ok', skipped: 0 });
    expect(t.logs).toEqual(['order get-orders: 1 fill costs or fees could not be read']);
  });
  it('two unreadable fields on one order log 2, in one line', async () => {
    const t = setup([ok({ orders: [{ ...ORDER, taker_fees_dollars: 'abc', maker_fill_cost_dollars: '-1' }] })]);
    expect(await t.client.getOrders({})).toMatchObject({ kind: 'ok', skipped: 0 });
    expect(t.logs).toEqual([LINE('get-orders', 2)]);
  });
  it('all four unreadable on one order log 4', async () => {
    const bad = { taker_fill_cost_dollars: 'a', maker_fill_cost_dollars: 'b', taker_fees_dollars: 'c', maker_fees_dollars: 'd' };
    const t = setup([ok({ orders: [{ ...ORDER, ...bad }] })]);
    expect(await t.client.getOrders({})).toMatchObject({ kind: 'ok', skipped: 0 });
    expect(t.logs).toEqual([LINE('get-orders', 4)]);
  });
  it('one unreadable field on each of two orders of a page log 2, in one line', async () => {
    const t = setup([ok({ orders: [{ ...ORDER, maker_fees_dollars: 'abc' }, { ...ORDER, order_id: 'o2', taker_fill_cost_dollars: '0.0000001' }] })]);
    expect(await t.client.getOrders({})).toMatchObject({ kind: 'ok', skipped: 0, orders: [{ orderId: 'ord-1' }, { orderId: 'o2' }] });
    expect(t.logs).toEqual([LINE('get-orders', 2)]);
  });
  it('each page logs its own line, with its own count', async () => {
    const t = setup([
      ok({ orders: [{ ...ORDER, maker_fees_dollars: 'abc' }], cursor: 'c' }),
      ok({ orders: [{ ...ORDER, maker_fees_dollars: 'abc' }, { ...ORDER, order_id: 'o2', taker_fees_dollars: 'abc' }, { ...ORDER, order_id: 'o3' }] }),
    ]);
    await t.client.getOrders({});
    await t.client.getOrders({});
    expect(t.logs).toEqual([LINE('get-orders', 1), LINE('get-orders', 2)]);
  });
  it('a page with only absent, null and readable figures logs no line', async () => {
    const t = setup([
      ok({ orders: [ORDER, { ...ORDER, order_id: 'o2', taker_fees_dollars: null, maker_fees_dollars: undefined, taker_fill_cost_dollars: '0.5', maker_fill_cost_dollars: '0' }] }),
    ]);
    expect(await t.client.getOrders({})).toMatchObject({ kind: 'ok', skipped: 0 });
    expect(t.logs).toEqual([]);
  });
  it('through getHistoricalOrders, the line is under get-historical-orders', async () => {
    const t = setup([ok({ orders: [HIST({ taker_fees_dollars: 'abc' }), HIST({ order_id: 'o2', maker_fees_dollars: '-0.5' })] }), ok({ orders: [HIST()] })]);
    expect(await t.client.getHistoricalOrders({})).toMatchObject({ kind: 'ok', skipped: 0 });
    expect(await t.client.getHistoricalOrders({})).toMatchObject({ kind: 'ok', skipped: 0 });
    expect(t.logs).toEqual([LINE('get-historical-orders', 2)]);
  });
  it('through getOrder, one unreadable field logs 1 under get-order', async () => {
    const t = setup([ok({ order: { ...ORDER, maker_fill_cost_dollars: 'abc' } })]);
    expect(await t.client.getOrder('ord-1')).toEqual({ kind: 'ok', order: expectedBase() });
    expect(t.logs).toEqual([LINE('get-order', 1)]);
  });
  it('through getOrder, two unreadable fields log 2', async () => {
    const t = setup([ok({ order: { ...ORDER, maker_fill_cost_dollars: 'abc', taker_fees_dollars: '1e-7' } })]);
    expect(await t.client.getOrder('ord-1')).toEqual({ kind: 'ok', order: expectedBase() });
    expect(t.logs).toEqual([LINE('get-order', 2)]);
  });
  it('through getOrder, absent and null fields log nothing', async () => {
    const t = setup([ok({ order: { ...ORDER, maker_fill_cost_dollars: null } })]);
    expect(await t.client.getOrder('ord-1')).toEqual({ kind: 'ok', order: expectedBase() });
    expect(t.logs).toEqual([]);
  });
  it('through getOrder, an order that does not parse logs no fill line (only the failed read)', async () => {
    const t = setup([ok({ order: { ...ORDER, status: 'x', taker_fees_dollars: 'abc' } })]);
    expect(await t.client.getOrder('ord-1')).toMatchObject({ kind: 'failed' });
    expect(t.logs.some((l) => l.includes('fill costs'))).toBe(false);
  });
  it('a page where one order is skipped and another has an unreadable fee logs both lines, the skipped one first', async () => {
    const t = setup([ok({ orders: [{ ...ORDER, ticker: '' }, { ...ORDER, order_id: 'o2', taker_fees_dollars: 'abc' }] })]);
    expect(await t.client.getOrders({})).toMatchObject({ kind: 'ok', skipped: 1, orders: [{ orderId: 'o2' }] });
    expect(t.logs).toEqual(['order get-orders: 1 of 2 orders could not be read', LINE('get-orders', 1)]);
  });
  it('the same through getHistoricalOrders', async () => {
    const t = setup([ok({ orders: [HIST({ ticker: '' }), HIST({ order_id: 'o2', maker_fees_dollars: 'abc' })] })]);
    expect(await t.client.getHistoricalOrders({})).toMatchObject({ kind: 'ok', skipped: 1, orders: [{ orderId: 'o2' }] });
    expect(t.logs).toEqual(['order get-historical-orders: 1 of 2 orders could not be read', LINE('get-historical-orders', 1)]);
  });
  it('the line holds the count and a fixed phrase only, never a figure or a field name', async () => {
    const t = setup([ok({ orders: [{ ...ORDER, taker_fees_dollars: 'secret-1.2345678' }] })]);
    await t.client.getOrders({});
    expect(t.logs.join('\n')).not.toMatch(/secret|1\.2345678|taker|dollars/);
  });
});

/** What ORDER parses to, with no money figures. */
function expectedBase() {
  return {
    orderId: 'ord-1',
    clientOrderId: 'cid-1',
    ticker: 'KXTEST-26NOV17-T50',
    bookSide: 'bid',
    status: 'resting',
    yesPrice: 5600,
    fillCount: 0,
    remainingCount: 100,
    initialCount: 100,
    orderGroupId: 'grp-1',
  };
}

describe('logging', () => {
  it('never holds Kalshi\'s message or details, a key ID, a signature or an order\'s contents, and uses fixed phrases', async () => {
    const t = setup([
      ERR('invalid_order', 400, 'post only cross'), // create 1
      ERR('brand_new_code', 400), // create 2
      { status: 429 }, // create 3
      'timeout', // create 4
      { status: 500 }, // create 5
      ok({ ...CREATED, order_id: undefined }, 201), // create 6
      ERR('not_found', 404), // cancel 1
      ERR('permission_denied', 403), // cancel 2
      ok({ orders: [{ order_id: 'o1', error: { code: 'not_found', message: 'SECRET-MESSAGE', details: 'SECRET-DETAILS' } }] }), // batch
      ERR('permission_denied', 403), // getOrders
      { status: 200, raw: 'SECRET-RAW' }, // getOrder
    ]);
    for (let i = 0; i < 6; i++) await t.client.create(REQUEST);
    await t.client.cancel('ord-1', 'KXTEST-26NOV17-T50');
    await t.client.cancel('ord-1', 'KXTEST-26NOV17-T50');
    await t.client.batchCancel([{ orderId: 'o1', marketTicker: 'KXTEST-26NOV17-T50' }]);
    await t.client.getOrders({ ticker: 'KXTEST-26NOV17-T50' });
    await t.client.getOrder('ord-1');
    await t.client.create({ ...REQUEST, count: 0 });
    expect(t.replies).toEqual([]); // every reply was used by the call it was meant for
    expect(t.logs).toEqual([
      'order create: Kalshi refused it (400, post_only_cross)',
      'order create: Kalshi refused it (400, other)',
      'order create: Kalshi refused it (429, too_many_requests)',
      'order create: no answer; outcome unknown',
      'order create: answer 500; outcome unknown',
      'order create: the answer 201 could not be read; outcome unknown',
      'order cancel: Kalshi says not found (404)',
      'order cancel: Kalshi refused it (403, permission_denied)',
      'order batch-cancel: done, with 0 refused, 1 not found and 0 unknown of 1',
      'order get-orders: read failed (403, permission_denied)',
      'order get-order: read failed (200, unreadable)',
      'order create: refused locally (bad-request)',
    ]);
    const all = t.logs.join('\n');
    for (const secret of ['SECRET', KEY_ID, READ_KEY_ID, SIG, REQUEST.clientOrderId, 'ord-1', 'KXTEST', 'post only cross', 'brand_new_code', 'KALSHI-ACCESS']) {
      expect(all).not.toContain(secret);
    }
    for (const line of t.logs) expect(line).toMatch(/^order (create|cancel|batch-cancel|get-orders|get-order): /);
  });
  it('logs the call, the status and the code for a refusal, and only a listed code (otherwise other)', async () => {
    const t = setup([ERR('invalid_price', 400), ERR('brand_new_code', 400), ERR('invalid_order', 400, 'post only cross')]);
    await t.client.create(REQUEST);
    await t.client.create(REQUEST);
    await t.client.create(REQUEST);
    expect(t.logs).toEqual([
      'order create: Kalshi refused it (400, invalid_price)',
      'order create: Kalshi refused it (400, other)',
      'order create: Kalshi refused it (400, post_only_cross)',
    ]);
  });
  it('logs a local refusal and an unknown outcome, and survives a log that throws', async () => {
    const t = setup(['timeout', { status: 500 }]);
    await t.client.create({ ...REQUEST, count: 0 });
    await t.client.create(REQUEST);
    await t.client.create(REQUEST);
    expect(t.logs).toEqual(['order create: refused locally (bad-request)', 'order create: no answer; outcome unknown', 'order create: answer 500; outcome unknown']);
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 500, text: async () => '' }),
      tradingKey: () => tradingKey,
      readKey: () => readKey,
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => {
        throw new Error('disk full');
      },
    });
    expect(await client.create(REQUEST)).toEqual({ kind: 'unknown' });
  });
  it('a throttled that throws does not break the call', async () => {
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 429, text: async () => '' }),
      tradingKey: () => tradingKey,
      readKey: () => readKey,
      writer: {
        run: (_p, _c, task) => task(),
        throttled: () => {
          throw new Error('x');
        },
        capacity: () => 100,
        succeeded: () => undefined,
        stop: () => undefined,
      },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => undefined,
    });
    expect(await client.create(REQUEST)).toEqual({ kind: 'refused', status: 429, code: 'too_many_requests' });
  });
});

describe('types of outcome stay distinct', () => {
  it('a cancel outcome is one of four kinds', async () => {
    const t = setup([ok({ reduced_by: '1.00' }), { status: 404 }, { status: 500 }, { status: 500 }, { status: 500 }]);
    const kinds: CancelOutcome['kind'][] = [];
    kinds.push((await t.client.cancel('o', 'KX-1')).kind);
    kinds.push((await t.client.cancel('o', 'KX-1')).kind);
    kinds.push((await t.client.cancel('o', 'KX-1')).kind);
    expect(kinds).toEqual(['canceled', 'not-found', 'unknown']);
  });
});

describe('withdrawing a queued create', () => {
  it('asks mayStillSend inside the writer, after the queue wait: false is withdrawn, with no request', async () => {
    let wanted = true;
    const t = setup([ok(CREATED, 201)], { onQueued: () => void (wanted = false) });
    const asked: boolean[] = [];
    const out = await t.client.create(REQUEST, { mayStillSend: () => (asked.push(wanted), wanted) });
    expect(out).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(asked).toEqual([false]);
    expect(t.seen).toEqual([]);
    expect(t.runs).toHaveLength(1);
  });
  it('sends when mayStillSend is true, and when it is not given', async () => {
    const t = setup([ok(CREATED, 201), ok(CREATED, 201)]);
    expect(await t.client.create(REQUEST, { mayStillSend: () => true })).toMatchObject({ kind: 'placed' });
    expect(await t.client.create(REQUEST, {})).toMatchObject({ kind: 'placed' });
    expect(t.seen).toHaveLength(2);
  });
  it('counts a mayStillSend that throws, or answers anything but true, as false', async () => {
    const t = setup([ok(CREATED, 201)]);
    const throwing = (): boolean => {
      throw new Error('x');
    };
    expect(await t.client.create(REQUEST, { mayStillSend: throwing })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(await t.client.create(REQUEST, { mayStillSend: () => undefined as never })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(t.seen).toEqual([]);
  });
});

describe('the key at send time and local failures', () => {
  it('a trading key removed while a create waits means no-trading-key, with no request', async () => {
    const holder: { t?: ReturnType<typeof setup> } = {};
    holder.t = setup([ok(CREATED, 201)], { onQueued: () => void (holder.t!.state.trading = false) });
    expect(await holder.t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(holder.t.seen).toEqual([]);
    expect(holder.t.runs).toHaveLength(1);
  });
  it('the same for a cancel and a batch cancel, which are not retried', async () => {
    const holder: { t?: ReturnType<typeof setup> } = {};
    holder.t = setup([ok({ reduced_by: '1.00' })], { onQueued: () => void (holder.t!.state.trading = false) });
    expect(await holder.t.client.cancel('o', 'KX-1')).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    holder.t.state.trading = true;
    expect(await holder.t.client.batchCancel([{ orderId: 'o', marketTicker: 'KX-1' }])).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(holder.t.seen).toEqual([]);
    expect(holder.t.runs).toHaveLength(2);
  });
  it('a key removed while a retried cancel waits, after a lost attempt, is unknown (the first may have canceled it)', async () => {
    const holder: { t?: ReturnType<typeof setup> } = {};
    let runs = 0;
    holder.t = setup(['timeout', ok({ reduced_by: '1.00' })], {
      onQueued: () => {
        if (++runs === 2) holder.t!.state.trading = false;
      },
    });
    expect(await holder.t.client.cancel('o', 'KX-1')).toEqual({ kind: 'unknown' });
    expect(holder.t.seen).toHaveLength(1);
  });
  it('a writer that rejects the run is not-sent for a create, a cancel and a batch, none retried', async () => {
    const t = setup([ok({ reduced_by: '1.00' })], { writerRejects: true });
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(await t.client.batchCancel([{ orderId: 'o', marketTicker: 'KX-1' }])).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(t.seen).toEqual([]);
    expect(t.sleeps).toEqual([]);
  });
  it('a signer that throws is not-sent, with no request and no retry', async () => {
    const t = setup([ok(CREATED, 201), ok({ reduced_by: '1.00' })], { signerThrows: true });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(await t.client.batchCancel([{ orderId: 'o', marketTicker: 'KX-1' }])).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'not-sent' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'not-sent' });
    expect(t.seen).toEqual([]);
    expect(t.sleeps).toEqual([]);
    expect(t.runs).toHaveLength(3);
  });
});

describe('what the writer is told', () => {
  it('succeeded after a 2xx write, never after a 429, a 408, a 4xx or a 5xx; throttled only after a 429', async () => {
    const good = setup([ok(CREATED, 201)]);
    await good.client.create(REQUEST);
    expect([good.succeeded(), good.throttled()]).toEqual([1, 0]);
    const tooMany = setup([{ status: 429 }]);
    await tooMany.client.create(REQUEST);
    expect([tooMany.succeeded(), tooMany.throttled()]).toEqual([0, 1]);
    for (const reply of [{ status: 500 }, { status: 408, raw: '' }, ERR('invalid_price', 400), 'timeout', 'network'] as Reply[]) {
      const t = setup([reply]);
      await t.client.create(REQUEST);
      expect([t.succeeded(), t.throttled()]).toEqual([0, 0]);
    }
  });
  it('a cancel tells the writer of each attempt: a 429 slows it, a 2xx speeds it up, a 5xx or a 4xx does neither', async () => {
    const t = setup([{ status: 429 }, { status: 500 }, ok({ reduced_by: '1.00' })]);
    await t.client.cancel('o', 'KX-1');
    expect([t.succeeded(), t.throttled()]).toEqual([1, 1]);
    const u = setup([{ status: 500 }, { status: 500 }, { status: 500 }]);
    await u.client.cancel('o', 'KX-1');
    expect([u.succeeded(), u.throttled()]).toEqual([0, 0]);
    const v = setup([{ status: 404 }]);
    await v.client.cancel('o', 'KX-1');
    expect(v.succeeded()).toBe(0);
    const w = setup([ok({ orders: [{ order_id: 'o', reduced_by: '1.00' }] })]);
    await w.client.batchCancel([{ orderId: 'o', marketTicker: 'KX-1' }]);
    expect(w.succeeded()).toBe(1);
  });
  it('a read does not touch the write bucket', async () => {
    const t = setup([ok({ orders: [] }), ok({ order: ORDER })]);
    await t.client.getOrders({});
    await t.client.getOrder('ord-1');
    expect([t.succeeded(), t.throttled()]).toEqual([0, 0]);
  });
  it('a succeeded that throws does not break the call', async () => {
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 201, text: async () => JSON.stringify(CREATED) }),
      tradingKey: () => tradingKey,
      readKey: () => readKey,
      writer: {
        run: (_p, _c, task) => task(),
        throttled: () => undefined,
        succeeded: () => {
          throw new Error('x');
        },
        capacity: () => 100,
        stop: () => undefined,
      },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => undefined,
    });
    expect(await client.create(REQUEST)).toMatchObject({ kind: 'placed' });
  });
});

describe('gaps the mutation run found', () => {
  it('the default timeout is 15 s, and timeoutMs replaces it', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const a = setup([ok(CREATED, 201)]);
      await a.client.create(REQUEST);
      expect(spy).toHaveBeenLastCalledWith(15_000);
      const b = setup([ok(CREATED, 201)], { timeoutMs: 1234 });
      await b.client.create(REQUEST);
      expect(spy).toHaveBeenLastCalledWith(1234);
    } finally {
      spy.mockRestore();
    }
  });
  it.each<[string, unknown]>([
    ['an empty ID', ''],
    ['an ID that is not text', 5],
  ])('a key with %s is no key, for a write and for a read', async (_name, keyId) => {
    const sent: string[] = [];
    const bad = { signer, keyId } as never;
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async (url) => {
        sent.push(url);
        return { status: 200, text: async () => '{}' };
      },
      tradingKey: () => bad,
      readKey: () => bad,
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => undefined,
    });
    expect(await client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(await client.cancel('o', 'KX-1')).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(await client.getOrder('o')).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(sent).toEqual([]);
  });
  it('a read whose limiter refuses it fails as other, with no request, and does not retry', async () => {
    const t = setup([ok({ orders: [] }), ok({ order: ORDER })]);
    t.acquire.mockRejectedValue(new Error('the limiter is stopped'));
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'other' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'other' });
    expect(t.seen).toEqual([]);
    expect(t.acquire).toHaveBeenCalledTimes(2);
    expect(t.logs).toEqual([
      'order get-orders: the read limiter refused it',
      'order get-orders: read failed (0, other)',
      'order get-order: the read limiter refused it',
      'order get-order: read failed (0, other)',
    ]);
  });
  it('a read query that is an array is a bad request, not an empty query', async () => {
    const t = setup([ok({ orders: [] })]);
    expect(await t.client.getOrders([] as never)).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(t.seen).toEqual([]);
  });
  it('production writes go', async () => {
    const t = setup([ok(CREATED, 201), ok({ reduced_by: '1.00' })], { environment: 'production' });
    expect(await t.client.create(REQUEST)).toMatchObject({ kind: 'placed' });
    expect(await t.client.cancel('o', 'KX-1')).toEqual({ kind: 'canceled', reducedBy: 100 });
    expect(t.seen).toHaveLength(2);
  });
});

describe('created time and subaccount in a parsed order', () => {
  const read = async (extra: Record<string, unknown>) => {
    const t = setup([ok({ orders: [{ ...ORDER, ...extra }] })]);
    const out = await t.client.getOrders({});
    if (out.kind !== 'ok') throw new Error('not ok');
    expect(out.skipped).toBe(0);
    return out.orders[0]!;
  };
  it('reads created_time as Unix milliseconds', async () => {
    expect((await read({ created_time: '2023-11-14T22:13:20Z' })).createdTimeMs).toBe(1_700_000_000_000);
    expect((await read({ created_time: '2023-11-14T22:13:20.123Z' })).createdTimeMs).toBe(1_700_000_000_123);
  });
  it('keeps the epoch itself, and drops a time before it', async () => {
    expect((await read({ created_time: '1970-01-01T00:00:00Z' })).createdTimeMs).toBe(0);
    expect('createdTimeMs' in (await read({ created_time: '1969-12-31T23:59:59Z' }))).toBe(false);
  });
  it('reads created_time with an offset as the same instant in UTC, and an offset without a colon too', async () => {
    expect((await read({ created_time: '2023-11-15T00:13:20+02:00' })).createdTimeMs).toBe(1_700_000_000_000);
    expect((await read({ created_time: '2023-11-14T17:13:20.250-0500' })).createdTimeMs).toBe(1_700_000_000_250);
    expect((await read({ created_time: '2023-11-15T00:13+02:00' })).createdTimeMs).toBe(1_700_000_000_000 - 20_000);
  });
  it.each([
    ['missing', undefined],
    ['null', null],
    ['a number', 1_700_000_000_000],
    ['unparseable', 'yesterday-ish'],
    ['empty', ''],
    ['without a zone (it would be read as local time)', '2026-11-18T10:00:00'],
    ['without a zone, with fractions', '2026-11-18T10:00:00.123'],
    ['a bare number-like string', '12'],
    ['a long bare number-like string', '1700000000000'],
    ['a date without a time', '2026-11-18'],
    ['a time that is not a time', '2026-11-18T25:61:00Z'],
    ['padded with a space', ' 2023-11-14T22:13:20Z'],
  ])('leaves createdTimeMs out when created_time is %s, and still takes the order', async (_name, v) => {
    const o = await read({ created_time: v });
    expect('createdTimeMs' in o).toBe(false);
    expect(o.orderId).toBe('ord-1');
  });
  it.each([
    [0, 0],
    [1, 1],
    [63, 63],
  ])('keeps subaccount_number %s', async (n, expected) => {
    const o = await read({ subaccount_number: n });
    expect(o.subaccount).toBe(expected);
  });
  it.each([
    ['64', 64],
    ['-1', -1],
    ['1.5', 1.5],
    ['a string', '3'],
    ['null', null],
    ['missing', undefined],
    ['a huge number', 1e300],
  ])('leaves subaccount out when subaccount_number is %s, and still takes the order', async (_name, v) => {
    const o = await read({ subaccount_number: v });
    expect('subaccount' in o).toBe(false);
    expect(o.orderId).toBe('ord-1');
  });
  it.each([
    [0, 0],
    [2, 2],
    [3, 3],
    [1000, 1000],
  ])('keeps exchange_index %s', async (n, expected) => {
    const o = await read({ exchange_index: n });
    expect(o.exchangeIndex).toBe(expected);
  });
  it.each([
    ['1001', 1001],
    ['-1', -1],
    ['1.5', 1.5],
    ['a string', '2'],
    ['null', null],
    ['missing', undefined],
    ['a huge number', 1e300],
  ])('leaves exchangeIndex out (never a guess) when exchange_index is %s, and still takes the order', async (_name, v) => {
    const o = await read({ exchange_index: v });
    expect('exchangeIndex' in o).toBe(false);
    expect(o.orderId).toBe('ord-1');
  });
  it('getOrder parses them too', async () => {
    const t = setup([ok({ order: { ...ORDER, created_time: '2023-11-14T22:13:20Z', subaccount_number: 2 } })]);
    expect(await t.client.getOrder('ord-1')).toMatchObject({ kind: 'ok', order: { createdTimeMs: 1_700_000_000_000, subaccount: 2 } });
  });
});

describe('historical orders', () => {
  const HIST = (extra: Record<string, unknown> = {}) => ({ ...ORDER, status: 'canceled', created_time: '2023-11-14T22:13:20Z', subaccount_number: 0, ...extra });
  it('GETs /historical/orders with the filters in the query, signs with the read key and takes 10 tokens at interactive priority', async () => {
    const t = setup([ok({ orders: [HIST()], cursor: 'next' })]);
    const out = await t.client.getHistoricalOrders({ minTs: 1_700_000_000, cursor: 'abc', limit: 200 });
    expect(out).toEqual({
      kind: 'ok',
      cursor: 'next',
      skipped: 0,
      orders: [
        {
          orderId: 'ord-1',
          clientOrderId: 'cid-1',
          ticker: 'KXTEST-26NOV17-T50',
          bookSide: 'bid',
          status: 'canceled',
          yesPrice: 5600,
          fillCount: 0,
          remainingCount: 100,
          initialCount: 100,
          orderGroupId: 'grp-1',
          createdTimeMs: 1_700_000_000_000,
          subaccount: 0,
        },
      ],
    });
    const s = t.seen[0]!;
    expect(s.method).toBe('GET');
    expect(s.path).toBe(`${BASE_PATH}/historical/orders?min_ts=1700000000&cursor=abc&limit=200`);
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
    expect(sigPresent(s.headers)).toBe(true);
    expect(s.rawBody).toBeUndefined();
    expect(s.redirect).toBe('error');
    expect(t.acquire).toHaveBeenCalledWith(10, 0);
    expect(t.succeededRead).toHaveBeenCalledTimes(1);
    expect(t.runs).toEqual([]);
  });
  it('sends each filter alone, and keeps a minTs of 0, a limit of 1 or 1000 and a cursor of 2000 characters', async () => {
    const t = setup([ok({ orders: [] }), ok({ orders: [] }), ok({ orders: [] }), ok({ orders: [] })]);
    await t.client.getHistoricalOrders({ minTs: 0 });
    await t.client.getHistoricalOrders({ limit: 1 });
    await t.client.getHistoricalOrders({ limit: 1000 });
    await t.client.getHistoricalOrders({ cursor: 'c'.repeat(2000) });
    expect(t.seen.map((s) => s.path)).toEqual([
      `${BASE_PATH}/historical/orders?min_ts=0`,
      `${BASE_PATH}/historical/orders?limit=1`,
      `${BASE_PATH}/historical/orders?limit=1000`,
      `${BASE_PATH}/historical/orders?cursor=${'c'.repeat(2000)}`,
    ]);
  });
  it('sends ticker as ticker when given, with the other filters, and not when absent', async () => {
    const t = setup([ok({ orders: [] }), ok({ orders: [] }), ok({ orders: [] })]);
    await t.client.getHistoricalOrders({ ticker: 'KXTEST-26NOV17-T50' });
    await t.client.getHistoricalOrders({ ticker: 'KXTEST-26NOV17-T50', minTs: 1_700_000_000, cursor: 'abc', limit: 200 });
    await t.client.getHistoricalOrders({ minTs: 5, limit: 10 });
    expect(t.seen.map((s) => s.path)).toEqual([
      `${BASE_PATH}/historical/orders?ticker=KXTEST-26NOV17-T50`,
      `${BASE_PATH}/historical/orders?ticker=KXTEST-26NOV17-T50&min_ts=1700000000&cursor=abc&limit=200`,
      `${BASE_PATH}/historical/orders?min_ts=5&limit=10`,
    ]);
    for (const s of t.seen) expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
  });
  it('sends subaccount as subaccount when given, 0 included, with the other filters, and not when absent', async () => {
    const t = setup([ok({ orders: [] }), ok({ orders: [] }), ok({ orders: [] }), ok({ orders: [] })]);
    await t.client.getHistoricalOrders({ subaccount: 0 });
    await t.client.getHistoricalOrders({ ticker: 'KXTEST-26NOV17-T50', minTs: 1_700_000_000, cursor: 'abc', limit: 200, subaccount: 0 });
    await t.client.getHistoricalOrders({ subaccount: 63 });
    await t.client.getHistoricalOrders({ minTs: 5 });
    expect(t.seen.map((s) => s.path)).toEqual([
      `${BASE_PATH}/historical/orders?subaccount=0`,
      `${BASE_PATH}/historical/orders?ticker=KXTEST-26NOV17-T50&min_ts=1700000000&cursor=abc&limit=200&subaccount=0`,
      `${BASE_PATH}/historical/orders?subaccount=63`,
      `${BASE_PATH}/historical/orders?min_ts=5`,
    ]);
  });
  it('refuses a bad subaccount as getOrders does, without a request, and without taking a token', async () => {
    const t = setup([]);
    const bad: unknown[] = [-1, 64, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null];
    for (const subaccount of bad) {
      expect(await t.client.getHistoricalOrders({ subaccount } as never), String(subaccount)).toEqual({ kind: 'failed', code: 'bad-request' });
    }
    expect(t.seen).toEqual([]);
    expect(t.acquire).not.toHaveBeenCalled();
  });
  it('refuses a bad ticker as getOrders does, without a request, and without taking a token', async () => {
    const t = setup([]);
    const bad: unknown[] = ['', '.', '..', 'a\nb', 'x'.repeat(201), 5, null];
    for (const ticker of bad) {
      expect(await t.client.getOrders({ ticker } as never), String(ticker)).toEqual({ kind: 'failed', code: 'bad-request' });
      expect(await t.client.getHistoricalOrders({ ticker } as never), String(ticker)).toEqual({ kind: 'failed', code: 'bad-request' });
    }
    expect(await t.client.getHistoricalOrders({ ticker: '', minTs: 5 })).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    expect(t.acquire).not.toHaveBeenCalled();
    expect(t.logs).toHaveLength(bad.length * 2 + 1);
    expect(t.logs.filter((l) => l === 'order get-historical-orders: refused locally (bad-request)')).toHaveLength(bad.length + 1);
  });
  it('has no query when it has no filters, and an empty or missing cursor is "" and is not sent', async () => {
    const t = setup([ok({ orders: [] }), ok({ orders: [], cursor: '' }), ok({ orders: [], cursor: null })]);
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
    expect(await t.client.getHistoricalOrders({ cursor: '' })).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
    expect(t.seen.map((s) => s.path)).toEqual([`${BASE_PATH}/historical/orders`, `${BASE_PATH}/historical/orders`, `${BASE_PATH}/historical/orders`]);
    // The parsed path drops an empty query, so the URL as sent is what shows a stray question mark.
    expect(t.seen.map((s) => s.url)).toEqual([`${PROD}/historical/orders`, `${PROD}/historical/orders`, `${PROD}/historical/orders`]);
  });
  it('a read whose limiter refuses it logs under get-historical-orders, with no request', async () => {
    const t = setup([ok({ orders: [] })]);
    t.acquire.mockRejectedValue(new Error('the limiter is stopped'));
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'other' });
    expect(t.seen).toEqual([]);
    expect(t.logs).toEqual(['order get-historical-orders: the read limiter refused it', 'order get-historical-orders: read failed (0, other)']);
  });
  it('a retried read logs its answers under get-historical-orders', async () => {
    const t = setup([{ status: 503 }, ok({ orders: [] })]);
    expect(await t.client.getHistoricalOrders({})).toMatchObject({ kind: 'ok' });
    expect(t.logs).toEqual(['order get-historical-orders: answer 503; trying again']);
  });
  it('refuses a bad query without a request, and without taking a token', async () => {
    const t = setup([]);
    const bad: unknown[] = [{ minTs: -1 }, { minTs: 1.5 }, { minTs: '5' }, { cursor: 'x'.repeat(2001) }, { cursor: 5 }, { limit: 0 }, { limit: 1001 }, { limit: 2.5 }, { limit: '5' }, [], null];
    for (const q of bad) {
      expect(await t.client.getHistoricalOrders(q as never)).toEqual({ kind: 'failed', code: 'bad-request' });
    }
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    expect(t.acquire).not.toHaveBeenCalled();
    expect(t.logs).toHaveLength(bad.length);
    expect(t.logs[0]).toBe('order get-historical-orders: refused locally (bad-request)');
  });
  it('with no read key it refuses locally, as no-read-key, before it looks at the query', async () => {
    const t = setup([], { trading: false, read: false });
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(await t.client.getHistoricalOrders({ limit: 0 })).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(t.seen).toEqual([]);
    expect(t.acquire).not.toHaveBeenCalled();
    expect(t.logs[0]).toBe('order get-historical-orders: refused locally (no-read-key)');
  });
  it('a synthetic client refuses it, and a trading key alone does not read', async () => {
    const s = setup([], { synthetic: true });
    expect(await s.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(s.seen).toEqual([]);
    const a = setup([], { read: false });
    expect(await a.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(a.seen).toEqual([]);
  });
  it('a signer that throws is not-sent, with no request', async () => {
    const t = setup([ok({ orders: [] })], { signerThrows: true });
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'not-sent' });
    expect(t.seen).toEqual([]);
  });
  it('a 404 fails as not_found and another 4xx at once with its code, with no retry', async () => {
    const t = setup([{ status: 404 }, ERR('permission_denied', 403), { status: 401 }]);
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'not_found' });
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'permission_denied' });
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'unauthorized' });
    expect(t.seen).toHaveLength(3);
    expect(t.sleeps).toEqual([]);
    expect(t.logs).toEqual([
      'order get-historical-orders: read failed (404, not_found)',
      'order get-historical-orders: read failed (403, permission_denied)',
      'order get-historical-orders: read failed (401, unauthorized)',
    ]);
  });
  it('retries as the other reads do: a 429, a 5xx and a network error with backoff, and slows the limiter on a 429', async () => {
    const t = setup([{ status: 429 }, { status: 503 }, 'network', ok({ orders: [], cursor: '' })]);
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
    expect(t.seen).toHaveLength(4);
    expect(t.sleeps).toEqual([500, 1000, 2000]);
    expect(t.throttledRead).toHaveBeenCalledTimes(1);
    expect(t.acquire).toHaveBeenCalledTimes(4);
    expect(t.acquire).toHaveBeenCalledWith(10, 0);
  });
  it('gives up after 5 attempts', async () => {
    const t = setup(Array.from({ length: 5 }, () => ({ status: 429 }) as Reply));
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'too_many_requests' });
    expect(t.seen).toHaveLength(5);
    expect(t.logs.at(-1)).toBe('order get-historical-orders: read failed (0, too_many_requests)');
  });
  it.each([
    ['not JSON', { status: 200, raw: 'x' }],
    ['no orders list', ok({ cursor: '' })],
    ['an orders value that is not an array', ok({ orders: {}, cursor: '' })],
    ['a body that is an array', ok([])],
    ['a cursor that is not a string', ok({ orders: [], cursor: 5 })],
  ] as [string, Reply][])('a read with %s is unreadable, without a retry', async (_name, reply) => {
    const t = setup([reply, reply]);
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(t.seen).toHaveLength(1);
    expect(t.logs).toEqual(['order get-historical-orders: read failed (200, unreadable)']);
  });
  it('counts the orders that do not parse as skipped, returns the others, and logs it', async () => {
    const t = setup([
      ok({ orders: [{ ...ORDER, ticker: '' }, HIST({ order_id: 'good' }), 'x', { ...ORDER, status: 'pending' }], cursor: 'c' }),
      ok({ orders: [{ ...ORDER, order_id: undefined }] }),
    ]);
    const out = await t.client.getHistoricalOrders({});
    expect(out).toMatchObject({ kind: 'ok', cursor: 'c', skipped: 3, orders: [{ orderId: 'good' }] });
    expect(out.kind === 'ok' && out.orders).toHaveLength(1);
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'ok', orders: [], cursor: '', skipped: 1 });
    expect(t.logs).toEqual(['order get-historical-orders: 3 of 4 orders could not be read', 'order get-historical-orders: 1 of 1 orders could not be read']);
  });
  it('logs nothing when every order parses', async () => {
    const t = setup([ok({ orders: [HIST(), HIST({ order_id: 'o2' })] })]);
    expect(await t.client.getHistoricalOrders({})).toMatchObject({ kind: 'ok', skipped: 0 });
    expect(t.logs).toEqual([]);
  });
});

describe('the historical cutoff', () => {
  it('GETs /historical/cutoff, signs with the read key, takes 10 tokens, and reads orders_updated_ts as Unix milliseconds', async () => {
    const t = setup([ok({ orders_updated_ts: '2023-11-14T22:13:20Z', trades_created_ts: '2020-01-01T00:00:00Z' })]);
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_000, tradesCreatedMs: 1_577_836_800_000 });
    const s = t.seen[0]!;
    expect(s.method).toBe('GET');
    expect(s.path).toBe(`${BASE_PATH}/historical/cutoff`);
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
    expect(sigPresent(s.headers)).toBe(true);
    expect(s.rawBody).toBeUndefined();
    expect(s.redirect).toBe('error');
    expect(t.acquire).toHaveBeenCalledWith(10, 0);
    expect(t.succeededRead).toHaveBeenCalledTimes(1);
    expect(t.runs).toEqual([]);
  });
  it('reads an offset as the same instant in UTC', async () => {
    const t = setup([ok({ orders_updated_ts: '2023-11-15T00:13:20+02:00' })]);
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_000 });
  });
  it('keeps fractional seconds, and the epoch itself', async () => {
    const t = setup([ok({ orders_updated_ts: '2023-11-14T22:13:20.456Z' }), ok({ orders_updated_ts: '1970-01-01T00:00:00Z' })]);
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_456 });
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'ok', ordersUpdatedMs: 0 });
  });
  it.each([
    ['missing', ok({})],
    ['null', ok({ orders_updated_ts: null })],
    ['a number', ok({ orders_updated_ts: 1_700_000_000_000 })],
    ['garbage', ok({ orders_updated_ts: 'soon' })],
    ['empty', ok({ orders_updated_ts: '' })],
    ['before the epoch', ok({ orders_updated_ts: '1969-12-31T23:59:59Z' })],
    ['without a zone', ok({ orders_updated_ts: '2023-11-14T22:13:20' })],
    ['a bare number-like string', ok({ orders_updated_ts: '12' })],
    ['a date without a time', ok({ orders_updated_ts: '2023-11-14' })],
    ['in a body that is an array', ok([])],
    ['in a body that is not JSON', { status: 200, raw: 'x' }],
  ] as [string, Reply][])('orders_updated_ts %s is unreadable, without a retry', async (_name, reply) => {
    const t = setup([reply, reply]);
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(t.seen).toHaveLength(1);
    expect(t.logs).toEqual(['order get-cutoff: read failed (200, unreadable)']);
  });
  it('a non-200 is a failure with the mapped code, with no retry for a 4xx', async () => {
    const t = setup([{ status: 404 }, ERR('permission_denied', 403)]);
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'not_found' });
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'permission_denied' });
    expect(t.seen).toHaveLength(2);
    expect(t.sleeps).toEqual([]);
    expect(t.logs).toEqual(['order get-cutoff: read failed (404, not_found)', 'order get-cutoff: read failed (403, permission_denied)']);
  });
  it('retries a 429 and a 5xx with backoff, and charges 10 tokens each attempt', async () => {
    const t = setup([{ status: 429 }, { status: 500 }, ok({ orders_updated_ts: '2023-11-14T22:13:20Z' })]);
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_000 });
    expect(t.sleeps).toEqual([500, 1000]);
    expect(t.acquire).toHaveBeenCalledTimes(3);
    expect(t.acquire).toHaveBeenNthCalledWith(1, 10, 0);
    expect(t.throttledRead).toHaveBeenCalledTimes(1);
  });
  it('with no read key it refuses locally, with a synthetic client as synthetic, and with a throwing signer as not-sent', async () => {
    const t = setup([], { trading: false, read: false });
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(t.seen).toEqual([]);
    expect(t.acquire).not.toHaveBeenCalled();
    expect(t.logs).toEqual(['order get-cutoff: refused locally (no-read-key)']);
    const s = setup([], { synthetic: true });
    expect(await s.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(s.seen).toEqual([]);
    const g = setup([ok({})], { signerThrows: true });
    expect(await g.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'not-sent' });
    expect(g.seen).toEqual([]);
    expect(g.logs).toEqual(['order get-cutoff: not sent (not-sent)', 'order get-cutoff: read failed (0, not-sent)']);
  });
  it('a read whose limiter refuses it fails as other and logs under get-cutoff, with no request', async () => {
    const t = setup([ok({ orders_updated_ts: '2023-11-14T22:13:20Z' })]);
    t.acquire.mockRejectedValue(new Error('the limiter is stopped'));
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'other' });
    expect(t.seen).toEqual([]);
    expect(t.logs).toEqual(['order get-cutoff: the read limiter refused it', 'order get-cutoff: read failed (0, other)']);
  });
  it('reads trades_created_ts as Unix milliseconds beside orders_updated_ts, as an offset or fractional time too', async () => {
    const t = setup([
      ok({ orders_updated_ts: '2023-11-14T22:13:20Z', trades_created_ts: '2023-11-14T22:13:20Z' }),
      ok({ orders_updated_ts: '2023-11-14T22:13:20Z', trades_created_ts: '2023-11-15T00:13:20.250+02:00' }),
      ok({ orders_updated_ts: '2023-11-14T22:13:20Z', trades_created_ts: '1970-01-01T00:00:00Z' }),
    ]);
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_000, tradesCreatedMs: 1_700_000_000_000 });
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_000, tradesCreatedMs: 1_700_000_000_250 });
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_000, tradesCreatedMs: 0 });
  });
  it('a missing trades_created_ts is left out, and the read succeeds without a line', async () => {
    const t = setup([ok({ orders_updated_ts: '2023-11-14T22:13:20Z' })]);
    const out = await t.client.historicalCutoff();
    expect(out).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_000 });
    expect('tradesCreatedMs' in out).toBe(false);
    expect(t.logs).toEqual([]);
  });
  it.each([
    ['null', { trades_created_ts: null }],
    ['a number', { trades_created_ts: 1_700_000_000_000 }],
    ['garbage', { trades_created_ts: 'soon' }],
    ['empty', { trades_created_ts: '' }],
    ['before the epoch', { trades_created_ts: '1969-12-31T23:59:59Z' }],
    ['without a zone', { trades_created_ts: '2023-11-14T22:13:20' }],
  ])('a trades_created_ts that is %s is left out, one fixed line says so, and the read still succeeds', async (_name, extra) => {
    const t = setup([ok({ orders_updated_ts: '2023-11-14T22:13:20Z', ...extra })]);
    const out = await t.client.historicalCutoff();
    expect(out).toEqual({ kind: 'ok', ordersUpdatedMs: 1_700_000_000_000 });
    expect('tradesCreatedMs' in out).toBe(false);
    expect(t.logs).toEqual(['order get-cutoff: trades_created_ts could not be read']);
  });
  it('a readable trades_created_ts logs no line', async () => {
    const t = setup([ok({ orders_updated_ts: '2023-11-14T22:13:20Z', trades_created_ts: '2023-11-14T22:13:20Z' })]);
    await t.client.historicalCutoff();
    expect(t.logs).toEqual([]);
  });
  it('the unreadable trades_created_ts line is the same fixed text each time and carries none of the value', async () => {
    const t = setup([ok({ orders_updated_ts: '2023-11-14T22:13:20Z', trades_created_ts: 'SECRET-VALUE' }), ok({ orders_updated_ts: '2023-11-14T22:13:20Z', trades_created_ts: 'OTHER-VALUE' })]);
    await t.client.historicalCutoff();
    await t.client.historicalCutoff();
    expect(t.logs).toEqual(['order get-cutoff: trades_created_ts could not be read', 'order get-cutoff: trades_created_ts could not be read']);
  });
  it('a good trades_created_ts does not rescue an unreadable orders_updated_ts', async () => {
    const t = setup([ok({ orders_updated_ts: 'soon', trades_created_ts: '2023-11-14T22:13:20Z' })]);
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'unreadable' });
  });
});

describe('the fill reads', () => {
  const FILL = {
    fill_id: 'fill-1',
    order_id: 'ord-1',
    ticker: 'KXTEST-26NOV17-T50',
    is_taker: true,
    outcome_side: 'yes',
    yes_price_dollars: '0.5600',
    count_fp: '1.50',
    fee_cost: '0.012345',
    created_time: '2023-11-14T22:13:20Z',
    subaccount_number: 0,
  };
  const PARSED = {
    tradeId: 'fill-1',
    orderId: 'ord-1',
    ticker: 'KXTEST-26NOV17-T50',
    isTaker: true,
    outcomeSide: 'yes',
    yesPrice: 5600,
    count: 150,
    fee: 12_345,
    tsMs: 1_700_000_000_000,
    subaccount: 0,
  };
  const CALLS = [
    { name: 'getFills', route: '/portfolio/fills', call: 'get-fills', run: (c: FillReader, q: never) => c.getFills(q) },
    { name: 'getHistoricalFills', route: '/historical/fills', call: 'get-historical-fills', run: (c: FillReader, q: never) => c.getHistoricalFills(q) },
  ] as const;

  describe.each(CALLS)('$name', ({ route, call, run }) => {
    const empty = { fills: [], cursor: '' };
    it(`GETs ${route} with min_ts, cursor and limit, signs with the read key, takes 10 tokens at background priority, and parses the page`, async () => {
      const t = setup([ok({ fills: [FILL], cursor: 'next' })]);
      const out = await run(t.client, { minTs: 1_700_000_000, cursor: 'abc', limit: 200 } as never);
      expect(out).toEqual({ kind: 'ok', cursor: 'next', skipped: 0, fills: [{ fill: PARSED, raw: JSON.stringify(FILL) }] });
      const s = t.seen[0]!;
      expect(s.method).toBe('GET');
      expect(s.path).toBe(`${BASE_PATH}${route}?min_ts=1700000000&cursor=abc&limit=200`);
      expect(s.url).not.toContain('subaccount');
      expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
      expect(sigPresent(s.headers)).toBe(true);
      expect(s.rawBody).toBeUndefined();
      expect(s.redirect).toBe('error');
      expect(t.acquire).toHaveBeenCalledTimes(1);
      expect(t.acquire).toHaveBeenCalledWith(10, Priority.Background);
      expect(t.succeededRead).toHaveBeenCalledTimes(1);
      expect(t.runs).toEqual([]);
      expect(t.logs).toEqual([]);
    });
    it('a retried read waits at background priority each time, never interactive', async () => {
      const t = setup([{ status: 503 }, 'network', ok(empty)]);
      await run(t.client, {} as never);
      expect(t.acquire).toHaveBeenCalledTimes(3);
      for (const c of t.acquire.mock.calls) expect(c).toEqual([10, Priority.Background]);
    });
    it('sends each parameter alone, keeps a minTs of 0, a limit of 1 or 1000 and a cursor of 2000 characters, and never a subaccount', async () => {
      const t = setup([ok(empty), ok(empty), ok(empty), ok(empty), ok(empty)]);
      await run(t.client, {} as never);
      await run(t.client, { minTs: 0 } as never);
      await run(t.client, { limit: 1 } as never);
      await run(t.client, { limit: 1000 } as never);
      await run(t.client, { cursor: 'c'.repeat(2000), subaccount: 3 } as never);
      expect(t.seen.map((s) => s.path)).toEqual([
        `${BASE_PATH}${route}`,
        `${BASE_PATH}${route}?min_ts=0`,
        `${BASE_PATH}${route}?limit=1`,
        `${BASE_PATH}${route}?limit=1000`,
        `${BASE_PATH}${route}?cursor=${'c'.repeat(2000)}`,
      ]);
    });
    it('an empty or missing cursor is "" and is not sent, with no stray question mark', async () => {
      const t = setup([ok({ fills: [] }), ok({ fills: [], cursor: '' }), ok({ fills: [], cursor: null })]);
      expect(await run(t.client, {} as never)).toEqual({ kind: 'ok', fills: [], cursor: '', skipped: 0 });
      expect(await run(t.client, { cursor: '' } as never)).toEqual({ kind: 'ok', fills: [], cursor: '', skipped: 0 });
      expect(await run(t.client, {} as never)).toEqual({ kind: 'ok', fills: [], cursor: '', skipped: 0 });
      expect(t.seen.map((s) => s.url)).toEqual([`${PROD}${route}`, `${PROD}${route}`, `${PROD}${route}`]);
    });
    it('refuses a bad query without a request, and without taking a token', async () => {
      const t = setup([]);
      const bad: unknown[] = [{ minTs: -1 }, { minTs: 1.5 }, { minTs: '5' }, { minTs: Number.NaN }, { cursor: 'x'.repeat(2001) }, { cursor: 5 }, { limit: 0 }, { limit: 1001 }, { limit: 2.5 }, { limit: '5' }, [], null];
      for (const q of bad) expect(await run(t.client, q as never), JSON.stringify(q)).toEqual({ kind: 'failed', code: 'bad-request' });
      expect(t.seen).toEqual([]);
      expect(t.runs).toEqual([]);
      expect(t.acquire).not.toHaveBeenCalled();
      expect(t.logs).toHaveLength(bad.length);
      expect(t.logs[0]).toBe(`order ${call}: refused locally (bad-request)`);
    });
    it('with no read key it refuses locally before it looks at the query; a synthetic client and a trading key alone refuse too', async () => {
      const t = setup([], { trading: false, read: false });
      expect(await run(t.client, {} as never)).toEqual({ kind: 'failed', code: 'no-read-key' });
      expect(await run(t.client, { limit: 0 } as never)).toEqual({ kind: 'failed', code: 'no-read-key' });
      expect(t.seen).toEqual([]);
      expect(t.acquire).not.toHaveBeenCalled();
      expect(t.logs[0]).toBe(`order ${call}: refused locally (no-read-key)`);
      const s = setup([], { synthetic: true });
      expect(await run(s.client, {} as never)).toEqual({ kind: 'failed', code: 'synthetic' });
      const a = setup([], { read: false });
      expect(await run(a.client, {} as never)).toEqual({ kind: 'failed', code: 'no-read-key' });
      expect(s.seen.length + a.seen.length).toBe(0);
    });
    it('a signer that throws is not-sent, with no request', async () => {
      const t = setup([ok(empty)], { signerThrows: true });
      expect(await run(t.client, {} as never)).toEqual({ kind: 'failed', code: 'not-sent' });
      expect(t.seen).toEqual([]);
    });
    it('a read whose limiter refuses it logs under its own name, with no request', async () => {
      const t = setup([ok(empty)]);
      t.acquire.mockRejectedValue(new Error('the limiter is stopped'));
      expect(await run(t.client, {} as never)).toEqual({ kind: 'failed', code: 'other' });
      expect(t.seen).toEqual([]);
      expect(t.logs).toEqual([`order ${call}: the read limiter refused it`, `order ${call}: read failed (0, other)`]);
    });
    it('a 404 fails as not_found and another 4xx at once with its code, with no retry', async () => {
      const t = setup([{ status: 404 }, ERR('permission_denied', 403), { status: 401 }]);
      expect(await run(t.client, {} as never)).toEqual({ kind: 'failed', code: 'not_found' });
      expect(await run(t.client, {} as never)).toEqual({ kind: 'failed', code: 'permission_denied' });
      expect(await run(t.client, {} as never)).toEqual({ kind: 'failed', code: 'unauthorized' });
      expect(t.seen).toHaveLength(3);
      expect(t.sleeps).toEqual([]);
      expect(t.logs).toEqual([
        `order ${call}: read failed (404, not_found)`,
        `order ${call}: read failed (403, permission_denied)`,
        `order ${call}: read failed (401, unauthorized)`,
      ]);
    });
    it('retries as the other reads do: a 429, a 5xx and a network error with backoff, and slows the limiter on a 429', async () => {
      const t = setup([{ status: 429 }, { status: 503 }, 'network', ok(empty)]);
      expect(await run(t.client, {} as never)).toEqual({ kind: 'ok', fills: [], cursor: '', skipped: 0 });
      expect(t.seen).toHaveLength(4);
      expect(t.sleeps).toEqual([500, 1000, 2000]);
      expect(t.throttledRead).toHaveBeenCalledTimes(1);
      expect(t.acquire).toHaveBeenCalledTimes(4);
      expect(t.acquire).toHaveBeenCalledWith(10, Priority.Background);
      expect(t.logs).toEqual([`order ${call}: answer 429; trying again`, `order ${call}: answer 503; trying again`, `order ${call}: no answer; trying again`]);
    });
    it('gives up after 5 attempts', async () => {
      const t = setup(Array.from({ length: 5 }, () => ({ status: 429 }) as Reply));
      expect(await run(t.client, {} as never)).toEqual({ kind: 'failed', code: 'too_many_requests' });
      expect(t.seen).toHaveLength(5);
      expect(t.logs.at(-1)).toBe(`order ${call}: read failed (0, too_many_requests)`);
    });
    it.each([
      ['not JSON', { status: 200, raw: 'x' }],
      ['no fills list', ok({ cursor: '' })],
      ['a fills value that is not an array', ok({ fills: {}, cursor: '' })],
      ['a body that is an array', ok([])],
      ['a cursor that is not a string', ok({ fills: [], cursor: 5 })],
    ] as [string, Reply][])('a read with %s is unreadable, without a retry', async (_name, reply) => {
      const t = setup([reply, reply]);
      expect(await run(t.client, {} as never)).toEqual({ kind: 'failed', code: 'unreadable' });
      expect(t.seen).toHaveLength(1);
      expect(t.logs).toEqual([`order ${call}: read failed (200, unreadable)`]);
    });
    it('counts the items that do not parse as skipped, returns the others in order, and logs only the counts', async () => {
      const t = setup([
        ok({ fills: [{ ...FILL, ticker: '' }, { ...FILL, fill_id: 'good-1' }, 'x', { ...FILL, count_fp: 1.5 }, { ...FILL, fill_id: 'good-2' }, null], cursor: 'c' }),
        ok({ fills: [{ ...FILL, fill_id: undefined }] }),
      ]);
      const out = await run(t.client, {} as never);
      expect(out).toMatchObject({ kind: 'ok', cursor: 'c', skipped: 4 });
      expect(out.kind === 'ok' && out.fills.map((f) => f.fill.tradeId)).toEqual(['good-1', 'good-2']);
      expect(await run(t.client, {} as never)).toEqual({ kind: 'ok', fills: [], cursor: '', skipped: 1 });
      expect(t.logs).toEqual([`order ${call}: 4 of 6 fills could not be read`, `order ${call}: 1 of 1 fills could not be read`]);
    });
    it('keeps each item as received in raw, extra fields included, and never puts one in a log line', async () => {
      const item = { ...FILL, client_order_id: 'SECRET-CID', extra: { nested: [1, 2] } };
      const t = setup([ok({ fills: [item, { ...FILL, ticker: 'SECRET-TICKER', count_fp: 'bad' }] })]);
      const out = await run(t.client, {} as never);
      expect(out.kind === 'ok' && out.fills[0]!.raw).toBe(JSON.stringify(item));
      expect(out.kind === 'ok' && 'clientOrderId' in out.fills[0]!.fill).toBe(false);
      expect(t.logs.join('\n')).not.toMatch(/SECRET|fill-1|ord-1/);
    });
  });
});

// ---- order groups (step 8a) ---------------------------------------------------------------------------------------------------------

const GID = 'grp-1';
const GROUP_ROUTE = `${BASE_PATH}/portfolio/order_groups`;
const GOOD_GROUP = { is_auto_cancel_enabled: true, orders: ['o1', 'o2'], contracts_limit_fp: '2.00' };

// A group ID Kalshi might issue (UUID-style), and one with characters the client now refuses.
const UUID_GID = '3f2c8e1a-0b7d-4c52-9a6e-1d2f3a4b5c6d';
type Client = OrderClient & OrderGroupAdmin;
type GroupCase = { name: string; call: string; run: (c: Client, ...arg: unknown[]) => Promise<unknown>; refused: (code: string) => unknown };
const refusedShape = (code: string) => ({ kind: 'refused', status: 0, code });
const failedShape = (code: string) => ({ kind: 'failed', code });
const GROUP_CASES: GroupCase[] = [
  { name: 'createGroup', call: 'group-create', run: (c, ...a) => c.createGroup((a.length > 0 ? a[0] : 500) as number, 0), refused: refusedShape },
  { name: 'getGroup', call: 'group-get', run: (c, ...a) => c.getGroup((a.length > 0 ? a[0] : GID) as string), refused: failedShape },
  { name: 'listGroups', call: 'group-list', run: (c) => c.listGroups(), refused: failedShape },
  { name: 'triggerGroup', call: 'group-trigger', run: (c, ...a) => c.triggerGroup((a.length > 0 ? a[0] : GID) as string, 0), refused: refusedShape },
  { name: 'resetGroup', call: 'group-reset', run: (c, ...a) => c.resetGroup((a.length > 0 ? a[0] : GID) as string, 0), refused: refusedShape },
  { name: 'deleteGroup', call: 'group-delete', run: (c, ...a) => c.deleteGroup((a.length > 0 ? a[0] : GID) as string, 0), refused: refusedShape },
];
const CHANGES = [
  { name: 'triggerGroup', call: 'group-trigger', method: 'PUT', tail: '/trigger', priority: 'kill' },
  { name: 'resetGroup', call: 'group-reset', method: 'PUT', tail: '/reset', priority: 'order' },
  { name: 'deleteGroup', call: 'group-delete', method: 'DELETE', tail: '', priority: 'cancel' },
] as const;

describe('order groups: the requests', () => {
  it('creates with POST /portfolio/order_groups/create and the body {contracts_limit, subaccount, exchange_index: 0}, the limit in whole contracts (the limit is in 0.01-contract units)', async () => {
    const t = setup([ok({ order_group_id: GID }, 201)]);
    expect(await t.client.createGroup(500, 0)).toEqual({ kind: 'created', orderGroupId: GID });
    expect(t.seen).toHaveLength(1);
    const s = t.seen[0]!;
    expect(s.method).toBe('POST');
    expect(s.path).toBe(`${GROUP_ROUTE}/create`);
    expect(s.rawBody).toBe('{"contracts_limit":5,"subaccount":0,"exchange_index":0}');
    expect(s.headers['Content-Type']).toBe('application/json');
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(sigPresent(s.headers)).toBe(true);
    expect(s.redirect).toBe('error');
    expect(s.signal).toBe(true);
  });
  it('createGroup names the trading account in its body: 3 gives subaccount 3, and the exchange_index is the one asked for (Kenning\'s decision 39)', async () => {
    const t = setup([ok({ order_group_id: GID }, 201), ok({ order_group_id: GID }, 201), ok({ order_group_id: GID }, 201)], { account: () => 3 });
    await t.client.createGroup(200, 0);
    await t.client.createGroup(100, 2);
    await t.client.createGroup(100, 3);
    expect(t.seen.map((s) => s.body)).toEqual([
      { contracts_limit: 2, subaccount: 3, exchange_index: 0 },
      { contracts_limit: 1, subaccount: 3, exchange_index: 2 },
      { contracts_limit: 1, subaccount: 3, exchange_index: 3 },
    ]);
  });
  it('an invalid exchange index (negative, fractional, above 1000, NaN, a string, null, missing) is refused bad-request by every group write, with nothing queued or sent', async () => {
    const bad = [-1, 1.5, 1001, Number.NaN, Number.MAX_SAFE_INTEGER + 2, '2', null, undefined] as unknown[];
    const t = setup([]);
    for (const index of bad) {
      const label = String(index);
      expect(await t.client.createGroup(100, index as number), label).toEqual(refusedShape('bad-request'));
      expect(await t.client.updateGroupLimit(GID, 100, index as number), label).toEqual(refusedShape('bad-request'));
      expect(await t.client.triggerGroup(GID, index as number), label).toEqual(refusedShape('bad-request'));
      expect(await t.client.resetGroup(GID, index as number), label).toEqual(refusedShape('bad-request'));
      expect(await t.client.deleteGroup(GID, index as number), label).toEqual(refusedShape('bad-request'));
    }
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    expect(t.logs).toHaveLength(bad.length * 5);
    // The ends of the valid range are sent.
    const u = setup([ok({}), ok({})]);
    await u.client.triggerGroup(GID, 0);
    await u.client.triggerGroup(GID, 1000);
    expect(u.seen.map((s) => s.path)).toEqual([`${GROUP_ROUTE}/grp-1/trigger?exchange_index=0`, `${GROUP_ROUTE}/grp-1/trigger?exchange_index=1000`]);
  });
  it('createGroup asks for the account at each call, not once at construction', async () => {
    let account: number | undefined = undefined;
    const t = setup([ok({ order_group_id: GID }, 201)], { account: () => account });
    expect(await t.client.createGroup(100, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-subaccount' });
    account = 7;
    expect(await t.client.createGroup(100, 0)).toEqual({ kind: 'created', orderGroupId: GID });
    expect(t.seen.map((s) => s.body)).toEqual([{ contracts_limit: 1, subaccount: 7, exchange_index: 0 }]);
  });
  it('createGroup names the account of the send, not the one of the call: an account that changes while the create waits in the queue', async () => {
    let account: number | undefined = 2;
    const t = setup([ok({ order_group_id: GID }, 201)], { account: () => account, onQueued: () => void (account = 4) });
    expect(await t.client.createGroup(100, 0)).toEqual({ kind: 'created', orderGroupId: GID });
    expect(t.runs).toHaveLength(1);
    expect(t.seen.map((s) => s.body)).toEqual([{ contracts_limit: 1, subaccount: 4, exchange_index: 0 }]);
  });
  it.each<[string, () => number | undefined]>([
    ['undefined', () => undefined],
    [
      'a throw',
      () => {
        throw new Error('boom');
      },
    ],
    ['64', () => 64],
    ['text', () => '3' as never],
  ])('createGroup whose account is no longer valid at send time (%s) sends nothing: a local no-subaccount refusal', async (_name, later) => {
    let account: () => number | undefined = () => 2;
    const t = setup([ok({ order_group_id: GID }, 201)], { account: () => account(), onQueued: () => void (account = later) });
    expect(await t.client.createGroup(100, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-subaccount' });
    expect(t.runs).toHaveLength(1); // it was queued: the check at send time stopped it
    expect(t.seen).toEqual([]);
    expect(t.sleeps).toEqual([]);
    expect(t.logs).toEqual(['order group-create: refused locally (no-subaccount)']);
  });
  it.each<[string, () => number | undefined]>([
    ['undefined', () => undefined],
    [
      'a throw',
      () => {
        throw new Error('boom');
      },
    ],
    ['64', () => 64],
    ['-1', () => -1],
    ['1.5', () => 1.5],
    ['NaN', () => Number.NaN],
    ['text', () => '3' as never],
  ])('createGroup with an account of %s is refused no-subaccount, with no request, no writer run and a line', async (_name, account) => {
    const t = setup([ok({ order_group_id: GID }, 201)], { account });
    expect(await t.client.createGroup(100, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-subaccount' });
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    expect(t.logs).toEqual(['order group-create: refused locally (no-subaccount)']);
  });
  it('createGroup checks the key refusals before the account, and the account before the limit', async () => {
    const none = () => undefined;
    expect(await setup([], { account: none, synthetic: true }).client.createGroup(100, 0)).toEqual({ kind: 'refused', status: 0, code: 'synthetic' });
    expect(await setup([], { account: none, trading: false }).client.createGroup(100, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(await setup([], { account: none }).client.createGroup(99, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-subaccount' });
  });
  it('createGroup accepts the ends of the range: accounts 0 and 63', async () => {
    const t = setup([ok({ order_group_id: GID }, 201), ok({ order_group_id: GID }, 201)], { account: () => 0 });
    expect(await t.client.createGroup(100, 0)).toMatchObject({ kind: 'created' });
    const u = setup([ok({ order_group_id: GID }, 201)], { account: () => 63 });
    expect(await u.client.createGroup(100, 0)).toMatchObject({ kind: 'created' });
    expect(t.seen[0]!.body).toMatchObject({ subaccount: 0 });
    expect(u.seen[0]!.body).toMatchObject({ subaccount: 63 });
  });
  it('the group reads name the trading account: ?subaccount=3 for an account of 3, for a get and for a list', async () => {
    const t = setup([ok(GOOD_GROUP), ok({ order_groups: [] })], { account: () => 3 });
    await t.client.getGroup(GID);
    await t.client.listGroups();
    expect(t.seen.map((s) => s.path)).toEqual([`${GROUP_ROUTE}/grp-1?subaccount=3`, `${GROUP_ROUTE}?subaccount=3`]);
  });
  it('the group reads name the account of the send, not the one of the call: an account that changes while the read waits in the queue (a get and a list)', async () => {
    let account: number | undefined = 2;
    const t = setup([ok(GOOD_GROUP), ok({ order_groups: [] })], { account: () => account, onQueued: () => void (account = 4) });
    expect(await t.client.getGroup(GID)).toMatchObject({ kind: 'ok' });
    account = 2;
    expect(await t.client.listGroups()).toEqual({ kind: 'ok', groups: [] });
    expect(t.runs).toHaveLength(2);
    expect(t.seen.map((s) => s.path)).toEqual([`${GROUP_ROUTE}/grp-1?subaccount=4`, `${GROUP_ROUTE}?subaccount=4`]);
  });
  it.each<[string, () => number | undefined]>([
    ['undefined', () => undefined],
    [
      'a throw',
      () => {
        throw new Error('boom');
      },
    ],
    ['64', () => 64],
    ['-1', () => -1],
    ['1.5', () => 1.5],
    ['text', () => '3' as never],
  ])('the group reads with an account of %s name the primary account, ?subaccount=0', async (_name, account) => {
    const t = setup([ok(GOOD_GROUP), ok({ order_groups: [] })], { account });
    expect(await t.client.getGroup(GID)).toMatchObject({ kind: 'ok' });
    expect(await t.client.listGroups()).toEqual({ kind: 'ok', groups: [] });
    expect(t.seen.map((s) => s.path)).toEqual([`${GROUP_ROUTE}/grp-1?subaccount=0`, `${GROUP_ROUTE}?subaccount=0`]);
  });
  it('the group writes (trigger, reset, delete) name no account, whatever the trading account is', async () => {
    const t = setup([ok({}), ok({}), ok({})], { account: () => 3 });
    await t.client.triggerGroup(GID, 0);
    await t.client.resetGroup(GID, 0);
    await t.client.deleteGroup(GID, 0);
    expect(t.seen.map((s) => s.path)).toEqual([`${GROUP_ROUTE}/grp-1/trigger?exchange_index=0`, `${GROUP_ROUTE}/grp-1/reset?exchange_index=0`, `${GROUP_ROUTE}/grp-1?exchange_index=0`]);
    const u = setup([ok({}), ok({}), ok({})], { account: () => undefined });
    expect(await u.client.triggerGroup(GID, 0)).toEqual({ kind: 'done' });
    expect(await u.client.resetGroup(GID, 0)).toEqual({ kind: 'done' });
    expect(await u.client.deleteGroup(GID, 0)).toEqual({ kind: 'done' });
    for (const s of [...t.seen, ...u.seen]) expect(s.path).not.toContain('subaccount');
    expect([...t.seen, ...u.seen].filter((s) => s.rawBody !== undefined).every((s) => s.rawBody === '{}')).toBe(true);
  });
  it('gets with GET /portfolio/order_groups/{id}?subaccount=0 (the primary account) and no body', async () => {
    const t = setup([ok(GOOD_GROUP), ok(GOOD_GROUP)]);
    await t.client.getGroup(GID);
    await t.client.getGroup(UUID_GID);
    expect(t.seen[0]!.method).toBe('GET');
    expect(t.seen[0]!.path).toBe(`${GROUP_ROUTE}/grp-1?subaccount=0`);
    expect(t.seen[1]!.path).toBe(`${GROUP_ROUTE}/${UUID_GID}?subaccount=0`);
    expect(t.seen[1]!.url).toBe(`${PROD}/portfolio/order_groups/${UUID_GID}?subaccount=0`);
    for (const s of t.seen) {
      expect(s.rawBody).toBeUndefined();
      expect(s.headers['Content-Type']).toBeUndefined();
      expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
      expect(sigPresent(s.headers)).toBe(true);
    }
  });
  it('lists with GET /portfolio/order_groups?subaccount=0 (the primary account) and no body', async () => {
    const t = setup([ok({ order_groups: [] })]);
    expect(await t.client.listGroups()).toEqual({ kind: 'ok', groups: [] });
    const s = t.seen[0]!;
    expect(s.method).toBe('GET');
    expect(s.path).toBe(`${GROUP_ROUTE}?subaccount=0`);
    expect(s.rawBody).toBeUndefined();
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
    expect(sigPresent(s.headers)).toBe(true);
  });
  it('a get and a list with the read key and no trading key go out, signed with the read key (the trade-only trading key can not read groups)', async () => {
    const t = setup([ok(GOOD_GROUP), ok({ order_groups: [] })], { trading: false });
    expect(await t.client.getGroup(GID)).toMatchObject({ kind: 'ok' });
    expect(await t.client.listGroups()).toEqual({ kind: 'ok', groups: [] });
    expect(t.seen).toHaveLength(2);
    for (const s of t.seen) {
      expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
      expect(sigPresent(s.headers)).toBe(true);
    }
    expect(t.logs).toEqual([]);
  });
  it('a get and a list with the trading key and no read key are refused no-read-key, with no request, and the trading key does not stand in', async () => {
    const t = setup([ok(GOOD_GROUP), ok({ order_groups: [] })], { read: false });
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(await t.client.listGroups()).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    expect(t.logs).toEqual(['order group-get: refused locally (no-read-key)', 'order group-list: refused locally (no-read-key)']);
  });
  it('the writes still use the trading key and the reads the read key, in one client', async () => {
    const t = setup([ok({ order_group_id: GID }, 201), ok(GOOD_GROUP), ok({ order_groups: [] }), ok({}), ok({}), ok({})]);
    await t.client.createGroup(100, 0);
    await t.client.getGroup(GID);
    await t.client.listGroups();
    await t.client.triggerGroup(GID, 0);
    await t.client.resetGroup(GID, 0);
    await t.client.deleteGroup(GID, 0);
    expect(t.seen.map((s) => s.headers['KALSHI-ACCESS-KEY'])).toEqual([KEY_ID, READ_KEY_ID, READ_KEY_ID, KEY_ID, KEY_ID, KEY_ID]);
  });
  for (const c of CHANGES) {
    // A PUT (trigger, reset) carries an empty JSON body and its Content-Type: Kalshi refused one with none (400 invalid_content_type, a check of 2026-11-18).
    // A DELETE carries neither.
    const put = c.method === 'PUT';
    it(`${c.name} sends ${c.method} /portfolio/order_groups/{id}${c.tail} with the exchange index as its only query (Kenning's decision 39) and ${put ? 'an empty JSON body' : 'no body'}`, async () => {
      const t = setup([ok({}), ok({})]);
      expect(await t.client[c.name](GID, 2)).toEqual({ kind: 'done' });
      expect(await t.client[c.name](UUID_GID, 3)).toEqual({ kind: 'done' });
      expect(t.seen[0]!.method).toBe(c.method);
      expect(t.seen[0]!.path).toBe(`${GROUP_ROUTE}/grp-1${c.tail}?exchange_index=2`);
      expect(t.seen[1]!.path).toBe(`${GROUP_ROUTE}/${UUID_GID}${c.tail}?exchange_index=3`);
      for (const s of t.seen) {
        expect(s.rawBody).toBe(put ? '{}' : undefined);
        expect(s.headers['Content-Type']).toBe(put ? 'application/json' : undefined);
        expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
        expect(sigPresent(s.headers)).toBe(true);
        expect(s.redirect).toBe('error');
      }
    });
  }
  it('signs timestamp + METHOD + the base path + the route, the path only: the reads\' ?subaccount=0 is not signed (verified with a recording signer)', async () => {
    const signed: string[] = [];
    const rec = { kind: 'ed25519' as const, sign: (text: string) => (signed.push(text), 'sig') };
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 200, text: async () => '{}' }),
      tradingKey: () => ({ signer: rec, keyId: KEY_ID }),
      readKey: () => ({ signer: rec, keyId: READ_KEY_ID }),
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      now: () => 1_234_567,
      log: () => undefined,
    });
    await client.createGroup(500, 3);
    await client.getGroup(UUID_GID);
    await client.listGroups();
    await client.triggerGroup(UUID_GID, 3);
    await client.resetGroup(UUID_GID, 3);
    await client.deleteGroup(UUID_GID, 3);
    expect(signed).toEqual([
      `1234567POST${BASE_PATH}/portfolio/order_groups/create`,
      `1234567GET${BASE_PATH}/portfolio/order_groups/${UUID_GID}`,
      `1234567GET${BASE_PATH}/portfolio/order_groups`,
      `1234567PUT${BASE_PATH}/portfolio/order_groups/${UUID_GID}/trigger`,
      `1234567PUT${BASE_PATH}/portfolio/order_groups/${UUID_GID}/reset`,
      `1234567DELETE${BASE_PATH}/portfolio/order_groups/${UUID_GID}`,
    ]);
    expect(signed.some((s) => s.includes('?') || s.includes('subaccount') || s.includes('exchange_index'))).toBe(false);
  });
  it('goes through the writer: priority kill for a trigger, cancel for a get, a list and a delete, order for a create and a reset, each at cost GROUP_COST (10)', async () => {
    expect(GROUP_COST).toBe(10);
    expect(MAX_GROUP_LIMIT).toBe(100_000_000);
    const priorities: Record<string, WritePriority> = {
      createGroup: 'order',
      getGroup: 'cancel',
      listGroups: 'cancel',
      triggerGroup: 'kill',
      resetGroup: 'order',
      deleteGroup: 'cancel',
    };
    for (const c of GROUP_CASES) {
      const t = setup([ok({ order_group_id: GID }), ok(GOOD_GROUP), ok({ order_groups: [] }), ok({}), ok({}), ok({})]);
      await c.run(t.client);
      expect(t.runs, c.name).toEqual([{ priority: priorities[c.name], cost: GROUP_COST }]);
    }
  });
  it('each attempt of a retried call pays the writer again, at the same priority', async () => {
    const t = setup([{ status: 503 }, { status: 503 }, ok({})]);
    expect(await t.client.triggerGroup(GID, 0)).toEqual({ kind: 'done' });
    expect(t.runs).toEqual([
      { priority: 'kill', cost: 10 },
      { priority: 'kill', cost: 10 },
      { priority: 'kill', cost: 10 },
    ]);
  });
  it('a 2xx tells the writer succeeded and a 429 tells it throttled', async () => {
    const t = setup([{ status: 429 }, ok({}), ok({ order_group_id: GID })]);
    await t.client.deleteGroup(GID, 0);
    await t.client.createGroup(100, 0);
    expect(t.throttled()).toBe(1);
    expect(t.succeeded()).toBe(2);
  });
});

describe('order groups: local refusals, with no request', () => {
  // The reads are signed with the read key; the writes use the trading key.
  const READ_NAMES = ['getGroup', 'listGroups'];
  for (const c of GROUP_CASES.filter((x) => READ_NAMES.includes(x.name))) {
    it(`${c.name}: a synthetic client is refused synthetic, and no read key is refused no-read-key, with no request and a line`, async () => {
      const s = setup([ok({})], { synthetic: true });
      expect(await c.run(s.client)).toEqual(c.refused('synthetic'));
      expect(s.logs).toEqual([`order ${c.call}: refused locally (synthetic)`]);
      const n = setup([ok({})], { read: false });
      expect(await c.run(n.client)).toEqual(c.refused('no-read-key'));
      expect(n.logs).toEqual([`order ${c.call}: refused locally (no-read-key)`]);
      for (const t of [s, n]) {
        expect(t.seen).toEqual([]);
        expect(t.runs).toEqual([]);
        expect(t.sleeps).toEqual([]);
      }
    });
    it(`${c.name}: a synthetic client is refused ahead of a missing key, and the trading key does not stand in for the read key`, async () => {
      const s = setup([ok({})], { synthetic: true, read: false });
      expect(await c.run(s.client)).toEqual(c.refused('synthetic'));
      const r = setup([ok({})], { trading: true, read: false });
      expect(await c.run(r.client)).toEqual(c.refused('no-read-key'));
      expect(r.seen).toEqual([]);
      expect(s.seen).toEqual([]);
    });
    it(`${c.name}: a production read goes out with the read key`, async () => {
      const p = setup([ok(c.name === 'getGroup' ? GOOD_GROUP : { order_groups: [] })], { environment: 'production' });
      expect((await c.run(p.client)) as { kind: string }).toMatchObject({ kind: 'ok' });
      expect(p.seen).toHaveLength(1);
      expect(p.seen[0]!.url.startsWith(KALSHI_BASE_URLS.production)).toBe(true);
      expect(p.seen[0]!.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
      expect(p.runs).toEqual([{ priority: 'cancel', cost: GROUP_COST }]);
      expect(p.logs).toEqual([]);
    });
    it(`${c.name}: with no trading key and a read key, the read goes out`, async () => {
      const t = setup([ok(c.name === 'getGroup' ? GOOD_GROUP : { order_groups: [] })], { trading: false });
      expect((await c.run(t.client)) as { kind: string }).toMatchObject({ kind: 'ok' });
      expect(t.seen).toHaveLength(1);
      expect(t.seen[0]!.headers['KALSHI-ACCESS-KEY']).toBe(READ_KEY_ID);
    });
  }
  for (const c of GROUP_CASES.filter((x) => !READ_NAMES.includes(x.name))) {
    it(`${c.name}: a synthetic client and no trading key`, async () => {
      const s = setup([ok({})], { synthetic: true });
      expect(await c.run(s.client)).toEqual(c.refused('synthetic'));
      expect(s.logs).toEqual([`order ${c.call}: refused locally (synthetic)`]);
      const n = setup([ok({})], { trading: false });
      expect(await c.run(n.client)).toEqual(c.refused('no-trading-key'));
      expect(n.logs).toEqual([`order ${c.call}: refused locally (no-trading-key)`]);
      for (const t of [s, n]) {
        expect(t.seen).toEqual([]);
        expect(t.runs).toEqual([]);
        expect(t.sleeps).toEqual([]);
      }
    });
    it(`${c.name}: a synthetic client is refused ahead of a missing key, and the read key does not stand in for the trading key`, async () => {
      const s = setup([ok({})], { synthetic: true, trading: false });
      expect(await c.run(s.client)).toEqual(c.refused('synthetic'));
      const r = setup([ok({})], { trading: false, read: true });
      expect(await c.run(r.client)).toEqual(c.refused('no-trading-key'));
      expect(r.seen).toEqual([]);
    });
  }
  it('createGroup refuses 0, 99, 150, 100_000_100, 1.5, NaN, Infinity, a negative number and a non-number as bad-request, with no request', async () => {
    const t = setup([ok({ order_group_id: GID }, 201)]);
    const bads = [0, 1, 99, 101, 150, 100_000_100, 100_000_001, 1.5, 100.5, NaN, Infinity, -Infinity, -100, -5, Number.MAX_SAFE_INTEGER + 2, '500', null, undefined, {}, [500], true] as unknown[];
    for (const bad of bads) {
      expect(await t.client.createGroup(bad as number, 0), String(bad)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    }
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    expect(t.logs.every((l) => l === 'order group-create: refused locally (bad-request)')).toBe(true);
    expect(t.logs).toHaveLength(bads.length);
  });
  it('createGroup takes the limits 100 and MAX_GROUP_LIMIT, and sends whole contracts', async () => {
    const t = setup([ok({ order_group_id: 'a' }, 201), ok({ order_group_id: 'b' }, 201), ok({ order_group_id: 'c' }, 201)]);
    expect(await t.client.createGroup(100, 0)).toEqual({ kind: 'created', orderGroupId: 'a' });
    expect(await t.client.createGroup(200, 0)).toEqual({ kind: 'created', orderGroupId: 'b' });
    expect(await t.client.createGroup(MAX_GROUP_LIMIT, 0)).toEqual({ kind: 'created', orderGroupId: 'c' });
    expect(t.seen.map((s) => s.rawBody)).toEqual([
      '{"contracts_limit":1,"subaccount":0,"exchange_index":0}',
      '{"contracts_limit":2,"subaccount":0,"exchange_index":0}',
      '{"contracts_limit":1000000,"subaccount":0,"exchange_index":0}',
    ]);
  });
  for (const c of GROUP_CASES.filter((x) => x.name !== 'createGroup' && x.name !== 'listGroups')) {
    it(`${c.name} refuses '', a control character, a space, a slash, punctuation (a dot included, '.' and '..' too), an ID of 201 characters and a non-string as bad-request, with no request`, async () => {
      const t = setup([ok({})]);
      const bads = ['', 'a\nb', 'a\u0000b', 'a\u007fb', 'x'.repeat(201), 5, null, undefined, 'a b/c', 'a b', 'a/b', '.', '..', 'a.b', 'a%2Fb', 'a?b=1', 'a:b', 'é', 'a\\b'] as unknown[];
      for (const bad of bads) {
        const out = await c.run(t.client, bad);
        expect(out, String(bad)).toEqual(c.refused('bad-request'));
      }
      expect(t.seen).toEqual([]);
      expect(t.runs).toEqual([]);
      expect(t.logs.every((l) => l === `order ${c.call}: refused locally (bad-request)`)).toBe(true);
      expect(t.logs).toHaveLength(bads.length);
    });
    it(`${c.name} takes an ID of 200 characters, a UUID-style one and one of letters, digits, _ and -`, async () => {
      const t = setup([ok(GOOD_GROUP), ok(GOOD_GROUP), ok(GOOD_GROUP)]);
      for (const id of ['x'.repeat(200), UUID_GID, 'A_b-9']) {
        const out = (await c.run(t.client, id)) as { kind: string };
        expect(out.kind, id).not.toBe('refused');
        expect(out, id).not.toEqual({ kind: 'failed', code: 'bad-request' });
      }
      expect(t.seen).toHaveLength(3);
    });
    it(`${c.name} checks the key before the ID: a bad ID with no key is ${c.name === 'getGroup' ? 'no-read-key' : 'no-trading-key'}`, async () => {
      const t = setup([], c.name === 'getGroup' ? { read: false } : { trading: false });
      expect(await c.run(t.client, '')).toEqual(c.refused(c.name === 'getGroup' ? 'no-read-key' : 'no-trading-key'));
    });
  }
});

describe('order groups: create', () => {
  it('a 200 or a 201 with an order_group_id is created with that ID', async () => {
    const t = setup([ok({ order_group_id: 'g-200' }, 200), ok({ order_group_id: 'g-201' }, 201)]);
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'created', orderGroupId: 'g-200' });
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'created', orderGroupId: 'g-201' });
    expect(t.logs).toEqual(['order group-create: created', 'order group-create: created']);
  });
  it('a created ID of the form letters, digits, _ and - (a UUID, 200 characters) is created with it', async () => {
    const t = setup([ok({ order_group_id: UUID_GID }, 201), ok({ order_group_id: 'x'.repeat(200) }, 201)]);
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'created', orderGroupId: UUID_GID });
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'created', orderGroupId: 'x'.repeat(200) });
  });
  it('a 2xx whose body cannot be read, or has no usable order_group_id, is unknown, without a retry', async () => {
    const replies: Reply[] = [
      { status: 201, raw: 'not json' },
      { status: 201, raw: '' },
      ok({}, 201),
      ok({ order_group_id: '' }, 201),
      ok({ order_group_id: 5 }, 201),
      ok({ order_group_id: 'a\nb' }, 201),
      ok({ order_group_id: 'x'.repeat(201) }, 201),
      ok({ order_group_id: 'a b/c' }, 201),
      ok({ order_group_id: 'a b' }, 201),
      ok({ order_group_id: 'a/b' }, 201),
      ok({ order_group_id: '.' }, 201),
      ok({ order_group_id: '..' }, 201),
      ok({ order_group_id: 'a.b' }, 201),
      ok({ order_group_id: 'a%2Fb' }, 201),
      ok([], 201),
      ok({ order_group_id: GID }, 204),
      'text-fails-201',
    ];
    for (const reply of replies) {
      const t = setup([reply, ok({ order_group_id: GID }, 201)]);
      expect(await t.client.createGroup(300, 0), JSON.stringify(reply)).toEqual({ kind: 'unknown' });
      expect(t.seen).toHaveLength(1);
      expect(t.sleeps).toEqual([]);
    }
  });
  it('a 2xx with a created ID not of the expected form is unknown and logged so, without the ID', async () => {
    for (const status of [200, 201]) {
      const t = setup([ok({ order_group_id: 'BADFORM a/b' }, status)]);
      expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'unknown' });
      expect(t.logs).toEqual([`order group-create: the answer ${status} gave no group ID of the expected form; outcome unknown`]);
    }
  });
  it('a 4xx is refused with its code, without a retry', async () => {
    const t = setup([
      ERR('exceeded_order_group_contracts_limit', 400),
      ERR('order_group_not_found', 404),
      ERR('permission_denied', 403),
      ERR('invalid_parameters', 400),
      ERR('something_new', 400),
      { status: 401, raw: '' },
      { status: 404, raw: '' },
      { status: 400, raw: 'not json' },
      { status: 409, body: { code: 'order_group_not_found' } },
    ]);
    const expected: [number, string][] = [
      [400, 'exceeded_order_group_contracts_limit'],
      [404, 'order_group_not_found'],
      [403, 'permission_denied'],
      [400, 'invalid_parameters'],
      [400, 'other'],
      [401, 'unauthorized'],
      [404, 'not_found'],
      [400, 'other'],
      [409, 'order_group_not_found'],
    ];
    for (const [status, code] of expected) {
      expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'refused', status, code });
    }
    expect(t.seen).toHaveLength(expected.length);
    expect(t.sleeps).toEqual([]);
  });
  it('is never retried after a lost attempt: a 503, a 408, an unknown-outcome code, no answer or a timeout is unknown after one request', async () => {
    const lost: [Reply, string][] = [
      [{ status: 503 }, 'answer 503; outcome unknown'],
      [{ status: 500 }, 'answer 500; outcome unknown'],
      [{ status: 408, raw: '' }, 'answer 408; outcome unknown'],
      [ERR('internal_server_error', 400), 'answer 400; outcome unknown'],
      [ERR('context_canceled', 400), 'answer 400; outcome unknown'],
      ['network', 'no answer; outcome unknown'],
      ['timeout', 'no answer; outcome unknown'],
    ];
    for (const [reply, line] of lost) {
      const t = setup([reply, ok({ order_group_id: GID }, 201), ok({ order_group_id: GID }, 201)]);
      expect(await t.client.createGroup(300, 0), JSON.stringify(reply)).toEqual({ kind: 'unknown' });
      expect(t.seen, JSON.stringify(reply)).toHaveLength(1);
      expect(t.runs).toHaveLength(1);
      expect(t.sleeps).toEqual([]);
      expect(t.logs).toEqual([`order group-create: ${line}`]);
    }
  });
  it('a 4xx after nothing lost is refused with its code, and a 400 is not a lost attempt unless its code says so', async () => {
    const t = setup([ERR('exceeded_order_group_contracts_limit', 400)]);
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'refused', status: 400, code: 'exceeded_order_group_contracts_limit' });
    expect(t.logs).toEqual(['order group-create: Kalshi refused it (400, exceeded_order_group_contracts_limit)']);
  });
  it('a refused redirect is unknown at once', async () => {
    const t = setup(['redirect', ok({ order_group_id: GID }, 201)]);
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
    expect(t.logs).toEqual(['order group-create: a redirect was refused; outcome unknown']);
  });
  it('a 429 is still retried: a 429 then a 201 is created, after one 500 ms wait', async () => {
    const t = setup([{ status: 429 }, ok({ order_group_id: GID }, 201)]);
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'created', orderGroupId: GID });
    expect(t.seen).toHaveLength(2);
    expect(t.sleeps).toEqual([500]);
    expect(t.throttled()).toBe(1);
  });
  it('429 on all 3 attempts is unknown, 500 ms and then 1 s apart', async () => {
    const t = setup([{ status: 429 }, { status: 429 }, { status: 429 }, ok({ order_group_id: GID }, 201)]);
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(3);
    expect(t.sleeps).toEqual([500, 1000]);
    expect(t.runs).toHaveLength(3);
    expect(t.logs).toEqual(['order group-create: answer 429; trying again', 'order group-create: answer 429; trying again', 'order group-create: answer 429; outcome unknown']);
  });
  it('a 429 then a lost attempt is unknown, with no third request', async () => {
    const t = setup([{ status: 429 }, { status: 503 }, ok({ order_group_id: GID }, 201)]);
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(2);
    expect(t.sleeps).toEqual([500]);
  });
  it('an answer that is neither 2xx nor 4xx nor 5xx (a 302) is unknown', async () => {
    const t = setup([{ status: 302, raw: '' }]);
    expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
  });
  it('a key removed before the first attempt, or after a 429, is refused with status 0 and no (further) request', async () => {
    const holder: { t?: ReturnType<typeof setup> } = {};
    holder.t = setup([ok({ order_group_id: GID }, 201)], { onQueued: () => void (holder.t!.state.trading = false) });
    expect(await holder.t.client.createGroup(300, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(holder.t.seen).toEqual([]);
    const h2: { t?: ReturnType<typeof setup> } = {};
    let runs = 0;
    h2.t = setup([{ status: 429 }, ok({ order_group_id: GID }, 201)], {
      onQueued: () => {
        if (++runs === 2) h2.t!.state.trading = false;
      },
    });
    expect(await h2.t.client.createGroup(300, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(h2.t.seen).toHaveLength(1);
  });
  it('a writer that rejects the run and a signer that throws are refused not-sent', async () => {
    const w = setup([ok({ order_group_id: GID }, 201)], { writerRejects: true });
    expect(await w.client.createGroup(300, 0)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(w.seen).toEqual([]);
    const s = setup([ok({ order_group_id: GID }, 201)], { signerThrows: true });
    expect(await s.client.createGroup(300, 0)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(s.seen).toEqual([]);
  });
});

describe('order groups: get', () => {
  it('reads is_auto_cancel_enabled and orders, with the ID asked for, and contracts_limit_fp in 0.01-contract units', async () => {
    const t = setup([ok(GOOD_GROUP), ok({ is_auto_cancel_enabled: false, orders: [] })]);
    expect(await t.client.getGroup(GID)).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: true, orderIds: ['o1', 'o2'], contractsLimit: 200 } });
    expect(await t.client.getGroup(GID)).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: false, orderIds: [] } });
  });
  it('keeps a valid exchange_index of the answer as exchangeIndex (a get and a list) and leaves out an invalid one', async () => {
    const t = setup([
      ok({ ...GOOD_GROUP, exchange_index: 2 }),
      ok({ ...GOOD_GROUP, exchange_index: 0 }),
      ...[-1, 1001, 1.5, '2', null].map((bad) => ok({ ...GOOD_GROUP, exchange_index: bad })),
      ok({ order_groups: [{ id: 'a', is_auto_cancel_enabled: true, exchange_index: 3 }, { id: 'b', is_auto_cancel_enabled: true, exchange_index: 'x' }, { id: 'c', is_auto_cancel_enabled: true }] }),
    ]);
    expect(await t.client.getGroup(GID)).toMatchObject({ kind: 'ok', group: { exchangeIndex: 2 } });
    expect(await t.client.getGroup(GID)).toMatchObject({ kind: 'ok', group: { exchangeIndex: 0 } });
    for (let i = 0; i < 5; i++) {
      const r = await t.client.getGroup(GID);
      expect(r.kind === 'ok' && 'exchangeIndex' in r.group).toBe(false);
    }
    expect(await t.client.listGroups()).toStrictEqual({
      kind: 'ok',
      groups: [
        { id: 'a', autoCancel: true, exchangeIndex: 3 },
        { id: 'b', autoCancel: true },
        { id: 'c', autoCancel: true },
      ],
    });
    expect(t.seen.every((s) => !s.path.includes('exchange_index'))).toBe(true); // the reads send no index
  });
  it('takes the ID from the request, not from the body', async () => {
    const t = setup([ok({ ...GOOD_GROUP, id: 'someone-else', order_group_id: 'another' })]);
    const r = await t.client.getGroup(GID);
    expect(r).toMatchObject({ kind: 'ok', group: { id: GID } });
  });
  it('leaves out a missing or unreadable contracts_limit_fp; that is no failure', async () => {
    for (const limit of [undefined, null, 'abc', '', '1.005', '-1.00', {}, [], true]) {
      const body: Record<string, unknown> = { is_auto_cancel_enabled: true, orders: ['o1'] };
      if (limit !== undefined) body.contracts_limit_fp = limit;
      const t = setup([ok(body)]);
      expect(await t.client.getGroup(GID), JSON.stringify(limit)).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: true, orderIds: ['o1'] } });
    }
  });
  it('reads other limits: "0.01" is 1 and "10" is 1000', async () => {
    const t = setup([ok({ ...GOOD_GROUP, contracts_limit_fp: '0.01' }), ok({ ...GOOD_GROUP, contracts_limit_fp: '10' })]);
    expect(await t.client.getGroup(GID)).toMatchObject({ kind: 'ok', group: { contractsLimit: 1 } });
    expect(await t.client.getGroup(GID)).toMatchObject({ kind: 'ok', group: { contractsLimit: 1000 } });
  });
  it('a get with orders missing or null is an empty group', async () => {
    const t = setup([ok({ is_auto_cancel_enabled: true }), ok({ is_auto_cancel_enabled: false, orders: null }), ok({ is_auto_cancel_enabled: true, orders: null, contracts_limit_fp: '1.00' })]);
    expect(await t.client.getGroup(GID)).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: true, orderIds: [] } });
    expect(await t.client.getGroup(GID)).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: false, orderIds: [] } });
    expect(await t.client.getGroup(GID)).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: true, orderIds: [], contractsLimit: 100 } });
  });
  it('a 200 missing or mistyping is_auto_cancel_enabled, or with orders of another type or an item of it unreadable, is failed unreadable', async () => {
    const bodies: Reply[] = [
      ok({ orders: ['o1'] }),
      ok({ is_auto_cancel_enabled: 'true', orders: ['o1'] }),
      ok({ is_auto_cancel_enabled: null, orders: ['o1'] }),
      ok({ is_auto_cancel_enabled: true, orders: 'o1' }),
      ok({ is_auto_cancel_enabled: true, orders: 0 }),
      ok({ is_auto_cancel_enabled: true, orders: false }),
      ok({ is_auto_cancel_enabled: true, orders: { 0: 'o1' } }),
      ok({ is_auto_cancel_enabled: true, orders: ['o1', 2] }),
      ok({ is_auto_cancel_enabled: true, orders: ['o1', null] }),
      ok({ is_auto_cancel_enabled: true, orders: ['o1', ''] }),
      ok({ is_auto_cancel_enabled: true, orders: ['o1', 'a\nb'] }),
      ok({ is_auto_cancel_enabled: true, orders: ['o1', '..'] }),
      ok({}),
      ok([]),
      ok('x'),
      { status: 200, raw: 'not json' },
      { status: 200, raw: '' },
    ];
    for (const reply of bodies) {
      const t = setup([reply]);
      expect(await t.client.getGroup(GID), JSON.stringify(reply)).toEqual({ kind: 'failed', code: 'unreadable' });
      expect(t.seen).toHaveLength(1);
    }
  });
  it('a 200 whose text cannot be read is failed after 3 attempts', async () => {
    const t = setup(['text-fails', 'text-fails', 'text-fails']);
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'unreadable' });
  });
  it('a 404 is not-found with its code (order_group_not_found, or not_found for a bare 404), at once', async () => {
    const t = setup([ERR('order_group_not_found', 404), { status: 404, raw: '' }, ERR('odd_code', 404)]);
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'not-found', code: 'order_group_not_found' });
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'not-found', code: 'not_found' });
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'not-found', code: 'not_found' });
    expect(t.seen).toHaveLength(3);
    expect(t.sleeps).toEqual([]);
  });
  it('a 400, a 401 or a 403 is failed with its code, without a retry', async () => {
    const t = setup([ERR('invalid_parameters', 400), ERR('permission_denied', 403), { status: 401, raw: '' }, ERR('odd', 400)]);
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'invalid_parameters' });
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'permission_denied' });
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'unauthorized' });
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'other' });
    expect(t.seen).toHaveLength(4);
    expect(t.sleeps).toEqual([]);
  });
  it('no answer on every attempt is failed (other), 500 ms and then 1 s apart', async () => {
    for (const reply of ['timeout', 'network', { status: 503 }, { status: 429 }] as Reply[]) {
      const t = setup([reply, reply, reply, ok(GOOD_GROUP)]);
      expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'other' });
      expect(t.seen).toHaveLength(3);
      expect(t.sleeps).toEqual([500, 1000]);
    }
  });
  it('a 429 then a 200 is ok', async () => {
    const t = setup([{ status: 429 }, ok(GOOD_GROUP)]);
    expect(await t.client.getGroup(GID)).toMatchObject({ kind: 'ok' });
    expect(t.sleeps).toEqual([500]);
  });
  it('a refused redirect is failed at once', async () => {
    const t = setup(['redirect', ok(GOOD_GROUP)]);
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'other' });
    expect(t.seen).toHaveLength(1);
  });
  it('a read key removed while it waits, a writer that rejects and a signer that throws are failed with the local code', async () => {
    const holder: { t?: ReturnType<typeof setup> } = {};
    holder.t = setup([ok(GOOD_GROUP)], { onQueued: () => void (holder.t!.state.read = false) });
    expect(await holder.t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(holder.t.seen).toEqual([]);
    const w = setup([ok(GOOD_GROUP)], { writerRejects: true });
    expect(await w.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'not-sent' });
    const s = setup([ok(GOOD_GROUP)], { signerThrows: true });
    expect(await s.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'not-sent' });
    expect(w.seen).toEqual([]);
    expect(s.seen).toEqual([]);
  });
});

describe('order groups: list', () => {
  it('reads each group by id and is_auto_cancel_enabled, and gives no orderIds even when orders is there', async () => {
    const t = setup([
      ok({
        order_groups: [
          { id: 'g1', is_auto_cancel_enabled: true, contracts_limit_fp: '3.00' },
          { id: 'g2', is_auto_cancel_enabled: false, orders: ['o1'] },
        ],
      }),
    ]);
    expect(await t.client.listGroups()).toStrictEqual({
      kind: 'ok',
      groups: [
        { id: 'g1', autoCancel: true, contractsLimit: 300 },
        { id: 'g2', autoCancel: false },
      ],
    });
  });
  it('leaves out an unreadable contracts_limit_fp without failing the list', async () => {
    const t = setup([ok({ order_groups: [{ id: 'g1', is_auto_cancel_enabled: true, contracts_limit_fp: 'abc' }] })]);
    expect(await t.client.listGroups()).toStrictEqual({ kind: 'ok', groups: [{ id: 'g1', autoCancel: true }] });
  });
  it('a body with order_groups missing or null, or an empty list, is ok with no groups (an account with no group)', async () => {
    const t = setup([ok({}), ok({ order_groups: null }), ok({ order_groups: [] }), ok({ other: 1 })]);
    for (let i = 0; i < 4; i++) expect(await t.client.listGroups(), String(i)).toEqual({ kind: 'ok', groups: [] });
    expect(t.logs).toEqual([]);
  });
  it('one bad item (an ID not of the group form included), or a non-array, non-null order_groups, or a body that is not an object, is failed unreadable', async () => {
    const good = { id: 'g1', is_auto_cancel_enabled: true };
    const bodies: Reply[] = [
      ok({ order_groups: [good, { id: 'a b', is_auto_cancel_enabled: true }] }),
      ok({ order_groups: [good, { id: 'a.b', is_auto_cancel_enabled: true }] }),
      ok({ order_groups: [good, { id: 'a/b', is_auto_cancel_enabled: true }] }),
      ok({ order_groups: 'g1' }),
      ok({ order_groups: 0 }),
      ok({ order_groups: false }),
      { status: 200, raw: 'null' },
      ok('x'),
      ok({ order_groups: [good, { is_auto_cancel_enabled: true }] }),
      ok({ order_groups: [good, { id: 'g2' }] }),
      ok({ order_groups: [good, { id: '', is_auto_cancel_enabled: true }] }),
      ok({ order_groups: [good, { id: 7, is_auto_cancel_enabled: true }] }),
      ok({ order_groups: [good, { id: 'g2', is_auto_cancel_enabled: 'yes' }] }),
      ok({ order_groups: [good, { order_group_id: 'g2', is_auto_cancel_enabled: true }] }),
      ok({ order_groups: [good, null] }),
      ok({ order_groups: [good, 'g2'] }),
      ok({ order_groups: [good, []] }),
      ok({ order_groups: { g1: good } }),
      ok([good]),
      { status: 200, raw: 'not json' },
    ];
    for (const reply of bodies) {
      const t = setup([reply]);
      expect(await t.client.listGroups(), JSON.stringify(reply)).toEqual({ kind: 'failed', code: 'unreadable' });
    }
  });
  it('a non-200 is failed with its code, and no answer on every attempt is failed other', async () => {
    const t = setup([ERR('permission_denied', 403), { status: 404, raw: '' }, { status: 401, raw: '' }]);
    expect(await t.client.listGroups()).toEqual({ kind: 'failed', code: 'permission_denied' });
    expect(await t.client.listGroups()).toEqual({ kind: 'failed', code: 'not_found' });
    expect(await t.client.listGroups()).toEqual({ kind: 'failed', code: 'unauthorized' });
    expect(t.sleeps).toEqual([]);
    const u = setup(['network', 'timeout', { status: 503 }]);
    expect(await u.client.listGroups()).toEqual({ kind: 'failed', code: 'other' });
    expect(u.seen).toHaveLength(3);
    expect(u.sleeps).toEqual([500, 1000]);
  });
  it('a 429 then a 200 is ok', async () => {
    const t = setup([{ status: 429 }, ok({ order_groups: [] })]);
    expect(await t.client.listGroups()).toEqual({ kind: 'ok', groups: [] });
  });
  it('a read key removed while it waits is failed no-read-key, with no request', async () => {
    const holder: { t?: ReturnType<typeof setup> } = {};
    holder.t = setup([ok({ order_groups: [] })], { onQueued: () => void (holder.t!.state.read = false) });
    expect(await holder.t.client.listGroups()).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(holder.t.seen).toEqual([]);
    expect(holder.t.logs).toEqual(['order group-list: read failed (no-read-key)']);
  });
  it('a trading key removed while a read waits changes nothing: the read does not use it', async () => {
    const holder: { t?: ReturnType<typeof setup> } = {};
    holder.t = setup([ok({ order_groups: [] }), ok(GOOD_GROUP)], { onQueued: () => void (holder.t!.state.trading = false) });
    expect(await holder.t.client.listGroups()).toEqual({ kind: 'ok', groups: [] });
    expect(await holder.t.client.getGroup(GID)).toMatchObject({ kind: 'ok' });
    expect(holder.t.seen).toHaveLength(2);
  });
});

describe('order groups: trigger, reset and delete', () => {
  for (const c of CHANGES) {
    describe(c.name, () => {
      it('a 200 is done, with the writer priority of its kind', async () => {
        const t = setup([ok({})]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'done' });
        expect(t.runs).toEqual([{ priority: c.priority, cost: 10 }]);
        expect(t.logs).toEqual([`order ${c.call}: done`]);
      });
      it('a 404 with no lost attempt before it is not-found with its code, at once', async () => {
        const t = setup([ERR('order_group_not_found', 404), { status: 404, raw: '' }, ERR('odd_code', 404)]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'not-found', code: 'order_group_not_found' });
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'not-found', code: 'not_found' });
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'not-found', code: 'not_found' });
        expect(t.seen).toHaveLength(3);
        expect(t.sleeps).toEqual([]);
        expect(t.logs).toEqual([
          `order ${c.call}: Kalshi says not found (404, order_group_not_found)`,
          `order ${c.call}: Kalshi says not found (404, not_found)`,
          `order ${c.call}: Kalshi says not found (404, not_found, Kalshi's code odd_code)`,
        ]);
      });
      it('any 4xx after a lost attempt (503, a timeout, a network error, a 408) is unknown, since the lost one may have done it', async () => {
        for (const first of [{ status: 503 }, 'timeout', 'network', { status: 408, raw: '' }, ERR('internal_server_error', 400)] as Reply[]) {
          for (const second of [{ status: 404 }, ERR('order_group_not_found', 404), ERR('invalid_parameters', 400), ERR('permission_denied', 403), { status: 401, raw: '' }, ERR('odd', 409)] as Reply[]) {
            const t = setup([first, second]);
            expect(await t.client[c.name](GID, 0), `${JSON.stringify(first)} then ${JSON.stringify(second)}`).toEqual({ kind: 'unknown' });
            expect(t.seen).toHaveLength(2);
          }
        }
      });
      it('a 503 then a 400 is unknown, logged with the code and no message', async () => {
        const t = setup([{ status: 503 }, ERR('invalid_parameters', 400)]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'unknown' });
        expect(t.logs).toEqual([`order ${c.call}: answer 503; trying again`, `order ${c.call}: answer 400 (invalid_parameters) after a lost attempt; outcome unknown`]);
      });
      it('a 404 after a 429 is not-found with its code, since a 429 was refused before anything was done', async () => {
        const t = setup([{ status: 429 }, ERR('order_group_not_found', 404)]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'not-found', code: 'order_group_not_found' });
        expect(t.sleeps).toEqual([500]);
      });
      it('a 429 then a 400 is still refused (a 429 is not a lost attempt)', async () => {
        const t = setup([{ status: 429 }, ERR('invalid_parameters', 400)]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 400, code: 'invalid_parameters' });
        expect(t.sleeps).toEqual([500]);
      });
      it('a 404 after a 429 and a lost attempt is unknown', async () => {
        const t = setup([{ status: 429 }, { status: 503 }, { status: 404 }]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'unknown' });
        expect(t.sleeps).toEqual([500, 1000]);
      });
      it('a 429 then a 200 is done, and the writer is told of both', async () => {
        const t = setup([{ status: 429 }, ok({})]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'done' });
        expect(t.seen).toHaveLength(2);
        expect(t.sleeps).toEqual([500]);
        expect(t.throttled()).toBe(1);
        expect(t.succeeded()).toBe(1);
      });
      it('a lost attempt then a 200 is done', async () => {
        const t = setup([{ status: 503 }, ok({})]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'done' });
      });
      it('a 4xx is refused with its code, without a retry', async () => {
        const t = setup([ERR('permission_denied', 403), ERR('invalid_parameters', 400), { status: 401, raw: '' }, ERR('odd', 409)]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 403, code: 'permission_denied' });
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 400, code: 'invalid_parameters' });
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 401, code: 'unauthorized' });
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 409, code: 'other' });
        expect(t.seen).toHaveLength(4);
        expect(t.sleeps).toEqual([]);
      });
      it('503, a timeout, a network error, a 408 or 429 on all 3 attempts is unknown', async () => {
        for (const reply of [{ status: 503 }, 'timeout', 'network', { status: 408, raw: '' }, { status: 429 }] as Reply[]) {
          const t = setup([reply, reply, reply, ok({})]);
          expect(await t.client[c.name](GID, 0), JSON.stringify(reply)).toEqual({ kind: 'unknown' });
          expect(t.seen).toHaveLength(3);
          expect(t.sleeps).toEqual([500, 1000]);
          expect(t.runs).toHaveLength(3);
        }
      });
      it('a refused redirect is unknown at once; a 2xx that is not 200, or a 302, is unknown too', async () => {
        const r = setup(['redirect', ok({})]);
        expect(await r.client[c.name](GID, 0)).toEqual({ kind: 'unknown' });
        expect(r.seen).toHaveLength(1);
        const s = setup([ok({}, 204), { status: 302, raw: '' }]);
        expect(await s.client[c.name](GID, 0)).toEqual({ kind: 'unknown' });
        expect(await s.client[c.name](GID, 0)).toEqual({ kind: 'unknown' });
        expect(s.seen).toHaveLength(2);
      });
      it('a key removed before any attempt is refused with status 0 and no request', async () => {
        const holder: { t?: ReturnType<typeof setup> } = {};
        holder.t = setup([ok({})], { onQueued: () => void (holder.t!.state.trading = false) });
        expect(await holder.t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
        expect(holder.t.seen).toEqual([]);
        expect(holder.t.logs).toEqual([`order ${c.call}: refused locally (no-trading-key)`]);
      });
      it('a key removed after a lost attempt is unknown, with no second request', async () => {
        const holder: { t?: ReturnType<typeof setup> } = {};
        let runs = 0;
        holder.t = setup(['timeout', ok({})], {
          onQueued: () => {
            if (++runs === 2) holder.t!.state.trading = false;
          },
        });
        expect(await holder.t.client[c.name](GID, 0)).toEqual({ kind: 'unknown' });
        expect(holder.t.seen).toHaveLength(1);
        expect(holder.t.logs).toContain(`order ${c.call}: not sent (no-trading-key) after a lost attempt; outcome unknown`);
      });
      it('a key removed after a 429 only (nothing lost) is refused with status 0', async () => {
        const holder: { t?: ReturnType<typeof setup> } = {};
        let runs = 0;
        holder.t = setup([{ status: 429 }, ok({})], {
          onQueued: () => {
            if (++runs === 2) holder.t!.state.trading = false;
          },
        });
        expect(await holder.t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
        expect(holder.t.seen).toHaveLength(1);
      });
      it('a writer that rejects the run and a signer that throws are refused not-sent', async () => {
        const w = setup([ok({})], { writerRejects: true });
        expect(await w.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
        const s = setup([ok({})], { signerThrows: true });
        expect(await s.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
        expect(w.seen).toEqual([]);
        expect(s.seen).toEqual([]);
        expect(w.sleeps).toEqual([]);
      });
    });
  }
});

describe('order groups: updateGroupLimit (step 13b)', () => {
  it('sends PUT /portfolio/order_groups/{id}/limit?subaccount=<account> with {"contracts_limit": whole contracts}, the trading key and priority cancel', async () => {
    const t = setup([ok({}), ok({})], { account: () => 3 });
    expect(await t.client.updateGroupLimit(GID, 10_000, 2)).toEqual({ kind: 'done' });
    expect(await t.client.updateGroupLimit(UUID_GID, 200, 3)).toEqual({ kind: 'done' });
    expect(t.seen).toHaveLength(2);
    const [a, b] = t.seen;
    expect(a!.method).toBe('PUT');
    expect(a!.path).toBe(`${GROUP_ROUTE}/grp-1/limit?subaccount=3&exchange_index=2`);
    expect(a!.rawBody).toBe('{"contracts_limit":100}');
    expect(b!.path).toBe(`${GROUP_ROUTE}/${UUID_GID}/limit?subaccount=3&exchange_index=3`);
    expect(b!.rawBody).toBe('{"contracts_limit":2}');
    for (const s of t.seen) {
      expect(s.headers['Content-Type']).toBe('application/json');
      expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
      expect(sigPresent(s.headers)).toBe(true);
      expect(s.redirect).toBe('error');
      expect(s.signal).toBe(true);
    }
    expect(t.runs).toEqual([
      { priority: 'cancel', cost: GROUP_COST },
      { priority: 'cancel', cost: GROUP_COST },
    ]);
    expect(t.logs).toEqual(['order group-update: done', 'order group-update: done']);
  });

  it('names the primary account (?subaccount=0) when the trading account is none or invalid, as the group reads do', async () => {
    for (const account of [() => undefined, () => 64, () => 0, () => { throw new Error('boom'); }] as (() => number | undefined)[]) {
      const t = setup([ok({})], { account });
      expect(await t.client.updateGroupLimit(GID, 100, 0)).toEqual({ kind: 'done' });
      expect(t.seen[0]!.path).toBe(`${GROUP_ROUTE}/grp-1/limit?subaccount=0&exchange_index=0`);
    }
  });

  it('names the account of the send, not the one of the call: an account that changes while the update waits in the queue', async () => {
    let account: number | undefined = 2;
    const t = setup([ok({})], { account: () => account, onQueued: () => void (account = 4) });
    expect(await t.client.updateGroupLimit(GID, 100, 0)).toEqual({ kind: 'done' });
    expect(t.seen[0]!.path).toBe(`${GROUP_ROUTE}/grp-1/limit?subaccount=4&exchange_index=0`);
  });

  it('signs the path only: the query is not signed', async () => {
    const signed: string[] = [];
    const rec = { kind: 'ed25519' as const, sign: (text: string) => (signed.push(text), 'sig') };
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 200, text: async () => '{}' }),
      tradingKey: () => ({ signer: rec, keyId: KEY_ID }),
      readKey: () => ({ signer: rec, keyId: READ_KEY_ID }),
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 5,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      now: () => 1_234_567,
      log: () => undefined,
    });
    await client.updateGroupLimit(UUID_GID, 10_000, 3);
    expect(signed).toEqual([`1234567PUT${BASE_PATH}/portfolio/order_groups/${UUID_GID}/limit`]);
  });

  it('a synthetic client and no trading key are refused with no request; the read key does not stand in', async () => {
    const s = setup([ok({})], { synthetic: true });
    expect(await s.client.updateGroupLimit(GID, 200, 0)).toEqual(refusedShape('synthetic'));
    expect(s.logs).toEqual(['order group-update: refused locally (synthetic)']);
    const n = setup([ok({})], { trading: false, read: true });
    expect(await n.client.updateGroupLimit(GID, 200, 0)).toEqual(refusedShape('no-trading-key'));
    expect(n.logs).toEqual(['order group-update: refused locally (no-trading-key)']);
    for (const t of [s, n]) {
      expect(t.seen).toEqual([]);
      expect(t.runs).toEqual([]);
      expect(t.sleeps).toEqual([]);
    }
  });

  it('refuses a bad ID as bad-request with no request, after the key check', async () => {
    const t = setup([ok({})]);
    for (const bad of ['', 'a b', 'a/b', '.', '..', 'a.b', 'x'.repeat(201), 5, null, undefined] as unknown[]) {
      expect(await t.client.updateGroupLimit(bad as string, 200, 0), String(bad)).toEqual(refusedShape('bad-request'));
    }
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    const k = setup([], { trading: false });
    expect(await k.client.updateGroupLimit('', 200, 0)).toEqual(refusedShape('no-trading-key'));
  });

  it('refuses a limit that is not whole contracts from 100 to MAX_GROUP_LIMIT as bad-request, with no request', async () => {
    const t = setup([ok({})]);
    const bads = [0, 1, 99, 101, 150, 100_000_100, 1.5, 100.5, NaN, Infinity, -Infinity, -100, Number.MAX_SAFE_INTEGER + 2, '10000', null, undefined, {}, [200], true] as unknown[];
    for (const bad of bads) {
      expect(await t.client.updateGroupLimit(GID, bad as number, 0), String(bad)).toEqual(refusedShape('bad-request'));
    }
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
    expect(t.logs.every((l) => l === 'order group-update: refused locally (bad-request)')).toBe(true);
    expect(t.logs).toHaveLength(bads.length);
  });

  it('takes the limits 100 and MAX_GROUP_LIMIT', async () => {
    const t = setup([ok({}), ok({})]);
    expect(await t.client.updateGroupLimit(GID, 100, 0)).toEqual({ kind: 'done' });
    expect(await t.client.updateGroupLimit(GID, MAX_GROUP_LIMIT, 0)).toEqual({ kind: 'done' });
    expect(t.seen.map((s) => s.rawBody)).toEqual(['{"contracts_limit":1}', '{"contracts_limit":1000000}']);
  });

  it('answers as a trigger does: 404 not-found with its code, a 4xx refused, after a lost attempt any 4xx unknown, and unknown for the rest', async () => {
    const nf = setup([ERR('order_group_not_found', 404)]);
    expect(await nf.client.updateGroupLimit(GID, 200, 0)).toEqual({ kind: 'not-found', code: 'order_group_not_found' });
    expect(nf.logs).toEqual(['order group-update: Kalshi says not found (404, order_group_not_found)']);
    const rf = setup([ERR('invalid_parameters', 400)]);
    expect(await rf.client.updateGroupLimit(GID, 200, 0)).toEqual({ kind: 'refused', status: 400, code: 'invalid_parameters' });
    expect(rf.logs).toEqual(['order group-update: Kalshi refused it (400, invalid_parameters)']);
    const lost = setup([{ status: 503 }, ERR('invalid_parameters', 400)]);
    expect(await lost.client.updateGroupLimit(GID, 200, 0)).toEqual({ kind: 'unknown' });
    const retried = setup([{ status: 503 }, ok({})]);
    expect(await retried.client.updateGroupLimit(GID, 200, 0)).toEqual({ kind: 'done' });
    expect(retried.runs).toHaveLength(2);
    const gone = setup(['timeout', 'timeout', 'timeout', ok({})]);
    expect(await gone.client.updateGroupLimit(GID, 200, 0)).toEqual({ kind: 'unknown' });
    expect(gone.seen).toHaveLength(3);
    const odd = setup([ok({}, 204)]);
    expect(await odd.client.updateGroupLimit(GID, 200, 0)).toEqual({ kind: 'unknown' });
  });

  it('a key removed before the send is refused with status 0, and the log has no ID', async () => {
    const holder: { t?: ReturnType<typeof setup> } = {};
    holder.t = setup([ok({})], { onQueued: () => void (holder.t!.state.trading = false) });
    expect(await holder.t.client.updateGroupLimit(GID, 200, 0)).toEqual(refusedShape('no-trading-key'));
    expect(holder.t.seen).toEqual([]);
    for (const l of holder.t.logs) expect(l).not.toContain(GID);
  });
});

describe('Kalshi-issued IDs and tickers: "." and ".." are refused, other dots are taken', () => {
  it('getOrder refuses "." and ".." as bad-request with no request', async () => {
    const t = setup([ok({ order: ORDER }), ok({ order: ORDER })]);
    expect(await t.client.getOrder('.')).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(await t.client.getOrder('..')).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(t.seen).toEqual([]);
    expect(t.logs).toEqual(['order get-order: refused locally (bad-request)', 'order get-order: refused locally (bad-request)']);
  });
  it('cancel refuses "." and ".." as an order ID or a ticker, as bad-request with no request', async () => {
    const t = setup([ok({ reduced_by: '1.00' })]);
    for (const [orderId, ticker] of [['..', 'T'], ['.', 'T'], ['o1', '..'], ['o1', '.']] as const) {
      expect(await t.client.cancel(orderId, ticker), `${orderId} ${ticker}`).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    }
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]);
  });
  it('getOrder and cancel take "a.b" and "...", which no URL parser collapses', async () => {
    const t = setup([{ status: 404, raw: '' }, { status: 404, raw: '' }, ok({ reduced_by: '1.00' }), ok({ reduced_by: '1.00' })]);
    expect(await t.client.getOrder('a.b')).toEqual({ kind: 'not-found' });
    expect(await t.client.getOrder('...')).toEqual({ kind: 'not-found' });
    await t.client.cancel('a.b', 'T');
    await t.client.cancel('...', 'T');
    expect(t.seen).toHaveLength(4);
    expect(t.seen.map((s) => s.path)).toEqual([
      `${BASE_PATH}/portfolio/orders/a.b`,
      `${BASE_PATH}/portfolio/orders/...`,
      `${BASE_PATH}/portfolio/events/orders/a.b?market_ticker=T`,
      `${BASE_PATH}/portfolio/events/orders/...?market_ticker=T`,
    ]);
  });
});

describe('order groups: a get after a lost attempt', () => {
  it('a 404 after a 503 is still not-found with its code (a get changes nothing)', async () => {
    const t = setup([{ status: 503 }, ERR('order_group_not_found', 404)]);
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'not-found', code: 'order_group_not_found' });
    expect(t.seen).toHaveLength(2);
  });
});

describe('order groups: logging', () => {
  const SECRET_ID = 'GRPSECRET-9f3a-xy';
  const NEW_ID = 'NEWGRPSECRET-5';
  const ORDER_ID = 'ORDSECRET-1';
  const scenarios: { name: string; replies: Reply[]; run: (c: Client) => Promise<unknown>; setup?: Setup }[] = [
    { name: 'create ok', replies: [ok({ order_group_id: NEW_ID }, 201)], run: (c) => c.createGroup(300, 0) },
    { name: 'create unreadable', replies: [ok({ order_group_id: 7, other: NEW_ID }, 201)], run: (c) => c.createGroup(300, 0) },
    { name: 'create odd ID', replies: [ok({ order_group_id: `${NEW_ID} a/b` }, 201)], run: (c) => c.createGroup(300, 0) },
    { name: 'create refused', replies: [ERR('exceeded_order_group_contracts_limit', 400, NEW_ID)], run: (c) => c.createGroup(300, 0) },
    { name: 'create lost', replies: [{ status: 503 }, 'timeout', 'network'], run: (c) => c.createGroup(300, 0) },
    { name: 'create no answer', replies: ['network', 'timeout'], run: (c) => c.createGroup(300, 0) },
    { name: 'create 429s', replies: [{ status: 429 }, { status: 429 }, { status: 429 }], run: (c) => c.createGroup(300, 0) },
    { name: 'create redirect', replies: ['redirect'], run: (c) => c.createGroup(300, 0) },
    { name: 'create bad limit', replies: [], run: (c) => c.createGroup(150, 0) },
    { name: 'get ok', replies: [ok({ ...GOOD_GROUP, orders: [ORDER_ID], id: SECRET_ID })], run: (c) => c.getGroup(SECRET_ID) },
    { name: 'get unreadable', replies: [ok({ orders: [ORDER_ID] })], run: (c) => c.getGroup(SECRET_ID) },
    { name: 'get not found', replies: [ERR('order_group_not_found', 404, SECRET_ID)], run: (c) => c.getGroup(SECRET_ID) },
    { name: 'get failed', replies: [ERR('permission_denied', 403, SECRET_ID)], run: (c) => c.getGroup(SECRET_ID) },
    { name: 'get lost', replies: ['network', { status: 503 }, 'timeout'], run: (c) => c.getGroup(SECRET_ID) },
    { name: 'get bad id', replies: [], run: (c) => c.getGroup(`${SECRET_ID}\n`) },
    { name: 'list ok', replies: [ok({ order_groups: [{ id: SECRET_ID, is_auto_cancel_enabled: true, orders: [ORDER_ID] }] })], run: (c) => c.listGroups() },
    { name: 'list unreadable', replies: [ok({ order_groups: [{ id: SECRET_ID }] })], run: (c) => c.listGroups() },
    { name: 'list failed', replies: [ERR('permission_denied', 403, SECRET_ID)], run: (c) => c.listGroups() },
    { name: 'list empty', replies: [ok({})], run: (c) => c.listGroups() },
    { name: 'get bad ID form', replies: [], run: (c) => c.getGroup(`${SECRET_ID} a/b`) },
    { name: 'get lost then 404', replies: [{ status: 503 }, ERR('order_group_not_found', 404, SECRET_ID)], run: (c) => c.getGroup(SECRET_ID) },
    { name: 'get no read key', replies: [], run: (c) => c.getGroup(SECRET_ID), setup: { read: false } },
    { name: 'list no read key', replies: [], run: (c) => c.listGroups(), setup: { read: false } },
    { name: 'create refused, an unknown code', replies: [ERR('insufficient_scope', 403, SECRET_ID)], run: (c) => c.createGroup(300, 0) },
    { name: 'get not found, an unknown code', replies: [ERR('group_gone', 404, SECRET_ID)], run: (c) => c.getGroup(SECRET_ID) },
    { name: 'get failed, an unknown code', replies: [ERR('insufficient_scope', 403, SECRET_ID)], run: (c) => c.getGroup(SECRET_ID) },
    { name: 'list failed, an unknown code', replies: [ERR('insufficient_scope', 403, SECRET_ID)], run: (c) => c.listGroups() },
    ...CHANGES.flatMap((c) => [
      { name: `${c.name} done`, replies: [ok({})], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} not found`, replies: [ERR('order_group_not_found', 404, SECRET_ID)], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} refused`, replies: [ERR('permission_denied', 403, SECRET_ID)], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} refused, an unknown code`, replies: [ERR('insufficient_scope', 403, SECRET_ID)], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} not found, an unknown code`, replies: [ERR('group_gone', 404, SECRET_ID)], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} lost then an unknown code`, replies: [{ status: 503 }, ERR('group_gone', 400, SECRET_ID)], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} lost`, replies: [{ status: 429 }, { status: 503 }, 'timeout'] as Reply[], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} lost then 404`, replies: [{ status: 503 }, ERR('order_group_not_found', 404, SECRET_ID)], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} lost then 400`, replies: [{ status: 503 }, ERR('invalid_parameters', 400, SECRET_ID)], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} 429 then 400`, replies: [{ status: 429 }, ERR('invalid_parameters', 400, SECRET_ID)], run: (cl: Client) => cl[c.name](SECRET_ID, 0) },
      { name: `${c.name} bad id`, replies: [], run: (cl: Client) => cl[c.name](`${SECRET_ID}\u0000`, 0) },
      { name: `${c.name} bad ID form`, replies: [], run: (cl: Client) => cl[c.name](`${SECRET_ID} a/b`, 0) },
      { name: `${c.name} no key`, replies: [], run: (cl: Client) => cl[c.name](SECRET_ID, 0), setup: { trading: false } },
    ]),
  ];
  it('no log line contains a group ID, an order ID, Kalshi\'s message or details, a key ID or a signature', async () => {
    let lines = 0;
    for (const s of scenarios) {
      const t = setup([...s.replies], s.setup);
      await s.run(t.client);
      // a successful read logs nothing, so a scenario may have no lines
      for (const line of t.logs) {
        lines += 1;
        expect(line, s.name).toMatch(/^order group-(create|get|list|trigger|reset|delete): /);
        for (const secret of ['GRPSECRET', 'ORDSECRET', encodeURIComponent(SECRET_ID), 'SECRET-MESSAGE', 'SECRET-DETAILS', KEY_ID, READ_KEY_ID, SIG]) {
          expect(line.includes(secret), `${s.name}: ${line}`).toBe(false);
        }
      }
    }
    expect(lines).toBeGreaterThan(scenarios.length);
  });
  it('a throwing log sink does not break a group call', async () => {
    const t = setup([ok({})]);
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 200, text: async () => '{}' }),
      tradingKey: () => ({ signer, keyId: KEY_ID }),
      readKey: () => undefined,
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => {
        throw new Error('disk full');
      },
    });
    expect(await client.triggerGroup(GID, 0)).toEqual({ kind: 'done' });
    expect(await client.deleteGroup('', 0)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(t.seen).toEqual([]);
  });
});

// The exact lines (gaps the mutation run found in the group calls): each line is fixed words with a status or a code, never a body or an ID.
describe('order groups: the exact log lines and the answers read', () => {
  const BODY_TEXT = 'BODYTEXT-9d1';
  const NO_ANSWER_LINES = (call: string): string[] => [
    `order ${call}: no answer; trying again`,
    `order ${call}: no answer; trying again`,
    `order ${call}: no answer; outcome unknown`,
  ];
  const reads = [
    { name: 'getGroup', call: 'group-get', run: (c: Client) => c.getGroup(GID), good: GOOD_GROUP },
    { name: 'listGroups', call: 'group-list', run: (c: Client) => c.listGroups(), good: { order_groups: [] } },
  ] as const;

  for (const r of reads) {
    describe(`${r.name}: the lines of a read that failed`, () => {
      it('no answer is logged as "no answer", after the three attempts', async () => {
        const t = setup(['network', 'timeout', 'network', ok(r.good)]);
        expect(await r.run(t.client)).toEqual({ kind: 'failed', code: 'other' });
        expect(t.logs).toEqual([...NO_ANSWER_LINES(r.call), `order ${r.call}: read failed (no answer)`]);
      });
      it('a refused redirect ends with no answer and the same words', async () => {
        const t = setup(['redirect', ok(r.good)]);
        expect(await r.run(t.client)).toEqual({ kind: 'failed', code: 'other' });
        expect(t.logs).toEqual([`order ${r.call}: a redirect was refused; outcome unknown`, `order ${r.call}: read failed (no answer)`]);
      });
      it('a local refusal is logged with its own code, not as "no answer"', async () => {
        const holder: { t?: ReturnType<typeof setup> } = {};
        holder.t = setup([ok(r.good)], { onQueued: () => void (holder.t!.state.read = false) });
        expect(await r.run(holder.t.client)).toEqual({ kind: 'failed', code: 'no-read-key' });
        expect(holder.t.logs).toEqual([`order ${r.call}: read failed (no-read-key)`]);
        const w = setup([ok(r.good)], { writerRejects: true });
        expect(await r.run(w.client)).toEqual({ kind: 'failed', code: 'not-sent' });
        expect(w.logs).toEqual([`order ${r.call}: read failed (not-sent)`]);
        const s = setup([ok(r.good)], { signerThrows: true });
        expect(await r.run(s.client)).toEqual({ kind: 'failed', code: 'not-sent' });
        expect(s.logs).toEqual([`order ${r.call}: read failed (not-sent)`]);
      });
      it('a non-200 is logged as this call, with its status and its code and nothing else', async () => {
        const t = setup([ERR('permission_denied', 403, BODY_TEXT), { status: 401, raw: BODY_TEXT }, ERR('odd', 400, BODY_TEXT)]);
        expect(await r.run(t.client)).toEqual({ kind: 'failed', code: 'permission_denied' });
        expect(await r.run(t.client)).toEqual({ kind: 'failed', code: 'unauthorized' });
        expect(await r.run(t.client)).toEqual({ kind: 'failed', code: 'other' });
        expect(t.logs).toEqual([
          `order ${r.call}: read failed (403, permission_denied)`,
          `order ${r.call}: read failed (401, unauthorized)`,
          `order ${r.call}: read failed (400, other, Kalshi's code odd)`,
        ]);
      });
      it('an answer under 400 that is not a 200 (a 204 or a 302, whatever its body) is failed with its status, not read', async () => {
        for (const status of [204, 302]) {
          for (const reply of [{ status, raw: '' }, { status, body: r.good }] as Reply[]) {
            const t = setup([reply]);
            expect(await r.run(t.client), `${status} ${JSON.stringify(reply)}`).toEqual({ kind: 'failed', code: 'other' });
            expect(t.logs).toEqual([`order ${r.call}: read failed (${status}, other)`]);
          }
        }
      });
    });
  }

  it('a get that is not found is logged with its status and code only', async () => {
    const t = setup([ERR('order_group_not_found', 404, BODY_TEXT), { status: 404, raw: '' }]);
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'not-found', code: 'order_group_not_found' });
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'not-found', code: 'not_found' });
    expect(t.logs).toEqual(['order group-get: not found (404, order_group_not_found)', 'order group-get: not found (404, not_found)']);
  });
  it('a get that cannot be read, and a list that is not a list or holds an unreadable item, are logged as unreadable with no body', async () => {
    const g = setup([ok({ is_auto_cancel_enabled: 'yes', orders: [BODY_TEXT] })]);
    expect(await g.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(g.logs).toEqual(['order group-get: read failed (200, unreadable)']);
    for (const reply of [ok({ order_groups: BODY_TEXT }), ok({ order_groups: { x: BODY_TEXT } }), ok({ order_groups: [{ id: BODY_TEXT }] })]) {
      const t = setup([reply]);
      expect(await t.client.listGroups(), JSON.stringify(reply)).toEqual({ kind: 'failed', code: 'unreadable' });
      expect(t.logs).toEqual(['order group-list: read failed (200, unreadable)']);
    }
  });
  it('a group read back lists order IDs of Kalshi\'s form, not the group ID form (a dot, a colon, braces)', async () => {
    const orders = ['ord.1', 'a:b', `{${UUID_GID}}`, 'o 1'];
    const t = setup([ok({ is_auto_cancel_enabled: true, orders })]);
    expect(await t.client.getGroup(GID)).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: true, orderIds: orders } });
    for (const one of orders) {
      const u = setup([ok({ is_auto_cancel_enabled: false, orders: [one] })]);
      expect(await u.client.getGroup(GID), one).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: false, orderIds: [one] } });
    }
  });

  it('a group keeps its ID exactly as Kalshi gives it, upper case included, in a get and in a list', async () => {
    const t = setup([
      ok({ is_auto_cancel_enabled: true, orders: [] }),
      ok({ order_groups: [{ id: 'GRP-Ab_9', is_auto_cancel_enabled: false }] }),
      { status: 201, body: { order_group_id: 'GRP-Ab_9' } },
    ]);
    expect(await t.client.getGroup('GRP-Ab_9')).toStrictEqual({ kind: 'ok', group: { id: 'GRP-Ab_9', autoCancel: true, orderIds: [] } });
    expect(await t.client.listGroups()).toStrictEqual({ kind: 'ok', groups: [{ id: 'GRP-Ab_9', autoCancel: false }] });
    expect(await t.client.createGroup(100, 0)).toStrictEqual({ kind: 'created', orderGroupId: 'GRP-Ab_9' });
  });

  it('a limit given as a number is read as one given as a string (the reading is lenient: it decides nothing)', async () => {
    const t = setup([ok({ is_auto_cancel_enabled: true, orders: [], contracts_limit_fp: 2 }), ok({ order_groups: [{ id: GID, is_auto_cancel_enabled: true, contracts_limit_fp: 1.5 }] })]);
    expect(await t.client.getGroup(GID)).toStrictEqual({ kind: 'ok', group: { id: GID, autoCancel: true, orderIds: [], contractsLimit: 200 } });
    expect(await t.client.listGroups()).toStrictEqual({ kind: 'ok', groups: [{ id: GID, autoCancel: true, contractsLimit: 150 }] });
  });

  it('a create answered with a 204 or a 302 is unknown, logged with its status and no body', async () => {
    for (const status of [204, 302]) {
      const t = setup([{ status, raw: BODY_TEXT }]);
      expect(await t.client.createGroup(300, 0)).toEqual({ kind: 'unknown' });
      expect(t.seen).toHaveLength(1);
      expect(t.logs).toEqual([`order group-create: answer ${status}; outcome unknown`]);
    }
  });

  for (const c of CHANGES) {
    describe(`${c.name}: the exact lines`, () => {
      it('a 204 or a 302 is unknown, logged with its status and no body or ID', async () => {
        for (const status of [204, 302]) {
          const t = setup([{ status, raw: BODY_TEXT }]);
          expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'unknown' });
          expect(t.seen).toHaveLength(1);
          expect(t.logs).toEqual([`order ${c.call}: answer ${status}; outcome unknown`]);
        }
      });
      it('a refused change is logged with its status and its code', async () => {
        const t = setup([ERR('permission_denied', 403, BODY_TEXT), { status: 401, raw: BODY_TEXT }, ERR('odd', 409, BODY_TEXT)]);
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 403, code: 'permission_denied' });
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 401, code: 'unauthorized' });
        expect(await t.client[c.name](GID, 0)).toEqual({ kind: 'refused', status: 409, code: 'other' });
        expect(t.logs).toEqual([
          `order ${c.call}: Kalshi refused it (403, permission_denied)`,
          `order ${c.call}: Kalshi refused it (401, unauthorized)`,
          `order ${c.call}: Kalshi refused it (409, other, Kalshi's code odd)`,
        ]);
      });
    });
  }
});

// Kalshi's own code in a group call's line: shown when it is a plain lowercase word (2 to 41 characters) that is not the mapped code; never its message.
describe('order groups: Kalshi\'s own code in the lines', () => {
  type OwnCase = { name: string; run: (c: Client) => Promise<unknown>; lost: Reply[]; status: number; mapped: string; line: (shown: string) => string };
  const OWN_CASES: OwnCase[] = [
    { name: 'createGroup refused', run: (c) => c.createGroup(300, 0), lost: [], status: 400, mapped: 'other', line: (s) => `order group-create: Kalshi refused it (400, ${s})` },
    { name: 'getGroup not found', run: (c) => c.getGroup(GID), lost: [], status: 404, mapped: 'not_found', line: (s) => `order group-get: not found (404, ${s})` },
    { name: 'getGroup read failed', run: (c) => c.getGroup(GID), lost: [], status: 403, mapped: 'other', line: (s) => `order group-get: read failed (403, ${s})` },
    { name: 'listGroups read failed', run: (c) => c.listGroups(), lost: [], status: 403, mapped: 'other', line: (s) => `order group-list: read failed (403, ${s})` },
    ...CHANGES.flatMap((c): OwnCase[] => [
      { name: `${c.name} refused`, run: (cl) => cl[c.name](GID, 0), lost: [], status: 403, mapped: 'other', line: (s) => `order ${c.call}: Kalshi refused it (403, ${s})` },
      { name: `${c.name} not found`, run: (cl) => cl[c.name](GID, 0), lost: [], status: 404, mapped: 'not_found', line: (s) => `order ${c.call}: Kalshi says not found (404, ${s})` },
      { name: `${c.name} after a lost attempt`, run: (cl) => cl[c.name](GID, 0), lost: [{ status: 503 }], status: 400, mapped: 'other', line: (s) => `order ${c.call}: answer 400 (${s}) after a lost attempt; outcome unknown` },
    ]),
  ];
  const lineFor = async (o: OwnCase, reply: Reply): Promise<string[]> => {
    const t = setup([...o.lost, reply]);
    await o.run(t.client);
    expect(t.seen, o.name).toHaveLength(o.lost.length + 1);
    return t.logs;
  };
  const noMessage = (logs: string[]): void => {
    for (const l of logs) {
      expect(l.includes('SECRET-MESSAGE'), l).toBe(false);
      expect(l.includes('SECRET-DETAILS'), l).toBe(false);
    }
  };

  for (const o of OWN_CASES) {
    it(`${o.name}: an unknown plain code is added to the line, after the mapped one`, async () => {
      const logs = await lineFor(o, ERR('order_group_deleted', o.status));
      expect(logs.at(-1)).toBe(o.line(`${o.mapped}, Kalshi's code order_group_deleted`));
      expect(logs).toHaveLength(o.lost.length + 1);
      noMessage(logs);
    });
    it(`${o.name}: the shortest and the longest plain codes, digits and underscores included, are added`, async () => {
      for (const code of ['ab', 'a_1', `a${'b'.repeat(40)}`]) {
        const logs = await lineFor(o, ERR(code, o.status));
        expect(logs.at(-1), code).toBe(o.line(`${o.mapped}, Kalshi's code ${code}`));
      }
    });
    it(`${o.name}: a code that is not a plain word adds nothing`, async () => {
      for (const code of ['Bad Code', 'x', 'a'.repeat(42), 'a-b', 'BadCode', '1abc', '_abc', '', 'abc ', 'a.b']) {
        const logs = await lineFor(o, ERR(code, o.status));
        expect(logs.at(-1), JSON.stringify(code)).toBe(o.line(o.mapped));
        noMessage(logs);
      }
      const numeric = await lineFor(o, { status: o.status, body: { error: { code: 42, message: 'SECRET-MESSAGE' } } });
      expect(numeric.at(-1)).toBe(o.line(o.mapped));
      // a code that is not text, even one a pattern test would turn into a plain word, adds nothing
      const list = await lineFor(o, { status: o.status, body: { error: { code: ['abc'], message: 'SECRET-MESSAGE' } } });
      expect(list.at(-1)).toBe(o.line(o.mapped));
      const none = await lineFor(o, { status: o.status, body: { error: { message: 'SECRET-MESSAGE', details: 'SECRET-DETAILS' } } });
      expect(none.at(-1)).toBe(o.line(o.mapped));
      const raw = await lineFor(o, { status: o.status, raw: 'not json at all' });
      expect(raw.at(-1)).toBe(o.line(o.mapped));
    });
    it(`${o.name}: a code equal to the mapped one is not repeated`, async () => {
      // 'invalid_parameters' is one of the listed codes, so the mapped code is that code itself, at any status.
      const listed = await lineFor(o, ERR('invalid_parameters', o.status));
      expect(listed.at(-1)).toBe(o.line('invalid_parameters'));
      // 'other' and 'not_found' are the mapped codes of an unlisted code at their statuses.
      const same = await lineFor(o, ERR(o.mapped, o.status));
      expect(same.at(-1)).toBe(o.line(o.mapped));
      noMessage([...listed, ...same]);
    });
    it(`${o.name}: the result is the same whatever the code in the body, and Kalshi's message is never in a line`, async () => {
      const withCode = setup([...o.lost, ERR('order_group_deleted', o.status)]);
      const without = setup([...o.lost, { status: o.status, raw: '' }]);
      expect(await o.run(withCode.client)).toEqual(await o.run(without.client));
      noMessage(withCode.logs);
    });
  }

  it('a code the list maps to something else is shown too: a 401 whose body says permission_denied is unauthorized, with Kalshi\'s code', async () => {
    const t = setup([ERR('permission_denied', 401)]);
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'unauthorized' });
    expect(t.logs).toEqual(["order group-get: read failed (401, unauthorized, Kalshi's code permission_denied)"]);
  });
  it('a failed or unreadable read with no status carries no Kalshi code', async () => {
    const t = setup([ok({ orders: ['o1'] })]);
    expect(await t.client.getGroup(GID)).toEqual({ kind: 'failed', code: 'unreadable' });
    expect(t.logs).toEqual(['order group-get: read failed (200, unreadable)']);
  });
});

describe('a trading key held for cancels only (ordersAllowed)', () => {
  const throwing = (): boolean => {
    throw new Error('x');
  };
  it.each<[string, () => boolean]>([
    ['false', () => false],
    ['a throw', throwing],
    ['"true"', () => 'true' as never],
    ['1', () => 1 as never],
    ['undefined', () => undefined as never],
  ])('a create is refused no-trading-key with nothing sent when ordersAllowed is %s', async (_name, allowed) => {
    const t = setup([ok(CREATED, 201)], { ordersAllowed: allowed });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(t.seen).toEqual([]);
    expect(t.runs).toEqual([]); // refused before it was queued
    expect(t.logs).toEqual(['order create: refused locally (no-trading-key)']);
  });
  it('a create goes when ordersAllowed is exactly true, and when the option is absent', async () => {
    const given = setup([ok(CREATED, 201)], { ordersAllowed: () => true });
    expect(await given.client.create(REQUEST)).toMatchObject({ kind: 'placed', orderId: 'ord-1' });
    expect(given.seen).toHaveLength(1);
    const absent = setup([ok(CREATED, 201)]);
    expect(await absent.client.create(REQUEST)).toMatchObject({ kind: 'placed' });
  });
  it('a create queued while allowed is refused at the send when the key turned cancels-only meanwhile', async () => {
    let allowed = true;
    const t = setup([ok(CREATED, 201)], { ordersAllowed: () => allowed, onQueued: () => void (allowed = false) });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(t.runs).toHaveLength(1);
    expect(t.seen).toEqual([]);
  });
  it('a synthetic client still says synthetic first', async () => {
    const t = setup([], { synthetic: true, ordersAllowed: () => false });
    expect(await t.client.create(REQUEST)).toEqual({ kind: 'refused', status: 0, code: 'synthetic' });
  });
  it('a cancel, a batch cancel and the group create, trigger, reset and delete still send with the key', async () => {
    const t = setup(
      [ok({ reduced_by: '1.00' }), ok({ orders: [{ order_id: 'o', reduced_by_fp: '1.00' }] }), ok({ order_group_id: GID }, 201), ok({}), ok({}), ok({})],
      { ordersAllowed: () => false },
    );
    await t.client.cancel('o', 'KX-1');
    await t.client.batchCancel([{ orderId: 'o', marketTicker: 'KX-1' }]);
    expect(await t.client.createGroup(500, 0)).toEqual({ kind: 'created', orderGroupId: GID });
    await t.client.triggerGroup(GID, 0);
    await t.client.resetGroup(GID, 0);
    await t.client.deleteGroup(GID, 0);
    expect(t.seen.map((s) => `${s.method} ${s.path.split('?')[0]!.replace(BASE_PATH, '')}`)).toEqual([
      'DELETE /portfolio/events/orders/o',
      'DELETE /portfolio/events/orders/batched',
      'POST /portfolio/order_groups/create',
      `PUT /portfolio/order_groups/${GID}/trigger`,
      `PUT /portfolio/order_groups/${GID}/reset`,
      `DELETE /portfolio/order_groups/${GID}`,
    ]);
    expect(t.logs.join(' | ')).not.toContain('no-trading-key');
  });
  it('the group limit update (the caps lift and its end) still sends when ordersAllowed is false: it only moves a limit, never places an order', async () => {
    const t = setup([ok({})], { ordersAllowed: () => false });
    expect(await t.client.updateGroupLimit(GID, 10_000, 2)).toEqual({ kind: 'done' });
    expect(t.seen.map((s) => `${s.method} ${s.path.split('?')[0]!.replace(BASE_PATH, '')}`)).toEqual([`PUT /portfolio/order_groups/${GID}/limit`]);
    expect(t.logs.join(' | ')).not.toContain('no-trading-key');
  });
});
