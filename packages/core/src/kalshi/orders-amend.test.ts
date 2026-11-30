/**
 * The order client's amend (fluffyfiesta's decision 26 point 2; Kalshi's Amend Order V2, read on docs.kalshi.com on 2026-11-27): the request, the reply, the
 * refusals, the unknown outcome and the write bucket. Against a fake fetch, as orders.test.ts tests create and cancel: nothing reaches Kalshi.
 */
import { describe, expect, it } from 'vitest';
import { KALSHI_BASE_URLS } from '@improvedbroccoli/kalshi-sign';
import { AMEND_COST, createOrderClient, MAX_CREATE_COUNT, type AmendRequest, type OrderClientOptions } from './orders';
import { createPriorityWriter, type PriorityWriter, type WritePriority } from './priority-writer';
import { TokenBucket } from './rate-limiter';

const KEY_ID = 'KEYID-SECRET-0001';
const READ_KEY_ID = 'READKEYID-SECRET-0002';
const SIG = 'SIGNATURE-SECRET-VALUE';
const signer = { kind: 'ed25519' as const, sign: () => SIG };
const PROD = KALSHI_BASE_URLS.production;
const BASE_PATH = '/trade-api/v2';

/** `textFails`: the status arrives and the body then fails mid-read (`text()` rejects). */
type Reply = { status: number; body?: unknown; raw?: string; textFails?: boolean } | 'timeout' | 'network' | 'redirect' | 'text-fails';
type Seen = { url: string; path: string; method: string; headers: Record<string, string>; body: unknown; redirect: string; signal: boolean };

const ok = (body: unknown, status = 200): Reply => ({ status, body });
const ERR = (code: string, status: number, details: unknown = 'SECRET-DETAILS'): Reply => ({ status, body: { error: { code, message: 'SECRET-MESSAGE', details } } });

const AMEND: AmendRequest = {
  orderId: 'ord-1',
  ticker: 'KXTEST-26NOV17-T50',
  bookSide: 'bid',
  yesPrice: 5700,
  filledCount: 40,
  remainingCount: 60,
  clientOrderId: '3f2c8e1a-0b7d-4c52-9a6e-1d2f3a4b5c6d',
  subaccount: 0,
};
const AMENDED = { order_id: 'ord-1', client_order_id: AMEND.clientOrderId, ts_ms: 1_700_000_000_000 };

interface Setup {
  synthetic?: boolean;
  trading?: boolean;
  /** Runs inside the writer, after the queue wait and before the task. */
  onQueued?: () => void;
  writerRejects?: boolean;
  signerThrows?: boolean;
  ordersAllowed?: () => boolean;
  /** A real writer instead of the recording one. */
  writer?: PriorityWriter;
  now?: () => number;
}

function setup(replies: Reply[], s: Setup = {}) {
  const seen: Seen[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const runs: { priority: WritePriority; cost: number }[] = [];
  let throttled = 0;
  let succeeded = 0;
  const state = { trading: s.trading !== false };
  const useSigner = s.signerThrows
    ? {
        kind: 'ed25519' as const,
        sign: (): string => {
          throw new Error('no signature');
        },
      }
    : signer;
  const writer: PriorityWriter = s.writer ?? {
    run: async (priority, cost, task) => {
      if (s.writerRejects) throw new Error('the writer is stopped');
      runs.push({ priority, cost });
      s.onQueued?.();
      return task();
    },
    throttled: () => void (throttled += 1),
    succeeded: () => void (succeeded += 1),
    capacity: () => 100,
    stop: () => undefined,
  };
  const options: OrderClientOptions = {
    environment: 'production',
    synthetic: s.synthetic ?? false,
    baseUrl: PROD,
    tradingKey: () => (state.trading ? { signer: useSigner, keyId: KEY_ID } : undefined),
    readKey: () => ({ signer: useSigner, keyId: READ_KEY_ID }),
    account: () => 0,
    ...(s.ordersAllowed === undefined ? {} : { ordersAllowed: s.ordersAllowed }),
    ...(s.now === undefined ? {} : { now: s.now }),
    writer,
    readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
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
      seen.push({ url, path: u.pathname + u.search, method: init.method, headers: init.headers, body, redirect: init.redirect, signal: init.signal instanceof AbortSignal });
      const r = replies.shift() ?? { status: 500, body: {} };
      if (r === 'timeout') throw new DOMException('timed out', 'TimeoutError');
      if (r === 'network') throw new TypeError('fetch failed');
      if (r === 'redirect') throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') });
      if (r === 'text-fails') return { status: 200, text: async () => Promise.reject(new Error('reset')) };
      if (r.textFails) return { status: r.status, text: async () => Promise.reject(new Error('reset')) };
      return { status: r.status, text: async () => r.raw ?? JSON.stringify(r.body ?? {}) };
    },
  };
  const client = createOrderClient(options);
  return { client, seen, logs, sleeps, runs, state, throttled: () => throttled, succeeded: () => succeeded };
}

const noRequest = (t: ReturnType<typeof setup>) => {
  expect(t.seen).toEqual([]);
  expect(t.runs).toEqual([]);
};

describe('amend: the request', () => {
  it('POSTs the amend path with the account in the query, the exact body, and the trading key', async () => {
    const t = setup([ok(AMENDED)]);
    await t.client.amend(AMEND);
    expect(t.seen).toHaveLength(1);
    const s = t.seen[0]!;
    expect(s.method).toBe('POST');
    expect(s.url).toBe(`${PROD}/portfolio/events/orders/ord-1/amend?subaccount=0`);
    expect(s.body).toEqual({ ticker: 'KXTEST-26NOV17-T50', side: 'bid', price: '0.5700', count: '1.00', client_order_id: AMEND.clientOrderId });
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(s.headers['KALSHI-ACCESS-SIGNATURE']).toBe(SIG);
    expect(s.headers['KALSHI-ACCESS-TIMESTAMP']).toMatch(/^\d+$/);
    expect(s.headers['Content-Type']).toBe('application/json');
    expect(s.redirect).toBe('error');
    expect(s.signal).toBe(true);
  });
  it.each<[number, number, string]>([
    [40, 60, '1.00'],
    [0, 100, '1.00'],
    [250, 1, '2.51'],
    [100, 300, '4.00'],
  ])('sends the total as count: %s filled and %s to rest is %s', async (filledCount, remainingCount, count) => {
    const t = setup([ok(AMENDED)]);
    await t.client.amend({ ...AMEND, filledCount, remainingCount });
    expect(t.seen[0]!.body).toMatchObject({ count });
  });
  it('sends the price in $0.0001 units as create does, at both ends of the range, and an ask as ask', async () => {
    const t = setup([ok(AMENDED), ok(AMENDED)]);
    await t.client.amend({ ...AMEND, yesPrice: 1, bookSide: 'ask' });
    await t.client.amend({ ...AMEND, yesPrice: 9999 });
    expect(t.seen[0]!.body).toMatchObject({ price: '0.0001', side: 'ask' });
    expect(t.seen[1]!.body).toMatchObject({ price: '0.9999', side: 'bid' });
  });
  it('sends client_order_id and updated_client_order_id only when given', async () => {
    const t = setup([ok(AMENDED), ok(AMENDED)]);
    await t.client.amend({ ...AMEND, clientOrderId: undefined });
    expect(Object.keys(t.seen[0]!.body as object).sort()).toEqual(['count', 'price', 'side', 'ticker']);
    await t.client.amend({ ...AMEND, updatedClientOrderId: 'new-id-1' });
    expect(t.seen[1]!.body).toEqual({ ticker: AMEND.ticker, side: 'bid', price: '0.5700', count: '1.00', client_order_id: AMEND.clientOrderId, updated_client_order_id: 'new-id-1' });
  });
  it.each([0, 1, 5, 63])('names the order`s account %s in the query, never in the body', async (subaccount) => {
    const t = setup([ok(AMENDED)]);
    await t.client.amend({ ...AMEND, subaccount });
    expect(t.seen[0]!.path).toBe(`${BASE_PATH}/portfolio/events/orders/ord-1/amend?subaccount=${subaccount}`);
    expect(t.seen[0]!.body).not.toHaveProperty('subaccount');
  });
  it('encodes the order ID in the path', async () => {
    const t = setup([ok({ ...AMENDED, order_id: 'a/b?c' })]);
    expect(await t.client.amend({ ...AMEND, orderId: 'a/b?c' })).toMatchObject({ kind: 'amended', orderId: 'a/b?c' });
    expect(t.seen[0]!.url).toBe(`${PROD}/portfolio/events/orders/a%2Fb%3Fc/amend?subaccount=0`);
  });
  it('signs timestamp + POST + the full path without the query (a recording signer)', async () => {
    const signed: string[] = [];
    const rec = { kind: 'ed25519' as const, sign: (text: string) => (signed.push(text), 'sig') };
    const client = createOrderClient({
      environment: 'production',
      synthetic: false,
      baseUrl: PROD,
      fetch: async () => ({ status: 200, text: async () => JSON.stringify(AMENDED) }),
      tradingKey: () => ({ signer: rec, keyId: KEY_ID }),
      readKey: () => undefined,
      writer: { run: (_p, _c, task) => task(), throttled: () => undefined, capacity: () => 100, succeeded: () => undefined, stop: () => undefined },
      account: () => 0,
      readLimiter: new TokenBucket({ tokensPerSecond: 1000 }),
      now: () => 1_234_567,
      log: () => undefined,
    });
    await client.amend({ ...AMEND, subaccount: 3 });
    expect(signed).toEqual([`1234567POST${BASE_PATH}/portfolio/events/orders/ord-1/amend`]);
  });
});

describe('amend: the write bucket', () => {
  it('goes through the writer once, with priority order and cost 10 (Kalshi gives no cost for an amend: its default)', async () => {
    expect(AMEND_COST).toBe(10);
    const t = setup([ok(AMENDED)]);
    await t.client.amend(AMEND);
    expect(t.runs).toEqual([{ priority: 'order', cost: 10 }]);
  });
  it('waits in the real writer behind a kill and a cancel queued after it, and for its 10 tokens', async () => {
    let clock = 0;
    const timers: { fn: () => void; at: number }[] = [];
    const writer = createPriorityWriter({
      tokensPerSecond: 10,
      now: () => clock,
      setTimer: (fn, ms) => {
        const t = { fn, at: clock + ms };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        const i = timers.indexOf(t as (typeof timers)[number]);
        if (i >= 0) timers.splice(i, 1);
      },
    });
    const advance = async (ms: number) => {
      clock += ms;
      for (const t of timers.filter((x) => x.at <= clock)) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    // The replies in the order the requests go: the create, the kill, the cancel, the amend.
    const t = setup([ok({ order_id: 'o0', fill_count: '0.00', remaining_count: '1.00', ts_ms: 1 }, 201), ok({ orders: [{ order_id: 'k', reduced_by: '1.00' }] }), ok({ reduced_by: '1.00' }), ok(AMENDED)], { writer });
    const order: string[] = [];
    const sent = () => t.seen.map((s) => `${s.method} ${s.path.replace(`${BASE_PATH}/portfolio/events/orders`, '')}`);
    // A create takes the whole bucket (10 of 10): the amend, a cancel and a kill wait.
    void t.client.create({ ticker: 'KXTEST-1', bookSide: 'bid', yesPrice: 100, count: 100, timeInForce: 'good_till_canceled', postOnly: true, reduceOnly: false, cancelOrderOnPause: false, clientOrderId: 'c-0', subaccount: 0 });
    const amended = t.client.amend(AMEND).then((o) => void order.push(`amend ${o.kind}`));
    const canceled = t.client.cancel('c', 'KXTEST-1').then((o) => void order.push(`cancel ${o.kind}`));
    const killed = t.client.batchCancel([{ orderId: 'k', marketTicker: 'KXTEST-1' }], 'kill').then((o) => void order.push(`kill ${o.kind}`));
    await advance(0);
    expect(sent()).toEqual(['POST ']);
    await advance(200); // 2 tokens: the kill
    expect(sent()).toEqual(['POST ', 'DELETE /batched']);
    await advance(200); // 2 more: the cancel
    expect(sent()).toEqual(['POST ', 'DELETE /batched', 'DELETE /c?market_ticker=KXTEST-1']);
    await advance(900); // 9 tokens: not yet the amend's 10
    expect(sent()).toHaveLength(3);
    await advance(100);
    expect(sent()).toEqual(['POST ', 'DELETE /batched', 'DELETE /c?market_ticker=KXTEST-1', 'POST /ord-1/amend?subaccount=0']);
    await Promise.all([amended, canceled, killed]);
    expect(order).toEqual(['kill done', 'cancel canceled', 'amend amended']);
  });
});

describe('amend: the reply', () => {
  it('a 200 naming the order is amended, with the amend`s own fill, what rests, and the averages in their units', async () => {
    // 0.20 filled by the amend and 0.40 resting: together exactly the 0.60 asked to rest.
    const t = setup([ok({ ...AMENDED, fill_count: '0.20', remaining_count: '0.40', average_fill_price: '0.5650', average_fee_paid: '0.0175' })]);
    expect(await t.client.amend(AMEND)).toEqual({
      kind: 'amended',
      orderId: 'ord-1',
      clientOrderId: AMEND.clientOrderId,
      filledByAmend: 20,
      remainingCount: 40,
      averageFillPrice: 5650,
      averageFee: 175,
      tsMs: 1_700_000_000_000,
    });
  });
  it('a 200 with only order_id and ts_ms is amended with the counts left out (unknown, never 0), and so is one whose counts are null', async () => {
    const t = setup([ok({ order_id: 'ord-1', ts_ms: 5 }), ok({ order_id: 'ord-1', ts_ms: 6, fill_count: null, remaining_count: null, average_fill_price: null })]);
    const a = await t.client.amend(AMEND);
    expect(a).toEqual({ kind: 'amended', orderId: 'ord-1', tsMs: 5 });
    expect('filledByAmend' in a || 'remainingCount' in a).toBe(false);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'amended', orderId: 'ord-1', tsMs: 6 });
  });
  it('keeps a zero fill and a zero remainder as figures', async () => {
    const t = setup([ok({ ...AMENDED, fill_count: '0.60', remaining_count: '0.00' }), ok({ ...AMENDED, fill_count: '0.00', remaining_count: '0.60' })]);
    expect(await t.client.amend(AMEND)).toMatchObject({ kind: 'amended', filledByAmend: 60, remainingCount: 0 });
    expect(await t.client.amend(AMEND)).toMatchObject({ kind: 'amended', filledByAmend: 0, remainingCount: 60 });
  });
  it.each<[string, Record<string, unknown>, Partial<{ filledByAmend: number; remainingCount: number }>]>([
    ['a fill alone of exactly the remainder asked', { fill_count: '0.60' }, { filledByAmend: 60 }],
    ['a remainder alone of exactly the remainder asked', { remaining_count: '0.60' }, { remainingCount: 60 }],
    ['a fill of the remainder asked beside a null remainder', { fill_count: '0.60', remaining_count: null }, { filledByAmend: 60 }],
  ])('a 200 with %s is amended', async (_name, counts, figures) => {
    const t = setup([ok({ ...AMENDED, ...counts })]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'amended', orderId: 'ord-1', clientOrderId: AMEND.clientOrderId, tsMs: AMENDED.ts_ms, ...figures });
  });
  // The amend asks 0.60 to rest (0.40 filled, a total of 1.00): what it fills and what rests after it come out of those 0.60.
  it.each<[string, Record<string, unknown>]>([
    ['a fill and a remainder that together exceed the remainder asked', { fill_count: '0.30', remaining_count: '0.31' }],
    ['a fill alone above the remainder asked', { fill_count: '0.61' }],
    ['a remainder alone above the remainder asked', { remaining_count: '0.61' }],
    ['a fill above the remainder asked beside a null remainder', { fill_count: '0.61', remaining_count: null }],
    ['a remainder above the remainder asked beside a zero fill', { fill_count: '0.00', remaining_count: '0.61' }],
    ['the order`s total as what rests', { remaining_count: '1.00' }],
  ])('a 200 with %s is unknown, never amended', async (_name, counts) => {
    const t = setup([ok({ ...AMENDED, ...counts })]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
    expect(t.logs).toEqual(['order amend: the answer 200 counted more than the amend asked; outcome unknown']);
  });
  it('a missing ts_ms is the signing clock; an average that does not parse is left out and never fails the 200', async () => {
    const t = setup([ok({ order_id: 'ord-1', average_fill_price: 'abc', average_fee_paid: '-1' })], { now: () => 42 });
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'amended', orderId: 'ord-1', tsMs: 42 });
  });
  it.each<[string, Reply]>([
    ['not JSON', { status: 200, raw: 'oops' }],
    ['a body that cannot be read', 'text-fails'],
    ['an array', ok([])],
    ['no order_id', ok({ ts_ms: 1 })],
    ['an empty order_id', ok({ ...AMENDED, order_id: '' })],
    ['an order_id that is not text', ok({ ...AMENDED, order_id: 1 })],
    ['a fill_count that is not a decimal', ok({ ...AMENDED, fill_count: 'abc' })],
    ['a remaining_count with a sign', ok({ ...AMENDED, remaining_count: '-1.00' })],
    ['a remaining_count finer than 0.01', ok({ ...AMENDED, remaining_count: '0.001' })],
    ['a fill_count that is an object', ok({ ...AMENDED, fill_count: {} })],
  ])('a 200 with %s is unknown', async (_name, reply) => {
    const t = setup([reply]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
    expect(t.logs).toContain('order amend: the answer 200 could not be read; outcome unknown');
  });
  it('a 200 that names another order is unknown (Kalshi`s known defect: its figures are not this order`s)', async () => {
    // Figures that would pass every other check, so only the order ID makes it unknown.
    const t = setup([ok({ ...AMENDED, order_id: 'ord-2', remaining_count: '0.50' })]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
    expect(t.logs).toEqual(['order amend: the answer 200 named another order; outcome unknown']);
  });
  it('a 201 is not Kalshi`s 200: unknown', async () => {
    const t = setup([ok(AMENDED, 201)]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
  });
  it('tells the writer of a 200 (succeeded) and a 429 (throttled), and of nothing else', async () => {
    const t = setup([ok(AMENDED), ERR('too_many_requests', 429), ERR('internal_server_error', 500), ERR('invalid_price', 400)]);
    await t.client.amend(AMEND);
    expect([t.succeeded(), t.throttled()]).toEqual([1, 0]);
    await t.client.amend(AMEND);
    expect([t.succeeded(), t.throttled()]).toEqual([1, 1]);
    await t.client.amend(AMEND);
    await t.client.amend(AMEND);
    expect([t.succeeded(), t.throttled()]).toEqual([1, 1]);
  });
});

describe('amend: Kalshi`s refusals', () => {
  it.each<[string, Reply, string]>([
    ['the order gone (404 not_found)', ERR('not_found', 404), 'not_found'],
    ['a 404 with no code', { status: 404, raw: '' }, 'not_found'],
    ['a price off the grid', ERR('invalid_price', 400), 'invalid_price'],
    ['a total below what has filled', ERR('invalid_amend_quantity_for_order', 400), 'invalid_amend_quantity_for_order'],
    ['another market', ERR('order_ticker_mismatch', 400), 'order_ticker_mismatch'],
    ['another side', ERR('order_side_mismatch', 400), 'order_side_mismatch'],
    ['another order`s client order ID', ERR('order_id_and_client_order_id_mismatch', 400), 'order_id_and_client_order_id_mismatch'],
    ['an amend that changes nothing', ERR('AMEND_ORDER_NO_OP', 400), 'AMEND_ORDER_NO_OP'],
    ['an expired order', ERR('EXPIRED_TIMESTAMP', 400), 'EXPIRED_TIMESTAMP'],
    ['an account blocked from trading', ERR('TRADING_BLOCKED', 409), 'TRADING_BLOCKED'],
    ['a malformed client order ID (a code starting ID_parse_error)', ERR('ID_parse_error: bad updated_client_order_id', 400), 'invalid_parameters'],
    ['a new client order ID in use', ERR('order_already_exists', 409), 'order_already_exists'],
    ['a trading pause', ERR('trading_is_paused', 409), 'trading_is_paused'],
    ['an exchange pause', ERR('exchange_is_paused', 409), 'exchange_is_paused'],
    ['a closed market', ERR('market_inactive', 409), 'market_inactive'],
    ['the shard`s cash', ERR('insufficient_balance', 400), 'insufficient_balance'],
    ['a shard never funded', ERR('insufficient_shard_balance', 404), 'insufficient_shard_balance'],
    ['a triggered group', ERR('exceeded_order_group_contracts_limit', 400), 'exceeded_order_group_contracts_limit'],
    ['a post-only order that would cross', ERR('invalid_order', 400, 'post only cross'), 'post_only_cross'],
    ['another invalid order', ERR('invalid_order', 400, 'something else'), 'invalid_order'],
    ['a key without the permission', ERR('permission_denied', 403), 'permission_denied'],
    ['a 401, whatever the body says', ERR('AMEND_ORDER_NO_OP', 401), 'unauthorized'],
    ['a 429, whatever the body says', ERR('order_side_mismatch', 429), 'too_many_requests'],
    ['a code not on the list', ERR('missing_parameters', 400), 'other'],
    ['an error body that is not JSON', { status: 400, raw: 'nope' }, 'other'],
  ])('%s is refused with its code, without a retry', async (_name, reply, code) => {
    const t = setup([reply]);
    const status = typeof reply === 'object' ? reply.status : 0;
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'refused', status, code });
    expect(t.seen).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
    expect(t.logs).toEqual([`order amend: Kalshi refused it (${status}, ${code})`]);
  });
});

describe('amend: the unknown outcome (it may have been amended: never reported as failed)', () => {
  it.each<[string, Reply]>([
    ['a timeout', 'timeout'],
    ['a network failure', 'network'],
  ])('%s after sending is unknown, never retried', async (_name, reply) => {
    const t = setup([reply, ok(AMENDED)]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
    expect(t.logs).toEqual(['order amend: no answer; outcome unknown']);
  });
  it.each([400, 401, 403, 404, 409, 429])('a %s whose body fails mid-read is unknown, never refused (its code could be an unknown-outcome one)', async (status) => {
    const t = setup([{ status, textFails: true }, ok(AMENDED)]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
    expect(t.logs).toEqual([`order amend: the answer ${status} could not be read; outcome unknown`]);
  });
  it('a refused redirect is unknown, never retried', async () => {
    const t = setup(['redirect', ok(AMENDED)]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
    expect(t.logs).toEqual(['order amend: a redirect was refused; outcome unknown']);
  });
  it.each<[string, Reply]>([
    ['a 408', ERR('invalid_price', 408)],
    ['a 500', ERR('internal_server_error', 500)],
    ['a 502 with no body', { status: 502, raw: '' }],
    ['a 503', ERR('service_unavailable', 503)],
    ['a 504', ERR('deadline_exceeded', 504)],
    ['a 410', ERR('deprecated_v1_order_endpoint', 410)],
    ['a 400 with context_canceled', ERR('context_canceled', 400)],
    ['a 404 with deadline_exceeded', ERR('deadline_exceeded', 404)],
    ['a 409 with service_unavailable', ERR('service_unavailable', 409)],
    ['a 400 with internal_server_error', ERR('internal_server_error', 400)],
    ['a 400 with context_deadline_exceeded', ERR('context_deadline_exceeded', 400)],
    ['a 302', { status: 302, raw: '' }],
  ])('%s is unknown, never refused, never retried', async (_name, reply) => {
    const t = setup([reply, ok(AMENDED)]);
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'unknown' });
    expect(t.seen).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
  });
});

describe('amend: refused before anything is sent', () => {
  it('a synthetic client, a missing trading key and a key source that throws refuse with no request', async () => {
    const a = setup([ok(AMENDED)], { synthetic: true });
    expect(await a.client.amend(AMEND)).toEqual({ kind: 'refused', status: 0, code: 'synthetic' });
    noRequest(a);
    const b = setup([ok(AMENDED)], { trading: false });
    expect(await b.client.amend(AMEND)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    noRequest(b);
  });
  it.each<[string, () => boolean]>([
    ['false', () => false],
    ['a throw', () => {
      throw new Error('x');
    }],
    ['not exactly true', () => 1 as never],
  ])('a key held for cancels only (ordersAllowed %s) refuses it no-trading-key, with no request', async (_name, ordersAllowed) => {
    const t = setup([ok(AMENDED)], { ordersAllowed });
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    noRequest(t);
  });
  it('orders turned off, or the key removed, while the amend waits in the queue: no-trading-key, with no request', async () => {
    let allowed = true;
    const t = setup([ok(AMENDED)], { ordersAllowed: () => allowed, onQueued: () => void (allowed = false) });
    expect(await t.client.amend(AMEND)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(t.seen).toEqual([]);
    expect(t.runs).toHaveLength(1);
    const holder: { t?: ReturnType<typeof setup> } = {};
    holder.t = setup([ok(AMENDED)], { onQueued: () => void (holder.t!.state.trading = false) });
    expect(await holder.t.client.amend(AMEND)).toEqual({ kind: 'refused', status: 0, code: 'no-trading-key' });
    expect(holder.t.seen).toEqual([]);
  });
  it('asks mayStillSend inside the writer: false, a throw or anything but true is withdrawn, with no request; true sends', async () => {
    let wanted = true;
    const t = setup([ok(AMENDED)], { onQueued: () => void (wanted = false) });
    expect(await t.client.amend(AMEND, { mayStillSend: () => wanted })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(t.runs).toHaveLength(1);
    const throwing = (): boolean => {
      throw new Error('x');
    };
    expect(await t.client.amend(AMEND, { mayStillSend: throwing })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(await t.client.amend(AMEND, { mayStillSend: () => 'yes' as never })).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
    expect(t.seen).toEqual([]);
    const u = setup([ok(AMENDED)]);
    expect(await u.client.amend(AMEND, { mayStillSend: () => true })).toMatchObject({ kind: 'amended' });
  });
  it('a writer that rejects the run, or a signer that throws, is not-sent, with no request and no retry', async () => {
    const a = setup([ok(AMENDED)], { writerRejects: true });
    expect(await a.client.amend(AMEND)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(a.seen).toEqual([]);
    const b = setup([ok(AMENDED)], { signerThrows: true });
    expect(await b.client.amend(AMEND)).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(b.seen).toEqual([]);
    expect(b.runs).toHaveLength(1);
  });
  it.each<[string, Partial<AmendRequest>]>([
    ['an empty order ID', { orderId: '' }],
    ['an order ID of ".."', { orderId: '..' }],
    ['an order ID with a control character', { orderId: 'a\nb' }],
    ['an order ID that is not text', { orderId: 7 as never }],
    ['an empty ticker', { ticker: '' }],
    ['a ticker with a space', { ticker: 'KX 1' }],
    ['a side that is neither bid nor ask', { bookSide: 'yes' as never }],
    ['a price of 0', { yesPrice: 0 }],
    ['a price of 10000', { yesPrice: 10_000 }],
    ['a fractional price', { yesPrice: 55.5 }],
    ['a price that is text', { yesPrice: '5700' as never }],
    ['a negative fill count', { filledCount: -1 }],
    ['a fractional fill count', { filledCount: 0.5 }],
    ['a NaN fill count', { filledCount: Number.NaN }],
    ['a fill count that is text', { filledCount: '0' as never }],
    ['no fill count', { filledCount: undefined as never }],
    ['nothing to rest (use a cancel)', { remainingCount: 0 }],
    ['a negative count to rest', { remainingCount: -100 }],
    ['a fractional count to rest', { remainingCount: 1.5 }],
    ['a count to rest that is text', { remainingCount: '100' as never }],
    ['a total one above the ceiling of 10,000 contracts', { filledCount: 1, remainingCount: MAX_CREATE_COUNT }],
    ['a total above the ceiling from what has filled', { filledCount: MAX_CREATE_COUNT, remainingCount: 100 }],
    ['an empty client order ID', { clientOrderId: '' }],
    ['a client order ID of 65 characters', { clientOrderId: 'a'.repeat(65) }],
    ['a client order ID with a dot', { clientOrderId: 'abc.def' }],
    ['an empty new client order ID', { updatedClientOrderId: '' }],
    ['a new client order ID with a space', { updatedClientOrderId: 'abc def' }],
    ['a subaccount of 64', { subaccount: 64 }],
    ['a subaccount of -1', { subaccount: -1 }],
    ['a subaccount of 1.5', { subaccount: 1.5 }],
    ['a subaccount that is text', { subaccount: '1' as never }],
    ['no subaccount', { subaccount: undefined as never }],
  ])('refuses %s as bad-request without a request', async (_name, change) => {
    const t = setup([ok(AMENDED)]);
    expect(await t.client.amend({ ...AMEND, ...change })).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    noRequest(t);
  });
  it('refuses a request that is not an object', async () => {
    const t = setup([ok(AMENDED)]);
    expect(await t.client.amend(null as never)).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    noRequest(t);
  });
  it('takes a total of exactly the ceiling, a fill count of 0 and a client order ID of 64 characters', async () => {
    const t = setup([ok(AMENDED), ok(AMENDED)]);
    expect(await t.client.amend({ ...AMEND, filledCount: 100, remainingCount: MAX_CREATE_COUNT - 100 })).toMatchObject({ kind: 'amended' });
    expect(t.seen[0]!.body).toMatchObject({ count: '10000.00' });
    expect(await t.client.amend({ ...AMEND, filledCount: 0, remainingCount: 1, clientOrderId: 'a'.repeat(64), updatedClientOrderId: 'B_-:+=/9' })).toMatchObject({ kind: 'amended' });
    expect(t.seen[1]!.body).toMatchObject({ count: '0.01', client_order_id: 'a'.repeat(64), updated_client_order_id: 'B_-:+=/9' });
  });
});

describe('amend: logging', () => {
  it('never holds Kalshi`s message or details, a key ID, a signature, or the order`s contents', async () => {
    const t = setup([ERR('invalid_price', 400), ok({ ...AMENDED, order_id: 'ord-2' }), 'timeout', ERR('internal_server_error', 500)]);
    for (let i = 0; i < 4; i++) await t.client.amend(AMEND);
    await t.client.amend({ ...AMEND, ticker: 'bad ticker' });
    const all = t.logs.join('\n');
    for (const secret of ['SECRET', KEY_ID, SIG, 'ord-1', 'ord-2', AMEND.ticker, AMEND.clientOrderId!, '0.5700', '1.00']) expect(all).not.toContain(secret);
    expect(t.logs).toEqual([
      'order amend: Kalshi refused it (400, invalid_price)',
      'order amend: the answer 200 named another order; outcome unknown',
      'order amend: no answer; outcome unknown',
      'order amend: answer 500; outcome unknown',
      'order amend: refused locally (bad-request)',
    ]);
  });
});
