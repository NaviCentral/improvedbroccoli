/**
 * The preset cards of one event (protocol `PayoffPresets`): for each card's settings, the target on the event's outcome line,
 * its equivalent builds priced against the live books at the card's size, the cheapest, and the narrowing. Built from the same
 * pricing inputs as the payoff view (`PayoffContext`), and pure.
 *
 * The line is the event's whole outcome line (`previewOutcomes` with every market), with the market's probability of each outcome
 * (`marketOutcomeProbabilities`). Each build is priced as the view prices legs (`legsCost`, `outcomePayoffs`, `payoffSummary`,
 * `profitOdds` under the market's view and the owner's): a bracket event's on the whole line, a threshold ladder's on its own markets.
 * The builds of a target and their floors depend only on the line, so they are kept across ticks; a ladder build's own line is
 * worked once per update, however many cards and narrowing steps price it.
 */
import { MAX_PAYOFF_LEGS, type PayoffBuild, type PayoffBuildFigures, type PayoffLeg, type PayoffNarrowStep, type PayoffOdds, type PayoffPresetCard, type PayoffPresets, type PayoffPresetSpec, type ValueFigure } from '@improvedbroccoli/protocol';
import { CENT_GRID } from '../pricing/fees';
import { legsCost } from '../pricing/legs';
import { marketOutcomeProbabilities } from '../pricing/outcome-probabilities';
import { ownerOutcomeProbabilitiesWhenRead } from '../pricing/owner-outcomes';
import { outcomePayoffs, payoffSummary, profitOdds } from '../pricing/payoff';
import { buildFloor, candidateBuilds, inTarget, narrowRuns, resolveTarget, type PresetTarget } from '../pricing/presets';
import { previewOutcomes, thresholdDirection, type Direction, type Outcome, type PreviewMarket } from '../pricing/threshold';
import type { PayoffContext } from './event-rows';

const withheld = <T,>(reason: string): ValueFigure<T> => ({ kind: 'withheld', reason });

/** An outcome line and the two probability views over it: the event's whole line, worked once for every card, or a ladder build's own. */
interface Line {
  outcomes: readonly Outcome[];
  /** The market's probability of each outcome, or null when its view is withheld (`marketReason` says why). */
  market: readonly number[] | null;
  marketReason: string | null;
  /** The owner's probability of each outcome, or null when the view is withheld. */
  mine: readonly number[] | null;
  mineReason: string | null;
}

/** A candidate build that passes the shape check, with its floor. Depends only on the line, the kind, the target and the size. */
interface Built {
  legs: ReturnType<typeof candidateBuilds>[number];
  floor: number;
}

/**
 * The kept builds of each line, by its shape (`shapeOf`), then by kind, size and target. At most `MAX_LINES` lines, the least
 * recently priced dropped first; a line's builds are cleared when it holds `MAX_TARGETS` targets. A 300-market ladder's ten cards
 * ask for about 3,000 targets an update, and their narrowing steps move with the prices (2026-11-26).
 */
const structure = new Map<string, Map<string, Built[]>>();
const MAX_LINES = 20;
const MAX_TARGETS = 10_000;

/** One update's pass over an event's cards: what every card shares. */
interface Pass {
  c: PayoffContext;
  kind: 'bracket' | 'threshold';
  /** The event's whole line, worked once for all its cards. */
  line: Line;
  eventMarkets: readonly PreviewMarket[];
  /** The event's direction as `thresholdDirection` judges its markets, judged once per pass for every line. */
  direction: Direction | null;
  /** The line's kept builds (`structure`), looked up once per pass. */
  kept: Map<string, Built[]>;
  /** A ladder build's own line by its markets, in the order its legs name them, or why it can't be made: worked once per pass. */
  own: Map<string, Line | { reason: string }>;
}

/** A build with its legs, priced, or why it can't be (`leg` the index in its legs that is about, else null). */
interface Priced {
  legs: PayoffLeg[];
  result: { kind: 'value'; figures: PayoffBuildFigures } | { kind: 'withheld'; reason: string; leg: number | null };
}

/**
 * The cards for `specs` on an event the preview supports (`kind`), or why there are none (the line's own reason when the outcome
 * line can't be built). A card whose settings make no target is withheld as 'input-invalid'.
 */
export function buildPresets(c: PayoffContext, kind: 'bracket' | 'threshold', specs: readonly PayoffPresetSpec[]): ValueFigure<PayoffPresets> {
  // The line: every market of the event, a threshold ladder's too.
  const previewMarkets: PreviewMarket[] = [];
  for (const t of c.order) {
    const m = c.markets.get(t);
    if (m === undefined) return withheld('input-invalid');
    previewMarkets.push(m);
  }
  const direction = thresholdDirection(c.mutuallyExclusive, previewMarkets);
  const outcomes = previewOutcomes({ proof: c.proof, mutuallyExclusive: c.mutuallyExclusive, markets: previewMarkets, eventMarkets: previewMarkets, direction });
  if (outcomes.kind === 'withheld') return withheld(outcomes.reason);

  const line = lineOf(c, kind, outcomes.value, [...c.order]);
  const p: Pass = { c, kind, line, eventMarkets: previewMarkets, direction, kept: keptOf(shapeOf(outcomes.value)), own: new Map() };
  return {
    kind: 'value',
    value: {
      line: outcomes.value.map((o, i) => ({ lower: o.range.lower, upper: o.range.upper, market: line.market?.[i] ?? null })),
      cards: specs.map((spec) => cardOf(p, spec)),
    },
  };
}

/**
 * What the kept builds depend on of a line: every outcome's range and `yes` list, the tickers written once and the lists by their
 * place. A ladder's outcomes each name up to every market, so the tickers written out in every list ran to over a megabyte.
 */
function shapeOf(outcomes: readonly Outcome[]): string {
  const place = new Map<string, number>();
  for (const o of outcomes) for (const t of o.yes) if (!place.has(t)) place.set(t, place.size);
  return JSON.stringify([[...place.keys()], outcomes.map((o) => [o.range, o.yes.map((t) => place.get(t))])]);
}

/** The kept builds of the line with this shape, made the most recently priced; the least recently priced line goes past `MAX_LINES`. */
function keptOf(shape: string): Map<string, Built[]> {
  const kept = structure.get(shape) ?? new Map<string, Built[]>();
  structure.delete(shape);
  structure.set(shape, kept);
  if (structure.size > MAX_LINES) structure.delete(structure.keys().next().value!);
  return kept;
}

/** `outcomes` with the market's and the owner's probability of each (the owner's by the markets `tickers`, as the payoff view's). */
function lineOf(c: PayoffContext, kind: 'bracket' | 'threshold', outcomes: readonly Outcome[], tickers: readonly string[]): Line {
  const market = marketOutcomeProbabilities({ outcomes, fair: kind === 'bracket' ? c.fair : null, distribution: kind === 'threshold' ? c.distribution : null });
  const mine = ownerOutcomeProbabilitiesWhenRead(c.ownerState, { outcomes, kind, owner: c.owner, markets: [...tickers] });
  return {
    outcomes,
    market: market.kind === 'value' ? market.probabilities : null,
    marketReason: market.kind === 'withheld' ? market.reason : null,
    mine: mine.kind === 'value' ? mine.probabilities : null,
    mineReason: mine.kind === 'withheld' ? mine.reason : null,
  };
}

function cardOf(p: Pass, spec: PayoffPresetSpec): ValueFigure<PayoffPresetCard> {
  const target = resolveTarget(spec.kind, spec.from, spec.to, p.line.outcomes.length, p.line.market);
  if (target === null) return withheld('input-invalid');
  const builds = pricedBuilds(p, target, spec.quantity);

  // The narrowing: a target that is one run of more than one outcome.
  let narrowing: PayoffNarrowStep[] | null = null;
  if ((spec.kind === 'above' || spec.kind === 'below' || spec.kind === 'inside') && target.to > target.from) {
    narrowing = narrowRuns(target.from, target.to, p.line.market).map((run) => ({
      from: run.from,
      to: run.to,
      figures: narrowFigures(pricedBuilds(p, { from: run.from, to: run.to, invert: false }, spec.quantity)),
    }));
  }

  return {
    kind: 'value',
    value: {
      spec: { kind: spec.kind, from: target.from, to: target.to, quantity: spec.quantity },
      builds: builds.map(toBuild),
      cheapest: cheapestOf(builds),
      narrowing,
    },
  };
}

/** The candidate builds of a target that pass the shape check, in the order of `candidateBuilds`, kept across ticks. */
function builtOf(p: Pass, target: PresetTarget, quantity: number): Built[] {
  const key = `${p.kind}|${quantity}|${target.from}|${target.to}|${target.invert}`;
  let built = p.kept.get(key);
  if (built === undefined) {
    const { outcomes } = p.line;
    const wanted = inTarget(target, outcomes.length);
    built = [];
    for (const legs of candidateBuilds(p.kind, outcomes, wanted, quantity)) {
      const floor = buildFloor(outcomes, legs, wanted, quantity);
      if (floor !== null) built.push({ legs, floor });
    }
    if (p.kept.size >= MAX_TARGETS) p.kept.clear();
    p.kept.set(key, built);
  }
  return built;
}

/** The candidate builds of a target that pass the shape check, each priced, in the order of `candidateBuilds`. */
function pricedBuilds(p: Pass, target: PresetTarget, quantity: number): Priced[] {
  return builtOf(p, target, quantity).map((b) => {
    // A copy, so what a card hands on can't change the kept build.
    const legs: PayoffLeg[] = b.legs.map((l) => ({ ticker: l.ticker, side: l.side, quantity: l.quantity, price: null }));
    return { legs, result: priceBuild(p, legs, b.floor) };
  });
}

/**
 * One build's figures, priced as the payoff view prices legs (`figuresOf`), or why they can't be. A ladder's build is priced on its
 * own markets, a bracket event's on the whole line; one with more than `MAX_PAYOFF_LEGS` legs is withheld.
 */
function priceBuild(p: Pass, legs: PayoffLeg[], guaranteed: number): Priced['result'] {
  const { c } = p;
  if (legs.length > MAX_PAYOFF_LEGS) return { kind: 'withheld', reason: 'too-many-legs', leg: null };
  let line = p.line;
  if (p.kind === 'threshold') {
    const own = ownLine(p, [...new Set(legs.map((l) => l.ticker))]);
    if (!('outcomes' in own)) return { kind: 'withheld', reason: own.reason, leg: null };
    line = own;
  }
  const cost = legsCost({ legs, markets: c.markets, fee: c.fee, grid: CENT_GRID });
  if (cost.kind === 'withheld') return { kind: 'withheld', reason: cost.reason, leg: cost.leg };
  const total = cost.value.cost;
  const payoffs = outcomePayoffs(line.outcomes, legs, total);
  const summary = payoffSummary(payoffs);
  const odds = (probabilities: readonly number[] | null, reason: string | null): ValueFigure<PayoffOdds> => {
    if (probabilities === null) return withheld(reason ?? 'input-invalid');
    const o = profitOdds(payoffs, probabilities);
    return o === null ? withheld('input-invalid') : { kind: 'value', value: { pProfit: o.pProfit, expected: o.expected, total: o.total } };
  };
  return {
    kind: 'value',
    figures: {
      cost: total,
      guaranteed,
      net: total - guaranteed,
      maxProfit: summary.maxProfit,
      maxLoss: summary.maxLoss,
      market: odds(line.market, line.marketReason),
      mine: odds(line.mine, line.mineReason),
    },
  };
}

/** A ladder build's own line, on its markets `tickers`, or why it can't be made; worked once per pass for each list of markets. */
function ownLine(p: Pass, tickers: readonly string[]): Line | { reason: string } {
  const key = tickers.join('\n');
  let line = p.own.get(key);
  if (line === undefined) {
    line = ((): Line | { reason: string } => {
      const markets: PreviewMarket[] = [];
      for (const t of tickers) {
        const m = p.c.markets.get(t);
        if (m === undefined) return { reason: 'input-invalid' };
        markets.push(m);
      }
      const outcomes = previewOutcomes({ proof: p.c.proof, mutuallyExclusive: p.c.mutuallyExclusive, markets, eventMarkets: p.eventMarkets, direction: p.direction });
      return outcomes.kind === 'withheld' ? { reason: outcomes.reason } : lineOf(p.c, p.kind, outcomes.value, tickers);
    })();
    p.own.set(key, line);
  }
  return line;
}

function toBuild(b: Priced): PayoffBuild {
  return b.result.kind === 'value'
    ? { legs: b.legs, figures: { kind: 'value', value: b.result.figures }, refusedLeg: null }
    : { legs: b.legs, figures: withheld(b.result.reason), refusedLeg: b.result.leg };
}

/** The index of the priced build with the lowest `net` (the first on a tie), or null when none is priced. */
function cheapestOf(builds: readonly Priced[]): number | null {
  let best: number | null = null;
  let bestNet = Infinity;
  for (let i = 0; i < builds.length; i++) {
    const r = builds[i]!.result;
    if (r.kind === 'value' && r.figures.net < bestNet) {
      best = i;
      bestNet = r.figures.net;
    }
  }
  return best;
}

/** A narrowing step's figures: the cheapest priced build's, else the first build's reason, or 'input-invalid' when no build passes the shape check. */
function narrowFigures(builds: readonly Priced[]): PayoffNarrowStep['figures'] {
  const i = cheapestOf(builds);
  const b = i === null ? undefined : builds[i];
  if (b !== undefined && b.result.kind === 'value') {
    const f = b.result.figures;
    return { kind: 'value', value: { legs: b.legs.length, cost: f.cost, maxProfit: f.maxProfit, pProfit: f.market.kind === 'value' ? f.market.value.pProfit : null } };
  }
  const first = builds[0]?.result;
  return withheld(first !== undefined && first.kind === 'withheld' ? first.reason : 'input-invalid');
}
