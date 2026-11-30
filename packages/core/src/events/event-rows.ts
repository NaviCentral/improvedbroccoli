/**
 * The event grid's view (protocol `EventLiveView`), built from the latest fresh read, what the hub has pushed
 * and the pricing core's results. Pure: the clock, the hub's market info and the trades come in as inputs, so every rule here is
 * table-tested; the event service (event-live.ts) only gathers them.
 *
 * The order the pricing needs is kept by the caller: `infos` are taken from the hub after the read was handed to it
 * (`noteEventRead`), so a live value the read superseded isn't merged back (adapters.ts).
 */
import { DEFAULT_SETTINGS } from '@improvedbroccoli/protocol';
import type {
  AccountReadState,
  BasisValues,
  EventAccount,
  EventArbitrage,
  EventArbitrageSide,
  EventCoverage,
  EventDistribution,
  EventGridMarket,
  EventLiveView,
  EventOwner,
  EventProbabilitySource,
  ExpectedValueView,
  KellyView,
  SideValues,
  ValueFigure,
} from '@improvedbroccoli/protocol';
import { askOf, bidOf } from '../kalshi/quote-sides';
import type { PriceRange } from '../kalshi/types';
import { valueSettings, type ValueSettings } from '../settings-apply';
import type { LiveMarketInfo, LiveTrade } from '../live/hub';
import { feeInputsFrom, mergeLiveInfo, proofInputFrom } from '../pricing/adapters';
import { proveCoverage } from '../pricing/coverage';
import { bracketBins, strikeEnds, thresholdBins } from '../pricing/bins';
import { bookSums, fairProbabilities, type FairMethod, type FairProbabilities } from '../pricing/fair';
import { CENT_GRID, resolveFee, type Fee, type LiveFeeUpdate } from '../pricing/fees';
import { payoutTest } from '../pricing/payout';
import type { EventViewReads, PastResults } from '../pricing/reads';
import type { Resolutions } from '../pricing/resolutions';
import { thresholdDirection, thresholdView, type Distribution, type PreviewMarket, type ThresholdMarket } from '../pricing/threshold';
import { payoutWithheld, type NotProvenReason, type PayoutResult, type ProofKey, type ProofResult, type Valued, type WithheldReason } from '../pricing/types';
import type { LegMarket } from '../pricing/legs';
import { arbitrage, expectedValue, kelly, type Arbitrage, type ArbitrageSide, type Book, type MarketState, type PositionsState, type Side } from '../pricing/value';
import { livePricing, NO_LIVE, type HeldLive } from './live-pricing';

/**
 * The owner's value settings, as the view takes them (settings-apply.ts defines the type): the typed bankroll in money units (null:
 * Kalshi's portfolio value is used), the Kelly fraction (a share from 0 to 1), the spread threshold in price units, the reference
 * size in 0.01-contract units, and the interest rate the preview's interest figure uses (a share per year). They apply to every
 * event view at once.
 */
export type { ValueSettings };

/**
 * The defaults: no typed bankroll, a quarter Kelly, the 10 cent spread rule and one contract. The track record's snapshots
 * always use them. They are the protocol's `DEFAULT_SETTINGS`, through the same `valueSettings` the settings holder
 * uses, so the two cannot differ (settings-apply.ts has only type imports from the stores).
 */
export const DEFAULT_VALUE_SETTINGS: ValueSettings = valueSettings(DEFAULT_SETTINGS);

/** The two account reads Kelly needs, as the core's reader holds them (`positions.value` is `holdsAny` of the last good read). */
export interface AccountInput {
  portfolio: { state: AccountReadState; value: number | null; readAt: number | null };
  positions: { state: AccountReadState; value: boolean | null; readAt: number | null };
}

/** An account that was never read, with no read key: what the track record's snapshots pass, since they carry no value figures. */
export const NO_KEY_ACCOUNT: AccountInput = {
  portfolio: { state: 'no-key', value: null, readAt: null },
  positions: { state: 'no-key', value: null, readAt: null },
};

/** Net taker flow's window: the last 15 minutes. */
export const FLOW_WINDOW_MS = 15 * 60_000;

/** Weight of money reads this many levels each side. */
export const WOM_LEVELS = 5;

// ---- Net taker flow ------------------------------------------------------------------------------------------------------

/**
 * When a trade happened, in milliseconds: Kalshi's `tsMs`, else its `ts` in seconds, else when it arrived. Never after it arrived:
 * a clock of Kalshi's ahead of ours, or a wild time, would otherwise keep a trade in the window past its 15 minutes.
 */
export function tradeTimeMs(trade: Pick<LiveTrade, 'ts' | 'tsMs'>, arrivedMs: number): number {
  const t = trade.tsMs ?? (trade.ts !== null ? trade.ts * 1000 : arrivedMs);
  return Math.min(t, arrivedMs);
}

/**
 * One market's net taker flow: contracts bought by YES takers minus those bought by NO takers, over the last 15 minutes by trade
 * time. A trade with no taker side doesn't count. A trade exactly 15 minutes old has left the window.
 */
export class FlowWindow {
  private trades: { atMs: number; signed: number }[] = [];

  add(trade: Pick<LiveTrade, 'count' | 'takerSide' | 'ts' | 'tsMs'>, arrivedMs: number): void {
    if (trade.takerSide === null || !Number.isSafeInteger(trade.count) || trade.count <= 0) return;
    this.trades.push({ atMs: tradeTimeMs(trade, arrivedMs), signed: trade.takerSide === 'yes' ? trade.count : -trade.count });
  }

  /** Starts again: the trades counted so far may be missing others (a gap in the trade stream, a reconnect). */
  clear(): void {
    this.trades = [];
  }

  /** The net flow at `nowMs`, in 0.01-contract units; trades that have left the window are dropped. */
  net(nowMs: number): number {
    const from = nowMs - FLOW_WINDOW_MS;
    this.trades = this.trades.filter((t) => t.atMs > from);
    return this.trades.reduce((sum, t) => sum + t.signed, 0);
  }
}

/** How many seconds the flow covers: the time since it last started (the event's first read applied with the feed live, a gap in the trades, a reconnect), up to the window's 900. The service passes 0 while no read is in use, while the feed isn't live, and when the start was made while it wasn't. */
export function flowWindowSec(startedMs: number, nowMs: number): number {
  return Math.min(FLOW_WINDOW_MS / 1000, Math.max(0, Math.floor((nowMs - startedMs) / 1000)));
}

// ---- Weight of money -----------------------------------------------------------------------------------------------------

/**
 * Weight of money (provisional): the bids' size over the bids' and asks' size, the best 5 levels
 * each side. Null without a live book, or with both sides empty.
 */
export function weightOfMoney(book: Book): number | null {
  if (!book.live) return null;
  const top = (levels: Book['bids'], highestFirst: boolean): number =>
    [...levels]
      .sort((a, b) => (highestFirst ? b.price - a.price : a.price - b.price))
      .slice(0, WOM_LEVELS)
      .reduce((sum, l) => sum + l.qty, 0);
  const bids = top(book.bids, true);
  const asks = top(book.asks, false);
  return bids + asks === 0 ? null : bids / (bids + asks);
}

// ---- The pricing's results as the protocol carries them --------------------------------------------------------------------

const payoutWord = (p: PayoutResult): EventGridMarket['payout'] => (p.kind === 'pays-one-dollar' ? 'one-dollar' : p.kind === 'fraction' ? 'fraction' : 'unknown');

export function coverageView(proof: ProofResult): EventCoverage {
  return proof.kind === 'proven' ? { kind: 'proven' } : { kind: 'not-proven', reason: proof.reason };
}

function sideView(side: Valued<ArbitrageSide>): EventArbitrageSide {
  if (side.kind === 'withheld') return { kind: 'withheld', reason: side.reason };
  const { cost, payout, profit, flagged } = side.value;
  return { kind: 'value', cost, payout, profit, flagged };
}

export function arbitrageView(a: Valued<Arbitrage>, quantity: number): EventArbitrage {
  if (a.kind === 'withheld') return { kind: 'withheld', reason: a.reason };
  return { kind: 'value', quantity, yes: sideView(a.value.yes), no: sideView(a.value.no) };
}

// ---- Probabilities and the distribution ------------------------------------------------------------------------------------

/** One market's fair probabilities: YES's and NO's own (under worst-case NO is its own bound, never 1 minus YES). */
interface FairSides {
  yes: number;
  no: number;
}

/** The fair basis of the value figures: a proven bracket event's fair probabilities, or the core's word for why there are none. */
type FairBasis = { kind: 'value'; byTicker: ReadonlyMap<string, FairSides> } | { kind: 'withheld'; reason: WithheldReason };

/** Where an event's probabilities come from, what each market's is, and its distribution. */
interface Probabilities {
  source: EventProbabilitySource;
  /** By ticker; a market missing from it has none. */
  byTicker: ReadonlyMap<string, number>;
  /** What the value figures take as fair: only a proven bracket event has them, so a threshold ladder's reference prices (no margin removed) are not here. */
  fair: FairBasis;
  distribution: EventDistribution;
  /** The pricing core's own results, for the payoff preview: a proven bracket event's `fairProbabilities`, a threshold event's distribution; null for any other kind. */
  rawFair: Valued<FairProbabilities> | null;
  rawDistribution: Valued<Distribution> | null;
}

const NONE = new Map<string, number>();

/** The words the pricing core uses for "no number here". The protocol carries them as plain strings; typing them here keeps this file to the core's own. */
type NoneReason = NotProvenReason | WithheldReason;

/** `reason` is why the event shows none; `fairReason` is the fair basis's word, which is `not-proven` when the event isn't a proven bracket event (the fair gate's own word for it). */
function noProbabilities(
  reason: NoneReason,
  fairReason: WithheldReason,
  raw: Pick<Probabilities, 'rawFair' | 'rawDistribution'> = { rawFair: null, rawDistribution: null },
): Probabilities {
  return { source: { kind: 'none', reason }, byTicker: NONE, fair: { kind: 'withheld', reason: fairReason }, distribution: { kind: 'none', reason }, ...raw };
}

/**
 * The probabilities by the event's kind: fair probabilities by the event's chosen method on a proven bracket event, the
 * reference prices on a threshold event (no margin removed), none on any other. Every reason is the pricing core's own word: the
 * fair or ladder gate's `WithheldReason`, or the proof's `NotProvenReason`.
 *
 * `markets` are every market of the fresh read, with the same merged strikes, payouts and quotes the proof and the arbitrage flag
 * were given, so the three agree about which markets are priced and from which book.
 */
function probabilitiesOf(
  i: Pick<ViewInput, 'now' | 'onError' | 'method' | 'valueSettings'>,
  reads: EventViewReads,
  proof: ProofResult,
  markets: readonly ThresholdMarket[],
  skipped: number,
  mutuallyExclusive: boolean,
): Probabilities {
  if (reads.event.kind !== 'read') return noProbabilities('no-fresh-event-read', 'no-fresh-event-read');
  // The series row is read with the event; without one the core says `series-unknown`.
  const series = reads.series !== null && reads.series.kind === 'read' ? reads.series.readAt : null;
  const rows = { eventReadAt: reads.event.readAt, seriesReadAt: series, now: i.now };
  const failed = (what: string, err: unknown, raw: Pick<Probabilities, 'rawFair' | 'rawDistribution'>): Probabilities => {
    i.onError?.(what, err);
    return noProbabilities('input-invalid', 'input-invalid', raw);
  };
  const invalid: Valued<never> = { kind: 'withheld', reason: 'input-invalid' };

  if (proof.kind === 'proven') {
    let fair;
    try {
      fair = fairProbabilities({ rows, proof, markets, method: i.method, spreadThreshold: i.valueSettings.spreadThreshold });
    } catch (err) {
      return failed('fair probabilities', err, { rawFair: invalid, rawDistribution: null });
    }
    if (fair.kind === 'withheld') return noProbabilities(fair.reason, fair.reason, { rawFair: fair, rawDistribution: null });
    const byTicker = new Map(fair.value.markets.map((m) => [m.ticker, m.yes]));
    const sides = new Map<string, FairSides>(fair.value.markets.map((m) => [m.ticker, { yes: m.yes, no: m.no }]));
    // Worst-case's YES values are a per-side bound for trading and sum below 100%, so they are no forecast and can't be drawn as
    // bins: the distribution takes the power method's probabilities (which sum to 1) and says so with `method: 'power'`. The rows
    // keep worst-case. `fair.value.methods.power.probabilities` follows the order of `markets`, as `fair.value.markets` does.
    const binMethod: FairMethod = i.method === 'worst-case' ? 'power' : i.method;
    const forBins =
      i.method === 'worst-case' ? new Map(fair.value.markets.map((m, n) => [m.ticker, fair.value.methods.power.probabilities[n]])) : byTicker;
    // A market the fair result doesn't hold can't be given a probability (never an invented 0), so the bins can't be drawn. The gate
    // checked the proof covers these very markets, so this means the inputs disagree with it (the core's word for that: `not-proven`).
    const withP: Array<ThresholdMarket & { probability: number }> = [];
    for (const m of markets) {
      const probability = forBins.get(m.ticker);
      if (probability !== undefined) withP.push({ ...m, probability });
    }
    let distribution: EventDistribution;
    if (withP.length !== markets.length) distribution = { kind: 'none', reason: 'not-proven' satisfies NoneReason };
    else {
      const bins = bracketBins(withP);
      // The proof checked every market's bounds, so none missing here means the inputs disagree with it.
      distribution = bins === null ? { kind: 'none', reason: 'bounds-unknown' satisfies NoneReason } : { kind: 'value', adjusted: false, bins, method: binMethod };
    }
    return { source: { kind: 'fair', method: i.method }, byTicker, fair: { kind: 'value', byTicker: sides }, distribution, rawFair: fair, rawDistribution: null };
  }

  let view;
  try {
    view = thresholdView({ rows, mutuallyExclusive, skipped, markets, spreadThreshold: i.valueSettings.spreadThreshold });
  } catch (err) {
    return failed('threshold ladder', err, { rawFair: null, rawDistribution: invalid });
  }
  // Neither a proven bracket event nor a threshold ladder: the proof's own word for why there are none.
  if (view === null) return noProbabilities(proof.reason, 'not-proven');
  if (view.ladder.kind === 'withheld') return noProbabilities(view.ladder.reason, 'not-proven', { rawFair: null, rawDistribution: view.distribution });
  const byTicker = new Map<string, number>();
  for (const row of view.ladder.value) if (row.reference.kind === 'price') byTicker.set(row.ticker, row.reference.probability);
  let distribution: EventDistribution;
  if (view.distribution.kind === 'withheld') distribution = { kind: 'none', reason: view.distribution.reason };
  else {
    const bins = thresholdBins(view.distribution.value);
    distribution = bins === null ? { kind: 'none', reason: 'bounds-unknown' satisfies NoneReason } : { kind: 'value', adjusted: view.distribution.value.adjusted, bins };
  }
  // A ladder's reference prices have no margin removed, so they are no fair probabilities: the fair basis says `not-proven`.
  return { source: { kind: 'reference' }, byTicker, fair: { kind: 'withheld', reason: 'not-proven' }, distribution, rawFair: null, rawDistribution: view.distribution };
}

// ---- Expected value and Kelly --------------------------------------------

/** One basis's probabilities for one market, or the word for why it has none. */
type Basis = { yes: number; no: number } | { reason: string };

/** What every figure of a view shares: the settings, the event's fee, the positions read and the portfolio value. */
interface ValueContext {
  settings: ValueSettings;
  fee: Valued<Fee>;
  positions: PositionsState;
  /** The settings file has been read (`ViewInput.settingsRead`): when false, no figure that the settings size is shown. */
  settingsRead: boolean;
  /** The word Kelly gives when the core stops at the positions (`positions-not-yet-known`): the read's own state decides it. */
  positionsWord: 'no-read-key' | 'positions-failed' | 'positions-not-yet-known';
  /** Kalshi's portfolio value from a read that succeeded, money units; null otherwise (a failed refresh leaves no stale number standing in). */
  portfolioValue: number | null;
  onError: ViewInput['onError'];
}

const withheldFigure = <T,>(reason: string): ValueFigure<T> => ({ kind: 'withheld', reason });

/** Every figure of one side withheld for one reason; the probability shown is none. */
function withheldSide(reason: string): SideValues {
  return { probability: null, ev: withheldFigure(reason), kelly: withheldFigure(reason) };
}

/** The row's value before the figures are made: nothing shown. */
function noValue(): EventGridMarket['value'] {
  const basis = (): BasisValues => ({ yes: withheldSide('no-probability'), no: withheldSide('no-probability') });
  return { fair: basis(), mine: basis() };
}

/** The positions read as the pricing core takes it. A read that succeeded but holds no answer counts as failed; no read key is `failed` here and renamed on the result. */
function positionsStateOf(a: AccountInput['positions']): PositionsState {
  if (a.state === 'read') return a.value === null ? { kind: 'failed' } : { kind: 'read', holdsAny: a.value };
  return a.state === 'reading' ? { kind: 'in-flight' } : { kind: 'failed' };
}

/** Kelly's word for positions that aren't known: no read key, a read that failed (or answered nothing), or one still on its way. */
function positionsWordOf(a: AccountInput['positions']): ValueContext['positionsWord'] {
  if (a.state === 'no-key') return 'no-read-key';
  if (a.state === 'failed' || (a.state === 'read' && a.value === null)) return 'positions-failed';
  return 'positions-not-yet-known';
}

function valueContext(i: ViewInput, fee: Valued<Fee>): ValueContext {
  return {
    settings: i.valueSettings,
    fee,
    positions: positionsStateOf(i.account.positions),
    settingsRead: i.settingsRead,
    positionsWord: positionsWordOf(i.account.positions),
    portfolioValue: i.account.portfolio.state === 'read' ? i.account.portfolio.value : null,
    onError: i.onError,
  };
}

/**
 * The account as the view carries it: both reads as given, and the bankroll Kelly sizes against (the typed one always wins).
 * Until the settings file has been read there is no bankroll: the defaults would otherwise stand in for the owner's typed one.
 */
function accountView(i: ViewInput): EventAccount {
  const { portfolio, positions } = i.account;
  const typed = i.valueSettings.bankroll;
  const fromPortfolio = portfolio.state === 'read' ? portfolio.value : null;
  const bankroll: EventAccount['bankroll'] = !i.settingsRead
    ? null
    : typed !== null
      ? { source: 'typed', value: typed }
      : fromPortfolio !== null
        ? { source: 'portfolio', value: fromPortfolio }
        : null;
  return {
    settings: i.settingsRead ? 'read' : 'reading',
    portfolio: { state: portfolio.state, value: portfolio.value, readAt: portfolio.readAt },
    positions: { state: positions.state, holdsAny: positions.value, readAt: positions.readAt },
    bankroll,
  };
}

/** One side: expected value at the reference size and the Kelly size, each a figure or the pricing core's reason for none. */
function sideValues(c: ValueContext, market: MarketState, side: Side, probability: number): SideValues {
  // The settings size every figure here (the reference size, the fraction, the bankroll), so until they are read none is shown; the
  // probability is the owner's or the fair one and needs no setting.
  if (!c.settingsRead) return { probability, ev: withheldFigure('settings-not-read'), kelly: withheldFigure('settings-not-read') };
  let ev: ValueFigure<ExpectedValueView>;
  try {
    const r = expectedValue({ side, probability: { kind: 'value', value: probability }, market, fee: c.fee, quantity: c.settings.referenceSize, grid: CENT_GRID });
    // `price` is the average price paid for a contract, in price units: the fill's price in money units spread over its 0.01 contracts.
    // `percent` is the share of the cost as a percentage (5.41 for 5.41%).
    ev =
      r.kind === 'withheld'
        ? withheldFigure(r.reason)
        : { kind: 'value', value: { price: r.value.price / r.value.quantity, quantity: r.value.quantity, cost: r.value.cost, perContract: r.value.perContract, percent: r.value.shareOfCost * 100 } };
  } catch (err) {
    // The pricing refuses a setting it can't use (the settings are checked where they are saved, so this is a programming error).
    c.onError?.('expected value', err);
    ev = withheldFigure('input-invalid' satisfies WithheldReason);
  }

  let kellyFigure: ValueFigure<KellyView>;
  try {
    const r = kelly({
      side,
      probability: { kind: 'value', value: probability },
      market,
      fee: c.fee,
      referenceQuantity: c.settings.referenceSize,
      grid: CENT_GRID,
      positions: c.positions,
      typedBankroll: c.settings.bankroll,
      portfolioValue: c.portfolioValue,
      fraction: c.settings.kellyFraction,
    });
    if (r.kind === 'withheld') {
      // The core's gates run in its own order (edge, then positions, then bankroll). It says "not yet known" for a read still on its way
      // and for one that failed alike; the owner needs to hear "needs the read key" or "couldn't be read" where those are the case.
      const notKnown: WithheldReason = 'positions-not-yet-known';
      kellyFigure = withheldFigure(r.reason === notKnown ? c.positionsWord : r.reason);
    } else {
      const k = r.value;
      kellyFigure = {
        kind: 'value',
        value: { quantity: k.quantity, cost: k.cost, stake: k.stake, bankroll: k.bankroll, fullKelly: k.fullKelly, usedFraction: k.usedFraction, cappedByBook: k.cappedByBook },
      };
    }
  } catch (err) {
    c.onError?.('kelly', err);
    kellyFigure = withheldFigure('input-invalid' satisfies WithheldReason);
  }
  return { probability, ev, kelly: kellyFigure };
}

/**
 * Both sides on one basis. A market that doesn't pay $1 gets everything withheld, whatever its probability. A basis with
 * no probability for the market withholds every figure with its word. YES and NO each take their own probability.
 */
function basisValues(c: ValueContext, market: MarketState, basis: Basis): BasisValues {
  const payout = payoutWithheld([market.payout]);
  if (payout !== null) return { yes: withheldSide(payout), no: withheldSide(payout) };
  if ('reason' in basis) return { yes: withheldSide(basis.reason), no: withheldSide(basis.reason) };
  return { yes: sideValues(c, market, 'yes', basis.yes), no: sideValues(c, market, 'no', basis.no) };
}

/**
 * The owner's probability for a market as a basis: tenths of a percent as 0 to 1, NO as 1 minus YES; one that can't be used is
 * `input-invalid`, none is `no-probability`. While their file isn't `ready` the store holds no values, so the basis is withheld as
 * `owner-not-read` instead.
 */
function mineBasis(state: OwnerInput['state'], tenths: number | undefined): Basis {
  if (state !== 'ready') return { reason: 'owner-not-read' };
  if (tenths === undefined) return { reason: 'no-probability' };
  const yes = tenths / 1000;
  if (!Number.isFinite(yes) || yes < 0 || yes > 1) return { reason: 'input-invalid' satisfies WithheldReason };
  // Both from the integer: 1 - 0.7 is 0.30000000000000004.
  return { yes, no: (1000 - tenths) / 1000 };
}

// ---- The view ------------------------------------------------------------------------------------------------------------

/** What the owner's probabilities store says about one event, as `buildEventView` takes it. */
export interface OwnerInput {
  state: 'loading' | 'ready' | 'failed';
  method: FairMethod;
  notice?: EventOwner['notice'];
  /** By market ticker; a market missing from it has none. */
  values: ReadonlyMap<string, number>;
}

/** The protocol's `EventOwner`: the store's state goes through as it is, `loading` included. */
function ownerView(o: OwnerInput): EventOwner {
  const view: EventOwner = { state: o.state, method: o.method };
  if (o.notice !== undefined) view.notice = o.notice;
  return view;
}

export interface ViewInput {
  eventTicker: string;
  state: EventLiveView['state'];
  /** The latest fresh read that succeeded, or null before the first (with `not-found`, one from before the event went missing). */
  reads: EventViewReads | null;
  /** What the hub pushed per market; a market it hasn't pushed is taken as having said nothing. */
  held: ReadonlyMap<string, HeldLive>;
  /** `hub.marketInfo` per market, taken after the read was handed to the hub. */
  infos: ReadonlyMap<string, LiveMarketInfo>;
  /** Net taker flow per market, 0.01-contract units. */
  flows: ReadonlyMap<string, number>;
  flowWindowSec: number;
  /** The event's live fee updates, in the order received. */
  feeUpdates: readonly LiveFeeUpdate[];
  resolutions: Resolutions;
  /** The series' past results; null until read. */
  pastResults: PastResults | null;
  /** The tickers `created` messages named that no read has listed yet. */
  createdTickers: readonly string[];
  /** A session change that no read has caught up with yet: it voids the proof. */
  sessionChanged: boolean;
  /** The method that removes the margin from a proven bracket event's prices: the owner's choice for the event (`power` unless they chose another). The track record's snapshots always pass `power`. */
  method: FairMethod;
  /** The owner's side of the event: their file's state and notice, and their probabilities by market ticker, in tenths of a percent. */
  owner: OwnerInput;
  /** The owner's value settings; the track record's snapshots pass `DEFAULT_VALUE_SETTINGS`. */
  valueSettings: ValueSettings;
  /**
   * Whether the settings file has been read, so that `valueSettings` are the owner's and not the defaults standing in. When
   * false, every expected value and Kelly size, and an arbitrage flag that would give a value, are withheld as `settings-not-read`, and the bankroll is none.
   * The track record's snapshots pass true: they use the defaults on purpose.
   */
  settingsRead: boolean;
  /** The portfolio value and the event's positions, as last read. */
  account: AccountInput;
  /** The core's clock, Unix seconds. */
  now: number;
  /** Told when the pricing core throws (a programming error): the number it was for is withheld, and the rest of the view stands. */
  onError?: (what: string, err: unknown) => void;
}

/** The view before any read has succeeded: no rows, nothing proven or priced. */
function emptyView(i: ViewInput): EventLiveView {
  return {
    eventTicker: i.eventTicker,
    state: i.state,
    title: null,
    subTitle: null,
    seriesTicker: null,
    category: null,
    mutuallyExclusive: null,
    readAt: null,
    flowWindowSec: i.flowWindowSec,
    markets: [],
    bidSum: null,
    askSum: null,
    coverage: { kind: 'not-proven', reason: 'no-fresh-event-read' satisfies NotProvenReason },
    arbitrage: { kind: 'withheld', reason: 'no-fresh-event-read' satisfies WithheldReason },
    probability: { kind: 'none', reason: 'no-fresh-event-read' satisfies NoneReason },
    distribution: { kind: 'none', reason: 'no-fresh-event-read' satisfies NoneReason },
    owner: ownerView(i.owner),
    account: accountView(i),
  };
}

/** One market of the payoff context: `label` is the market's `yesSubTitle`, as on the grid row. */
export type PayoffMarket = LegMarket & PreviewMarket & { closeTs: number | null; label: string };

/** What the payoff preview needs of one event, built with its view from the same inputs. */
export interface PayoffContext {
  eventTicker: string;
  mutuallyExclusive: boolean;
  proof: ProofResult;
  /** Every market of the event, by ticker: the merged strikes and $1 test (for `previewOutcomes`), the state and tick bands (for `legsCost`; null while a live message marks them unreadable, and on a threshold ladder while the feed has reconnected since the event was read), its close time and its label. */
  markets: ReadonlyMap<string, PayoffMarket>;
  /** The tickers in the event read's order. */
  order: readonly string[];
  fee: Valued<Fee>;
  /** A proven bracket event's fair probabilities by the event's method (the raw `fairProbabilities` result); null when the event isn't a proven bracket event. */
  fair: Valued<FairProbabilities> | null;
  /** A threshold event's distribution (the raw `thresholdView` result); null when the event isn't a threshold event. */
  distribution: Valued<Distribution> | null;
  /** The owner's values, tenths of a percent, by ticker. */
  owner: ReadonlyMap<string, number>;
  /** The state of the owner's probabilities file: not `ready`, `owner` is empty and the owner's view is withheld as `owner-not-read`. */
  ownerState: OwnerInput['state'];
  /** The positions read's `holdsAny` when it is `read`, else null. */
  holdsAny: boolean | null;
  now: number;
}

/** The whole view, for callers that need nothing else (the snapshot builder). */
export function buildEventView(i: ViewInput): EventLiveView {
  return buildEventParts(i).view;
}

/**
 * The whole view. Rows follow the fresh read's order. Each market's $1 test runs on its row with the hub's live strikes on top and
 * the hub's unreadable marks; the coverage proof, the fee and the arbitrage flag get the same merged strikes, so the proof's keys
 * match the markets the flag is asked about (`proofCovers`).
 */
export function buildEventParts(i: ViewInput): { view: EventLiveView; payoff: PayoffContext | null } {
  const reads = i.reads;
  if (reads === null || reads.event.kind !== 'read') return { view: emptyView(i), payoff: null };
  const { event, markets } = reads.event.value;

  const rows: EventGridMarket[] = [];
  const states: (MarketState & ProofKey)[] = [];
  const quotes: { bid: number | null; ask: number | null }[] = [];
  const payouts = new Map<string, PayoutResult>();
  const priced: ThresholdMarket[] = [];
  const legMarkets = new Map<string, PayoffMarket>();
  for (const m of markets) {
    const info = i.infos.get(m.ticker);
    const merged = mergeLiveInfo(m, info);
    const payout = payoutTest(merged, info?.unreadable ?? []).result;
    payouts.set(m.ticker, payout);
    const held = i.held.get(m.ticker) ?? NO_LIVE;
    const p = livePricing(m, held, payout);
    quotes.push({ bid: p.quote.bid, ask: p.quote.ask });
    // A live message named the tick bands unreadable: they are unknown, and a typed price isn't checked against an earlier read's.
    const priceBands: readonly PriceRange[] | null = info?.unreadable.includes('price_ranges') ? null : (info?.priceRanges ?? m.priceRanges);
    legMarkets.set(m.ticker, {
      ...p.state,
      priceBands,
      ticker: m.ticker,
      label: m.yesSubTitle,
      strikeType: merged.strikeType,
      floorStrike: merged.floorStrike,
      capStrike: merged.capStrike,
      customStrike: merged.customStrike,
      unreadable: info?.unreadable ?? [],
      closeTs: info?.closeTs ?? m.closeTs,
    });
    states.push({ ...p.state, ticker: m.ticker, strikeType: merged.strikeType, floorStrike: merged.floorStrike, capStrike: merged.capStrike });
    const ends = strikeEnds({ strikeType: merged.strikeType, floorStrike: merged.floorStrike, capStrike: merged.capStrike, unreadable: info?.unreadable ?? [] });
    priced.push({
      ticker: m.ticker,
      strikeType: merged.strikeType,
      floorStrike: merged.floorStrike,
      capStrike: merged.capStrike,
      customStrike: merged.customStrike,
      unreadable: info?.unreadable ?? [],
      payout,
      quote: p.quote,
    });
    // The sides the ladder and the grid show and click: Kalshi's empty-side placeholders (a $0 bid, a $1 ask) are no price, as in the history bars.
    const shownBid = p.bestBid !== null && bidOf(p.bestBid.price) !== null ? p.bestBid : null;
    const shownAsk = p.bestAsk !== null && askOf(p.bestAsk.price) !== null ? p.bestAsk : null;
    rows.push({
      ticker: m.ticker,
      label: m.yesSubTitle,
      status: p.status,
      result: p.result,
      openTs: info?.openTs ?? m.openTs,
      closeTs: info?.closeTs ?? m.closeTs,
      yesBid: shownBid?.price ?? null,
      yesBidQty: shownBid?.qty ?? null,
      yesAsk: shownAsk?.price ?? null,
      yesAskQty: shownAsk?.qty ?? null,
      last: p.last,
      volume: held.quote?.volume ?? m.volume,
      openInterest: held.quote?.openInterest ?? m.openInterest,
      book: p.bookState,
      weightOfMoney: weightOfMoney(p.book),
      netTakerFlow: i.flows.get(m.ticker) ?? 0,
      payout: payoutWord(payout),
      probability: null,
      mine: i.owner.values.get(m.ticker) ?? null,
      value: noValue(),
      strikeLo: ends.lo,
      strikeHi: ends.hi,
    });
  }

  const proof = proveCoverage(proofInputFrom(reads, i.infos, payouts, i.resolutions, i.pastResults, i.createdTickers, i.sessionChanged, i.now));
  const fee = resolveFee(feeInputsFrom(reads, i.feeUpdates, i.now));
  let flag: EventArbitrage;
  try {
    // The cent grid until the account's is known. The flag is priced at the reference size the settings give;
    // until the settings are read the defaults stand in, and a flag that is withheld for its own reason
    // (the event not proven, unusable books, not enough size) keeps that reason; only a flag that would give a value is withheld as
    // `settings-not-read`, as the per-side figures do.
    flag = arbitrageView(arbitrage({ proof, markets: states, fee, quantity: i.valueSettings.referenceSize, grid: CENT_GRID }), i.valueSettings.referenceSize);
    if (!i.settingsRead && flag.kind === 'value') flag = { kind: 'withheld', reason: 'settings-not-read' };
  } catch (err) {
    i.onError?.('arbitrage', err);
    flag = { kind: 'withheld', reason: 'input-invalid' satisfies WithheldReason };
  }
  // A sum is shown only when every market has that side; a read that skipped a market, or a created market no read
  // lists yet, leaves one out, and a partial sum would look like a real overround. The prices are the pricing's own
  // (`quote`), so a market that isn't active on both the feed and the read adds none.
  const listed = new Set(markets.map((m) => m.ticker));
  const whole = reads.event.value.skipped === 0 && i.createdTickers.every((t) => listed.has(t));
  const sums = whole ? bookSums(quotes) : { bids: null, asks: null };
  const series = reads.series !== null && reads.series.kind === 'read' ? reads.series.value : null;

  // A created market no read lists yet is a market the ladder doesn't hold either, so it counts as one the read left out.
  const unlisted = i.createdTickers.filter((t) => !listed.has(t)).length;
  const probabilities = probabilitiesOf(i, reads, proof, priced, reads.event.value.skipped + unlisted, event.mutuallyExclusive);
  for (const row of rows) row.probability = probabilities.byTicker.get(row.ticker) ?? null;

  // Expected value and Kelly, on both bases. A bracket event's fair basis is its fair probabilities; a threshold ladder's reference
  // prices are no fair probabilities, so the fair basis is withheld there. Row n and state n are the same market.
  const context = valueContext(i, fee);
  rows.forEach((row, n) => {
    const state = states[n];
    if (state === undefined) return;
    const fairBasis: Basis =
      probabilities.fair.kind === 'value' ? (probabilities.fair.byTicker.get(row.ticker) ?? { reason: 'no-probability' }) : { reason: probabilities.fair.reason };
    row.value = { fair: basisValues(context, state, fairBasis), mine: basisValues(context, state, mineBasis(i.owner.state, i.owner.values.get(row.ticker))) };
  });

  const view: EventLiveView = {
    eventTicker: i.eventTicker,
    state: i.state,
    title: event.title,
    subTitle: event.subTitle || null,
    seriesTicker: event.seriesTicker,
    category: event.category || series?.category || null,
    mutuallyExclusive: event.mutuallyExclusive,
    readAt: reads.event.readAt,
    flowWindowSec: i.flowWindowSec,
    markets: rows,
    bidSum: sums.bids,
    askSum: sums.asks,
    coverage: coverageView(proof),
    arbitrage: flag,
    probability: probabilities.source,
    distribution: probabilities.distribution,
    owner: ownerView(i.owner),
    account: accountView(i),
  };
  // A threshold ladder has no proof for a feed gap to void, so while the feed has reconnected since the event was read, a step a live
  // message may have replaced is unknown: every market's bands are null. A bracket event's proof is voided by the gap.
  if (i.sessionChanged && thresholdDirection(event.mutuallyExclusive, priced) !== null) {
    for (const [ticker, m] of legMarkets) legMarkets.set(ticker, { ...m, priceBands: null });
  }
  const payoff: PayoffContext = {
    eventTicker: i.eventTicker,
    mutuallyExclusive: event.mutuallyExclusive,
    proof,
    markets: legMarkets,
    order: markets.map((m) => m.ticker),
    fee,
    fair: probabilities.rawFair,
    distribution: probabilities.rawDistribution,
    owner: i.owner.values,
    ownerState: i.owner.state,
    holdsAny: i.account.positions.state === 'read' ? i.account.positions.value : null,
    now: i.now,
  };
  return { view, payoff };
}
