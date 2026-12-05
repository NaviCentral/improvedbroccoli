/**
 * A SYNTHETIC Kalshi: serves a small invented universe through the same
 * interfaces as `KalshiPublicClient`, so the catalog sync, the candle service and the chart panel can run
 * offline and give the same answer every time. Nothing here is Kalshi data.
 *
 * The universe is built around the cases the chart has to handle:
 * - a busy market (a trade in most minutes) and a sparse one (a trade every hundred minutes or so);
 * - a market that settled long ago (archive tier), one that settled recently (live tier), and one that
 *   settled across the March daylight-saving change (daily bars stamped at Eastern midnight);
 * - a market that has closed but not settled, a paused one, and one that hasn't opened yet.
 *
 * Prices follow a deterministic path per ticker, so the candles for any window can be computed on demand,
 * and a bar's numbers don't depend on which window asked for it.
 *
 * With `events` (set only by tests; the app's simulated Kalshi leaves it off) it also serves a second, seeded set of real-shaped events beside
 * those 16 markets (13 in the live tier, the 3 archived ones in the historical tier only), which stay exactly as they are
 * (`synthetic-events.ts`). The WebSocket fake builds the same set from the same seed and start, so the two agree without
 * sharing a clock.
 *
 * Besides the client's interfaces it has an HTTP face, `fetch`: given to a `KalshiPublicClient` (`baseUrl:
 * SYNTHETIC_BASE_URL`), it answers Kalshi's REST paths with the JSON the real server sends, so the client's own parsing runs.
 * With `events` on it also answers the portfolio reads (signed, and checked like the WebSocket fake's handshake), the fee
 * changes and the incentive programmes; with it off those are unknown paths (404), as they are to the default set. The
 * historical list (`GET /historical/markets`) answers either way, with the default set's archived markets. The event candlesticks
 * (`GET /series/{series}/events/{event}/candlesticks`) are an HTTP-face route only (the client's `eventCandles`). So are Kalshi's public
 * margin (perps) reads, `GET /margin/...`, for seven invented perps (`syntheticPerps`, the margin client's), whichever set is on: three
 * on invented paths, and four looping the detection package's drills, of candlestick patterns, swing structure, divergences, and squeezes
 * and breakouts, from the minute the simulated Kalshi was made (decision 55's 172a).
 *
 * The HTTP face is stricter than the real server where that helps: a malformed percent-escape in a path is a 400, `GET /events`
 * refuses `event_tickers` (the parameter is `tickers`, per the OpenAPI) and a `min_close_ts` or `min_updated_ts` that isn't a whole
 * number, and a `series_ticker` narrows every market, the default set's included.
 */
import { constants, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { BREAKOUT_DRILL, CANDLESTICK_DRILL, DIVERGENCE_DRILL, SWING_DRILL, type Recording } from '@improvedbroccoli/detect';
import { parseApiKeys, type ApiKeysResponse } from '@improvedbroccoli/kalshi-keys';
import { authHeaders, type Signer } from '@improvedbroccoli/kalshi-sign';
import type { CandleClient } from '../candle-service';
import type { CatalogClient } from '../catalog-sync';
import { easternMidnightAtOrBefore, nextEasternMidnight } from '../live/period';
import { KalshiHttpError, type EventQuery, type KalshiEnvironment, type MarketQuery } from './client';
import { parseEvent, parseMarket, parseSeries } from './parse';
import { SyntheticEventSet } from './synthetic-events';
import type { Candle, HistoricalCutoff, KalshiEvent, Market, Ohlc, Raw, Series } from './types';

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;
/** Days from now until the (invented) location attestation expires. */
const ATTESTATION_DAYS = 7;

/**
 * Where a `KalshiPublicClient` over the fake's `fetch` points. It is on this PC, so a client takes it, and on
 * port 9, which fetch refuses before connecting (a "bad port" in the fetch standard; Node says so), so a wiring slip that pairs it
 * with the real fetch reaches nothing.
 */
export const SYNTHETIC_BASE_URL = 'http://127.0.0.1:9/trade-api/v2';
const API_PATH = '/trade-api/v2';

/** A key registered with `addKey`: its public half, and the name and scopes `GET /api_keys` lists. */
interface RegisteredKey {
  keyId: string;
  publicKey: KeyObject;
  name: string;
  scopes: string[];
}

/** What `fetch` accepts: the subset of the platform's `fetch` that `KalshiPublicClient` uses. */
export interface SyntheticFetchInit {
  /** Default GET; every method is read as a GET. */
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  redirect?: 'error' | 'follow' | 'manual';
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export interface SyntheticOptions {
  /** The environment it plays. Default production, which the tests' stores are opened as. */
  environment?: KalshiEnvironment;
  /** Unix seconds. Injectable for tests. */
  now?: () => number;
  /** Delay added to every call, to exercise loading states and cancellation. */
  latencyMs?: number;
  /** Markets per page for the paged calls. Small by default, so paging is exercised. */
  pageSize?: number;
  /**
   * Reproduce what Kalshi did in March 2026: the daily bar ending on 2026-03-09 is stamped 05:00 UTC (the old
   * Eastern offset) although the clocks changed on 03-08 (docs/market-data.md). On by default.
   */
  staleMarchStamp?: boolean;
  /** Serves the second set as well; only tests set it (no switch reads `IMPROVEDBROCCOLI_SYNTHETIC_EVENTS`). Off by default: the default set alone. */
  events?: boolean;
  /** Seeds the second set; the WebSocket fake must be given the same. Default 1. */
  seed?: number;
  /** Unix seconds: the instant the second set's schedule hangs from; give the WebSocket fake the same. Default: the clock at construction. */
  startTs?: number;
  /**
   * Delays every REST reply by this much AFTER its answer is made, so it arrives late and stale, as on a slow network
   * (the chart that opened on 2 bars; only tests set it, and no switch reads `IMPROVEDBROCCOLI_SYNTHETIC_REST_DELAY_MS`). Default 0. Each page of a paged call is a
   * reply of its own, and so is a paged call that matches nothing (one wait).
   */
  restDelayMs?: number;
}

/** What `GET /events` filters by (the OpenAPI, checked 2026-11-11): the client's own query and the three it doesn't send. */
interface EventFilter extends EventQuery {
  /** `tickers`, comma-separated in the request. */
  eventTickers?: string[];
  /** Events with at least one market closing after this (Unix seconds). */
  minCloseTs?: number;
  /** Events whose metadata changed since this (Unix seconds; inclusive, as the markets' filter is here). */
  minUpdatedTs?: number;
}

// ---- Deterministic noise -----------------------------------------------------

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** A 32-bit mix of two integers; uniform enough for invented data. */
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

// ---- The universe -------------------------------------------------------------

interface MarketSpec {
  ticker: string;
  eventTicker: string;
  title: string;
  yesSubTitle: string;
  status: 'active' | 'inactive' | 'closed' | 'finalized' | 'initialized';
  openTs: number;
  closeTs: number;
  expirationTs: number;
  settlementTs: number | null;
  /** When it was listed (`created_time`); the day before its open unless given. */
  createdTs?: number;
  result: 'yes' | 'no' | null;
  /** Chance that a given minute has a trade. */
  activity: number;
  /** Where the price starts, $0.0001 units. */
  base: number;
}

interface EventSpec {
  eventTicker: string;
  seriesTicker: string;
  title: string;
  subTitle: string;
}

const SERIES: { ticker: string; title: string; category: string; frequency: string }[] = [
  { ticker: 'KXSYNBUSY', title: 'Synthetic busy index', category: 'Economics', frequency: 'daily' },
  { ticker: 'KXSYNQUIET', title: 'Synthetic quiet index', category: 'Climate and Weather', frequency: 'weekly' },
  { ticker: 'KXSYNOLD', title: 'Synthetic old contest', category: 'Sports', frequency: 'custom' },
  { ticker: 'KXSYNMISC', title: 'Synthetic miscellany', category: 'Politics', frequency: 'custom' },
];

/** Midnight US Eastern, as a Unix instant, for a calendar date. */
function easternMidnight(year: number, month: number, day: number): number {
  const guess = Date.UTC(year, month - 1, day, 5); // 05:00 UTC is midnight in winter, 01:00 in summer
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(guess),
  );
  return guess / 1000 - hour * HOUR;
}

/** The first Eastern midnight at or after `ts`. */
function easternMidnightOnOrAfter(ts: number): number {
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(ts * 1000)
    .split('-')
    .map(Number) as [number, number, number];
  const today = easternMidnight(y, m, d);
  if (today >= ts) return today;
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return easternMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

/** Every market's open interest before its first trade (hundredths of a contract): 500 contracts. */
const OPEN_INTEREST_START = 50_000;

const iso = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
const dollars = (units: number): string => (units / 10000).toFixed(4);

/** The most candlesticks (markets times periods) one event candlestick request covers before it stops early (changelog, 2025-09-15). */
const EVENT_CANDLE_CAP = 5000;
/** The share of an event candlestick's bars the fake leaves out on top of the quiet periods, so a busy market has gaps to test. */
const EVENT_CANDLE_GAPS = 0.1;

/** A bar as Kalshi's live tier sends it: `*_dollars` and `*_fp` names, a null for what the bar didn't have. */
function rawEventBar(c: Candle): Raw {
  const d = (v: number | null): string | null => (v === null ? null : dollars(v));
  const block = (o: Ohlc): Raw => ({ open_dollars: d(o.open), high_dollars: d(o.high), low_dollars: d(o.low), close_dollars: d(o.close) });
  return {
    end_period_ts: c.endTs,
    yes_bid: block(c.yesBid),
    yes_ask: block(c.yesAsk),
    price: { ...block(c.price), mean_dollars: d(c.price.mean), previous_dollars: d(c.price.previous) },
    volume_fp: (c.volume / 100).toFixed(2),
    open_interest_fp: (c.openInterest / 100).toFixed(2),
  };
}

// ---- The margin (perps) reads -------------------------------------------------------

/**
 * A synthetic perpetual: invented values of a plausible shape, not Kalshi's. Its contract price wanders around `base` ($0.0001 units,
 * the tick) on a path fixed per ticker, so any window's candles, trades and fundings can be made on demand and agree with each other.
 */
interface PerpSpec {
  ticker: string;
  marketId: string;
  title: string;
  assetClass: string;
  status: 'active' | 'inactive';
  contractSize: string;
  underlyingMultiplier: string;
  base: number;
  /** The path's swing either side of `base`, as a fraction of it. */
  swing: number;
  /** The chance that a minute has a trade. */
  activity: number;
  /** The chance that a candle's period had no ask. */
  noAsk: number;
  /** Weekday trading hours, UTC seconds of the day; null trades around the clock. */
  hours: { open: number; close: number } | null;
  fractional: boolean;
  /** When funding happens, UTC seconds of the day. */
  fundingAt: number[];
  /** Leverage at $1,000, $10,000, $100,000 and $1,000,000 of notional; none for a market Kalshi has no estimate for. */
  leverage: number[];
  initialMarginMultiplier: number;
  /**
   * A recording looped (decision 55's 172a, with the owner's note of 2026-12-03): its 1-minute bars, its prices in the underlying's terms,
   * again every `bars.length` minutes, so each loop's bars close one a minute, live, and the loops before are history. The perp's price at
   * any moment is the close so far of the bar then (`replayBar`); `swing` goes unused, and `base` only into the volume's notional.
   */
  replay?: Replay;
}

/** A recording looped: the minute `m` (Unix seconds over 60) replays its bar `m + shift`, modulo its length. */
interface Replay {
  recording: Recording;
  shift: number;
}

/**
 * One crypto perp (around the clock, funding every 8 hours), one equity perp (weekday hours, gaps and no-ask periods), an inactive one
 * with an empty book, and the detection package's four drills looped: the candlestick patterns' (73 minutes), swing structure's
 * (188 minutes), the divergences' (136 minutes) and the squeezes and breakouts' (192 minutes). Each loop is placed by `madeAt`, when the simulated Kalshi was made (Unix seconds),
 * so that its first pattern is known at a bar that closes 7 minutes after: the owner sees alerting fire minutes after the app starts,
 * and again every loop.
 */
function syntheticPerps(madeAt: number): readonly PerpSpec[] {
  /** The loop at its bar `at` in the minute `madeAt` falls in. */
  const loop = (recording: Recording, at: number): Replay => ({ recording, shift: at - Math.floor(madeAt / MINUTE) });
  return [
    {
      ticker: 'KXSYNCOINPERP', marketId: '00000000-5e1f-4000-8000-000000000001', title: '0.001 SYNCOIN', assetClass: 'Crypto', status: 'active',
      contractSize: '0.001000', underlyingMultiplier: '1.000000', base: 31_250, swing: 0.04, activity: 0.8, noAsk: 0, hours: null, fractional: true,
      fundingAt: [5 * HOUR, 13 * HOUR, 21 * HOUR], leverage: [5.25, 5.2, 4.85, 3.9], initialMarginMultiplier: 1.5,
    },
    {
      ticker: 'KXSYNSHAREPERP', marketId: '00000000-5e1f-4000-8000-000000000002', title: '0.01 SYNSHARE', assetClass: 'Equities', status: 'active',
      contractSize: '0.010000', underlyingMultiplier: '1.000000', base: 18_420, swing: 0.02, activity: 0.5, noAsk: 0.15,
      hours: { open: 14 * HOUR + 30 * MINUTE, close: 21 * HOUR }, fractional: false, fundingAt: [20 * HOUR], leverage: [4, 3.95, 3.6, 2.8], initialMarginMultiplier: 2,
    },
    {
      ticker: 'KXSYNFXPERP', marketId: '00000000-5e1f-4000-8000-000000000003', title: '1 SYNFX', assetClass: 'FX', status: 'inactive',
      contractSize: '0.001000', underlyingMultiplier: '1000.000000', base: 10_850, swing: 0.01, activity: 0, noAsk: 1, hours: null, fractional: false,
      fundingAt: [0], leverage: [], initialMarginMultiplier: 1.5,
    },
    {
      ticker: 'KXSYNPATTERNPERP', marketId: '00000000-5e1f-4000-8000-000000000004', title: '0.01 SYNPATTERN (pattern drill)', assetClass: 'Crypto',
      status: 'active', contractSize: '0.010000', underlyingMultiplier: '1.000000', base: 25_000, swing: 0, activity: 1, noAsk: 0, hours: null, fractional: true,
      fundingAt: [5 * HOUR, 13 * HOUR, 21 * HOUR], leverage: [5.25, 5.2, 4.85, 3.9], initialMarginMultiplier: 1.5,
      replay: loop(CANDLESTICK_DRILL, 9), // the Bullish Engulfing, its bar 15
    },
    {
      ticker: 'KXSYNSWINGPERP', marketId: '00000000-5e1f-4000-8000-000000000005', title: '0.01 SYNSWING (swing drill)', assetClass: 'Crypto',
      status: 'active', contractSize: '0.010000', underlyingMultiplier: '1.000000', base: 10_000, swing: 0, activity: 1, noAsk: 0, hours: null, fractional: true,
      fundingAt: [5 * HOUR, 13 * HOUR, 21 * HOUR], leverage: [5.25, 5.2, 4.85, 3.9], initialMarginMultiplier: 1.5,
      replay: loop(SWING_DRILL, 157), // the Equal High of its bar 153, and the Rising Trendline Break and Channel Breakdown of 161, known at 163
    },
    {
      ticker: 'KXSYNDIVPERP', marketId: '00000000-5e1f-4000-8000-000000000006', title: '0.01 SYNDIV (divergence drill)', assetClass: 'Crypto',
      status: 'active', contractSize: '0.010000', underlyingMultiplier: '1.000000', base: 10_000, swing: 0, activity: 1, noAsk: 0, hours: null, fractional: true,
      fundingAt: [5 * HOUR, 13 * HOUR, 21 * HOUR], leverage: [5.25, 5.2, 4.85, 3.9], initialMarginMultiplier: 1.5,
      replay: loop(DIVERGENCE_DRILL, 62), // the RSI Bearish Divergence of its bar 63, known at 68
    },
    {
      ticker: 'KXSYNBREAKPERP', marketId: '00000000-5e1f-4000-8000-000000000007', title: '0.01 SYNBREAK (breakout drill)', assetClass: 'Crypto',
      status: 'active', contractSize: '0.010000', underlyingMultiplier: '1.000000', base: 10_000, swing: 0, activity: 1, noAsk: 0, hours: null, fractional: true,
      fundingAt: [5 * HOUR, 13 * HOUR, 21 * HOUR], leverage: [5.25, 5.2, 4.85, 3.9], initialMarginMultiplier: 1.5,
      replay: loop(BREAKOUT_DRILL, 37), // the Squeeze of its bar 43
    },
  ];
}

/** A replayed bar: prices in $0.0001 of the contract price, the volume in 0.01 contracts. */
interface ReplayedBar {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * A looped recording's bar for the minute starting at `start` (Unix seconds, on the minute), `elapsed` seconds in (0 to 60): the loop's
 * bar then, in $0.0001 of the contract price (the underlying's price times the contract size, 0.01: the recording's quarters are whole
 * ticks). A minute forms along a path fixed by its bar: the open, the extreme away from the close, the other extreme, the close, at 0,
 * 20, 40 and 60 seconds, straight between them. The bar so far is its open, the extremes passed and the price `elapsed` in, its volume
 * the share of the minute gone; at 60 it is the recorded bar.
 */
function replayBar(r: Replay, start: number, elapsed: number): ReplayedBar {
  const n = r.recording.bars.length;
  const at = Math.floor(start / MINUTE) + r.shift;
  const b = r.recording.bars[((at % n) + n) % n]!;
  const units = (p: number) => Math.round(p * 100);
  const bar = { open: units(b.open), high: units(b.high), low: units(b.low), close: units(b.close), volume: Math.round(b.volume * 100) };
  if (elapsed >= MINUTE) return bar;
  const turns = bar.close >= bar.open ? [bar.open, bar.low, bar.high, bar.close] : [bar.open, bar.high, bar.low, bar.close];
  const legs = (elapsed / MINUTE) * 3;
  const leg = Math.floor(legs);
  const price = Math.round(turns[leg]! + (turns[leg + 1]! - turns[leg]!) * (legs - leg));
  const passed = [...turns.slice(0, leg + 1), price];
  return { open: bar.open, high: Math.max(...passed), low: Math.min(...passed), close: price, volume: Math.ceil((bar.volume * elapsed) / MINUTE) };
}

/** Kalshi's cap on candles a margin call (seen 2026-11-27: a longer range is a 400). */
const MARGIN_CANDLE_CAP = 5000;
/** How far back the trades and the fundings go. */
const PERP_TRADE_DAYS = 2;
const PERP_FUNDING_DAYS = 30;

/** A whole number of units as fixed-point text with `scale` decimals, exactly. */
function fixed(units: number, scale: number): string {
  const digits = String(Math.abs(units)).padStart(scale + 1, '0');
  const text = `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  return units < 0 ? `-${text}` : text;
}

const weekday = (ts: number): number => (Math.floor(ts / DAY) + 4) % 7; // 1970-01-01 was a Thursday; 0 is Sunday

function perpPrice(s: PerpSpec, ts: number): number {
  if (s.replay) return replayBar(s.replay, Math.floor(ts / MINUTE) * MINUTE, ts % MINUTE).close;
  const seed = hashString(s.ticker);
  const wander = 0.7 * smooth(seed, ts / MINUTE, 240) + 0.3 * smooth(seed ^ 0x5bd1, ts / MINUTE, 15);
  return Math.round(s.base * (1 + s.swing * (2 * wander - 1)));
}

function perpOpen(s: PerpSpec, ts: number): boolean {
  if (s.status !== 'active') return false;
  if (!s.hours) return true;
  const sod = ts - Math.floor(ts / DAY) * DAY;
  return weekday(ts) >= 1 && weekday(ts) <= 5 && sod >= s.hours.open && sod < s.hours.close;
}

/** Whether the market was open at some moment in `[from, to)`: on a weekday, within its hours that day. */
function openDuring(s: PerpSpec, hours: { open: number; close: number }, from: number, to: number): boolean {
  for (let day = Math.floor(from / DAY) * DAY; day < to; day += DAY) {
    const start = Math.max(from, day + hours.open);
    if (start < Math.min(to, day + hours.close) && perpOpen(s, start)) return true;
  }
  return false;
}

function perpSchedule(s: PerpSpec, now: number): Raw | null {
  if (!s.hours) return null;
  if (perpOpen(s, now)) return { is_open: true, next_close_ts: Math.floor(now / DAY) * DAY + s.hours.close, next_open_ts: null };
  for (let day = Math.floor(now / DAY); ; day++) {
    const open = day * DAY + s.hours.open;
    if (open > now && weekday(open) >= 1 && weekday(open) <= 5) return { is_open: false, next_close_ts: null, next_open_ts: open };
  }
}

/** The book, best first (the route serves it best last, as production does); empty for a market that isn't active. It moves every 5 seconds. */
function perpBook(s: PerpSpec, now: number): { bids: [string, string][]; asks: [string, string][] } {
  if (s.status !== 'active') return { bids: [], asks: [] };
  const seed = hashString(s.ticker) ^ 0x0b00;
  const slot = Math.floor(now / 5);
  const side = (sign: 1 | -1): [string, string][] => {
    let price = perpPrice(s, now) + sign * (1 + Math.floor(unit(seed + sign, slot) * 3));
    return Array.from({ length: 12 }, (_, i) => {
      const lots = 1 + Math.floor(unit(seed ^ (i + 7), slot * sign) * 40);
      const level: [string, string] = [fixed(price, 4), fixed(lots * (s.fractional ? 25 : 100), 2)];
      price += sign * (1 + Math.floor(unit(seed - sign, slot * 16 + i) * 3));
      return level;
    });
  };
  return { bids: side(-1), asks: side(1) };
}

function perpMarketRaw(s: PerpSpec, now: number): Raw {
  const active = s.status === 'active';
  const { bids, asks } = perpBook(s, now);
  const price = perpPrice(s, now);
  const seed = hashString(s.ticker) ^ 0x3a7e;
  const sizes = ['1000', '10000', '100000', '1000000'];
  const lev = (scale: number) => (s.leverage.length === 0 ? null : Object.fromEntries(sizes.map((k, i) => [k, Math.round(s.leverage[i]! * scale) / 100])));
  const day = active ? (2000 + Math.floor(unit(seed, Math.floor(now / HOUR)) * 8000)) * 100 : 0;
  const oi = active ? (3000 + Math.floor(smooth(seed ^ 1, now / HOUR, 24) * 3000)) * 100 : 0;
  const mark = (p: number, lag = 0) => ({ price: fixed(p, 4), ts_ms: now * 1000 - lag });
  return {
    market_id: s.marketId, ticker: s.ticker, title: s.title, market_version: 1, exchange_index: 0, status: s.status,
    contract_size: s.contractSize, underlying_multiplier: s.underlyingMultiplier, tick_size: '0.0001',
    fractional_trading_enabled: s.fractional, minimum_quantity: s.fractional ? '0.01' : '1.00',
    leverage_estimate: s.leverage[0] ?? null, leverage_estimates: lev(100), long_leverage_estimates: lev(100), short_leverage_estimates: lev(95),
    ...(active ? { price: fixed(price, 4), settlement_mark_price: mark(price), liquidation_mark_price: mark(price + 1), reference_price: mark(price - 2, 400) } : {}),
    volume: fixed(day * 30, 2), volume_notional_value_dollars: fixed(day * 30 * s.base, 6),
    volume_24h: fixed(day, 2), volume_24h_notional_value_dollars: fixed(day * price, 6),
    open_interest: fixed(oi, 2), open_interest_notional_value_dollars: fixed(oi * price, 6),
    bid: bids[0]?.[0] ?? '0.0000', bid_size_fp: bids[0]?.[1] ?? '0.00',
    ask: asks[0]?.[0] ?? '922337203685477.5807', ask_size_fp: asks[0]?.[1] ?? '0.00',
    asset_class: s.assetClass, product_metadata: {}, schedule: perpSchedule(s, now),
    funding_deadband: 0, funding_cap: 0.75, funding_limit_unit: 'percentage', funding_invalid_premium_handling: 'dampen',
    halt_sources: active ? [] : ['initial_setup'],
  };
}

/**
 * The candle ending at `end`, or null when the market was closed then (an equity perp's nights and weekends have none; a day's is its
 * middle's weekday). Through `now` when that is earlier: the candle in progress, its prices so far and the share of its volume traded.
 */
function perpCandle(s: PerpSpec, end: number, period: number, now: number): Raw | null {
  const through = Math.min(end, now);
  if (s.replay) return replayCandle(s.replay, end, period, through);
  if (s.hours && (period < DAY ? !perpOpen(s, end - 1) : weekday(end - 12 * HOUR) === 0 || weekday(end - 12 * HOUR) === 6)) return null;
  if (s.hours && through < end && !openDuring(s, s.hours, end - period, through)) return null; // in progress, not yet opened in it
  const seed = hashString(s.ticker) ^ 0xca2d;
  const n = Math.min(period / MINUTE, 6);
  // The path's points on the period's grid, those passed; a candle in progress ends on the price now.
  const times = Array.from({ length: n + 1 }, (_, i) => end - period + Math.round((i * period) / n)).filter((t) => t <= through);
  if (times[times.length - 1] !== through) times.push(through);
  const path = times.map((t) => perpPrice(s, t));
  const close = path[path.length - 1]!;
  const traded = period > HOUR || unit(seed, end) < s.activity;
  const spread = 1 + Math.floor(unit(seed ^ 1, end) * 4);
  const block = (shift: number): Raw => ({
    open: fixed(path[0]! + shift, 4), high: fixed(Math.max(...path) + shift, 4), low: fixed(Math.min(...path) + shift, 4), close: fixed(close + shift, 4),
  });
  const none = { open: null, high: null, low: null, close: null };
  const mean = Math.round(path.reduce((a, b) => a + b, 0) / path.length);
  const lots = (1 + Math.floor(unit(seed ^ 3, end) * 50)) * Math.ceil(period / (10 * MINUTE));
  const volume = traded ? Math.max(1, Math.round((lots * (through - end + period)) / period)) * 100 : 0;
  const oi = (3000 + Math.floor(smooth(seed ^ 4, end / HOUR, 24) * 3000)) * 100;
  return {
    end_period_ts: end,
    bid: block(-spread),
    ask: unit(seed ^ 2, end) < s.noAsk ? none : block(spread),
    price: traded ? { ...block(0), mean: fixed(mean, 4), previous: fixed(path[0]!, 4) } : { ...none, mean: null, previous: fixed(path[0]!, 4) },
    volume: fixed(volume, 2),
    volume_notional_value_dollars: fixed(volume * mean, 6),
    open_interest: fixed(oi, 2),
    open_interest_notional_value_dollars: fixed(oi * close, 6),
  };
}

/**
 * A looped recording's candle ending at `end`, through `through`: its minutes begun by then (the last as it stood then), the first's open,
 * the extremes, the last's close, the volumes added; the quotes a tick either side.
 */
function replayCandle(r: Replay, end: number, period: number, through: number): Raw {
  const start = end - period;
  const bars = Array.from({ length: Math.ceil((through - start) / MINUTE) }, (_, i) => replayBar(r, start + i * MINUTE, through - start - i * MINUTE));
  const open = bars[0]!.open;
  const close = bars[bars.length - 1]!.close;
  const high = Math.max(...bars.map((b) => b.high));
  const low = Math.min(...bars.map((b) => b.low));
  const volume = bars.reduce((a, b) => a + b.volume, 0);
  const block = (shift: number): Raw => ({ open: fixed(open + shift, 4), high: fixed(high + shift, 4), low: fixed(low + shift, 4), close: fixed(close + shift, 4) });
  return {
    end_period_ts: end,
    bid: block(-1),
    ask: block(1),
    price: { ...block(0), mean: fixed(close, 4), previous: fixed(open, 4) },
    volume: fixed(volume, 2),
    volume_notional_value_dollars: fixed(volume * close, 6),
    open_interest: fixed(300_000, 2),
    open_interest_notional_value_dollars: fixed(300_000 * close, 6),
  };
}

/** The trades in `[lo, hi]` (Unix seconds), newest first: at most one a minute, at a moment fixed to the microsecond. */
function perpTrades(s: PerpSpec, lo: number, hi: number): Raw[] {
  const seed = hashString(s.ticker) ^ 0x7ade;
  const out: Raw[] = [];
  for (let k = Math.floor(hi / MINUTE); k >= Math.floor(lo / MINUTE); k--) {
    if (unit(seed, k) >= s.activity || !perpOpen(s, k * MINUTE)) continue;
    const micros = Math.floor(unit(seed ^ 1, k) * 60_000_000);
    const ts = k * MINUTE + Math.floor(micros / 1_000_000);
    if (ts < lo || ts > hi) continue;
    const ms = new Date(k * MINUTE * 1000 + Math.floor(micros / 1000)).toISOString();
    out.push({
      trade_id: `syn-${s.ticker}-${k}`, ticker: s.ticker,
      count: fixed((1 + Math.floor(unit(seed ^ 2, k) * 20)) * (s.fractional ? 25 : 100), 2),
      price: fixed(perpPrice(s, ts) + (unit(seed ^ 3, k) < 0.5 ? 0 : 1), 4),
      created_time: `${ms.slice(0, -1)}${String(micros % 1000).padStart(3, '0')}Z`,
      taker_side: unit(seed ^ 4, k) < 0.5 ? 'bid' : 'ask', is_block_trade: false,
    });
  }
  return out;
}

/** A funding rate as Kalshi sends it, a JSON number: most periods 0. */
const fundingRate = (s: PerpSpec, t: number): number => [0, 0, 0, 0.0000125, -0.0000125, 0.000025][Math.floor(unit(hashString(s.ticker) ^ 0xf0, Math.floor(t / HOUR)) * 6)]!;

/** The funding times in `[lo, hi]`, newest first. */
function fundingTimes(s: PerpSpec, lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let day = Math.floor(hi / DAY); day >= Math.floor(lo / DAY); day--) {
    for (const at of [...s.fundingAt].reverse()) if (day * DAY + at >= lo && day * DAY + at <= hi) out.push(day * DAY + at);
  }
  return out;
}

/**
 * Kalshi's public margin reads over HTTP (docs/kalshi-facts.md, "Perpetuals") for `perps`: the markets list (`status`), a
 * market, its book (`depth`; served best last), its candles (`period_interval` 1, 60 or 1440, refused past 5,000; the candle in progress
 * served, with its trades so far, when `end_ts` reaches past its period's end, as production serves it), the trades (newest first,
 * cursor paging, `limit` 1 to 1,000), the funding estimate and history, and the risk parameters. An unknown ticker is a 404 on a
 * market's own paths and an empty 200 on the list reads. Null for any other path.
 */
function marginRoute(path: string, parts: string[], qs: URLSearchParams, nowSeconds: number, all: readonly PerpSpec[]): { status: number; body: unknown } | null {
  const now = Math.floor(nowSeconds);
  const fail = (status: number, message: string) => ({ status, body: { code: status === 404 ? 'not_found' : 'bad_request', message: `synthetic: ${message}` } });
  const whole = (name: string): number | null | undefined => {
    const v = qs.get(name);
    if (v === null || v === '') return undefined;
    return /^\d+$/.test(v) ? Number(v) : null;
  };
  const ticker = qs.get('ticker') || undefined;
  const perps = all.filter((s) => ticker === undefined || s.ticker === ticker);
  if (path === 'margin/markets') {
    const status = qs.get('status') || undefined;
    if (status !== undefined && !['inactive', 'active', 'finalized'].includes(status)) return fail(400, 'unknown status');
    return { status: 200, body: { markets: all.filter((s) => status === undefined || s.status === status).map((s) => perpMarketRaw(s, now)) } };
  }
  if (parts[0] === 'margin' && parts[1] === 'markets' && (parts.length === 3 || parts.length === 4)) {
    const s = all.find((p) => p.ticker === parts[2]);
    if (!s) return fail(404, 'not found');
    if (parts.length === 3) return { status: 200, body: { market: perpMarketRaw(s, now) } };
    if (parts[3] === 'orderbook') {
      const depth = whole('depth');
      if (depth === null) return fail(400, 'depth is a whole number');
      const book = perpBook(s, now);
      const served = (side: [string, string][]) => (depth ? side.slice(0, depth) : side).reverse();
      return { status: 200, body: { orderbook: { bids: served(book.bids), asks: served(book.asks) } } };
    }
    if (parts[3] !== 'candlesticks') return null;
    const start = whole('start_ts');
    const end = whole('end_ts');
    const interval = whole('period_interval');
    if (start == null || end == null || end < start) return fail(400, 'start_ts and end_ts are required whole seconds, the end not before the start');
    if (interval !== 1 && interval !== 60 && interval !== 1440) return fail(400, 'period_interval must be 1, 60 or 1440');
    const period = interval * MINUTE;
    if ((end - start) / period > MARGIN_CANDLE_CAP) return fail(400, 'requested time range is past the 5000 candlesticks allowed');
    const candles: Raw[] = [];
    // Ends on the period's grid; a day's at New York midnight, following daylight saving (production's, read 2026-11-27: 05:00 UTC in winter).
    // The last is the end of the period under way at `now`, once begun (production's, read 2026-12-03).
    const daily = interval === 1440;
    const atOrAfter = (t: number) => (daily ? (easternMidnightAtOrBefore(t) === t ? t : nextEasternMidnight(t)) : Math.ceil(t / period) * period);
    const first = atOrAfter(start);
    const last = s.status === 'active' ? Math.min(end, atOrAfter(now)) : -1;
    for (let e = first; e <= last; e = daily ? nextEasternMidnight(e) : e + period) {
      const c = perpCandle(s, e, period, now);
      if (c) candles.push(c);
    }
    return { status: 200, body: { ticker: s.ticker, candlesticks: candles } };
  }
  if (path === 'margin/trades') {
    const limit = qs.get('limit') === null ? 100 : Number(qs.get('limit'));
    const cursor = /^(\d+)\.(\d+)$/.exec(qs.get('cursor') || '0.0');
    const minTs = whole('min_ts');
    const maxTs = whole('max_ts');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !cursor || minTs === null || maxTs === null) return fail(400, 'invalid limit, cursor, min_ts or max_ts');
    // A cursor keeps the first page's moment, so the pages after it don't shift as new trades arrive.
    const asOf = cursor[1] === '0' ? now : Number(cursor[1]);
    const offset = Number(cursor[2]);
    const lo = Math.max(minTs ?? 0, asOf - PERP_TRADE_DAYS * DAY);
    const hi = Math.min(maxTs ?? asOf, asOf);
    const byNewest = (a: Raw, b: Raw) => String(b.created_time).localeCompare(String(a.created_time));
    const list = qs.get('is_block_trade') === 'true' ? [] : perps.flatMap((s) => perpTrades(s, lo, hi)).sort(byNewest);
    return { status: 200, body: { trades: list.slice(offset, offset + limit), cursor: offset + limit < list.length ? `${asOf}.${offset + limit}` : '' } };
  }
  if (path === 'margin/funding_rates/estimate') {
    if (ticker === undefined) return fail(400, 'ticker is required');
    const s = perps[0];
    if (!s) return { status: 200, body: {} };
    const next = Math.min(...[0, 1].flatMap((d) => s.fundingAt.map((at) => (Math.floor(now / DAY) + d) * DAY + at)).filter((t) => t > now));
    if (s.status !== 'active') return { status: 200, body: { market_ticker: s.ticker, next_funding_time: iso(next) } };
    const premium = Math.round((unit(hashString(s.ticker) ^ 0x9e, now) - 0.5) * 400);
    return {
      status: 200,
      body: {
        market_ticker: s.ticker, computed_time: iso(now), funding_rate: fundingRate(s, next), mark_price: fixed(perpPrice(s, now), 4),
        next_funding_time: iso(next), premium_index: fixed(premium, 6), premium_index_ts: iso(now - 1),
      },
    };
  }
  // The premium index a second (Kalshi's informational series), at most an hour a read, as production refuses more (read 2026-12-04).
  if (path === 'margin/funding_rates/premium_index') {
    if (ticker === undefined) return fail(400, 'ticker is required');
    const start = whole('start_ts');
    const end = whole('end_ts');
    if (start === null || end === null || start === undefined || end === undefined || end <= start || end - start > 3600) return fail(400, 'a range of at most an hour');
    const s = perps[0];
    const points = s && s.status === 'active' ? Array.from({ length: Math.max(0, Math.min(end, now) - start) }, (_, i) => start + i).map((t) => ({ premium_index: fixed(Math.round((unit(hashString(s.ticker) ^ 0x9e, t) - 0.5) * 400), 6), second_ts: iso(t) })) : [];
    return { status: 200, body: { points } };
  }
  if (path === 'margin/funding_rates/historical') {
    const start = whole('start_ts');
    const end = whole('end_ts');
    if (start === null || end === null) return fail(400, 'start_ts and end_ts are whole seconds');
    const lo = Math.max(start ?? 0, now - PERP_FUNDING_DAYS * DAY);
    const hi = Math.min(end ?? now, now);
    const list = perps
      .filter((s) => s.status === 'active')
      .flatMap((s) => fundingTimes(s, lo, hi).map((t) => ({ market_ticker: s.ticker, funding_time: iso(t), funding_rate: fundingRate(s, t), mark_price: fixed(perpPrice(s, t), 4) })))
      .sort((a, b) => b.funding_time.localeCompare(a.funding_time));
    return { status: 200, body: { funding_rates: list } };
  }
  if (path === 'margin/risk_parameters') {
    const multipliers = Object.fromEntries(all.map((s) => [s.ticker, s.initialMarginMultiplier]));
    return { status: 200, body: { liquidation_margin_ratio_threshold: 1, queue_entry_margin_ratio_threshold: 1.1, initial_margin_multiplier: multipliers } };
  }
  return null;
}

/**
 * Newest created first, as Kalshi lists settled markets (checked 2026-11-12: `created_time` never steps up down the list, while the
 * close times do). Markets created together are ordered by event and then ticker, so an event's markets stay together.
 */
const byCreatedNewestFirst = (a: { createdTs: number; event: string; ticker: string }, b: { createdTs: number; event: string; ticker: string }): number =>
  b.createdTs - a.createdTs || a.event.localeCompare(b.event) || a.ticker.localeCompare(b.ticker);

export class SyntheticKalshi implements CatalogClient, CandleClient {
  readonly environment: KalshiEnvironment;
  private readonly now: () => number;
  private readonly latencyMs: number;
  private readonly pageSize: number;
  private readonly staleMarchStamp: boolean;
  /** Midnight UTC of the day the source was created: the anchor every market's dates hang from. */
  private readonly anchor: number;
  /** The perps, the drills' loops placed from when the source was created (`syntheticPerps`). */
  private readonly perps: readonly PerpSpec[];
  private readonly specs: MarketSpec[];
  private readonly eventSpecs: EventSpec[];
  private readonly cutoff: HistoricalCutoff;
  private readonly restDelayMs: number;
  /** The second set, when `events` is on. */
  private readonly world: SyntheticEventSet | undefined;
  /** The registered keys, for checking the signed reads' signatures and scopes, registered like the WebSocket fake's. */
  private readonly keys = new Map<string, RegisteredKey>();

  constructor(opts: SyntheticOptions = {}) {
    this.environment = opts.environment ?? 'production';
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.latencyMs = opts.latencyMs ?? 0;
    this.pageSize = opts.pageSize ?? 5;
    this.staleMarchStamp = opts.staleMarchStamp ?? true;
    this.restDelayMs = Math.max(0, opts.restDelayMs ?? 0);
    if (opts.events) this.world = new SyntheticEventSet({ seed: opts.seed, startTs: opts.startTs ?? Math.floor(this.now()) });
    const t0 = Math.floor(this.now() / DAY) * DAY;
    this.anchor = t0;
    this.perps = syntheticPerps(this.now());
    this.cutoff = { marketSettledTs: t0 - 30 * DAY, tradesCreatedTs: t0 - 30 * DAY, ordersUpdatedTs: t0 - 30 * DAY };

    const specs: MarketSpec[] = [];
    const events: EventSpec[] = [];
    const add = (e: EventSpec, list: Omit<MarketSpec, 'eventTicker'>[]) => {
      events.push(e);
      for (const m of list) specs.push({ ...m, eventTicker: e.eventTicker });
    };

    // A ladder of strikes on a busy daily index.
    add(
      { eventTicker: 'KXSYNBUSY-TODAY', seriesTicker: 'KXSYNBUSY', title: 'Synthetic busy index close', subTitle: 'Today' },
      [45, 50, 55, 60, 65].map((strike, i) => ({
        ticker: `KXSYNBUSY-TODAY-T${strike}`,
        title: `Will the synthetic busy index close above ${strike}?`,
        yesSubTitle: `Above ${strike}`,
        status: 'active' as const,
        openTs: t0 - 10 * DAY,
        closeTs: t0 + 5 * DAY,
        expirationTs: t0 + 5 * DAY,
        settlementTs: null,
        result: null,
        activity: 0.75 - i * 0.1,
        base: 8500 - i * 1700,
      })),
    );
    add(
      { eventTicker: 'KXSYNQUIET-WEEK', seriesTicker: 'KXSYNQUIET', title: 'Synthetic quiet index', subTitle: 'This week' },
      [10, 20, 30].map((strike, i) => ({
        ticker: `KXSYNQUIET-WEEK-T${strike}`,
        title: `Will the synthetic quiet index reach ${strike}?`,
        yesSubTitle: `Reaches ${strike}`,
        status: 'active' as const,
        openTs: t0 - 20 * DAY,
        closeTs: t0 + 20 * DAY,
        expirationTs: t0 + 21 * DAY,
        settlementTs: null,
        result: null,
        activity: 0.01 / (i + 1),
        base: 6000 - i * 2000,
      })),
    );
    add(
      { eventTicker: 'KXSYNOLD-CUP', seriesTicker: 'KXSYNOLD', title: 'Synthetic cup final', subTitle: 'Two months ago' },
      [
        { name: 'Reds', result: 'yes' as const, base: 5500 },
        { name: 'Blues', result: 'no' as const, base: 4500 },
      ].map((side) => ({
        ticker: `KXSYNOLD-CUP-${side.name.toUpperCase()}`,
        title: `Will the ${side.name} win the synthetic cup?`,
        yesSubTitle: side.name,
        status: 'finalized' as const,
        openTs: t0 - 90 * DAY,
        closeTs: t0 - 61 * DAY,
        expirationTs: t0 - 60 * DAY,
        settlementTs: t0 - 60 * DAY,
        result: side.result,
        activity: 0.3,
        base: side.base,
      })),
    );
    add(
      { eventTicker: 'KXSYNMISC-RECENT', seriesTicker: 'KXSYNMISC', title: 'Synthetic recent vote', subTitle: 'Three days ago' },
      [
        {
          ticker: 'KXSYNMISC-RECENT-YES',
          title: 'Did the synthetic motion pass?',
          yesSubTitle: 'Passed',
          status: 'finalized' as const,
          openTs: t0 - 12 * DAY,
          closeTs: t0 - 3 * DAY,
          expirationTs: t0 - 3 * DAY,
          settlementTs: t0 - 3 * DAY,
          // Listed long before it opened, so the miscellany's settled markets are listed in a different order by creation (this one
          // newest to close, but older than the slow ruling) than by close, as Kalshi's settled lists are (checked 2026-11-12).
          createdTs: t0 - 50 * DAY,
          result: 'yes' as const,
          activity: 0.4,
          base: 3000,
        },
      ],
    );
    // Opened and settled around the March 2026 clock change, so its daily bars cross it.
    const dstOpen = easternMidnight(2026, 3, 1);
    const dstClose = easternMidnight(2026, 3, 21);
    add(
      { eventTicker: 'KXSYNMISC-MARCH', seriesTicker: 'KXSYNMISC', title: 'Synthetic March contest', subTitle: 'Across the clock change' },
      [
        {
          ticker: 'KXSYNMISC-MARCH-A',
          title: 'Will the synthetic March contest go to the home side?',
          yesSubTitle: 'Home side',
          status: 'finalized' as const,
          openTs: dstOpen,
          closeTs: dstClose,
          expirationTs: dstClose,
          settlementTs: dstClose + HOUR,
          result: 'no' as const,
          activity: 0.2,
          base: 5000,
        },
      ],
    );
    // Closed twenty days ago and settled ten days ago: the last trades are far from the settlement.
    add(
      { eventTicker: 'KXSYNMISC-LAG', seriesTicker: 'KXSYNMISC', title: 'Synthetic slow ruling', subTitle: 'Long wait for the result' },
      [
        {
          ticker: 'KXSYNMISC-LAG-A',
          title: 'Will the synthetic ruling favour the claimant?',
          yesSubTitle: 'Claimant wins',
          status: 'finalized' as const,
          openTs: t0 - 40 * DAY,
          closeTs: t0 - 20 * DAY,
          expirationTs: t0 - 10 * DAY,
          settlementTs: t0 - 10 * DAY,
          result: 'yes' as const,
          activity: 0.3,
          base: 4000,
        },
      ],
    );
    add(
      { eventTicker: 'KXSYNMISC-SHUT', seriesTicker: 'KXSYNMISC', title: 'Synthetic closed question', subTitle: 'Closed, not settled' },
      [
        {
          ticker: 'KXSYNMISC-SHUT-A',
          title: 'Will the synthetic review find a fault?',
          yesSubTitle: 'Finds a fault',
          status: 'closed' as const,
          openTs: t0 - 15 * DAY,
          closeTs: t0 - 2 * DAY,
          expirationTs: t0 + 20 * DAY,
          settlementTs: null,
          result: null,
          activity: 0.25,
          base: 7000,
        },
      ],
    );
    add(
      { eventTicker: 'KXSYNMISC-EDGE', seriesTicker: 'KXSYNMISC', title: 'Synthetic edge cases', subTitle: 'Paused and not yet open' },
      [
        {
          ticker: 'KXSYNMISC-EDGE-PAUSED',
          title: 'Will the synthetic trading pause end today?',
          yesSubTitle: 'Ends today',
          status: 'inactive' as const,
          openTs: t0 - 4 * DAY,
          closeTs: t0 + 10 * DAY,
          expirationTs: t0 + 10 * DAY,
          settlementTs: null,
          result: null,
          activity: 0.1,
          base: 2500,
        },
        {
          ticker: 'KXSYNMISC-EDGE-LATER',
          title: 'Will the synthetic launch happen next month?',
          yesSubTitle: 'Launches',
          status: 'initialized' as const,
          openTs: t0 + 7 * DAY,
          closeTs: t0 + 40 * DAY,
          expirationTs: t0 + 40 * DAY,
          settlementTs: null,
          result: null,
          activity: 0,
          base: 5000,
        },
      ],
    );
    this.specs = specs;
    this.eventSpecs = events;
  }

  // ---- Waiting ---------------------------------------------------------------

  private async wait(): Promise<void> {
    if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
  }

  /** Makes the answer now and hands it over `restDelayMs` later (a failure too). */
  private async late<T>(make: () => T, signal?: AbortSignal): Promise<T> {
    if (this.restDelayMs <= 0) return make();
    let value: T;
    try {
      value = make();
    } catch (err) {
      await sleep(this.restDelayMs, signal);
      throw err;
    }
    await sleep(this.restDelayMs, signal);
    return value;
  }

  /**
   * Registers a key's public half, as Kalshi's website would: the signed reads must be signed with a registered key, and the
   * portfolio reads and the key list need the `read` scope (the trade-only trading key can't read orders, fills, positions or the
   * balance on Kalshi). The scopes default to `['read']`, and the name to "improvedbroccoli read" or, without `read`, "improvedbroccoli trading".
   */
  addKey(keyId: string, publicKey: string | KeyObject, opts: { scopes?: string[]; name?: string } = {}): void {
    const scopes = [...(opts.scopes ?? ['read'])];
    this.keys.set(keyId, {
      keyId,
      publicKey: typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey,
      scopes,
      name: opts.name ?? (scopes.includes('read') ? 'improvedbroccoli read' : 'improvedbroccoli trading'),
    });
  }

  // ---- Prices ----------------------------------------------------------------

  private spec(ticker: string): MarketSpec | undefined {
    return this.specs.find((s) => s.ticker === ticker);
  }

  /** A market settled before the historical cutoff is archived: Kalshi serves it from the historical tier only. */
  private isArchived(s: MarketSpec): boolean {
    return s.settlementTs !== null && s.settlementTs < this.cutoff.marketSettledTs;
  }

  /** The price path: a slow drift plus a faster wobble, in whole cents, kept away from the edges. */
  private priceAt(s: MarketSpec, minute: number): number {
    const seed = hashString(s.ticker);
    const slow = smooth(seed, minute, 1440 * 2) - 0.5;
    const fast = smooth(seed ^ 0x55aa, minute, 40) - 0.5;
    let p = s.base + slow * 3000 + fast * 600;
    if (s.result !== null && s.settlementTs !== null) {
      // Heading for the answer in the last day of trading.
      const toClose = (s.closeTs - minute * MINUTE) / DAY;
      if (toClose < 1) {
        const pull = 1 - Math.max(0, toClose);
        p += ((s.result === 'yes' ? 9900 : 100) - p) * pull * pull;
      }
    }
    return Math.min(9700, Math.max(300, Math.round(p / 100) * 100));
  }

  /** The contracts (in hundredths) bought in one minute: 1 to 20 whole contracts when a trade happens, else none. The one quantity both a bar's volume and the open interest's growth are made from. */
  private minuteVolume(s: MarketSpec, minute: number): number {
    return this.tradesAt(s, minute) ? 100 * (1 + (mix(hashString(s.ticker) ^ 0x0b1e, minute) % 20)) : 0;
  }

  /** Per market: `minuteVolume` for each minute from the one the market opens in, added up as far as they were asked for. */
  private readonly openInterestSums = new Map<string, number[]>();

  /**
   * The open interest at an instant (in hundredths of a contract): a starting count plus the contracts traded in every minute
   * before it, so it grows with the trading and never falls, as Kalshi's count of contracts bought (without netting) does. Its growth
   * over a bar is exactly that bar's volume, so it never exceeds it. Deterministic per market, whatever order it is asked in.
   */
  private openInterestAt(s: MarketSpec, ts: number): number {
    const first = Math.ceil(s.openTs / MINUTE);
    const last = Math.ceil(s.closeTs / MINUTE); // no trades from here on
    const n = Math.max(0, Math.min(Math.floor(ts / MINUTE), last) - first);
    let sums = this.openInterestSums.get(s.ticker);
    if (!sums) {
      sums = [0];
      this.openInterestSums.set(s.ticker, sums);
    }
    for (let i = sums.length - 1; i < n; i++) sums.push(sums[i]! + this.minuteVolume(s, first + i));
    return OPEN_INTEREST_START + sums[n]!;
  }

  /** The instant the newest one-minute bar (the one REST serves) ends at, as of `nowSeconds`: the start of the minute, held at the close. */
  private newestEdge(s: MarketSpec, nowSeconds: number): number {
    return Math.floor(Math.min(nowSeconds, s.closeTs) / MINUTE) * MINUTE;
  }

  /** A bar's bid and ask offsets from its price: its spread is 1 to 4 cents (it steps from bar to bar by the bar's end), the bid below by half of it rounded down, the ask above by the rest. Prices stay within 300..9700, so both quotes stay within 100..9900. */
  private spreadOffsets(s: MarketSpec, endTs: number): { bidOff: number; askOff: number } {
    const spreadCents = 1 + (mix(hashString(s.ticker) ^ 0x5eed, endTs) % 4);
    return { bidOff: -Math.floor(spreadCents / 2) * 100, askOff: Math.ceil(spreadCents / 2) * 100 };
  }

  /**
   * What this fake's market object says as of `nowSeconds`, as the end of its newest one-minute bar does: the last trade's price (the
   * base price before any), the open interest, and the volume traded since the market opened (all in hundredths of a contract). It is
   * what the WebSocket fake's walk starts from, so its live bars continue where this history ends. Undefined for a ticker this fake
   * doesn't hold.
   */
  walkStart(ticker: string, nowSeconds: number): { last: number; openInterest: number; volume: number } | undefined {
    const s = this.spec(ticker);
    if (!s) return undefined;
    const edge = this.newestEdge(s, nowSeconds);
    const openInterest = this.openInterestAt(s, edge);
    return { last: this.lastTradePrice(s, edge / MINUTE - 1) ?? s.base, openInterest, volume: openInterest - OPEN_INTEREST_START };
  }

  /**
   * The bid and ask (in $0.0001 units) the REST fake gives as of `nowSeconds`: the market object's quote, and the close of the newest
   * one-minute bar's quotes (same price, same spread rule). Undefined for an unknown market, or before it opens.
   */
  quoteAt(ticker: string, nowSeconds: number): { bid: number; ask: number } | undefined {
    const s = this.spec(ticker);
    if (!s || nowSeconds < s.openTs) return undefined;
    const edge = this.newestEdge(s, nowSeconds);
    const { bidOff, askOff } = this.spreadOffsets(s, edge);
    const last = this.lastTradePrice(s, edge / MINUTE - 1) ?? s.base;
    return { bid: last + bidOff, ask: last + askOff };
  }

  /** The open interest (in hundredths of a contract) as of `nowSeconds`, as the newest one-minute bar and the market object say it. Undefined for an unknown market. */
  openInterestNow(ticker: string, nowSeconds: number): number | undefined {
    const s = this.spec(ticker);
    return s ? this.openInterestAt(s, this.newestEdge(s, nowSeconds)) : undefined;
  }

  private tradesAt(s: MarketSpec, minute: number): boolean {
    const t = minute * MINUTE;
    return t >= s.openTs && t < s.closeTs && unit(hashString(s.ticker), minute) < s.activity;
  }

  /** The price of the last trade at or before this minute, looking back up to three days. */
  private lastTradePrice(s: MarketSpec, minute: number): number | null {
    for (let m = minute, n = 0; n < 4320 && m * MINUTE >= s.openTs; m--, n++) {
      if (this.tradesAt(s, m)) return this.priceAt(s, m);
    }
    return null;
  }

  private bar(s: MarketSpec, endTs: number, periodSeconds: number): Candle | null {
    const startMinute = (endTs - periodSeconds) / MINUTE;
    const endMinute = endTs / MINUTE;
    let first: number | null = null;
    let last: number | null = null;
    let high = 0;
    let low = Infinity;
    let sum = 0;
    let trades = 0;
    let volume = 0;
    for (let m = Math.ceil(startMinute); m < endMinute; m++) {
      if (!this.tradesAt(s, m)) continue;
      volume += this.minuteVolume(s, m);
      const p = this.priceAt(s, m);
      first ??= p;
      last = p;
      high = Math.max(high, p);
      low = Math.min(low, p);
      sum += p;
      trades += 1;
    }
    const previous = this.lastTradePrice(s, Math.ceil(startMinute) - 1);
    const inLife = endTs - periodSeconds < s.closeTs && endTs > s.openTs;
    if (!inLife) return null;
    const quote = (center: number | null, d: number): Ohlc => ({
      open: center === null ? null : center + d,
      high: center === null ? null : center + d,
      low: center === null ? null : center + d,
      close: center === null ? null : center + d,
    });
    const { bidOff, askOff } = this.spreadOffsets(s, endTs);
    const openInterest = this.openInterestAt(s, endTs);
    if (trades === 0) {
      // Kalshi returns a bar with no trade only occasionally; here, about one in thirty.
      if (previous === null || unit(hashString(s.ticker) ^ 0x1234, endTs) > 0.03) return null;
      return {
        openTs: endTs - periodSeconds,
        endTs,
        periodMinutes: periodSeconds / MINUTE,
        price: { open: null, high: null, low: null, close: null, mean: null, previous },
        yesBid: quote(previous, bidOff),
        yesAsk: quote(previous, askOff),
        volume: 0,
        openInterest,
      };
    }
    return {
      openTs: endTs - periodSeconds,
      endTs,
      periodMinutes: periodSeconds / MINUTE,
      price: { open: first, high, low, close: last, mean: Math.round(sum / trades), previous },
      yesBid: { open: first! + bidOff, high: high + bidOff, low: low + bidOff, close: last! + bidOff },
      yesAsk: { open: first! + askOff, high: high + askOff, low: low + askOff, close: last! + askOff },
      volume,
      openInterest,
    };
  }

  private candlesFor(ticker: string, q: { startTs: number; endTs: number; periodMinutes: 1 | 60 | 1440 }, askingArchive: boolean): Candle[] {
    const s = this.spec(ticker);
    if (!s && this.world?.exists(ticker, this.now())) return this.eventCandles(this.world, ticker, q, askingArchive);
    if (!s) throw new KalshiHttpError(404, `/candlesticks/${ticker}`, 'not found');
    const period = q.periodMinutes * MINUTE;
    // The tier that doesn't hold the market says "not found", as the real one does.
    const archived = this.isArchived(s);
    if (archived !== askingArchive) throw new KalshiHttpError(404, `/candlesticks/${ticker}`, 'not found');
    if ((q.endTs - q.startTs) / period > 5000) throw new KalshiHttpError(400, '/candlesticks', 'max candlesticks: 5000');
    const out: Candle[] = [];
    const nowEdge = Math.floor(this.now() / period) * period;
    if (q.periodMinutes === 1440) {
      const staleDay = easternMidnight(2026, 3, 9);
      // Only bars that have ended, as for the hourly and minute ones: the forming day's bar is never served.
      for (let end = easternMidnightOnOrAfter(q.startTs - HOUR); end <= q.endTs && end <= this.now(); end = easternMidnightOnOrAfter(end + 1)) {
        const stamped = this.staleMarchStamp && end === staleDay ? end + HOUR : end;
        if (stamped < q.startTs || stamped > q.endTs) continue;
        const c = this.bar(s, stamped, period);
        if (c) out.push(c);
      }
    } else {
      for (let end = Math.ceil(q.startTs / period) * period; end <= q.endTs && end <= nowEdge; end += period) {
        const c = this.bar(s, end, period);
        if (c) out.push(c);
      }
    }
    return out;
  }

  /**
   * The second set's bars, made from the set's own trades (so they match the WebSocket fake's): no bar for a period without a
   * trade, the quotes' range over the period's start, its trades and its end. None of these markets is in the archive.
   */
  private eventCandles(world: SyntheticEventSet, ticker: string, q: { startTs: number; endTs: number; periodMinutes: 1 | 60 | 1440 }, askingArchive: boolean): Candle[] {
    if (askingArchive) throw new KalshiHttpError(404, `/candlesticks/${ticker}`, 'not found');
    const period = q.periodMinutes * MINUTE;
    if ((q.endTs - q.startTs) / period > 5000) throw new KalshiHttpError(400, '/candlesticks', 'max candlesticks: 5000');
    const nowEdge = Math.floor(this.now() / period) * period;
    const ends: number[] = [];
    if (q.periodMinutes === 1440) {
      for (let end = easternMidnightOnOrAfter(q.startTs - HOUR); end <= q.endTs && end <= this.now(); end = easternMidnightOnOrAfter(end + 1)) {
        if (end >= q.startTs) ends.push(end);
      }
    } else {
      for (let end = Math.ceil(q.startTs / period) * period; end <= q.endTs && end <= nowEdge; end += period) ends.push(end);
    }
    const out: Candle[] = [];
    // The event views' fixed data: a constant open interest, not charted with the open-interest pane by any check.
    const oi = world.openInterest(ticker);
    for (const end of ends) {
      const start = end - period;
      if (end <= world.openTs(ticker)) continue;
      const trades = world.trades(ticker, start, Math.min(end, this.now() + 0.001));
      if (trades.length === 0) continue;
      const prices = trades.map((t) => t.yesPrice);
      const closeAt = Math.min(end, world.closeTs(ticker, end), this.now());
      const quotes = [world.quote(ticker, Math.max(start, world.openTs(ticker))), ...trades.map((t) => world.quote(ticker, t.tsMs / 1000)), world.quote(ticker, closeAt - 1)];
      const side = (pick: (x: { bid: number; ask: number }) => number): Ohlc => ({
        open: pick(quotes[0]!),
        high: Math.max(...quotes.map(pick)),
        low: Math.min(...quotes.map(pick)),
        close: pick(quotes.at(-1)!),
      });
      const volume = trades.reduce((sum, t) => sum + t.count, 0);
      const weighted = trades.reduce((sum, t) => sum + t.yesPrice * t.count, 0);
      out.push({
        openTs: start,
        endTs: end,
        periodMinutes: q.periodMinutes,
        price: {
          open: prices[0]!,
          high: Math.max(...prices),
          low: Math.min(...prices),
          close: prices.at(-1)!,
          mean: Math.round(weighted / volume),
          previous: world.lastTrade(ticker, start - 0.001)?.yesPrice ?? null,
        },
        yesBid: side((x) => x.bid),
        yesAsk: side((x) => x.ask),
        volume,
        openInterest: oi,
      });
    }
    return out;
  }

  async candles(
    _seriesTicker: string,
    ticker: string,
    q: { startTs: number; endTs: number; periodMinutes: 1 | 60 | 1440 },
  ): Promise<Candle[]> {
    await this.wait();
    return this.late(() => this.candlesFor(ticker, q, false));
  }

  async historicalCandles(ticker: string, q: { startTs: number; endTs: number; periodMinutes: 1 | 60 | 1440 }): Promise<Candle[]> {
    await this.wait();
    return this.late(() => this.candlesFor(ticker, q, true));
  }

  // ---- Catalog objects --------------------------------------------------------

  private rawMarket(s: MarketSpec): Raw {
    const now = this.now();
    const start = this.walkStart(s.ticker, now)!;
    const last = start.last;
    const live = s.status === 'active' || s.status === 'inactive';
    // The quote is the newest one-minute bar's close, spread rule included, so a grid or ladder and the chart agree.
    const quote = live ? this.quoteAt(s.ticker, now) : undefined;
    const bid = quote?.bid ?? null;
    const ask = quote?.ask ?? null;
    return {
      ticker: s.ticker,
      event_ticker: s.eventTicker,
      exchange_index: 0,
      market_type: 'binary',
      status: s.status,
      title: s.title,
      yes_sub_title: s.yesSubTitle,
      no_sub_title: `Not: ${s.yesSubTitle}`,
      rules_primary: 'Synthetic rules: this market exists only in improvedbroccoli\'s test data.',
      rules_secondary: '',
      created_time: iso(s.createdTs ?? s.openTs - DAY),
      open_time: iso(s.openTs),
      close_time: iso(s.closeTs),
      expiration_time: iso(s.expirationTs),
      expected_expiration_time: iso(s.expirationTs),
      updated_time: iso(this.anchor),
      settlement_ts: s.settlementTs === null ? undefined : iso(s.settlementTs),
      result: s.result ?? '',
      price_level_structure: 'linear_cent',
      price_ranges: [{ start: '0.0000', end: '1.0000', step: '0.0100' }],
      notional_value_dollars: '1.0000',
      yes_bid_dollars: bid === null ? undefined : dollars(bid),
      yes_ask_dollars: ask === null ? undefined : dollars(ask),
      no_bid_dollars: ask === null ? undefined : dollars(10000 - ask),
      no_ask_dollars: bid === null ? undefined : dollars(10000 - bid),
      last_price_dollars: dollars(last),
      volume_fp: (start.volume / 100).toFixed(2), // the contracts traded since the open, the sum the open interest grows by
      volume_24h_fp: live ? (s.activity * 144_000).toFixed(2) : '0.00',
      open_interest_fp: (start.openInterest / 100).toFixed(2),
      yes_bid_size_fp: '10.00',
      yes_ask_size_fp: '5.00',
    };
  }

  private marketOf(s: MarketSpec): Market {
    return parseMarket(this.rawMarket(s));
  }

  private rawEvent(e: EventSpec): Raw {
    return {
      event_ticker: e.eventTicker,
      series_ticker: e.seriesTicker,
      title: e.title,
      sub_title: e.subTitle,
      category: SERIES.find((x) => x.ticker === e.seriesTicker)?.category ?? '',
      exchange_index: 0,
      mutually_exclusive: false,
      collateral_return_type: '',
      strike_period: '',
      settlement_sources: [{ name: 'Synthetic Source', url: 'https://source.test' }],
      last_updated_ts: iso(this.anchor),
    };
  }

  private eventOf(e: EventSpec): KalshiEvent {
    return parseEvent(this.rawEvent(e));
  }

  private rawSeries(x: (typeof SERIES)[number]): Raw {
    return {
      ticker: x.ticker,
      title: x.title,
      category: x.category,
      tags: ['Synthetic'],
      frequency: x.frequency,
      settlement_sources: [{ name: 'Synthetic Source', url: 'https://source.test' }],
      fee_type: 'quadratic',
      fee_multiplier: 1,
      exchange_index: 0,
      last_updated_ts: iso(this.anchor),
    };
  }

  private seriesOf(x: (typeof SERIES)[number]): Series {
    return parseSeries(this.rawSeries(x));
  }

  // ---- Both sets, as Kalshi's JSON ------------------------------------------------
  // The default set comes first and is filtered as it always was; the second set is added only when `events` is on.

  private seriesRaws(now: number): Raw[] {
    const out = SERIES.map((x) => this.rawSeries(x));
    if (this.world) for (const t of this.world.seriesTickers()) out.push(this.world.rawSeries(t, now)!);
    return out;
  }

  private seriesRaw(ticker: string, now: number): Raw | null {
    const x = SERIES.find((s) => s.ticker === ticker);
    if (x) return this.rawSeries(x);
    return this.world?.rawSeries(ticker, now) ?? null;
  }

  private eventRaw(eventTicker: string, now: number, nested?: Raw[]): Raw | null {
    const e = this.eventSpecs.find((x) => x.eventTicker === eventTicker);
    if (e) return nested ? { ...this.rawEvent(e), markets: nested } : this.rawEvent(e);
    return this.world?.rawEvent(eventTicker, now, nested) ?? null;
  }

  /**
   * The events a listing returns, in order. The default set's events answer `open`, `closed` and `settled` as they always have
   * (and `unopened` with none); the second set's also answer `unopened` (an event with an `initialized` market), and its
   * `closed` includes a determined market, as Kalshi's does. With `status=open` or `unopened` they come in ascending `strike_date`
   * (verified on Kalshi, 2026-11-12); the default set's events have no date and stay first, as they were.
   */
  private eventRows(q: EventFilter, now: number): { ticker: string; raw: (nested?: Raw[]) => Raw }[] {
    const matches = (statuses: Set<string>, second: boolean): boolean => {
      if (q.status === 'open') return statuses.has('active') || statuses.has('inactive');
      if (q.status === 'closed') return statuses.has('closed') || (second && statuses.has('determined'));
      if (q.status === 'settled') return statuses.has('finalized');
      if (q.status === 'unopened') return second && statuses.has('initialized');
      return false;
    };
    const keep = this.eventSpecs.filter((e) => {
      if (q.seriesTicker !== undefined && e.seriesTicker !== q.seriesTicker) return false;
      if (q.eventTickers !== undefined && !q.eventTickers.includes(e.eventTicker)) return false;
      const own = this.specs.filter((s) => s.eventTicker === e.eventTicker);
      if (q.minUpdatedTs !== undefined && this.anchor < q.minUpdatedTs) return false;
      if (q.minCloseTs !== undefined && !own.some((s) => s.closeTs > q.minCloseTs!)) return false;
      if (q.status === undefined) return true;
      return matches(new Set(own.map((s) => s.status)), false);
    });
    const rows = keep.map((e) => ({ ticker: e.eventTicker, sortTs: -Infinity, raw: (nested?: Raw[]) => this.eventRaw(e.eventTicker, now, nested)! }));
    const world = this.world;
    if (world) {
      for (const t of world.eventTickers()) {
        if (q.seriesTicker !== undefined && world.seriesOfEvent(t) !== q.seriesTicker) continue;
        if (q.eventTickers !== undefined && !q.eventTickers.includes(t)) continue;
        if (q.minUpdatedTs !== undefined && world.eventUpdatedTs(t, now) < q.minUpdatedTs) continue;
        if (q.minCloseTs !== undefined && !world.closesAfter(t, now, q.minCloseTs)) continue;
        if (q.status !== undefined) {
          const statuses = new Set(world.marketTickers(now).filter((m) => world.eventOf(m) === t).map((m) => world.status(m, now)));
          if (!matches(statuses, true)) continue;
        }
        rows.push({ ticker: t, sortTs: world.strikeTs(t) ?? Infinity, raw: (nested?: Raw[]) => world.rawEvent(t, now, nested)! });
      }
    }
    // Array.prototype.sort is stable, so events with the same date keep the set's order. Compared with < and not by subtraction:
    // two undated events are -Infinity each, and -Infinity minus -Infinity is NaN.
    if (q.status === 'open' || q.status === 'unopened') rows.sort((a, b) => (a.sortTs === b.sortTs ? 0 : a.sortTs < b.sortTs ? -1 : 1));
    return rows;
  }

  private marketRaw(ticker: string, now: number): Raw | null {
    const s = this.spec(ticker);
    // Kalshi answers 404 for an archived market on the live single read (checked 2026-11-12); the historical read has it.
    if (s) return this.isArchived(s) ? null : this.rawMarket(s);
    return this.world?.rawMarket(ticker, now) ?? null;
  }

  /**
   * An event's markets in the live tier, in the order they were defined. An archived market is left out, as `marketRows` leaves
   * it out, so the event read and `/markets?event_ticker=` agree (the archive answers from `/historical/markets` only).
   */
  private eventMarketRaws(eventTicker: string, now: number): Raw[] {
    const out = this.specs
      .filter((s) => s.eventTicker === eventTicker && !this.isArchived(s))
      .map((s) => this.rawMarket(s));
    const world = this.world;
    if (world) for (const t of world.marketTickers(now)) if (world.eventOf(t) === eventTicker) out.push(world.rawMarket(t, now)!);
    return out;
  }

  /** The markets a listing returns: newest created first for the settled lists, newest open first otherwise. */
  private marketRows(q: MarketQuery, now: number): { ticker: string; raw: () => Raw }[] {
    // Kalshi's filter words, against the words its responses use.
    const responseStatus: Record<string, string> = {
      open: 'active',
      paused: 'inactive',
      closed: 'closed',
      settled: 'finalized',
      unopened: 'initialized',
    };
    const keep = this.specs.filter((s) => {
      // An archived market is in `/historical/markets` only, so the two tiers don't overlap (the pricing's past-results read
      // counts on that). The single read (`/markets/{ticker}`) leaves it out too, as Kalshi's does (404).
      if (this.isArchived(s)) return false;
      if (q.status !== undefined && s.status !== responseStatus[q.status]) return false;
      if (q.eventTicker !== undefined && s.eventTicker !== q.eventTicker) return false;
      if (q.seriesTicker !== undefined && this.eventSpecs.find((e) => e.eventTicker === s.eventTicker)?.seriesTicker !== q.seriesTicker) return false;
      if (q.tickers !== undefined && !q.tickers.includes(s.ticker)) return false;
      if (q.minUpdatedTs !== undefined && this.anchor < q.minUpdatedTs) return false;
      // `min_settled_ts` keeps the markets that settled at or after it, so one that hasn't settled is out.
      if (q.minSettledTs !== undefined && (s.settlementTs === null || s.settlementTs < q.minSettledTs)) return false;
      return true;
    });
    const rows = keep.map((s) => ({ ticker: s.ticker, event: s.eventTicker, openTs: s.openTs, createdTs: s.createdTs ?? s.openTs - DAY, raw: () => this.rawMarket(s) }));
    const world = this.world;
    if (world) {
      for (const t of world.marketTickers(now)) {
        const event = world.eventOf(t);
        if (q.status !== undefined) {
          // `closed` is any market past its close and not yet finalized, a determined one included.
          const status = world.status(t, now);
          if (q.status === 'closed' ? status !== 'closed' && status !== 'determined' : status !== responseStatus[q.status]) continue;
        }
        if (q.eventTicker !== undefined && event !== q.eventTicker) continue;
        if (q.seriesTicker !== undefined && world.seriesOfEvent(event) !== q.seriesTicker) continue;
        if (q.tickers !== undefined && !q.tickers.includes(t)) continue;
        if (q.minUpdatedTs !== undefined && world.updatedTs(t, now) < q.minUpdatedTs) continue;
        if (q.minSettledTs !== undefined) {
          const settled = world.settledTs(t, now);
          if (settled === null || settled < q.minSettledTs) continue;
        }
        rows.push({ ticker: t, event, openTs: world.openTs(t), createdTs: world.createdTs(t), raw: () => world.rawMarket(t, now)! });
      }
    }
    // Kalshi lists settled markets newest created first, not by close (checked 2026-11-12), so a reader can't stop paging on a close
    // time. The other lists keep their order, newest open first.
    if (q.status === 'settled' || q.minSettledTs !== undefined) rows.sort(byCreatedNewestFirst);
    else rows.sort((a, b) => b.openTs - a.openTs || a.ticker.localeCompare(b.ticker));
    return rows;
  }

  // ---- The client's interfaces ----------------------------------------------------

  /**
   * The key check, answered as `GET /api_keys` is: the request is signed with the asking key and goes through the same route as
   * the HTTP face, so an unregistered key or a bad signature is a 401, a key without `read` a 403, and the answer lists the
   * registered keys with their names and scopes, with an invented attestation date.
   */
  async apiKeys(auth: { signer: Signer; keyId: string }): Promise<ApiKeysResponse> {
    await this.wait();
    return this.late(() => {
      const url = `${SYNTHETIC_BASE_URL}/api_keys`;
      const h = authHeaders(auth.signer, auth.keyId, 'GET', new URL(url).pathname);
      const { status, body } = this.route(new URL(url), {
        'kalshi-access-key': h['KALSHI-ACCESS-KEY'],
        'kalshi-access-timestamp': h['KALSHI-ACCESS-TIMESTAMP'],
        'kalshi-access-signature': h['KALSHI-ACCESS-SIGNATURE'],
      });
      if (status !== 200) throw new KalshiHttpError(status, '/api_keys', (body as { message?: string }).message ?? 'refused');
      return parseApiKeys(body);
    });
  }

  async seriesList(): Promise<Series[]> {
    await this.wait();
    return this.late(() => this.seriesRaws(this.now()).map((raw) => parseSeries(raw)));
  }

  async series(ticker: string): Promise<Series> {
    await this.wait();
    return this.late(() => {
      const raw = this.seriesRaw(ticker, this.now());
      if (!raw) throw new KalshiHttpError(404, `/series/${ticker}`, 'not found');
      return parseSeries(raw);
    });
  }

  async event(eventTicker: string): Promise<KalshiEvent> {
    await this.wait();
    return this.late(() => {
      const raw = this.eventRaw(eventTicker, this.now());
      if (!raw) throw new KalshiHttpError(404, `/events/${eventTicker}`, 'not found');
      return parseEvent(raw);
    });
  }

  async *events(q: EventQuery = {}): AsyncGenerator<KalshiEvent[]> {
    await this.wait();
    const rows = this.eventRows(q, this.now());
    const size = q.limit ?? this.pageSize;
    if (rows.length === 0 && this.restDelayMs > 0) await sleep(this.restDelayMs); // a reply with nothing in it is still a reply
    for (let i = 0; i < rows.length; i += size) {
      const page = rows.slice(i, i + size).map((r) => parseEvent(r.raw()));
      if (this.restDelayMs > 0) await sleep(this.restDelayMs);
      yield page;
    }
  }

  async *markets(q: MarketQuery = {}): AsyncGenerator<Market[]> {
    await this.wait();
    const rows = this.marketRows(q, this.now());
    const size = q.limit ?? this.pageSize;
    if (rows.length === 0 && this.restDelayMs > 0) await sleep(this.restDelayMs); // a reply with nothing in it is still a reply
    for (let i = 0; i < rows.length; i += size) {
      const page = rows.slice(i, i + size).map((r) => parseMarket(r.raw()));
      if (this.restDelayMs > 0) await sleep(this.restDelayMs);
      yield page;
    }
  }

  async market(ticker: string): Promise<Market> {
    await this.wait();
    return this.late(() => {
      const raw = this.marketRaw(ticker, this.now());
      if (!raw) throw new KalshiHttpError(404, `/markets/${ticker}`, 'not found');
      return parseMarket(raw);
    });
  }

  async historicalMarket(ticker: string): Promise<Market> {
    await this.wait();
    return this.late(() => {
      const s = this.spec(ticker);
      if (!s || !this.isArchived(s)) {
        throw new KalshiHttpError(404, `/historical/markets/${ticker}`, 'not found');
      }
      return this.marketOf(s);
    });
  }

  async historicalCutoff(): Promise<HistoricalCutoff> {
    await this.wait();
    return this.late(() => this.cutoff);
  }

  // ---- The HTTP face ----------------------------------------------------------------

  /**
   * Kalshi's REST API as HTTP, for a `KalshiPublicClient` built with `{ fetch, baseUrl: SYNTHETIC_BASE_URL }`: the answers
   * above as the JSON the real server sends (GET only; the single-market candles and the key check stay with the methods above).
   * The event candlesticks (`GET /series/{series}/events/{event}/candlesticks`) are answered here and nowhere else. Cursors are
   * offsets, and an empty one ends the list, as Kalshi's does.
   */
  readonly fetch = async (url: string, init: SyntheticFetchInit = {}): Promise<Response> => {
    if (init.signal?.aborted) throw init.signal.reason;
    await this.wait();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = v;
    const { status, body } = await this.late(() => this.route(new URL(url), headers), init.signal);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };

  private route(u: URL, headers: Record<string, string>): { status: number; body: unknown } {
    const fail = (status: number, code: string, message: string) => ({ status, body: { code, message: `synthetic: ${message}` } });
    const notFound = fail(404, 'not_found', 'not found');
    if (!u.pathname.startsWith(`${API_PATH}/`)) return notFound;
    let parts: string[];
    try {
      parts = u.pathname.slice(API_PATH.length + 1).split('/').map(decodeURIComponent);
    } catch {
      return fail(400, 'bad_request', 'malformed percent-escape in the path'); // decodeURIComponent throws on one
    }
    const qs = u.searchParams;
    const now = this.now();
    const world = this.world;
    const flag = (name: string) => qs.get(name) === 'true';
    const text = (name: string) => qs.get(name) || undefined;
    /** One page of a list: `limit` items from the cursor's offset, and the next cursor ('' on the last page). */
    const page = <T>(list: T[], defaultLimit: number, maxLimit: number): { items: T[]; next: string } | null => {
      const limit = qs.get('limit') === null ? defaultLimit : Number(qs.get('limit'));
      const offset = Number(qs.get('cursor') || 0);
      if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit || !Number.isInteger(offset) || offset < 0) return null;
      return { items: list.slice(offset, offset + limit), next: offset + limit < list.length ? String(offset + limit) : '' };
    };
    const badPage = fail(400, 'bad_request', 'invalid limit or cursor');
    const path = parts.join('/');

    if (path === 'api_keys') {
      const key = this.signedBy(u, headers);
      if (!key) return fail(401, 'unauthorized', 'a signed request with a registered key is required');
      if (!key.scopes.includes('read')) return fail(403, 'insufficient_scope', 'read required');
      return {
        status: 200,
        body: {
          api_keys: [...this.keys.values()].map((k) => ({ api_key_id: k.keyId, name: k.name, key_type: k.publicKey.asymmetricKeyType === 'rsa' ? 'rsa' : 'ed25519', scopes: k.scopes, subaccount: null })),
          api_key_region_expiration_ts: Math.floor(now + ATTESTATION_DAYS * DAY),
        },
      };
    }

    // The subaccounts' balances: the simulated account has the primary one only (balance zero, never read by the app).
    if (path === 'portfolio/subaccounts/balances') {
      const key = this.signedBy(u, headers);
      if (!key) return fail(401, 'unauthorized', 'a signed request with a registered key is required');
      if (!key.scopes.includes('read')) return fail(403, 'insufficient_scope', 'read required');
      return { status: 200, body: { subaccount_balances: [{ subaccount_number: 0, exchange_index: 0, balance: '0.0000', updated_ts: Math.floor(now) }] } };
    }

    // The account's record lists: the simulated account has none, so each answers an empty last page (signed and read-scoped
    // like the other portfolio reads).
    // The two transfer lists are among them, and so are the positions when the second set is off (with it on, the set's own account answers).
    const recordList = new Map([
      ['portfolio/settlements', 'settlements'],
      ['portfolio/deposits', 'deposits'],
      ['portfolio/withdrawals', 'withdrawals'],
      ['portfolio/credit_history', 'credits'],
      ['portfolio/subaccounts/transfers', 'transfers'],
      ['portfolio/intra_exchange_instance_transfers', 'transfers'],
      ...(world ? [] : [['portfolio/positions', 'market_positions'] as [string, string]]),
    ]).get(path);

    if (recordList !== undefined) {
      const key = this.signedBy(u, headers);
      if (!key) return fail(401, 'unauthorized', 'a signed request with a registered key is required');
      if (!key.scopes.includes('read')) return fail(403, 'insufficient_scope', 'read required');
      return { status: 200, body: { [recordList]: [], cursor: '' } };
    }

    // The second set's own endpoints. With `events` off they fall through to the paths below, which don't know them.
    if (world) {
      if (path === 'portfolio/balance' || path === 'portfolio/positions') {
        const key = this.signedBy(u, headers);
        if (!key) return fail(401, 'unauthorized', 'a signed request with a registered key is required');
        if (!key.scopes.includes('read')) return fail(403, 'insufficient_scope', 'read required'); // a trade-only key can't read these on Kalshi
        if (path === 'portfolio/balance') return { status: 200, body: world.rawBalance(now) };
        const other = (text('subaccount') ?? '0') !== '0' || (text('exchange_index') ?? '0') !== '0';
        const groups = other ? [] : world.positions({ eventTicker: text('event_ticker'), ticker: text('ticker'), settlementStatus: text('settlement_status') });
        const p = page(groups, 100, 1000); // a page holds whole events
        if (!p) return badPage;
        // `count_filter=position` keeps the markets with a non-zero position only.
        const onlyOpen = (text('count_filter') ?? '').split(',').includes('position');
        const held = (m: Raw) => !onlyOpen || Number(m.position_fp) !== 0;
        return {
          status: 200,
          body: { market_positions: p.items.flatMap((g) => g.markets.filter(held)), event_positions: p.items.map((g) => g.event_position), cursor: p.next },
        };
      }
      if (path === 'series/fee_changes') {
        return { status: 200, body: { series_fee_change_arr: world.seriesFeeChanges(now, { seriesTicker: text('series_ticker'), showHistorical: flag('show_historical') }) } };
      }
      if (path === 'events/fee_changes') {
        const p = page(world.eventFeeChanges({ eventTicker: text('event_ticker') }), 100, 1000);
        return p ? { status: 200, body: { event_fee_changes: p.items, cursor: p.next } } : badPage;
      }
      if (path === 'incentive_programs') {
        const list = world.incentivePrograms(now, { status: text('status'), type: text('type'), seriesTicker: text('series_ticker'), eventTicker: text('event_ticker') });
        const p = page(list, 100, 10_000);
        return p ? { status: 200, body: { incentive_programs: p.items, next_cursor: p.next } } : badPage;
      }
    }

    if (path === 'historical/cutoff') {
      const c = this.cutoff;
      return { status: 200, body: { market_settled_ts: iso(c.marketSettledTs), trades_created_ts: iso(c.tradesCreatedTs), orders_updated_ts: iso(c.ordersUpdatedTs) } };
    }
    if (path === 'historical/markets') {
      // The markets that settled before the cutoff, newest created first, as the live settled list orders them: the pricing's past-results read
      // asks here when the live tier holds fewer than 10 events. Only the default set has any; the second set's settled days
      // are all in the live tier. `mve_filter` is taken and has nothing to drop, but, as on Kalshi (checked 2026-11-12), it is
      // refused when it comes with `tickers`, `event_ticker` or `series_ticker`.
      const series = text('series_ticker');
      const event = text('event_ticker');
      const tickers = text('tickers')?.split(',');
      if (qs.has('mve_filter') && (series !== undefined || event !== undefined || tickers !== undefined)) {
        return fail(400, 'bad_request', 'tickers, event_ticker, series_ticker, and mve_filter filters are mutually exclusive');
      }
      const rows = this.specs
        .filter((s) => this.isArchived(s))
        .filter((s) => series === undefined || this.eventSpecs.find((e) => e.eventTicker === s.eventTicker)?.seriesTicker === series)
        .filter((s) => (event === undefined || s.eventTicker === event) && (tickers === undefined || tickers.includes(s.ticker)))
        .map((s) => ({ ticker: s.ticker, event: s.eventTicker, createdTs: s.createdTs ?? s.openTs - DAY, s }))
        .sort(byCreatedNewestFirst)
        .map((r) => r.s);
      const p = page(rows, 100, 1000);
      return p ? { status: 200, body: { markets: p.items.map((s) => this.rawMarket(s)), cursor: p.next } } : badPage;
    }
    if (parts.length === 3 && parts[0] === 'historical' && parts[1] === 'markets') {
      const s = this.spec(parts[2]!);
      if (!s || !this.isArchived(s)) return notFound;
      return { status: 200, body: { market: this.rawMarket(s) } };
    }
    if (path === 'markets') {
      const minUpdated = qs.get('min_updated_ts');
      // `min_settled_ts` goes with `status=settled` or with no status, and Kalshi refuses it beside another one (its docs).
      const minSettled = qs.get('min_settled_ts');
      if (minSettled !== null && minSettled !== '') {
        if (!/^\d+$/.test(minSettled)) return fail(400, 'bad_request', 'min_settled_ts is whole seconds');
        const status = text('status');
        if (status !== undefined && status !== 'settled') return fail(400, 'bad_request', 'min_settled_ts goes only with status=settled or no status');
      }
      const rows = this.marketRows(
        {
          status: text('status'),
          eventTicker: text('event_ticker'),
          seriesTicker: text('series_ticker'),
          tickers: text('tickers')?.split(','),
          minUpdatedTs: minUpdated === null ? undefined : Number(minUpdated),
          minSettledTs: minSettled === null || minSettled === '' ? undefined : Number(minSettled),
        },
        now,
      );
      const p = page(rows, 100, 1000);
      return p ? { status: 200, body: { markets: p.items.map((r) => r.raw()), cursor: p.next } } : badPage;
    }
    if (parts.length === 2 && parts[0] === 'markets') {
      const raw = this.marketRaw(parts[1]!, now);
      return raw ? { status: 200, body: { market: raw } } : notFound;
    }
    if (path === 'events') {
      const nested = flag('with_nested_markets');
      // The OpenAPI names the event filter `tickers` (not `event_tickers`): a request that sends the wrong name is refused, not
      // answered with everything.
      if (qs.has('event_tickers')) return fail(400, 'bad_request', 'GET /events has no event_tickers parameter: the filter is `tickers`');
      const wholeNumber = (name: string): number | undefined | null => {
        const v = qs.get(name);
        if (v === null || v === '') return undefined;
        return /^\d+$/.test(v) ? Number(v) : null;
      };
      const minClose = wholeNumber('min_close_ts');
      const minUpdated = wholeNumber('min_updated_ts');
      if (minClose === null || minUpdated === null) return fail(400, 'bad_request', 'min_close_ts and min_updated_ts are whole seconds');
      const rows = this.eventRows(
        { status: text('status'), seriesTicker: text('series_ticker'), eventTickers: text('tickers')?.split(','), minCloseTs: minClose, minUpdatedTs: minUpdated },
        now,
      );
      const p = page(rows, 200, 200);
      if (!p) return badPage;
      return { status: 200, body: { events: p.items.map((r) => r.raw(nested ? this.eventMarketRaws(r.ticker, now) : undefined)), cursor: p.next } };
    }
    if (parts.length === 2 && parts[0] === 'events') {
      const nested = flag('with_nested_markets');
      const exclude = flag('exclude_markets');
      if (nested && exclude) return fail(400, 'bad_request', 'exclude_markets cannot be combined with with_nested_markets');
      const markets = exclude ? [] : this.eventMarketRaws(parts[1]!, now);
      // The top-level list is deprecated but still sent; with `with_nested_markets` the event carries the same list.
      const event = this.eventRaw(parts[1]!, now, nested ? markets : undefined);
      return event ? { status: 200, body: { event, markets } } : notFound;
    }
    if (path === 'series') {
      const category = text('category');
      return { status: 200, body: { series: this.seriesRaws(now).filter((s) => category === undefined || s.category === category) } };
    }
    if (parts.length === 5 && parts[0] === 'series' && parts[2] === 'events' && parts[4] === 'candlesticks') {
      return this.eventCandlesRoute(parts[1]!, parts[3]!, qs, now);
    }
    if (parts.length === 5 && parts[0] === 'series' && parts[2] === 'markets' && parts[4] === 'candlesticks') {
      return this.marketCandlesRoute(parts[3]!, parts[1]!, qs, now);
    }
    if (parts.length === 4 && parts[0] === 'historical' && parts[1] === 'markets' && parts[3] === 'candlesticks') {
      return this.marketCandlesRoute(parts[2]!, null, qs, now);
    }
    if (parts.length === 2 && parts[0] === 'series') {
      const raw = this.seriesRaw(parts[1]!, now);
      return raw ? { status: 200, body: { series: raw } } : notFound;
    }
    // The margin account's signed reads (the account view's, the chart-first window's step 3b): signed and read-scoped like the portfolio reads. Not Kalshi data:
    // an empty primary balance, no position, no resting order.
    const marginAccount = this.marginAccountRoute(path);
    if (marginAccount !== undefined) {
      const key = this.signedBy(u, headers);
      if (!key) return fail(401, 'unauthorized', 'a signed request with a registered key is required');
      if (!key.scopes.includes('read')) return fail(403, 'insufficient_scope', 'read required');
      return { status: 200, body: marginAccount };
    }
    if (parts[0] === 'margin') return marginRoute(path, parts, qs, now, this.perps) ?? notFound;
    return notFound;
  }

  /** The simulated margin account's reply for `path`, or undefined when `path` is not one of its signed reads. */
  private marginAccountRoute(path: string): unknown {
    const zero = '0.0000';
    switch (path) {
      case 'margin/balance':
        return {
          subaccount_balances: [
            { subaccount: 0, subaccount_type: 'cross', position_value: zero, account_equity: zero, maintenance_margin: zero, initial_margin: zero, resting_orders_margin: zero, available_balance: zero },
          ],
          settled_funds: zero,
        };
      case 'margin/positions':
        return { positions: [] };
      case 'margin/orders':
        return { orders: [], cursor: '' };
      default:
        return undefined;
    }
  }

  /**
   * One market's candlesticks over HTTP: `GET /series/{series}/markets/{ticker}/candlesticks` (the live tier, the series checked
   * against the market's event) or, with no series, `GET /historical/markets/{ticker}/candlesticks` (the archive: sub-objects name
   * their values `close` and so on, without `_dollars`). `start_ts`, `end_ts` and `period_interval` (1, 60 or 1440) are required; a
   * market the tier doesn't hold is a 404.
   */
  private marketCandlesRoute(ticker: string, series: string | null, qs: URLSearchParams, now: number): { status: number; body: unknown } {
    const fail = (status: number, code: string, message: string) => ({ status, body: { code, message: `synthetic: ${message}` } });
    if (series !== null) {
      const market = this.marketRaw(ticker, now);
      const event = market ? this.eventRaw(market.event_ticker as string, now) : null;
      if (!event || event.series_ticker !== series) return fail(404, 'not_found', 'not found');
    }
    const whole = (name: string): number | null => {
      const v = qs.get(name);
      return v !== null && /^\d+$/.test(v) ? Number(v) : null;
    };
    const startTs = whole('start_ts');
    const endTs = whole('end_ts');
    const interval = whole('period_interval');
    if (startTs === null || endTs === null || endTs < startTs) return fail(400, 'bad_request', 'start_ts and end_ts are required whole seconds, the end not before the start');
    if (interval !== 1 && interval !== 60 && interval !== 1440) return fail(400, 'bad_request', 'period_interval must be 1, 60 or 1440');
    let bars: Candle[];
    try {
      bars = this.candlesFor(ticker, { startTs, endTs, periodMinutes: interval }, series === null);
    } catch (err) {
      if (err instanceof KalshiHttpError) return fail(err.status, err.status === 404 ? 'not_found' : 'bad_request', err.status === 404 ? 'not found' : 'bad request');
      throw err;
    }
    const raws = bars.map(rawEventBar);
    const stripDollars = (o: unknown): unknown =>
      typeof o === 'object' && o !== null && !Array.isArray(o)
        ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/_dollars$/, ''), v]))
        : o;
    const out = series === null ? raws.map((b) => ({ ...b, yes_bid: stripDollars(b.yes_bid), yes_ask: stripDollars(b.yes_ask), price: stripDollars(b.price) })) : raws;
    return { status: 200, body: { ticker, candlesticks: out } };
  }

  /**
   * `GET /series/{series}/events/{event}/candlesticks` (public; verified, docs.kalshi.com and observed, 2026-11-12): one bar
   * list for each of the event's live markets, in the order the event read lists them. As on Kalshi, `start_ts`, `end_ts` and
   * `period_interval` (1, 60 or 1440) are all required, a period without a bar has none, an event with no market in the live
   * tier (an archived one) answers empty lists, and a request for more than 5,000 candlesticks (markets times periods) stops
   * early and says where in `adjusted_end_ts`. Bars come from the same price model as the single-market candles. A few are
   * left out on top of the quiet periods, so a gap can be tested even for a busy market.
   */
  private eventCandlesRoute(series: string, event: string, qs: URLSearchParams, now: number): { status: number; body: unknown } {
    const fail = (status: number, code: string, message: string) => ({ status, body: { code, message: `synthetic: ${message}` } });
    const eventRaw = this.eventRaw(event, now);
    if (!eventRaw || eventRaw.series_ticker !== series) return fail(404, 'not_found', 'not found');
    const whole = (name: string): number | null => {
      const v = qs.get(name);
      return v !== null && /^\d+$/.test(v) ? Number(v) : null;
    };
    const startTs = whole('start_ts');
    const endTs = whole('end_ts');
    const interval = whole('period_interval');
    if (startTs === null || endTs === null || endTs < startTs) return fail(400, 'bad_request', 'start_ts and end_ts are required whole seconds, the end not before the start');
    if (interval !== 1 && interval !== 60 && interval !== 1440) return fail(400, 'bad_request', 'period_interval must be 1, 60 or 1440');
    const periodMinutes: 1 | 60 | 1440 = interval;
    const tickers = this.eventMarketRaws(event, now).map((r) => r.ticker as string);
    const out: { market_tickers: string[]; market_candlesticks: Raw[][]; adjusted_end_ts: number } = { market_tickers: tickers, market_candlesticks: [], adjusted_end_ts: endTs };
    if (tickers.length === 0) return { status: 200, body: out };
    // The cap counts periods times markets, not the bars that come back; the window is cut after the last whole period that fits.
    const period = periodMinutes * MINUTE;
    const fits = Math.floor(EVENT_CANDLE_CAP / tickers.length);
    if ((endTs - startTs) / period > fits) out.adjusted_end_ts = startTs + fits * period;
    const window = { startTs, endTs: out.adjusted_end_ts, periodMinutes };
    out.market_candlesticks = tickers.map((t) =>
      this.candlesFor(t, window, false)
        .filter((c) => unit(hashString(t) ^ 0x6a09, c.endTs) >= EVENT_CANDLE_GAPS)
        .map(rawEventBar),
    );
    return { status: 200, body: out };
  }

  /**
   * Checks a signed request the way the WebSocket fake checks its handshake: the three headers, a key registered with
   * `addKey`, and a signature over `timestamp + "GET" + path` (Ed25519, or RSA-PSS with SHA-256). The timestamp is held to
   * five minutes of the wall clock, which the client signs with, not of `now`.
   */
  private signedBy(u: URL, h: Record<string, string>): RegisteredKey | null {
    const keyId = h['kalshi-access-key'];
    const timestamp = h['kalshi-access-timestamp'];
    const signature = h['kalshi-access-signature'];
    if (!keyId || !timestamp || !signature || !/^\d+$/.test(timestamp)) return null;
    const registered = this.keys.get(keyId);
    if (!registered || Math.abs(Date.now() - Number(timestamp)) > 5 * 60_000) return null;
    const key = registered.publicKey;
    const signed = Buffer.from(`${timestamp}GET${u.pathname}`);
    const sig = Buffer.from(signature, 'base64');
    try {
      const ok =
        key.asymmetricKeyType === 'ed25519'
          ? verify(null, signed, key, sig)
          : verify('sha256', signed, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig);
      return ok ? registered : null;
    } catch {
      return null;
    }
  }
}
