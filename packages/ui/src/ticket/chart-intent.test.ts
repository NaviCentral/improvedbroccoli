import { describe, expect, it, vi } from 'vitest';
import type { AccountOrder } from '@improvedbroccoli/protocol';
import type { OwnerLine } from '../chart/owner-lines';
import {
  cellIntent,
  CENT_GRID,
  chartIntent,
  dispatchChartIntent,
  snapPrice,
  type ChartAction,
  type ChartContext,
  type ChartIntent,
  type ChartOrderDeps,
  type ChartRefusal,
} from './chart-intent';

const T = 'KXCHART-26NOV28-A';
const OTHER = 'KXCHART-26NOV28-B';

/** A YES book of 45/50, unarmed, the ticket at 1 contract, no lines, orders or position. */
const ctx = (over: Partial<ChartContext> = {}): ChartContext => ({
  ticker: T,
  view: 'yes',
  yesBid: 4500,
  yesAsk: 5000,
  grid: CENT_GRID,
  armed: false,
  count: 100,
  postOnly: false,
  lines: [],
  orders: [],
  ownerStale: false,
  position: null,
  ...over,
});
const armed = (over: Partial<ChartContext> = {}): ChartContext => ctx({ armed: true, ...over });

const click = (price: number, detail = 1): ChartAction => ({ kind: 'click', price, detail });
const fill = (side: 'yes' | 'no', price: number, ticker = T): ChartIntent => ({ kind: 'fill', fill: { ticker, side, price } });
const refusedFor = (i: ChartIntent): ChartRefusal | null => (i.kind === 'refused' ? i.reason : null);

const ownLine = (key: string, price: number, tone: 'bid' | 'ask', orderKeys: string[]): OwnerLine => ({
  key,
  price,
  tone,
  elsewhere: false,
  title: `${tone === 'bid' ? 'Bid' : 'Ask'} 1`,
  text: `${tone === 'bid' ? 'Bid' : 'Ask'} 1 at ${price}%`,
  orderKeys,
});
const elsewhereLine: OwnerLine = { key: 'bid|elsewhere|3000', price: 30, tone: 'bid', elsewhere: true, title: 'Bid 1 · elsewhere', text: 'Bid 1 · elsewhere at 30%', orderKeys: [] };
const positionLine: OwnerLine = { key: 'position', price: 40, tone: 'position', elsewhere: false, title: 'Position 1 YES @ 40¢', text: 'Position 1 YES @ 40¢ at 40%', orderKeys: [] };
const order = (orderKey: string, action: 'buy' | 'sell', price: number, count: number, ticker = T): AccountOrder => ({
  orderKey,
  side: 'yes',
  action,
  price,
  count,
  state: 'resting',
  ticker,
});

// improvedbroccoli's YES bid at 40¢ for 2 and its YES ask (a YES sell) at 60¢ for 3, as the YES view draws them.
const BID = ownLine('bid|own|4000', 40, 'bid', ['k-bid']);
const ASK = ownLine('ask|own|6000', 60, 'ask', ['k-ask']);
const ORDERS = [order('k-bid', 'buy', 4000, 200), order('k-ask', 'sell', 6000, 300)];
const withOrders = (over: Partial<ChartContext> = {}): ChartContext => armed({ lines: [BID, ASK, elsewhereLine, positionLine], orders: ORDERS, ...over });
const drag = (lineKey: string, to: number): ChartAction => ({ kind: 'drag', lineKey, to });
const amend = (orderKey: string, price: number, count: number): ChartIntent => ({ kind: 'amend', ticker: T, orderKey, price, count });

describe('a click in the YES view (book 45/50)', () => {
  it('below the bid buys YES at the price clicked', () => {
    expect(chartIntent(click(40), ctx())).toEqual(fill('yes', 4000));
  });

  it('at the bid buys YES at the bid', () => {
    expect(chartIntent(click(45), ctx())).toEqual(fill('yes', 4500));
  });

  it('at the ask buys NO at 100% less the ask', () => {
    expect(chartIntent(click(50), ctx())).toEqual(fill('no', 5000));
  });

  it('above the ask buys NO at 100% less the price clicked (an offer on YES)', () => {
    expect(chartIntent(click(55), ctx())).toEqual(fill('no', 4500));
  });

  it('strictly inside the spread is refused', () => {
    expect(chartIntent(click(47), ctx())).toEqual({ kind: 'refused', reason: 'inside-spread', text: 'Inside the spread: click below the bid or above the ask.' });
  });

  it('a 1¢ spread has no whole-cent price inside it (a point between the two is still inside)', () => {
    const book = ctx({ yesBid: 4500, yesAsk: 4600 });
    expect(chartIntent(click(45), book)).toEqual(fill('yes', 4500));
    expect(chartIntent(click(46), book)).toEqual(fill('no', 5400));
    expect(refusedFor(chartIntent(click(45.5), book))).toBe('inside-spread');
  });

  it("a bid's YES price rounds down to the cent, away from the market", () => {
    expect(chartIntent(click(40.6), ctx())).toEqual(fill('yes', 4000));
    expect(chartIntent(click(44.99), ctx())).toEqual(fill('yes', 4400));
  });

  it("an offer's YES price rounds up to the cent, away from the market (55.2 is YES 56, buy NO at 44)", () => {
    expect(chartIntent(click(55.2), ctx())).toEqual(fill('no', 4400));
    expect(chartIntent(click(50.01), ctx())).toEqual(fill('no', 4900));
  });

  it('a click that would round below 1¢ or above 99¢ is at the edge', () => {
    expect(refusedFor(chartIntent(click(0.4), ctx()))).toBe('at-edge');
    expect(refusedFor(chartIntent(click(99.6), ctx()))).toBe('at-edge');
    expect(refusedFor(chartIntent(click(0), ctx()))).toBe('at-edge');
    expect(refusedFor(chartIntent(click(100), ctx()))).toBe('at-edge');
  });

  it('1¢ and 99¢ themselves are prices', () => {
    expect(chartIntent(click(1), ctx())).toEqual(fill('yes', 100));
    expect(chartIntent(click(99), ctx())).toEqual(fill('no', 100));
  });
});

describe('a click in the NO view (the same YES book: NO 50/55)', () => {
  const no = (over: Partial<ChartContext> = {}) => ctx({ view: 'no', ...over });

  it('below the NO bid buys NO at the price clicked', () => {
    expect(chartIntent(click(40), no())).toEqual(fill('no', 4000));
  });

  it('above the NO ask buys YES at 100% less the price clicked', () => {
    expect(chartIntent(click(60), no())).toEqual(fill('yes', 4000));
  });

  it('inside the NO spread is refused', () => {
    expect(refusedFor(chartIntent(click(52), no()))).toBe('inside-spread');
  });

  it('rounds away from the market in its own terms (a NO bid down, a NO offer up)', () => {
    expect(chartIntent(click(40.6), no())).toEqual(fill('no', 4000));
    expect(chartIntent(click(59.4), no())).toEqual(fill('yes', 4000));
  });
});

describe("a click's other rules", () => {
  it('needs both sides of the book', () => {
    expect(refusedFor(chartIntent(click(40), ctx({ yesBid: null })))).toBe('no-book');
    expect(refusedFor(chartIntent(click(55), ctx({ yesAsk: null })))).toBe('no-book');
  });

  it('refuses a locked, crossed or unreadable book as no book', () => {
    expect(refusedFor(chartIntent(click(40), ctx({ yesBid: 5000, yesAsk: 5000 })))).toBe('no-book');
    expect(refusedFor(chartIntent(click(40), ctx({ yesBid: 5000, yesAsk: 4500 })))).toBe('no-book');
    expect(refusedFor(chartIntent(click(40), ctx({ yesBid: 4500.5 })))).toBe('no-book');
    expect(refusedFor(chartIntent(click(40), ctx({ yesAsk: 10_000 })))).toBe('no-book');
  });

  it('needs a market', () => {
    expect(refusedFor(chartIntent(click(40), ctx({ ticker: null })))).toBe('no-market');
    expect(refusedFor(chartIntent(click(40), ctx({ ticker: '' })))).toBe('no-market');
  });

  it('refuses a price that is not a finite number from 0 to 100', () => {
    for (const p of [Number.NaN, -1, 101, Number.POSITIVE_INFINITY]) expect(refusedFor(chartIntent(click(p), ctx()))).toBe('bad-price');
  });

  it('refuses a view that is neither YES nor NO', () => {
    expect(refusedFor(chartIntent(click(40), ctx({ view: 'maybe' as 'yes' })))).toBe('bad-price');
  });

  it('refuses with no grid, or a price off every band', () => {
    expect(refusedFor(chartIntent(click(40), ctx({ grid: null })))).toBe('off-grid');
    const narrow = [{ start: 2000, end: 4000, step: 100 }];
    expect(refusedFor(chartIntent(click(42), ctx({ grid: narrow })))).toBe('off-grid');
    expect(refusedFor(chartIntent(click(60), ctx({ grid: narrow })))).toBe('off-grid');
  });

  it('armed, refuses a count that is not an order count', () => {
    for (const count of [null, 0, 150, 1_000_100, Number.NaN]) expect(refusedFor(chartIntent(click(40), armed({ count })))).toBe('bad-count');
  });

  it('unarmed, still fills the ticket with a bad count (the ticket keeps its own)', () => {
    expect(chartIntent(click(40), ctx({ count: null }))).toEqual(fill('yes', 4000));
  });

  it("ignores a double click's second click", () => {
    expect(chartIntent(click(40, 2), armed())).toEqual({ kind: 'ignored' });
    expect(chartIntent(click(40, 3), armed())).toEqual({ kind: 'ignored' });
    expect(chartIntent(click(40, 0), ctx()).kind).toBe('fill');
  });

  it('every fill and place buys, never crosses the book it was read against, and is never more aggressive than the point clicked', () => {
    const books: [number, number][] = [[4500, 5000], [4500, 4600], [1, 9999], [100, 9900], [3000, 3100], [9800, 9900], [150, 250]];
    let orders = 0;
    for (const [yesBid, yesAsk] of books)
      for (const view of ['yes', 'no'] as const)
        for (const isArmed of [false, true])
          for (let i = 0; i <= 1000; i++)
            for (const p of [i / 10, Math.min(100, i / 10 + 0.037)]) {
              const got = chartIntent(click(p), ctx({ view, yesBid, yesAsk, armed: isArmed, count: 200 }));
              if (got.kind !== 'fill' && got.kind !== 'place') {
                expect(got.kind).toBe('refused');
                continue;
              }
              orders++;
              const side = got.kind === 'fill' ? got.fill.side : got.intent.side;
              const price = got.kind === 'fill' ? got.fill.price : got.intent.price;
              if (got.kind === 'place') expect(got.intent.action).toBe('buy');
              expect(got.kind).toBe(isArmed ? 'place' : 'fill');
              expect(price % 100).toBe(0);
              expect(price).toBeGreaterThanOrEqual(100);
              expect(price).toBeLessThanOrEqual(9900);
              const yesClicked = (view === 'yes' ? p : 100 - p) * 100;
              if (side === 'yes') {
                expect(price).toBeLessThanOrEqual(yesBid);
                expect(price).toBeLessThan(yesAsk);
                expect(price).toBeLessThanOrEqual(yesClicked + 1e-6);
              } else {
                expect(price).toBeLessThanOrEqual(10_000 - yesAsk);
                expect(price).toBeLessThan(10_000 - yesBid);
                expect(price).toBeLessThanOrEqual(10_000 - yesClicked + 1e-6);
              }
            }
    expect(orders).toBeGreaterThan(10_000);
  });

  it("armed, places with the ticket's count and post-only toggle", () => {
    expect(chartIntent(click(40), armed({ count: 300, postOnly: true }))).toEqual({
      kind: 'place',
      intent: { ticker: T, side: 'yes', action: 'buy', price: 4000, count: 300 },
      postOnly: true,
    });
    expect(chartIntent(click(55), armed({ count: 500, postOnly: false }))).toEqual({
      kind: 'place',
      intent: { ticker: T, side: 'no', action: 'buy', price: 4500, count: 500 },
      postOnly: false,
    });
  });
});

describe('snapPrice', () => {
  it('rounds down or up to the step of the band that holds the price', () => {
    expect(snapPrice(40.6, 'down', CENT_GRID)).toBe(4000);
    expect(snapPrice(40.6, 'up', CENT_GRID)).toBe(4100);
    expect(snapPrice(100 - 55, 'down', CENT_GRID)).toBe(4500);
    expect(snapPrice(100 - 55, 'up', CENT_GRID)).toBe(4500);
  });

  it('uses the first band that holds the price, on a grid of several', () => {
    const tapered = [
      { start: 10, end: 1000, step: 10 },
      { start: 1000, end: 9000, step: 100 },
      { start: 9000, end: 9990, step: 10 },
    ];
    expect(snapPrice(5.55, 'down', tapered)).toBe(550);
    expect(snapPrice(5.55, 'up', tapered)).toBe(560);
    expect(snapPrice(42.5, 'up', tapered)).toBe(4300);
    expect(snapPrice(95.55, 'down', tapered)).toBe(9550);
  });

  it('is null with no grid, for a price that is not a number, or off every band', () => {
    expect(snapPrice(40, 'down', null)).toBeNull();
    expect(snapPrice(Number.NaN, 'down', CENT_GRID)).toBeNull();
    expect(snapPrice(0.5, 'down', CENT_GRID)).toBeNull();
    expect(snapPrice(99.5, 'up', CENT_GRID)).toBeNull();
    expect(snapPrice(40, 'down', [{ start: 100, end: 9900, step: 0 }])).toBeNull();
  });
});

describe('a drag (book 45/50; an own YES bid at 40¢ for 2, an own YES ask at 60¢ for 3)', () => {
  it('moves a bid to the new YES price with the count that rests', () => {
    expect(chartIntent(drag(BID.key, 42), withOrders())).toEqual(amend('k-bid', 4200, 200));
  });

  it("rounds a bid's new price down, away from the market", () => {
    expect(chartIntent(drag(BID.key, 42.7), withOrders())).toEqual(amend('k-bid', 4200, 200));
  });

  it('moves an ask (a YES sell) to the new YES price', () => {
    expect(chartIntent(drag(ASK.key, 62), withOrders())).toEqual(amend('k-ask', 6200, 300));
  });

  it("rounds an ask's new price up, away from the market", () => {
    expect(chartIntent(drag(ASK.key, 61.2), withOrders())).toEqual(amend('k-ask', 6200, 300));
  });

  it('in the NO view, mirrors the release price into YES terms', () => {
    // The NO view draws the YES bid at 60% and the YES ask at 40%.
    const bidNo = ownLine('ask|own|6000', 60, 'ask', ['k-bid']);
    const askNo = ownLine('bid|own|4000', 40, 'bid', ['k-ask']);
    const no = withOrders({ view: 'no', lines: [bidNo, askNo] });
    expect(chartIntent(drag(bidNo.key, 58), no)).toEqual(amend('k-bid', 4200, 200));
    expect(chartIntent(drag(bidNo.key, 57.3), no)).toEqual(amend('k-bid', 4200, 200));
    expect(chartIntent(drag(askNo.key, 38), no)).toEqual(amend('k-ask', 6200, 300));
  });

  it("ignores a drag back to the order's own price", () => {
    expect(chartIntent(drag(BID.key, 40), withOrders())).toEqual({ kind: 'ignored' });
    expect(chartIntent(drag(BID.key, 40.5), withOrders())).toEqual({ kind: 'ignored' });
    expect(chartIntent(drag(ASK.key, 59.5), withOrders())).toEqual({ kind: 'ignored' });
  });

  it('ignores a drag released where the order rests even off the grid (no rounding of an order left in place)', () => {
    const offGrid = withOrders({ lines: [ownLine('bid|own|4050', 40.5, 'bid', ['k-half'])], orders: [order('k-half', 'buy', 4050, 100)] });
    expect(chartIntent(drag('bid|own|4050', 40.5), offGrid)).toEqual({ kind: 'ignored' });
  });

  it('refuses a bid moved to the best ask or above, and an ask to the best bid or below', () => {
    expect(refusedFor(chartIntent(drag(BID.key, 50), withOrders()))).toBe('crosses');
    expect(refusedFor(chartIntent(drag(BID.key, 55), withOrders()))).toBe('crosses');
    expect(refusedFor(chartIntent(drag(ASK.key, 45), withOrders()))).toBe('crosses');
    expect(refusedFor(chartIntent(drag(ASK.key, 44), withOrders()))).toBe('crosses');
  });

  it('allows a move into the spread (it still rests)', () => {
    expect(chartIntent(drag(BID.key, 49), withOrders())).toEqual(amend('k-bid', 4900, 200));
    expect(chartIntent(drag(ASK.key, 46), withOrders())).toEqual(amend('k-ask', 4600, 300));
  });

  it('refuses a line that merges several orders', () => {
    const merged = ownLine('bid|own|4000', 40, 'bid', ['k1', 'k2']);
    expect(refusedFor(chartIntent(drag(merged.key, 42), withOrders({ lines: [merged] })))).toBe('many-orders');
  });

  it('refuses a line of orders placed elsewhere, the position, and a line with no key', () => {
    expect(refusedFor(chartIntent(drag(elsewhereLine.key, 32), withOrders()))).toBe('not-own');
    expect(refusedFor(chartIntent(drag(positionLine.key, 42), withOrders()))).toBe('not-own');
    const keyless = ownLine('bid|own|3500', 35, 'bid', []);
    expect(refusedFor(chartIntent(drag(keyless.key, 36), withOrders({ lines: [keyless] })))).toBe('not-own');
    const badKey = ownLine('bid|own|3500', 35, 'bid', ['']);
    expect(refusedFor(chartIntent(drag(badKey.key, 36), withOrders({ lines: [badKey] })))).toBe('not-own');
  });

  it("refuses an order that isn't open: a key not in the orders, a line not on the chart, another market's order", () => {
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ orders: [ORDERS[1]!] })))).toBe('no-order');
    expect(refusedFor(chartIntent(drag('bid|own|1234', 42), withOrders()))).toBe('no-order');
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ orders: [order('k-bid', 'buy', 4000, 200, OTHER)] })))).toBe('no-order');
  });

  it('refuses an order that is not in YES terms or has nothing resting', () => {
    const noSide: AccountOrder = { ...ORDERS[0]!, side: 'no' };
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ orders: [noSide] })))).toBe('no-order');
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ orders: [order('k-bid', 'buy', 4000, 0)] })))).toBe('no-order');
  });

  it('refuses while the account view is stale or unreadable', () => {
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ ownerStale: true })))).toBe('account-stale');
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ orders: null })))).toBe('account-stale');
  });

  it('works only while armed', () => {
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ armed: false })))).toBe('not-armed');
  });

  it('refuses a move below 1¢ or above 99¢', () => {
    expect(refusedFor(chartIntent(drag(BID.key, 0.5), withOrders()))).toBe('at-edge');
    expect(refusedFor(chartIntent(drag(ASK.key, 99.5), withOrders()))).toBe('at-edge');
  });

  it('refuses with no grid', () => {
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ grid: null })))).toBe('off-grid');
  });

  it('refuses with a side of the book missing', () => {
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ yesAsk: null })))).toBe('no-book');
    expect(refusedFor(chartIntent(drag(ASK.key, 62), withOrders({ yesBid: null })))).toBe('no-book');
  });

  it('refuses a release point that is not a price, and no market', () => {
    expect(refusedFor(chartIntent(drag(BID.key, Number.NaN), withOrders()))).toBe('bad-price');
    expect(refusedFor(chartIntent(drag(BID.key, 42), withOrders({ ticker: null })))).toBe('no-market');
  });
});

describe('a cancel and a close', () => {
  it("a line's cross cancels every order on it, armed or not", () => {
    const merged = ownLine('bid|own|4000', 40, 'bid', ['k1', 'k2']);
    const want = { kind: 'cancel', ticker: T, orderKeys: ['k1', 'k2'] };
    expect(chartIntent({ kind: 'cancel', lineKey: merged.key }, ctx({ lines: [merged] }))).toEqual(want);
    expect(chartIntent({ kind: 'cancel', lineKey: merged.key }, armed({ lines: [merged] }))).toEqual(want);
  });

  it('refuses to cancel a line placed elsewhere or the position', () => {
    expect(refusedFor(chartIntent({ kind: 'cancel', lineKey: elsewhereLine.key }, withOrders()))).toBe('not-own');
    expect(refusedFor(chartIntent({ kind: 'cancel', lineKey: positionLine.key }, withOrders()))).toBe('not-own');
  });

  it('refuses to cancel a line that is not on the chart, or with no market', () => {
    expect(refusedFor(chartIntent({ kind: 'cancel', lineKey: 'bid|own|1234' }, withOrders()))).toBe('no-order');
    expect(refusedFor(chartIntent({ kind: 'cancel', lineKey: BID.key }, withOrders({ ticker: null })))).toBe('no-market');
  });

  it('a close needs One-click armed and a position', () => {
    expect(chartIntent({ kind: 'close' }, armed({ position: 200 }))).toEqual({ kind: 'close', ticker: T });
    expect(chartIntent({ kind: 'close' }, armed({ position: -300 }))).toEqual({ kind: 'close', ticker: T });
    expect(refusedFor(chartIntent({ kind: 'close' }, ctx({ position: 200 })))).toBe('not-armed');
    expect(refusedFor(chartIntent({ kind: 'close' }, armed({ position: 0 })))).toBe('no-position');
    expect(refusedFor(chartIntent({ kind: 'close' }, armed({ position: null })))).toBe('no-position');
    expect(refusedFor(chartIntent({ kind: 'close' }, armed({ ticker: null, position: 200 })))).toBe('no-market');
  });

  it('an action this module does not know sends nothing', () => {
    expect(chartIntent({ kind: 'sell' } as unknown as ChartAction, armed())).toEqual({ kind: 'ignored' });
  });
});

describe('a press where handles overlap (fluffyfiesta\'s decision 29 point 2)', () => {
  const want = { kind: 'refused', reason: 'overlap', text: 'Two handles overlap here: zoom in or use the ticket.' };

  it('is refused with its note, armed or not, whatever the context holds', () => {
    expect(chartIntent({ kind: 'overlap' }, ctx())).toEqual(want);
    expect(chartIntent({ kind: 'overlap' }, armed())).toEqual(want);
    // A position and own orders on the chart, armed: still neither the Close nor a cancel.
    expect(chartIntent({ kind: 'overlap' }, withOrders({ position: 200 }))).toEqual(want);
    expect(chartIntent({ kind: 'overlap' }, withOrders({ armed: false, position: 200 }))).toEqual(want);
    expect(chartIntent({ kind: 'overlap' }, ctx({ ticker: null }))).toEqual(want);
  });

  it('is dispatched to note only', () => {
    for (const c of [ctx(), withOrders({ position: 200 })]) {
      const deps = { fill: vi.fn(), place: vi.fn(), amend: vi.fn(), cancel: vi.fn(), close: vi.fn(), note: vi.fn() } satisfies ChartOrderDeps;
      dispatchChartIntent(chartIntent({ kind: 'overlap' }, c), deps);
      for (const [k, f] of Object.entries(deps)) expect(f.mock.calls.length > 0, k).toBe(k === 'note');
      expect(deps.note.mock.calls).toEqual([['Two handles overlap here: zoom in or use the ticket.']]);
    }
  });
});

describe('the refusal notes', () => {
  it('every refusal has a plain sentence with no ticker, key or price in it', () => {
    const cases: [ChartAction, ChartContext][] = [
      [click(40), ctx({ ticker: null })],
      [click(40), ctx({ yesBid: null })],
      [click(47), ctx()],
      [click(40), ctx({ grid: null })],
      [click(0.4), ctx()],
      [click(-1), ctx()],
      [click(40), armed({ count: null })],
      [drag(BID.key, 42), withOrders({ armed: false })],
      [drag(elsewhereLine.key, 32), withOrders()],
      [drag(BID.key, 42), withOrders({ lines: [ownLine(BID.key, 40, 'bid', ['k1', 'k2'])] })],
      [drag(BID.key, 42), withOrders({ orders: [] })],
      [drag(BID.key, 42), withOrders({ ownerStale: true })],
      [drag(BID.key, 55), withOrders()],
      [{ kind: 'close' }, armed({ position: 0 })],
      [{ kind: 'overlap' }, armed()],
    ];
    const seen = new Set<ChartRefusal>();
    for (const [a, c] of cases) {
      const got = chartIntent(a, c);
      if (got.kind !== 'refused') throw new Error(`expected a refusal, got ${got.kind}`);
      seen.add(got.reason);
      expect(got.text).toMatch(/^[A-Z].*\.$/);
      expect(got.text).not.toMatch(/\d/);
      expect(got.text).not.toContain(T);
      expect(got.text).not.toContain('k-bid');
    }
    expect(seen.size).toBe(15);
  });
});

describe('dispatchChartIntent', () => {
  const spies = () => {
    const deps = { fill: vi.fn(), place: vi.fn(), amend: vi.fn(), cancel: vi.fn(), close: vi.fn(), note: vi.fn() } satisfies ChartOrderDeps;
    const calledOnly = (name: keyof ChartOrderDeps) => {
      for (const [k, f] of Object.entries(deps)) expect(f.mock.calls.length > 0, k).toBe(k === name);
    };
    return { deps, calledOnly };
  };

  it('a fill calls fill only', () => {
    const { deps, calledOnly } = spies();
    dispatchChartIntent(fill('yes', 4000), deps);
    calledOnly('fill');
    expect(deps.fill).toHaveBeenCalledWith({ ticker: T, side: 'yes', price: 4000 });
  });

  it('a place calls place only, with the post-only toggle', () => {
    const { deps, calledOnly } = spies();
    const intent = { ticker: T, side: 'no' as const, action: 'buy' as const, price: 4500, count: 200 };
    dispatchChartIntent({ kind: 'place', intent, postOnly: true }, deps);
    calledOnly('place');
    expect(deps.place).toHaveBeenCalledWith(intent, true);
  });

  it('an amend calls amend only', () => {
    const { deps, calledOnly } = spies();
    dispatchChartIntent(amend('k-bid', 4200, 200), deps);
    calledOnly('amend');
    expect(deps.amend).toHaveBeenCalledWith(T, 'k-bid', 4200, 200);
  });

  it('a cancel calls cancel only, once per key', () => {
    const { deps, calledOnly } = spies();
    dispatchChartIntent({ kind: 'cancel', ticker: T, orderKeys: ['k1', 'k2', 'k3'] }, deps);
    calledOnly('cancel');
    expect(deps.cancel.mock.calls).toEqual([[T, 'k1'], [T, 'k2'], [T, 'k3']]);
  });

  it('a close calls close only', () => {
    const { deps, calledOnly } = spies();
    dispatchChartIntent({ kind: 'close', ticker: T }, deps);
    calledOnly('close');
    expect(deps.close).toHaveBeenCalledWith(T);
  });

  it('a refusal calls note only, with its sentence', () => {
    const { deps, calledOnly } = spies();
    const refused = chartIntent(click(47), ctx());
    dispatchChartIntent(refused, deps);
    calledOnly('note');
    expect(deps.note).toHaveBeenCalledWith('Inside the spread: click below the bid or above the ask.');
  });

  it('an ignored action calls nothing', () => {
    const { deps } = spies();
    dispatchChartIntent({ kind: 'ignored' }, deps);
    for (const f of Object.values(deps)) expect(f).not.toHaveBeenCalled();
  });
});

describe('a price cell clicked in the ladder or the grid (cellIntent)', () => {
  const fill = { ticker: 'KXT-1', side: 'no' as const, price: 5500 };
  it("unarmed, fills the ticket with the cell's buy; armed, places that buy at the ticket's count with the toggle", () => {
    expect(cellIntent(fill, 1, { armed: false, count: null, postOnly: false })).toEqual({ kind: 'fill', fill });
    expect(cellIntent(fill, 1, { armed: true, count: 200, postOnly: true })).toEqual({
      kind: 'place',
      intent: { ticker: 'KXT-1', side: 'no', action: 'buy', price: 5500, count: 200 },
      postOnly: true,
    });
  });
  it("ignores a double click's second click, refuses an armed click with no count, and a cell that is not an order's price", () => {
    expect(cellIntent(fill, 2, { armed: true, count: 100, postOnly: false })).toEqual({ kind: 'ignored' });
    for (const count of [null, 0, 150]) expect(cellIntent(fill, 1, { armed: true, count, postOnly: false })).toMatchObject({ kind: 'refused', reason: 'bad-count' });
    for (const bad of [{ ...fill, price: 0 }, { ...fill, price: 10_000 }, { ...fill, ticker: '' }, { ...fill, side: 'maybe' }]) {
      expect(cellIntent(bad as never, 1, { armed: true, count: 100, postOnly: false })).toMatchObject({ kind: 'refused', reason: 'bad-price' });
    }
  });
});
