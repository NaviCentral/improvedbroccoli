/**
 * The fake core (KaDesk's decision 62): speaks the same messages as the real core's data channel (packages/core/src/data-channel.ts), from a
 * scenario a test sets up, so the window can be driven in Playwright's Chromium with no Electron and no Kalshi. Not money path, never
 * shipped, synthetic data only. Message shapes follow the real channel's exactly: what the window sends is checked by `parseUiMessage`
 * first (a refused message is answered `invalid request` when it has an id), and the replies carry the same fields as the real ones.
 */
import { DEFAULT_SETTINGS, parseSettings, parseUiMessage, type AppSettings, type CoreToUi, type FeedState, type Form8949File, type LiveBook, type LiveMarketStatus, type LedgerExportRow, type LiveQuote, type RecordsBackfillState, type RecordsCheckOutcome, type RecordsYear, type MarketInfo, type SearchHit, type SeriesEventRow, type UiToCore, type WorkspaceEventRef } from '@improvedbroccoli/protocol';
import type { FakeMarketState } from './fake-checks';
import { FakeEvents, MAX_LIVE_SUBSCRIPTIONS, TOO_MANY_LIVE } from './fake-events';
import { FakeLadder } from './fake-ladder';
import { FakePageData } from './fake-page-data';
import { FakePayoff } from './fake-payoff';
import { FakePerps } from './fake-perps';
import { FakeTrackRecord } from './fake-track-record';
import { FakeTrading } from './fake-trading';

export interface FakeMarketSpec {
  ticker: string;
  /** Default `Fake market ${ticker}`. */
  title?: string;
  /** The catalog's and the live status. Default 'active'. */
  status?: string;
  /** $0.0001 units; default 4700. */
  yesBid?: number | null;
  /** Default 5100. */
  yesAsk?: number | null;
  /** Default 4900. */
  last?: number | null;
  /** Default: one level each side at the bid and ask, qty 1000, synced and reliable. */
  book?: LiveBook | null;
  /** The 24-hour volume the catalog and search report; default 100000. Search orders by it, busiest first. */
  volume24h?: number | null;
  /** When it closes, Unix seconds, as the catalog and search report it (Kenning's decision 63's sort by close); default a day after each read. */
  closeTs?: number;
  /** What the live hub knows of the market's status: the first live push carries it. Default null (the real hub's first push is often all-null). */
  liveStatus?: LiveMarketStatus | null;
  /** The market's event, as the market reply and the search hits name it. Default `FAKEEVT-${ticker}`. */
  eventTicker?: string;
  /** Default `Fake event ${ticker}`; null for a market with no event title. */
  eventTitle?: string | null;
  /** Default `Fake series`; null for a market with no series title. */
  seriesTitle?: string | null;
  /** The market's volume, in the market reply and the live quote; default 100000. */
  volume?: number | null;
  /** The market's open interest, in the market reply and the live quote; default 50000. */
  openInterest?: number | null;
  /** Unix seconds of the quote's last update, in the live quote; default the time the market was added. */
  ts?: number | null;
  /**
   * Whether the live hub has heard anything of the market. Default true. False: nothing yet, so the first live push carries the hub's empty
   * quote (every field null), no status and no book (null, if one is asked for), as the real hub's does for a market it has no snapshot of;
   * `setQuote` marks the market heard.
   */
  heard?: boolean;
}

export interface FakeCoreOptions {
  send(message: CoreToUi): void;
  /** Unix ms; default Date.now. */
  now?: () => number;
  /** Default setTimeout. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** Default clearTimeout. */
  clearTimer?: (handle: unknown) => void;
  /** Passed to the ticket and account side (FakeTradingOptions.refreshMs). Default 0. */
  refreshMs?: number;
}

interface FakeMarket {
  ticker: string;
  eventTicker: string;
  eventTitle: string | null;
  seriesTitle: string | null;
  title: string;
  status: string;
  yesBid: number | null;
  yesAsk: number | null;
  last: number | null;
  volume24h: number | null;
  /** Unix seconds; null for a day after each read. */
  closeTs: number | null;
  liveStatus: LiveMarketStatus | null;
  volume: number | null;
  openInterest: number | null;
  /** False until the hub has heard of the market: see FakeMarketSpec.heard. */
  heard: boolean;
  /** The book the test set; undefined while the market's book follows its bid and ask. */
  book: LiveBook | null | undefined;
  /** Unix seconds of the last change of the quote. */
  ts: number | null;
}

interface LiveSub {
  ticker: string;
  book: boolean;
  bars: boolean;
  bookLevels: number;
}

const VOLUME = 100_000;
const OPEN_INTEREST = 50_000;
const DEFAULT_LEVEL_QTY = 1000;
/** The real hub's quote for a market it has heard nothing of (live/hub.ts EMPTY_QUOTE). */
const EMPTY_QUOTE: LiveQuote = { last: null, yesBid: null, yesAsk: null, volume: null, openInterest: null, ts: null };
/** The real hub's default for a live subscription's `bookLevels` (hub.ts: `s.spec.bookLevels ?? maxBookLevels ?? 20`). */
const DEFAULT_BOOK_LEVELS = 20;
/** catalog-store.ts `searchMarkets`: at most this many words are used, and at most this many hits are returned. */
const MAX_SEARCH_WORDS = 6;
const MAX_SEARCH_LIMIT = 100;

/** The real channel's words for a market Kalshi has no record of (describeNotFound in data-channel.ts, for a `market` request). */
const NOT_FOUND = 'Kalshi has no such market or candles';

/** A copy that shares nothing with the original (the grid's columns are a list). */
function copySettings(s: AppSettings): AppSettings {
  return { ...s, gridColumns: s.gridColumns === null ? null : [...s.gridColumns] };
}

export class FakeCore {
  /** The ticket and the account view's side of the fake core: built with this core's (silent-checked) send, clock and timers, and the quote of an added market. */
  readonly trading: FakeTrading;
  /** The event grid's side: the views a test sets (`events.set`, `events.clear`), the event subscriptions, the value refresh, the owner's probabilities, and the followed series (fake-events.ts). */
  readonly events: FakeEvents;
  /** The event ladder's side: a series' next events and an event's probability history, set by a test (`ladder.setNextEvents`, `ladder.setHistory`) and answered as the real core answers them (fake-ladder.ts). */
  readonly ladder: FakeLadder;
  /** The payoff preview's side: what an event's payoff subscriptions are answered with, set by a test (`payoff.set`, `payoff.clear`), pushed as the real core pushes it (fake-payoff.ts). */
  readonly payoff: FakePayoff;
  /** The Track record panel's side: what a series' `track-record` request is answered with, set by a test (`trackRecord.set`, `trackRecord.clear`), answered as the real core answers it (fake-track-record.ts). */
  readonly trackRecord: FakeTrackRecord;
  /** The page phase's side: the workspace (`pageData.saved`), the owner's fills (`pageData.setFills`) and the candles (`pageData.setCandles`, synthetic bars otherwise), answered as the real core answers them (fake-page-data.ts). */
  readonly pageData: FakePageData;
  /** The perp tab's side: three invented perps' market, candles and book, and the search's perps; a test sets bars, a book or a market's fields, fails a kind's reads and counts them (`perps.setBars`, `perps.failNext`, `perps.count`; fake-perps.ts). */
  readonly perps: FakePerps;
  /** The settings a save kept, in memory (the real core keeps them in `settings.json`): the defaults until a save; a test may set it, and `settings-load` answers with it. */
  settings: AppSettings = copySettings(DEFAULT_SETTINGS);
  /** Every message the page sent that `parseUiMessage` accepted, in order (while silent too). */
  readonly received: UiToCore[] = [];
  /** Every message it refused. */
  readonly rejected: unknown[] = [];
  /** True: still records, but answers and pushes nothing (what would be sent is dropped, not held). */
  silent = false;
  /** When set, a live-subscribe is answered `error` with these words, as when the real hub can't serve it (the window's retry paths). */
  refuseLive: string | null = null;
  /**
   * When set, an event-subscribe is answered `error` with these words (the real core's are `EVENTS_UNAVAILABLE`, 'live data is not available'),
   * as when the core has no event service (the grid's retry paths).
   */
  refuseEvents: string | null = null;
  /**
   * When set, a payoff-subscribe is answered `error` with these words (the real core's are `EVENTS_UNAVAILABLE`, for a core with no event
   * service, which refuses the event subscribes too: set `refuseEvents` as well for that), for the payoff panel's retry paths.
   */
  refusePayoff: string | null = null;
  /** The catalog's series (Kenning's decision 63): a search whose text is exactly one of these tickers (any case, spaces around it trimmed) names it; a followed series' look knows it. */
  readonly series = new Map<string, { title: string }>();
  /** What Kalshi lists for a series' panel, in the order given; a series not set lists none. */
  readonly seriesEvents = new Map<string, SeriesEventRow[]>();
  /** When set, the next series-events request fails with this message (once), as a Kalshi failure would. */
  failSeriesEventsNext: string | null = null;
  /** A followed series' open events in the catalog; a series not set has none. */
  readonly seriesOpen = new Map<string, WorkspaceEventRef[]>();
  /** The ledger export's rows (Kenning's decision 66), oldest first as the core gives them; a test fills it with synthetic rows. */
  ledgerRows: LedgerExportRow[] = [];
  /** When set, the next ledger-export request fails with this message (once), in the real core's form (`{ type: 'error', id, message }`). */
  failLedgerExportNext: string | null = null;
  /** The records backfill's answers, first to last: each request gets the first, which is removed while more than one remain (the last repeats); empty answers idle. */
  backfillStates: RecordsBackfillState[] = [];
  /** The actions the records-backfill requests asked for, in order. */
  backfillCalls: ('start' | 'status' | 'cancel')[] = [];
  /** When set, the next records-backfill request fails with this message (once), in the real core's form. */
  failBackfillNext: string | null = null;
  /** The year's figures (the records phase's step 3), one entry per year: `records-year` with a null year answers the entry whose year is `years[0]`; none answers an error. */
  recordsYears: RecordsYear[] = [];
  /** The year each `records-year` request asked for, in order (null: the current year). */
  recordsYearCalls: (number | null)[] = [];
  /** The interest each `records-interest` request sent, in order. */
  interestCalls: { year: number; amount: string | null }[] = [];
  /** When set, the next records-year or records-interest request fails with this message (once), in the real core's form. */
  failRecordsYearNext: string | null = null;
  /** The check against Kalshi's file (the records phase's step 4): what `records-check` answers (copied); null answers an error (`the ledger is not available`). */
  recordsCheckOutcome: RecordsCheckOutcome | null = null;
  /** The year and the csv's length (never its text) each `records-check` request carried, in order. */
  recordsCheckCalls: { year: number; length: number }[] = [];
  /** When set, the next records-check request fails with this message (once), in the real core's form. */
  failRecordsCheckNext: string | null = null;
  /** The Form 8949 export (the records phase's step 5): one file per year; a `records-8949` ask answers the entry for its year (a copy), else an error (`the ledger is not available`). */
  form8949Files: Form8949File[] = [];
  /** The year each `records-8949` request asked for, in order. */
  form8949Calls: number[] = [];
  /** When set, the next records-8949 request fails with this message (once), in the real core's form. */
  failForm8949Next: string | null = null;
  /** What `receive` caught: it still never throws, but a fault in the fake core is visible here. */
  readonly faults: unknown[] = [];

  private readonly o: FakeCoreOptions;
  private readonly now: () => number;
  private readonly markets = new Map<string, FakeMarket>();
  private readonly lives = new Map<number, LiveSub>();
  private feed: { state: FeedState; detail: string } = { state: 'live', detail: 'connected' };
  private stopped = false;

  constructor(o: FakeCoreOptions) {
    this.o = o;
    this.now = o.now ?? (() => Date.now());
    this.trading = new FakeTrading({
      push: (m) => this.push(m),
      now: this.now,
      market: (ticker) => this.stateOf(ticker),
      feed: () => this.feed.state,
      idInUse: (id) => this.lives.has(id) || this.events.has(id) || this.payoff.has(id),
      setTimer: o.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: o.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)),
      refreshMs: o.refreshMs ?? 0,
    });
    this.events = new FakeEvents({
      push: (m) => this.push(m),
      idInUse: (id) => this.lives.has(id) || this.trading.has(id) || this.payoff.has(id),
      otherLiveCount: () => this.lives.size + this.payoff.size,
      refusal: () => this.refuseEvents,
      nowSec: () => this.nowSec(),
    });
    this.ladder = new FakeLadder({ push: (m) => this.push(m) });
    this.pageData = new FakePageData({ push: (m) => this.push(m) });
    this.perps = new FakePerps({ push: (m) => this.push(m), now: this.now });
    this.trackRecord = new FakeTrackRecord({ push: (m) => this.push(m), nowSec: () => this.nowSec() });
    this.payoff = new FakePayoff({
      push: (m) => this.push(m),
      idInUse: (id) => this.lives.has(id) || this.trading.has(id) || this.events.has(id),
      otherLiveCount: () => this.lives.size + this.events.size,
      refusal: () => this.refusePayoff,
    });
  }

  /** One message from the page. Never throws. */
  receive(data: unknown): void {
    if (this.stopped) return;
    try {
      this.handle(data);
    } catch (err) {
      // The real channel's `handle` never throws either; a fault in the fake core must not break the test's message listener.
      this.faults.push(err);
    }
  }

  /** A new port, as when the core restarts or the page reloads: every subscription forgotten (the ticket's and the account view's too), then the feed's state sent, as the real channel does on attach. */
  reset(): void {
    this.lives.clear();
    this.events.dropSubscriptions();
    this.payoff.dropSubscriptions();
    this.trading.dropSubscriptions();
    this.push({ type: 'feed', state: this.feed.state, detail: this.feed.detail });
  }

  /** Stops for good: afterwards `receive` records and answers nothing, and nothing is pushed (the timers are cleared too). */
  stop(): void {
    this.stopped = true;
    this.lives.clear();
    this.events.stop();
    this.ladder.stop();
    this.trackRecord.stop();
    this.payoff.stop();
    this.trading.stop();
  }

  addMarket(spec: FakeMarketSpec): void {
    this.markets.set(spec.ticker, {
      ticker: spec.ticker,
      eventTicker: spec.eventTicker ?? `FAKEEVT-${spec.ticker}`,
      eventTitle: spec.eventTitle === undefined ? `Fake event ${spec.ticker}` : spec.eventTitle,
      seriesTitle: spec.seriesTitle === undefined ? 'Fake series' : spec.seriesTitle,
      title: spec.title ?? `Fake market ${spec.ticker}`,
      status: spec.status ?? 'active',
      yesBid: spec.yesBid === undefined ? 4700 : spec.yesBid,
      yesAsk: spec.yesAsk === undefined ? 5100 : spec.yesAsk,
      last: spec.last === undefined ? 4900 : spec.last,
      volume24h: spec.volume24h === undefined ? VOLUME : spec.volume24h,
      closeTs: spec.closeTs ?? null,
      liveStatus: spec.liveStatus ?? null,
      volume: spec.volume === undefined ? VOLUME : spec.volume,
      openInterest: spec.openInterest === undefined ? OPEN_INTEREST : spec.openInterest,
      heard: spec.heard ?? true,
      book: spec.book,
      ts: spec.ts === undefined ? this.nowSec() : spec.ts,
    });
  }

  /** Changes a market's quote (a side left out stays; null empties it) and pushes `live` to every subscription of it. */
  setQuote(ticker: string, q: { yesBid?: number | null; yesAsk?: number | null; last?: number | null; book?: LiveBook | null; liveStatus?: LiveMarketStatus | null }): void {
    const m = this.markets.get(ticker);
    if (!m) throw new Error(`the fake core has no market ${ticker}`);
    if (q.yesBid !== undefined) m.yesBid = q.yesBid;
    if (q.yesAsk !== undefined) m.yesAsk = q.yesAsk;
    if (q.last !== undefined) m.last = q.last;
    if (q.book !== undefined) m.book = q.book;
    if (q.liveStatus !== undefined) m.liveStatus = q.liveStatus;
    m.ts = this.nowSec();
    m.heard = true;
    for (const [id, sub] of this.lives) {
      if (sub.ticker !== ticker) continue;
      this.push({
        type: 'live',
        id,
        ticker,
        quote: this.liveQuote(m),
        ...(q.liveStatus !== undefined ? { marketStatus: q.liveStatus } : {}),
        ...(sub.book ? { book: this.bookOf(m, sub.bookLevels) } : {}),
      });
    }
  }

  /**
   * Changes the market's catalog status, the one the ticket's preview and place judge (a fresh REST read in the real core, ticket-service.ts and
   * gateway.ts). It pushes nothing itself, as a read is pulled, not pushed: the live lifecycle word is `setQuote`'s `liveStatus`, and is not judged.
   */
  setStatus(ticker: string, status: string): void {
    const m = this.markets.get(ticker);
    if (!m) throw new Error(`the fake core has no market ${ticker}`);
    m.status = status;
  }

  /** Changes the feed's state and pushes it, as `onFeedState` does in the real channel. */
  setFeed(state: FeedState = 'live', detail = 'connected'): void {
    this.feed = { state, detail };
    this.push({ type: 'feed', state, detail });
  }

  // ---- the messages ----------------------------------------------------------------------------------------------

  private handle(raw: unknown): void {
    const parsed = parseUiMessage(raw);
    if (!parsed.ok) {
      this.rejected.push(raw);
      // As the real channel: a bad body with a sound type and id is answered, unless the id is a running subscription's.
      if (parsed.id !== undefined && !this.inUse(parsed.id)) this.push({ type: 'error', id: parsed.id, message: 'invalid request' });
      return;
    }
    const m = parsed.message;
    this.received.push(m);
    switch (m.type) {
      case 'cancel': // everything is answered at once, so nothing is ever in flight
      case 'status-unsubscribe':
        return;
      case 'payoff-unsubscribe':
        this.payoff.unsubscribe(m.id);
        return;
      case 'payoff-legs':
        this.payoff.setLegs(m.id, m.legs); // an id that isn't a payoff subscription is dropped, as the real channel does
        return;
      case 'payoff-presets':
        this.payoff.setPresets(m.id, m.presets);
        return;
      case 'payoff-subscribe':
        this.payoff.subscribe(m.id, m.eventTicker, m.legs, m.presets ?? []); // drops an id in use, refuses, and pushes the view (the unread one if none is set)
        return;
      case 'live-unsubscribe':
        this.lives.delete(m.id);
        return;
      case 'event-unsubscribe':
        this.events.unsubscribe(m.id);
        return;
      case 'event-subscribe':
        this.events.subscribe(m.id, m.eventTicker); // drops an id in use, refuses, and pushes the view (the empty `reading` one if none is set)
        return;
      case 'live-subscribe':
        if (this.inUse(m.id)) return; // the real channel drops an id in use (a live subscription's or the ticket's or the account view's)
        if (this.refuseLive !== null) {
          this.push({ type: 'error', id: m.id, message: this.refuseLive });
          return;
        }
        if (this.lives.size + this.events.size + this.payoff.size >= MAX_LIVE_SUBSCRIPTIONS) {
          // the real channel counts the page's live, event and payoff subscriptions together (data-channel.ts `liveCount`)
          this.push({ type: 'error', id: m.id, message: TOO_MANY_LIVE });
          return;
        }
        this.lives.set(m.id, { ticker: m.ticker, book: m.book, bars: m.bars !== false, bookLevels: m.bookLevels ?? DEFAULT_BOOK_LEVELS });
        this.pushFirstLive(m.id);
        return;
      case 'settings-load':
        if (this.inUse(m.id)) return; // an id in use: dropped, as the real channel does (data-channel.ts)
        this.push({ type: 'settings', id: m.id, settings: copySettings(this.settings) });
        return;
      case 'settings-save': {
        if (this.inUse(m.id)) return;
        // As SettingsStore.save: a set that is not whole and usable is refused in the store's words; else kept, and told back as saved.
        const checked = parseSettings(m.settings);
        if (!checked) {
          this.push({ type: 'error', id: m.id, message: 'those settings are not usable' });
          return;
        }
        this.settings = checked;
        this.push({ type: 'settings', id: m.id, settings: copySettings(checked) });
        return;
      }
      case 'search':
        if (this.inUse(m.id)) return;
        this.search(m.id, m.text, m.limit);
        return;
      case 'series-events': {
        // Kenning's decision 63: a series' panel, read from Kalshi; one failure on request (`failSeriesEventsNext`), in the real core's form (`{ type: 'error', id, message }`).
        if (this.inUse(m.id)) return;
        if (this.failSeriesEventsNext !== null) {
          const message = this.failSeriesEventsNext;
          this.failSeriesEventsNext = null;
          this.push({ type: 'error', id: m.id, message });
          return;
        }
        const t = m.seriesTicker.trim().toUpperCase();
        const s = this.series.get(t);
        this.push({
          type: 'series-events-result',
          id: m.id,
          series: s ? { seriesTicker: t, title: s.title } : null,
          events: (this.seriesEvents.get(t) ?? []).map((e) => ({ ...e })),
          truncated: false,
          skipped: 0,
        });
        return;
      }
      case 'series-open-events': {
        // Kenning's decision 63: a followed series' open events in the catalog, for its look.
        if (this.inUse(m.id)) return;
        const t = m.seriesTicker.trim().toUpperCase();
        this.push({ type: 'series-open-events-result', id: m.id, known: this.series.has(t), events: (this.seriesOpen.get(t) ?? []).map((e) => ({ ...e })), filling: false });
        return;
      }
      case 'ledger-export': {
        // Kenning's decision 66: the whole ledger as the export's rows; one failure on request (`failLedgerExportNext`).
        if (this.inUse(m.id)) return;
        if (this.failLedgerExportNext !== null) {
          const message = this.failLedgerExportNext;
          this.failLedgerExportNext = null;
          this.push({ type: 'error', id: m.id, message });
          return;
        }
        this.push({ type: 'ledger-export-result', id: m.id, rows: this.ledgerRows.map((r) => ({ ...r })) });
        return;
      }
      case 'records-backfill': {
        // The records phase's step 2: the state of the read, as the test set it (`backfillStates`); `cancel` answers a cancelled copy.
        if (this.inUse(m.id)) return;
        this.backfillCalls.push(m.action);
        if (this.failBackfillNext !== null) {
          const message = this.failBackfillNext;
          this.failBackfillNext = null;
          this.push({ type: 'error', id: m.id, message });
          return;
        }
        const idle: RecordsBackfillState = { status: 'idle', step: '', fillsRead: 0, fillsAdded: 0, marketsToRead: 0, marketsRead: 0, resultsAdded: 0, marketsSkipped: 0, marketsFailed: 0, fillsUnreadable: 0, resultsFromClose: 0, startedAtMs: null, endedAtMs: null, error: null };
        const current = this.backfillStates[0] ?? idle;
        if (this.backfillStates.length > 1) this.backfillStates.shift();
        // As the real core: a cancel when nothing runs answers the state unchanged.
        const state: RecordsBackfillState = m.action === 'cancel' && current.status === 'running' ? { ...current, status: 'cancelled', step: '' } : { ...current };
        this.push({ type: 'records-backfill-state', id: m.id, state });
        return;
      }
      case 'records-year':
      case 'records-interest': {
        // The records phase's step 3: the year's figures as the test set them (`recordsYears`); an interest sent is kept in that year's entry.
        if (this.inUse(m.id)) return;
        if (m.type === 'records-year') this.recordsYearCalls.push(m.year);
        else this.interestCalls.push({ year: m.year, amount: m.amount });
        if (this.failRecordsYearNext !== null) {
          const message = this.failRecordsYearNext;
          this.failRecordsYearNext = null;
          this.push({ type: 'error', id: m.id, message });
          return;
        }
        const entry = this.recordsYears.find((y) => (m.year === null ? y.year === y.years[0] : y.year === m.year));
        if (!entry) {
          this.push({ type: 'error', id: m.id, message: 'the ledger is not available' });
          return;
        }
        if (m.type === 'records-interest') entry.interest = m.amount === null ? null : { amount: Number(m.amount).toFixed(2), enteredMs: this.now() };
        this.push({ type: 'records-year-result', id: m.id, figures: { ...entry, years: [...entry.years], byBox: { C: { ...entry.byBox.C }, F: { ...entry.byBox.F } }, credits: { ...entry.credits }, interest: entry.interest && { ...entry.interest }, problems: { count: entry.problems.count, lines: [...entry.problems.lines] } } });
        return;
      }
      case 'records-check': {
        // The records phase's step 4: the outcome as the test set it (`recordsCheckOutcome`); the call keeps the year and the csv's length only.
        if (this.inUse(m.id)) return;
        this.recordsCheckCalls.push({ year: m.year, length: m.csv.length });
        if (this.failRecordsCheckNext !== null) {
          const message = this.failRecordsCheckNext;
          this.failRecordsCheckNext = null;
          this.push({ type: 'error', id: m.id, message });
          return;
        }
        if (this.recordsCheckOutcome === null) {
          this.push({ type: 'error', id: m.id, message: 'the ledger is not available' });
          return;
        }
        this.push({ type: 'records-check-result', id: m.id, outcome: structuredClone(this.recordsCheckOutcome) });
        return;
      }
      case 'records-8949': {
        // The records phase's step 5: the file as the test set it (`form8949Files`), read afresh for each ask; the call keeps the year only.
        if (this.inUse(m.id)) return;
        this.form8949Calls.push(m.year);
        if (this.failForm8949Next !== null) {
          const message = this.failForm8949Next;
          this.failForm8949Next = null;
          this.push({ type: 'error', id: m.id, message });
          return;
        }
        const file = this.form8949Files.find((f) => f.year === m.year);
        if (!file) {
          this.push({ type: 'error', id: m.id, message: 'the ledger is not available' });
          return;
        }
        this.push({ type: 'records-8949-result', id: m.id, file: structuredClone(file) });
        return;
      }
      case 'market-rows': {
        // As the core's catalog read: the markets it holds, in the request's order, the others left out (Kenning's decision 63's held contracts use it).
        if (this.inUse(m.id)) return;
        const rows = m.tickers.flatMap((t) => {
          const f = this.markets.get(t);
          if (!f) return [];
          return [{ ticker: f.ticker, eventTicker: f.eventTicker, title: f.title, yesSubTitle: '', category: 'Fake', status: f.status, lastPrice: f.last, yesBid: f.yesBid, yesAsk: f.yesAsk, volume24h: f.volume24h, closeTs: f.closeTs ?? this.nowSec() + 86_400 }];
        });
        this.push({ type: 'market-rows-result', id: m.id, rows });
        return;
      }
      case 'market': {
        if (this.inUse(m.id)) return;
        const found = this.markets.get(m.ticker);
        if (!found) this.push({ type: 'error', id: m.id, message: NOT_FOUND, code: 'not-found' });
        else this.push({ type: 'market', id: m.id, market: this.infoOf(found), refreshed: m.refresh });
        return;
      }
      default:
        // The unsubscribes name a running subscription's id, so they pass; every other request with an id in use is dropped (data-channel.ts).
        if (m.type !== 'ticket-unsubscribe' && m.type !== 'account-unsubscribe' && this.inUse(m.id)) return;
        if (this.trading.handle(m) || this.events.handle(m) || this.ladder.handle(m) || this.trackRecord.handle(m) || this.pageData.handle(m) || this.perps.handle(m)) return;
        this.push({ type: 'error', id: m.id, message: 'not in the fake core' });
    }
  }

  private search(id: number, text: string, limit: number): void {
    // As searchMarkets in packages/core/src/storage/catalog-store.ts: at most 6 words, every one in the ticker or the market's title (never its event's title); no words, no hits;
    // busiest first (a missing volume counts as 0), then by ticker (binary order, as SQLite's); the limit is kept within 1 to 100.
    const words = text.toLowerCase().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_WORDS);
    const cap = Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(limit)));
    const found: FakeMarket[] = [];
    if (words.length > 0) {
      for (const m of this.markets.values()) {
        const hay = `${m.ticker} ${m.title}`.toLowerCase();
        if (words.every((w) => hay.includes(w))) found.push(m);
      }
    }
    found.sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0) || (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0));
    const hits: SearchHit[] = found
      .slice(0, cap)
      .map((m) => ({ ticker: m.ticker, eventTicker: m.eventTicker, title: m.title, yesSubTitle: '', status: m.status, volume24h: m.volume24h, closeTs: m.closeTs ?? this.nowSec() + 86_400, eventTitle: m.eventTitle }));
    // Kenning's decision 63: the text, trimmed and upper-cased, may name a series of the catalog.
    const ticker = text.trim().toUpperCase();
    const named = this.series.get(ticker);
    // The chart phase: the perps whose ticker or title holds the text (fake-perps.ts), as the real core's perp service finds them.
    this.push({ type: 'search-result', id, hits, filling: false, series: named ? { seriesTicker: ticker, title: named.title } : null, perps: this.perps.search(text) });
  }

  /** The first push of a live subscription: everything known at once, as the real hub's first flush (quote, status, recording, and the forming bar and the book if asked for). */
  private pushFirstLive(id: number): void {
    const sub = this.lives.get(id);
    if (!sub) return;
    const m = this.markets.get(sub.ticker);
    const message: Extract<CoreToUi, { type: 'live' }> = {
      type: 'live',
      id,
      ticker: sub.ticker,
      quote: m ? this.liveQuote(m) : { ...EMPTY_QUOTE },
      marketStatus: m ? m.liveStatus : null,
      recording: false,
    };
    if (sub.bars) message.bar = null; // a fresh market has no forming bar yet
    if (sub.book) message.book = m ? this.bookOf(m, sub.bookLevels) : null;
    this.push(message);
  }

  // ---- what a market looks like ----------------------------------------------------------------------------------

  /** An id a live, event, payoff, ticket or account subscription uses: data-channel.ts's `inUse`. */
  private inUse(id: number): boolean {
    return this.lives.has(id) || this.trading.has(id) || this.events.has(id) || this.payoff.has(id);
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  private liveQuote(m: FakeMarket): LiveQuote {
    if (!m.heard) return { ...EMPTY_QUOTE }; // the real hub's EMPTY_QUOTE (live/hub.ts)
    return { last: m.last, yesBid: m.yesBid, yesAsk: m.yesAsk, volume: m.volume, openInterest: m.openInterest, ts: m.ts };
  }

  /** One market as the checks see it (fake-checks.ts), with the book at the real hub's default depth. */
  private stateOf(ticker: string): FakeMarketState | null {
    const m = this.markets.get(ticker);
    return m ? { info: this.infoOf(m), quote: this.liveQuote(m), book: this.bookOf(m, DEFAULT_BOOK_LEVELS), liveStatus: m.liveStatus } : null;
  }

  /** The book a live push carries: the top `levels` levels of each side, as the real feed's `bookOf(ticker, levels)`. */
  private bookOf(m: FakeMarket, levels: number): LiveBook | null {
    if (!m.heard) return null; // no snapshot yet: the real hub's `bookOf` finds nothing and the push says null
    const b = this.fullBookOf(m);
    return b === null ? null : { ...b, bids: b.bids.slice(0, levels), asks: b.asks.slice(0, levels) };
  }

  private fullBookOf(m: FakeMarket): LiveBook | null {
    if (m.book !== undefined) return m.book;
    return {
      bids: m.yesBid === null ? [] : [{ price: m.yesBid, qty: DEFAULT_LEVEL_QTY }],
      asks: m.yesAsk === null ? [] : [{ price: m.yesAsk, qty: DEFAULT_LEVEL_QTY }],
      synced: true,
      reliable: true,
      unavailable: false,
    };
  }

  private infoOf(m: FakeMarket): MarketInfo {
    const s = this.nowSec();
    return {
      ticker: m.ticker,
      eventTicker: m.eventTicker,
      title: m.title,
      yesSubTitle: '',
      eventTitle: m.eventTitle,
      seriesTitle: m.seriesTitle,
      category: 'Fake',
      status: m.status,
      openTs: s - 86_400,
      closeTs: m.closeTs ?? s + 86_400,
      expirationTs: s + 2 * 86_400,
      settlementTs: null,
      result: null,
      lastPrice: m.last,
      yesBid: m.yesBid,
      yesAsk: m.yesAsk,
      volume: m.volume,
      volume24h: m.volume24h,
      openInterest: m.openInterest,
      tickStep: 100,
      syncedAt: s,
      stale: false,
    };
  }

  /** Everything the fake core says to the page goes through here: dropped (not held) while silent. */
  private push(message: CoreToUi): void {
    if (this.silent || this.stopped) return;
    this.o.send(message);
  }
}
