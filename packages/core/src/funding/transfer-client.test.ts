import { generateKeyPairSync, verify } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import type { OrderFetch } from '../kalshi/orders';
import type { TradingKey } from '../trading-keys';
import type { TokenBucket } from '../kalshi/rate-limiter';
import { createTransferClient, parseTransfer, type MoveRequest, type TransferClientOptions } from './transfer-client';

const money = generateKeyPairSync('ed25519');
const read = generateKeyPairSync('ed25519');
const keyOf = (pair: ReturnType<typeof generateKeyPairSync>, keyId: string): TradingKey => ({
  signer: loadSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
  keyId,
});
const MONEY_ID = '11111111-2222-3333-4444-5555555555aa';
const READ_ID = '11111111-2222-3333-4444-5555555555bb';
const BASE = 'https://api.elections.kalshi.com/trade-api/v2';
const CLIENT_ID = '9f0e7c1a-6b1d-4c53-8d0a-0123456789ab';

type Reply = { status: number; body?: unknown; text?: string } | 'no-answer' | 'redirect';
interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function setup(replies: Reply[], over: Partial<TransferClientOptions> = {}) {
  const seen: Seen[] = [];
  const lines: string[] = [];
  const asked = { money: 0, read: 0 };
  const fetch: OrderFetch = async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    const r = replies.shift() ?? { status: 500 };
    if (r === 'no-answer') throw new TypeError('fetch failed');
    if (r === 'redirect') throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') });
    return { status: r.status, text: async () => r.text ?? JSON.stringify(r.body ?? {}) };
  };
  const client = createTransferClient({
    environment: 'production',
    synthetic: false,
    baseUrl: BASE,
    fetch,
    moneyKey: () => (asked.money++, keyOf(money, MONEY_ID)),
    readKey: () => (asked.read++, keyOf(read, READ_ID)),
    now: () => 1_900_000_000_123,
    log: (l) => lines.push(l),
    ...over,
  });
  return { client, seen, lines, asked };
}

const req = (over: Partial<MoveRequest> = {}): MoveRequest => ({ from: 0, to: 2, amountCenticents: 123_457, clientTransferId: CLIENT_ID, mayStillSend: () => true, ...over });
const item = (over: Record<string, unknown> = {}) => ({
  transfer_id: 'tr-1',
  client_transfer_id: CLIENT_ID,
  source: 'event_contract',
  destination: 'event_contract',
  source_exchange_shard: 0,
  destination_exchange_shard: 2,
  amount: '12.3457',
  status: 'pending',
  created_ts: 1_900_000_000,
  ...over,
});

describe('a move', () => {
  it('sends the fixed request in centicents, signed with the money key over POST and the full path, and answers accepted', async () => {
    const t = setup([{ status: 200, body: { transfer_id: 'tr-1' } }]);
    expect(await t.client.move(req())).toEqual({ kind: 'accepted', transferId: 'tr-1' });
    const s = t.seen[0]!;
    expect([s.method, new URL(s.url).pathname]).toEqual(['POST', '/trade-api/v2/portfolio/intra_exchange_instance_transfer']);
    expect(JSON.parse(s.body!)).toEqual({
      source: 'event_contract',
      destination: 'event_contract',
      source_exchange_shard: 0,
      destination_exchange_shard: 2,
      amount: 123_457,
      client_transfer_id: CLIENT_ID,
    });
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(MONEY_ID);
    expect(s.headers['KALSHI-ACCESS-TIMESTAMP']).toBe('1900000000123');
    const signed = Buffer.from(`1900000000123POST/trade-api/v2/portfolio/intra_exchange_instance_transfer`);
    expect(verify(null, signed, money.publicKey, Buffer.from(s.headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true);
  });

  it.each<[string, Partial<MoveRequest>]>([
    ['a source of 1', { from: 1 }],
    ['a destination of 4', { to: 4 }],
    ['equal shards', { from: 3, to: 3 }],
    ['a fractional shard', { to: 2.5 }],
    ['a zero amount', { amountCenticents: 0 }],
    ['a negative amount', { amountCenticents: -5 }],
    ['a fractional amount', { amountCenticents: 1.5 }],
    ['a NaN amount', { amountCenticents: NaN }],
    ['an unsafe amount', { amountCenticents: 2 ** 53 }],
    ['a text amount', { amountCenticents: '5' as unknown as number }],
    ['an amount over the per-move cap ($25.0001)', { amountCenticents: 250_001 }],
    ['a client ID with a slash', { clientTransferId: 'a/b' }],
    ['an empty client ID', { clientTransferId: '' }],
  ])('refuses %s locally: nothing sent, no key asked for', async (_what, over) => {
    const t = setup([]);
    expect(await t.client.move(req(over))).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(t.seen).toHaveLength(0);
    expect(t.asked).toEqual({ money: 0, read: 0 });
  });

  it('accepts every pair of shards 0, 2 and 3', async () => {
    const t = setup([]);
    for (const [i, [from, to]] of ([[0, 2], [0, 3], [2, 0], [2, 3], [3, 0], [3, 2]] as const).entries()) {
      t.seen.length = 0;
      await t.client.move(req({ from, to, clientTransferId: `pair-${i}` }));
      expect(t.seen).toHaveLength(1);
    }
  });

  it('sends exactly the per-move cap ($25), and refuses a client transfer ID this process already sent, nothing sent for the repeat', async () => {
    const t = setup([{ status: 200, body: { transfer_id: 'tr-1' } }, { status: 200, body: { transfer_id: 'tr-2' } }]);
    expect((await t.client.move(req({ amountCenticents: 250_000 }))).kind).toBe('accepted');
    expect(await t.client.move(req({ amountCenticents: 1 }))).toEqual({ kind: 'refused', status: 0, code: 'bad-request' });
    expect(t.seen).toHaveLength(1);
    // Two queued at once with the same ID: the second is refused when its turn comes.
    const both = setup([{ status: 200, body: { transfer_id: 'tr-1' } }]);
    const [a, b] = await Promise.all([both.client.move(req({ clientTransferId: 'twin' })), both.client.move(req({ clientTransferId: 'twin' }))]);
    expect([a.kind, b]).toEqual(['accepted', { kind: 'refused', status: 0, code: 'bad-request' }]);
    expect(both.seen).toHaveLength(1);
  });

  it('sends what it validated: a caller changing its object after the call changes nothing', async () => {
    const t = setup([{ status: 200, body: { transfer_id: 'tr-1' } }]);
    const r = req({ amountCenticents: 777 });
    const pending = t.client.move(r);
    r.amountCenticents = 250_000;
    r.to = 3;
    r.clientTransferId = 'changed';
    await pending;
    expect(JSON.parse(t.seen[0]!.body!)).toMatchObject({ amount: 777, destination_exchange_shard: 2, client_transfer_id: CLIENT_ID });
  });

  it('sends the POST and the GETs with redirect: error and a signal', async () => {
    const inits: { redirect?: string; signal?: unknown }[] = [];
    const fetch: OrderFetch = async (url, init) => {
      inits.push(init as unknown as { redirect?: string; signal?: unknown });
      return { status: 404, text: async () => '{}' };
    };
    const c = setup([], { fetch });
    await c.client.move(req());
    await c.client.status('tr-1');
    await c.client.findByClientId(CLIENT_ID);
    expect(inits).toHaveLength(3);
    for (const i of inits) {
      expect(i.redirect).toBe('error');
      expect(i.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('answers unknown for a hung fetch past the time limit, and the next move goes on', async () => {
    let n = 0;
    const t = setup([], {
      timeoutMs: 30,
      fetch: async () => {
        n += 1;
        if (n === 1) return new Promise<never>(() => undefined); // ignores its signal and never settles
        return { status: 200, text: async () => '{"transfer_id":"tr-2"}' };
      },
    });
    const first = t.client.move(req());
    const second = t.client.move(req({ clientTransferId: 'second' }));
    expect(await first).toEqual({ kind: 'unknown' });
    expect(await second).toEqual({ kind: 'accepted', transferId: 'tr-2' });
  });

  it('is unknown when the body of a 2xx or a 4xx cannot be read (a 4xx proves nothing was created only with a body)', async () => {
    const unreadable = (status: number): Partial<TransferClientOptions> => ({ fetch: async () => ({ status, text: async () => Promise.reject(new Error('stream broke')) }) });
    for (const status of [200, 400, 403, 429, 500]) {
      const t = setup([], unreadable(status));
      expect(await t.client.move(req())).toEqual({ kind: 'unknown' });
    }
  });

  it('a withdrawn move never asks for the money key, and a move goes while a read waits forever for the limiter', async () => {
    const w = setup([]);
    await w.client.move(req({ mayStillSend: () => false }));
    expect(w.asked.money).toBe(0);
    const stuck = { acquire: () => new Promise<void>(() => undefined) } as unknown as TokenBucket;
    const t = setup([{ status: 200, body: { transfer_id: 'tr-1' } }], { readLimiter: stuck });
    void t.client.status('tr-1'); // never ends
    expect(await t.client.move(req())).toEqual({ kind: 'accepted', transferId: 'tr-1' });
  });

  it('asks mayStillSend right before signing and withdraws on false, on a throw and on anything but true', async () => {
    for (const may of [() => false, () => { throw new Error('x'); }, (() => 1) as unknown as () => boolean, (() => undefined) as unknown as () => boolean]) {
      const t = setup([]);
      expect(await t.client.move(req({ mayStillSend: may }))).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' });
      expect(t.seen).toHaveLength(0);
    }
  });

  it('is refused without a money key (none, or one that throws) and in a synthetic run, sending nothing', async () => {
    const none = setup([], { moneyKey: () => undefined });
    expect(await none.client.move(req())).toEqual({ kind: 'refused', status: 0, code: 'no-money-key' });
    const throwing = setup([], { moneyKey: () => { throw new Error('x'); } });
    expect(await throwing.client.move(req())).toEqual({ kind: 'refused', status: 0, code: 'no-money-key' });
    const synthetic = setup([], { synthetic: true });
    expect(await synthetic.client.move(req())).toEqual({ kind: 'refused', status: 0, code: 'synthetic' });
    expect([none.seen, throwing.seen, synthetic.seen].map((s) => s.length)).toEqual([0, 0, 0]);
  });

  it('is not sent when the clock is not a finite number, for a move and for a read', async () => {
    for (const bad of [NaN, Infinity, undefined as unknown as number]) {
      const t = setup([], { now: () => bad });
      expect(await t.client.move(req())).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
      expect(await t.client.status('tr-1')).toEqual({ kind: 'failed-read', code: 'not-sent' });
      expect(t.seen).toHaveLength(0);
    }
  });

  it('is not sent when the clock or the signer throws', async () => {
    const t = setup([], { now: () => { throw new Error('clock'); } });
    expect(await t.client.move(req())).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(t.seen).toHaveLength(0);
  });

  it.each<[string, Reply, unknown]>([
    ['a 400 with its code', { status: 400, body: { code: 'insufficient_balance', message: 'secret words' } }, { kind: 'refused', status: 400, code: 'insufficient_balance' }],
    ['a 400 with the code inside an error object', { status: 400, body: { error: { code: 'invalid_parameters' } } }, { kind: 'refused', status: 400, code: 'invalid_parameters' }],
    ['a 403 for the scope, however Kalshi words it', { status: 403, body: { code: 'insufficient_scope:_write::transfer_required' } }, { kind: 'refused', status: 403, code: 'insufficient_scope' }],
    ['a 400 with a code that is not a plain word', { status: 400, body: { code: 'Bad Thing!' } }, { kind: 'refused', status: 400, code: 'other' }],
    ['a 401', { status: 401, body: { code: 'whatever' } }, { kind: 'refused', status: 401, code: 'unauthorized' }],
    ['a 429', { status: 429, body: {} }, { kind: 'refused', status: 429, code: 'too_many_requests' }],
    ['a 404', { status: 404, body: { code: 'insufficient_shard_balance' } }, { kind: 'refused', status: 404, code: 'insufficient_shard_balance' }],
    ['a 500', { status: 500, body: {} }, { kind: 'unknown' }],
    ['a 503', { status: 503, body: {} }, { kind: 'unknown' }],
    ['a 408', { status: 408, body: {} }, { kind: 'unknown' }],
    ['a 400 whose code says the outcome is unknown', { status: 400, body: { code: 'context_canceled' } }, { kind: 'unknown' }],
    ['a 403 with deadline_exceeded', { status: 403, body: { code: 'deadline_exceeded' } }, { kind: 'unknown' }],
    ['a 409 (the transfer exists; its body has no transfer_id)', { status: 409, body: { code: 'conflict' } }, { kind: 'unknown' }],
    ['a 200 with no transfer_id', { status: 200, body: {} }, { kind: 'unknown' }],
    ['a 200 with an empty transfer_id', { status: 200, body: { transfer_id: '' } }, { kind: 'unknown' }],
    ['a 200 with a body that is not JSON', { status: 200, text: '<html>' }, { kind: 'unknown' }],
    ['a 302', { status: 302, body: {} }, { kind: 'unknown' }],
    ['a 418', { status: 418, body: {} }, { kind: 'unknown' }],
    ['no answer', 'no-answer', { kind: 'unknown' }],
    ['a refused redirect', 'redirect', { kind: 'unknown' }],
  ])('answers %s', async (_what, reply, expected) => {
    const t = setup([reply]);
    expect(await t.client.move(req())).toEqual(expected);
    expect(t.seen).toHaveLength(1); // never resent
  });

  it('sends one move at a time, in order, and asks the second one mayStillSend only after the first has ended', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup([], {
      fetch: async (_url, init) => {
        order.push(`fetch ${JSON.parse(init.body!).amount}`);
        if (order.length === 1) await gate;
        return { status: 200, text: async () => '{"transfer_id":"tr-x"}' };
      },
    });
    const first = t.client.move(req({ amountCenticents: 1 }));
    const second = t.client.move(req({ amountCenticents: 2, clientTransferId: 'second', mayStillSend: () => (order.push('ask second'), false) }));
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['fetch 1']); // the second waits, and has not been asked yet
    release();
    expect(await first).toEqual({ kind: 'accepted', transferId: 'tr-x' });
    expect(await second).toEqual({ kind: 'refused', status: 0, code: 'withdrawn' }); // a latch set while it waited
    expect(order).toEqual(['fetch 1', 'ask second']);
  });

  it('withdraws the waiting moves when stopped, and lets the one in flight end', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup([], { fetch: async () => (await gate, { status: 200, text: async () => '{"transfer_id":"tr-1"}' }) });
    const first = t.client.move(req());
    const second = t.client.move(req({ clientTransferId: 'two' }));
    await new Promise((r) => setTimeout(r, 10));
    t.client.stop();
    release();
    expect(await first).toEqual({ kind: 'accepted', transferId: 'tr-1' });
    expect(await second).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
    expect(await t.client.move(req({ clientTransferId: 'three' }))).toEqual({ kind: 'refused', status: 0, code: 'not-sent' });
  });

  it('logs fixed phrases only: no amount, shard, transfer ID, client transfer ID, key ID or Kalshi message', async () => {
    const t = setup([
      { status: 200, body: { transfer_id: 'tr-SECRET-77' } },
      { status: 400, body: { code: 'insufficient_balance', message: 'SECRET MESSAGE 99' } },
      { status: 500, body: {} },
      'no-answer',
    ]);
    await t.client.move(req({ clientTransferId: 'client-SECRET-12' }));
    await t.client.move(req({ clientTransferId: 'log-2' }));
    await t.client.move(req({ clientTransferId: 'log-3' }));
    await t.client.move(req({ clientTransferId: 'log-4' }));
    await t.client.move(req({ to: 9 }));
    await t.client.status('tr-SECRET-77');
    expect(t.lines.length).toBeGreaterThanOrEqual(6);
    for (const l of t.lines) {
      expect(l).toMatch(/^funding transfer: [a-z0-9 ;()_'-]+$/);
      for (const secret of ['SECRET', '123457', '1234', MONEY_ID, READ_ID, CLIENT_ID]) expect(l).not.toContain(secret);
    }
  });
});

describe('the status read', () => {
  it('reads a transfer with the read key, GET, and parses the dollar amount exactly to micro-dollars', async () => {
    const t = setup([{ status: 200, body: { transfer: item() } }, { status: 200, body: { transfer: item({ status: 'complete', amount: '0.0001' }) } }]);
    const a = await t.client.status('tr-1');
    expect(a).toEqual({
      kind: 'pending',
      transfer: { transferId: 'tr-1', clientTransferId: CLIENT_ID, sourceShard: 0, destinationShard: 2, amountMicro: 12_345_700, status: 'pending', createdTs: 1_900_000_000 },
    });
    expect((await t.client.status('tr-1')).kind).toBe('complete');
    const s = t.seen[0]!;
    expect([s.method, new URL(s.url).pathname]).toEqual(['GET', '/trade-api/v2/portfolio/intra_exchange_instance_transfers/tr-1']);
    expect(s.headers['KALSHI-ACCESS-KEY']).toBe(READ_ID);
    expect(t.asked.money).toBe(0);
  });

  it("reads Kalshi's failed state (decision 28) as failed, with the transfer", async () => {
    const t = setup([{ status: 200, body: { transfer: item({ status: 'failed' }) } }]);
    expect(await t.client.status('tr-1')).toEqual({
      kind: 'failed',
      transfer: { transferId: 'tr-1', clientTransferId: CLIENT_ID, sourceShard: 0, destinationShard: 2, amountMicro: 12_345_700, status: 'failed', createdTs: 1_900_000_000 },
    });
  });

  it('reads a 404 as not-found (not "gone"), and any other failure as failed-read with a fixed word', async () => {
    const t = setup([{ status: 404, body: {} }, { status: 500 }, { status: 429 }, { status: 401 }, { status: 403, body: { code: 'insufficient_scope' } }, 'no-answer', 'redirect', { status: 200, text: 'nope' }]);
    const kinds: unknown[] = [];
    for (let i = 0; i < 8; i++) kinds.push(await t.client.status('tr-1'));
    expect(kinds).toEqual([
      { kind: 'not-found' },
      { kind: 'failed-read', code: 'server_error' },
      { kind: 'failed-read', code: 'too_many_requests' },
      { kind: 'failed-read', code: 'unauthorized' },
      { kind: 'failed-read', code: 'insufficient_scope' },
      { kind: 'failed-read', code: 'no-answer' },
      { kind: 'failed-read', code: 'redirect' },
      { kind: 'failed-read', code: 'unreadable' },
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a status Kalshi does not have', { status: 'cancelled' }],
    ['an amount finer than a micro-dollar', { amount: '0.0000001' }],
    ['a negative amount', { amount: '-1.0000' }],
    ['an amount that is a number', { amount: 5 }],
    ['an amount in centicents text with an exponent', { amount: '1e2' }],
    ['another transfer', { transfer_id: 'tr-2' }],
    ['a shard that is not a number', { destination_exchange_shard: '2' }],
  ])('is failed-read for %s, never a guess', async (_what, over) => {
    const t = setup([{ status: 200, body: { transfer: item(over) } }]);
    expect(await t.client.status('tr-1')).toEqual({ kind: 'failed-read', code: 'unreadable' });
  });

  it('sends nothing for a bad ID, without a read key and in a synthetic run', async () => {
    const t = setup([], { readKey: () => undefined });
    expect(await t.client.status('tr-1')).toEqual({ kind: 'failed-read', code: 'no-read-key' });
    expect(await t.client.status('a\nb')).toEqual({ kind: 'failed-read', code: 'bad-request' });
    expect(await t.client.status('..')).toEqual({ kind: 'failed-read', code: 'bad-request' });
    expect(await setup([], { synthetic: true }).client.status('tr-1')).toEqual({ kind: 'failed-read', code: 'synthetic' });
    expect(t.seen).toHaveLength(0);
  });

  it('keeps an ID with odd characters out of the path', async () => {
    const t = setup([{ status: 404 }]);
    await t.client.status('a b/c?d');
    expect(new URL(t.seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/intra_exchange_instance_transfers/a%20b%2Fc%3Fd');
  });
});

describe('the lookup by client transfer ID', () => {
  const page = (items: unknown[], cursor = '') => ({ status: 200, body: { transfers: items, cursor } });
  const other = (n: number) => item({ transfer_id: `other-${n}`, client_transfer_id: `other-${n}` });

  it('finds it on a later page, reading with the read key and the list route', async () => {
    const t = setup([page([other(1)], 'c1'), page([other(2), item()])]);
    expect(await t.client.findByClientId(CLIENT_ID)).toMatchObject({ kind: 'found', transfer: { transferId: 'tr-1', amountMicro: 12_345_700 } });
    expect(t.seen).toHaveLength(2);
    expect(new URL(t.seen[0]!.url).search).toBe('?limit=500');
    expect(new URL(t.seen[1]!.url).search).toBe('?limit=500&cursor=c1');
    expect(t.seen[0]!.headers['KALSHI-ACCESS-KEY']).toBe(READ_ID);
  });

  it('says not-found complete only when the whole list was read and every item parsed', async () => {
    expect(await setup([page([other(1)])]).client.findByClientId(CLIENT_ID)).toEqual({ kind: 'not-found', complete: true });
    expect(await setup([page([])]).client.findByClientId(CLIENT_ID)).toEqual({ kind: 'not-found', complete: true });
    const empty = setup([page([], 'c1'), page([other(1)], 'c2'), page([item()])]); // an empty page with a cursor is not the end
    expect(await empty.client.findByClientId(CLIENT_ID)).toMatchObject({ kind: 'found' });
    expect(empty.seen).toHaveLength(3);
    const emptyEnd = setup([page([], 'c1'), page([])]);
    expect(await emptyEnd.client.findByClientId(CLIENT_ID)).toEqual({ kind: 'not-found', complete: true });
    expect(emptyEnd.seen).toHaveLength(2);
    expect(await setup([page([other(1), { junk: true }])]).client.findByClientId(CLIENT_ID)).toEqual({ kind: 'not-found', complete: false });
  });

  it("reads a failed transfer in the list (decision 28): another's leaves the look complete, and its own is found failed", async () => {
    const otherFailed = item({ transfer_id: 'other-9', client_transfer_id: 'other-9', status: 'failed' });
    expect(await setup([page([other(1), otherFailed])]).client.findByClientId(CLIENT_ID)).toEqual({ kind: 'not-found', complete: true });
    expect(await setup([page([otherFailed, item({ status: 'failed' })])]).client.findByClientId(CLIENT_ID)).toMatchObject({
      kind: 'found',
      transfer: { transferId: 'tr-1', status: 'failed' },
    });
  });

  it('reads at most 5 pages, then says not-found incomplete; a cursor that does not move ends it too', async () => {
    const t = setup(Array.from({ length: 8 }, (_, i) => page([other(i)], `c${i}`)));
    expect(await t.client.findByClientId(CLIENT_ID)).toEqual({ kind: 'not-found', complete: false });
    expect(t.seen).toHaveLength(5);
    const stuck = setup([page([other(1)], 'same'), page([other(2)], 'same'), page([other(3)], 'same')]);
    expect(await stuck.client.findByClientId(CLIENT_ID)).toEqual({ kind: 'not-found', complete: false });
    expect(stuck.seen).toHaveLength(2);
  });

  it('is failed-read for a failed page, an unreadable list, and an item with the ID that cannot be read', async () => {
    expect(await setup([page([other(1)], 'c1'), { status: 500 }]).client.findByClientId(CLIENT_ID)).toEqual({ kind: 'failed-read', code: 'server_error' });
    expect(await setup([{ status: 200, body: { cursor: '' } }]).client.findByClientId(CLIENT_ID)).toEqual({ kind: 'failed-read', code: 'unreadable' });
    expect(await setup([page([item({ amount: 'x' })])]).client.findByClientId(CLIENT_ID)).toEqual({ kind: 'failed-read', code: 'unreadable' });
    expect(await setup([]).client.findByClientId('bad id')).toEqual({ kind: 'failed-read', code: 'bad-request' });
  });
});

describe('building one', () => {
  it('takes only production, and only an address the other senders take', () => {
    const base = { synthetic: false, fetch: async () => ({ status: 200, text: async () => '' }), moneyKey: () => undefined, readKey: () => undefined, log: () => undefined };
    expect(() => createTransferClient({ ...base, environment: 'demo' as never, baseUrl: BASE })).toThrow();
    expect(() => createTransferClient({ ...base, environment: 'production', baseUrl: 'https://evil.example.com/trade-api/v2' })).toThrow();
    expect(() => createTransferClient({ ...base, environment: 'production', baseUrl: 'http://api.elections.kalshi.com/trade-api/v2' })).toThrow();
    expect(() => createTransferClient({ ...base, environment: 'production', baseUrl: 'http://127.0.0.1:9/trade-api/v2' })).not.toThrow();
  });

  it('reads a transfer item exactly: the dollar string to micro-dollars, never through a float', () => {
    expect(parseTransfer(item({ amount: '0.5600' }))?.amountMicro).toBe(560_000);
    expect(parseTransfer(item({ amount: '25' }))?.amountMicro).toBe(25_000_000);
    expect(parseTransfer(item({ amount: '0.123456' }))?.amountMicro).toBe(123_456);
    expect(parseTransfer(item({ client_transfer_id: undefined }))).not.toHaveProperty('clientTransferId');
  });
});
