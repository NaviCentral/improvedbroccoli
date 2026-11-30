import { generateKeyPairSync, verify } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { KalshiHttpError, KalshiPublicClient } from './client';
import { syntheticMarketPosition } from './fixtures';
import { Priority, type RateLimiter } from './rate-limiter';

const pair = generateKeyPairSync('ed25519');
const signer = loadSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
const KEY_ID = '11111111-2222-3333-4444-555555555551';
const auth = { signer, keyId: KEY_ID };
const SECRET = 'SYNTHETIC-SECRET-TEXT-9d3f';

type Seen = { url: string; headers: Record<string, string>; priority?: Priority };
function setup(responses: { status: number; body: unknown }[]) {
  const seen: Seen[] = [];
  const priorities: Priority[] = [];
  const limiter: RateLimiter = { acquire: async (_cost, priority) => void priorities.push(priority as Priority) };
  const client = new KalshiPublicClient({
    environment: 'production',
    limiter,
    sleep: async () => undefined,
    fetch: async (url, init) => {
      seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      const r = responses.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(r.body), { status: r.status });
    },
  });
  return { client, seen, priorities };
}

function signedFor(s: Seen, path: string): boolean {
  const h = s.headers;
  if (h['KALSHI-ACCESS-KEY'] !== KEY_ID || h['KALSHI-ACCESS-SIGNATURE'] === undefined) return false;
  return verify(null, Buffer.from(`${h['KALSHI-ACCESS-TIMESTAMP']}GET${path}`), pair.publicKey, Buffer.from(h['KALSHI-ACCESS-SIGNATURE'], 'base64'));
}

const q = (s: Seen) => new URL(s.url).searchParams;

describe('settlementsPage', () => {
  it('asks for 1000 with the subaccount always sent, signed, no min_ts or cursor unless given', async () => {
    const { client, seen } = setup([{ status: 200, body: { settlements: [{ ticker: 'KXTEST-A', value: 5 }], cursor: 'c2' } }]);
    const page = await client.settlementsPage(auth, { subaccount: 0 });
    expect(page).toEqual({ items: [{ ticker: 'KXTEST-A', value: 5 }], cursor: 'c2' });
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/settlements');
    expect(q(seen[0]!).get('limit')).toBe('1000');
    expect(q(seen[0]!).get('subaccount')).toBe('0');
    expect(q(seen[0]!).has('min_ts')).toBe(false);
    expect(q(seen[0]!).has('cursor')).toBe(false);
    expect(signedFor(seen[0]!, '/trade-api/v2/portfolio/settlements')).toBe(true);
  });

  it('sends min_ts (0 included) and a non-empty cursor, and not an empty cursor', async () => {
    const { client, seen } = setup([
      { status: 200, body: { settlements: [], cursor: '' } },
      { status: 200, body: { settlements: [], cursor: '' } },
    ]);
    await client.settlementsPage(auth, { subaccount: 63, minTs: 0, cursor: 'abc' });
    await client.settlementsPage(auth, { subaccount: 1, minTs: 1_800_000_000, cursor: '' });
    expect(q(seen[0]!).get('subaccount')).toBe('63');
    expect(q(seen[0]!).get('min_ts')).toBe('0');
    expect(q(seen[0]!).get('cursor')).toBe('abc');
    expect(q(seen[1]!).get('min_ts')).toBe('1800000000');
    expect(q(seen[1]!).has('cursor')).toBe(false);
  });

  it('refuses a bad subaccount or min_ts before any request', async () => {
    const { client, seen } = setup([]);
    for (const subaccount of [-1, 64, 1.5, NaN, Infinity]) {
      await expect(async () => client.settlementsPage(auth, { subaccount }), String(subaccount)).rejects.toThrow('subaccount');
    }
    for (const minTs of [-1, 1.5, NaN, Infinity, 2 ** 60]) {
      await expect(async () => client.settlementsPage(auth, { subaccount: 0, minTs }), String(minTs)).rejects.toThrow('min_ts');
    }
    expect(seen).toEqual([]);
  });

  it('passes the priority it is given on to the limiter', async () => {
    const { client, priorities } = setup([{ status: 200, body: { settlements: [] } }, { status: 200, body: { settlements: [] } }]);
    await client.settlementsPage(auth, { subaccount: 0 }, Priority.Interactive);
    await client.settlementsPage(auth, { subaccount: 0 });
    expect(priorities).toEqual([Priority.Interactive, Priority.Background]);
  });
});

describe('the cursor of each read: sent when non-empty, left out when empty', () => {
  type Page = (c: KalshiPublicClient, cursor: string) => Promise<unknown>;
  const pages: [string, string, Page][] = [
    ['settlements', 'settlements', (c, cursor) => c.settlementsPage(auth, { subaccount: 0, cursor })],
    ['deposits', 'deposits', (c, cursor) => c.depositsPage(auth, { cursor })],
    ['withdrawals', 'withdrawals', (c, cursor) => c.withdrawalsPage(auth, { cursor })],
    ['credit_history', 'credits', (c, cursor) => c.creditHistoryPage(auth, { cursor })],
    ['subaccounts/transfers', 'transfers', (c, cursor) => c.subaccountTransfersPage(auth, { cursor })],
    ['intra_exchange_instance_transfers', 'transfers', (c, cursor) => c.internalTransfersPage(auth, { cursor })],
    ['positions', 'market_positions', (c, cursor) => c.positionsPage(auth, { subaccount: 0, cursor })],
  ];
  it.each(pages)('%s', async (_route, listKey, page) => {
    const { client, seen } = setup([
      { status: 200, body: { [listKey]: [] } },
      { status: 200, body: { [listKey]: [] } },
    ]);
    await page(client, 'cur-1');
    await page(client, '');
    expect(q(seen[0]!).get('cursor')).toBe('cur-1');
    expect(q(seen[1]!).has('cursor')).toBe(false);
  });
});

describe('depositsPage and withdrawalsPage', () => {
  it('ask for 500 with only a cursor, signed, and return the items untouched', async () => {
    const { client, seen } = setup([
      { status: 200, body: { deposits: [{ id: 'd1', amount: 1, extra: { nested: [1, 2] } }], cursor: 'n' } },
      { status: 200, body: { withdrawals: [{ id: 'w1' }, { id: 'w2' }], cursor: '' } },
    ]);
    const d = await client.depositsPage(auth, { cursor: 'x' });
    const w = await client.withdrawalsPage(auth, {});
    expect(d).toEqual({ items: [{ id: 'd1', amount: 1, extra: { nested: [1, 2] } }], cursor: 'n' });
    expect(w).toEqual({ items: [{ id: 'w1' }, { id: 'w2' }], cursor: '' });
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/deposits');
    expect(new URL(seen[1]!.url).pathname).toBe('/trade-api/v2/portfolio/withdrawals');
    expect([...q(seen[0]!).keys()].sort()).toEqual(['cursor', 'limit']);
    expect(q(seen[0]!).get('limit')).toBe('500');
    expect(q(seen[0]!).get('cursor')).toBe('x');
    expect([...q(seen[1]!).keys()]).toEqual(['limit']);
    expect(q(seen[1]!).get('limit')).toBe('500');
    expect(signedFor(seen[0]!, '/trade-api/v2/portfolio/deposits')).toBe(true);
    expect(signedFor(seen[1]!, '/trade-api/v2/portfolio/withdrawals')).toBe(true);
  });
});

describe('creditHistoryPage', () => {
  it('asks for 1000, with min_ts and cursor only when given, signed, reading the credits list', async () => {
    const { client, seen } = setup([
      { status: 200, body: { credits: [{ credit_id: 'c1' }], cursor: 'k' } },
      { status: 200, body: { credits: [], cursor: '' } },
    ]);
    const a = await client.creditHistoryPage(auth, {});
    const b = await client.creditHistoryPage(auth, { minTs: 1_700_000_000, cursor: 'k' });
    const { client: client0, seen: seen0 } = setup([{ status: 200, body: { credits: [] } }]);
    await client0.creditHistoryPage(auth, { minTs: 0 });
    expect(q(seen0[0]!).get('min_ts')).toBe('0');
    expect(a).toEqual({ items: [{ credit_id: 'c1' }], cursor: 'k' });
    expect(b).toEqual({ items: [], cursor: '' });
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/credit_history');
    expect([...q(seen[0]!).keys()]).toEqual(['limit']);
    expect(q(seen[0]!).get('limit')).toBe('1000');
    expect(q(seen[1]!).get('min_ts')).toBe('1700000000');
    expect(q(seen[1]!).get('cursor')).toBe('k');
    expect(seen.every((s) => signedFor(s, '/trade-api/v2/portfolio/credit_history'))).toBe(true);
  });

  it('refuses a bad min_ts before any request', async () => {
    const { client, seen } = setup([]);
    for (const minTs of [-5, 2.5, NaN, 2 ** 60]) await expect(async () => client.creditHistoryPage(auth, { minTs })).rejects.toThrow('min_ts');
    expect(seen).toEqual([]);
  });
});

describe('subaccountTransfersPage and internalTransfersPage', () => {
  it('ask for 1000 and 500 with only a cursor, signed, reading the transfers list and returning the items untouched', async () => {
    const { client, seen } = setup([
      { status: 200, body: { transfers: [{ transfer_id: 't1', from_subaccount: 0, to_subaccount: 1, amount_cents: 500, created_ts: 1_800_000_000, exchange_index: 0 }], cursor: 'n' } },
      { status: 200, body: { transfers: [{ transfer_id: 'i1', source: 'a', destination: 'b', amount: '1.5000', status: 'completed' }] } },
      { status: 200, body: { transfers: [] } },
      { status: 200, body: { transfers: [] } },
    ]);
    const a = await client.subaccountTransfersPage(auth, { cursor: 'x' });
    const b = await client.internalTransfersPage(auth, {});
    await client.subaccountTransfersPage(auth, {});
    await client.internalTransfersPage(auth, { cursor: '' });
    expect(a).toEqual({ items: [{ transfer_id: 't1', from_subaccount: 0, to_subaccount: 1, amount_cents: 500, created_ts: 1_800_000_000, exchange_index: 0 }], cursor: 'n' });
    expect(b).toEqual({ items: [{ transfer_id: 'i1', source: 'a', destination: 'b', amount: '1.5000', status: 'completed' }], cursor: '' });
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/subaccounts/transfers');
    expect(new URL(seen[1]!.url).pathname).toBe('/trade-api/v2/portfolio/intra_exchange_instance_transfers');
    expect([...q(seen[0]!).keys()].sort()).toEqual(['cursor', 'limit']);
    expect(q(seen[0]!).get('limit')).toBe('1000');
    expect(q(seen[0]!).get('cursor')).toBe('x');
    expect([...q(seen[1]!).keys()]).toEqual(['limit']);
    expect(q(seen[1]!).get('limit')).toBe('500');
    expect(q(seen[2]!).has('cursor')).toBe(false);
    expect(q(seen[3]!).has('cursor')).toBe(false);
    expect(signedFor(seen[0]!, '/trade-api/v2/portfolio/subaccounts/transfers')).toBe(true);
    expect(signedFor(seen[1]!, '/trade-api/v2/portfolio/intra_exchange_instance_transfers')).toBe(true);
  });
});

describe('positionsPage', () => {
  it('asks for 1000 open positions of the subaccount, signed, the subaccount and count_filter always sent', async () => {
    const { client, seen } = setup([
      { status: 200, body: { market_positions: [{ ticker: 'KXTEST-A', position_fp: '2.00' }], event_positions: [{ event_ticker: 'KXTEST' }], cursor: 'c2' } },
      { status: 200, body: { market_positions: [], event_positions: [], cursor: '' } },
    ]);
    const a = await client.positionsPage(auth, { subaccount: 0 });
    await client.positionsPage(auth, { subaccount: 63, cursor: 'abc' });
    expect(a).toEqual({ items: [{ ticker: 'KXTEST-A', position_fp: '2.00' }], cursor: 'c2' });
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/positions');
    expect([...q(seen[0]!).keys()].sort()).toEqual(['count_filter', 'limit', 'subaccount']);
    expect(q(seen[0]!).get('limit')).toBe('1000');
    expect(q(seen[0]!).get('subaccount')).toBe('0');
    expect(q(seen[0]!).get('count_filter')).toBe('position');
    expect(q(seen[1]!).get('subaccount')).toBe('63');
    expect(q(seen[1]!).get('cursor')).toBe('abc');
    expect(seen.every((s) => signedFor(s, '/trade-api/v2/portfolio/positions'))).toBe(true);
  });

  it('refuses a bad subaccount before any request', async () => {
    const { client, seen } = setup([]);
    for (const subaccount of [-1, 64, 1.5, NaN]) await expect(async () => client.positionsPage(auth, { subaccount }), String(subaccount)).rejects.toThrow('subaccount');
    expect(seen).toEqual([]);
  });
});

describe('positionsAll', () => {
  const mp = (ticker: string, position_fp = '1.00') => syntheticMarketPosition({ ticker, position_fp });
  const page = (items: unknown[], cursor = '') => ({ status: 200, body: { market_positions: items, event_positions: [{ event_ticker: 'KXTEST' }], cursor } });

  it('reads one page of the subaccount into market positions, event positions left out, at interactive priority', async () => {
    const { client, seen, priorities } = setup([page([mp('KXTEST-A', '2.00'), mp('KXTEST-B', '-3.00')])]);
    const all = await client.positionsAll(auth, 3);
    expect(all.map((m) => [m.ticker, m.position])).toEqual([['KXTEST-A', 200], ['KXTEST-B', -300]]);
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/positions');
    expect(q(seen[0]!).get('subaccount')).toBe('3');
    expect(q(seen[0]!).get('count_filter')).toBe('position');
    expect(q(seen[0]!).has('cursor')).toBe(false);
    expect(signedFor(seen[0]!, '/trade-api/v2/portfolio/positions')).toBe(true);
    expect(priorities).toEqual([Priority.Interactive]);
  });

  it('follows the cursors over three pages, in order, and takes the priority given', async () => {
    const { client, seen, priorities } = setup([page([mp('KXTEST-A')], 'c2'), page([mp('KXTEST-B')], 'c3'), page([mp('KXTEST-C')], '')]);
    const all = await client.positionsAll(auth, 0, Priority.Background);
    expect(all.map((m) => m.ticker)).toEqual(['KXTEST-A', 'KXTEST-B', 'KXTEST-C']);
    expect(seen.map((s) => q(s).get('cursor'))).toEqual([null, 'c2', 'c3']);
    expect(priorities).toEqual([Priority.Background, Priority.Background, Priority.Background]);
  });

  it('reads ten pages but rejects when an eleventh would be needed', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => page([mp(`KXTEST-${i}`)], i === 9 ? '' : `c${i + 1}`));
    const ok = setup(ten);
    await expect(ok.client.positionsAll(auth, 0)).resolves.toHaveLength(10);
    expect(ok.seen).toHaveLength(10);
    const tooMany = setup(Array.from({ length: 12 }, (_, i) => page([mp(`KXTEST-${i}`)], `c${i + 1}`)));
    await expect(tooMany.client.positionsAll(auth, 0)).rejects.toThrow('more than 10 pages');
    expect(tooMany.seen).toHaveLength(10);
  });

  it('rejects on a cursor that repeats, with no endless loop', async () => {
    const { client, seen } = setup(Array.from({ length: 12 }, (_, i) => page([mp(`KXTEST-${i}`)], 'same')));
    await expect(client.positionsAll(auth, 0)).rejects.toThrow('cursor repeated');
    expect(seen).toHaveLength(2);
  });

  it('rejects when a page fails, whatever pages came before', async () => {
    const { client } = setup([page([mp('KXTEST-A')], 'c2'), { status: 400, body: {} }]);
    await expect(client.positionsAll(auth, 0)).rejects.toBeInstanceOf(KalshiHttpError);
  });

  it('rejects on a position it can not read, rather than leave it out, with no ticker in the message', async () => {
    const { client } = setup([page([mp('KXSECRET-A'), mp('KXSECRET-B', 'lots')])]);
    const err = await client.positionsAll(auth, 0).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).not.toContain('KXSECRET');
  });

  it('rejects a bad subaccount before any request', async () => {
    const { client, seen } = setup([]);
    for (const subaccount of [-1, 64, 1.5, NaN]) await expect(client.positionsAll(auth, subaccount), String(subaccount)).rejects.toThrow('subaccount');
    expect(seen).toEqual([]);
  });
});

describe('subaccountNumbers', () => {
  const item = (n: unknown) => ({ subaccount_number: n, exchange_index: 0, balance: '12.3400', updated_ts: 1_800_000_000 });

  it('reads the one signed route with no query, and returns the distinct numbers ascending, 0 always present', async () => {
    const { client, seen } = setup([
      { status: 200, body: { subaccount_balances: [item(5), item(2), item(5), item(63), item(0)] } },
      { status: 200, body: { subaccount_balances: [item(3)] } },
      { status: 200, body: { subaccount_balances: [] } },
    ]);
    await expect(client.subaccountNumbers(auth)).resolves.toEqual([0, 2, 5, 63]);
    await expect(client.subaccountNumbers(auth)).resolves.toEqual([0, 3]);
    await expect(client.subaccountNumbers(auth)).resolves.toEqual([0]);
    expect(seen).toHaveLength(3);
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/subaccounts/balances');
    expect([...q(seen[0]!).keys()]).toEqual([]);
    expect(seen.every((s) => signedFor(s, '/trade-api/v2/portfolio/subaccounts/balances'))).toBe(true);
  });

  it('is a background call by default, and takes the priority given', async () => {
    const { client, priorities } = setup([{ status: 200, body: { subaccount_balances: [] } }, { status: 200, body: { subaccount_balances: [] } }]);
    await client.subaccountNumbers(auth);
    await client.subaccountNumbers(auth, Priority.Interactive);
    expect(priorities).toEqual([Priority.Background, Priority.Interactive]);
  });

  it('sorts the numbers as numbers, not as text', async () => {
    const { client } = setup([{ status: 200, body: { subaccount_balances: [item(10), item(2), item(33), item(1)] } }]);
    await expect(client.subaccountNumbers(auth)).resolves.toEqual([0, 1, 2, 10, 33]);
  });

  it('rejects a malformed body or an out-of-range number, naming the route and never the content', async () => {
    const bodies: unknown[] = [
      [],
      'text',
      null,
      {},
      { subaccount_balances: null },
      { subaccount_balances: {} },
      { subaccount_balances: [null] },
      { subaccount_balances: [[]] },
      { subaccount_balances: ['x'] },
      { subaccount_balances: [{ balance: SECRET }] },
      { subaccount_balances: [SECRET] },
      { subaccount_balances: [[SECRET]] },
      { subaccount_balances: [item('1')] },
      { subaccount_balances: [item(1.5)] },
      { subaccount_balances: [item(-1)] },
      { subaccount_balances: [item(64)] },
      { subaccount_balances: [item(1), { subaccount_number: 64, balance: SECRET }] },
    ];
    for (const body of bodies) {
      const { client } = setup([{ status: 200, body }]);
      const err = await client.subaccountNumbers(auth).then(() => undefined, (e: unknown) => e);
      expect(err, JSON.stringify(body)).toBeInstanceOf(Error);
      const message = (err as Error).message;
      expect(message).toContain('subaccounts/balances');
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain('12.34');
    }
  });
});

describe('userDataTimestamp', () => {
  it('reads the one signed route with no query, and returns as_of_time in Unix milliseconds', async () => {
    const { client, seen } = setup([
      { status: 200, body: { as_of_time: '2026-11-19T12:34:56.789Z' } },
      { status: 200, body: { as_of_time: '2026-11-19T12:34:56Z' } },
      { status: 200, body: { as_of_time: '2026-11-19T14:34:56+02:00' } },
    ]);
    await expect(client.userDataTimestamp(auth)).resolves.toBe(Date.UTC(2026, 10, 19, 12, 34, 56, 789));
    await expect(client.userDataTimestamp(auth)).resolves.toBe(Date.UTC(2026, 10, 19, 12, 34, 56));
    await expect(client.userDataTimestamp(auth)).resolves.toBe(Date.UTC(2026, 10, 19, 12, 34, 56));
    expect(seen).toHaveLength(3);
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/exchange/user_data_timestamp');
    expect([...q(seen[0]!).keys()]).toEqual([]);
    expect(seen.every((s) => signedFor(s, '/trade-api/v2/exchange/user_data_timestamp'))).toBe(true);
  });

  it('is signed with the auth given', async () => {
    const other = generateKeyPairSync('ed25519');
    const otherAuth = { signer: loadSigner(other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: '99999999-2222-3333-4444-555555555559' };
    const { client, seen } = setup([{ status: 200, body: { as_of_time: '2026-11-19T12:34:56Z' } }]);
    await client.userDataTimestamp(otherAuth);
    expect(seen[0]!.headers['KALSHI-ACCESS-KEY']).toBe(otherAuth.keyId);
    const h = seen[0]!.headers;
    const message = Buffer.from(`${h['KALSHI-ACCESS-TIMESTAMP']}GET/trade-api/v2/exchange/user_data_timestamp`);
    expect(verify(null, message, other.publicKey, Buffer.from(h['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true); // by the key given
    expect(signedFor(seen[0]!, '/trade-api/v2/exchange/user_data_timestamp')).toBe(false); // not by the file's usual key
  });

  it('is an interactive call by default, and takes the priority given', async () => {
    const ok = { status: 200, body: { as_of_time: '2026-11-19T12:34:56Z' } };
    const { client, priorities } = setup([ok, { ...ok }, { ...ok }]);
    await client.userDataTimestamp(auth);
    await client.userDataTimestamp(auth, Priority.Background);
    await client.userDataTimestamp(auth, Priority.Interactive);
    expect(priorities).toEqual([Priority.Interactive, Priority.Background, Priority.Interactive]);
  });

  it('rejects a body with no readable as_of_time, naming the check and never the content', async () => {
    const bodies: unknown[] = [
      [],
      'text',
      null,
      {},
      { as_of_time: null },
      { as_of_time: '' },
      { as_of_time: SECRET },
      { as_of_time: 1_800_000_000_000 },
      { as_of_time: '2026-11-19' }, // no time, no zone
      { as_of_time: '2026-11-19T12:34:56' }, // no zone
      { as_of_time: { at: SECRET } },
      { as_of_time: [SECRET] },
      { timestamp: '2026-11-19T12:34:56Z' },
    ];
    for (const body of bodies) {
      const { client } = setup([{ status: 200, body }]);
      const err = await client.userDataTimestamp(auth).then(() => undefined, (e: unknown) => e);
      expect(err, JSON.stringify(body)).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('as_of_time');
      expect((err as Error).message).not.toContain(SECRET);
    }
  });

  it('rejects a null body with the check\'s own message, not a TypeError from reading into null', async () => {
    const { client } = setup([{ status: 200, body: null }]);
    const err = await client.userDataTimestamp(auth).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toBe('user_data_timestamp: the response has no readable as_of_time');
  });

  it('answers 0 for the Unix epoch, which is a time and not an unreadable one', async () => {
    const { client } = setup([{ status: 200, body: { as_of_time: '1970-01-01T00:00:00Z' } }]);
    await expect(client.userDataTimestamp(auth)).resolves.toBe(0);
  });
});

describe('nettingConfigs', () => {
  const item = (n: unknown, enabled: unknown = true, exchangeIndex: unknown = 0) => ({ subaccount_number: n, enabled, exchange_index: exchangeIndex });

  it('reads the one signed route with no query, into subaccount, enabled and exchangeIndex', async () => {
    const { client, seen } = setup([
      { status: 200, body: { netting_configs: [item(0, true, 0), item(5, false, 3), item(63, true, 12)] } },
      { status: 200, body: { netting_configs: [] } },
    ]);
    await expect(client.nettingConfigs(auth)).resolves.toEqual([
      { subaccount: 0, enabled: true, exchangeIndex: 0 },
      { subaccount: 5, enabled: false, exchangeIndex: 3 },
      { subaccount: 63, enabled: true, exchangeIndex: 12 },
    ]);
    await expect(client.nettingConfigs(auth)).resolves.toEqual([]);
    expect(seen).toHaveLength(2);
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/portfolio/subaccounts/netting');
    expect([...q(seen[0]!).keys()]).toEqual([]);
    expect(seen.every((s) => signedFor(s, '/trade-api/v2/portfolio/subaccounts/netting'))).toBe(true);
  });

  it('is signed with the auth given', async () => {
    const other = generateKeyPairSync('ed25519');
    const otherAuth = { signer: loadSigner(other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: '99999999-2222-3333-4444-555555555559' };
    const { client, seen } = setup([{ status: 200, body: { netting_configs: [] } }]);
    await client.nettingConfigs(otherAuth);
    expect(seen[0]!.headers['KALSHI-ACCESS-KEY']).toBe(otherAuth.keyId);
    const h = seen[0]!.headers;
    const message = Buffer.from(`${h['KALSHI-ACCESS-TIMESTAMP']}GET/trade-api/v2/portfolio/subaccounts/netting`);
    expect(verify(null, message, other.publicKey, Buffer.from(h['KALSHI-ACCESS-SIGNATURE']!, 'base64'))).toBe(true); // by the key given
    expect(signedFor(seen[0]!, '/trade-api/v2/portfolio/subaccounts/netting')).toBe(false); // not by the file's usual key
  });

  it('is an interactive call by default, and takes the priority given', async () => {
    const { client, priorities } = setup([
      { status: 200, body: { netting_configs: [] } },
      { status: 200, body: { netting_configs: [] } },
      { status: 200, body: { netting_configs: [] } },
    ]);
    await client.nettingConfigs(auth);
    await client.nettingConfigs(auth, Priority.Background);
    await client.nettingConfigs(auth, Priority.Interactive);
    expect(priorities).toEqual([Priority.Interactive, Priority.Background, Priority.Interactive]);
  });

  it('gives exchangeIndex null when it is absent or not a whole non-negative number', async () => {
    const withIndex = (x: unknown) => ({ subaccount_number: 1, enabled: true, exchange_index: x });
    const { client } = setup([
      { status: 200, body: { netting_configs: [{ subaccount_number: 1, enabled: false }] } },
      { status: 200, body: { netting_configs: [withIndex(null), withIndex(-1), withIndex(1.5), withIndex('2'), withIndex(NaN), withIndex([2]), withIndex(true)] } },
    ]);
    await expect(client.nettingConfigs(auth)).resolves.toEqual([{ subaccount: 1, enabled: false, exchangeIndex: null }]);
    const got = await client.nettingConfigs(auth);
    expect(got).toHaveLength(7);
    expect(got.map((g) => g.exchangeIndex)).toEqual([null, null, null, null, null, null, null]);
  });

  it('rejects a malformed body or item, naming the route and never the content', async () => {
    const bodies: unknown[] = [
      [],
      'text',
      null,
      {},
      { netting_configs: null },
      { netting_configs: {} },
      { netting_configs: SECRET },
      { netting_configs: [null] },
      { netting_configs: [[]] },
      { netting_configs: ['x'] },
      { netting_configs: [SECRET] },
      { netting_configs: [[SECRET]] },
      { netting_configs: [{ enabled: true }] },
      { netting_configs: [item('1')] },
      { netting_configs: [item(1.5)] },
      { netting_configs: [item(-1)] },
      { netting_configs: [item(64)] },
      { netting_configs: [item(NaN)] },
      { netting_configs: [item(1, 'true')] },
      { netting_configs: [item(1, 1)] },
      { netting_configs: [item(1, null)] },
      { netting_configs: [{ subaccount_number: 1, exchange_index: 0 }] },
      { netting_configs: [item(1), { subaccount_number: 64, enabled: SECRET }] },
      { netting_configs: [item(1), { subaccount_number: 2, enabled: SECRET }] },
    ];
    for (const body of bodies) {
      const { client } = setup([{ status: 200, body }]);
      const err = await client.nettingConfigs(auth).then(() => undefined, (e: unknown) => e);
      expect(err, JSON.stringify(body)).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('subaccounts/netting');
      expect((err as Error).message).not.toContain(SECRET);
    }
  });
});

describe('marketRaw', () => {
  it('returns the market object exactly as sent, unsigned, at background priority', async () => {
    const market = { ticker: 'KXTEST-A', event_ticker: 'KXTEST', last_price_dollars: '0.5500', extra: { nested: [1] } };
    const { client, seen, priorities } = setup([{ status: 200, body: { market } }]);
    await expect(client.marketRaw('KXTEST-A')).resolves.toEqual(market);
    expect(new URL(seen[0]!.url).pathname).toBe('/trade-api/v2/markets/KXTEST-A');
    expect(seen[0]!.headers['KALSHI-ACCESS-KEY']).toBeUndefined();
    expect(priorities).toEqual([Priority.Background]);
  });

  it('rejects a 404 as the usual HTTP error, a body without a market object, and an empty ticker', async () => {
    const a = setup([{ status: 404, body: { message: 'not found' } }]);
    await expect(a.client.marketRaw('KXNONE')).rejects.toBeInstanceOf(KalshiHttpError);
    const b = setup([{ status: 404, body: {} }]);
    await expect(b.client.marketRaw('KXNONE')).rejects.toMatchObject({ status: 404 });
    for (const body of [{}, { market: null }, { market: [SECRET] }, { market: SECRET }, [SECRET], null]) {
      const c = setup([{ status: 200, body }]);
      const err = (await c.client.marketRaw('KXTEST-A').catch((e: unknown) => e)) as Error;
      expect(err.message).toBe('market: the response has no market object');
    }
    const d = setup([]);
    await expect(d.client.marketRaw('')).rejects.toThrow('ticker');
    for (const ticker of [5, null, undefined, ['KXTEST-A']]) {
      await expect(d.client.marketRaw(ticker as unknown as string), String(ticker)).rejects.toThrow('market: a ticker is required');
    }
    expect(d.seen).toEqual([]);
  });

  it('encodes the ticker in the route', async () => {
    const { client, seen } = setup([{ status: 200, body: { market: { ticker: 'x' } } }]);
    await client.marketRaw('KX/A#B?c');
    expect(seen[0]!.url).toContain('/markets/KX%2FA%23B%3Fc');
  });
});

describe('minuteCandleRaw', () => {
  const END = 1_800_000_060;
  const market = { ticker: 'KXTEST-A', event_ticker: 'KXTEST' };
  const event = { event: { event_ticker: 'KXTEST', series_ticker: 'KXSER', title: 'T', sub_title: '', category: '' } };
  const bar = (end: number, close: string) => ({ end_period_ts: end, yes_bid: { close_dollars: close }, extra: { nested: [1] } });
  const route = (s: Seen) => new URL(s.url).pathname.replace('/trade-api/v2', '');

  it('finds the live candle through the market, its event and the series, picking the minute that ends at endTs', async () => {
    const { client, seen, priorities } = setup([
      { status: 200, body: { market } },
      { status: 200, body: event },
      { status: 200, body: { ticker: 'KXTEST-A', candlesticks: [bar(END - 60, '0.4000'), bar(END, '0.5000')] } },
    ]);
    await expect(client.minuteCandleRaw('KXTEST-A', END)).resolves.toEqual(bar(END, '0.5000'));
    expect(seen.map(route)).toEqual(['/markets/KXTEST-A', '/events/KXTEST', '/series/KXSER/markets/KXTEST-A/candlesticks']);
    expect(q(seen[2]!).get('start_ts')).toBe(String(END - 120));
    expect(q(seen[2]!).get('end_ts')).toBe(String(END));
    expect(q(seen[2]!).get('period_interval')).toBe('1');
    expect(priorities).toEqual([Priority.Background, Priority.Background, Priority.Background]);
  });

  it('is undefined when the live candles hold no item for that minute, or none at all, and does not try the archive', async () => {
    const a = setup([{ status: 200, body: { market } }, { status: 200, body: event }, { status: 200, body: { candlesticks: [bar(END - 60, '0.4000')] } }]);
    await expect(a.client.minuteCandleRaw('KXTEST-A', END)).resolves.toBeUndefined();
    expect(a.seen).toHaveLength(3);
    const b = setup([{ status: 200, body: { market } }, { status: 200, body: event }, { status: 200, body: { candlesticks: [] } }]);
    await expect(b.client.minuteCandleRaw('KXTEST-A', END)).resolves.toBeUndefined();
    const c = setup([{ status: 200, body: { market } }, { status: 200, body: event }, { status: 200, body: {} }]);
    await expect(c.client.minuteCandleRaw('KXTEST-A', END)).resolves.toBeUndefined();
  });

  it('reads the historical candles when the live market answers 404, and when the live candles do', async () => {
    const hist = { ticker: 'KXTEST-A', candlesticks: [{ end_period_ts: END, yes_bid: { close: '0.3000' } }] };
    const a = setup([{ status: 404, body: {} }, { status: 200, body: hist }]);
    await expect(a.client.minuteCandleRaw('KXTEST-A', END)).resolves.toEqual({ end_period_ts: END, yes_bid: { close: '0.3000' } });
    expect(a.seen.map(route)).toEqual(['/markets/KXTEST-A', '/historical/markets/KXTEST-A/candlesticks']);
    expect(q(a.seen[1]!).get('start_ts')).toBe(String(END - 120));
    expect(q(a.seen[1]!).get('period_interval')).toBe('1');
    expect(a.priorities).toEqual([Priority.Background, Priority.Background]);
    const b =setup([{ status: 200, body: { market } }, { status: 200, body: event }, { status: 404, body: {} }, { status: 200, body: hist }]);
    await expect(b.client.minuteCandleRaw('KXTEST-A', END)).resolves.toMatchObject({ end_period_ts: END });
    expect(b.seen.map(route)[3]).toBe('/historical/markets/KXTEST-A/candlesticks');
  });

  it('is undefined when both tiers answer 404, and rejects on any other failure', async () => {
    const a = setup([{ status: 404, body: {} }, { status: 404, body: {} }]);
    await expect(a.client.minuteCandleRaw('KXTEST-A', END)).resolves.toBeUndefined();
    const b = setup([{ status: 403, body: {} }]);
    await expect(b.client.minuteCandleRaw('KXTEST-A', END)).rejects.toMatchObject({ status: 403 });
    expect(b.seen).toHaveLength(1);
    const c = setup([{ status: 404, body: {} }, { status: 400, body: {} }]);
    await expect(c.client.minuteCandleRaw('KXTEST-A', END)).rejects.toMatchObject({ status: 400 });
    const d = setup([{ status: 200, body: { market } }, { status: 200, body: event }, { status: 400, body: {} }]);
    await expect(d.client.minuteCandleRaw('KXTEST-A', END)).rejects.toMatchObject({ status: 400 });
    expect(d.seen).toHaveLength(3);
  });

  it('refuses a malformed candles body without echoing it, and bad arguments before any request', async () => {
    for (const body of [{ candlesticks: SECRET }, { candlesticks: [bar(END, '1'), SECRET] }, { candlesticks: [null] }, { candlesticks: [[SECRET]] }]) {
      const { client } = setup([{ status: 200, body: { market } }, { status: 200, body: event }, { status: 200, body }]);
      const err = (await client.minuteCandleRaw('KXTEST-A', END).catch((e: unknown) => e)) as Error;
      expect(err, JSON.stringify(body)).toBeInstanceOf(Error);
      expect(err.message).toMatch(/^candle: /);
      expect(err.message).not.toContain(SECRET);
    }
    for (const candlesticks of [{ note: SECRET }, 7, true]) {
      const { client } = setup([{ status: 200, body: { market } }, { status: 200, body: event }, { status: 200, body: { candlesticks } }]);
      const err = (await client.minuteCandleRaw('KXTEST-A', END).catch((e: unknown) => e)) as Error;
      expect(err.message).toBe('candle: the list is not an array');
    }
    const nullList = setup([{ status: 200, body: { market } }, { status: 200, body: event }, { status: 200, body: { candlesticks: null } }]);
    await expect(nullList.client.minuteCandleRaw('KXTEST-A', END)).resolves.toBeUndefined();
    const { client, seen } = setup([]);
    await expect(client.minuteCandleRaw('', END)).rejects.toThrow('ticker');
    for (const endTs of [0, -60, 1.5, NaN, Infinity, 2 ** 60]) await expect(client.minuteCandleRaw('KXTEST-A', endTs), String(endTs)).rejects.toThrow('candle');
    expect(seen).toEqual([]);
    const noEvent = setup([{ status: 200, body: { market: { ticker: 'KXTEST-A' } } }]);
    await expect(noEvent.client.minuteCandleRaw('KXTEST-A', END)).rejects.toThrow('event ticker');
    for (const event_ticker of ['', 5, null]) {
      const bad = setup([{ status: 200, body: { market: { ticker: 'KXTEST-A', event_ticker } } }]);
      await expect(bad.client.minuteCandleRaw('KXTEST-A', END), String(event_ticker)).rejects.toThrow('candle: the market has no event ticker');
      expect(bad.seen).toHaveLength(1);
    }
  });
});

describe('priority', () => {
  it('reads at background priority unless told otherwise', async () => {
    const { client, priorities } = setup([
      { status: 200, body: { settlements: [] } },
      { status: 200, body: { deposits: [] } },
      { status: 200, body: { withdrawals: [] } },
      { status: 200, body: { credits: [] } },
      { status: 200, body: { credits: [] } },
      { status: 200, body: { transfers: [] } },
      { status: 200, body: { transfers: [] } },
      { status: 200, body: { market_positions: [] } },
      { status: 200, body: { market_positions: [] } },
      { status: 200, body: { transfers: [] } },
    ]);
    await client.settlementsPage(auth, { subaccount: 0 });
    await client.depositsPage(auth, {});
    await client.withdrawalsPage(auth, {});
    await client.creditHistoryPage(auth, {});
    await client.creditHistoryPage(auth, {}, Priority.Interactive);
    await client.subaccountTransfersPage(auth, {});
    await client.internalTransfersPage(auth, {}, Priority.Interactive);
    await client.positionsPage(auth, { subaccount: 0 });
    await client.positionsPage(auth, { subaccount: 0 }, Priority.Interactive);
    await client.internalTransfersPage(auth, {});
    expect(priorities).toEqual([
      Priority.Background, Priority.Background, Priority.Background, Priority.Background, Priority.Interactive,
      Priority.Background, Priority.Interactive, Priority.Background, Priority.Interactive, Priority.Background,
    ]);
  });
});

type Call = (c: KalshiPublicClient) => Promise<unknown>;
const calls: [string, string, Call][] = [
  ['settlements', 'settlements', (c) => c.settlementsPage(auth, { subaccount: 0 })],
  ['deposits', 'deposits', (c) => c.depositsPage(auth, {})],
  ['withdrawals', 'withdrawals', (c) => c.withdrawalsPage(auth, {})],
  ['credit_history', 'credits', (c) => c.creditHistoryPage(auth, {})],
  ['subaccounts/transfers', 'transfers', (c) => c.subaccountTransfersPage(auth, {})],
  ['intra_exchange_instance_transfers', 'transfers', (c) => c.internalTransfersPage(auth, {})],
  ['positions', 'market_positions', (c) => c.positionsPage(auth, { subaccount: 0 })],
];

describe.each(calls)('%s: a body that is not as documented', (route, listKey, call) => {
  const fails = async (body: unknown, message: string) => {
    const { client } = setup([{ status: 200, body }]);
    const err = (await call(client).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe(message);
    expect(err.message).not.toContain(SECRET);
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(SECRET);
  };

  it('throws when the body is not an object', async () => {
    await fails([{ note: SECRET }], `${route}: the response is not an object`);
    await fails(SECRET, `${route}: the response is not an object`);
    await fails(null, `${route}: the response is not an object`);
  });

  it('throws when the list is not an array', async () => {
    await fails({ [listKey]: { note: SECRET }, cursor: '' }, `${route}: the list is not an array`);
    await fails({ [listKey]: SECRET }, `${route}: the list is not an array`);
  });

  it('throws on an item that is null, an array or a string, without echoing it', async () => {
    for (const bad of [null, [SECRET], SECRET, 7]) {
      await fails({ [listKey]: [{ ok: 1 }, bad], cursor: '' }, `${route}: an item is not an object`);
    }
  });

  it('throws when the cursor is not a string', async () => {
    for (const cursor of [5, { a: SECRET }, [SECRET], true]) await fails({ [listKey]: [], cursor }, `${route}: the cursor is not a string`);
  });

  it('reads an absent list with no cursor as an empty page, and a null cursor as the last page', async () => {
    const a = setup([{ status: 200, body: {} }]);
    await expect(call(a.client)).resolves.toEqual({ items: [], cursor: '' });
    const b = setup([{ status: 200, body: { [listKey]: [{ x: 1 }], cursor: null } }]);
    await expect(call(b.client)).resolves.toEqual({ items: [{ x: 1 }], cursor: '' });
    const c = setup([{ status: 200, body: { [listKey]: null } }]);
    await expect(call(c.client)).resolves.toEqual({ items: [], cursor: '' });
  });

  it('throws on a cursor that comes without a list', async () => {
    await fails({ cursor: 'more' }, `${route}: the response has a cursor but no list`);
  });

  it('reads a null or empty cursor without a list as an empty last page', async () => {
    for (const body of [{ cursor: null }, { cursor: '' }, { cursor: '', [listKey]: null }]) {
      const { client } = setup([{ status: 200, body }]);
      await expect(call(client), JSON.stringify(body)).resolves.toEqual({ items: [], cursor: '' });
    }
  });

  it('surfaces a 403 as the usual HTTP error, not retried', async () => {
    const { client, seen } = setup([{ status: 403, body: { error: { message: 'forbidden' } } }]);
    const err = await call(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KalshiHttpError);
    expect(err).toMatchObject({ status: 403 });
    expect(seen).toHaveLength(1);
  });
});
