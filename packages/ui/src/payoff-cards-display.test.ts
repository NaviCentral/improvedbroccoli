import { MAX_PAYOFF_LEGS, type PayoffBuild, type PayoffBuildFigures, type PayoffLeg, type PayoffNarrowStep, type PayoffPresetCard, type PayoffPresetKind, type PayoffPresets, type ValueFigure } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { cardReasonText, cardsDisplay, presetReasonText, type CardDisplay } from './payoff-cards-display';
import { phrase } from './payoff-model';
import { MINUS } from './theme/numbers';

// Builders. Prices in $0.0001 units, sizes in 0.01-contract units, money in $0.000001 units.
const MARKETS = [
  { ticker: 'A', label: '70° to 71°' },
  { ticker: 'B', label: '72° to 73°' },
  { ticker: 'C', label: '74° to 75°' },
  { ticker: 'D', label: '76° to 77°' },
  { ticker: 'E', label: '78° or above' },
];

const end = (value: string) => ({ value, inclusive: true });
const line = (n: number): PayoffPresets['line'] => Array.from({ length: n }, (_, i) => ({ lower: end(String(i)), upper: end(String(i + 1)), market: 0.2 }));

const leg = (ticker: string, side: 'yes' | 'no'): PayoffLeg => ({ ticker, side, quantity: 100, price: null });

const priced = (over: Partial<PayoffBuildFigures> = {}): ValueFigure<PayoffBuildFigures> => ({
  kind: 'value',
  value: {
    cost: 420_000,
    guaranteed: 0,
    net: 420_000,
    maxProfit: 580_000,
    maxLoss: -420_000,
    market: { kind: 'value', value: { pProfit: 0.62, expected: 10_000, total: 1 } },
    mine: { kind: 'value', value: { pProfit: 0.4, expected: -10_000, total: 1 } },
    ...over,
  },
});

const build = (legs: PayoffLeg[], figures: ValueFigure<PayoffBuildFigures> = priced()): PayoffBuild => ({ legs, figures, refusedLeg: null });

const card = (kind: PayoffPresetKind, from: number, to: number, over: Partial<PayoffPresetCard> = {}): ValueFigure<PayoffPresetCard> => ({
  kind: 'value',
  value: { spec: { kind, from, to, quantity: 100 }, builds: [], cheapest: null, narrowing: null, ...over },
});

const presets = (cards: ValueFigure<PayoffPresetCard>[], n = 5): { kind: 'value'; value: PayoffPresets } => ({ kind: 'value', value: { line: line(n), cards } });

/** The one card shown for these cards. */
const shown = (cards: ValueFigure<PayoffPresetCard>[], n = 5): CardDisplay => {
  const d = cardsDisplay(presets(cards, n), MARKETS);
  if (d === null || 'reason' in d) throw new Error('no cards');
  return d.cards[0]!;
};

describe('cardsDisplay: nothing and withheld', () => {
  it('is null when the panel asked for no cards', () => {
    expect(cardsDisplay(null, MARKETS)).toBeNull();
  });

  it('says in words why every card is withheld', () => {
    expect(cardsDisplay({ kind: 'withheld', reason: 'no-fresh-event-read' }, MARKETS)).toEqual({ reason: phrase('no-fresh-event-read') });
    expect(cardsDisplay({ kind: 'withheld', reason: 'event-not-found' }, [])).toEqual({ reason: "Kalshi says this event isn't found" });
  });

  it('shows a withheld card with its reason, no settings and no builds', () => {
    const d = shown([{ kind: 'withheld', reason: 'input-invalid' }]);
    expect(d.spec).toBeNull();
    expect(d.reason).toBe("these settings don't make a target on this line");
    expect(d.summary).toEqual({ reason: d.reason });
    expect(d.builds).toEqual([]);
    expect(d.narrowing).toBeNull();
    expect(d.inTarget).toEqual([false, false, false, false, false]);
  });

  it("gives each card its kind in the panel's order, and hands the line on", () => {
    const cards = (['above', 'below', 'inside', 'outside', 'not'] as const).map((k) => card(k, 1, 2));
    const d = cardsDisplay(presets(cards), MARKETS);
    if (d === null || 'reason' in d) throw new Error('no cards');
    expect(d.cards.map((c) => c.kind)).toEqual(['above', 'below', 'inside', 'outside', 'not']);
    expect(d.line).toHaveLength(5);
  });

  it("gives a withheld card the kind at its place in the panel's order", () => {
    const withheld: ValueFigure<PayoffPresetCard> = { kind: 'withheld', reason: 'input-invalid' };
    const d = cardsDisplay(presets([card('above', 1, 2), card('below', 1, 2), card('inside', 1, 2), withheld, card('not', 1, 2)]), MARKETS);
    if (d === null || 'reason' in d) throw new Error('no cards');
    expect(d.cards.map((c) => c.kind)).toEqual(['above', 'below', 'inside', 'outside', 'not']);
    expect(d.cards[3]!.spec).toBeNull();
  });
});

describe('cardsDisplay: a bracket card with a YES and a NO build', () => {
  const yes = build([leg('B', 'yes'), leg('C', 'yes')], priced({ cost: 550_000, net: 550_000, maxProfit: 450_000, maxLoss: -550_000 }));
  const no = build(
    [leg('A', 'no'), leg('D', 'no'), leg('E', 'no')],
    priced({ cost: 3_000_000, guaranteed: 2_500_000, net: 500_000, maxProfit: 500_000, maxLoss: -500_000 }),
  );
  const d = shown([card('inside', 1, 2, { builds: [yes, no], cheapest: 1 })]);

  it('words each build and marks the cheapest', () => {
    expect(d.builds.map((b) => b.legsText)).toEqual(['YES on 72° to 73°, 74° to 75°', 'NO on 70° to 71°, 76° to 77°, 78° or above']);
    expect(d.builds.map((b) => b.cheapest)).toEqual([false, true]);
    expect(d.builds.every((b) => b.usable && b.reason === null)).toBe(true);
  });

  it('writes the money and the odds, with tones', () => {
    expect(d.builds[0]).toMatchObject({ cost: '$0.55', maxProfit: '+$0.45', maxProfitTone: 'up', maxLoss: `${MINUS}$0.55`, maxLossTone: 'down', market: '62.0%', mine: '40.0%', marketTitle: null, mineTitle: null });
  });

  it('keeps the legs as the core sent them and lists every leg on hover', () => {
    expect(d.builds[0]!.legs).toEqual(yes.legs);
    expect(d.builds[0]!.legsTitle.split('\n')).toEqual(['YES on 72° to 73°', 'YES on 74° to 75°']);
  });

  it("shows the cheapest build's maximum profit and loss on the closed card", () => {
    expect(d.summary).toEqual({ maxProfit: '+$0.50', maxProfitTone: 'up', maxLoss: `${MINUS}$0.50`, maxLossTone: 'down' });
    expect(d.spec).toEqual({ from: 1, to: 2, quantity: 100 });
  });

  it('calls a zero amount flat', () => {
    const z = shown([card('above', 0, 0, { builds: [build([leg('A', 'yes')], priced({ maxLoss: 0, maxProfit: 3_000 }))], cheapest: 0 })]);
    expect(z.builds[0]).toMatchObject({ maxLoss: '$0.00', maxLossTone: 'flat', maxProfitTone: 'flat' });
  });
});

describe('cardsDisplay: builds that are withheld', () => {
  it('leaves a build with no prices unusable, with its reason in words', () => {
    const bad = build([leg('B', 'yes')], { kind: 'withheld', reason: 'not-enough-size' });
    const d = shown([card('inside', 1, 1, { builds: [bad], cheapest: null })]);
    const b = d.builds[0]!;
    expect(b.usable).toBe(false);
    expect(b.reason).toBe('not enough size in the books for these legs');
    expect(b.cheapest).toBe(false);
    expect([b.cost, b.maxProfit, b.maxLoss, b.market, b.mine]).toEqual(['–', '–', '–', '–', '–']);
    expect(b.legsText).toBe('YES on 72° to 73°');
  });

  it('words a build of too many legs', () => {
    const many = build(['A', 'B', 'C', 'D', 'E'].map((t) => leg(t, 'yes')), { kind: 'withheld', reason: 'too-many-legs' });
    const b = shown([card('inside', 0, 4, { builds: [many] })]).builds[0]!;
    expect(b.reason).toBe(`more legs than the preview takes (${MAX_PAYOFF_LEGS})`);
    expect(b.usable).toBe(false);
  });

  it("does not give a build, an odds title or a narrowing step withheld as input-invalid the card's sentence", () => {
    const sentence = "these settings don't make a target on this line";
    const general = phrase('input-invalid');
    expect(general).not.toBe(sentence);
    const bad = build([leg('B', 'yes')], { kind: 'withheld', reason: 'input-invalid' });
    const odds = build([leg('B', 'yes')], priced({ mine: { kind: 'withheld', reason: 'input-invalid' } }));
    const step: PayoffNarrowStep = { from: 1, to: 1, figures: { kind: 'withheld', reason: 'input-invalid' } };
    const d = shown([card('inside', 1, 1, { builds: [bad, odds], cheapest: 1, narrowing: [step] })]);
    expect(d.builds[0]!.reason).toBe(general);
    expect(d.builds[0]!.marketTitle).toBe(`Not shown: ${general}`);
    expect(d.builds[1]!.mineTitle).toBe(`Not shown: ${general}`);
    expect(d.narrowing![0]!.reason).toBe(general);
    expect(d.summary).toEqual({ maxProfit: '+$0.58', maxProfitTone: 'up', maxLoss: `${MINUS}$0.42`, maxLossTone: 'down' });
  });

  it("shows a withheld odds view as a dash with the reason in its title, and the build stays usable", () => {
    const b = shown([
      card('inside', 1, 1, {
        builds: [build([leg('B', 'yes')], priced({ mine: { kind: 'withheld', reason: 'no-probability' } }))],
        cheapest: 0,
      }),
    ]).builds[0]!;
    expect(b.mine).toBe('–');
    expect(b.mineTitle).toContain('there is no probability for an outcome');
    expect(b.market).toBe('62.0%');
    expect(b.marketTitle).toBeNull();
    expect(b.usable).toBe(true);
  });

  it('says why a closed card has no numbers', () => {
    const none = shown([card('inside', 1, 1, { builds: [] })]);
    expect(none.summary).toEqual({ reason: 'no build pays this target' });
    const same = shown([card('inside', 1, 1, { builds: [build([leg('B', 'yes')], { kind: 'withheld', reason: 'not-enough-size' }), build([leg('A', 'no')], { kind: 'withheld', reason: 'not-enough-size' })] })]);
    expect(same.summary).toEqual({ reason: 'not enough size in the books for these legs' });
  });
});

describe("cardsDisplay: a build's legs in words", () => {
  const text = (legs: PayoffLeg[]): string => shown([card('inside', 1, 1, { builds: [build(legs)], cheapest: 0 })]).builds[0]!.legsText;

  it('names both sides of a two-sided build (a ladder pair)', () => {
    expect(text([leg('B', 'yes'), leg('D', 'no')])).toBe('YES on 72° to 73°, NO on 76° to 77°');
  });

  it('counts a side of more than three legs, and lists the other', () => {
    expect(text(['A', 'B', 'C', 'D'].map((t) => leg(t, 'no')))).toBe('NO on 4 markets');
    expect(text([leg('A', 'yes'), ...['B', 'C', 'D', 'E'].map((t) => leg(t, 'no'))])).toBe('YES on 70° to 71°, NO on 4 markets');
  });

  it('names a market by its ticker when it has no label', () => {
    expect(text([leg('ZZ', 'yes')])).toBe('YES on ZZ');
  });
});

describe('cardsDisplay: the narrowing', () => {
  const steps: PayoffNarrowStep[] = [
    { from: 1, to: 3, figures: { kind: 'value', value: { legs: 3, cost: 900_000, maxProfit: 100_000, pProfit: 0.55 } } },
    { from: 1, to: 2, figures: { kind: 'value', value: { legs: 2, cost: 600_000, maxProfit: 400_000, pProfit: null } } },
    { from: 1, to: 1, figures: { kind: 'withheld', reason: 'not-enough-size' } },
  ];

  it('makes a row per step, with a dash for a missing probability and the reason for a withheld step', () => {
    const rows = shown([card('inside', 1, 3, { narrowing: steps })]).narrowing!;
    expect(rows[0]).toEqual({ from: 1, to: 3, legs: '3', cost: '$0.90', pProfit: '55.0%', maxProfit: '+$0.10', reason: null });
    expect(rows[1]).toMatchObject({ from: 1, to: 2, pProfit: '–', reason: null });
    expect(rows[2]).toEqual({ from: 1, to: 1, legs: '–', cost: '–', pProfit: '–', maxProfit: '–', reason: 'not enough size in the books for these legs' });
  });

  it('is null for a card that does not narrow', () => {
    expect(shown([card('outside', 1, 2)]).narrowing).toBeNull();
  });
});

describe('cardsDisplay: which outcomes are in the target', () => {
  const inTarget = (kind: PayoffPresetKind, from: number, to: number): boolean[] => shown([card(kind, from, to)]).inTarget;

  it('above holds from the end up, and ignores `to`', () => {
    expect(inTarget('above', 2, 0)).toEqual([false, false, true, true, true]);
  });
  it('below holds up to the end, and ignores `from`', () => {
    expect(inTarget('below', 4, 1)).toEqual([true, true, false, false, false]);
  });
  it('inside holds the run', () => {
    expect(inTarget('inside', 1, 3)).toEqual([false, true, true, true, false]);
  });
  it('outside holds every outcome but the run', () => {
    expect(inTarget('outside', 1, 3)).toEqual([true, false, false, false, true]);
  });
  it('not holds every outcome but one, and ignores `to`', () => {
    expect(inTarget('not', 2, 4)).toEqual([true, true, false, true, true]);
  });
});

describe('presetReasonText', () => {
  it("words the cards' own reasons", () => {
    expect(presetReasonText('too-many-legs')).toBe(`more legs than the preview takes (${MAX_PAYOFF_LEGS})`);
    expect(presetReasonText('event-not-found')).toBe("Kalshi says this event isn't found");
    expect(presetReasonText('input-invalid')).toBe(phrase('input-invalid'));
  });

  it("gives a withheld card's input-invalid the sentence about its settings, and the rest as above", () => {
    expect(cardReasonText('input-invalid')).toBe("these settings don't make a target on this line");
    expect(cardReasonText('too-many-legs')).toBe(presetReasonText('too-many-legs'));
  });

  it('words the others as the payoff panel does', () => {
    expect(presetReasonText('not-enough-size')).toBe('not enough size in the books for these legs');
    expect(presetReasonText('out-of-order')).toBe("your values aren't in order for this ladder");
  });
});
