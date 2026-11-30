/**
 * The synthetic Kalshi's second set (its `events` option): invented events with Kalshi's real shapes, so every feature built
 * on events has something real-shaped to test against. Only tests serve it: the app's simulated Kalshi (`kalshi-wiring.ts`) serves
 * the default set alone, and no switch turns this one on (the `IMPROVEDBROCCOLI_SYNTHETIC_EVENTS` these comments once named was never
 * read; checked 2026-11-27). Nothing here is Kalshi data, and no value comes from
 * a real market: tickers, names, IDs and prices are made up; the field names and shapes are Kalshi's
 * (docs.kalshi.com's OpenAPI and AsyncAPI descriptions, checked 2026-11-11).
 *
 * Everything here is a pure function of (seed, start, time): the same seed and start give the same markets, the same trades
 * at the same moments and prices, and the scripted changes at the same instants. So the REST fake (`SyntheticKalshi`) can
 * build this set on its own, and the WebSocket fake can build its own from the same
 * seed and start and agree with it, with no object or clock shared; the books' best levels are the REST quotes.
 *
 * What it holds (times in seconds after the start, `SCHEDULE`):
 * - **KXSYNHIGH**, a daily high with maker fees, three bracket events (MECNET, at most one YES):
 *   - FULL covers every whole degree: a `less` tail (cap only), four two-degree `between` brackets with inclusive caps, and
 *     a `greater` tail (floor only). Its YES asks sum a little over $1;
 *   - GAP is the same with one bracket missing, so it can't be proved to cover every outcome;
 *   - FILL lacks its middle bracket until `created` adds it at +240, and covers every outcome from then on;
 *   - PAST is a day that has settled (`finalized`, with `result`, `expiration_value`, `settlement_ts` and
 *     `settlement_value_dollars`), answering `status=settled`;
 *   - PAST1 to PAST12 are the twelve days before it, settled the same way (`SETTLED_DAYS`).
 *   Every KXSYNHIGH market carries the weather shape of `custom_strike`, `{ City, structured_city_id }` (metadata only).
 * - **KXSYNGAUGE**, a threshold ladder ("above X", DIRECNET, not mutually exclusive), prices falling as the strike rises, on
 *   the three-band `tapered_deci_cent` grid. Its top strike has a fee waiver, every market carries the index shape of
 *   `custom_strike`, `{ Index }`, the same on all of them because a ladder's markets measure one thing, and the
 *   series has an upcoming fee change. PREV, last week's event, has one market that is `determined` (not settled yet).
 * - **KXSYNCOIN**, crypto-style: `less`, `between` and `greater` markets with `custom_strike` `{"round_digits": "2"}` and
 *   bounds a cent under round numbers, which pay $1. The event has fee overrides; `event_fee_update` changes them at +360,
 *   announced by `GET /events/fee_changes`. PAST1 to PAST12 are the twelve days before it, settled in cents.
 * - **KXSYNLADDER** and **KXSYNESCAL**, an NFL-style ladder (two markets) and escalator (one, on the $0.0001 grid): `binary`
 *   and `custom`, with payout keys in `custom_strike`, so they pay a fraction. The escalator's close moves two hours later at
 *   +300 (`close_date_updated`). The ladder's figures (a cap of 250 and $0.004 a unit) are invented: they multiply to $1 and
 *   match no real series.
 * - **KXSYNQUICK**, two one-market events of a quick series: NOW closes at +180 and NEXT opens at +120 (`initialized`, so
 *   `GET /events?status=unopened` finds it). Kalshi sends no message for either, so only the REST status follows the times.
 * - **The settled days:** each bracket series has twelve settled events besides PAST, so a feature that needs at least
 *   10 settled events has them and a complete bracket event can be proven in synthetic mode. All settled within
 *   the last 13 days, after the REST fake's historical cutoff (30 days back), so the live tier
 *   (`GET /markets?series_ticker=…&status=settled`) holds them. They are defined after every other event, the next events
 *   included, so an event list without a status filter ends with them (the lists with `open` or `unopened` hold none of them);
 *   the market lists sort newest first by open time, so the settled days interleave in those.
 * - **The next events** (found with `GET /events?status=unopened`): events that have been listed
 *   but not opened, with the markets Kalshi shows for them (status `initialized`, no book, an open time ahead):
 *   - **KXSYNHIGH-DAY4 and KXSYNHIGH-DAY5** follow FILL: the same six brackets as FULL, opening later (+6 hours, +30 hours) and
 *     closing a day apart (+4 and +5 days);
 *   - **KXSYN15M** (`fifteen_min`), a coin threshold ladder of three `greater_or_equal` strikes: window W0 is open and closes at +10
 *     minutes, and W1 to W8 follow, each opening as the one before closes;
 *   - **KXSYNHOUR** (`hourly`), four brackets of a rate that cover every outcome: H0 is open and closes at +40 minutes, H1 to H5
 *     follow in the same way;
 *   - **KXSYNMONTH** (`monthly`), a three-strike "above" ladder: M0 is open and closes at +20 days, M1 to M3 follow.
 *   The REST fake lists the open and unopened ones in the order of their dates, as Kalshi does.
 * - **A market that isn't open** sends Kalshi's values for an empty book, not left-out fields (observed, 2026-11-11).
 * - **The account:** cash, two positions (one in KXSYNHIGH-FULL, one in KXSYNGAUGE), one fully exited position (in
 *   KXSYNHIGH-GAP, where the owner holds nothing else) and two liquidity programmes.
 */
import type { Raw } from './types';

const HOUR = 3600;
const DAY = 86400;
/** Each market can trade at most once in each slot of this many seconds. */
export const SLOT_SECONDS = 2;

/** When the second set's timed changes happen, in seconds after the start. */
export const SCHEDULE = {
  /** KXSYNQUICK-NEXT-T50 opens (Kalshi sends no message). */
  opens: 120,
  /** KXSYNQUICK-NOW-T50 closes (no message). */
  closes: 180,
  /** `created`: KXSYNHIGH-FILL-B72.5, the bracket that completes its event. */
  created: 240,
  /** `close_date_updated`: KXSYNESCAL-SYNAVSYNB-P1's close moves two hours later. */
  closeMoved: 300,
  /** `event_fee_update`: KXSYNCOIN-DAY's fee override changes. */
  feeUpdate: 360,
} as const;

/** How far the escalator's close moves at `SCHEDULE.closeMoved`. */
const CLOSE_MOVE = 2 * HOUR;

/**
 * How many settled days each bracket series (KXSYNHIGH, KXSYNCOIN) has besides KXSYNHIGH-PAST: a feature that needs
 * 10 distinct settled events has them, and two more leave a margin.
 */
export const SETTLED_DAYS = 12;

// ---- Deterministic noise ----------------------------------------------------------
// The same construction as synthetic.ts's, kept separate so the default set's code is untouched.

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function mix(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
}

/** Uniform in [0, 1). */
const unit = (a: number, b: number): number => mix(a, b) / 4294967296;

/** Smooth noise in [0, 1]: random knots every `every` units, joined by a smooth curve. */
function smooth(seed: number, x: number, every: number): number {
  const k = Math.floor(x / every);
  const f = (x - k * every) / every;
  const s = f * f * (3 - 2 * f);
  return unit(seed, k) * (1 - s) + unit(seed, k + 1) * s;
}

/** The standard normal distribution function (Abramowitz and Stegun 7.1.26, error under 1.5e-7). */
function phi(x: number): number {
  const t = 1 / (1 + (0.3275911 * Math.abs(x)) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp((-x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** UUID-shaped text, the same for the same seed and name: invented IDs that look like Kalshi's. */
function uuidOf(seed: number, name: string): string {
  const h = hashString(name);
  const hex = [mix(seed, h), mix(h, seed ^ 0x1234567), mix(seed ^ h, 0x89abcdef), mix(h ^ 0x5555, seed)]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${'89ab'[Number.parseInt(hex[16]!, 16) & 3]}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const iso = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
/** $0.0001 units as Kalshi's dollar text. */
const dollars = (units: number): string => (units / 10000).toFixed(4);
/** 0.01-contract units as Kalshi's count text. */
const count = (units: number): string => (units / 100).toFixed(2);

// ---- Tick grids --------------------------------------------------------------------

/** Kalshi's market status words (its OpenAPI, checked 2026-11-11), the ones the set uses. */
export type MarketStatus = 'initialized' | 'active' | 'closed' | 'determined' | 'finalized';

export type PriceLevelStructure = 'linear_cent' | 'tapered_deci_cent' | 'center_centi_edge_centi_cent';

interface Band {
  start: number;
  end: number;
  step: number;
}

/** Tick bands in $0.0001 units, as the fixed-point guide lists them (docs.kalshi.com, checked 2026-11-11). */
const BANDS: Record<PriceLevelStructure, Band[]> = {
  linear_cent: [{ start: 0, end: 10000, step: 100 }],
  tapered_deci_cent: [
    { start: 0, end: 1000, step: 10 },
    { start: 1000, end: 9000, step: 100 },
    { start: 9000, end: 10000, step: 10 },
  ],
  center_centi_edge_centi_cent: [{ start: 0, end: 10000, step: 1 }],
};

/** The highest price on the grid at or below `units`. */
export function floorToGrid(units: number, structure: PriceLevelStructure): number {
  const bands = BANDS[structure];
  const p = Math.round(units * 1e6) / 1e6;
  if (p <= 0) return 0;
  for (const b of bands) if (p < b.end) return b.start + Math.floor((p - b.start) / b.step) * b.step;
  return bands.at(-1)!.end;
}

/** The lowest price on the grid at or above `units`. */
export function ceilToGrid(units: number, structure: PriceLevelStructure): number {
  const bands = BANDS[structure];
  const p = Math.round(units * 1e6) / 1e6;
  if (p <= 0) return 0;
  for (const b of bands) if (p <= b.end) return b.start + Math.ceil((p - b.start) / b.step) * b.step;
  return bands.at(-1)!.end;
}

const priceRanges = (structure: PriceLevelStructure): Raw[] =>
  BANDS[structure].map((b) => ({ start: dollars(b.start), end: dollars(b.end), step: dollars(b.step) }));

// ---- The definitions --------------------------------------------------------------------

interface SeriesDef {
  ticker: string;
  title: string;
  category: string;
  frequency: string;
  feeType: string;
  /** A JSON number, as Kalshi sends it. */
  feeMultiplier: number;
}

interface EventDef {
  ticker: string;
  series: string;
  title: string;
  subTitle: string;
  mutuallyExclusive: boolean;
  collateral: 'MECNET' | 'DIRECNET' | '';
  strikeTs: number | null;
  listedTs: number;
  /** The quantity the event is about follows a smooth path: its centre, how far it swings, and how uncertain it is. */
  center: number;
  swing: number;
  sigma: number;
  feeOverride?: { type: string; multiplier: number };
  /** The scripted change to the override (`event_fee_update`). */
  feeUpdate?: { atTs: number; type: string | null; multiplier: number | null };
}

/**
 * How a market is priced: `range` is the chance that the event's quantity lands in [lo, hi] (a continuity-corrected
 * interval, so contiguous brackets sum to exactly 1); `payout` is what a fractional payout is worth at the market's own
 * statistic, which follows its own smooth path.
 */
type Pricing =
  | { kind: 'range'; lo: number; hi: number }
  | { kind: 'payout'; center: number; swing: number; value: (stat: number) => number };

interface MarketDef {
  ticker: string;
  event: EventDef;
  title: string;
  yesSubTitle: string;
  strikeType: 'greater' | 'greater_or_equal' | 'less' | 'between' | 'custom';
  floor?: number;
  cap?: number;
  customStrike?: Record<string, string>;
  listedTs: number;
  openTs: number;
  closeTs: number;
  /** The close after `SCHEDULE.closeMoved`, for the market whose close moves. */
  movedCloseTs?: number;
  canCloseEarly: boolean;
  structure: PriceLevelStructure;
  /** Half the quoted spread, $0.0001 units. */
  halfSpread: number;
  /** The chance of a trade in each slot. */
  activity: number;
  feeWaiverTs?: number;
  /**
   * A market that has been determined and, if `settledTs` isn't null, settled: the measure's value (its `expiration_value`),
   * and when each happened. The result follows from the value and the strike.
   */
  settle?: { value: number; determinedTs: number; settledTs: number | null };
  pricing: Pricing;
}

/** A trade of the second set. */
export interface SyntheticTrade {
  id: string;
  ticker: string;
  /** Unix milliseconds. */
  tsMs: number;
  /** $0.0001 units. */
  yesPrice: number;
  /** 0.01-contract units. */
  count: number;
  /** `yes` when the taker bought YES (it paid the ask), `no` when it bought NO (it hit the bid). */
  takerOutcomeSide: 'yes' | 'no';
}

/** The best bid and ask in YES terms, $0.0001 units. */
export interface Quote {
  bid: number;
  ask: number;
}

/** A scripted WebSocket message: sent once, at its time, to every `market_lifecycle_v2` subscription. */
export interface ScriptStep {
  atTs: number;
  type: 'market_lifecycle_v2' | 'event_fee_update';
  msg: Raw;
}

export interface EventSetOptions {
  /** Seeds every price, trade and size. Default 1. */
  seed?: number;
  /** Unix seconds: the instant the schedule hangs from. */
  startTs: number;
}

/**
 * The continuity-corrected interval a numeric market pays on, for a measure reported in steps of `res`: Kalshi's `less`
 * and `greater` are strict, `greater_or_equal` includes its floor, and `between` includes both bounds (docs/market-data.md).
 */
export function rangeOf(strikeType: 'less' | 'between' | 'greater' | 'greater_or_equal', floor: number | undefined, cap: number | undefined, res: number): { lo: number; hi: number } {
  if (strikeType === 'less') return { lo: -Infinity, hi: cap! - res / 2 };
  if (strikeType === 'greater') return { lo: floor! + res / 2, hi: Infinity };
  if (strikeType === 'greater_or_equal') return { lo: floor! - res / 2, hi: Infinity }; // the 15-minute series' word: the floor itself pays
  return { lo: floor! - res / 2, hi: cap! + res / 2 };
}

const RULES = "Synthetic rules: this market exists only in improvedbroccoli's test data.";
const SOURCES = [{ name: 'Synthetic Source', url: 'https://source.test' }];

/**
 * What a market that isn't open sends for its book: Kalshi's values for an empty one, not left-out fields (observed on the public
 * API, 2026-11-11). Not yet open: yes 0 to 0, no 1 to 1. Determined or closed: yes 0 to 1, with the NO side as its complement
 * (the NO values of a closed market are inferred; the observation gave the YES ones). Sizes are 0.
 */
function noBook(status: MarketStatus): Raw {
  const notYetOpen = status === 'initialized';
  return {
    yes_bid_dollars: '0.0000',
    yes_bid_size_fp: '0.00',
    yes_ask_dollars: notYetOpen ? '0.0000' : '1.0000',
    yes_ask_size_fp: '0.00',
    no_bid_dollars: notYetOpen ? '1.0000' : '0.0000',
    no_ask_dollars: '1.0000',
  };
}

export class SyntheticEventSet {
  readonly seed: number;
  readonly startTs: number;
  private readonly seriesDefs: SeriesDef[];
  private readonly eventDefs: EventDef[];
  private readonly marketDefs: MarketDef[];
  private readonly marketsByTicker = new Map<string, MarketDef>();
  private readonly eventsByTicker = new Map<string, EventDef>();
  /** The account: positions as Kalshi lists them, in $0.0001 and 0.01-contract units. */
  private readonly positionDefs: {
    ticker: string;
    /** Signed, 0.01-contract units; 0 for a position fully exited. */
    position: number;
    /** The remaining position's cost basis per contract, $0.0001 units. */
    cost: number;
    fees: string;
    /** Total spent trading the market, $0.0001 units; the remaining cost when not given. */
    traded?: number;
    /** Contracts traded, 0.01 units; the position's size when not given. */
    shares?: number;
    /** Locked-in profit and loss, $0.0001 units. */
    realized?: number;
  }[];

  constructor(opts: EventSetOptions) {
    this.seed = (opts.seed ?? 1) >>> 0;
    const S = Math.floor(opts.startTs);
    this.startTs = S;

    this.seriesDefs = [
      { ticker: 'KXSYNHIGH', title: 'Synthetic city high temperature', category: 'Climate and Weather', frequency: 'daily', feeType: 'quadratic_with_maker_fees', feeMultiplier: 1 },
      { ticker: 'KXSYNGAUGE', title: 'Synthetic gauge level', category: 'Economics', frequency: 'weekly', feeType: 'quadratic', feeMultiplier: 1 },
      { ticker: 'KXSYNCOIN', title: 'Synthetic coin price', category: 'Crypto', frequency: 'daily', feeType: 'quadratic', feeMultiplier: 1 },
      { ticker: 'KXSYNLADDER', title: 'Synthetic receiving yards ladder', category: 'Sports', frequency: 'custom', feeType: 'quadratic', feeMultiplier: 1 },
      { ticker: 'KXSYNESCAL', title: 'Synthetic receiving yards escalator', category: 'Sports', frequency: 'custom', feeType: 'quadratic', feeMultiplier: 0.5 },
      { ticker: 'KXSYNQUICK', title: 'Synthetic quick index', category: 'Financials', frequency: 'custom', feeType: 'quadratic', feeMultiplier: 1 },
      { ticker: 'KXSYN15M', title: 'Synthetic coin price, every 15 minutes', category: 'Crypto', frequency: 'fifteen_min', feeType: 'quadratic', feeMultiplier: 1 },
      { ticker: 'KXSYNHOUR', title: 'Synthetic hourly rate', category: 'Economics', frequency: 'hourly', feeType: 'quadratic', feeMultiplier: 1 },
      { ticker: 'KXSYNMONTH', title: 'Synthetic monthly gauge', category: 'Economics', frequency: 'monthly', feeType: 'quadratic', feeMultiplier: 1 },
    ];

    const events: EventDef[] = [];
    const markets: MarketDef[] = [];
    const event = (e: Omit<EventDef, 'listedTs'> & { listedTs?: number }): EventDef => {
      const def = { listedTs: S - 5 * DAY, ...e };
      events.push(def);
      return def;
    };
    type Life = Pick<MarketDef, 'listedTs' | 'openTs' | 'closeTs'>;

    // KXSYNHIGH: brackets over whole degrees. Bounds as Kalshi writes them: `less` 70 is 69° or below, `between` 70-71 holds
    // both, `greater` 77 is 78° or above.
    const city = { City: 'Synthetic City', structured_city_id: uuidOf(this.seed, 'city:Synthetic City') }; // the weather shape, metadata only
    const brackets = (e: EventDef, life: Life, list: { strike: 'less' | 'between' | 'greater'; floor?: number; cap?: number; life?: Partial<Life> }[]) => {
      for (const b of list) {
        const code = b.strike === 'between' ? `B${b.floor! + 0.5}` : `T${b.strike === 'less' ? b.cap! : b.floor!}`;
        const label = b.strike === 'less' ? `${b.cap! - 1}° or below` : b.strike === 'greater' ? `${b.floor! + 1}° or above` : `${b.floor!}° to ${b.cap!}°`;
        markets.push({
          ticker: `${e.ticker}-${code}`,
          event: e,
          title: `Will the synthetic city high be ${label} ${e.subTitle.toLowerCase()}?`,
          yesSubTitle: label,
          strikeType: b.strike,
          floor: b.floor,
          cap: b.cap,
          customStrike: city,
          ...life,
          ...b.life,
          canCloseEarly: false,
          structure: 'linear_cent',
          halfSpread: 50,
          activity: e.ticker.endsWith('FULL') ? 0.12 : 0.06,
          pricing: { kind: 'range', ...rangeOf(b.strike, b.floor, b.cap, 1) },
        });
      }
    };
    const full = event({
      ticker: 'KXSYNHIGH-FULL', series: 'KXSYNHIGH', title: 'Synthetic city high, day 1', subTitle: 'On day 1',
      mutuallyExclusive: true, collateral: 'MECNET', strikeTs: S + DAY, center: 73.5, swing: 2.5, sigma: 2,
    });
    const highLadder = [
      { strike: 'less' as const, cap: 70 },
      { strike: 'between' as const, floor: 70, cap: 71 },
      { strike: 'between' as const, floor: 72, cap: 73 },
      { strike: 'between' as const, floor: 74, cap: 75 },
      { strike: 'between' as const, floor: 76, cap: 77 },
      { strike: 'greater' as const, floor: 77 },
    ];
    brackets(full, { listedTs: S - 2 * DAY - HOUR, openTs: S - 2 * DAY, closeTs: S + DAY }, highLadder);
    const gap = event({
      ticker: 'KXSYNHIGH-GAP', series: 'KXSYNHIGH', title: 'Synthetic city high, day 2', subTitle: 'On day 2',
      mutuallyExclusive: true, collateral: 'MECNET', strikeTs: S + 2 * DAY, center: 73, swing: 2.5, sigma: 2,
    });
    brackets(gap, { listedTs: S - DAY - HOUR, openTs: S - DAY, closeTs: S + 2 * DAY }, highLadder.filter((b) => b.floor !== 72));
    const fill = event({
      ticker: 'KXSYNHIGH-FILL', series: 'KXSYNHIGH', title: 'Synthetic city high, day 3', subTitle: 'On day 3',
      mutuallyExclusive: true, collateral: 'MECNET', strikeTs: S + 3 * DAY, center: 72.5, swing: 1.5, sigma: 1.5,
    });
    brackets(fill, { listedTs: S - 13 * HOUR, openTs: S - 12 * HOUR, closeTs: S + 3 * DAY }, [
      { strike: 'less', cap: 72 },
      { strike: 'between', floor: 72, cap: 73, life: { listedTs: S + SCHEDULE.created, openTs: S + SCHEDULE.created } },
      { strike: 'greater', floor: 73 },
    ]);
    // A day that has settled: the high came in at 73, so only the 72-73 bracket paid. Determined an hour after the close, settled
    // eight hours after that.
    const past = event({
      ticker: 'KXSYNHIGH-PAST', series: 'KXSYNHIGH', title: 'Synthetic city high, day 0', subTitle: 'On day 0',
      mutuallyExclusive: true, collateral: 'MECNET', strikeTs: S - 14 * HOUR, listedTs: S - 4 * DAY - HOUR, center: 73, swing: 0, sigma: 2,
    });
    brackets(past, { listedTs: S - 4 * DAY - HOUR, openTs: S - 4 * DAY, closeTs: S - 14 * HOUR }, highLadder);
    for (const m of markets) if (m.event === past) m.settle = { value: 73, determinedTs: S - 13 * HOUR, settledTs: S - 5 * HOUR };

    // KXSYNGAUGE: "above X", prices falling as the strike rises, on a grid with finer ticks near both edges.
    const gauge = event({
      ticker: 'KXSYNGAUGE-WEEK', series: 'KXSYNGAUGE', title: 'Synthetic gauge this week', subTitle: 'This week',
      mutuallyExclusive: false, collateral: 'DIRECNET', strikeTs: S + 4 * DAY, center: 300, swing: 80, sigma: 90,
    });
    for (const strike of [100, 200, 300, 400, 500]) {
      const late = strike === 500; // listed a day ago, with a fee waiver for its first days
      markets.push({
        ticker: `KXSYNGAUGE-WEEK-T${strike}`,
        event: gauge,
        title: `Will the synthetic gauge be above ${strike} this week?`,
        yesSubTitle: `Above ${strike}`,
        strikeType: 'greater',
        floor: strike,
        listedTs: late ? S - DAY - HOUR : S - 3 * DAY - HOUR,
        openTs: late ? S - DAY : S - 3 * DAY,
        closeTs: S + 4 * DAY,
        canCloseEarly: false,
        structure: 'tapered_deci_cent',
        halfSpread: 50,
        activity: 0.08,
        ...(late ? { feeWaiverTs: S + 2 * DAY } : {}),
        customStrike: { Index: 'Synthetic Gauge Index' }, // the index shape, the same on every market so the gauge stays a ladder
        pricing: { kind: 'range', ...rangeOf('greater', strike, undefined, 1) },
      });
    }
    // Last week's event: its one market has been determined (below 300) but not settled yet.
    const prev = event({
      ticker: 'KXSYNGAUGE-PREV', series: 'KXSYNGAUGE', title: 'Synthetic gauge last week', subTitle: 'Last week',
      mutuallyExclusive: false, collateral: 'DIRECNET', strikeTs: S - 6 * HOUR, listedTs: S - 7 * DAY - HOUR, center: 287, swing: 0, sigma: 90,
    });
    markets.push({
      ticker: 'KXSYNGAUGE-PREV-T300',
      event: prev,
      title: 'Will the synthetic gauge be above 300 last week?',
      yesSubTitle: 'Above 300',
      strikeType: 'greater',
      floor: 300,
      listedTs: S - 7 * DAY - HOUR,
      openTs: S - 7 * DAY,
      closeTs: S - 6 * HOUR,
      canCloseEarly: false,
      structure: 'tapered_deci_cent',
      halfSpread: 50,
      activity: 0.08,
      customStrike: { Index: 'Synthetic Gauge Index' },
      settle: { value: 287, determinedTs: S - 3 * HOUR, settledTs: null },
      pricing: { kind: 'range', ...rangeOf('greater', 300, undefined, 1) },
    });

    // KXSYNCOIN: a price measured in cents (`round_digits` 2), `between` and `greater` bounds a cent under a round number and
    // the `less` bound on one, as Kalshi writes crypto events. Pays $1; the event carries fee overrides.
    const coin = event({
      ticker: 'KXSYNCOIN-DAY', series: 'KXSYNCOIN', title: 'Synthetic coin price today', subTitle: 'Today at 5pm',
      mutuallyExclusive: true, collateral: 'MECNET', strikeTs: S + 20 * HOUR, center: 95000, swing: 3500, sigma: 2500,
      feeOverride: { type: 'quadratic', multiplier: 0.5 },
      feeUpdate: { atTs: S + SCHEDULE.feeUpdate, type: 'quadratic', multiplier: 0 },
    });
    // A helper, so the settled days have the same four markets; `when` ends each title.
    const coinMarkets = (e: EventDef, life: Life, when: string) => {
      for (const m of [
        { code: 'T90000', strike: 'less' as const, cap: 90000, label: 'Below $90,000' },
        { code: 'B92500', strike: 'between' as const, floor: 90000, cap: 94999.99, label: '$90,000 to $94,999.99' },
        { code: 'B97500', strike: 'between' as const, floor: 95000, cap: 99999.99, label: '$95,000 to $99,999.99' },
        { code: 'T99999.99', strike: 'greater' as const, floor: 99999.99, label: '$100,000 or above' },
      ]) {
        markets.push({
          ticker: `${e.ticker}-${m.code}`,
          event: e,
          title: `Will the synthetic coin be ${m.label.replace(/^B/, 'b')} ${when}?`,
          yesSubTitle: m.label,
          strikeType: m.strike,
          floor: m.floor,
          cap: m.cap,
          customStrike: { round_digits: '2' },
          ...life,
          canCloseEarly: true,
          structure: 'linear_cent',
          halfSpread: 50,
          activity: 0.15,
          pricing: { kind: 'range', ...rangeOf(m.strike, m.floor, m.cap, 0.01) },
        });
      }
    };
    coinMarkets(coin, { listedTs: S - DAY - HOUR, openTs: S - DAY, closeTs: S + 20 * HOUR }, 'today at 5pm');

    // KXSYNLADDER and KXSYNESCAL: NFL-style payout markets. `binary` and `custom`, with the payout keys docs/market-data.md lists
    // (structured target IDs, `scalar_payout_type`, `scalar_floor`, ...): they pay a fraction, not $1.
    const team = uuidOf(this.seed, 'team:Synthetic A');
    const gameLife = { listedTs: S - 2 * DAY - HOUR, openTs: S - 2 * DAY, closeTs: S + DAY };
    const ladder = event({
      ticker: 'KXSYNLADDER-SYNAVSYNB', series: 'KXSYNLADDER', title: 'Synthetic A at Synthetic B: receiving yards ladder', subTitle: 'Synthetic A at Synthetic B',
      mutuallyExclusive: false, collateral: '', strikeTs: S + DAY, center: 0, swing: 0, sigma: 1,
    });
    for (const p of [
      { code: 'P1', name: 'Synthetic Player One', center: 60 },
      { code: 'P2', name: 'Synthetic Player Two', center: 45 },
    ]) {
      markets.push({
        ticker: `KXSYNLADDER-SYNAVSYNB-${p.code}`,
        event: ladder,
        title: `${p.name}: receiving yards ladder`,
        yesSubTitle: p.name,
        strikeType: 'custom',
        customStrike: {
          football_player: uuidOf(this.seed, `player:${p.name}`),
          football_team: team,
          scalar_payout_type: 'capped_centicent',
          scalar_floor: '0',
          scalar_cap: '250',
          'Payout Per Unit': '$0.004',
          statistic: 'receiving yards',
        },
        ...gameLife,
        canCloseEarly: true,
        structure: 'linear_cent',
        halfSpread: 50,
        activity: 0.03,
        pricing: { kind: 'payout', center: p.center, swing: 20, value: (y) => (Math.min(250, Math.max(0, y)) * 40) / 10000 },
      });
    }
    const escalator = event({
      ticker: 'KXSYNESCAL-SYNAVSYNB', series: 'KXSYNESCAL', title: 'Synthetic A at Synthetic B: receiving yards escalator', subTitle: 'Synthetic A at Synthetic B',
      mutuallyExclusive: false, collateral: '', strikeTs: S + DAY, center: 0, swing: 0, sigma: 1,
    });
    markets.push({
      ticker: 'KXSYNESCAL-SYNAVSYNB-P1',
      event: escalator,
      title: 'Synthetic Player One: receiving yards escalator',
      yesSubTitle: 'Synthetic Player One',
      strikeType: 'custom',
      customStrike: {
        football_player: uuidOf(this.seed, 'player:Synthetic Player One'),
        football_team: team,
        scalar_payout_type: 'capped_centicent',
        scalar_floor: '0',
        scalar_cap: '150',
        'Payout Per Unit': 'Pays (yards / 150) cubed, floored to $0.0001, up to $1.00 at 150 yards',
        statistic: 'receiving yards',
        'Payout formula': 'floor((s / 150)^exponent, 0.0001)',
        exponent: '3',
        scalar_step: '1',
        s: 'the receiving yards of the player named',
        y: 'yards',
      },
      ...gameLife,
      movedCloseTs: gameLife.closeTs + CLOSE_MOVE,
      canCloseEarly: true,
      structure: 'center_centi_edge_centi_cent',
      halfSpread: 15,
      activity: 0.02,
      pricing: { kind: 'payout', center: 70, swing: 25, value: (y) => Math.floor((Math.min(150, Math.max(0, y)) / 150) ** 3 * 10000) / 10000 },
    });

    // KXSYNQUICK: a quick series whose current event closes and next event opens a few minutes in.
    for (const q of [
      { code: 'NOW', title: 'Synthetic quick index, this window', life: { listedTs: S - 20 * 60, openTs: S - 12 * 60, closeTs: S + SCHEDULE.closes } },
      { code: 'NEXT', title: 'Synthetic quick index, next window', life: { listedTs: S - 13 * 60, openTs: S + SCHEDULE.opens, closeTs: S + SCHEDULE.opens + 15 * 60 } },
    ]) {
      const e = event({
        ticker: `KXSYNQUICK-${q.code}`, series: 'KXSYNQUICK', title: q.title, subTitle: q.code === 'NOW' ? 'This window' : 'Next window',
        mutuallyExclusive: false, collateral: '', strikeTs: q.life.closeTs, center: 50, swing: 1.5, sigma: 1, listedTs: q.life.listedTs,
      });
      markets.push({
        ticker: `KXSYNQUICK-${q.code}-T50`,
        event: e,
        title: `Will the synthetic quick index be above 50.00 at the end of the ${q.code === 'NOW' ? 'window' : 'next window'}?`,
        yesSubTitle: 'Above 50.00',
        strikeType: 'greater',
        floor: 50,
        ...q.life,
        canCloseEarly: false,
        structure: 'linear_cent',
        halfSpread: 50,
        activity: 0.25,
        pricing: { kind: 'range', ...rangeOf('greater', 50, undefined, 0.01) },
      });
    }

    // The next events: listed but not opened, so `status=unopened` has something to list. They come after
    // every event above and before the settled days, so no existing event moves in any list.
    // KXSYNHIGH-DAY4 and DAY5: FULL's brackets again, for the days after FILL. They open later and close a day apart.
    for (const d of [
      { code: 'DAY4', day: 4, openAfter: 6 * HOUR },
      { code: 'DAY5', day: 5, openAfter: 30 * HOUR },
    ]) {
      const e = event({
        ticker: `KXSYNHIGH-${d.code}`, series: 'KXSYNHIGH', title: `Synthetic city high, day ${d.day}`, subTitle: `On day ${d.day}`,
        mutuallyExclusive: true, collateral: 'MECNET', strikeTs: S + d.day * DAY, listedTs: S - 6 * HOUR, center: 73, swing: 2, sigma: 2,
      });
      brackets(e, { listedTs: S - 6 * HOUR, openTs: S + d.openAfter, closeTs: S + d.day * DAY }, highLadder);
    }
    // KXSYN15M: a coin price in 15-minute windows, "at or above" three strikes (`greater_or_equal`, as the real series says). W0 is
    // open; W1 to W8 are ahead, each opening as the one before closes, so one opens every 15 minutes of a session.
    for (let k = 0; k <= 8; k++) {
      const close = S + 10 * 60 + k * 15 * 60;
      const life = { listedTs: Math.min(close - 15 * 60, S) - HOUR, openTs: close - 15 * 60, closeTs: close };
      const e = event({
        ticker: `KXSYN15M-W${k}`, series: 'KXSYN15M', title: `Synthetic coin price, window ${k}`, subTitle: `Window ${k}`,
        mutuallyExclusive: false, collateral: 'DIRECNET', strikeTs: close, listedTs: life.listedTs, center: 95000, swing: 250, sigma: 250,
      });
      for (const strike of [94750, 95000, 95250]) {
        markets.push({
          ticker: `${e.ticker}-T${strike}`,
          event: e,
          title: `Will the synthetic coin be at or above $${strike.toLocaleString('en-US')} at the end of window ${k}?`,
          yesSubTitle: `$${strike.toLocaleString('en-US')} or above`,
          strikeType: 'greater_or_equal',
          floor: strike,
          ...life,
          canCloseEarly: false,
          structure: 'linear_cent',
          halfSpread: 50,
          activity: 0.2,
          pricing: { kind: 'range', ...rangeOf('greater_or_equal', strike, undefined, 1) },
        });
      }
    }
    // KXSYNHOUR: a rate in whole units, four brackets that cover every outcome. H0 is open; H1 to H5 are ahead.
    for (let k = 0; k <= 5; k++) {
      const close = S + 40 * 60 + k * HOUR;
      const life = { listedTs: Math.min(close - HOUR, S) - HOUR, openTs: close - HOUR, closeTs: close };
      const e = event({
        ticker: `KXSYNHOUR-H${k}`, series: 'KXSYNHOUR', title: `Synthetic hourly rate, hour ${k}`, subTitle: `Hour ${k}`,
        mutuallyExclusive: true, collateral: 'MECNET', strikeTs: close, listedTs: life.listedTs, center: 49.5, swing: 1, sigma: 1.5,
      });
      for (const b of [
        { code: 'T48', strike: 'less' as const, cap: 48, label: '47 or below' },
        { code: 'B48.5', strike: 'between' as const, floor: 48, cap: 49, label: '48 to 49' },
        { code: 'B50.5', strike: 'between' as const, floor: 50, cap: 51, label: '50 to 51' },
        { code: 'T51', strike: 'greater' as const, floor: 51, label: '52 or above' },
      ]) {
        markets.push({
          ticker: `${e.ticker}-${b.code}`,
          event: e,
          title: `Will the synthetic hourly rate be ${b.label} in hour ${k}?`,
          yesSubTitle: b.label,
          strikeType: b.strike,
          floor: b.floor,
          cap: b.cap,
          ...life,
          canCloseEarly: false,
          structure: 'linear_cent',
          halfSpread: 50,
          activity: 0.1,
          pricing: { kind: 'range', ...rangeOf(b.strike, b.floor, b.cap, 1) },
        });
      }
    }
    // KXSYNMONTH: a gauge read once a month, "above" three strikes. M0 is open; M1 to M3 follow it, 30 days apart.
    for (let k = 0; k <= 3; k++) {
      const close = S + 20 * DAY + k * 30 * DAY;
      const life = { listedTs: Math.min(close - 30 * DAY, S) - DAY, openTs: close - 30 * DAY, closeTs: close };
      const e = event({
        ticker: `KXSYNMONTH-M${k}`, series: 'KXSYNMONTH', title: `Synthetic monthly gauge, month ${k}`, subTitle: `Month ${k}`,
        mutuallyExclusive: false, collateral: 'DIRECNET', strikeTs: close, listedTs: life.listedTs, center: 200, swing: 30, sigma: 40,
      });
      for (const strike of [150, 200, 250]) {
        markets.push({
          ticker: `${e.ticker}-T${strike}`,
          event: e,
          title: `Will the synthetic monthly gauge be above ${strike} in month ${k}?`,
          yesSubTitle: `Above ${strike}`,
          strikeType: 'greater',
          floor: strike,
          ...life,
          canCloseEarly: false,
          structure: 'linear_cent',
          halfSpread: 50,
          activity: 0.04,
          pricing: { kind: 'range', ...rangeOf('greater', strike, undefined, 1) },
        });
      }
    }

    // The settled days (SETTLED_DAYS), after every other event so those keep their order in every list. Each is
    // shaped like its series' current event; its value is set below, once its markets exist.
    const settledDays: { e: EventDef; closeTs: number; perUnit: number; settledAfter: number }[] = [];
    for (let k = 1; k <= SETTLED_DAYS; k++) {
      // KXSYNHIGH, day -k, on PAST's hours: listed 3 days 11 hours before its close, determined an hour after it, settled eight
      // hours after that.
      const close = S - 14 * HOUR - k * DAY;
      const life = { listedTs: close - 3 * DAY - 11 * HOUR, openTs: close - 3 * DAY - 10 * HOUR, closeTs: close };
      const e = event({
        ticker: `KXSYNHIGH-PAST${k}`, series: 'KXSYNHIGH', title: `Synthetic city high, day -${k}`, subTitle: `On day -${k}`,
        mutuallyExclusive: true, collateral: 'MECNET', strikeTs: close, listedTs: life.listedTs, center: 73.5, swing: 2.5, sigma: 2,
      });
      brackets(e, life, highLadder);
      settledDays.push({ e, closeTs: close, perUnit: 1, settledAfter: 9 * HOUR });
    }
    for (let k = 1; k <= SETTLED_DAYS; k++) {
      // KXSYNCOIN, 5pm k days before today's, on its hours; determined an hour after the close, settled an hour after that.
      const close = S + 20 * HOUR - k * DAY;
      const life = { listedTs: close - 45 * HOUR, openTs: close - 44 * HOUR, closeTs: close };
      const e = event({
        ticker: `KXSYNCOIN-PAST${k}`, series: 'KXSYNCOIN', title: `Synthetic coin price, day -${k}`, subTitle: `Day -${k} at 5pm`,
        mutuallyExclusive: true, collateral: 'MECNET', strikeTs: close, listedTs: life.listedTs, center: 95000, swing: 3500, sigma: 2500,
      });
      coinMarkets(e, life, `on day -${k} at 5pm`);
      settledDays.push({ e, closeTs: close, perUnit: 100, settledAfter: 2 * HOUR });
    }
    for (const d of settledDays) {
      const value = this.settledValue(d.e, d.closeTs, d.perUnit);
      for (const m of markets) if (m.event === d.e) m.settle = { value, determinedTs: d.closeTs + HOUR, settledTs: d.closeTs + d.settledAfter };
    }

    // Each market trades a little more or less than its siblings, so their volumes differ.
    for (const m of markets) m.activity *= 0.7 + 0.6 * unit(this.hash(m.ticker), 0);
    this.eventDefs = events;
    this.marketDefs = markets;
    for (const e of events) this.eventsByTicker.set(e.ticker, e);
    for (const m of markets) this.marketsByTicker.set(m.ticker, m);
    this.positionDefs = [
      { ticker: 'KXSYNHIGH-FULL-B72.5', position: 1000, cost: 3100, fees: '0.150000' },
      { ticker: 'KXSYNGAUGE-WEEK-T300', position: -500, cost: 5500, fees: '0.086625' },
      // Fully exited: nothing left, but money was made. The owner holds nothing else in this event.
      { ticker: 'KXSYNHIGH-GAP-B74.5', position: 0, cost: 0, fees: '0.210000', traded: 62_000, shares: 2000, realized: 14_200 },
    ];
  }

  // ---- Lookups -------------------------------------------------------------------------

  private hash(name: string): number {
    return mix(this.seed, hashString(name));
  }

  /**
   * A settled day's measure (its `expiration_value`): drawn from the event's own distribution at its close, the one its prices
   * showed then (`fairOf`), so they were fair; and on the series' grid, `perUnit` steps a unit (1 for whole degrees, 100 for
   * cents). The event's brackets cover every grid value, so exactly one of them pays.
   */
  private settledValue(e: EventDef, closeTs: number, perUnit: number): number {
    const h = this.hash(`settled:${e.ticker}`);
    const z = Math.sqrt(-2 * Math.log(1 - unit(h, 1))) * Math.cos(2 * Math.PI * unit(h, 2)); // a standard normal draw (Box-Muller)
    const mu = e.center + e.swing * this.path(e.ticker, closeTs);
    return Math.round((mu + e.sigma * z) * perUnit) / perUnit;
  }

  /** True for every market of the set, including one not created yet. */
  has(ticker: string): boolean {
    return this.marketsByTicker.has(ticker);
  }

  hasEvent(eventTicker: string): boolean {
    return this.eventsByTicker.has(eventTicker);
  }

  private def(ticker: string): MarketDef {
    const m = this.marketsByTicker.get(ticker);
    if (!m) throw new Error(`not in the second set: ${ticker}`);
    return m;
  }

  /** The market exists in Kalshi's answers from its listing on (the created market from `SCHEDULE.created`). */
  exists(ticker: string, ts: number): boolean {
    const m = this.marketsByTicker.get(ticker);
    return m !== undefined && ts >= m.listedTs;
  }

  /** Every market that exists at `ts`, in the set's order (events in turn, strikes ascending). */
  marketTickers(ts: number): string[] {
    return this.marketDefs.filter((m) => ts >= m.listedTs).map((m) => m.ticker);
  }

  /** The event's date (`strike_date`, Unix seconds); null when it has none. Throws for an event not in the set. */
  strikeTs(eventTicker: string): number | null {
    const e = this.eventsByTicker.get(eventTicker);
    if (!e) throw new Error(`not in the second set: ${eventTicker}`);
    return e.strikeTs;
  }

  eventTickers(): string[] {
    return this.eventDefs.map((e) => e.ticker);
  }

  seriesTickers(): string[] {
    return this.seriesDefs.map((s) => s.ticker);
  }

  eventOf(ticker: string): string {
    return this.def(ticker).event.ticker;
  }

  seriesOfEvent(eventTicker: string): string | undefined {
    return this.eventsByTicker.get(eventTicker)?.series;
  }

  openTs(ticker: string): number {
    return this.def(ticker).openTs;
  }

  /** When the market was listed (Kalshi's `created_time`), which orders the settled lists. */
  createdTs(ticker: string): number {
    return this.def(ticker).listedTs;
  }

  /** When the market settled, if it had by `ts` (Kalshi's `settlement_ts`, which `min_settled_ts` filters by); null before that. */
  settledTs(ticker: string, ts: number): number | null {
    const m = this.def(ticker);
    return m.settle && m.settle.settledTs !== null && ts >= m.settle.settledTs ? m.settle.settledTs : null;
  }

  /** The close as known at `ts`: it moves at `SCHEDULE.closeMoved` for the market whose close moves. */
  closeTs(ticker: string, ts: number): number {
    return this.closeOf(this.def(ticker), ts);
  }

  private closeOf(m: MarketDef, ts: number): number {
    return m.movedCloseTs !== undefined && ts >= this.startTs + SCHEDULE.closeMoved ? m.movedCloseTs : m.closeTs;
  }

  /**
   * Kalshi's response word: `initialized` before the open, `active` until the close, `closed` after it, and for a market
   * that has a result, `determined` from its determination and `finalized` from its settlement.
   */
  status(ticker: string, ts: number): MarketStatus {
    return this.statusOf(this.def(ticker), ts);
  }

  private statusOf(m: MarketDef, ts: number): MarketStatus {
    if (ts < m.openTs) return 'initialized';
    if (m.settle && ts >= m.settle.determinedTs) return m.settle.settledTs !== null && ts >= m.settle.settledTs ? 'finalized' : 'determined';
    return ts >= this.closeOf(m, ts) ? 'closed' : 'active';
  }

  /** What a market with a result paid on: `yes` when the measure's value falls where the strike pays, else `no`. */
  private resultOf(m: MarketDef): 'yes' | 'no' {
    const p = m.pricing;
    if (p.kind !== 'range' || m.settle === undefined) throw new Error(`no result for ${m.ticker}`);
    return m.settle.value >= p.lo && m.settle.value <= p.hi ? 'yes' : 'no';
  }

  isActive(ticker: string, ts: number): boolean {
    const m = this.marketsByTicker.get(ticker);
    return m !== undefined && ts >= m.listedTs && this.statusOf(m, ts) === 'active';
  }

  /** The last metadata change at or before `ts` (Kalshi's `updated_time`; scheduled opens and closes don't count). */
  updatedTs(ticker: string, ts: number): number {
    const m = this.def(ticker);
    const moved = this.startTs + SCHEDULE.closeMoved;
    if (m.settle && ts >= m.settle.determinedTs) return m.settle.settledTs !== null && ts >= m.settle.settledTs ? m.settle.settledTs : m.settle.determinedTs;
    return m.movedCloseTs !== undefined && ts >= moved ? moved : m.listedTs;
  }

  /** The last change to an event's own metadata at or before `ts` (its fee override moves at the scripted time). */
  eventUpdatedTs(eventTicker: string, ts: number): number {
    const e = this.eventsByTicker.get(eventTicker);
    if (!e) throw new Error(`not in the second set: ${eventTicker}`);
    return e.feeUpdate && ts >= e.feeUpdate.atTs ? e.feeUpdate.atTs : e.listedTs;
  }

  /** True when one of the event's markets, among those that exist at `ts`, closes after `after` (Unix seconds). */
  closesAfter(eventTicker: string, ts: number, after: number): boolean {
    return this.marketDefs.some((m) => m.event.ticker === eventTicker && ts >= m.listedTs && this.closeOf(m, ts) > after);
  }

  // ---- Prices ---------------------------------------------------------------------------

  /** A smooth path in [-1, 1]: a slow drift plus a faster wobble, so a session shows movement. */
  private path(name: string, ts: number): number {
    const h = this.hash(name);
    return 0.75 * (2 * smooth(h, ts, 1800) - 1) + 0.25 * (2 * smooth(h ^ 0x5bd1e995, ts, 150) - 1);
  }

  /** The fair YES price in [0, 1]. Brackets of one event share its path, so their prices sum to 1 across a full ladder. */
  fair(ticker: string, ts: number): number {
    return this.fairOf(this.def(ticker), ts);
  }

  private fairOf(m: MarketDef, ts: number): number {
    if (m.pricing.kind === 'payout') return m.pricing.value(m.pricing.center + m.pricing.swing * this.path(m.ticker, ts));
    const e = m.event;
    const mu = e.center + e.swing * this.path(e.ticker, ts);
    return phi((m.pricing.hi - mu) / e.sigma) - phi((m.pricing.lo - mu) / e.sigma);
  }

  /** The best bid and ask: the fair price less and plus half a spread, on the market's grid, kept inside it. */
  quote(ticker: string, ts: number): Quote {
    return this.quoteOf(this.def(ticker), ts);
  }

  private quoteOf(m: MarketDef, ts: number): Quote {
    const bands = BANDS[m.structure];
    const lowest = bands[0]!.step;
    const highest = 10000 - bands.at(-1)!.step;
    const fair = this.fairOf(m, ts) * 10000;
    let bid = Math.min(highest, Math.max(lowest, floorToGrid(fair - m.halfSpread, m.structure)));
    let ask = Math.min(highest, Math.max(lowest, ceilToGrid(fair + m.halfSpread, m.structure)));
    if (ask <= bid) {
      if (bid >= highest) bid = floorToGrid(highest - 0.5, m.structure);
      ask = ceilToGrid(bid + 0.5, m.structure);
    }
    return { bid, ask };
  }

  /** The resting size at a price: changes every few seconds, the same for both fakes at the same instant. 0.01-contract units. */
  private sizeAt(m: MarketDef, price: number, ts: number): number {
    return 100 * (1 + Math.floor(unit(this.hash(m.ticker) ^ price, Math.floor(ts / 7)) * 40));
  }

  /** The order book in YES terms (the NO side as asks, as with `use_yes_price`): six levels a side, empty unless the market is open. */
  book(ticker: string, ts: number): { yes: [number, number][]; no: [number, number][] } {
    const m = this.def(ticker);
    if (!this.isActive(ticker, ts)) return { yes: [], no: [] };
    const q = this.quoteOf(m, ts);
    const bands = BANDS[m.structure];
    const lowest = bands[0]!.step;
    const highest = 10000 - bands.at(-1)!.step;
    const yes: [number, number][] = [];
    const no: [number, number][] = [];
    for (let p = q.bid, i = 0; i < 6 && p >= lowest; i++, p = floorToGrid(p - 0.5, m.structure)) yes.push([p, this.sizeAt(m, p, ts)]);
    for (let p = q.ask, i = 0; i < 6 && p <= highest; i++, p = ceilToGrid(p + 0.5, m.structure)) no.push([p, this.sizeAt(m, p, ts)]);
    return { yes, no };
  }

  // ---- Trades -------------------------------------------------------------------------------

  /** The trade in one slot, if any: at the ask when the taker buys YES, at the bid when it buys NO. */
  trade(ticker: string, slot: number): SyntheticTrade | null {
    return this.tradeOf(this.def(ticker), slot);
  }

  private tradeOf(m: MarketDef, slot: number): SyntheticTrade | null {
    const t = slot * SLOT_SECONDS;
    if (t < m.openTs || t + SLOT_SECONDS > this.closeOf(m, t)) return null;
    const h = this.hash(m.ticker);
    if (unit(h, slot) >= m.activity) return null;
    const tsMs = t * 1000 + Math.floor(unit(h ^ 0x2f6b, slot) * SLOT_SECONDS * 1000);
    const q = this.quoteOf(m, tsMs / 1000);
    const yes = unit(h ^ 0x7a31, slot) < 0.5;
    const whole = 1 + Math.floor(unit(h ^ 0x1c4d, slot) * 20);
    const fraction = unit(h ^ 0x3e9f, slot) < 0.125 ? 50 : 0; // now and then a fractional count, as Kalshi allows
    return {
      id: uuidOf(this.seed, `${m.ticker}:${slot}`),
      ticker: m.ticker,
      tsMs,
      yesPrice: yes ? q.ask : q.bid,
      count: whole * 100 + fraction,
      takerOutcomeSide: yes ? 'yes' : 'no',
    };
  }

  /** Every trade at or after `fromTs` and before `toTs` (Unix seconds), oldest first. */
  trades(ticker: string, fromTs: number, toTs: number): SyntheticTrade[] {
    const m = this.def(ticker);
    const out: SyntheticTrade[] = [];
    const first = Math.floor(Math.max(fromTs, m.openTs) / SLOT_SECONDS);
    const last = Math.ceil(Math.min(toTs, Math.max(m.closeTs, m.movedCloseTs ?? 0)) / SLOT_SECONDS);
    for (let slot = first; slot <= last; slot++) {
      const tr = this.tradeOf(m, slot);
      if (tr && tr.tsMs >= fromTs * 1000 && tr.tsMs < toTs * 1000) out.push(tr);
    }
    return out;
  }

  /**
   * The last trade at or before `ts` (Unix seconds, may be fractional), looking back up to three days, from the market's last
   * close on when `ts` is later (a market that settled long ago still has its last price).
   */
  lastTrade(ticker: string, ts: number): SyntheticTrade | null {
    const m = this.def(ticker);
    ts = Math.min(ts, Math.max(m.closeTs, m.movedCloseTs ?? 0));
    const stop = Math.max(Math.floor(m.openTs / SLOT_SECONDS), Math.floor(ts / SLOT_SECONDS) - (3 * DAY) / SLOT_SECONDS);
    for (let slot = Math.floor(ts / SLOT_SECONDS); slot >= stop; slot--) {
      const tr = this.tradeOf(m, slot);
      if (tr && tr.tsMs <= ts * 1000) return tr;
    }
    return null;
  }

  /**
   * Contracts traded between two times: an ACTIVITY ESTIMATE from the trade rate, not the sum of `trades()` (an exact count
   * would mean walking every slot), so a market's volume and its own trades don't add up exactly. 0.01 units.
   */
  volume(ticker: string, fromTs: number, toTs: number): number {
    const m = this.def(ticker);
    const from = Math.max(fromTs, m.openTs);
    const to = Math.min(toTs, this.closeOf(m, toTs));
    return to <= from ? 0 : Math.round((m.activity * (to - from)) / SLOT_SECONDS) * 1056;
  }

  openInterest(ticker: string): number {
    return 100 * (200 + (this.hash(ticker) % 5000));
  }

  // ---- Kalshi's JSON ------------------------------------------------------------------------

  rawSeries(ticker: string, ts: number): Raw | null {
    const s = this.seriesDefs.find((x) => x.ticker === ticker);
    if (!s) return null;
    const change = this.seriesChanges().find((c) => c.series_ticker === ticker && Date.parse(c.scheduled_ts as string) / 1000 <= ts && Date.parse(c.scheduled_ts as string) / 1000 > this.startTs);
    return {
      ticker: s.ticker,
      frequency: s.frequency,
      title: s.title,
      category: s.category,
      categories: [s.category],
      tags: ['Synthetic'],
      settlement_sources: SOURCES,
      contract_url: `https://source.test/contracts/${s.ticker}`,
      contract_terms_url: `https://source.test/terms/${s.ticker}.pdf`,
      fee_type: change ? change.fee_type : s.feeType,
      fee_multiplier: change ? change.fee_multiplier : s.feeMultiplier,
      additional_prohibitions: [],
      volume_fp: count(100 * (10_000 + (this.hash(s.ticker) % 90_000))),
      last_updated_ts: iso(this.startTs - 7 * DAY),
      exchange_index: 0,
    };
  }

  /** The event's fee override as of `ts`: the scripted change takes effect at its time. */
  private feeOverrideAt(e: EventDef, ts: number): { type: string | null; multiplier: number | null } | null {
    if (e.feeUpdate && ts >= e.feeUpdate.atTs) return { type: e.feeUpdate.type, multiplier: e.feeUpdate.multiplier };
    return e.feeOverride ? { type: e.feeOverride.type, multiplier: e.feeOverride.multiplier } : null;
  }

  /** `nested` puts the markets inside the event, as `with_nested_markets=true` does. */
  rawEvent(eventTicker: string, ts: number, nested?: Raw[]): Raw | null {
    const e = this.eventsByTicker.get(eventTicker);
    if (!e) return null;
    const fee = this.feeOverrideAt(e, ts);
    const updated = this.eventUpdatedTs(eventTicker, ts);
    return {
      event_ticker: e.ticker,
      series_ticker: e.series,
      title: e.title,
      sub_title: e.subTitle,
      category: this.seriesDefs.find((s) => s.ticker === e.series)?.category ?? '',
      exchange_index: 0,
      mutually_exclusive: e.mutuallyExclusive,
      collateral_return_type: e.collateral,
      strike_date: e.strikeTs === null ? null : iso(e.strikeTs),
      strike_period: '',
      settlement_sources: SOURCES,
      last_updated_ts: iso(updated),
      // Both left out when unset (omitempty); null clears an override.
      ...(fee && fee.type !== null ? { fee_type_override: fee.type } : {}),
      ...(fee && fee.multiplier !== null ? { fee_multiplier_override: fee.multiplier } : {}),
      ...(nested ? { markets: nested } : {}),
    };
  }

  rawMarket(ticker: string, ts: number): Raw | null {
    const m = this.marketsByTicker.get(ticker);
    if (!m || ts < m.listedTs) return null;
    const status = this.statusOf(m, ts);
    const close = this.closeOf(m, ts);
    const live = status === 'active';
    const q = live ? this.quoteOf(m, ts) : null;
    const book = live ? this.book(ticker, ts) : null;
    const decided = status === 'determined' || status === 'finalized';
    const last = this.lastTrade(ticker, ts);
    const before = ts - DAY;
    const qBefore = before >= m.openTs && before < close ? this.quoteOf(m, before) : null;
    const lastBefore = before >= m.openTs ? this.lastTrade(ticker, before) : null;
    const expected = close + 3 * HOUR;
    const latest = close + 7 * DAY;
    return {
      ticker: m.ticker,
      event_ticker: m.event.ticker,
      market_type: 'binary',
      title: m.title,
      subtitle: '',
      yes_sub_title: m.yesSubTitle,
      no_sub_title: m.yesSubTitle,
      created_time: iso(m.listedTs),
      updated_time: iso(this.updatedTs(ticker, ts)),
      open_time: iso(m.openTs),
      close_time: iso(close),
      expected_expiration_time: iso(expected),
      expiration_time: iso(latest),
      latest_expiration_time: iso(latest),
      settlement_timer_seconds: 300,
      status,
      ...(q && book
        ? {
            yes_bid_dollars: dollars(q.bid),
            yes_bid_size_fp: count(book.yes[0]![1]),
            yes_ask_dollars: dollars(q.ask),
            yes_ask_size_fp: count(book.no[0]![1]),
            no_bid_dollars: dollars(10000 - q.ask),
            no_ask_dollars: dollars(10000 - q.bid),
          }
        : noBook(status)),
      // REST's last price is the trade as of now; the WebSocket fake (when it's copied) sends a slot's trades once the slot has
      // ended, so REST can lead it by up to a slot (2 s) and a tick (0.4 s), about 2.4 s.
      last_price_dollars: dollars(last?.yesPrice ?? 0),
      volume_fp: count(this.volume(ticker, m.openTs, ts)),
      volume_24h_fp: count(this.volume(ticker, ts - DAY, ts)),
      result: decided ? this.resultOf(m) : '',
      can_close_early: m.canCloseEarly,
      // A market that has not opened can hold no positions, so its open interest is zero (the others' is made up).
      open_interest_fp: count(status === 'initialized' ? 0 : this.openInterest(ticker)),
      notional_value_dollars: '1.0000',
      previous_yes_bid_dollars: dollars(qBefore?.bid ?? 0),
      previous_yes_ask_dollars: dollars(qBefore?.ask ?? 0),
      previous_price_dollars: dollars(lastBefore?.yesPrice ?? 0),
      settlement_bounds_type: 'default',
      expiration_value: decided ? String(m.settle!.value) : '',
      // Filled at determination; `settlement_ts` only once the market has settled.
      ...(decided ? { settlement_value_dollars: this.resultOf(m) === 'yes' ? '1.0000' : '0.0000' } : {}),
      ...(status === 'finalized' ? { settlement_ts: iso(m.settle!.settledTs!) } : {}),
      ...(m.feeWaiverTs !== undefined ? { fee_waiver_expiration_time: iso(m.feeWaiverTs) } : {}),
      strike_type: m.strikeType,
      // Strikes are JSON numbers; `functional_strike` is never sent (omitempty), and `custom_strike` only when it has keys.
      ...(m.floor !== undefined ? { floor_strike: m.floor } : {}),
      ...(m.cap !== undefined ? { cap_strike: m.cap } : {}),
      ...(m.customStrike ? { custom_strike: { ...m.customStrike } } : {}),
      rules_primary: RULES,
      rules_secondary: '',
      price_level_structure: m.structure,
      price_ranges: priceRanges(m.structure),
      exchange_index: 0,
    };
  }

  // ---- Fee changes, programmes and the account ------------------------------------------------

  private seriesChanges(): Raw[] {
    const S = this.startTs;
    return [
      { id: uuidOf(this.seed, 'series-fee:KXSYNHIGH'), series_ticker: 'KXSYNHIGH', fee_type: 'quadratic_with_maker_fees', fee_multiplier: 1, scheduled_ts: iso(S - 20 * DAY) },
      { id: uuidOf(this.seed, 'series-fee:KXSYNGAUGE'), series_ticker: 'KXSYNGAUGE', fee_type: 'quadratic_with_maker_fees', fee_multiplier: 1, scheduled_ts: iso(S + 7 * DAY) },
    ];
  }

  /** `GET /series/fee_changes`: upcoming changes only, unless `showHistorical`. */
  seriesFeeChanges(ts: number, q: { seriesTicker?: string; showHistorical?: boolean } = {}): Raw[] {
    return this.seriesChanges().filter(
      (c) => (q.seriesTicker === undefined || c.series_ticker === q.seriesTicker) && (q.showHistorical === true || Date.parse(c.scheduled_ts as string) / 1000 > ts),
    );
  }

  /** `GET /events/fee_changes` (no `show_historical`; whether Kalshi drops a past change isn't documented, so it stays listed). */
  eventFeeChanges(q: { eventTicker?: string } = {}): Raw[] {
    return this.eventDefs
      .filter((e) => e.feeUpdate && (q.eventTicker === undefined || e.ticker === q.eventTicker))
      .map((e) => ({
        id: uuidOf(this.seed, `event-fee:${e.ticker}`),
        event_ticker: e.ticker,
        series_ticker: e.series,
        fee_type_override: e.feeUpdate!.type,
        fee_multiplier_override: e.feeUpdate!.multiplier,
        scheduled_ts: iso(e.feeUpdate!.atTs),
      }));
  }

  /** `GET /incentive_programs`: two liquidity programmes, one running and one upcoming. */
  incentivePrograms(ts: number, q: { status?: string; type?: string; seriesTicker?: string; eventTicker?: string } = {}): Raw[] {
    const S = this.startTs;
    const programs = [
      { ticker: 'KXSYNHIGH-FULL-B72.5', start: S - 2 * DAY, end: S + 5 * DAY, reward: 5_000_000, bps: 5000, target: 100_000 },
      { ticker: 'KXSYNCOIN-DAY-B97500', start: S + DAY, end: S + 8 * DAY, reward: 2_500_000, bps: 2500, target: 50_000 },
    ];
    const statusOf = (p: (typeof programs)[number]) => (ts < p.start ? 'upcoming' : ts < p.end ? 'active' : 'closed');
    return programs
      .filter((p) => {
        const m = this.def(p.ticker);
        if (q.status !== undefined && q.status !== 'all' && q.status !== statusOf(p)) return false;
        if (q.type !== undefined && q.type !== 'all' && q.type !== 'liquidity') return false;
        if (q.seriesTicker !== undefined && q.seriesTicker !== m.event.series) return false;
        return q.eventTicker === undefined || q.eventTicker === m.event.ticker;
      })
      .map((p) => {
        const m = this.def(p.ticker);
        return {
          id: uuidOf(this.seed, `incentive:${p.ticker}`),
          market_id: uuidOf(this.seed, `market:${p.ticker}`),
          market_ticker: p.ticker,
          series_ticker: m.event.series,
          event_ticker: m.event.ticker,
          incentive_type: 'liquidity',
          incentive_description: 'Synthetic liquidity programme',
          start_date: iso(p.start),
          end_date: iso(p.end),
          period_reward: p.reward,
          paid_out: false,
          discount_factor_bps: p.bps,
          target_size_fp: count(p.target),
          max_reward_per_account: null,
        };
      });
  }

  /** `GET /portfolio/balance`: cash, and its value with the positions at their last traded prices, both in whole cents. */
  rawBalance(ts: number): Raw {
    const cash = 125_000; // cents
    let held = 0; // $0.0001 units
    for (const p of this.positionDefs) {
      if (p.position === 0) continue; // fully exited: nothing is held
      const price = this.lastTrade(p.ticker, ts)?.yesPrice ?? this.quote(p.ticker, ts).bid;
      held += p.position > 0 ? (p.position / 100) * price : (-p.position / 100) * (10000 - price);
    }
    return {
      balance: cash,
      balance_dollars: dollars(cash * 100),
      portfolio_value: cash + Math.floor(held / 100),
      updated_ts: this.startTs - HOUR,
      balance_breakdown: [
        { exchange_index: 0, balance: dollars(cash * 100) },
        { exchange_index: 1, balance: '0.0000' },
      ],
    };
  }

  /**
   * `GET /portfolio/positions`, filtered by `event_ticker` or `ticker`: the market and event positions, grouped by event in
   * the set's order, so a page can hold whole events (Kalshi pages them by event ticker).
   */
  positions(q: { eventTicker?: string; ticker?: string; settlementStatus?: string } = {}): { event: string; markets: Raw[]; event_position: Raw }[] {
    if (q.settlementStatus === 'settled') return []; // nothing has settled
    const byEvent = new Map<string, { markets: Raw[]; exposure: number; traded: number; shares: number; realized: number; fees: number }>();
    for (const p of this.positionDefs) {
      const m = this.def(p.ticker);
      if (q.ticker !== undefined && q.ticker !== p.ticker) continue;
      if (q.eventTicker !== undefined && q.eventTicker !== m.event.ticker) continue;
      const exposure = p.cost * (Math.abs(p.position) / 100);
      const traded = p.traded ?? exposure;
      const shares = p.shares ?? Math.abs(p.position);
      const realized = p.realized ?? 0;
      const group = byEvent.get(m.event.ticker) ?? { markets: [], exposure: 0, traded: 0, shares: 0, realized: 0, fees: 0 };
      group.markets.push({
        ticker: p.ticker,
        exchange_index: 0,
        total_traded_dollars: dollars(traded),
        position_fp: (p.position / 100).toFixed(2),
        market_exposure_dollars: dollars(exposure),
        realized_pnl_dollars: realized === 0 ? '0.0000' : dollars(realized),
        fees_paid_dollars: p.fees,
        last_updated_ts: iso(this.startTs - HOUR),
        netting_enabled: false,
      });
      group.exposure += exposure;
      group.traded += traded;
      group.shares += shares;
      group.realized += realized;
      group.fees += Number(p.fees) * 1e6;
      byEvent.set(m.event.ticker, group);
    }
    return [...byEvent].map(([event, g]) => ({
      event,
      markets: g.markets,
      event_position: {
        event_ticker: event,
        total_cost_dollars: dollars(Math.round(g.traded)),
        total_cost_shares_fp: count(Math.round(g.shares)),
        event_exposure_dollars: dollars(Math.round(g.exposure)),
        realized_pnl_dollars: g.realized === 0 ? '0.0000' : dollars(g.realized),
        fees_paid_dollars: (Math.round(g.fees) / 1e6).toFixed(6),
      },
    }));
  }

  // ---- The WebSocket script -------------------------------------------------------------------

  /** The scripted lifecycle messages, in time order, with Kalshi's payloads (AsyncAPI, checked 2026-11-11). */
  script(): ScriptStep[] {
    const S = this.startTs;
    const created = this.def('KXSYNHIGH-FILL-B72.5');
    const moved = this.def('KXSYNESCAL-SYNAVSYNB-P1');
    const coin = this.eventsByTicker.get('KXSYNCOIN-DAY')!;
    const createdClose = this.closeOf(created, S + SCHEDULE.created);
    return [
      {
        atTs: S + SCHEDULE.created,
        type: 'market_lifecycle_v2',
        msg: {
          market_ticker: created.ticker,
          event_type: 'created',
          exchange_index: 0,
          open_ts: created.openTs,
          close_ts: createdClose,
          additional_metadata: {
            name: created.event.title,
            title: created.title,
            yes_sub_title: created.yesSubTitle,
            no_sub_title: created.yesSubTitle,
            rules_primary: RULES,
            rules_secondary: '',
            can_close_early: created.canCloseEarly,
            event_ticker: created.event.ticker,
            expected_expiration_ts: createdClose + 3 * HOUR,
            strike_type: created.strikeType,
            ...(created.floor !== undefined ? { floor_strike: created.floor } : {}),
            ...(created.cap !== undefined ? { cap_strike: created.cap } : {}),
            ...(created.customStrike ? { custom_strike: { ...created.customStrike } } : {}),
          },
          price_level_structure: created.structure,
          price_ranges: priceRanges(created.structure),
        },
      },
      {
        atTs: S + SCHEDULE.closeMoved,
        type: 'market_lifecycle_v2',
        msg: { market_ticker: moved.ticker, event_type: 'close_date_updated', close_ts: moved.movedCloseTs! },
      },
      {
        atTs: coin.feeUpdate!.atTs,
        type: 'event_fee_update',
        msg: { event_ticker: coin.ticker, fee_type_override: coin.feeUpdate!.type, fee_multiplier_override: coin.feeUpdate!.multiplier },
      },
    ];
  }
}
