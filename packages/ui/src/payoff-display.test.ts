import type { PayoffFigures, PayoffLeg, PayoffView } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { payoffDisplay, wireLegs, type DraftLeg } from './payoff-model';
import { leg } from './test-support/model-fixtures';

// Builders. Prices in $0.0001 units, sizes in 0.01-contract units, money in $0.000001 units.

type Order = PayoffFigures['orders'][number];
const order = (ticker: string, side: 'yes' | 'no', typedPrice: number | null, over: Partial<Order> = {}): Order => ({
  ticker,
  side,
  quantity: 100,
  typedPrice,
  price: 400_000,
  feeBound: 10_000,
  cost: 410_000,
  ...over,
});

const figures = (orders: Order[] = []): PayoffFigures => ({
  outcomes: [],
  orders,
  cost: 410_000,
  closeNow: { kind: 'value', value: { proceeds: 0, feeBound: 0, value: 0, pnl: -150_000 } },
  maxProfit: 1_230_000,
  maxLoss: -410_000,
  breakevens: [],
  market: { kind: 'value', value: { pProfit: 0.62, expected: 1_230_000, total: 1, source: 'fair', method: 'power', adjusted: false } },
  mine: { kind: 'value', value: { pProfit: 0.4, expected: -500_000, total: 1, sumTenths: 1000 } },
  interest: null,
});

const MARKETS = ['A', 'B', 'C'].map((t) => ({ ticker: t, label: `Market ${t}` }));

const view = (over: Partial<PayoffView> = {}): PayoffView => ({
  eventTicker: 'EV',
  kind: 'bracket',
  legs: [],
  markets: MARKETS,
  figures: { kind: 'value', value: figures() },
  presets: null,
  refusedLeg: null,
  holdsAny: false,
  ownerState: 'ready',
  ...over,
});

const withheld = (reason: string, over: Partial<PayoffView> = {}): PayoffView => view({ figures: { kind: 'withheld', reason }, ...over });

/** A current view for a draft: its legs are what the draft sends. */
const currentFor = (draft: DraftLeg[], over: Partial<PayoffView> = {}): { v: PayoffView; now: PayoffLeg[] } => {
  const now = wireLegs(draft).legs;
  return { v: view({ legs: now, ...over }), now };
};

describe('payoffDisplay: figures for older legs', () => {
  it('dims the old figures and says nothing on the rows when a size changed', () => {
    const before = [leg('a', 'A'), leg('b', 'B', { priceText: '41.5' })];
    const sent = wireLegs(before).legs;
    const v = view({ legs: sent, figures: { kind: 'value', value: figures([order('A', 'yes', null), order('B', 'yes', 4150)]) } });
    const after = [leg('a', 'A', { quantity: 500 }), before[1]!];
    const d = payoffDisplay(v, after, wireLegs(after).legs);
    expect(d.updating).toBe(true);
    expect(d.message).toBeNull();
    expect(d.summary).not.toBeNull();
    expect(d.outcomes).toEqual([]);
    for (const r of d.legs) expect(r).toMatchObject({ cost: null, combined: false, livePrice: null, refused: null });
  });

  it('is updating when a leg was removed, and not when the legs match', () => {
    const before = [leg('a', 'A'), leg('b', 'B')];
    const sent = wireLegs(before).legs;
    const v = view({ legs: sent, figures: { kind: 'value', value: figures([order('A', 'yes', null), order('B', 'yes', null)]) } });
    const removed = [before[0]!];
    const stale = payoffDisplay(v, removed, wireLegs(removed).legs);
    expect(stale.updating).toBe(true);
    expect(stale.summary).not.toBeNull();
    expect(stale.legs.map((r) => r.cost)).toEqual([null]);
    const same = payoffDisplay(v, before, sent);
    expect(same.updating).toBe(false);
    expect(same.legs.map((r) => r.cost)).toEqual(['$0.41', '$0.41']);
  });

  it('is updating when only the typed price, only the side, or only the ticker changed', () => {
    const before = [leg('a', 'A', { priceText: '41' })];
    const v = view({ legs: wireLegs(before).legs, figures: { kind: 'value', value: figures([order('A', 'yes', 4100)]) } });
    expect(payoffDisplay(v, before, wireLegs(before).legs).updating).toBe(false);
    const changes: Partial<DraftLeg>[] = [{ priceText: '42' }, { side: 'no' }, { ticker: 'B' }];
    for (const change of changes) {
      const after = [{ ...before[0]!, ...change }];
      expect(payoffDisplay(v, after, wireLegs(after).legs).updating, JSON.stringify(change)).toBe(true);
    }
  });

  it('gives no cost and no combined mark on any row while updating with combined legs', () => {
    const before = [leg('a', 'A', { priceText: '41.5' }), leg('b', 'A', { priceText: '41.5' })];
    const { v } = currentFor(before, { figures: { kind: 'value', value: figures([order('A', 'yes', 4150, { quantity: 200, cost: 830_000 })]) } });
    const after = [before[0]!, { ...before[1]!, quantity: 300 }];
    const d = payoffDisplay(v, after, wireLegs(after).legs);
    expect(d.updating).toBe(true);
    for (const r of d.legs) expect(r).toMatchObject({ cost: null, combined: false });
  });

  it('hides the message and the refusal while a withheld view is old', () => {
    const draft = [leg('a', 'A')];
    const sent = wireLegs(draft).legs;
    const v = withheld('price-unusable', { legs: sent, refusedLeg: 0 });
    const edited = [leg('a', 'A', { quantity: 200 })];
    const d = payoffDisplay(v, edited, wireLegs(edited).legs);
    expect(d.updating).toBe(true);
    expect(d.message).toBeNull();
    expect(d.legs[0]!.refused).toBeNull();
  });

  it('shows the message even when the legs differ, for event-not-found and for an unsupported event', () => {
    const draft = [leg('a', 'A')];
    const now = wireLegs(draft).legs;
    const gone = payoffDisplay(withheld('event-not-found', { kind: null, markets: [], legs: [] }), draft, now);
    expect(gone.updating).toBe(false);
    expect(gone.message).toMatch(/isn't found/);
    const goneWithKind = payoffDisplay(withheld('event-not-found', { legs: [] }), draft, now);
    expect(goneWithKind.updating).toBe(false);
    expect(goneWithKind.message).toMatch(/isn't found/);
    const unsupported = payoffDisplay(withheld('no-numeric-bounds', { kind: null, legs: [] }), draft, now);
    expect(unsupported.updating).toBe(false);
    expect(unsupported.message).toMatch(/^Not supported:/);
    const passing = payoffDisplay(withheld('session-changed', { kind: null, legs: [] }), draft, now);
    expect(passing.updating).toBe(false);
    expect(passing.message).toMatch(/^No figures right now:/);
  });

  it('says nothing and is not updating before any view, but keeps its rows and what is left out', () => {
    const draft = [leg('a', 'A'), leg('b', 'B', { priceText: 'x' })];
    const d = payoffDisplay(null, draft, wireLegs(draft).legs);
    expect(d).toMatchObject({ message: null, updating: false, summary: null });
    expect(d.legs).toHaveLength(2);
    expect(d.leftOut).toContain('1 leg is left out');
  });
});

describe('payoffDisplay: an event the preview does not cover', () => {
  it('says "Not supported" for a lasting reason, with no legs and with legs', () => {
    for (const reason of ['no-numeric-bounds', 'not-mutually-exclusive']) {
      const empty = payoffDisplay(withheld(reason, { kind: null }), [], []);
      expect(empty.message, reason).toMatch(/^Not supported:/);
      expect(empty.notSupported, reason).toBe(true);
      const draft = [leg('a', 'A')];
      const { legs: now } = wireLegs(draft);
      const withLegs = payoffDisplay(withheld(reason, { kind: null, legs: now }), draft, now);
      expect(withLegs.message, reason).toMatch(/^Not supported:/);
      expect(withLegs.notSupported, reason).toBe(true);
    }
  });

  it("says the full sentence for an event Kalshi doesn't mark as exclusive", () => {
    expect(payoffDisplay(withheld('not-mutually-exclusive', { kind: null }), [], []).message).toBe("Not supported: Kalshi doesn't mark the event's outcomes as exclusive.");
  });

  it('says "No figures right now" for a passing reason, and does not hide the add row', () => {
    for (const reason of ['session-changed', 'no-fresh-event-read']) {
      const d = payoffDisplay(withheld(reason, { kind: null }), [], []);
      expect(d.message, reason).toMatch(/^No figures right now:/);
      expect(d.notSupported, reason).toBe(false);
      const draft = [leg('a', 'A')];
      const { legs: now } = wireLegs(draft);
      const withLegs = payoffDisplay(withheld(reason, { kind: null, legs: now }), draft, now);
      expect(withLegs.message, reason).toMatch(/^No figures right now:/);
      expect(withLegs.notSupported, reason).toBe(false);
    }
  });

  it('is never "not supported" for a supported event', () => {
    expect(payoffDisplay(withheld('no-legs'), [], []).notSupported).toBe(false);
    expect(payoffDisplay(view(), [], []).notSupported).toBe(false);
  });

  it('says the proof no longer covers the markets for not-proven on a known kind', () => {
    const d = payoffDisplay(withheld('not-proven'), [], []);
    expect(d.message).toMatch(/proof no longer covers/);
    expect(d.message).toMatch(/^No figures right now:/);
    expect(d.notSupported).toBe(false);
  });
});

describe('payoffDisplay: combined legs', () => {
  it('puts the cost on the first leg of an order and marks the later one combined', () => {
    const draft = [leg('a', 'A', { priceText: '41.5' }), leg('b', 'A', { priceText: '41.5' })];
    const { v, now } = currentFor(draft, { figures: { kind: 'value', value: figures([order('A', 'yes', 4150, { quantity: 200, cost: 830_000 })]) } });
    const d = payoffDisplay(v, draft, now);
    expect(d.legs[0]).toMatchObject({ cost: '$0.83', combined: false });
    expect(d.legs[1]).toMatchObject({ cost: null, combined: true });
  });

  it('gives a leg of the same ticker its own cost when only the side differs', () => {
    const draft = [leg('a', 'A'), leg('b', 'A', { side: 'no' })];
    const { v, now } = currentFor(draft, {
      figures: { kind: 'value', value: figures([order('A', 'yes', null, { cost: 410_000 }), order('A', 'no', null, { cost: 590_000 })]) },
    });
    const d = payoffDisplay(v, draft, now);
    expect(d.legs.map((r) => r.cost)).toEqual(['$0.41', '$0.59']);
    expect(d.legs.map((r) => r.combined)).toEqual([false, false]);
  });

  it('gives a leg of the same ticker its own cost when only the typed price differs', () => {
    const draft = [leg('a', 'A', { priceText: '41' }), leg('b', 'A', { priceText: '42' })];
    const { v, now } = currentFor(draft, {
      figures: { kind: 'value', value: figures([order('A', 'yes', 4100, { cost: 410_000 }), order('A', 'yes', 4200, { cost: 420_000 })]) },
    });
    const d = payoffDisplay(v, draft, now);
    expect(d.legs.map((r) => r.cost)).toEqual(['$0.41', '$0.42']);
    expect(d.legs.map((r) => r.combined)).toEqual([false, false]);
  });

  it('gives a live leg and a typed leg of the same ticker and side their own costs', () => {
    const draft = [leg('a', 'A'), leg('b', 'A', { priceText: '41' })];
    const { v, now } = currentFor(draft, { figures: { kind: 'value', value: figures([order('A', 'yes', null, { cost: 400_000 }), order('A', 'yes', 4100, { cost: 410_000 })]) } });
    const d = payoffDisplay(v, draft, now);
    expect(d.legs.map((r) => [r.cost, r.combined])).toEqual([
      ['$0.40', false],
      ['$0.41', false],
    ]);
  });
});

describe('payoffDisplay: a refused leg', () => {
  const refusal = (reason: string, draft: DraftLeg[], refusedLeg: number, over: Partial<PayoffView> = {}) => {
    const { v, now } = currentFor(draft, { figures: { kind: 'withheld', reason }, refusedLeg, ...over });
    return payoffDisplay(v, draft, now);
  };

  it('maps the refused leg to the right draft leg when an earlier draft leg is unreadable', () => {
    const draft = [leg('a', 'A', { quantity: 0 }), leg('b', 'B'), leg('c', 'C'), leg('d', 'A', { priceText: 'zz' }), leg('e', 'A', { priceText: '30' })];
    const sent = wireLegs(draft).legs;
    expect(sent.map((l) => l.ticker)).toEqual(['B', 'C', 'A']);
    const d = refusal('not-enough-size', draft, 1);
    expect(d.legs.map((r) => r.refused !== null)).toEqual([false, false, true, false, false]);
    const last = refusal('not-enough-size', draft, 2);
    expect(last.legs.map((r) => r.refused !== null)).toEqual([false, false, false, false, true]);
  });

  it('marks every leg of the refused order', () => {
    const draft = [leg('a', 'A'), leg('b', 'B'), leg('c', 'A')];
    const d = refusal('not-enough-size', draft, 0);
    expect(d.legs.map((r) => r.refused !== null)).toEqual([true, false, true]);
    expect(d.legs[0]!.refused).toBe(d.legs[2]!.refused);
  });

  it('points the top message at the marked leg and leaves the reason to the row', () => {
    const d = refusal('price-unusable', [leg('a', 'A')], 0);
    expect(d.message).toMatch(/marked leg/);
    expect(d.message).toMatch(/changed or removed/);
    expect(d.message).not.toMatch(/book|trading|price steps/i);
    expect(d.legs[0]!.refused).toMatch(/\S/);
    expect(d.updating).toBe(false);
  });

  it('words not-enough-size for the row', () => {
    expect(refusal('not-enough-size', [leg('a', 'A')], 0).legs[0]!.refused).toMatch(/not enough size in the book/i);
  });

  it('words input-invalid by the leg form', () => {
    const typed = refusal('input-invalid', [leg('a', 'A', { priceText: '41.5' })], 0);
    expect(typed.legs[0]!.refused).toMatch(/price steps/);
    const outside = refusal('input-invalid', [leg('a', 'Z', { priceText: '41.5' })], 0);
    expect(outside.legs[0]!.refused).toMatch(/isn't in the event/);
    const outsideLive = refusal('input-invalid', [leg('a', 'Z')], 0);
    expect(outsideLive.legs[0]!.refused).toMatch(/isn't in the event/);
    const live = refusal('input-invalid', [leg('a', 'A')], 0);
    expect(live.legs[0]!.refused).toMatch(/can't be priced as given/);
  });

  it('words price-unusable by the leg form', () => {
    const typed = refusal('price-unusable', [leg('a', 'A', { priceText: '41.5' })], 0);
    expect(typed.legs[0]!.refused).toMatch(/isn't trading|price steps/);
    expect(typed.legs[0]!.refused).toMatch(/isn't trading/);
    const live = refusal('price-unusable', [leg('a', 'A')], 0);
    expect(live.legs[0]!.refused).toMatch(/book can't be used/);
    expect(live.legs[0]!.refused).not.toBe(typed.legs[0]!.refused);
  });

  it('gives any other reason as a sentence ending in a full stop', () => {
    const d = refusal('some-new-reason', [leg('a', 'A')], 0);
    expect(d.legs[0]!.refused).toMatch(/^[A-Z].*ome-new-reason.*\.$/);
  });
});

describe('payoffDisplay: messages', () => {
  it('asks for a leg when the draft is empty', () => {
    expect(payoffDisplay(withheld('no-legs'), [], []).message).toMatch(/add a leg/i);
  });

  it('says to fix the marked leg when the draft has legs and none can be sent', () => {
    const one = [leg('a', 'A', { priceText: 'x' })];
    const d = payoffDisplay(withheld('no-legs'), one, wireLegs(one).legs);
    expect(d.message).toMatch(/fix the marked leg\./);
    expect(d.message).not.toMatch(/add a leg/i);
    const several = [leg('a', 'A', { priceText: 'x' }), leg('b', 'B', { quantity: 0 })];
    const many = payoffDisplay(withheld('no-legs'), several, wireLegs(several).legs);
    expect(many.message).toMatch(/fix the marked legs\./);
  });

  it('says the event is not found', () => {
    expect(payoffDisplay(withheld('event-not-found', { kind: null, markets: [] }), [], []).message).toMatch(/event isn't found/);
  });
});

describe('payoffDisplay: legs left out', () => {
  it('says "1 leg" for one, "N legs" for several, and nothing when none is left out', () => {
    const one = [leg('a', 'A'), leg('b', 'B', { priceText: 'x' })];
    const oneOut = payoffDisplay(view({ legs: wireLegs(one).legs }), one, wireLegs(one).legs).leftOut;
    expect(oneOut).toMatch(/^1 leg is left out/);
    const three = [leg('a', 'A'), leg('b', 'B', { priceText: 'x' }), leg('c', 'C', { quantity: 0 }), leg('d', 'C', { priceText: '0' })];
    const threeOut = payoffDisplay(view({ legs: wireLegs(three).legs }), three, wireLegs(three).legs).leftOut;
    expect(threeOut).toMatch(/^3 legs are left out/);
    const none = [leg('a', 'A'), leg('b', 'B')];
    expect(payoffDisplay(view({ legs: wireLegs(none).legs }), none, wireLegs(none).legs).leftOut).toBeNull();
  });

  it('counts legs past the 40-leg cap as left out', () => {
    const many = Array.from({ length: 42 }, (_, i) => leg(`k${i}`, `T${i}`));
    const now = wireLegs(many).legs;
    expect(payoffDisplay(view({ legs: now }), many, now).leftOut).toMatch(/^2 legs are left out/);
  });
});

describe('payoffDisplay: the probabilities of the owner not read', () => {
  it('says the market view uses the default method while the file is loading or failed, on a bracket event', () => {
    for (const ownerState of ['loading', 'failed'] as const) {
      expect(payoffDisplay(view({ ownerState }), [], []).ownerNote).toMatch(/default method/);
      expect(payoffDisplay(withheld('no-legs', { ownerState }), [], []).ownerNote).toMatch(/default method/);
    }
  });

  it('says nothing when the file is read, or the event is not a bracket event', () => {
    expect(payoffDisplay(view({ ownerState: 'ready' }), [], []).ownerNote).toBeNull();
    expect(payoffDisplay(view({ ownerState: 'loading', kind: 'threshold' }), [], []).ownerNote).toBeNull();
    expect(payoffDisplay(null, [], []).ownerNote).toBeNull();
  });

  it('words owner-not-read in the summary as not read yet, not as there being no probability', () => {
    const s = payoffDisplay(view({ figures: { kind: 'value', value: { ...figures(), mine: { kind: 'withheld', reason: 'owner-not-read' } } } }), [], []).summary!;
    expect(s.mine).toMatch(/haven't been read/);
    expect(s.mine).not.toMatch(/no probability/);
  });
});

describe('payoffDisplay: positions held', () => {
  it('gives the held note with figures and when the figures are withheld', () => {
    expect(payoffDisplay(view({ holdsAny: true }), [], []).held).toMatch(/hold a position in this event/);
    expect(payoffDisplay(withheld('no-legs', { holdsAny: true }), [], []).held).toMatch(/hold a position in this event/);
  });

  it('says it is not known when holdsAny is null and figures are shown', () => {
    expect(payoffDisplay(view({ holdsAny: null }), [], []).held).toMatch(/isn't known/);
  });

  it('says nothing when holdsAny is null and the figures are withheld, or when nothing is held', () => {
    expect(payoffDisplay(withheld('no-legs', { holdsAny: null }), [], []).held).toBeNull();
    expect(payoffDisplay(view({ holdsAny: false }), [], []).held).toBeNull();
  });
});

describe('payoffDisplay: a view whose legs do not match the draft', () => {
  it('gives a blank row, and does not throw, when now has more legs than the view', () => {
    const draft = [leg('a', 'A'), leg('b', 'B')];
    const now = wireLegs(draft).legs;
    // The view holds fewer legs than `now`, so it is not current and every row is blank.
    const short = view({ legs: [], figures: { kind: 'value', value: figures([order('A', 'yes', null)]) } });
    const d = payoffDisplay(short, draft, now);
    expect(d.legs).toHaveLength(2);
    for (const r of d.legs) expect(r).toMatchObject({ cost: null, combined: false, livePrice: null, refused: null });
  });

  it('gives a blank row for a leg whose index the view lacks, when now and the view claim to match', () => {
    const draft = [leg('a', 'A'), leg('b', 'B')];
    const now = wireLegs(draft).legs;
    // The caller's draft has a third sendable leg that `now` and the view don't hold: the row for it is blank.
    const v = view({ legs: [now[0]!, now[1]!], figures: { kind: 'value', value: figures([order('A', 'yes', null), order('B', 'yes', null)]) } });
    const mismatched = [now[0]!, now[1]!];
    const d = payoffDisplay(v, [draft[0]!, draft[1]!, leg('c', 'C')], mismatched);
    expect(d.legs).toHaveLength(3);
    expect(d.legs[2]).toMatchObject({ cost: null, combined: false, livePrice: null, refused: null });
  });

  it('gives a blank row for a leg whose index the view lacks, when the figures are withheld for a leg', () => {
    const draft = [leg('a', 'A'), leg('b', 'B')];
    const now = wireLegs(draft).legs;
    // The view is current (its legs equal `now`) and refuses its second leg, but the draft has a third sendable leg that neither holds.
    const v = withheld('not-enough-size', { legs: [now[0]!, now[1]!], refusedLeg: 1 });
    const d = payoffDisplay(v, [draft[0]!, draft[1]!, leg('c', 'C')], now);
    expect(d.legs).toHaveLength(3);
    expect(d.legs[0]!.refused).toBeNull();
    expect(d.legs[1]!.refused).not.toBeNull();
    expect(d.legs[2]).toMatchObject({ cost: null, combined: false, livePrice: null, refused: null });
  });
});

describe('payoffDisplay: the live price', () => {
  it('shows the average price of a live leg and none for a typed leg', () => {
    const draft = [leg('a', 'A'), leg('b', 'B', { priceText: '41.5' })];
    const { v, now } = currentFor(draft, {
      figures: { kind: 'value', value: figures([order('A', 'yes', null, { quantity: 100, price: 412_800 }), order('B', 'yes', 4150, { quantity: 100, price: 415_000 })]) },
    });
    const d = payoffDisplay(v, draft, now);
    expect(d.legs[0]!.livePrice).toBe('avg 41.28¢');
    expect(d.legs[1]!.livePrice).toBeNull();
  });

  it('drops trailing zeros', () => {
    const draft = [leg('a', 'A')];
    const { v, now } = currentFor(draft, { figures: { kind: 'value', value: figures([order('A', 'yes', null, { quantity: 100, price: 410_000 })]) } });
    expect(payoffDisplay(v, draft, now).legs[0]!.livePrice).toBe('avg 41¢');
  });
});
