import { FAKE_COIN_PERP, FakeCore } from '@improvedbroccoli/fake-core/core';
import { MAX_PERP_BOOK_LEVELS, MAX_PERP_HITS, PERP_NOT_FOUND, type CoreToUi } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel } from '../data-channel';
import { dropped, failures, idle, kalshi, NOW, reply, sent, services, T0, useChannelFixture } from '../data-channel-test-support';
import { KalshiPublicClient } from '../kalshi/client';
import { createMarginClient } from '../kalshi/margin-client';
import { SYNTHETIC_BASE_URL } from '../kalshi/synthetic';
import { createPerpService } from '../perp-service';
import { shapeDifference } from './shape';

// The cross-check of the perp reads (the chart phase): the real `DataChannel` with the real perp service over the margin client on the simulated Kalshi
// (kalshi/synthetic.ts's perps), beside the fake core (packages/fake-core, fake-perps.ts). The two hold different invented perps, so each pair of replies
// is compared by shape (shape.ts; a null the protocol allows matches whatever the other side holds) and by the rules both must keep, never by value.

useChannelFixture();

const NULLABLE = new Set(['assetClass', 'bid', 'ask', 'lastPrice', 'bidSize', 'askSize', 'settlementMark', 'liquidationMark', 'referencePrice', 'leverageEstimate', 'schedule', 'volume24h', 'openInterest', 'tsMs', 'nextCloseMs', 'nextOpenMs', 'rate', 'markPrice', 'price']);
function lenient(a: unknown, b: unknown): unknown {
  if (Array.isArray(a)) return Array.isArray(b) && a.length > 0 && b.length > 0 ? [lenient(a[0], b[0])] : a;
  if (a === null || typeof a !== 'object' || b === null || typeof b !== 'object') return a;
  const o = b as Record<string, unknown>;
  return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v === null && NULLABLE.has(k) && o[k] !== undefined ? o[k] : lenient(v, o[k])]));
}
const sameShape = (pair: string, r: unknown, f: unknown): void => expect(shapeDifference(lenient(r, f), lenient(f, r)), `the pair "${pair}": real vs fake`).toBeUndefined();
type Of<T extends CoreToUi['type']> = Extract<CoreToUi, { type: T }>;
async function rig() {
  const http = new KalshiPublicClient({ environment: 'production', fetch: kalshi.fetch, baseUrl: SYNTHETIC_BASE_URL, maxRetries: 0, limiter: { acquire: async () => undefined } });
  const perps = createPerpService({ client: createMarginClient(http), now: () => NOW * 1000 });
  await perps.refreshList(); // the search answers from the list held
  const channel = new DataChannel({ send: (m) => sent.push(m), services: () => services, perps, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
  const out: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => out.push(m), now: () => NOW * 1000 });
  core.perps.listed = true; // the fake's list is a test seam, off by default
  // The same message to both, each with a ticker of its own (the coin perps by default); the channel is left with nothing in flight.
  return async (m: { id: number } & Record<string, unknown>, [mine, theirs] = ['KXSYNCOINPERP', FAKE_COIN_PERP]): Promise<{ real: CoreToUi; fake: CoreToUi }> => {
    channel.handle('ticker' in m ? { ...m, ticker: mine } : m);
    core.receive('ticker' in m ? { ...m, ticker: theirs } : m);
    const fake = out.find((x) => 'id' in x && x.id === m.id);
    if (fake === undefined) throw new Error(`the fake core sent nothing for ${m.id}`);
    const real = await reply(m.id);
    await idle(channel);
    return { real, fake };
  };
}

describe('the perp reads, real core against the fake core', () => {
  it('perp-market and perp-book: the same shape, and each book best first and at most 20 a side', async () => {
    const both = await rig();
    const market = await both({ type: 'perp-market', id: 1, ticker: '' });
    sameShape('perp-market', market.real, market.fake);
    expect(market.real).toMatchObject({ type: 'perp-market-result', error: null, market: { status: 'active' }, funding: { rate: expect.any(String) } });
    const book = await both({ type: 'perp-book', id: 2, ticker: '' });
    sameShape('perp-book', book.real, book.fake);
    for (const { book: b } of [book.real, book.fake] as Of<'perp-book-result'>[]) for (const [side, sign] of [[b!.bids, 1], [b!.asks, -1]] as const) {
      expect(side.length > 0 && side.length <= MAX_PERP_BOOK_LEVELS, 'one to 20 levels a side').toBe(true);
      side.slice(1).forEach(([price], i) => expect(sign * (side[i]![0] - price), 'best first').toBeGreaterThan(0));
    }
  });
  it.each([60, 15])('perp-candles at %i minutes (native, then built): the same shape, ascending and within the range', async (periodMinutes) => {
    const got = await (await rig())({ type: 'perp-candles', id: 1, ticker: '', periodMinutes, fromTs: T0 - 86_400, toTs: T0 });
    sameShape(`perp-candles ${periodMinutes}`, got.real, got.fake);
    for (const { bars } of [got.real, got.fake] as Of<'perp-candles-result'>[]) {
      expect(bars!.length).toBeGreaterThan(0);
      bars!.forEach((b, i) => expect(b.startMs >= (T0 - 86_400) * 1000 && b.startMs < T0 * 1000 && b.endMs - b.startMs === periodMinutes * 60_000 && (i === 0 || b.startMs > bars![i - 1]!.startMs), `bar ${i} ascending and within the range`).toBe(true));
    }
  });
  it('perp-funding: the same shape, ascending and within the range (decision 58)', async () => {
    const got = await (await rig())({ type: 'perp-funding', id: 1, ticker: '', fromTs: T0 - 3 * 86_400, toTs: T0 });
    sameShape('perp-funding', got.real, got.fake);
    for (const { fundings } of [got.real, got.fake] as Of<'perp-funding-result'>[]) {
      expect(fundings!.length).toBeGreaterThan(0);
      fundings!.forEach((f, i) => expect(f.timeMs >= (T0 - 3 * 86_400) * 1000 && f.timeMs < T0 * 1000 && (i === 0 || f.timeMs > fundings![i - 1]!.timeMs), `funding ${i}`).toBe(true));
    }
  });
  it('perp-premium: the same shape, a minute each, ascending and within the range (decision 58, 184a)', async () => {
    const got = await (await rig())({ type: 'perp-premium', id: 1, ticker: '', fromTs: T0 - 1800, toTs: T0 });
    sameShape('perp-premium', got.real, got.fake);
    for (const { minutes } of [got.real, got.fake] as Of<'perp-premium-result'>[]) {
      expect(minutes!.length).toBeGreaterThan(0);
      minutes!.forEach((m, i) => expect(m.timeMs % 60_000 === 0 && m.timeMs >= (T0 - 1860) * 1000 && m.timeMs < T0 * 1000 && (i === 0 || m.timeMs > minutes![i - 1]!.timeMs), `minute ${i}`).toBe(true));
    }
  });
  it("a search for 'perp': the same shape, and on both sides the perps, active first and at most 20", async () => {
    const got = await (await rig())({ type: 'search', id: 1, text: 'perp', limit: 10 });
    sameShape('search', got.real, got.fake);
    for (const { perps } of [got.real, got.fake] as Of<'search-result'>[]) {
      const active = perps.map((p) => p.status === 'active');
      expect(perps.length > 1 && perps.length <= MAX_PERP_HITS && active.includes(false), 'active and inactive perps, at most 20').toBe(true);
      expect(active).toEqual([...active].sort((a, b) => Number(b) - Number(a)));
    }
  });
  it("perp-list (the fresh start's): the same shape, and on both sides every perp, active first, then by ticker", async () => {
    const got = await (await rig())({ type: 'perp-list', id: 1 });
    sameShape('perp-list', got.real, got.fake);
    for (const { perps } of [got.real, got.fake] as Of<'perp-list-result'>[]) {
      expect(perps.length > 1 && perps[0]!.status === 'active' && perps.some((p) => p.status !== 'active'), 'active and inactive perps, an active one first').toBe(true);
      const key = (p: { status: string; ticker: string }) => `${p.status === 'active' ? 0 : 1}${p.ticker}`;
      expect(perps.map(key)).toEqual(perps.map(key).sort());
    }
  });
  it('an unknown ticker gets the same phrase from both, for each read', async () => {
    const both = await rig();
    for (const [i, m] of [{ type: 'perp-market' }, { type: 'perp-book' }, { type: 'perp-candles', periodMinutes: 60, fromTs: T0 - 3600, toTs: T0 }].entries()) {
      const got = await both({ ...m, ticker: '', id: i + 1 }, ['KXNOPERP', 'KXNOPERP']);
      expect(got.real).toMatchObject({ id: i + 1, error: PERP_NOT_FOUND });
      expect(got.fake).toEqual(got.real);
    }
  });
});
