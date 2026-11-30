/**
 * improvedbroccoli's own view of Kalshi's public data.
 *
 * Everything numeric is an integer: prices in $0.0001 units, quantities in 0.01
 * contracts, times in Unix seconds. Kalshi's raw objects are not kept: a
 * field improvedbroccoli doesn't map here is dropped, and mapping a new one means a
 * migration plus a resync.
 */

export type Raw = Record<string, unknown>;

/*
 * Payout and fee fields: "unreadable" is never "absent". A field of this kind that Kalshi sends but improvedbroccoli
 * can't read as the expected type is kept as its JSON text (a payout field capped at 2,000 characters, a fee field at
 * 200), never as null. Null (or '' on a series) means Kalshi sent none. So the $1 test's allow-list refuses
 * a strike or bounds value it doesn't know, and the pricing refuses:
 *   - any fee or payout field it can't read, meaning text that isn't a plain decimal where a number is needed, or a word
 *     outside the allow-list where a word is needed;
 *   - an event's override pair unless both halves are null (no override) or both can be read.
 */

/** A tick band: valid prices run from `start` to `end` in steps of `step` ($0.0001 units). */
export interface PriceRange {
  start: number;
  end: number;
  step: number;
}

export interface Market {
  ticker: string;
  eventTicker: string;
  /** The shard (`exchange_index`); 0 when Kalshi omits it or gives anything but a non-negative safe integer. */
  exchangeIndex: number;
  /**
   * Whether Kalshi gave the shard (a non-negative safe integer in `exchange_index`): the gateway judges a shard's pause only on one it gave. Set by a fresh
   * read of Kalshi's answer; the catalog doesn't keep it.
   */
  exchangeIndexGiven?: boolean;
  marketType: string;
  /** Kalshi's own status string. Response values (`active`, `finalized`) differ from the query filter values. */
  status: string;
  title: string;
  yesSubTitle: string;
  noSubTitle: string;
  rulesPrimary: string;
  rulesSecondary: string;
  createdTs: number | null;
  openTs: number | null;
  closeTs: number | null;
  expirationTs: number | null;
  expectedExpirationTs: number | null;
  settlementTs: number | null;
  updatedTs: number | null;
  /** `strike_type`; null when absent or empty, and JSON text when present but not text (see the note at the top of this file). */
  strikeType: string | null;
  /**
   * Exact decimal text, because strikes aren't prices: plain digits, never an exponent form (`kalshi/decimal.ts`). Null when
   * absent, null or empty. A strike that is present but unusable is kept as its JSON text (capped like the payout fields),
   * which never parses as a plain decimal (a string keeps its quotes), so the market has no numeric bounds instead of a
   * missing one. Read it only through `parseExactDecimal`, never as a number.
   */
  floorStrike: string | null;
  /** Like `floorStrike`. */
  capStrike: string | null;
  /** `custom_strike` as JSON text (an object whose shape depends on the series), or null when Kalshi sends none or sends `{}`. A value that isn't an object is kept as JSON text too. */
  customStrike: string | null;
  /** `functional_strike` as Kalshi sends it (text mapping expiration values to settlement values), or null when Kalshi sends none or sends `{}`; a value of another type is kept as JSON text. */
  functionalStrike: string | null;
  /** `default` or `floor` (floors are not live yet); null when absent or empty, and JSON text when present but not text. */
  settlementBoundsType: string | null;
  /**
   * The value the market settled on, as Kalshi's text (`expiration_value`); null while it is empty (an open market). When Kalshi
   * sent something that isn't text it is kept as JSON text (at most 2,000 characters; a number's is quoted so it never reads as a
   * number), which the past-results check counts as off the grid.
   */
  expirationValue: string | null;
  /** When this market's fee waiver ends (`fee_waiver_expiration_time`), Unix seconds; null when it has none. */
  feeWaiverExpirationTs: number | null;
  priceLevelStructure: string | null;
  /** The tick bands; `[]` when Kalshi sends none or when any one band can't be read (the bands are then unknown). */
  priceRanges: PriceRange[];
  /** Kalshi's text (`yes`, `no`...) once decided, null while empty; anything else Kalshi sent is kept as JSON text (at most 200 characters), not read as a result. */
  result: string | null;
  /** $0.0001 units. */
  settlementValue: number | null;
  /** What one contract pays, $0.0001 units. */
  notionalValue: number | null;
  /** $0.0001 units; null when Kalshi sends none. */
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
  lastPrice: number | null;
  /** 0.01-contract units. */
  volume: number | null;
  volume24h: number | null;
  openInterest: number | null;
  yesBidSize: number | null;
  yesAskSize: number | null;
  mveCollectionTicker: string | null;
  /** A combo market: recognized by `mve_collection_ticker`, shard 1 or the `KXMVE` ticker prefix. */
  isCombo: boolean;
}

export interface KalshiEvent {
  eventTicker: string;
  seriesTicker: string;
  title: string;
  subTitle: string;
  category: string;
  exchangeIndex: number;
  mutuallyExclusive: boolean;
  collateralReturnType: string;
  strikePeriod: string;
  /** Where Kalshi says it settles from, as JSON text (a list of name and url). */
  settlementSources: string;
  lastUpdatedTs: number | null;
  /**
   * The event's fee overrides, which take precedence over its series' (`fee_type_override`, `fee_multiplier_override`).
   * Null only when Kalshi sent none (absent or null). A value that is present is kept, even unreadable: a multiplier
   * that isn't a decimal, or a type that isn't text, as JSON text. The pricing uses an override pair only when both
   * halves are null or both can be read, and refuses the event's fee otherwise.
   */
  feeTypeOverride: string | null;
  /** Exact decimal text, like `Series.feeMultiplier`; unreadable text is kept as JSON text (see `feeTypeOverride`). */
  feeMultiplierOverride: string | null;
}

export interface Series {
  ticker: string;
  title: string;
  category: string;
  tags: string[];
  frequency: string;
  /** Fee fields are kept as Kalshi sends them; the pricing decides how to use them. */
  feeType: string;
  /**
   * Exact decimal text: plain digits, never an exponent form (`kalshi/decimal.ts`). '' when Kalshi sent none; a value that
   * is present but unreadable is kept as JSON text, which the pricing refuses.
   */
  feeMultiplier: string;
  exchangeIndex: number;
  /** As JSON text. */
  settlementSources: string;
  lastUpdatedTs: number | null;
}

/** Open, high, low and close in $0.0001 units; null when the bar had none. */
export interface Ohlc {
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
}

export interface Candle {
  /** Bar open time, Unix seconds. Kalshi stamps the END of the bar; improvedbroccoli shifts it back. */
  openTs: number;
  endTs: number;
  periodMinutes: number;
  /**
   * Trade prices. `mean` is the volume-weighted mean when Kalshi sends it, and `previous` the last
   * trade before the bar. A bar with no trade has only `previous` (and volume 0).
   */
  price: Ohlc & { mean: number | null; previous: number | null };
  yesBid: Ohlc;
  yesAsk: Ohlc;
  /** 0.01-contract units. */
  volume: number;
  openInterest: number;
}

/**
 * What a candle request returns. `incomplete` is set when one or more bars in the response could not be read and
 * were skipped, so the window must not be recorded as fully fetched.
 */
export type Candles = Candle[] & { incomplete?: boolean };

/**
 * One bar of an event's candlesticks (`GET /series/{series}/events/{event}/candlesticks`) for one market: the end of the
 * period and the last YES bid and ask in it, in $0.0001 units. Real bars of a quiet period carry a bid close of 0
 * (`0.0000`, Kalshi's placeholder for an empty book; verified 2026-11-12), not null; null is only for a close that is
 * missing or not a number. The ladder's reads decide what 0 means. Only the closes are kept: the ladder's chart draws the
 * mid and nothing more.
 */
export interface EventCandleBar {
  endTs: number;
  yesBidClose: number | null;
  yesAskClose: number | null;
}

/**
 * An event's candlesticks, one list of bars per live market in Kalshi's order. A market's bars are ascending by `endTs`
 * as Kalshi sends them, and a period in which nothing happened has no bar (the reader fills the gap). `adjustedEndTs` is
 * where Kalshi stopped when the request asked for more than its 5,000-candlestick cap (markets times periods) and is
 * the next request's start; null when Kalshi didn't send one. `incomplete` is set when a bar couldn't be read and was
 * skipped, as `Candles` does, or when `adjusted_end_ts` was present but unusable (then `adjustedEndTs` is null), so the
 * window isn't taken for whole.
 */
export interface EventCandles {
  markets: { ticker: string; bars: EventCandleBar[] }[];
  adjustedEndTs: number | null;
  incomplete?: boolean;
}

/** The archive cutoffs, Unix seconds. */
export interface HistoricalCutoff {
  marketSettledTs: number;
  tradesCreatedTs: number;
  ordersUpdatedTs: number;
}

export interface Page<T> {
  items: T[];
  /** Null on the last page. */
  cursor: string | null;
  /** How many of the page's entries couldn't be read and were left out. */
  skipped: number;
}

/**
 * A list read from Kalshi, with how many of its entries couldn't be read and were left out (`skipped`; 0 means the list is
 * whole), as `EventWithMarkets` counts its markets. Combos that name their collection are dropped uncounted.
 */
export type CountedList<T> = T[] & { skipped: number };

/**
 * A market's `is_provisional`. Kalshi omits it when false
 * (verified, docs.kalshi.com, OpenAPI, 2026-11-11), so absent or null is `false`; a boolean is itself; any other value is
 * `'unreadable'`, which the pricing treats as provisional.
 */
export type IsProvisional = boolean | 'unreadable';

/**
 * A market as the fresh event read gives it: the market, plus its `is_provisional`. That field is kept in memory only (the
 * catalog doesn't store it), so a `Market` from the catalog has none: it isn't from a fresh event read.
 */
export interface EventMarket extends Market {
  isProvisional: IsProvisional;
}

/** An event read with its markets (`GET /events/{ticker}`). Combos are left out, and so are markets settled before the historical cutoff. */
export interface EventWithMarkets {
  event: KalshiEvent;
  markets: EventMarket[];
  /** How many of the event's markets couldn't be read and were left out (a combo that names its collection is dropped uncounted; one judged a combo by its shard or ticker prefix alone is counted). 0 means the list is whole. */
  skipped: number;
}

/** The primary account's cash and value across every shard (`GET /portfolio/balance`), read with the read key. */
export interface Balance {
  /** Available cash, $0.000001 units (`balance_dollars`), like all money (data model rule 2). */
  balance: number;
  /** Cash plus the positions' market value, $0.000001 units (`portfolio_value`, which Kalshi sends in whole cents). */
  portfolioValue: number;
  /** When the balance last changed (`updated_ts`), Unix seconds; null when absent or unusable. */
  updatedTs: number | null;
  /**
   * `balance_breakdown`: each exchange index's cash, summed across every subaccount (Kalshi's docs; `GET /portfolio/balance`), $0.000001 units. Left out when
   * Kalshi sends none (a subaccount-restricted key) or any item can't be read: unknown, never zero. The authority for a shard's cash is the per-shard
   * read (`shardBalance`), not this: the breakdown can include cash in numbered subaccounts.
   */
  breakdown?: { exchangeIndex: number; balance: number }[];
}

/**
 * One market position of the primary account (`GET /portfolio/positions`, `market_positions`). Money is in $0.000001
 * units (money.ts), because Kalshi sends these with up to six decimals; null when absent or unusable.
 */
export interface MarketPosition {
  ticker: string;
  /** The shard (`exchange_index`); null when absent or unusable (not verified to be always sent). */
  exchangeIndex: number | null;
  /** Signed net contracts, 0.01-contract units: positive for YES, negative for NO, 0 for a fully exited position (`position_fp`). */
  position: number;
  /** Everything spent trading this market, past trades included (`total_traded_dollars`). */
  totalTraded: number | null;
  /** The remaining position's cost basis, without fees: not its market value (`market_exposure_dollars`). */
  marketExposure: number | null;
  realizedPnl: number | null;
  feesPaid: number | null;
  lastUpdatedTs: number | null;
}

/** One event position (`event_positions`). Money in $0.000001 units, like `MarketPosition`. */
export interface EventPosition {
  eventTicker: string;
  /** Everything spent on the event (`total_cost_dollars`). */
  totalCost: number | null;
  /** Contracts traded in the event, YES and NO together, 0.01-contract units (`total_cost_shares_fp`). */
  totalCostShares: number | null;
  /** The aggregate position's cost (`event_exposure_dollars`). */
  eventExposure: number | null;
  realizedPnl: number | null;
  feesPaid: number | null;
}

export interface Positions {
  markets: MarketPosition[];
  events: EventPosition[];
}

/** A series' fee change (`GET /series/fee_changes`). */
export interface SeriesFeeChange {
  id: string;
  seriesTicker: string;
  feeType: string;
  /** Exact decimal text, like `Series.feeMultiplier`. */
  feeMultiplier: string;
  /** When it takes effect, Unix seconds. */
  scheduledTs: number;
}

/** An event's fee-override change (`GET /events/fee_changes`). Null overrides clear the event's override: it falls back to its series. */
export interface EventFeeChange {
  id: string;
  eventTicker: string;
  seriesTicker: string;
  feeTypeOverride: string | null;
  /** Exact decimal text, like `Series.feeMultiplier`. */
  feeMultiplierOverride: string | null;
  /** When it takes effect, Unix seconds. */
  scheduledTs: number;
}

/** One of Kalshi's incentive programmes on a market (`GET /incentive_programs`). */
export interface IncentiveProgram {
  id: string;
  marketId: string;
  marketTicker: string;
  /** Null when Kalshi sends none; the event is empty for a perpetual. */
  seriesTicker: string | null;
  eventTicker: string | null;
  /** `liquidity`, `volume`, `margin_maker_volume` or `margin_taker_volume`. */
  incentiveType: string;
  incentiveDescription: string;
  startTs: number | null;
  endTs: number | null;
  /** The period's whole reward, in money's $0.000001 units: Kalshi's integer centi-cents ($0.0001, `period_reward`) times 100. */
  periodReward: number | null;
  paidOut: boolean;
  discountFactorBps: number | null;
  /** 0.01-contract units (`target_size_fp`). */
  targetSize: number | null;
  /** In money's $0.000001 units, like `periodReward` (`max_reward_per_account`, integer centi-cents times 100; margin types). */
  maxRewardPerAccount: number | null;
}
