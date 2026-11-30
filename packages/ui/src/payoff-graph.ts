/**
 * The risk graph's geometry: pure, from the core's figures to positions in
 * pixels, so the Payoff panel only draws the SVG. One equal-width step per outcome along the line, filled from the zero line; the
 * maximum profit and loss and "close now" as labelled lines; a mark at each breakeven edge; the outcomes' ranges as labels, thinned
 * so they don't overlap.
 */
import type { PayoffFigures } from '@improvedbroccoli/protocol';
import { lineValueText, moneyText, rangeShortText, toneOf, type Tone } from './payoff-model';

export interface GraphStep {
  /** The outcome's index in `figures.outcomes`. */
  index: number;
  /** Left edge and width, px. */
  x: number;
  width: number;
  /** The bar between the zero line and the result, px from the top: `top <= bottom`; a flat result has both at the zero line. */
  top: number;
  bottom: number;
  tone: Tone;
}

export interface GraphLabel {
  /** The outcome's index. */
  index: number;
  /** The label's centre, px, moved inward when needed so its estimated extent stays inside the graph. */
  x: number;
  text: string;
}

export interface GraphLine {
  kind: 'max-profit' | 'max-loss' | 'close-now';
  /** The line's height, px from the top. */
  y: number;
  /** Where its text's baseline sits, nudged so the lines' texts don't overlap. */
  labelY: number;
  /** "Best case +$6.20", "Worst case −$3.80", "Close now −$0.15". */
  text: string;
}

export interface GraphMark {
  /** The step edge, px: where the tick is drawn (every breakeven has one). */
  x: number;
  /** The edge's value in words. */
  text: string;
  /** The text's centre, px, moved inward so the text stays inside the graph. */
  textX: number;
  /** False when the text would overlap the previous shown one: the tick stays, the text isn't drawn. */
  showText: boolean;
}

export interface PayoffGraph {
  width: number;
  height: number;
  /** The plot inside the margins, px: the steps fill it from `left` to `right`; the range labels sit below `bottom`, the breakevens' texts above `top`. */
  plot: { left: number; right: number; top: number; bottom: number };
  /** The zero line, px from the top. */
  zeroY: number;
  steps: GraphStep[];
  labels: GraphLabel[];
  lines: GraphLine[];
  breakevens: GraphMark[];
}

// ---- Layout constants, px ----------------------------------------------------------------------------------------------------

/** Room above the plot for the breakevens' texts, below it for the range labels, and at the sides. */
const MARGIN_TOP = 14;
const MARGIN_BOTTOM = 16;
const MARGIN_SIDE = 6;
/** Smaller than this and there is nothing worth drawing. */
const MIN_PLOT_WIDTH = 40;
const MIN_PLOT_HEIGHT = 30;
/** The closest two lines' texts may sit, and where a text sits above its line. */
const LABEL_GAP = 11;
const LABEL_LIFT = 3;
/** The panel's 11 px font, and the least air between two range labels. */
const CHAR_WIDTH = 6.5;
const LABEL_AIR = 6;
/** Extra room at the top and bottom of the scale, as a share of its span, and the scale when every value is 0 (money units: $1). */
const HEADROOM = 0.08;
const FLAT_SCALE = 1_000_000;

/** A text's estimated width, px. */
const textWidth = (text: string): number => text.length * CHAR_WIDTH;

/** The centre nearest `x` that keeps a text of `w` px inside [0, width]; a text wider than the graph is centred on it. */
function insideCentre(x: number, w: number, width: number): number {
  if (w >= width) return width / 2;
  return Math.min(Math.max(x, w / 2), width - w / 2);
}

/** Which range labels to keep: every k-th, from the first, for the least k at which no two kept labels (at their adjusted centres) overlap. */
function keptLabels(texts: readonly string[], centres: readonly number[]): number[] {
  const widths = texts.map(textWidth);
  for (let k = 1; k < texts.length; k++) {
    let fits = true;
    for (let i = 0; i + k < texts.length; i += k) {
      if (centres[i + k]! - centres[i]! < (widths[i]! + widths[i + k]!) / 2 + LABEL_AIR) {
        fits = false;
        break;
      }
    }
    if (fits) return texts.map((_, i) => i).filter((i) => i % k === 0);
  }
  return texts.length > 0 ? [0] : [];
}

/** Text baselines for lines at heights `ys`, nudged so no two are closer than `LABEL_GAP` and all stay within [lo, hi] (best effort when they can't). */
function spreadLabels(ys: readonly number[], lo: number, hi: number): number[] {
  const order = ys.map((_, i) => i).sort((a, b) => ys[a]! - ys[b]!);
  const out = [...ys];
  let prev = -Infinity;
  for (const i of order) {
    out[i] = Math.max(ys[i]!, prev + LABEL_GAP, lo);
    prev = out[i]!;
  }
  let next = Infinity;
  for (const i of [...order].reverse()) {
    out[i] = Math.min(out[i]!, hi, next - LABEL_GAP);
    next = out[i]!;
  }
  return out;
}

/**
 * The graph for the figures at a size in px, or null when there is nothing to draw (no outcomes, or too small to draw). The range
 * labels are the outcomes' short ranges (`rangeShortText`).
 */
export function payoffGraph(figures: PayoffFigures, width: number, height: number): PayoffGraph | null {
  const outcomes = figures.outcomes;
  if (outcomes.length === 0) return null;
  const plot = { left: MARGIN_SIDE, right: width - MARGIN_SIDE, top: MARGIN_TOP, bottom: height - MARGIN_BOTTOM };
  const plotWidth = plot.right - plot.left;
  const plotHeight = plot.bottom - plot.top;
  if (!(plotWidth >= MIN_PLOT_WIDTH) || !(plotHeight >= MIN_PLOT_HEIGHT)) return null;

  // The scale covers zero, the best and worst results, close now, and every bar, with a little room.
  const close = figures.closeNow.kind === 'value' ? figures.closeNow.value.pnl : null;
  const values = [0, figures.maxProfit, figures.maxLoss, ...(close === null ? [] : [close]), ...outcomes.map((o) => o.settle)];
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi === lo) {
    lo = -FLAT_SCALE;
    hi = FLAT_SCALE;
  } else {
    const room = (hi - lo) * HEADROOM;
    lo -= room;
    hi += room;
  }
  const yOf = (v: number): number => plot.top + ((hi - v) / (hi - lo)) * plotHeight;
  const zeroY = yOf(0);

  const stepWidth = plotWidth / outcomes.length;
  const steps: GraphStep[] = outcomes.map((o, index) => {
    const y = yOf(o.settle);
    return { index, x: plot.left + index * stepWidth, width: stepWidth, top: Math.min(y, zeroY), bottom: Math.max(y, zeroY), tone: toneOf(o.settle) };
  });

  const wanted: { kind: GraphLine['kind']; value: number; text: string }[] = [
    { kind: 'max-profit', value: figures.maxProfit, text: `Best case ${moneyText(figures.maxProfit, true)}` },
    { kind: 'max-loss', value: figures.maxLoss, text: `Worst case ${moneyText(figures.maxLoss, true)}` },
  ];
  if (close !== null) wanted.push({ kind: 'close-now', value: close, text: `Close now ${moneyText(close, true)}` });
  const lineYs = wanted.map((l) => yOf(l.value));
  const labelYs = spreadLabels(
    lineYs.map((y) => y - LABEL_LIFT),
    plot.top + 8,
    plot.bottom - 2,
  );
  const lines: GraphLine[] = wanted.map((l, i) => ({ kind: l.kind, y: lineYs[i]!, labelY: labelYs[i]!, text: l.text }));

  // A breakeven is the upper end of the outcome just below the sign change, so its mark is the edge between that step and the next. They come in line order.
  const breakevens: GraphMark[] = [];
  let from = 0;
  let shownRight = -Infinity;
  for (const edge of figures.breakevens) {
    let at = -1;
    for (let i = from; i + 1 < outcomes.length; i++) {
      const upper = outcomes[i]!.upper;
      if (upper !== null && upper.value === edge.value && upper.inclusive === edge.inclusive) {
        at = i;
        break;
      }
    }
    if (at < 0) continue;
    from = at + 1;
    const x = plot.left + (at + 1) * stepWidth;
    const text = lineValueText(edge.value);
    const w = textWidth(text);
    const textX = insideCentre(x, w, width);
    const showText = textX - w / 2 >= shownRight + LABEL_AIR;
    if (showText) shownRight = textX + w / 2;
    breakevens.push({ x, text, textX, showText });
  }

  const texts = outcomes.map((o) => rangeShortText(o.lower, o.upper));
  const centres = texts.map((t, i) => insideCentre(plot.left + (i + 0.5) * stepWidth, textWidth(t), width));
  const labels: GraphLabel[] = keptLabels(texts, centres).map((index) => ({ index, x: centres[index]!, text: texts[index]! }));

  return { width, height, plot, zeroY, steps, labels, lines, breakevens };
}
