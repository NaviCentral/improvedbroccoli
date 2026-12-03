import { generateKeyPairSync } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { KalshiPublicClient, type ReadAuth } from './client';
import { createMarginAccount, MAX_ORDER_PAGES, MAX_ORDERS_LIMIT, parsePerpBalances, parsePerpOrdersPage, parsePerpPositions } from './margin-account';
import { Priority } from './rate-limiter';
import { SYNTHETIC_BASE_URL, SyntheticKalshi } from './synthetic';

const AUTH: ReadAuth = { signer: loadSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: 'read-key-1' };

const position = (o: Record<string, unknown> = {}) => ({
  subaccount: 64,
  subaccount_type: 'isolated',
  market_ticker: 'KXBTCPERP',
  position: '-25.00',
  entry_price: '5.9643',
  unrealized_pnl: '-0.125000',
  margin_used: '24.850000',
  fees: '0.0180',
  roe: -0.503,
  is_portfolio: false,
  ...o,
});
const balance = (o: Record<string, unknown> = {}) => ({
  subaccount: 0,
  subaccount_type: 'cross',
  position_value: '0.0000',
  account_equity: '100.0000',
  maintenance_margin: '0.0000',
  initial_margin: '0.0000',
  resting_orders_margin: '0.0000',
  available_balance: '0.0000',
  ...o,
});
const order = (o: Record<string, unknown> = {}) => ({
  order_id: 'o-1',
  user_id: 'u-1',
  client_order_id: 'c-1',
  ticker: 'KXBTCPERP',
  side: 'bid',
  price: '5.950000',
  fill_count: '1.00',
  remaining_count: '4.00',
  last_update_reason: 'Create',
  created_time: '2026-12-02T15:00:00Z',
  ...o,
});

/** Calls each parser and returns the error's message (or '' when it parsed). */
const refusal = (f: () => unknown): string => {
  try {
    f();
    return '';
  } catch (e) {
    return (e as Error).message;
  }
};

describe('the margin account replies', () => {
  it('reads a position exactly: short as negative, dollars at $0.000001, an isolated subaccount, and no -0', () => {
    expect(parsePerpPositions({ positions: [position()] })).toEqual([{ subaccount: 64, ticker: 'KXBTCPERP', position: -2500, entryPrice: 5_964_300, unrealizedPnl: -125_000 }]);
    const flat = parsePerpPositions({ positions: [position({ unrealized_pnl: '-0.000000', subaccount: 0 })] })[0]!;
    expect(Object.is(flat.unrealizedPnl, 0)).toBe(true);
    expect(parsePerpPositions({ positions: [] })).toEqual([]);
  });

  it('refuses the whole positions reply when any one position cannot be read, never leaving it out; fields it does not show are not looked at', () => {
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ position: 25 }, 'perp position: missing "position"'], // a JSON number is not an exact count
      [{ position: '1.005' }, 'perp position: "position" is not a usable number'], // finer than 0.01 contract
      [{ entry_price: '-1.0' }, 'perp position: "entry_price" is out of range'],
      [{ market_ticker: '' }, 'perp position: missing "market_ticker"'],
      [{ subaccount: 4096 }, 'perp position: "subaccount" is out of range'],
      [{ subaccount: '64' }, 'perp position: "subaccount" is out of range'],
    ];
    for (const [over, message] of bad) {
      expect(refusal(() => parsePerpPositions({ positions: [position(), position(over)] }))).toBe(message);
    }
    expect(refusal(() => parsePerpPositions({}))).toBe('perp positions: missing "positions"');
    expect(parsePerpPositions({ positions: [position({ roe: 'x', is_portfolio: 'no', fees: null })] })).toHaveLength(1);
  });

  it('reads every subaccount\'s equity, a negative one included, and refuses the whole reply for one it cannot read', () => {
    expect(parsePerpBalances({ subaccount_balances: [balance(), balance({ subaccount: 64, account_equity: '-1.5' })], settled_funds: '100.0000' })).toEqual([
      { subaccount: 0, accountEquity: 100_000_000 },
      { subaccount: 64, accountEquity: -1_500_000 },
    ]);
    expect(parsePerpBalances({ subaccount_balances: [] })).toEqual([]);
    expect(refusal(() => parsePerpBalances({ subaccount_balances: [balance(), balance({ account_equity: 12 })] }))).toBe('perp balance: missing "account_equity"');
    expect(refusal(() => parsePerpBalances({}))).toBe('perp balance: missing "subaccount_balances"');
  });

  it('reads a resting order (its side, price, what rests and when it was made) and a page with no cursor as the last', () => {
    expect(parsePerpOrdersPage({ orders: [order(), order({ order_id: 'o-2', side: 'ask', created_time: null })], cursor: null })).toEqual({
      orders: [
        { orderId: 'o-1', ticker: 'KXBTCPERP', side: 'bid', price: 5_950_000, remainingCount: 400, createdMs: Date.UTC(2026, 11, 2, 15) },
        { orderId: 'o-2', ticker: 'KXBTCPERP', side: 'ask', price: 5_950_000, remainingCount: 400, createdMs: null },
      ],
      cursor: '',
    });
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ side: 'yes' }, 'perp order: "side" is not bid or ask'],
      [{ price: 5.95 }, 'perp order: missing "price"'],
      [{ remaining_count: '-1.00' }, 'perp order: "remaining_count" is out of range'],
      [{ order_id: '' }, 'perp order: missing "order_id"'],
      [{ created_time: 'yesterday' }, 'perp order: "created_time" is not a usable time'],
    ];
    for (const [over, message] of bad) {
      expect(refusal(() => parsePerpOrdersPage({ orders: [order(), order(over)], cursor: '' }))).toBe(message);
    }
  });

  it("never puts a value or Kalshi's own words in a message", () => {
    const messages = [
      refusal(() => parsePerpPositions({ positions: [position({ entry_price: 'SECRET-9.99' })] })),
      refusal(() => parsePerpBalances({ subaccount_balances: [balance({ account_equity: 'SECRET-123' })] })),
      refusal(() => parsePerpOrdersPage({ orders: [order({ price: 'SECRET-1' })], cursor: '' })),
    ];
    for (const m of messages) {
      expect(m).not.toBe('');
      expect(m).not.toContain('SECRET');
    }
  });
});

describe('the margin account client', () => {
  function fake(pages: Record<string, unknown[]>) {
    const calls: Array<{ path: string; query: Record<string, unknown>; priority: Priority; auth: ReadAuth | undefined }> = [];
    const http = {
      get: async (path: string, query: Record<string, string | number | undefined> = {}, priority: Priority = Priority.Interactive, auth?: ReadAuth) => {
        calls.push({ path, query, priority, auth });
        const next = pages[path]?.shift();
        if (next === undefined) throw new Error('not found');
        return next;
      },
    };
    return { account: createMarginAccount(http as never), calls };
  }

  it('signs every read with the key it is given, every subaccount\'s (no subaccount sent), at background priority', async () => {
    const t = fake({
      '/margin/positions': [{ positions: [position()] }],
      '/margin/balance': [{ subaccount_balances: [balance()] }],
      '/margin/orders': [{ orders: [order()], cursor: '' }],
    });
    await t.account.positions(AUTH);
    await t.account.balances(AUTH);
    await t.account.restingOrders(AUTH);
    expect(t.calls.map((c) => [c.path, c.query])).toEqual([
      ['/margin/positions', {}],
      ['/margin/balance', {}],
      ['/margin/orders', { status: 'resting', limit: MAX_ORDERS_LIMIT, cursor: undefined }],
    ]);
    for (const c of t.calls) expect([c.auth, c.priority]).toEqual([AUTH, Priority.Background]);
  });

  it('reads the resting orders page by page until one has no cursor, keeping an order read twice once, and ends at an empty page', async () => {
    const t = fake({
      '/margin/orders': [
        { orders: [order({ order_id: 'a' }), order({ order_id: 'b' })], cursor: 'p2' },
        { orders: [order({ order_id: 'b' }), order({ order_id: 'c' })], cursor: '' },
      ],
    });
    expect((await t.account.restingOrders(AUTH)).map((o) => o.orderId)).toEqual(['a', 'b', 'c']);
    expect(t.calls.map((c) => c.query.cursor)).toEqual([undefined, 'p2']);

    const e = fake({ '/margin/orders': [{ orders: [order()], cursor: 'p2' }, { orders: [], cursor: 'p3' }] });
    expect(await e.account.restingOrders(AUTH)).toHaveLength(1);
  });

  it('rejects past the most pages it reads, rather than show part of the list as the whole', async () => {
    const t = fake({ '/margin/orders': Array.from({ length: MAX_ORDER_PAGES + 1 }, (_, i) => ({ orders: [order({ order_id: `o-${i}` })], cursor: `p${i + 1}` })) });
    await expect(t.account.restingOrders(AUTH)).rejects.toThrow('margin account: more pages of resting orders than it reads');
  });

  it('sends nothing without a read key', async () => {
    const t = fake({ '/margin/positions': [{ positions: [] }] });
    for (const auth of [undefined, null, {}, { keyId: '', signer: AUTH.signer }, { keyId: 'k' }]) {
      await expect(t.account.positions(auth as never)).rejects.toThrow('margin account: a read key is required');
    }
    expect(t.calls).toHaveLength(0);
  });
});

describe('the margin account against the simulated Kalshi, signed for real', () => {
  const pair = generateKeyPairSync('ed25519');
  const tradeOnly = generateKeyPairSync('ed25519');
  function sim() {
    const k = new SyntheticKalshi({});
    k.addKey('sim-read', pair.publicKey);
    k.addKey('sim-trade', tradeOnly.publicKey, { scopes: ['write::trade'] });
    let spacing = 0;
    const rest = new KalshiPublicClient({ environment: 'production', fetch: k.fetch, baseUrl: SYNTHETIC_BASE_URL, maxRetries: 0, sleep: async () => undefined, now: () => (spacing += 2000) });
    return createMarginAccount(rest);
  }
  const auth = (id: string, p: typeof pair): ReadAuth => ({ keyId: id, signer: loadSigner(p.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()) });

  it('reads all three with a read key: the fake checks each signature over its /trade-api/v2 path', async () => {
    const account = sim();
    const a = auth('sim-read', pair);
    expect(await account.positions(a)).toEqual([]);
    expect(await account.balances(a)).toEqual([{ subaccount: 0, accountEquity: 0 }]);
    expect(await account.restingOrders(a)).toEqual([]);
  });

  it('is refused without the read scope, or with a key the fake does not know', async () => {
    const account = sim();
    await expect(account.balances(auth('sim-trade', tradeOnly))).rejects.toMatchObject({ status: 403 });
    await expect(account.positions(auth('nobody', pair))).rejects.toMatchObject({ status: 401 });
  });
});
