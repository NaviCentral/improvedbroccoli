import { generateKeyPairSync } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { KalshiPublicClient, type ReadAuth } from './client';
import {
  createMarginAccount,
  parseMarginEnabled,
  parsePerpBalance,
  parsePerpFeeRates,
  parsePerpPositions,
  parsePerpsLimits,
} from './margin-account';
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
  it('reads whether margin is on, and refuses anything but a boolean', () => {
    expect(parseMarginEnabled({ enabled: true })).toBe(true);
    expect(parseMarginEnabled({ enabled: false })).toBe(false);
    for (const bad of [{}, { enabled: 'true' }, { enabled: 1 }, null, []]) expect(refusal(() => parseMarginEnabled(bad))).toMatch(/^margin enabled: /);
  });

  it('reads the perps tier and its two buckets', () => {
    expect(parsePerpsLimits({ usage_tier: 'basic', read: { refill_rate: 400, bucket_capacity: 400 }, write: { refill_rate: 200, bucket_capacity: 200 }, grants: [] })).toEqual({
      usageTier: 'basic',
      read: { refillRate: 400, capacity: 400 },
      write: { refillRate: 200, capacity: 200 },
    });
    expect(refusal(() => parsePerpsLimits({ usage_tier: 'basic', read: { refill_rate: 400, bucket_capacity: 400 } }))).toBe('perps limits "write": not an object');
    expect(refusal(() => parsePerpsLimits({ usage_tier: '', read: {}, write: {} }))).toBe('perps limits: missing "usage_tier"');
  });

  it('reads fee rates as exact text, a rebate below 0 included, and refuses the whole reply for one unusable rate', () => {
    const r = parsePerpFeeRates({ maker_fee_rates: { KXBTCPERP: 0.0005, KXETHPERP: -0.0001 }, taker_fee_rates: { KXBTCPERP: 0.0012, KXETHPERP: '1.2e-3' } });
    expect([...r.maker]).toEqual([['KXBTCPERP', '0.0005'], ['KXETHPERP', '-0.0001']]);
    expect([...r.taker]).toEqual([['KXBTCPERP', '0.0012'], ['KXETHPERP', '0.0012']]);
    expect(refusal(() => parsePerpFeeRates({ maker_fee_rates: { KXBTCPERP: 'SECRET' }, taker_fee_rates: {} }))).toBe('perp fee rates "maker_fee_rates": a rate is not a usable number');
    expect(refusal(() => parsePerpFeeRates({ maker_fee_rates: {} }))).toBe('perp fee rates "taker_fee_rates": not an object');
  });

  it('reads a position exactly: short as negative, dollars at $0.000001, an isolated subaccount, and no -0', () => {
    expect(parsePerpPositions({ positions: [position()] })).toEqual([
      {
        subaccount: 64,
        subaccountType: 'isolated',
        ticker: 'KXBTCPERP',
        position: -2500,
        entryPrice: 5_964_300,
        unrealizedPnl: -125_000,
        marginUsed: 24_850_000,
        fees: 18_000,
        roe: '-0.503',
        isPortfolio: false,
      },
    ]);
    const flat = parsePerpPositions({ positions: [position({ unrealized_pnl: '-0.000000', margin_used: null, roe: null, subaccount: 0, subaccount_type: 'cross' })] })[0]!;
    expect(Object.is(flat.unrealizedPnl, 0)).toBe(true);
    expect(flat).toMatchObject({ marginUsed: null, roe: null, subaccount: 0, subaccountType: 'cross' });
    expect(parsePerpPositions({ positions: [] })).toEqual([]);
  });

  it('refuses the whole positions reply when any one position cannot be read, never leaving it out', () => {
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ position: 25 }, 'perp position: missing "position"'], // a JSON number is not an exact count
      [{ position: '1.005' }, 'perp position: "position" is not a usable number'], // finer than 0.01 contract
      [{ entry_price: '-1.0' }, 'perp position: "entry_price" is out of range'],
      [{ market_ticker: '' }, 'perp position: missing "market_ticker"'],
      [{ subaccount: 4096 }, 'perp position: "subaccount" is out of range'],
      [{ subaccount: '64' }, 'perp position: "subaccount" is out of range'],
      [{ is_portfolio: 'no' }, 'perp position: missing "is_portfolio"'],
      [{ roe: 'SECRET' }, 'perp position: "roe" is not a usable number'],
      [{ fees: '0.0000001' }, 'perp position: "fees" is not a usable number'],
    ];
    for (const [over, message] of bad) {
      expect(refusal(() => parsePerpPositions({ positions: [position(), position(over)] }))).toBe(message);
    }
    expect(refusal(() => parsePerpPositions({}))).toBe('perp positions: missing "positions"');
  });

  it('reads every subaccount of the balance, a negative equity included, and refuses the whole reply for one it cannot read', () => {
    const b = parsePerpBalance({ subaccount_balances: [balance(), balance({ subaccount: 64, subaccount_type: 'isolated', account_equity: '-1.5', position_value: '-3.25' })], settled_funds: '100.0000' });
    expect(b.settledFunds).toBe(100_000_000);
    expect(b.subaccounts.map((s) => [s.subaccount, s.subaccountType, s.accountEquity, s.positionValue])).toEqual([
      [0, 'cross', 100_000_000, 0],
      [64, 'isolated', -1_500_000, -3_250_000],
    ]);
    expect(parsePerpBalance({ subaccount_balances: [] }).settledFunds).toBeNull();
    expect(refusal(() => parsePerpBalance({ subaccount_balances: [balance(), balance({ maintenance_margin: '-1' })] }))).toBe('perp balance: "maintenance_margin" is out of range');
    expect(refusal(() => parsePerpBalance({ subaccount_balances: [balance({ available_balance: 12 })] }))).toBe('perp balance: missing "available_balance"');
    expect(refusal(() => parsePerpBalance({ subaccount_balances: [balance()], settled_funds: 'x' }))).toBe('perp balance: "settled_funds" is not a usable number');
  });

  it("never puts a value or Kalshi's own words in a message", () => {
    const messages = [
      refusal(() => parsePerpPositions({ positions: [position({ entry_price: 'SECRET-9.99' })] })),
      refusal(() => parsePerpBalance({ subaccount_balances: [balance({ account_equity: 'SECRET-123' })] })),
      refusal(() => parsePerpsLimits({ usage_tier: 'x', read: { refill_rate: 'SECRET', bucket_capacity: 1 }, write: {} })),
    ];
    for (const m of messages) {
      expect(m).not.toBe('');
      expect(m).not.toContain('SECRET');
    }
  });
});

describe('the margin account client', () => {
  function fake(bodies: Record<string, unknown>) {
    const calls: Array<{ path: string; query: Record<string, unknown>; priority: Priority; auth: ReadAuth | undefined; opts: unknown }> = [];
    const http = {
      get: async (path: string, query: Record<string, string | number | undefined> = {}, priority: Priority = Priority.Interactive, auth?: ReadAuth, opts: unknown = {}) => {
        calls.push({ path, query, priority, auth, opts });
        if (!(path in bodies)) throw new Error('not found');
        return bodies[path];
      },
    };
    return { account: createMarginAccount(http as never), calls };
  }

  it('signs every read with the key it is given, on the documented routes, at interactive priority unless told otherwise', async () => {
    const t = fake({
      '/margin/enabled': { enabled: true },
      '/account/limits/perps': { usage_tier: 'basic', read: { refill_rate: 400, bucket_capacity: 400 }, write: { refill_rate: 200, bucket_capacity: 200 }, grants: [] },
      '/margin/fee_tiers': { maker_fee_rates: {}, taker_fee_rates: {} },
      '/margin/balance': { subaccount_balances: [balance()] },
      '/margin/positions': { positions: [position()] },
    });
    expect(await t.account.enabled(AUTH)).toBe(true);
    expect((await t.account.perpsLimits(AUTH)).usageTier).toBe('basic');
    await t.account.feeRates(AUTH, { priority: Priority.Background });
    await t.account.balance(AUTH);
    await t.account.positions(AUTH);
    expect(t.calls.map((c) => c.path)).toEqual(['/margin/enabled', '/account/limits/perps', '/margin/fee_tiers', '/margin/balance', '/margin/positions']);
    for (const c of t.calls) expect(c.auth).toBe(AUTH);
    expect(t.calls.map((c) => c.priority)).toEqual([Priority.Interactive, Priority.Interactive, Priority.Background, Priority.Interactive, Priority.Interactive]);
  });

  it('reads positions with no subaccount, so isolated positions are included, and passes a ticker when given', async () => {
    const t = fake({ '/margin/positions': { positions: [] } });
    await t.account.positions(AUTH);
    await t.account.positions(AUTH, { ticker: 'KXETHPERP' });
    expect(t.calls.map((c) => c.query)).toEqual([{ ticker: undefined }, { ticker: 'KXETHPERP' }]);
    for (const c of t.calls) expect('subaccount' in c.query).toBe(false);
    await expect(t.account.positions(AUTH, { ticker: '' })).rejects.toThrow('margin account: a ticker is text');
  });

  it('asks for the available balance only when told to (it costs 50 tokens, not 5)', async () => {
    const t = fake({ '/margin/balance': { subaccount_balances: [] } });
    await t.account.balance(AUTH);
    await t.account.balance(AUTH, { computeAvailable: true });
    expect(t.calls.map((c) => c.query)).toEqual([{}, { compute_available_balance: 'true' }]);
  });

  it('sends nothing without a read key', async () => {
    const t = fake({ '/margin/enabled': { enabled: true } });
    for (const auth of [undefined, null, {}, { keyId: '', signer: AUTH.signer }, { keyId: 'k' }]) {
      await expect(t.account.enabled(auth as never)).rejects.toThrow('margin account: a read key is required');
    }
    expect(t.calls).toHaveLength(0);
  });

  it('passes a caller signal on', async () => {
    const t = fake({ '/margin/enabled': { enabled: false } });
    const signal = new AbortController().signal;
    await t.account.enabled(AUTH, { signal });
    expect(t.calls[0]!.opts).toEqual({ signal });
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

  it('reads all five with a read key: the fake checks each signature over its /trade-api/v2 path', async () => {
    const account = sim();
    const a = auth('sim-read', pair);
    expect(await account.enabled(a)).toBe(true);
    expect((await account.perpsLimits(a)).usageTier).toBe('basic');
    const fees = await account.feeRates(a);
    for (const m of ['KXBTCPERP', 'KXETHPERP']) expect([fees.maker.get(m), fees.taker.get(m)]).toEqual(['0.0005', '0.0012']);
    expect((await account.balance(a)).subaccounts).toHaveLength(1);
    expect(await account.positions(a)).toEqual([]);
  });

  it('is refused without the read scope, or with a key the fake does not know', async () => {
    const account = sim();
    await expect(account.enabled(auth('sim-trade', tradeOnly))).rejects.toMatchObject({ status: 403 });
    await expect(account.positions(auth('nobody', pair))).rejects.toMatchObject({ status: 401 });
  });
});
