import type { PayoffFigures, PayoffOutcome } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { payoffGraph } from './payoff-graph';
import { rangeShortText } from './payoff-model';
import { end } from './test-support/model-fixtures';

const D = 1_000_000;

/** Outcomes along a line with the given results (in dollars); the edges are "10", "20" and so on. */
function outcomesOf(results: number[]): PayoffOutcome[] {
  return results.map((r, i) => ({
    lower: i === 0 ? null : end(String(i * 10), true),
    upper: i === results.length - 1 ? null : end(String((i + 1) * 10)),
    yes: [],
    payout: 0,
    settle: r * D,
    market: null,
    mine: null,
  }));
}

function figuresOf(results: number[], over: Partial<PayoffFigures> = {}): PayoffFigures {
  return {
    outcomes: outcomesOf(results),
    orders: [],
    cost: 0,
    closeNow: { kind: 'withheld', reason: 'not-enough-size' },
    maxProfit: Math.max(...results) * D,
    maxLoss: Math.min(...results) * D,
    breakevens: [],
    market: { kind: 'withheld', reason: 'no-probability' },
    mine: { kind: 'withheld', reason: 'no-probability' },
    interest: null,
    ...over,
  };
}

const closeAt = (pnl: number): PayoffFigures['closeNow'] => ({ kind: 'value', value: { proceeds: 0, feeBound: 0, value: 0, pnl: pnl * D } });
const graphOf = (f: PayoffFigures, w = 400, h = 200) => payoffGraph(f, w, h)!;

/** Sets the outcomes' edges to `values` (one fewer than the outcomes): the labels then read "below v0", "v0–v1", ... "vN or above". */
function withEdges(f: PayoffFigures, values: string[]): PayoffFigures {
  f.outcomes.forEach((o, i) => {
    o.lower = i === 0 ? null : end(values[i - 1]!, true);
    o.upper = i === f.outcomes.length - 1 ? null : end(values[i]!);
  });
  return f;
}

describe('rangeShortText', () => {
  it('keeps the words of an open tail', () => {
    expect(rangeShortText(null, end('70'))).toBe('below 70');
    expect(rangeShortText(null, end('70', true))).toBe('70 or below');
    expect(rangeShortText(end('77', true), null)).toBe('77 or above');
    expect(rangeShortText(end('77'), null)).toBe('above 77');
    expect(rangeShortText(null, null)).toBe('any value');
  });

  it('is just the value for a single value', () => {
    expect(rangeShortText(end('5', true), end('5', true))).toBe('5');
  });

  it('is "lower–upper" with an en dash for any other range, whatever the ends', () => {
    expect(rangeShortText(end('72', true), end('73', true))).toBe('72–73');
    expect(rangeShortText(end('72'), end('73', true))).toBe('72–73');
    expect(rangeShortText(end('72', true), end('73'))).toBe('72–73');
    expect(rangeShortText(end('72'), end('73'))).toBe('72–73');
    // Equal values that are not both included are not a single value.
    expect(rangeShortText(end('5'), end('5', true))).toBe('5–5');
  });

  it('writes negatives with the minus sign, and "to" rather than a dash when an end is negative', () => {
    expect(rangeShortText(end('-5', true), end('-3', true))).toBe('−5 to −3');
    expect(rangeShortText(end('-1'), end('2', true))).toBe('−1 to 2');
    expect(rangeShortText(end('-5', true), end('-5', true))).toBe('−5');
    expect(rangeShortText(null, end('-10'))).toBe('below −10');
  });
});

describe('payoffGraph steps', () => {
  it('gives one equal-width step per outcome, filling the plot in order', () => {
    const g = graphOf(figuresOf([-3, -3, 5, 5, 5]));
    expect(g.steps).toHaveLength(5);
    const w = g.steps[0]!.width;
    g.steps.forEach((s, i) => {
      expect(s.index).toBe(i);
      expect(s.width).toBeCloseTo(w);
      expect(s.x).toBeCloseTo(g.plot.left + i * w);
    });
    expect(g.steps[0]!.x).toBeCloseTo(g.plot.left);
    expect(g.steps[4]!.x + g.steps[4]!.width).toBeCloseTo(g.plot.right);
  });

  it('draws gains above the zero line and losses below, with tones by sign', () => {
    const g = graphOf(figuresOf([-3, 0, 5]));
    const [loss, flat, gain] = g.steps;
    expect(loss!.tone).toBe('down');
    expect(loss!.top).toBeCloseTo(g.zeroY);
    expect(loss!.bottom).toBeGreaterThan(g.zeroY);
    expect(flat!.tone).toBe('flat');
    expect(flat!.top).toBeCloseTo(g.zeroY);
    expect(flat!.bottom).toBeCloseTo(g.zeroY);
    expect(gain!.tone).toBe('up');
    expect(gain!.bottom).toBeCloseTo(g.zeroY);
    expect(gain!.top).toBeLessThan(g.zeroY);
    for (const s of g.steps) expect(s.top).toBeLessThanOrEqual(s.bottom);
  });

  it('calls a result under half a cent flat, as the table does', () => {
    const f = figuresOf([5, 0]);
    f.outcomes[1]!.settle = 3000;
    expect(graphOf(f).steps[1]!.tone).toBe('flat');
  });

  it('keeps the zero line between the max profit and the max loss, and everything inside the plot', () => {
    const g = graphOf(figuresOf([-3, 5, 2], { closeNow: closeAt(7) }));
    const profit = g.lines.find((l) => l.kind === 'max-profit')!;
    const loss = g.lines.find((l) => l.kind === 'max-loss')!;
    expect(profit.y).toBeLessThan(g.zeroY);
    expect(loss.y).toBeGreaterThan(g.zeroY);
    for (const y of [...g.lines.map((l) => l.y), ...g.steps.flatMap((s) => [s.top, s.bottom])]) {
      expect(y).toBeGreaterThanOrEqual(g.plot.top);
      expect(y).toBeLessThanOrEqual(g.plot.bottom);
    }
  });

  it('puts the zero line in the middle when every result is 0', () => {
    const g = graphOf(figuresOf([0, 0, 0]));
    expect(g.zeroY).toBeCloseTo((g.plot.top + g.plot.bottom) / 2);
    for (const s of g.steps) expect(s.tone).toBe('flat');
  });
});

describe('payoffGraph lines', () => {
  it('words the max lines and shows close now only when it has a value', () => {
    const without = graphOf(figuresOf([-3.8, 6.2]));
    expect(without.lines.map((l) => l.kind)).toEqual(['max-profit', 'max-loss']);
    expect(without.lines[0]!.text).toBe('Best case +$6.20');
    expect(without.lines[1]!.text).toBe('Worst case −$3.80');

    const withValue = graphOf(figuresOf([-3.8, 6.2], { closeNow: closeAt(-0.15) }));
    const close = withValue.lines.find((l) => l.kind === 'close-now')!;
    expect(close.text).toBe('Close now −$0.15');
    expect(close.y).toBeGreaterThan(withValue.zeroY);
  });

  it('keeps the texts of lines that are close apart and inside the plot', () => {
    const g = graphOf(figuresOf([-0.01, 0.01, 10], { closeNow: closeAt(9.99) }));
    expect(g.lines).toHaveLength(3);
    const ys = g.lines.map((l) => l.labelY).sort((a, b) => a - b);
    expect(ys[1]! - ys[0]!).toBeGreaterThanOrEqual(11 - 1e-9);
    expect(ys[2]! - ys[1]!).toBeGreaterThanOrEqual(11 - 1e-9);
    for (const y of ys) {
      expect(y).toBeGreaterThanOrEqual(g.plot.top);
      expect(y).toBeLessThanOrEqual(g.plot.bottom);
    }
  });

  it('keeps the texts apart and inside the plot when the lines sit at its bottom edge', () => {
    const g = graphOf(figuresOf([-5, -5, -4.99], { closeNow: closeAt(-5) }));
    const ys = g.lines.map((l) => l.labelY).sort((a, b) => a - b);
    expect(ys[1]! - ys[0]!).toBeGreaterThanOrEqual(11 - 1e-9);
    expect(ys[2]! - ys[1]!).toBeGreaterThanOrEqual(11 - 1e-9);
    expect(ys[2]!).toBeLessThanOrEqual(g.plot.bottom);
    expect(ys[0]!).toBeGreaterThanOrEqual(g.plot.top);
  });
});

describe('payoffGraph breakevens', () => {
  it('marks the edge between the outcome whose upper end it is and the next step', () => {
    // Results -3, -3, 5, 5: the sign changes between outcomes 1 and 2, at the edge "20".
    const g = graphOf(figuresOf([-3, -3, 5, 5], { breakevens: [end('20')] }));
    expect(g.breakevens).toHaveLength(1);
    expect(g.breakevens[0]!.x).toBeCloseTo(g.steps[2]!.x);
    expect(g.breakevens[0]!.x).toBeCloseTo(g.steps[1]!.x + g.steps[1]!.width);
    expect(g.breakevens[0]!.text).toContain('20');
  });

  it('marks several, in order, and none when there are none', () => {
    const g = graphOf(figuresOf([5, -3, 5], { breakevens: [end('10'), end('20')] }));
    expect(g.breakevens).toHaveLength(2);
    expect(g.breakevens[0]!.x).toBeCloseTo(g.steps[1]!.x);
    expect(g.breakevens[1]!.x).toBeCloseTo(g.steps[2]!.x);
    expect(graphOf(figuresOf([5, 6])).breakevens).toEqual([]);
  });
});

describe('payoffGraph breakeven edges and texts', () => {
  it('puts a breakeven on an inclusive upper end ("exactly 5") on the right edge of that step, not the one before', () => {
    const f = figuresOf([-3, -3, 5]);
    // Outcome 0: below 5 (upper 5 exclusive); outcome 1: exactly 5 (5 to 5 inclusive); outcome 2: above 5.
    f.outcomes[0]!.upper = end('5');
    f.outcomes[1]!.lower = end('5', true);
    f.outcomes[1]!.upper = end('5', true);
    f.outcomes[2]!.lower = end('5');
    f.breakevens = [end('5', true)];
    const g = graphOf(f);
    expect(g.breakevens).toHaveLength(1);
    expect(g.breakevens[0]!.x).toBeCloseTo(g.steps[1]!.x + g.steps[1]!.width);
    expect(g.breakevens[0]!.x).toBeCloseTo(g.steps[2]!.x);
    expect(g.breakevens[0]!.x).not.toBeCloseTo(g.steps[0]!.x + g.steps[0]!.width);
  });

  it('keeps every tick but drops the text that would overlap the previous shown one', () => {
    // Four edges "10" to "40", 17.6 px apart: a two-character text (13 px) with 6 px of air needs 19.
    const f = figuresOf([5, -3, 5, -3, 5], { breakevens: [end('10'), end('20'), end('30'), end('40')] });
    const g = graphOf(f, 100);
    expect(g.breakevens).toHaveLength(4);
    expect(g.breakevens.map((m) => m.showText)).toEqual([true, false, true, false]);
    // Wide enough, every text shows.
    expect(graphOf(f, 800).breakevens.every((m) => m.showText)).toBe(true);
  });

  it('keeps every shown breakeven text inside the graph, at a narrow and a wide size', () => {
    // Long texts on the first and last edges would run off the sides if centred on them.
    const f = figuresOf([5, -3, 5, 5, 5, 5, -3, 5], { breakevens: [end('100000000'), end('700000000')] });
    f.outcomes[0]!.upper = end('100000000');
    f.outcomes[6]!.upper = end('700000000');
    for (const w of [120, 800]) {
      const g = graphOf(f, w);
      expect(g.breakevens).toHaveLength(2);
      for (const m of g.breakevens) {
        if (!m.showText) continue;
        const half = (m.text.length * 6.5) / 2;
        expect(m.textX - half).toBeGreaterThanOrEqual(-1e-9);
        expect(m.textX + half).toBeLessThanOrEqual(w + 1e-9);
      }
    }
  });

  it('shows both texts at a width where the first is clamped at the left edge and the last at the right edge', () => {
    const f = figuresOf([5, -3, 5, 5, 5, 5, -3, 5], { breakevens: [end('100000000'), end('700000000')] });
    f.outcomes[0]!.upper = end('100000000');
    f.outcomes[6]!.upper = end('700000000');
    const g = graphOf(f, 140);
    const half = (9 * 6.5) / 2;
    expect(g.breakevens.map((m) => m.showText)).toEqual([true, true]);
    // The ticks sit on the edges (x = 22 and 118); the texts are pushed inward to stay inside [0, 140].
    expect(g.breakevens[0]!.x).toBeCloseTo(22);
    expect(g.breakevens[1]!.x).toBeCloseTo(118);
    expect(g.breakevens[0]!.textX).toBeCloseTo(half);
    expect(g.breakevens[1]!.textX).toBeCloseTo(140 - half);
    expect(g.breakevens[1]!.textX + half).toBeLessThanOrEqual(140 + 1e-9);
  });
});

describe('payoffGraph labels', () => {
  it('centres a label under every step when they fit', () => {
    const g = graphOf(figuresOf([1, 2, 3]));
    expect(g.labels.map((l) => l.index)).toEqual([0, 1, 2]);
    g.labels.forEach((l) => expect(l.x).toBeCloseTo(g.steps[l.index]!.x + g.steps[l.index]!.width / 2));
    expect(g.labels.map((l) => l.text)).toEqual(['below 10', '10–20', '20 or above']);
  });

  it('thins crowded labels evenly, always keeping the first and never fewer than one', () => {
    const n = 12;
    const edges = Array.from({ length: n - 1 }, (_, i) => String(1000 + i));
    const g = graphOf(withEdges(figuresOf(Array.from({ length: n }, (_, i) => i - 5)), edges), 300);
    expect(g.labels.length).toBeGreaterThanOrEqual(1);
    expect(g.labels.length).toBeLessThan(n);
    expect(g.labels[0]!.index).toBe(0);
    const gap = g.labels.length > 1 ? g.labels[1]!.index - g.labels[0]!.index : 1;
    g.labels.forEach((l, i) => expect(l.index).toBe(i * gap));
    // No two kept labels overlap by the estimate (6.5 px a character).
    for (let i = 1; i < g.labels.length; i++) {
      const a = g.labels[i - 1]!;
      const b = g.labels[i]!;
      expect(b.x - a.x).toBeGreaterThanOrEqual((a.text.length + b.text.length) * 3.25);
    }
  });

  it('keeps every label inside the graph, at a narrow and a wide size', () => {
    for (const w of [90, 160, 800]) {
      const g = graphOf(withEdges(figuresOf([1, 2, 3, 4, 5]), ['70', '80', '90', '100']), w);
      expect(g.labels.length).toBeGreaterThanOrEqual(1);
      for (const l of g.labels) {
        const half = (l.text.length * 6.5) / 2;
        expect(l.x - half).toBeGreaterThanOrEqual(-1e-9);
        expect(l.x + half).toBeLessThanOrEqual(w + 1e-9);
      }
      // Overlap is judged at the moved centres.
      for (let i = 1; i < g.labels.length; i++) {
        const a = g.labels[i - 1]!;
        const b = g.labels[i]!;
        expect(b.x - a.x).toBeGreaterThanOrEqual((a.text.length + b.text.length) * 3.25);
      }
    }
  });

  it('keeps just the first label when none can sit beside another', () => {
    const huge = Array.from({ length: 5 }, () => 'x'.repeat(80));
    const g = graphOf(withEdges(figuresOf([1, 2, 3, 4, 5, 6]), huge), 200);
    expect(g.labels.map((l) => l.index)).toEqual([0]);
  });
});

describe('payoffGraph size', () => {
  it('is null with no outcomes', () => {
    expect(payoffGraph(figuresOf([1], { outcomes: [] }), 400, 200)).toBeNull();
  });

  it('is null when the plot would be too small', () => {
    expect(payoffGraph(figuresOf([1, 2]), 30, 200)).toBeNull();
    expect(payoffGraph(figuresOf([1, 2]), 400, 20)).toBeNull();
    expect(payoffGraph(figuresOf([1, 2]), 0, 0)).toBeNull();
  });

  it('leaves room above the plot and below it', () => {
    const g = graphOf(figuresOf([1, 2]));
    expect(g.plot.top).toBeGreaterThanOrEqual(14);
    expect(g.height - g.plot.bottom).toBeGreaterThanOrEqual(16);
    expect(g.plot.left).toBeGreaterThan(0);
    expect(g.width - g.plot.right).toBeGreaterThan(0);
  });
});
