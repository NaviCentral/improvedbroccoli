import { generateKeyPairSync } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { describe, expect, it } from 'vitest';
import { KalshiPublicClient, type ReadAuth } from './client';
import {
  createMarginAccount,
  MAX_FILL_PAGES,
  parseMarginEnabled,
  parsePerpBalance,
  parsePerpExchangeStatus,
  parsePerpFeeRates,
  parsePerpFillsPage,
  parsePerpFundingPayments,
  parsePerpPositions,
  parsePerpRisk,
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

const fill = (o: Record<string, unknown> = {}) => ({
  fill_id: 'f-1',
  order_id: 'o-1',
  is_taker: true,
  side: 'ask',
  count: '2.00',
  created_time: '2026-11-30T15:00:00Z',
  ticker: 'KXBTCPERP',
  price: '6.041600',
  entry_price: '6.050000',
  fees: '0.014500',
  realized_pnl: '-0.016800',
  order_source: 'user',
  ...o,
});
const funding = (o: Record<string, unknown> = {}) => ({
  market_ticker: 'KXETHPERP',
  funding_time: '2026-11-30T16:00:00Z',
  funding_rate: 0.0001,
  mark_price: '1.703000',
  funding_amount: '-0.000170',
  quantity: '-1.00',
  subaccount_number: 70,
  subaccount_type: 'isolated',
  ...o,
});
const riskPosition = (o: Record<string, unknown> = {}) => ({
  subaccount: 64,
  subaccount_type: 'isolated',
  market_ticker: 'KXBTCPERP',
  position: '3.00',
  mark_price: '6.041300',
  position_notional: '18.123900',
  maintenance_margin_required: '1.500000',
  position_leverage: 12.08,
  estimated_liquidation_price: '5.250000',
  is_portfolio: false,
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

  it('reads a fill exactly (fees and realized P&L signed, the count in 0.01 contracts) and a page with no cursor as the last', () => {
    expect(parsePerpFillsPage({ fills: [fill(), fill({ fees: '-0.000300', realized_pnl: '0.250000', order_source: undefined, side: 'bid' })], cursor: null })).toEqual({
      fills: [
        { fillId: 'f-1', orderId: 'o-1', ticker: 'KXBTCPERP', side: 'ask', isTaker: true, count: 200, price: 6_041_600, entryPrice: 6_050_000, fees: 14_500, realizedPnl: -16_800, createdMs: Date.parse('2026-11-30T15:00:00Z'), orderSource: 'user' },
        { fillId: 'f-1', orderId: 'o-1', ticker: 'KXBTCPERP', side: 'bid', isTaker: true, count: 200, price: 6_041_600, entryPrice: 6_050_000, fees: -300, realizedPnl: 250_000, createdMs: Date.parse('2026-11-30T15:00:00Z') },
      ],
      cursor: '',
    });
    expect(parsePerpFillsPage({ fills: [], cursor: 'c-2' })).toEqual({ fills: [], cursor: 'c-2' });
  });

  it('refuses the whole fills page for one fill it cannot read, never leaving it out of the day', () => {
    const bad = [{ count: '0.00' }, { count: '-1.00' }, { side: 'buy' }, { fees: 0.01 }, { realized_pnl: undefined }, { created_time: 'yesterday' }, { is_taker: 'yes' }, { order_id: '' }];
    for (const o of bad) expect(refusal(() => parsePerpFillsPage({ fills: [fill(), fill(o)], cursor: '' }))).toMatch(/^perp fill: /);
    expect(refusal(() => parsePerpFillsPage({ cursor: '' }))).toBe('perp fills: missing "fills"');
    expect(refusal(() => parsePerpFillsPage({ fills: [], cursor: 7 }))).toBe('perp fills: "cursor" is not text');
  });

  it('reads a funding payment signed (paid below 0), a missing subaccount as null, and refuses the whole reply for one it cannot read', () => {
    expect(parsePerpFundingPayments({ funding_history: [funding(), funding({ subaccount_number: null, funding_amount: '0.000200' })] })).toEqual([
      { ticker: 'KXETHPERP', fundingMs: Date.parse('2026-11-30T16:00:00Z'), amount: -170, quantity: -100, subaccount: 70, subaccountType: 'isolated' },
      { ticker: 'KXETHPERP', fundingMs: Date.parse('2026-11-30T16:00:00Z'), amount: 200, quantity: -100, subaccount: null, subaccountType: 'isolated' },
    ]);
    for (const o of [{ funding_amount: undefined }, { funding_time: '' }, { subaccount_number: -1 }, { quantity: 'x' }]) {
      expect(refusal(() => parsePerpFundingPayments({ funding_history: [funding(o)] }))).toMatch(/^perp funding payment: /);
    }
    expect(refusal(() => parsePerpFundingPayments({}))).toBe('perp funding payments: missing "funding_history"');
  });

  it('reads the risk of each position, a liquidation price Kalshi gives none for as null, and refuses one it cannot read', () => {
    expect(parsePerpRisk({ total_position_notional: '18.123900', total_maintenance_margin: '1.500000', positions: [riskPosition(), riskPosition({ estimated_liquidation_price: null, maintenance_margin_required: null, is_portfolio: true })] })).toEqual({
      totalPositionNotional: 18_123_900,
      totalMaintenanceMargin: 1_500_000,
      positions: [
        { subaccount: 64, subaccountType: 'isolated', ticker: 'KXBTCPERP', position: 300, markPrice: 6_041_300, positionNotional: 18_123_900, maintenanceMarginRequired: 1_500_000, estimatedLiquidationPrice: 5_250_000, isPortfolio: false },
        { subaccount: 64, subaccountType: 'isolated', ticker: 'KXBTCPERP', position: 300, markPrice: 6_041_300, positionNotional: 18_123_900, maintenanceMarginRequired: null, estimatedLiquidationPrice: null, isPortfolio: true },
      ],
    });
    for (const o of [{ mark_price: undefined }, { estimated_liquidation_price: '-1.00' }, { is_portfolio: undefined }, { subaccount: 4096 }]) {
      expect(refusal(() => parsePerpRisk({ total_position_notional: '0', total_maintenance_margin: '0', positions: [riskPosition(o)] }))).toMatch(/^perp risk position: /);
    }
    expect(refusal(() => parsePerpRisk({ positions: [] }))).toBe('perp risk: missing "total_position_notional"');
  });

  it("reads the exchange's status as two booleans, and refuses anything else", () => {
    expect(parsePerpExchangeStatus({ exchange_active: true, trading_active: false })).toEqual({ exchangeActive: true, tradingActive: false });
    for (const bad of [{ exchange_active: true }, { exchange_active: 'true', trading_active: true }, null]) expect(refusal(() => parsePerpExchangeStatus(bad))).toMatch(/^perp exchange status: /);
  });

  it("never puts a value or Kalshi's own words in a message", () => {
    const messages = [
      refusal(() => parsePerpPositions({ positions: [position({ entry_price: 'SECRET-9.99' })] })),
      refusal(() => parsePerpBalance({ subaccount_balances: [balance({ account_equity: 'SECRET-123' })] })),
      refusal(() => parsePerpsLimits({ usage_tier: 'x', read: { refill_rate: 'SECRET', bucket_capacity: 1 }, write: {} })),
      refusal(() => parsePerpFillsPage({ fills: [fill({ realized_pnl: 'SECRET-1' })], cursor: '' })),
      refusal(() => parsePerpFundingPayments({ funding_history: [funding({ funding_amount: 'SECRET-2' })] })),
      refusal(() => parsePerpRisk({ total_position_notional: 'SECRET-3', total_maintenance_margin: '0', positions: [] })),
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

  it('reads positions with no subaccount when none is given, so isolated positions are included, and passes a ticker when given', async () => {
    const t = fake({ '/margin/positions': { positions: [] } });
    await t.account.positions(AUTH);
    await t.account.positions(AUTH, { ticker: 'KXETHPERP' });
    expect(t.calls.map((c) => c.query)).toEqual([{ ticker: undefined }, { ticker: 'KXETHPERP' }]);
    for (const c of t.calls) expect('subaccount' in c.query).toBe(false);
    await expect(t.account.positions(AUTH, { ticker: '' })).rejects.toThrow('margin account: a ticker is text');
  });

  it("sends a subaccount of 0 to 63 on the positions, every page of fills and the funding history, and none when it isn't given (decision 50)", async () => {
    const t = fake({ '/margin/positions': { positions: [] }, '/margin/fills': { fills: [], cursor: '' }, '/margin/funding_history': { funding_history: [] } });
    await t.account.positions(AUTH, { subaccount: 7 });
    await t.account.positions(AUTH, { ticker: 'KXETHPERP', subaccount: 0 });
    await t.account.fills(AUTH, { subaccount: 63 });
    await t.account.fillsSince(AUTH, 1_796_000_000, { subaccount: 7 });
    await t.account.fundingPayments(AUTH, { startDate: '2026-11-30', endDate: '2026-11-30', subaccount: 7 });
    await t.account.fundingPayments(AUTH, { startDate: '2026-11-30', endDate: '2026-11-30' });
    await t.account.fillsSince(AUTH, 1_796_000_000);
    expect(t.calls.map((c) => [c.path, c.query])).toEqual([
      ['/margin/positions', { ticker: undefined, subaccount: 7 }],
      ['/margin/positions', { ticker: 'KXETHPERP', subaccount: 0 }],
      ['/margin/fills', { limit: 1000, cursor: undefined, min_ts: undefined, subaccount: 63 }],
      ['/margin/fills', { limit: 1000, cursor: undefined, min_ts: 1_796_000_000, subaccount: 7 }],
      ['/margin/funding_history', { start_date: '2026-11-30', end_date: '2026-11-30', subaccount: 7 }],
      ['/margin/funding_history', { start_date: '2026-11-30', end_date: '2026-11-30' }],
      ['/margin/fills', { limit: 1000, cursor: undefined, min_ts: 1_796_000_000 }],
    ]);
    for (const c of t.calls.slice(5)) expect('subaccount' in c.query).toBe(false);
  });

  it("sends the subaccount on every page of fills, not the first alone", async () => {
    const pages = [
      { fills: [fill({ fill_id: 'f-1' })], cursor: 'c-2' },
      { fills: [fill({ fill_id: 'f-2' })], cursor: '' },
    ];
    const calls: Record<string, unknown>[] = [];
    const account = createMarginAccount({ get: async (_p: string, query: Record<string, unknown>) => (calls.push(query), pages[calls.length - 1]) } as never);
    await account.fillsSince(AUTH, 1_796_000_000, { subaccount: 5 });
    expect(calls.map((c) => c.subaccount)).toEqual([5, 5]);
  });

  it('rejects a subaccount outside 0 to 63 before sending anything', async () => {
    const t = fake({ '/margin/positions': { positions: [] }, '/margin/fills': { fills: [], cursor: '' }, '/margin/funding_history': { funding_history: [] } });
    for (const subaccount of [-1, 64, 1.5, Number.NaN, '7']) {
      const s = subaccount as never;
      await expect(t.account.positions(AUTH, { subaccount: s })).rejects.toThrow('margin account: a subaccount is 0 to 63');
      await expect(t.account.fills(AUTH, { subaccount: s })).rejects.toThrow('margin account: a subaccount is 0 to 63');
      await expect(t.account.fillsSince(AUTH, 1_796_000_000, { subaccount: s })).rejects.toThrow('margin account: a subaccount is 0 to 63');
      await expect(t.account.fundingPayments(AUTH, { startDate: '2026-11-30', endDate: '2026-11-30', subaccount: s })).rejects.toThrow('margin account: a subaccount is 0 to 63');
    }
    expect(t.calls).toHaveLength(0);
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

  it("reads the day's fills page by page from min_ts, never sending a max_ts, until a page has no cursor", async () => {
    const pages = [
      { fills: [fill({ fill_id: 'f-1' })], cursor: 'c-2' },
      { fills: [fill({ fill_id: 'f-2' })], cursor: 'c-3' },
      { fills: [fill({ fill_id: 'f-3' })], cursor: '' },
    ];
    const calls: Record<string, unknown>[] = [];
    const http = { get: async (_path: string, query: Record<string, unknown>) => (calls.push(query), pages[calls.length - 1]) };
    const account = createMarginAccount(http as never);
    expect((await account.fillsSince(AUTH, 1_796_000_000)).map((f) => f.fillId)).toEqual(['f-1', 'f-2', 'f-3']);
    expect(calls).toEqual([
      { limit: 1000, cursor: undefined, min_ts: 1_796_000_000 },
      { limit: 1000, cursor: 'c-2', min_ts: 1_796_000_000 },
      { limit: 1000, cursor: 'c-3', min_ts: 1_796_000_000 },
    ]);
    for (const c of calls) expect('max_ts' in c).toBe(false);
  });

  it('keeps a fill read on two pages once, and ends at an empty page even with a cursor', async () => {
    const pages = [
      { fills: [fill({ fill_id: 'f-1' }), fill({ fill_id: 'f-2' })], cursor: 'c-2' },
      { fills: [fill({ fill_id: 'f-2' }), fill({ fill_id: 'f-3' })], cursor: 'c-3' },
      { fills: [], cursor: 'c-4' },
      { fills: [fill({ fill_id: 'f-4' })], cursor: '' },
    ];
    let n = 0;
    const account = createMarginAccount({ get: async () => pages[n++] } as never);
    expect((await account.fillsSince(AUTH, 1_796_000_000)).map((f) => f.fillId)).toEqual(['f-1', 'f-2', 'f-3']);
    expect(n).toBe(3);
  });

  it('rejects a full page of fills with no cursor: the rest of the day would be left out', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => fill({ fill_id: `f-${i}` }));
    const account = createMarginAccount({ get: async () => ({ fills: full, cursor: '' }) } as never);
    await expect(account.fillsSince(AUTH, 1_796_000_000)).rejects.toThrow('margin account: a full page of fills gave no cursor');
  });

  it('rejects past the most fill pages it reads, a time in milliseconds, and a bad limit, rather than count part of the day', async () => {
    let n = 0;
    const endless = createMarginAccount({ get: async () => ({ fills: [fill({ fill_id: `f-${n}` })], cursor: `c-${(n += 1)}` }) } as never);
    await expect(endless.fillsSince(AUTH, 1_796_000_000)).rejects.toThrow('margin account: more fill pages than it reads');
    expect(n).toBe(MAX_FILL_PAGES);
    const t = fake({ '/margin/fills': { fills: [], cursor: '' } });
    await expect(t.account.fillsSince(AUTH, 1_796_000_000_000)).rejects.toThrow('margin account: min_ts is not Unix seconds');
    await expect(t.account.fills(AUTH, { limit: 1001 })).rejects.toThrow('margin account: a fills limit is 1 to 1,000');
    expect(t.calls).toHaveLength(0);
  });

  it('reads funding payments over UTC dates, the risk, and the exchange status unsigned', async () => {
    const t = fake({
      '/margin/funding_history': { funding_history: [funding()] },
      '/margin/risk': { total_position_notional: '0', total_maintenance_margin: '0', positions: [] },
      '/margin/exchange/status': { exchange_active: true, trading_active: true },
    });
    expect(await t.account.fundingPayments(AUTH, { startDate: '2026-11-29', endDate: '2026-11-30' })).toHaveLength(1);
    expect((await t.account.risk(AUTH)).positions).toEqual([]);
    expect(await t.account.exchangeStatus()).toEqual({ exchangeActive: true, tradingActive: true });
    expect(t.calls.map((c) => [c.path, c.query, c.auth === AUTH])).toEqual([
      ['/margin/funding_history', { start_date: '2026-11-29', end_date: '2026-11-30' }, true],
      ['/margin/risk', {}, true],
      ['/margin/exchange/status', {}, false],
    ]);
    expect(t.calls[2]!.auth).toBeUndefined();
    for (const q of [{ startDate: '2026-11-31', endDate: '2026-12-01' }, { startDate: '2026-12-01', endDate: '2026-11-30' }, { startDate: '30/11/2026', endDate: '2026-11-30' }]) {
      await expect(t.account.fundingPayments(AUTH, q)).rejects.toThrow('margin account: funding dates are YYYY-MM-DD, start no later than end');
    }
    expect(t.calls).toHaveLength(3);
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

  it('reads all of them with a read key: the fake checks each signature over its /trade-api/v2 path', async () => {
    const account = sim();
    const a = auth('sim-read', pair);
    expect(await account.enabled(a)).toBe(true);
    expect((await account.perpsLimits(a)).usageTier).toBe('basic');
    const fees = await account.feeRates(a);
    for (const m of ['KXBTCPERP', 'KXETHPERP']) expect([fees.maker.get(m), fees.taker.get(m)]).toEqual(['0.0005', '0.0012']);
    expect((await account.balance(a)).subaccounts).toHaveLength(1);
    expect(await account.positions(a)).toEqual([]);
    expect(await account.fillsSince(a, 1_796_000_000)).toEqual([]);
    expect(await account.fundingPayments(a, { startDate: '2026-11-30', endDate: '2026-11-30' })).toEqual([]);
    expect((await account.risk(a)).positions).toEqual([]);
    expect(await account.exchangeStatus()).toEqual({ exchangeActive: true, tradingActive: true });
  });

  it('is refused without the read scope, or with a key the fake does not know', async () => {
    const account = sim();
    await expect(account.enabled(auth('sim-trade', tradeOnly))).rejects.toMatchObject({ status: 403 });
    await expect(account.positions(auth('nobody', pair))).rejects.toMatchObject({ status: 401 });
  });
});
