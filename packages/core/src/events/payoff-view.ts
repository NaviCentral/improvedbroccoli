/**
 * The payoff preview of one event (protocol `PayoffView`): what a set of legs costs, what each outcome of the event pays
 * and settles at, and the odds of a profit under the market's view and under the owner's. Built from the event's pricing
 * inputs (`PayoffContext`, event-rows.ts) and the legs the owner picked, so it is rebuilt whenever either changes.
 *
 * The figures are withheld, in this order, when: the event isn't found (`event-not-found`, even with no legs, and then the view
 * sends no kind, no markets and no holdings, whatever the context holds); there is no fresh event read (`no-fresh-event-read`);
 * the event is neither a proven bracket nor a ladder (the proof's own reason, else `not-proven`, even with no legs, and then the
 * view still sends its markets, with a null kind); there are no legs (`no-legs`); a leg is on a ticker the event lacks
 * (`input-invalid`); or a step of the pricing core withholds. A refusal that is about one leg names it in `refusedLeg`.
 *
 * It joins the pricing core's pure pieces in order: the outcomes the legs are defined on (`previewOutcomes`), the cost and the
 * close-now value (`legsCost`), each outcome's payout and settle (`outcomePayoffs`, `payoffSummary`), the two probability views
 * (`marketOutcomeProbabilities`, `ownerOutcomeProbabilitiesWhenRead`) and the odds under each (`profitOdds`), and the interest a long
 * hold would earn, worked per order (`interestOnOrders`). A failing probability view withholds only its own odds, and a failing
 * close-now only its own figure. Pure: the clock, the settings and the event's state all come in.
 *
 * The preset cards (`presets`, built by `buildPresets`) are null with no specs, and withheld for the figures' first
 * three reasons (`event-not-found`, `no-fresh-event-read`, the event's unsupported reason), in the same order, but never for
 * `no-legs`: the cards need no legs, so they are built whatever the legs hold, even when the figures are withheld for them.
 * A fault while building the cards withholds only the cards, as `input-invalid`; the rest of the view is built as usual.
 */
import type { PayoffFigures, PayoffLeg, PayoffOutcome, PayoffPresetSpec, PayoffPresets, PayoffView, ValueFigure } from '@improvedbroccoli/protocol';
import { CENT_GRID } from '../pricing/fees';
import { legsCost } from '../pricing/legs';
import { marketOutcomeProbabilities } from '../pricing/outcome-probabilities';
import { ownerOutcomeProbabilitiesWhenRead } from '../pricing/owner-outcomes';
import { interestOnOrders, outcomePayoffs, payoffSummary, profitOdds, type OutcomePayoff } from '../pricing/payoff';
import { previewOutcomes, thresholdDirection, type PreviewMarket } from '../pricing/threshold';
import type { PayoffContext } from './event-rows';
import { buildPresets } from './payoff-presets';

export interface PayoffViewInput {
  eventTicker: string;
  /** The event's pricing inputs, or null when there is no fresh event read. */
  context: PayoffContext | null;
  /** The shared event's state: 'not-found' withholds the figures (`event-not-found`). */
  eventState: 'reading' | 'ready' | 'failed' | 'not-found';
  legs: readonly PayoffLeg[];
  /** The preset cards' settings: none means no cards (`PayoffView.presets` null). */
  presets: readonly PayoffPresetSpec[];
  /** A share per year: 0.035 is 3.5%. */
  interestRate: number;
  /** Whether the value settings were read (the rate is shown only then). */
  settingsRead: boolean;
}

const withheld = <T,>(reason: string): ValueFigure<T> => ({ kind: 'withheld', reason });

/** The figures' reason may be this view's own (`event-not-found`) or a proof's (`not-mutually-exclusive`), not only a pricing reason. */
type Figures = { kind: 'value'; value: PayoffFigures } | { kind: 'withheld'; reason: string; leg: number | null };

const fail = (reason: string, leg: number | null = null): Figures => ({ kind: 'withheld', reason, leg });

/** The preview of the legs on the event, or why there are no figures. */
export function buildPayoffView(input: PayoffViewInput): PayoffView {
  const { eventTicker } = input;
  const notFound = input.eventState === 'not-found';
  // A not-found event shows nothing of the event, whatever the context still holds.
  const context = notFound ? null : input.context;
  const legs = [...input.legs];
  const kind = context === null ? null : kindOf(context);
  const markets = context === null ? [] : context.order.map((ticker) => ({ ticker, label: context.markets.get(ticker)?.label ?? ticker }));
  const view = (figures: Figures): PayoffView => ({
    eventTicker,
    kind,
    legs,
    figures: figures.kind === 'value' ? { kind: 'value', value: figures.value } : withheld(figures.reason),
    refusedLeg: figures.kind === 'withheld' ? figures.leg : null,
    markets,
    holdsAny: context?.holdsAny ?? null,
    ownerState: context?.ownerState ?? 'ready',
    presets: presetsOf(input.presets, notFound, context, kind),
  });

  if (notFound) return view(fail('event-not-found'));
  if (context === null) return view(fail('no-fresh-event-read'));
  if (kind === null) return view(fail(unsupportedReason(context.proof)));
  if (legs.length === 0) return view(fail('no-legs'));
  return view(figuresOf(context, kind, legs, input.interestRate, input.settingsRead));
}

/**
 * The preset cards: null with no specs; withheld for the same reasons as the figures and in the same order, but
 * never for 'no-legs' (the cards need no legs); else the cards of `buildPresets`, which if it throws withholds only the cards as
 * 'input-invalid'. `context` is null for a not-found event.
 */
function presetsOf(
  specs: readonly PayoffPresetSpec[],
  notFound: boolean,
  context: PayoffContext | null,
  kind: 'bracket' | 'threshold' | null,
): ValueFigure<PayoffPresets> | null {
  if (specs.length === 0) return null;
  if (notFound) return withheld('event-not-found');
  if (context === null) return withheld('no-fresh-event-read');
  if (kind === null) return withheld(unsupportedReason(context.proof));
  try {
    return buildPresets(context, kind, specs);
  } catch {
    return withheld('input-invalid');
  }
}

/** Why an event has no kind: its proof's reason. A proven proof always gives 'bracket', so the other branch only narrows the type. */
function unsupportedReason(proof: PayoffContext['proof']) {
  return proof.kind === 'not-proven' ? proof.reason : ('not-proven' as const);
}

/** 'bracket' when the event is proven; 'threshold' when its markets make a ladder; else null, which the panel shows as "not supported". */
function kindOf(c: PayoffContext): 'bracket' | 'threshold' | null {
  if (c.proof.kind === 'proven') return 'bracket';
  const markets = c.order.flatMap((t) => c.markets.get(t) ?? []);
  return thresholdDirection(c.mutuallyExclusive, markets) === null ? null : 'threshold';
}

function figuresOf(c: PayoffContext, kind: 'bracket' | 'threshold', legs: readonly PayoffLeg[], interestRate: number, settingsRead: boolean): Figures {
  // 1. The outcomes. A leg on a ticker the event doesn't have can't be priced.
  const unknownLeg = legs.findIndex((l) => !c.markets.has(l.ticker));
  if (unknownLeg !== -1) return fail('input-invalid', unknownLeg);
  const legTickers = [...new Set(legs.map((l) => l.ticker))];
  const previewTickers = kind === 'bracket' ? [...c.order] : legTickers;
  const previewMarkets: PreviewMarket[] = [];
  for (const t of previewTickers) {
    const m = c.markets.get(t);
    if (m === undefined) return fail('input-invalid');
    previewMarkets.push(m);
  }
  const outcomes = previewOutcomes({
    proof: c.proof,
    mutuallyExclusive: c.mutuallyExclusive,
    markets: previewMarkets,
    eventMarkets: c.order.flatMap((t) => c.markets.get(t) ?? []),
  });
  if (outcomes.kind === 'withheld') return fail(outcomes.reason);

  // 2. The costs.
  const cost = legsCost({ legs, markets: c.markets, fee: c.fee, grid: CENT_GRID });
  if (cost.kind === 'withheld') return fail(cost.reason, cost.leg);
  const { orders, closeNow } = cost.value;
  const total = cost.value.cost;

  // 3. The payoffs.
  const payoffs = outcomePayoffs(outcomes.value, legs, total);
  const summary = payoffSummary(payoffs);

  // 4. The two views.
  const market = marketOutcomeProbabilities({ outcomes: outcomes.value, fair: kind === 'bracket' ? c.fair : null, distribution: kind === 'threshold' ? c.distribution : null });
  const mine = ownerOutcomeProbabilitiesWhenRead(c.ownerState, { outcomes: outcomes.value, kind, owner: c.owner, markets: previewTickers });
  const marketProbabilities = market.kind === 'value' ? market.probabilities : null;
  const mineProbabilities = mine.kind === 'value' ? mine.probabilities : null;

  const outcomeViews: PayoffOutcome[] = payoffs.map((p, i) => ({
    lower: p.range.lower,
    upper: p.range.upper,
    yes: p.yes,
    payout: p.payout,
    settle: p.settle,
    market: marketProbabilities?.[i] ?? null,
    mine: mineProbabilities?.[i] ?? null,
  }));

  const marketOdds = market.kind === 'value' ? profitOdds(payoffs, market.probabilities) : null;
  const mineOdds = mine.kind === 'value' ? profitOdds(payoffs, mine.probabilities) : null;

  // 5. Close now, and the interest.
  const closeNowFigure: PayoffFigures['closeNow'] =
    closeNow.kind === 'value' ? { kind: 'value', value: { ...closeNow.value, pnl: closeNow.value.value - total } } : withheld(closeNow.reason);

  return {
    kind: 'value',
    value: {
      outcomes: outcomeViews,
      orders: orders.map((o) => ({ ticker: o.ticker, side: o.side, quantity: o.quantity, typedPrice: o.typedPrice, price: o.price, feeBound: o.feeBound, cost: o.cost })),
      cost: total,
      closeNow: closeNowFigure,
      maxProfit: summary.maxProfit,
      maxLoss: summary.maxLoss,
      breakevens: summary.breakevens,
      market: oddsFigure(market.kind === 'withheld' ? market.reason : null, marketOdds, payoffs, market.kind === 'value' ? { source: market.source, method: market.method, adjusted: market.adjusted } : null),
      mine: oddsFigure(mine.kind === 'withheld' ? mine.reason : null, mineOdds, payoffs, mine.kind === 'value' ? { sumTenths: mine.sumTenths } : null),
      interest: settingsRead ? interest(c, orders, interestRate) : null,
    },
  };
}

/** The odds as a figure: the view's own withheld reason, else the odds with the view's extras, else `input-invalid` (the probabilities didn't suit the outcomes). */
function oddsFigure<E extends object>(reason: string | null, odds: { pProfit: number; expected: number; total: number } | null, payoffs: readonly OutcomePayoff[], extra: E | null): ValueFigure<{ pProfit: number; expected: number; total: number } & E> {
  if (reason !== null) return withheld(reason);
  if (odds === null || extra === null || payoffs.length === 0) return withheld('input-invalid');
  return { kind: 'value', value: { pProfit: odds.pProfit, expected: odds.expected, total: odds.total, ...extra } };
}

/** The interest on each order's cost to its own market's close, summed, for the orders whose close is more than 30 days away. */
function interest(c: PayoffContext, orders: readonly { ticker: string; cost: number }[], rate: number): PayoffFigures['interest'] {
  const estimate = interestOnOrders(
    orders.map((o) => ({ cost: o.cost, closeTs: c.markets.get(o.ticker)?.closeTs ?? null })),
    rate,
    c.now,
  );
  return estimate === null ? null : { days: estimate.days, amount: estimate.amount, rate };
}
