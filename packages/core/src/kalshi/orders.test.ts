import { describe, expect, it, vi } from 'vitest';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import { createOrderClient, type FillReader, type OrderClient } from './orders';
import { Priority, TokenBucket } from './rate-limiter';

const READ_KEY_ID = 'READKEYID-SECRET-0002';
const SIG = 'SIGNATURE-SECRET-VALUE';
const signer = { kind: 'ed25519' as const, sign: () => SIG };
const PROD = KALSHI_BASE_URLS.production;
const BASE_PATH = '/trade-api/v2';

type Reply = { status: number; body?: unknown; raw?: string } | 'timeout' | 'network' | 'redirect' | 'text-fails';
type Seen = { url: string; path: string; method: string; headers: Record<string, string>; redirect: string; signal: boolean };

function ok(body: unknown, status = 200): Reply {
  return { status, body };
}
const ERR = (code: string, status: number, details: unknown = 'SECRET-DETAILS'): Reply => ({ status, body: { error: { code, message: 'SECRET-MESSAGE', details } } });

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
  read?: boolean;
  timeoutMs?: number;
  /** The signer throws. */
  signerThrows?: boolean;
}

function setup(replies: Reply[], s: Setup = {}) {
  const seen: Seen[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const state = { read: s.read !== false };
  const useSigner = s.signerThrows
    ? {
        kind: 'ed25519' as const,
        sign: (): string => {
          throw new Error('no signature');
        },
      }
    : signer;
  const readLimiter = new TokenBucket({ tokensPerSecond: 1000 });
  const acquire = vi.spyOn(readLimiter, 'acquire');
  const throttledRead = vi.spyOn(readLimiter, 'throttled');
  const succeededRead = vi.spyOn(readLimiter, 'succeeded');
  const client: OrderClient & FillReader = createOrderClient({
    environment: s.environment ?? 'production',
    synthetic: s.synthetic ?? false,
    baseUrl: s.baseUrl ?? PROD,
    readKey: () => (state.read ? { signer: useSigner, keyId: READ_KEY_ID } : undefined),
    readLimiter,
    timeoutMs: s.timeoutMs,
    sleep: async (ms) => void sleeps.push(ms),
    log: (line) => void logs.push(line),
    fetch: async (url, init) => {
      const u = new URL(url);
      seen.push({ url, path: u.pathname + u.search, method: init.method, headers: init.headers, redirect: init.redirect, signal: init.signal instanceof AbortSignal });
      const r = replies.shift() ?? { status: 500, body: {} };
      if (r === 'timeout') throw new DOMException('timed out', 'TimeoutError');
      if (r === 'network') throw new TypeError('fetch failed');
      if (r === 'redirect') throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') });
      if (r === 'text-fails') return { status: 200, text: async () => Promise.reject(new Error('reset')) };
      return { status: r.status, text: async () => r.raw ?? JSON.stringify(r.body ?? {}) };
    },
  });
  return { client, seen, logs, sleeps, acquire, throttledRead, succeededRead, state, replies };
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

describe('the base address', () => {
  it('drops a trailing slash from the address, in the URL and in the signed path', async () => {
    const t = setup([ok({ order: ORDER })], { baseUrl: `${PROD}/` });
    await t.client.getOrder('ord-1');
    expect(t.seen[0]!.url).toBe(`${PROD}/portfolio/orders/ord-1`);
    const signed: string[] = [];
    const rec = { kind: 'ed25519' as const, sign: (text: string) => (signed.push(text), 'sig') };
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: `${PROD}/`,
      fetch: async () => ({ status: 200, text: async () => JSON.stringify({ order: ORDER }) }),
      readKey: () => ({ signer: rec, keyId: READ_KEY_ID }),
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      now: () => 7,
      log: () => undefined,
    });
    await client.getOrder('ord-1');
    expect(signed).toEqual([`7GET${BASE_PATH}/portfolio/orders/ord-1`]);
  });
  it('signs and sends to a loopback fake with no path as given', async () => {
    const t = setup([ok({ order: ORDER })], { baseUrl: 'http://127.0.0.1:4321' });
    await t.client.getOrder('ord-1');
    expect(t.seen[0]!.url).toBe('http://127.0.0.1:4321/portfolio/orders/ord-1');
  });
});

describe('local refusals', () => {
  const noRequest = (t: ReturnType<typeof setup>) => {
    expect(t.seen).toEqual([]);
    expect(t.acquire).not.toHaveBeenCalled();
  };
  it('a synthetic client refuses every call, and sends nothing', async () => {
    const t = setup([], { synthetic: true });
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(await t.client.historicalCutoff()).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(await t.client.getFills({})).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(await t.client.getHistoricalFills({})).toEqual({ kind: 'failed', code: 'synthetic' });
    noRequest(t);
  });
  it('a synthetic client refuses before it looks at the key or the query', async () => {
    const t = setup([], { synthetic: true, read: false });
    expect(await t.client.getOrders({ ticker: '' })).toEqual({ kind: 'failed', code: 'synthetic' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'synthetic' });
  });
  it('a missing read key refuses the reads', async () => {
    const t = setup([], { read: false });
    expect(await t.client.getOrders({})).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(await t.client.getFills({})).toEqual({ kind: 'failed', code: 'no-read-key' });
    noRequest(t);
  });
  it('a key source that throws counts as no key', async () => {
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => Promise.reject(new Error('never')),
      readKey: () => {
        throw new Error('boom');
      },
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      log: () => undefined,
    });
    expect(await client.getOrder('o')).toEqual({ kind: 'failed', code: 'no-read-key' });
  });
  it('a signer that throws is not-sent, with no request', async () => {
    const t = setup([ok({ order: ORDER })], { signerThrows: true });
    expect(await t.client.getOrder('o')).toEqual({ kind: 'failed', code: 'not-sent' });
    expect(t.seen).toEqual([]);
    expect(t.logs).toEqual(['order get-order: not sent (not-sent)', 'order get-order: read failed (0, not-sent)']);
  });
  it('refuses a read with a bad query or order ID without a request', async () => {
    const t = setup([]);
    for (const q of [{ ticker: '' }, { ticker: 'a\nb' }, { ticker: 'x'.repeat(201) }, { status: 'open' as never }, { minTs: -1 }, { minTs: 1.5 }, { limit: 0 }, { limit: 1001 }, { limit: 2.5 }]) {
      expect(await t.client.getOrders(q)).toEqual({ kind: 'failed', code: 'bad-request' });
    }
    expect(await t.client.getOrder('')).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(await t.client.getOrder('a\nb')).toEqual({ kind: 'failed', code: 'bad-request' });
    noRequest(t);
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
    expect(s.redirect).toBe('error');
    expect(t.acquire).toHaveBeenCalledWith(10, 0);
    expect(t.succeededRead).toHaveBeenCalledTimes(1);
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
    expect(s.redirect).toBe('error');
    expect(t.acquire).toHaveBeenCalledWith(10, 0);
    expect(t.succeededRead).toHaveBeenCalledTimes(1);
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
    expect(t.acquire).not.toHaveBeenCalled();
    expect(t.logs).toHaveLength(bad.length);
    expect(t.logs[0]).toBe('order get-historical-orders: refused locally (bad-request)');
  });
  it('with no read key it refuses locally, as no-read-key, before it looks at the query', async () => {
    const t = setup([], { read: false });
    expect(await t.client.getHistoricalOrders({})).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(await t.client.getHistoricalOrders({ limit: 0 })).toEqual({ kind: 'failed', code: 'no-read-key' });
    expect(t.seen).toEqual([]);
    expect(t.acquire).not.toHaveBeenCalled();
    expect(t.logs[0]).toBe('order get-historical-orders: refused locally (no-read-key)');
  });
  it('a synthetic client refuses it, and so does one with no read key', async () => {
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
    expect(s.redirect).toBe('error');
    expect(t.acquire).toHaveBeenCalledWith(10, 0);
    expect(t.succeededRead).toHaveBeenCalledTimes(1);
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
    const t = setup([], { read: false });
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
      expect(s.redirect).toBe('error');
      expect(t.acquire).toHaveBeenCalledTimes(1);
      expect(t.acquire).toHaveBeenCalledWith(10, Priority.Background);
      expect(t.succeededRead).toHaveBeenCalledTimes(1);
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
      expect(t.acquire).not.toHaveBeenCalled();
      expect(t.logs).toHaveLength(bad.length);
      expect(t.logs[0]).toBe(`order ${call}: refused locally (bad-request)`);
    });
    it('with no read key it refuses locally before it looks at the query; a synthetic client and one with no read key refuse too', async () => {
      const t = setup([], { read: false });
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
describe('Kalshi-issued IDs and tickers: "." and ".." are refused, other dots are taken', () => {
  it('getOrder refuses "." and ".." as bad-request with no request', async () => {
    const t = setup([ok({ order: ORDER }), ok({ order: ORDER })]);
    expect(await t.client.getOrder('.')).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(await t.client.getOrder('..')).toEqual({ kind: 'failed', code: 'bad-request' });
    expect(t.seen).toEqual([]);
    expect(t.logs).toEqual(['order get-order: refused locally (bad-request)', 'order get-order: refused locally (bad-request)']);
  });
  it('getOrder takes "a.b" and "...", which no URL parser collapses', async () => {
    const t = setup([{ status: 404, raw: '' }, { status: 404, raw: '' }]);
    expect(await t.client.getOrder('a.b')).toEqual({ kind: 'not-found' });
    expect(await t.client.getOrder('...')).toEqual({ kind: 'not-found' });
    expect(t.seen.map((s) => s.path)).toEqual([`${BASE_PATH}/portfolio/orders/a.b`, `${BASE_PATH}/portfolio/orders/...`]);
  });
});
