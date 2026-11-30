import type { PayoffFigures, PayoffOutcome, PayoffView } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { addLeg, legsFromBuild, payoffDisplay, rangeText, readSize, removeLeg, setPrice, setQuantity, sizeText, wireLegs, type DraftLeg } from './payoff-model';
import { end, leg } from './test-support/model-fixtures';

describe('addLeg', () => {
  it('appends a new leg with a unique key', () => {
    const one = addLeg([], { ticker: 'A', side: 'yes', quantity: 100 });
    const two = addLeg(one, { ticker: 'B', side: 'yes', quantity: 100 });
    expect(two).toHaveLength(2);
    expect(new Set(two.map((l) => l.key)).size).toBe(2);
    expect(two[1]).toMatchObject({ ticker: 'B', side: 'yes', quantity: 100, priceText: '' });
  });

  it('keeps the key unique after a removal', () => {
    const three = ['A', 'B', 'C'].reduce((legs, t) => addLeg(legs, { ticker: t, side: 'yes', quantity: 100 }), [] as DraftLeg[]);
    const after = addLeg(removeLeg(three, three[0]!.key), { ticker: 'D', side: 'no', quantity: 100 });
    expect(new Set(after.map((l) => l.key)).size).toBe(3);
  });

  it('adds to a live leg on the same market and side', () => {
    const legs = addLeg([leg('a', 'A', { quantity: 100 })], { ticker: 'A', side: 'yes', quantity: 250 });
    expect(legs).toEqual([leg('a', 'A', { quantity: 350 })]);
  });

  it('does not merge across sides, or into a typed leg', () => {
    expect(addLeg([leg('a', 'A')], { ticker: 'A', side: 'no', quantity: 100 })).toHaveLength(2);
    const typed = addLeg([leg('a', 'A', { priceText: '41.5' })], { ticker: 'A', side: 'yes', quantity: 100 });
    expect(typed).toHaveLength(2);
    expect(typed[0]!.quantity).toBe(100);
  });
});

describe('setQuantity and setPrice', () => {
  const legs = [leg('a', 'A'), leg('b', 'B')];

  it('reads contracts digit by digit', () => {
    expect(setQuantity(legs, 'b', '2.5')).toEqual({ legs: [leg('a', 'A'), leg('b', 'B', { quantity: 250 })], problem: null });
    expect(setQuantity(legs, 'a', '12').legs[0]!.quantity).toBe(1200);
    expect(setQuantity(legs, 'a', '0.07').legs[0]!.quantity).toBe(7);
    expect(setQuantity(legs, 'a', ' .5 ').legs[0]!.quantity).toBe(50);
    expect(setQuantity(legs, 'a', '1.15').legs[0]!.quantity).toBe(115);
  });

  it('refuses text it cannot read and leaves the leg unchanged', () => {
    for (const text of ['', '.', 'abc', '-1', '1e3', '1,5', '0', '0.00', '2.555', '99999999999', '1000001']) {
      const r = setQuantity(legs, 'a', text);
      expect(r.problem, text).not.toBeNull();
      expect(r.legs, text).toEqual(legs);
    }
  });

  it('accepts the largest size', () => {
    expect(setQuantity(legs, 'a', '1000000')).toMatchObject({ problem: null });
  });

  it('keeps the price text as typed, and empty means live', () => {
    const typed = setPrice(legs, 'a', '41.');
    expect(typed[0]!.priceText).toBe('41.');
    expect(typed[1]).toBe(legs[1]);
    expect(setPrice(typed, 'a', '')[0]!.priceText).toBe('');
  });
});

describe('wireLegs', () => {
  it('turns cents into price units exactly and keeps the order', () => {
    const { legs, problems } = wireLegs([
      leg('a', 'A', { priceText: '41.5' }),
      leg('b', 'B', { side: 'no', quantity: 250 }),
      leg('c', 'C', { priceText: '0.01' }),
      leg('d', 'D', { priceText: '99.99' }),
      leg('e', 'E', { priceText: '.7' }),
      leg('f', 'F', { priceText: ' 33 ' }),
      leg('g', 'G', { priceText: '4.1' }),
    ]);
    expect(problems.size).toBe(0);
    expect(legs).toEqual([
      { ticker: 'A', side: 'yes', quantity: 100, price: 4150 },
      { ticker: 'B', side: 'no', quantity: 250, price: null },
      { ticker: 'C', side: 'yes', quantity: 100, price: 1 },
      { ticker: 'D', side: 'yes', quantity: 100, price: 9999 },
      { ticker: 'E', side: 'yes', quantity: 100, price: 70 },
      { ticker: 'F', side: 'yes', quantity: 100, price: 3300 },
      { ticker: 'G', side: 'yes', quantity: 100, price: 410 },
    ]);
  });

  it('drops a leg whose price cannot be read, names it, and keeps the others in order', () => {
    const { legs, problems } = wireLegs([leg('a', 'A'), leg('b', 'B', { priceText: '41.555' }), leg('c', 'C'), leg('d', 'D', { priceText: '100' }), leg('e', 'E', { priceText: 'x' }), leg('f', 'F', { priceText: '0' })]);
    expect(legs.map((l) => l.ticker)).toEqual(['A', 'C']);
    expect([...problems.keys()]).toEqual(['b', 'd', 'e', 'f']);
    for (const p of problems.values()) expect(p.text).not.toBe('');
    expect([...problems.values()].map((p) => p.field)).toEqual(['price', 'price', 'price', 'price']);
  });

  it('drops a leg whose size is out of range, and legs past the limit', () => {
    const { legs, problems } = wireLegs([leg('a', 'A', { quantity: 0 }), leg('b', 'B', { quantity: 100_000_001 }), leg('c', 'C', { quantity: 1.5 }), leg('d', 'D')]);
    expect(legs.map((l) => l.ticker)).toEqual(['D']);
    expect([...problems.keys()]).toEqual(['a', 'b', 'c']);
    expect([...problems.values()].map((p) => p.field)).toEqual(['size', 'size', 'size']);
    const many = Array.from({ length: 41 }, (_, i) => leg(`k${i}`, `T${i}`));
    const wired = wireLegs(many);
    expect(wired.legs).toHaveLength(40);
    expect([...wired.problems.keys()]).toEqual(['k40']);
    expect(wired.problems.get('k40')!.field).toBe('leg');
  });
});

// ---- payoffDisplay -----------------------------------------------------------------------------------------------------------

const outcome = (lower: PayoffOutcome['lower'], upper: PayoffOutcome['upper'], settle: number, over: Partial<PayoffOutcome> = {}): PayoffOutcome => ({
  lower,
  upper,
  yes: [],
  payout: 0,
  settle,
  market: 0.25,
  mine: 0.5,
  ...over,
});

const figures = (over: Partial<PayoffFigures> = {}): PayoffFigures => ({
  outcomes: [outcome(null, end('70', false), -410_000, { market: 0.3, mine: null }), outcome(end('70', true), end('72', false), 590_000)],
  orders: [
    { ticker: 'A', side: 'yes', quantity: 100, typedPrice: null, price: 400_000, feeBound: 10_000, cost: 410_000 },
    { ticker: 'B', side: 'no', quantity: 100, typedPrice: 4150, price: 415_000, feeBound: 10_000, cost: 425_000 },
  ],
  cost: 835_000,
  closeNow: { kind: 'value', value: { proceeds: 700_000, feeBound: 10_000, value: 690_000, pnl: -150_000 } },
  maxProfit: 1_230_000,
  maxLoss: -835_000,
  breakevens: [],
  market: { kind: 'value', value: { pProfit: 0.62, expected: 1_230_000, total: 1, source: 'fair', method: 'power', adjusted: false } },
  mine: { kind: 'value', value: { pProfit: 0.4, expected: -500_000, total: 1, sumTenths: 1000 } },
  interest: null,
  ...over,
});

const view = (over: Partial<PayoffView> = {}): PayoffView => ({
  eventTicker: 'EV',
  kind: 'bracket',
  legs: [],
  markets: [],
  figures: { kind: 'value', value: figures() },
  presets: null,
  refusedLeg: null,
  holdsAny: false,
  ownerState: 'ready',
  ...over,
});

const noLegs: DraftLeg[] = [];

describe('payoffDisplay: ranges', () => {
  it('words each end shape, respecting inclusivity', () => {
    expect(rangeText(null, end('70', false))).toBe('below 70');
    expect(rangeText(null, end('70', true))).toBe('70 or below');
    expect(rangeText(end('70', false), end('72', true))).toBe('above 70, up to and including 72');
    expect(rangeText(end('72', true), null)).toBe('72 or above');
    expect(rangeText(end('72', false), null)).toBe('above 72');
    expect(rangeText(end('72', true), end('72', true))).toBe('exactly 72');
    expect(rangeText(null, null)).toBe('any value');
    expect(rangeText(end('70', true), end('72', false))).toBe('70 or above, below 72');
    expect(rangeText(end('70', false), end('72', false))).toBe('above 70, below 72');
    expect(rangeText(end('70', true), end('72', true))).toBe('70 up to 72, both included');
  });
});

describe('payoffDisplay', () => {
  it('says nothing before the first view', () => {
    const d = payoffDisplay(null, [leg('a', 'A')], []);
    expect(d).toMatchObject({ message: null, notSupported: false, updating: false, held: null, summary: null, outcomes: [], closeNow: null });
    expect(d.legs).toEqual([{ key: 'a', cost: null, combined: false, livePrice: null, refused: null }]);
  });

  it('gives a message for withheld figures, for the preview own words and a pricing reason', () => {
    for (const reason of ['no-legs', 'event-not-found', 'no-fresh-event-read', 'not-proven', 'not-enough-size', 'some-new-reason']) {
      const d = payoffDisplay(view({ figures: { kind: 'withheld', reason } }), noLegs, []);
      expect(d.message, reason).toMatch(/\S/);
      expect(d.summary).toBeNull();
      expect(d.outcomes).toEqual([]);
    }
    const unknown = payoffDisplay(view({ figures: { kind: 'withheld', reason: 'some-new-reason' } }), noLegs, []);
    expect(unknown.message).toContain('some-new-reason');
    const known = payoffDisplay(view({ figures: { kind: 'withheld', reason: 'not-enough-size' } }), noLegs, []);
    expect(known.message).toContain('not enough size in the books');
    expect(payoffDisplay(view(), noLegs, []).message).toBeNull();
  });

  it('maps the refused leg to the draft key when an earlier leg was dropped', () => {
    const draft = [leg('a', 'A', { priceText: 'bad' }), leg('b', 'B'), leg('c', 'C', { priceText: '41.5' })];
    const { legs: sent } = wireLegs(draft);
    expect(sent.map((l) => l.ticker)).toEqual(['B', 'C']);
    const d = payoffDisplay(view({ legs: sent, figures: { kind: 'withheld', reason: 'price-unusable' }, refusedLeg: 1 }), draft, sent);
    expect(d.legs.map((r) => r.refused !== null)).toEqual([false, false, true]);
    expect(d.legs[2]!.refused).toMatch(/\S/);
    const first = payoffDisplay(view({ legs: sent, figures: { kind: 'withheld', reason: 'price-unusable' }, refusedLeg: 0 }), draft, sent);
    expect(first.legs.map((r) => r.refused !== null)).toEqual([false, true, false]);
  });

  it('shows no refused leg when the index does not match what was sent', () => {
    const draft = [leg('a', 'A')];
    const stale = view({ figures: { kind: 'withheld', reason: 'price-unusable' }, refusedLeg: 3 });
    expect(payoffDisplay(stale, draft, wireLegs(draft).legs).legs.map((r) => r.refused)).toEqual([null]);
    // The draft changed after the legs were sent.
    const sent = wireLegs(draft).legs;
    const edited = [leg('a', 'A', { quantity: 500 })];
    const d = payoffDisplay(view({ legs: sent, figures: { kind: 'withheld', reason: 'price-unusable' }, refusedLeg: 0 }), edited, wireLegs(edited).legs);
    expect(d.legs.map((r) => r.refused)).toEqual([null]);
    expect(d.updating).toBe(true);
  });

  it('writes the summary with both views, and the sign of a profit or loss', () => {
    const d = payoffDisplay(view(), noLegs, []);
    expect(d.summary).toEqual({
      cost: '$0.84',
      maxProfit: '+$1.23',
      maxProfitTone: 'up',
      maxLoss: '−$0.84',
      maxLossTone: 'down',
      closeNow: '−$0.15',
      closeNowTone: 'down',
      market: 'Profit 62.0% · expected +$1.23',
      mine: 'Profit 40.0% · expected −$0.50',
      interest: null,
    });
  });

  it('says "reference prices" on a ladder, and "adjusted" when the ladder was fitted', () => {
    const ladder = (adjusted: boolean) =>
      payoffDisplay(view({ figures: { kind: 'value', value: figures({ market: { kind: 'value', value: { pProfit: 0.5, expected: 0, total: 1, source: 'reference', method: null, adjusted } } }) } }), noLegs, []).summary!.market;
    expect(ladder(false)).toBe('Profit 50.0% · expected $0.00 · reference prices');
    expect(ladder(true)).toBe('Profit 50.0% · expected $0.00 · reference prices, smoothed where out of order');
  });

  it('says why a view is withheld, and flags the owner values that do not sum to 100%', () => {
    const d = payoffDisplay(
      view({
        figures: {
          kind: 'value',
          value: figures({
            market: { kind: 'withheld', reason: 'out-of-date' },
            mine: { kind: 'value', value: { pProfit: 0.4, expected: 0, total: 0.985, sumTenths: 985 } },
          }),
        },
      }),
      noLegs,
      [],
    );
    expect(d.summary!.market).toContain('out of date');
    expect(d.summary!.mine).toContain('98.5%');
  });

  it('shows the interest when there is some, and null when there is not', () => {
    const d = payoffDisplay(view({ figures: { kind: 'value', value: figures({ interest: { days: 90, amount: 3_050_000, rate: 0.035 } }) } }), noLegs, []);
    expect(d.summary!.interest).toContain('about $3.05');
    expect(d.summary!.interest).toContain('up to 90 days');
    expect(d.summary!.interest).toContain('3.5%');
  });

  it('lists the outcomes with their ranges, results and probabilities', () => {
    const d = payoffDisplay(view(), noLegs, []);
    expect(d.outcomes).toEqual([
      { range: 'below 70', settle: '−$0.41', tone: 'down', market: '30.0%', mine: '–' },
      { range: '70 or above, below 72', settle: '+$0.59', tone: 'up', market: '25.0%', mine: '50.0%' },
    ]);
  });

  it('gives the one close-now row, and none when it is withheld', () => {
    expect(payoffDisplay(view(), noLegs, []).closeNow).toEqual({ settle: '−$0.15', tone: 'down' });
    const gain = figures({ closeNow: { kind: 'value', value: { proceeds: 0, feeBound: 0, value: 0, pnl: 2_000_000 } } });
    expect(payoffDisplay(view({ figures: { kind: 'value', value: gain } }), noLegs, []).closeNow).toEqual({ settle: '+$2.00', tone: 'up' });
    const none = payoffDisplay(view({ figures: { kind: 'value', value: figures({ closeNow: { kind: 'withheld', reason: 'not-enough-size' } }) } }), noLegs, []);
    expect(none.closeNow).toBeNull();
    expect(none.summary!.closeNow).toBe('Not shown: not enough bids to sell into');
    expect(none.summary!.closeNowTone).toBeNull();
  });

  it('prices each draft leg by ticker, side and typed price', () => {
    const draft = [leg('a', 'A'), leg('b', 'B', { side: 'no', priceText: '41.5' }), leg('c', 'C'), leg('d', 'B', { side: 'no', priceText: 'bad' })];
    const now = wireLegs(draft).legs;
    const rows = payoffDisplay(view({ legs: now }), draft, now).legs;
    expect(rows.map((r) => [r.key, r.cost])).toEqual([
      ['a', '$0.41'],
      ['b', '$0.43'],
      ['c', null],
      ['d', null],
    ]);
  });

  it('says when a position is held', () => {
    expect(payoffDisplay(view({ holdsAny: true }), noLegs, []).held).toBe('You hold a position in this event; the preview leaves it out.');
    expect(payoffDisplay(view({ holdsAny: false }), noLegs, []).held).toBeNull();
    expect(payoffDisplay(view({ holdsAny: null }), noLegs, []).held).toContain("isn't known");
    expect(payoffDisplay(view({ holdsAny: true, figures: { kind: 'withheld', reason: 'no-legs' } }), noLegs, []).held).not.toBeNull();
  });
});

describe('the size helpers and "Use these legs"', () => {
  it('writes a size as the contracts typed and reads it back by the legs rule', () => {
    expect(sizeText(250)).toBe('2.5');
    expect(readSize('2.5')).toEqual({ quantity: 250, problem: null });
    // The same rule as a leg's size field: the same size, and the same problem for the same text.
    const probe = [{ key: 'p', ticker: 'A', side: 'yes' as const, quantity: 100, priceText: '' }];
    for (const typed of ['2.5', '0', 'abc', '1000001']) {
      const r = setQuantity(probe, 'p', typed);
      expect(readSize(typed)).toEqual(r.problem ? { quantity: null, problem: r.problem } : { quantity: r.legs[0]!.quantity, problem: null });
    }
    expect(readSize('0').quantity).toBeNull();
    expect(readSize('0').problem).toMatch(/\S/);
    expect(readSize('abc').quantity).toBeNull();
  });

  it('turns a build into the panel legs: each at its own size, on the live book, with keys of their own', () => {
    const legs = legsFromBuild([
      { ticker: 'A', side: 'no', quantity: 300 },
      { ticker: 'B', side: 'no', quantity: 300 },
    ]);
    expect(legs.map((l) => [l.ticker, l.side, l.quantity, l.priceText])).toEqual([
      ['A', 'no', 300, ''],
      ['B', 'no', 300, ''],
    ]);
    expect(new Set(legs.map((l) => l.key)).size).toBe(2);
    expect(legsFromBuild([])).toEqual([]);
  });
});
