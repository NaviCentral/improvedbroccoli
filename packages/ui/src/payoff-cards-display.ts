/**
 * What the Payoff panel's preset cards say: the core's cards turned into rows of words
 * and numbers. The core computes every figure; this words them, marks the cheapest build, says which builds can be used,
 * and says which outcomes of the line each card's target holds. No React here, so it is tested in Node; the cards'
 * component draws it.
 *
 * Units, as everywhere in the protocol: prices in $0.0001 units, sizes in 0.01-contract units, money in $0.000001 units.
 */
import {
  MAX_PAYOFF_LEGS,
  PAYOFF_PRESET_KINDS,
  type PayoffBuild,
  type PayoffLeg,
  type PayoffPresetCard,
  type PayoffPresetKind,
  type PayoffPresets,
  type PayoffView,
  type ValueFigure,
} from '@improvedbroccoli/protocol';
import { moneyText, percent, phrase, toneOf, type Tone } from './payoff-model';
import { NONE } from './value-model';

/** The most legs of one side a build's text lists by name; more are counted ("NO on 4 markets"). */
const MAX_LISTED = 3;

/** One build of a card, as a row. */
export interface BuildRow {
  /** The build's legs, as the core sent them (all at the card's size, price null): what "Use these legs" puts in the panel. */
  legs: PayoffLeg[];
  /** "YES on 72° to 73°, 74° to 75°", "NO on 4 markets", or "YES on X, NO on Y"; every leg on hover in `legsTitle`. */
  legsText: string;
  legsTitle: string;
  cost: string;
  maxProfit: string;
  maxProfitTone: Tone;
  maxLoss: string;
  maxLossTone: Tone;
  /** "62.0%", or "–" with the reason in a title when that view is withheld. */
  market: string;
  marketTitle: string | null;
  mine: string;
  mineTitle: string | null;
  cheapest: boolean;
  /** Whether "Use these legs" is on: false for a withheld build, with `reason` in words. */
  usable: boolean;
  reason: string | null;
}

/** One step of a card's narrowing, as a table row. */
export interface NarrowRow {
  from: number;
  to: number;
  legs: string;
  cost: string;
  pProfit: string;
  maxProfit: string;
  reason: string | null;
}

export interface CardDisplay {
  kind: PayoffPresetKind;
  /** The ends and size the core used; null when the card is withheld. */
  spec: { from: number; to: number; quantity: number } | null;
  /** Why the card is withheld, in words; else null. */
  reason: string | null;
  /** The closed card's numbers: the cheapest build's max profit and loss, or why there are none. */
  summary: { maxProfit: string; maxProfitTone: Tone; maxLoss: string; maxLossTone: Tone } | { reason: string };
  /** For the picture: whether each outcome of the line is in the card's target (all false for a withheld card). */
  inTarget: boolean[];
  builds: BuildRow[];
  narrowing: NarrowRow[] | null;
}

// ---- Words -------------------------------------------------------------------------------------------------------------------

/**
 * The words of a reason on a build, an odds view, a narrowing step or the whole set of cards: the cards' own
 * two, else as the payoff panel words reasons. Here 'input-invalid' is a data problem, so it takes the panel's words; the sentence about
 * the settings is for a withheld card only (`cardReasonText`).
 */
export function presetReasonText(reason: string): string {
  if (reason === 'too-many-legs') return `more legs than the preview takes (${MAX_PAYOFF_LEGS})`;
  if (reason === 'event-not-found') return "Kalshi says this event isn't found";
  return phrase(reason);
}

/** The words of a withheld card's reason: for 'input-invalid' the card's own settings make no target on this line. */
export function cardReasonText(reason: string): string {
  return reason === 'input-invalid' ? "these settings don't make a target on this line" : presetReasonText(reason);
}

/** What a withheld view's "–" says on hover. */
const notShown = (reason: string): string => `Not shown: ${presetReasonText(reason)}`;

// ---- The target on the line --------------------------------------------------------------------------------------------------

/** Whether each of the line's `count` outcomes is in the target of a card with these settings (as `PayoffPresetSpec` says). */
function targetOf(kind: PayoffPresetKind, from: number, to: number, count: number): boolean[] {
  const inRun = (i: number): boolean => i >= from && i <= to;
  return Array.from({ length: count }, (_, i) => {
    switch (kind) {
      case 'above':
        return i >= from;
      case 'below':
        return i <= to;
      case 'inside':
        return inRun(i);
      case 'outside':
        return !inRun(i);
      case 'not':
        return i !== from;
    }
  });
}

// ---- A build ------------------------------------------------------------------------------------------------------------------

/** A build's legs in words: each side by the markets' labels when it has at most three, else counted; the legs on hover, one a line. */
function legsWords(legs: readonly PayoffLeg[], labels: ReadonlyMap<string, string>): { text: string; title: string } {
  const name = (ticker: string): string => labels.get(ticker) ?? ticker;
  const parts: string[] = [];
  for (const side of ['yes', 'no'] as const) {
    const ofSide = legs.filter((l) => l.side === side);
    if (ofSide.length === 0) continue;
    const word = side.toUpperCase();
    parts.push(ofSide.length <= MAX_LISTED ? `${word} on ${ofSide.map((l) => name(l.ticker)).join(', ')}` : `${word} on ${ofSide.length} markets`);
  }
  return { text: parts.join(', '), title: legs.map((l) => `${l.side.toUpperCase()} on ${name(l.ticker)}`).join('\n') };
}

function buildRow(build: PayoffBuild, cheapest: boolean, labels: ReadonlyMap<string, string>): BuildRow {
  const { text, title } = legsWords(build.legs, labels);
  const base = { legs: build.legs, legsText: text, legsTitle: title };
  const f = build.figures;
  if (f.kind === 'withheld') {
    return {
      ...base,
      cost: NONE,
      maxProfit: NONE,
      maxProfitTone: 'flat',
      maxLoss: NONE,
      maxLossTone: 'flat',
      market: NONE,
      marketTitle: notShown(f.reason),
      mine: NONE,
      mineTitle: notShown(f.reason),
      cheapest: false,
      usable: false,
      reason: presetReasonText(f.reason),
    };
  }
  const v = f.value;
  const odds = (o: typeof v.market): { text: string; title: string | null } =>
    o.kind === 'value' ? { text: percent(o.value.pProfit), title: null } : { text: NONE, title: notShown(o.reason) };
  const market = odds(v.market);
  const mine = odds(v.mine);
  return {
    ...base,
    cost: moneyText(v.cost),
    maxProfit: moneyText(v.maxProfit, true),
    maxProfitTone: toneOf(v.maxProfit),
    maxLoss: moneyText(v.maxLoss, true),
    maxLossTone: toneOf(v.maxLoss),
    market: market.text,
    marketTitle: market.title,
    mine: mine.text,
    mineTitle: mine.title,
    cheapest,
    usable: true,
    reason: null,
  };
}

/** Why a closed card has no numbers: that it has no build, or its builds' one reason when they share it, else that none could be priced. */
function noSummaryReason(builds: readonly BuildRow[]): string {
  if (builds.length === 0) return 'no build pays this target';
  const first = builds[0]!.reason;
  return first !== null && builds.every((b) => b.reason === first) ? first : 'no build could be priced';
}

function cardDisplay(kind: PayoffPresetKind, card: ValueFigure<PayoffPresetCard>, count: number, labels: ReadonlyMap<string, string>): CardDisplay {
  if (card.kind === 'withheld') {
    const reason = cardReasonText(card.reason);
    return { kind, spec: null, reason, summary: { reason }, inTarget: new Array<boolean>(count).fill(false), builds: [], narrowing: null };
  }
  const c = card.value;
  const builds = c.builds.map((b, i) => buildRow(b, i === c.cheapest, labels));
  const best = c.cheapest === null ? undefined : builds[c.cheapest];
  const summary =
    best === undefined
      ? { reason: noSummaryReason(builds) }
      : { maxProfit: best.maxProfit, maxProfitTone: best.maxProfitTone, maxLoss: best.maxLoss, maxLossTone: best.maxLossTone };
  const narrowing =
    c.narrowing === null
      ? null
      : c.narrowing.map((s): NarrowRow => {
          const ends = { from: s.from, to: s.to };
          if (s.figures.kind === 'withheld') return { ...ends, legs: NONE, cost: NONE, pProfit: NONE, maxProfit: NONE, reason: presetReasonText(s.figures.reason) };
          const v = s.figures.value;
          return { ...ends, legs: String(v.legs), cost: moneyText(v.cost), pProfit: percent(v.pProfit), maxProfit: moneyText(v.maxProfit, true), reason: null };
        });
  return {
    kind: c.spec.kind,
    spec: { from: c.spec.from, to: c.spec.to, quantity: c.spec.quantity },
    reason: null,
    summary,
    inTarget: targetOf(c.spec.kind, c.spec.from, c.spec.to, count),
    builds,
    narrowing,
  };
}

/**
 * The cards as the panel shows them: null when the panel asked for none, `{ reason }` in words when the cards are withheld, else the line
 * and one card per card, in the order the panel asked. A withheld card has no settings of its own, so its kind is the one at its place
 * in the kinds' order, which is the order the panel asks in. A market is named by its row label, or its ticker when the event's markets
 * aren't known.
 */
export function cardsDisplay(presets: PayoffView['presets'], markets: PayoffView['markets']): { line: PayoffPresets['line']; cards: CardDisplay[] } | { reason: string } | null {
  if (presets === null) return null;
  if (presets.kind === 'withheld') return { reason: presetReasonText(presets.reason) };
  const labels = new Map(markets.map((m) => [m.ticker, m.label]));
  const { line, cards } = presets.value;
  return { line, cards: cards.map((c, i) => cardDisplay(PAYOFF_PRESET_KINDS[i] ?? 'above', c, line.length, labels)) };
}
