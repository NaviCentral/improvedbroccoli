/**
 * The fake core's perp side (the chart phase's perp tab; read-only, no order path): `perp-market`, `perp-candles` and `perp-book`, the
 * search's `perps` and `perp-list` (the fresh start's), answered as the real core's perp service answers them (packages/core/src/perp-service.ts and perp-bars.ts), from three
 * invented perps it holds. Not money path, never shipped, synthetic data only: values of a plausible shape, not Kalshi's. Units as the
 * protocol's: prices in micro-dollars on a $0.0001 tick (100), counts in 0.01 contracts, times in Unix ms (the requests' ranges in seconds).
 *
 * - **The perps:** `FAKE_COIN_PERP` (Crypto, around the clock, funding every 8 hours, fractional lots), `FAKE_SHARE_PERP` (Equities, weekdays
 *   14:30 to 21:00 UTC, so it has a schedule and no bars while closed) and `FAKE_FX_PERP` (FX, inactive: no quote, no marks, no leverage
 *   estimates, a funding estimate with no rate, an empty book and no bars). Each one's price wanders on a path fixed by its ticker and the time.
 * - **The market:** its bid and ask are the book's best; both marks, the index (`referencePrice`), the leverage estimates at $1,000 to
 *   $1,000,000, the schedule and the funding estimate are worked out at the time of the read.
 * - **The candles:** one bar for every bucket of the interval that opened in [fromTs, toTs), on the event bars' grid (`barOpen` / `barEnd`:
 *   1, 5, 15 and 60 minutes on the clock, 4 hours from Eastern midnight, a day ending at Eastern midnight), ascending, and none from the
 *   future, as the real core serves them: the bucket in progress too, through now (Kalshi serves the candle in progress, its trades so far:
 *   docs/kalshi-facts.md), its `endMs` still the bucket's and its close the price now. A closed bar is a function of the perp and its bucket
 *   alone, so two reads give the same bar for the same bucket. Every 7th bucket
 *   (`slot % 7 === 3`, the slot being the bar's start / its length) is quiet: `price: null`, volume 0, the quote still there; every 11th
 *   (`slot % 11 === 5`) has no ask.
 * - **The book:** two-sided, 12 levels a side, best first, moving every 5 seconds.
 * - **The list:** `perp-list` answers every perp held, active ones first, then by ticker, as the real core's list: so `FAKE_COIN_PERP`, then
 *   `FAKE_SHARE_PERP`, then the inactive `FAKE_FX_PERP` (a perp `setMarket` adds, or whose status it sets, takes its place by the same rule).
 *   **A test seam, off by default:** `listed` is false, and the list is answered `[]`, as the real core's before its first read, so a fresh page
 *   stays on the Account tab as every spec written before the fresh start (decision 54's 168a) expects; a spec of the fresh start sets
 *   `desk.core.perps.listed = true` before the page loads.
 * - **The hooks:** `setBars`, `setBook` and `setMarket` replace what a read answers; `failNext` and `failEvery` answer a kind's reads with a
 *   fixed phrase; `reads` and `count` show every perp read the page made, with its range.
 */
import { MAX_PERP_BOOK_LEVELS, MAX_PERP_HITS, PERP_NOT_FOUND, PERP_READ_FAILED, barEnd, barOpen, type ChartInterval, type CoreToUi, type PerpBar, type PerpBarOhlc, type PerpBookView, type PerpFunding, type PerpFundingView, type PerpPremium, type PerpHit, type PerpStatus, type PerpView, type UiToCore } from '@improvedbroccoli/protocol';

/** The real core's fixed phrases (the protocol's, which perp-service.ts `PERP_ERRORS` holds), under the names the fake core's users know. */
export { PERP_NOT_FOUND as NO_SUCH_PERP, PERP_READ_FAILED, PERP_READ_REFUSED } from '@improvedbroccoli/protocol';

export const FAKE_COIN_PERP = 'KXTOYCOINPERP';
export const FAKE_SHARE_PERP = 'KXTOYSHAREPERP';
export const FAKE_FX_PERP = 'KXTOYFXPERP';

export type PerpReadKind = 'market' | 'candles' | 'book' | 'funding' | 'premium';

/** One perp read the page made (answered or failed). */
export interface PerpRead {
  kind: PerpReadKind;
  ticker: string;
  /** A candles read's interval and range (Unix seconds); null for the other kinds. */
  periodMinutes: ChartInterval | null;
  fromTs: number | null;
  toTs: number | null;
}

export interface FakePerpsOptions {
  push(message: CoreToUi): void;
  /** Unix ms. */
  now(): number;
}

const TICK = 100;
const HOUR = 3600;
const DAY = 86_400;
const BOOK_DEPTH = 12;
const NOTIONALS = [1000, 10_000, 100_000, 1_000_000];

/** What drives a perp's invented numbers. */
interface Shape {
  /** Micro-dollars a contract; the path swings by `swing` of it either side. */
  base: number;
  swing: number;
  /** Weekday trading hours, UTC seconds of the day; null trades around the clock. */
  hours: { open: number; close: number } | null;
  /** The lot sizes are multiples of this (0.01 contracts). */
  lot: number;
  /** UTC hours of the day when funding is paid. */
  fundingHours: number[];
  rate: string | null;
  /** At each of NOTIONALS, in order; none for a perp with no estimate. */
  leverage: string[];
}

type Fixed = Pick<PerpView, 'ticker' | 'title' | 'assetClass' | 'status' | 'contractSize' | 'underlyingMultiplier' | 'tickSize'>;

interface Held {
  fixed: Fixed;
  shape: Shape;
  seed: number;
  /** What `setMarket` set: these win over the worked-out ones. */
  fields: Partial<PerpView>;
  /** What `setMarket` set: undefined while it is worked out. */
  funding: PerpFundingView | null | undefined;
  book: PerpBookView | undefined;
  bars: Map<ChartInterval, PerpBar[]>;
}

const COIN: Shape = { base: 62_500_000, swing: 0.04, hours: null, lot: 25, fundingHours: [0, 8, 16], rate: '0.000125', leverage: ['5.25', '5.2', '4.85', '3.9'] };
const SHARE: Shape = { base: 1_842_000, swing: 0.02, hours: { open: 14.5 * HOUR, close: 21 * HOUR }, lot: 100, fundingHours: [20], rate: '-0.00004', leverage: ['4', '3.95', '3.6', '2.8'] };
const FX: Shape = { base: 10_850_000, swing: 0.01, hours: null, lot: 100, fundingHours: [0], rate: null, leverage: [] };

/** A small deterministic number from a text (the ticker). */
function seedOf(text: string): number {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

/** A deterministic number in [0, 1) from a seed, a slot and a salt. */
function noise(seed: number, slot: number, salt: number): number {
  let h = Math.imul(seed ^ Math.imul(slot | 0, 2654435761) ^ Math.imul(salt, 40503), 2246822519);
  h = Math.imul(h ^ (h >>> 15), 3266489917);
  h ^= h >>> 13;
  return (h >>> 0) / 2 ** 32;
}

const mod = (n: number, k: number): number => ((n % k) + k) % k;
/** Monday to Friday, for a UTC day number (1970-01-01 was a Thursday). */
const isWeekday = (day: number): boolean => mod(day + 4, 7) >= 1 && mod(day + 4, 7) <= 5;

function held(fixed: Fixed, shape: Shape): Held {
  return { fixed, shape, seed: seedOf(fixed.ticker), fields: {}, funding: undefined, book: undefined, bars: new Map() };
}

export class FakePerps {
  /** Every perp read the page made, in order, failed ones too (`count` filters them). */
  readonly reads: PerpRead[] = [];
  /** The test seam of the fresh start (see the header): while false, `perp-list` is answered `[]`; true, with every perp held. */
  listed = false;

  private readonly o: FakePerpsOptions;
  private readonly held = new Map<string, Held>();
  private readonly next: Record<PerpReadKind, string | null> = { market: null, candles: null, book: null, funding: null, premium: null };
  private readonly every: Record<PerpReadKind, string | null> = { market: null, candles: null, book: null, funding: null, premium: null };

  constructor(o: FakePerpsOptions) {
    this.o = o;
    const add = (h: Held) => this.held.set(h.fixed.ticker, h);
    add(held({ ticker: FAKE_COIN_PERP, title: '0.001 TOYCOIN', assetClass: 'Crypto', status: 'active', contractSize: 1000, underlyingMultiplier: 1_000_000, tickSize: TICK }, COIN));
    add(held({ ticker: FAKE_SHARE_PERP, title: '0.01 TOYSHARE', assetClass: 'Equities', status: 'active', contractSize: 10_000, underlyingMultiplier: 1_000_000, tickSize: TICK }, SHARE));
    add(held({ ticker: FAKE_FX_PERP, title: '1 TOYFX', assetClass: 'FX', status: 'inactive', contractSize: 1000, underlyingMultiplier: 1_000_000_000, tickSize: TICK }, FX));
  }

  /** The bars a perp's interval answers with (those that opened in the range asked), instead of the synthetic ones. */
  setBars(ticker: string, periodMinutes: ChartInterval, bars: PerpBar[]): void {
    this.get(ticker).bars.set(periodMinutes, structuredClone(bars));
  }

  /** The book a perp answers with (each side's first 20 levels, as given), instead of the synthetic one; the market's bid and ask follow it. */
  setBook(ticker: string, book: PerpBookView): void {
    this.get(ticker).book = structuredClone(book);
  }

  /**
   * Fields the perp's market read answers with, kept over the worked-out ones until set again (the title, status and asset class are the
   * search's too); `funding` given replaces the estimate (null: it can't be read, the market is still answered). A ticker not held is added,
   * shaped as the crypto perp (around the clock), titled with its ticker.
   */
  setMarket(ticker: string, fields: Partial<Omit<PerpView, 'ticker'>>, funding?: PerpFundingView | null): void {
    let h = this.held.get(ticker);
    if (!h) {
      h = held({ ticker, title: ticker, assetClass: 'Crypto', status: 'active', contractSize: 1000, underlyingMultiplier: 1_000_000, tickSize: TICK }, COIN);
      this.held.set(ticker, h);
    }
    h.fields = { ...h.fields, ...structuredClone(fields) };
    if (funding !== undefined) h.funding = structuredClone(funding);
  }

  /** The next read of `kind` is answered with `phrase` (once), whichever perp it names. */
  failNext(kind: PerpReadKind, phrase: string = PERP_READ_FAILED): void {
    this.next[kind] = phrase;
  }

  /**
   * Every read of `kind` is answered with `phrase` until this is called with null (it wins over `failNext`, which waits). The page's development
   * build mounts each component twice (React's StrictMode), so a failure meant to show must last for both reads.
   */
  failEvery(kind: PerpReadKind, phrase: string | null = PERP_READ_FAILED): void {
    this.every[kind] = phrase;
  }

  /** How many reads of `kind` the page made, those `where` accepts (e.g. a candles read whose `toTs` is at or before an earlier read's `fromTs`). */
  count(kind: PerpReadKind, where: (r: PerpRead) => boolean = () => true): number {
    return this.reads.filter((r) => r.kind === kind && where(r)).length;
  }

  /** The search's perps: those whose ticker or title holds the text (trimmed, any case), in the list's order, at most 20. */
  search(text: string): PerpHit[] {
    const t = text.trim().toLowerCase();
    if (t === '') return [];
    return this.list().filter((h) => h.ticker.toLowerCase().includes(t) || h.title.toLowerCase().includes(t)).slice(0, MAX_PERP_HITS);
  }

  /** Every perp held, as the real core's list keeps them: active ones first, then by ticker. */
  list(): PerpHit[] {
    const hits = [...this.held.values()].map((h): PerpHit => ({ ticker: h.fixed.ticker, title: h.fields.title ?? h.fixed.title, assetClass: h.fields.assetClass === undefined ? h.fixed.assetClass : h.fields.assetClass, status: this.statusOf(h) }));
    return hits.sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0));
  }

  /** The requests this side answers. True when it handled `m` (the answer was pushed). */
  handle(m: UiToCore): boolean {
    if (m.type === 'perp-list') {
      this.o.push({ type: 'perp-list-result', id: m.id, perps: this.listed ? this.list() : [] });
      return true;
    }
    if (m.type !== 'perp-market' && m.type !== 'perp-candles' && m.type !== 'perp-book' && m.type !== 'perp-funding' && m.type !== 'perp-premium') return false;
    const kind: PerpReadKind = m.type === 'perp-market' ? 'market' : m.type === 'perp-candles' ? 'candles' : m.type === 'perp-funding' ? 'funding' : m.type === 'perp-premium' ? 'premium' : 'book';
    const range = m.type === 'perp-candles' ? { periodMinutes: m.periodMinutes, fromTs: m.fromTs, toTs: m.toTs } : m.type === 'perp-funding' || m.type === 'perp-premium' ? { periodMinutes: null, fromTs: m.fromTs, toTs: m.toTs } : { periodMinutes: null, fromTs: null, toTs: null };
    this.reads.push({ kind, ticker: m.ticker, ...range });
    let error = this.every[kind];
    if (error === null && this.next[kind] !== null) {
      error = this.next[kind];
      this.next[kind] = null;
    }
    const h = this.held.get(m.ticker);
    if (error !== null || !h) {
      const e = error ?? PERP_NOT_FOUND;
      if (m.type === 'perp-market') this.o.push({ type: 'perp-market-result', id: m.id, market: null, funding: null, error: e });
      else if (m.type === 'perp-candles') this.o.push({ type: 'perp-candles-result', id: m.id, bars: null, error: e });
      else if (m.type === 'perp-funding') this.o.push({ type: 'perp-funding-result', id: m.id, fundings: null, error: e });
      else if (m.type === 'perp-premium') this.o.push({ type: 'perp-premium-result', id: m.id, minutes: null, error: e });
      else this.o.push({ type: 'perp-book-result', id: m.id, book: null, error: e });
      return true;
    }
    const nowMs = this.o.now();
    if (m.type === 'perp-market') this.o.push({ type: 'perp-market-result', id: m.id, market: this.viewOf(h, nowMs), funding: this.fundingOf(h, nowMs), error: null });
    else if (m.type === 'perp-candles') this.o.push({ type: 'perp-candles-result', id: m.id, bars: this.barsOf(h, m.periodMinutes, m.fromTs, m.toTs, Math.floor(nowMs / 1000)), error: null });
    else if (m.type === 'perp-funding') this.o.push({ type: 'perp-funding-result', id: m.id, fundings: this.fundingsOf(h, m.fromTs, m.toTs, Math.floor(nowMs / 1000)), error: null });
    else if (m.type === 'perp-premium') this.o.push({ type: 'perp-premium-result', id: m.id, minutes: this.premiumOf(h, m.fromTs, m.toTs, Math.floor(nowMs / 1000)), error: null });
    else this.o.push({ type: 'perp-book-result', id: m.id, book: structuredClone(this.bookOf(h, Math.floor(nowMs / 1000))), error: null });
    return true;
  }

  // ---- what a perp looks like ------------------------------------------------------------------------------------

  private get(ticker: string): Held {
    const h = this.held.get(ticker);
    if (!h) throw new Error(`the fake core has no perp ${ticker}`);
    return h;
  }

  private statusOf(h: Held): PerpStatus {
    return h.fields.status ?? h.fixed.status;
  }

  /** The contract's price at `sec`, on the tick: two waves (4 hours and 15 minutes) of a phase fixed by the ticker. */
  private priceAt(h: Held, sec: number): number {
    const phase = (h.seed % 628) / 100;
    const wave = 0.7 * Math.sin(sec / (4 * HOUR) + phase) + 0.3 * Math.sin(sec / 900 + 2 * phase);
    return Math.round((h.shape.base * (1 + h.shape.swing * wave)) / TICK) * TICK;
  }

  /** Whether the perp traded at any moment of [start, end): always around the clock, else in a weekday's hours. */
  private tradesIn(h: Held, start: number, end: number): boolean {
    const hours = h.shape.hours;
    if (!hours) return true;
    for (let day = Math.floor(start / DAY); day * DAY < end; day++) if (isWeekday(day) && day * DAY + hours.open < end && day * DAY + hours.close > start) return true;
    return false;
  }

  private bookOf(h: Held, sec: number): PerpBookView {
    const cut = (b: PerpBookView): PerpBookView => ({ bids: b.bids.slice(0, MAX_PERP_BOOK_LEVELS), asks: b.asks.slice(0, MAX_PERP_BOOK_LEVELS) });
    if (h.book) return cut(h.book);
    if (this.statusOf(h) !== 'active') return { bids: [], asks: [] };
    const slot = Math.floor(sec / 5);
    const mid = this.priceAt(h, sec);
    const side = (sign: 1 | -1): [number, number][] => {
      let price = mid + sign * (1 + Math.floor(noise(h.seed, slot, 10 + sign) * 2)) * TICK;
      return Array.from({ length: BOOK_DEPTH }, (_, i) => {
        const level: [number, number] = [price, (1 + Math.floor(noise(h.seed, slot * 16 + i, 20 + sign) * 40)) * h.shape.lot];
        price += sign * (1 + Math.floor(noise(h.seed, slot * 16 + i, 30 + sign) * 3)) * TICK;
        return level;
      });
    };
    return { bids: side(-1), asks: side(1) };
  }

  private scheduleOf(h: Held, sec: number): PerpView['schedule'] {
    const hours = h.shape.hours;
    if (!hours) return null;
    const today = Math.floor(sec / DAY);
    if (isWeekday(today) && sec >= today * DAY + hours.open && sec < today * DAY + hours.close) return { isOpen: true, nextCloseMs: (today * DAY + hours.close) * 1000, nextOpenMs: null };
    for (let day = today; ; day++) if (isWeekday(day) && day * DAY + hours.open > sec) return { isOpen: false, nextCloseMs: null, nextOpenMs: (day * DAY + hours.open) * 1000 };
  }

  private viewOf(h: Held, nowMs: number): PerpView {
    const sec = Math.floor(nowMs / 1000);
    const active = this.statusOf(h) === 'active';
    const book = this.bookOf(h, sec);
    const price = this.priceAt(h, sec);
    const mark = (p: number, lagMs = 0) => (active ? { price: p, tsMs: nowMs - lagMs } : null);
    const hourly = (salt: number, lo: number, span: number) => (active ? (lo + Math.floor(noise(h.seed, Math.floor(sec / HOUR), salt) * span)) * 100 : 0);
    const view: PerpView = {
      ...h.fixed,
      status: this.statusOf(h),
      bid: book.bids[0]?.[0] ?? null,
      ask: book.asks[0]?.[0] ?? null,
      lastPrice: active ? price : null,
      bidSize: active ? (book.bids[0]?.[1] ?? 0) : null,
      askSize: active ? (book.asks[0]?.[1] ?? 0) : null,
      settlementMark: mark(price),
      liquidationMark: mark(price + TICK),
      referencePrice: mark(price - 2 * TICK, 400),
      leverageEstimate: h.shape.leverage[0] ?? null,
      leverageEstimates: h.shape.leverage.map((leverage, i) => ({ notionalDollars: NOTIONALS[i]!, leverage })),
      schedule: this.scheduleOf(h, sec),
      volume24h: hourly(40, 2000, 8000),
      openInterest: hourly(41, 3000, 3000),
    };
    return { ...view, ...structuredClone(h.fields), ticker: h.fixed.ticker };
  }

  private fundingOf(h: Held, nowMs: number): PerpFundingView | null {
    if (h.funding !== undefined) return structuredClone(h.funding);
    const sec = Math.floor(nowMs / 1000);
    const today = Math.floor(sec / DAY) * DAY;
    const times = [0, 1].flatMap((d) => h.shape.fundingHours.map((hr) => today + d * DAY + hr * HOUR));
    const next = Math.min(...times.filter((t) => t > sec));
    return { rate: h.shape.rate, nextFundingTimeMs: next * 1000, markPrice: this.statusOf(h) === 'active' ? this.priceAt(h, sec) : null };
  }

  /**
   * The fundings paid in [fromTs, toTs) by now (decision 58): one at each of its funding hours a day, its rate about its shape's (half
   * to one and a half times it, by the hour); none for a perp with no rate (an inactive one).
   */
  private fundingsOf(h: Held, fromTs: number, toTs: number, nowSec: number): PerpFunding[] {
    const rate = h.shape.rate;
    if (rate === null) return [];
    const out: PerpFunding[] = [];
    for (let day = Math.floor(fromTs / DAY) * DAY; day < Math.min(toTs, nowSec + 1); day += DAY) {
      for (const hr of h.shape.fundingHours) {
        const t = day + hr * HOUR;
        if (t >= fromTs && t < toTs && t <= nowSec) out.push({ timeMs: t * 1000, rate: (Number(rate) * (0.5 + noise(h.seed, t / HOUR, 6))).toFixed(8) });
      }
    }
    return out.sort((a, b) => a.timeMs - b.timeMs);
  }

  /** The premium index's minutes in [fromTs, toTs) by now (decision 58, 184a): each minute's value within a fiftieth of a percent either way; none for a perp with no rate. */
  private premiumOf(h: Held, fromTs: number, toTs: number, nowSec: number): PerpPremium[] {
    if (h.shape.rate === null) return [];
    const out: PerpPremium[] = [];
    for (let t = Math.ceil(fromTs / 60) * 60; t < toTs && t <= nowSec; t += 60) out.push({ timeMs: t * 1000, value: ((noise(h.seed, t / 60, 7) - 0.5) * 0.0004).toFixed(8) });
    return out;
  }

  private barsOf(h: Held, periodMinutes: ChartInterval, fromTs: number, toTs: number, nowSec: number): PerpBar[] {
    const set = h.bars.get(periodMinutes);
    if (set) return structuredClone(set.filter((b) => b.startMs >= fromTs * 1000 && b.startMs < toTs * 1000).sort((a, b) => a.startMs - b.startMs));
    if (this.statusOf(h) !== 'active') return [];
    const out: PerpBar[] = [];
    // Each bucket that opened in the range, up to the first not yet open; `barEnd` is past the time that found it, so the walk moves on.
    for (let t = fromTs; ; ) {
      const open = barOpen(t, periodMinutes);
      const end = barEnd(open, periodMinutes);
      const through = Math.min(end, nowSec);
      if (open >= toTs || through <= open) break;
      if (open >= fromTs && this.tradesIn(h, open, through)) out.push(this.barAt(h, open, end, through, periodMinutes));
      t = end;
    }
    return out;
  }

  /**
   * The bar of the bucket [start, end), drawn from its prices at seven points across it, those passed by `through` (its end, or now in the
   * bucket in progress, whose close is the price now).
   */
  private barAt(h: Held, start: number, end: number, through: number, periodMinutes: ChartInterval): PerpBar {
    const slot = Math.floor(start / (periodMinutes * 60));
    const times = Array.from({ length: 7 }, (_, i) => start + Math.round((i * (end - start)) / 6)).filter((t) => t <= through);
    if (times[times.length - 1] !== through) times.push(through);
    const path = times.map((t) => this.priceAt(h, t));
    const wick = (salt: number) => Math.floor(noise(h.seed, slot, salt) * 3) * TICK;
    const trades: PerpBarOhlc = { open: path[0]!, high: Math.max(...path) + wick(1), low: Math.min(...path) - wick(2), close: path[path.length - 1]! };
    const spread = (1 + Math.floor(noise(h.seed, slot, 3) * 3)) * TICK;
    const shifted = (d: number): PerpBarOhlc => ({ open: trades.open + d, high: trades.high + d, low: trades.low + d, close: trades.close + d });
    const quiet = mod(slot, 7) === 3;
    // Volume grows with the minutes the bar holds: a bucket in progress has traded only through `through`.
    return {
      startMs: start * 1000,
      endMs: end * 1000,
      price: quiet ? null : trades,
      bid: shifted(-spread),
      ask: mod(slot, 11) === 5 ? null : shifted(spread),
      volume: quiet ? 0 : (1 + Math.floor(noise(h.seed, slot, 4) * 50)) * h.shape.lot * Math.ceil((through - start) / 600),
      // Open interest at the bar's end, in 0.01 contracts, as the real core's bars carry it (decision 58; the Open Interest indicator).
      openInterest: (5000 + Math.floor(noise(h.seed, slot, 5) * 500)) * 100,
    };
  }
}
