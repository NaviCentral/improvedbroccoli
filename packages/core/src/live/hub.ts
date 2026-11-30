/**
 * Between the feed and the page.
 *
 * The hub keeps the latest state per market (quote, status from lifecycle events, and the order book through the feed), builds
 * the forming bars from trades, and pushes to each page subscription at most every `pushIntervalMs`: the latest state wins,
 * so a burst of messages costs one push. Every subscription gets its full state in its first push, within one interval.
 * The exception to "latest wins" is a bar that finishes: its final state is pushed at once, so the last trades of a bar are never
 * lost when the next bar's first trade lands in the same interval.
 *
 * A forming bar is reset from Kalshi's own REST candle when it is first wanted, every `refreshMs`, after every reconnect and
 * after a gap in the trade sequence (REST is the truth; see live-bar.ts for the bound on the error). `forming` returns
 * `undefined` when REST cannot say (the synthetic source, or the request failed): the bar built from trades is then kept.
 *
 * Kalshi sends nothing when a market opens or closes on schedule, so the hub derives both: on a market's first
 * subscription it asks the catalog for the market's event, status and times (`scheduleOf`), and pushes `active` at the open
 * of a market not yet open and `closed` at the close of one that is open. Such a status is marked as derived, and Kalshi's
 * words beat it: a status Kalshi sent is never overridden by a time that has already passed (except that a close moved into the past, by a
 * `close_date_updated` or by a fresh read, closes an `active` market at once), a catalog status of
 * `determined`, `finalized` or `settled` replaces it and stops any derivation, `close_date_updated` moves the close (a close
 * moved later undoes a derived `closed`; only Kalshi's `activated` reopens a market Kalshi closed), a change already due when
 * the catalog answers is first re-read from Kalshi, and after a reconnect or a wake the derived statuses are dropped and every
 * schedule is read again, since Kalshi replays nothing it sent while improvedbroccoli wasn't listening (a gap in the lifecycle channel
 * reads every schedule again too, dropping nothing). Such a re-read replaces a status Kalshi sent when that status arrived before
 * the read's cutoff (the request time less `FRESH_READ_CACHE_MS`, as for the times), so a market reactivated while the link was
 * down is corrected; a status that arrived at or after the cutoff stays, since the read may not reflect it, and a re-read never
 * moves a market back from a known outcome. Nor does a lifecycle message. A lookup that fails or finds
 * nothing is retried after 5 s, 30 s, then every minute while the market has subscriptions. The market's event is watched on
 * the feed while the market has subscriptions.
 *
 * For the event views: `onEventChange` hands on a new market in an event and the event's fee updates, `onTrade` hands on a shown
 * market's trades (for the grid's net taker flow), and `marketInfo` and
 * `onMarketChange` give what the lifecycle messages and the fresh reads last said of a shown market's tick bands, strikes and times, with the fields
 * marked unreadable. A mark stays until a later message, or a fresh read the event view reports (`noteFreshRead`), supplies
 * that field readable: a message that says nothing of the field leaves it, so an old strike held under it still
 * reads as unknown. A `price_level_structure_updated` without readable steps marks `price_ranges` too, so the
 * event view doesn't fall back to the steps of an earlier read. The hub also notes when each strike, tick-band value and open or
 * close time arrived, and a fresh read drops those older than itself, so the newer REST row wins; the read's
 * own open and close times are held whether or not a message gave one, and a shown market the hub holds nothing for yet gets its
 * info from them.
 */
import type { Bar, CoreToUi, FeedState, LiveBook, LiveMarketStatus, LiveQuote, Period } from '@improvedbroccoli/protocol';
import type { PriceRange } from '../kalshi/types';
import type { LiveFeed } from './feed';
import { FRESH_READ_CACHE_MS, GRACE_MS, SCHEDULE_CHECK_MS, TRADE_FUTURE_WINDOW_S, TRADE_PAST_WINDOW_S } from './constants';
import { LiveBar } from './live-bar';
import type { FeedData, ServerMessage, Strikes } from './messages';

/** What the catalog says of a market, for its scheduled open and close. */
export interface MarketSchedule {
  eventTicker: string;
  /** Kalshi's response word: `initialized` (not yet open), `active`, `inactive`, `closed`, `determined`, `finalized`... */
  status: string;
  /** Unix seconds. */
  openTs: number | null;
  closeTs: number | null;
  /** Kalshi's `result` (`yes`, `no`...), when it has one; shown with a settled status. */
  result?: string | null;
}

/** What the lifecycle messages have said of a market, and the event view's fresh reads its open and close times; null where none has said. */
export interface LiveMarketInfo {
  /** Unix seconds. */
  openTs: number | null;
  closeTs: number | null;
  priceLevelStructure: string | null;
  /** In $0.0001 units. */
  priceRanges: PriceRange[] | null;
  strikes: Strikes;
  /**
   * The fields marked unreadable, by the names in `unreadable` on the messages: each was named by a message that
   * could not read it, and stays until a later message or a fresh read (`noteFreshRead`) supplies it readable. [] when none
   * is marked. The pricing takes a marked field as unknown, whatever value is held for it above.
   */
  unreadable: string[];
}

/** News about an event as a whole, for an event view. */
export type EventChange =
  | {
      kind: 'market-created';
      ticker: string;
      openTs: number | null;
      closeTs: number | null;
      priceLevelStructure: string | null;
      priceRanges: PriceRange[] | null;
      strikes: Strikes | null;
      /** The fields the message could not read (`unreadable` on the message). */
      unreadable: string[];
    }
  /** The event's fee overrides now; null is one that was cleared. A multiplier is exact decimal text, or, if Kalshi's wasn't a decimal, its text for the pricing to refuse. */
  | { kind: 'fee-update'; feeTypeOverride: string | null; feeMultiplierOverride: string | null };

/** One trade as the hub hands it to a trade listener (`LiveHub.onTrade`). */
export interface LiveTrade {
  ticker: string;
  /** YES price, $0.0001 units. */
  yesPrice: number;
  /** 0.01-contract units. */
  count: number;
  /** `taker_outcome_side`, or the deprecated `taker_side` when it is absent; null when neither came. */
  takerSide: 'yes' | 'no' | null;
  /** Unix seconds; null when Kalshi sent none. */
  ts: number | null;
  /** Kalshi's own millisecond time, or null. */
  tsMs: number | null;
}

export interface LiveHubOptions {
  feed: Pick<LiveFeed, 'watch' | 'bookOf' | 'watchEvent'>;
  /**
   * Kalshi's own bar for the period of a market that was current at `atSec` (Unix seconds, read BEFORE the request is made): a
   * bar, null if Kalshi has none, undefined if it cannot say.
   */
  forming: (ticker: string, periodMinutes: Period, atSec: number) => Promise<Bar | null | undefined>;
  /** Milliseconds. Injectable for tests. */
  now?: () => number;
  /** At most this often per subscription. Default 250 ms (4 a second). */
  pushIntervalMs?: number;
  /** How often a forming bar is reset from REST. Default 60 s. */
  refreshMs?: number;
  /** Order-book levels pushed per side. Default 20. */
  maxBookLevels?: number;
  /** How long a market's quote and status are kept after its last page subscription ended: the feed's grace (30 s), during which it still delivers. */
  lingerMs?: number;
  /**
   * The catalog's word on a market: its event, status and scheduled times; undefined if it does not know the market. Asked when
   * a market's first subscription comes, again after a reconnect and after a failed or empty answer. `refresh` asks Kalshi
   * itself rather than the catalog's copy. Without it, only lifecycle messages move the status.
   */
  scheduleOf?: (ticker: string, opts: { refresh?: boolean }) => Promise<MarketSchedule | undefined>;
  /** Whether the recorder is recording this market; shown on the page. */
  isRecording?: (ticker: string) => boolean;
  /** A bar of a timeframe has just finished: the core stores Kalshi's final copy of it. Must not throw; a failure is counted. */
  onFinished?: (ticker: string, periodMinutes: Period, bar: Bar) => void;
  log?: (line: string) => void;
}

export interface LiveSpec {
  ticker: string;
  periodMinutes: Period;
  /** Also push the order book (and subscribe to it). */
  book: boolean;
  /** The forming bar of `periodMinutes` is wanted (default true). False costs no candle requests and pushes no `bar`. */
  bars?: boolean;
  /** How many levels of each side a book push carries (default: the hub's `maxBookLevels`). */
  bookLevels?: number;
  /**
   * Whether the market is recorded on this subscription's account. Absent, a subscription that shows bars or a book records
   * and one that only shows a quote (a watchlist row) does not. The event grid passes false: it shows
   * every market's book, and recording whole grids would grow the file fast.
   */
  record?: boolean;
}

interface Sub {
  id: number;
  spec: LiveSpec;
  push: (message: CoreToUi) => void;
  release: () => void;
  dirty: { quote: boolean; book: boolean; status: boolean; bar: boolean; recording: boolean };
}

interface Forming {
  ticker: string;
  periodMinutes: Period;
  bar: LiveBar;
  refs: number;
  timer: ReturnType<typeof setInterval> | undefined;
  refreshing: boolean;
  /** A refresh was asked for while one was in flight: its answer predates what the new one is for. */
  again: boolean;
}

interface Schedule {
  /** What the catalog said, once it has answered. */
  catalog: MarketSchedule | undefined;
  /** Releases the feed's watch of the market's event. */
  releaseEvent: (() => void) | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Lookups started: an answer that isn't the latest one's is dropped. */
  lookups: number;
  /** Failed or empty lookups in a row, which sets the wait before the next. */
  misses: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
}

interface EventListener {
  listener: (change: EventChange) => void;
  release: () => void;
}

const EMPTY_QUOTE: LiveQuote = { last: null, yesBid: null, yesAsk: null, volume: null, openInterest: null, ts: null };
/** The strike fields, by the names the lifecycle messages use. */
const STRIKE_FIELDS = ['strike_type', 'floor_strike', 'cap_strike', 'custom_strike'] as const;
/** A market's info with nothing said yet: its own object each time, since a market's info is kept and changed. */
const emptyInfo = (): LiveMarketInfo => ({
  openTs: null,
  closeTs: null,
  priceLevelStructure: null,
  priceRanges: null,
  strikes: { strikeType: null, floorStrike: null, capStrike: null, customStrike: null },
  unreadable: [],
});
/** A copy of a market's info that shares nothing with it, for whoever asks. */
const copyInfo = (i: LiveMarketInfo): LiveMarketInfo => ({ ...i, priceRanges: i.priceRanges && i.priceRanges.map((r) => ({ ...r })), strikes: { ...i.strikes }, unreadable: [...i.unreadable] });
/** Kalshi's words for a market whose outcome is known: nothing is derived from times for one of these. */
const SETTLED: ReadonlySet<string> = new Set(['determined', 'finalized', 'settled']);
/** How far along a market's outcome is: a known outcome never goes back, so a later stage stands over an earlier one, whoever sent it. */
const settledStage = (status: string | undefined): number => (status === 'determined' ? 1 : status === 'finalized' || status === 'settled' ? 2 : 0);
/** How long to wait before looking a market's schedule up again after a failed or empty answer: the first, the second, then this every time. */
const RETRY_MS = [5_000, 30_000] as const;
const RETRY_LAST_MS = 60_000;
/** Kalshi's words for a market that has not opened yet: the response's, and the filter's. */
const NOT_OPEN: ReadonlySet<string> = new Set(['initialized', 'unopened']);

/** Kalshi's time for a message if it is a whole number inside the windows, else now. */
function secondOrNow(ts: number | null, nowSec: number): number {
  return ts !== null && Number.isSafeInteger(ts) && ts >= nowSec - TRADE_PAST_WINDOW_S && ts <= nowSec + TRADE_FUTURE_WINDOW_S ? ts : nowSec;
}

/** Kalshi's lifecycle events as the status words the page already knows (`active`, `inactive`, `closed`, `finalized`...). */
function statusOf(m: Extract<ServerMessage, { kind: 'lifecycle' }>, previous: LiveMarketStatus | undefined): LiveMarketStatus | null {
  switch (m.event) {
    case 'activated':
      return { status: 'active', result: previous?.result ?? null };
    case 'deactivated':
      return { status: 'inactive', result: previous?.result ?? null };
    case 'determined':
      return { status: 'determined', result: m.result };
    case 'settled':
      return { status: 'finalized', result: previous?.result ?? null };
    default:
      return null; // created, close_date_updated, price_level_structure_updated, metadata_updated: no new status
  }
}

/**
 * The fields a lifecycle message supplied readable, by what Kalshi sends with its event type (messages.ts): the strikes on
 * `created` (inside `additional_metadata`) and on `metadata_updated` (at its top: Kalshi documents no `additional_metadata` there), and the tick
 * bands on `created` and `price_level_structure_updated`. Only a field the message sent and improvedbroccoli read counts: one it left out
 * says nothing, as a strike left out of `metadata_updated` is unchanged.
 */
function readableIn(m: Extract<FeedData, { kind: 'lifecycle' }>): string[] {
  const fields: string[] = [];
  const k = m.event === 'created' || m.event === 'metadata_updated' ? m.strikes : null;
  if (m.event === 'created' && k) fields.push('additional_metadata'); // the object its strikes were read from
  if (k) {
    if (k.strikeType !== null) fields.push('strike_type');
    if (k.floorStrike !== null) fields.push('floor_strike');
    if (k.capStrike !== null) fields.push('cap_strike');
    if (k.customStrike !== null) fields.push('custom_strike');
  }
  if ((m.event === 'created' || m.event === 'price_level_structure_updated') && m.priceRanges !== null) fields.push('price_ranges');
  return fields; // a `custom_strike` cut short is named in `unreadable`, which `noteInfo` sets after clearing these, so it stays marked
}

export class LiveHub {
  private readonly now: () => number;
  private readonly quotes = new Map<string, LiveQuote>();
  private readonly statuses = new Map<string, LiveMarketStatus>();
  /** The markets whose status in `statuses` the hub worked out from the schedule, not Kalshi's word: Kalshi's beats it. */
  private readonly derived = new Set<string>();
  /** Per market with a status Kalshi sent (a message, or a read's): when it arrived (the hub's clock, ms); a fresh read replaces one older than its cutoff. */
  private readonly statusArrivals = new Map<string, number>();
  private readonly forming = new Map<string, Forming>();
  private readonly subs = new Map<number, Sub>();
  /** Per market with subscriptions: its scheduled open and close. */
  private readonly schedules = new Map<string, Schedule>();
  /** Per shown market: what the lifecycle messages said (kept, like the status, for the grace after its last subscription). */
  private readonly infos = new Map<string, LiveMarketInfo>();
  /** Per market in `infos`: each field marked unreadable, with when the latest message naming it came (the hub's clock, ms). */
  private readonly marks = new Map<string, Map<string, number>>();
  /** Per market in `infos`: when each held strike and tick-band value arrived (the hub's clock, ms), by the field names of `marks`. */
  private readonly arrivals = new Map<string, Map<string, number>>();
  private readonly marketListeners = new Map<string, Set<(info: LiveMarketInfo) => void>>();
  private readonly eventListeners = new Map<string, Set<EventListener>>();
  /** Per market: who wants its trades (`onTrade`). Told only while the market has subscriptions or is lingering, as its other state. */
  private readonly tradeListeners = new Map<string, Set<(trade: LiveTrade) => void>>();
  /** Who wants to know that trades were missed (`onTradesMissed`). */
  private readonly missedListeners = new Set<() => void>();
  /** Who wants to know that a lifecycle message was missed (`onLifecycleMissed`). */
  private readonly lifecycleMissedListeners = new Set<() => void>();
  /** Markets whose last page subscription ended and whose quote and status are kept for a while (the feed still delivers them). */
  private readonly lingering = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly feedListeners = new Set<(state: FeedState, detail: string) => void>();
  private pushTimer: ReturnType<typeof setInterval> | undefined;
  private feedState: { state: FeedState; detail: string } = { state: 'no-key', detail: 'no read key' };
  private stopped = false;
  /** Counts for the diagnostics line. */
  pushes = 0;
  refreshFailures = 0;
  /** Pushes and listeners that threw. */
  pushFailures = 0;
  /** Catalog lookups (`scheduleOf`) that failed. */
  scheduleFailures = 0;

  constructor(private readonly o: LiveHubOptions) {
    this.now = o.now ?? Date.now;
  }

  get currentFeedState(): { state: FeedState; detail: string } {
    return this.feedState;
  }

  /** Tells the listener the state of the feed now and whenever it changes. */
  onFeedState(listener: (state: FeedState, detail: string) => void): () => void {
    this.feedListeners.add(listener);
    this.safeCall(() => listener(this.feedState.state, this.feedState.detail));
    return () => this.feedListeners.delete(listener);
  }

  /**
   * Tells the listener of a new market in the event and of the event's fee updates, and watches the event on the feed while it
   * listens (an open event view). Returns the way to stop.
   */
  onEventChange(eventTicker: string, listener: (change: EventChange) => void): () => void {
    if (this.stopped) return () => undefined;
    const entry: EventListener = { listener, release: this.o.feed.watchEvent(eventTicker) };
    let set = this.eventListeners.get(eventTicker);
    if (!set) {
      set = new Set();
      this.eventListeners.set(eventTicker, set);
    }
    set.add(entry);
    const mine = set;
    return () => {
      if (!mine.delete(entry)) return;
      entry.release();
      if (mine.size === 0 && this.eventListeners.get(eventTicker) === mine) this.eventListeners.delete(eventTicker);
    };
  }

  /**
   * What the lifecycle messages and the fresh reads last said of a shown market (or one in its grace), with its unreadable marks,
   * or undefined if nothing has said anything.
   */
  marketInfo(ticker: string): LiveMarketInfo | undefined {
    const i = this.infos.get(ticker);
    return i && copyInfo(i);
  }

  /**
   * The event view has read the market afresh from Kalshi. `requestedAtMs` is on the hub's clock (milliseconds):
   * when the request was made, not when the reply came. Kalshi caches single event reads for up to `FRESH_READ_CACHE_MS` (5 s),
   * so the reply may describe the market as it was that long before the request. The hub applies that itself, and the caller
   * passes the request time as it is. With `cutoff = requestedAtMs - FRESH_READ_CACHE_MS`:
   * - **a live value that arrived before the cutoff is dropped** (a strike field, the tick bands), so the newer REST row wins; one
   *   that arrived at or after the cutoff stays, since the read may not reflect it;
   * - **a mark set before the cutoff is cleared** when the read gave its field readable (`readable`, named as the lifecycle
   *   messages do: `strike_type`, `floor_strike`, `cap_strike`, `custom_strike`, `price_ranges`, `additional_metadata`); one set at
   *   or after the cutoff stays;
   * - **the `additional_metadata` mark is cleared** when all four strike fields came back readable, since REST gives the strikes
   *   directly;
   * - **the read's own open and close times, when the caller passes them (`times`), are held** whether or not a message gave one,
   *   stamped as arriving at the cutoff: a message's time (or a later read's) stamped at or after the cutoff stays, an older one is
   *   replaced, so the schedule agrees with the event view and never falls back to a catalog time older than the read. A market the hub holds nothing for yet but shows gets its info from the read's times. A time that moves
   *   reschedules the market, and a close moved into the past closes it at once over a status Kalshi set too, as a message does.
   *   With no `times`, a message's time older than the cutoff is dropped, and the schedule falls back to the catalog's.
   * A request time that isn't finite is ignored. Tells the market's listeners when anything changes.
   */
  noteFreshRead(ticker: string, readable: readonly string[], requestedAtMs: number, times?: { openTs: number | null; closeTs: number | null }): void {
    if (!Number.isFinite(requestedAtMs)) return; // a request time that isn't a number says nothing: a NaN cutoff would clear every mark
    // A shown market with no info yet (no message came) still holds the read's times; one nobody shows is left alone, or its info would never be cleaned up.
    const shown = this.schedules.has(ticker) || this.lingering.has(ticker);
    const prev = this.infos.get(ticker) ?? (shown && times ? emptyInfo() : undefined);
    if (!prev) return;
    const cutoff = requestedAtMs - FRESH_READ_CACHE_MS;
    const info: LiveMarketInfo = { ...prev, strikes: { ...prev.strikes }, unreadable: [...prev.unreadable] };
    let changed = false;
    let timesMoved = false;
    // Drop the live values older than the cutoff.
    const arrivals = this.arrivals.get(ticker);
    if (arrivals) {
      const drop = (field: string, clear: () => void) => {
        const at = arrivals.get(field);
        if (at === undefined || at >= cutoff) return;
        arrivals.delete(field);
        clear();
        changed = true;
      };
      drop('strike_type', () => (info.strikes.strikeType = null));
      drop('floor_strike', () => (info.strikes.floorStrike = null));
      drop('cap_strike', () => (info.strikes.capStrike = null));
      drop('custom_strike', () => (info.strikes.customStrike = null));
      drop('price_ranges', () => (info.priceRanges = null));
      drop('price_level_structure', () => (info.priceLevelStructure = null));
    }
    // The open and close times too: the fresh row's own time replaces a message's older than the cutoff, and is held where no message gave one, so the schedule agrees with the event view and doesn't fall back to a catalog time that may be hours old.
    for (const [field, key] of [['open_ts', 'openTs'], ['close_ts', 'closeTs']] as const) {
      const at = arrivals?.get(field);
      if (at !== undefined && at >= cutoff) continue; // a message's time, or a later read's, that the read may not reflect
      if (!times && at === undefined) continue;
      const value = times ? times[key] : null; // with none given, the old time is dropped and the catalog's shows
      if (value === null) arrivals?.delete(field);
      else {
        const held = arrivals ?? new Map<string, number>();
        held.set(field, cutoff);
        this.arrivals.set(ticker, held);
      }
      if (info[key] === value) continue;
      info[key] = value;
      changed = true;
      timesMoved = true;
    }
    // Clear the marks older than the cutoff, on the fields the read gave readable.
    const marks = this.marks.get(ticker);
    if (marks) {
      const got = new Set(readable);
      if (STRIKE_FIELDS.every((f) => got.has(f))) got.add('additional_metadata');
      for (const field of got) {
        const at = marks.get(field);
        if (at === undefined || at >= cutoff) continue;
        marks.delete(field);
        changed = true;
      }
      info.unreadable = [...marks.keys()];
    }
    if (!changed) return;
    this.infos.set(ticker, info);
    this.tellMarket(ticker, info);
    if (!timesMoved) return;
    // A close moved into the past closes the market at once, as a `close_date_updated` message does, even over a status Kalshi set: after a missed message the read is the only thing that sees it. Only `initialized` and `active` move on; a Kalshi-own `closed` or `settled` stays.
    this.reschedule(ticker, true);
  }

  /** Tells the listener whenever a lifecycle message, or a fresh read that clears a mark, drops an older value or moves a time, changes `marketInfo(ticker)`. Returns the way to stop. */
  onMarketChange(ticker: string, listener: (info: LiveMarketInfo) => void): () => void {
    if (this.stopped) return () => undefined;
    let set = this.marketListeners.get(ticker);
    if (!set) {
      set = new Set();
      this.marketListeners.set(ticker, set);
    }
    set.add(listener);
    const mine = set;
    return () => {
      mine.delete(listener);
      if (mine.size === 0 && this.marketListeners.get(ticker) === mine) this.marketListeners.delete(ticker);
    };
  }

  /**
   * Hands every trade of a market to the listener while the market has a subscription, or is in its grace after the last one (the
   * feed still delivers it then): the event grid counts them for its net taker flow. The listener does not subscribe
   * the market itself. A listener that throws is counted and the others are still told. Returns the way to stop.
   */
  onTrade(ticker: string, listener: (trade: LiveTrade) => void): () => void {
    if (this.stopped) return () => undefined;
    let set = this.tradeListeners.get(ticker);
    if (!set) {
      set = new Set();
      this.tradeListeners.set(ticker, set);
    }
    const entry = (trade: LiveTrade) => listener(trade); // its own entry, so the same function added twice is two listeners
    set.add(entry);
    const mine = set;
    return () => {
      mine.delete(entry);
      if (mine.size === 0 && this.tradeListeners.get(ticker) === mine) this.tradeListeners.delete(ticker);
    };
  }

  /**
   * Tells the listener whenever the feed reports missed trades (the same signal that resets the forming bars): the event grid starts
   * its net taker flow window again then. A listener that throws is counted and the others are still told. Returns the
   * way to stop.
   */
  onTradesMissed(listener: () => void): () => void {
    if (this.stopped) return () => undefined;
    const entry = () => listener(); // its own entry, so the same function added twice is two listeners
    this.missedListeners.add(entry);
    return () => {
      this.missedListeners.delete(entry);
    };
  }

  /**
   * Tells the listener whenever the feed reports a gap in the lifecycle channel: a `created` or a change of strikes
   * or price steps may have been missed, and Kalshi replays nothing. A listener that throws is counted and the others are still told.
   * Returns the way to stop.
   */
  onLifecycleMissed(listener: () => void): () => void {
    if (this.stopped) return () => undefined;
    const entry = () => listener(); // its own entry, so the same function added twice is two listeners
    this.lifecycleMissedListeners.add(entry);
    return () => {
      this.lifecycleMissedListeners.delete(entry);
    };
  }

  /** Starts pushing a market to `push`, with its full state at once. Returns the way to stop. */
  subscribe(id: number, spec: LiveSpec, push: (message: CoreToUi) => void): () => void {
    if (this.stopped) return () => undefined;
    this.subs.get(id) && this.end(this.subs.get(id)!); // a repeated id replaces the old subscription, which must not leak its watch
    const first = ![...this.subs.values()].some((x) => x.spec.ticker === spec.ticker);
    const sub: Sub = {
      id,
      spec,
      push,
      // Unless the subscription says, one that only shows a quote (no bar, no book: a watchlist row) does not ask for the market to be
      // recorded; the event grid says false for its books.
      release: this.o.feed.watch(spec.ticker, { book: spec.book, record: spec.record ?? (spec.bars !== false || spec.book) }),
      dirty: { quote: true, book: spec.book, status: true, bar: spec.bars !== false, recording: true },
    };
    this.subs.set(id, sub);
    // Back within the grace, the market's quote and status are as fresh as the feed's last message: keep them. Beyond it nothing
    // arrived, and they are cleared when the grace ends (see `end`).
    const wasLingering = this.lingering.get(spec.ticker);
    if (wasLingering) {
      clearTimeout(wasLingering);
      this.lingering.delete(spec.ticker);
    }
    if (first) this.startSchedule(spec.ticker);
    if (spec.bars === false) {
      this.ensureTimer();
      return () => this.end(sub);
    }
    const key = `${spec.ticker}|${spec.periodMinutes}`;
    let f = this.forming.get(key);
    if (!f) {
      f = { ticker: spec.ticker, periodMinutes: spec.periodMinutes, bar: new LiveBar(spec.periodMinutes), refs: 0, timer: undefined, refreshing: false, again: false };
      // A bar a trade opens before the first quote or REST answer starts from the quote the hub holds.
      const held = this.quotes.get(spec.ticker);
      // Stamped as arrived at 0: older than any REST request, so the first answer always wins over it.
      if (held) f.bar.quote({ ts: secondOrNow(held.ts, Math.floor(this.now() / 1000)), at: 0, bid: held.yesBid, ask: held.yesAsk, openInterest: held.openInterest });
      this.forming.set(key, f);
      f.timer = setInterval(() => void this.refresh(f!), this.o.refreshMs ?? 60_000);
      f.timer.unref?.();
      void this.refresh(f);
    }
    f.refs += 1;
    this.ensureTimer();
    return () => this.end(sub);
  }

  /** Ends a subscription: its feed watch, its share of the forming bar, and the per-market state if it was the last one. */
  private end(sub: Sub): void {
    if (this.subs.get(sub.id) !== sub) return;
    this.subs.delete(sub.id);
    sub.release();
    const { ticker, periodMinutes } = sub.spec;
    const key = `${ticker}|${periodMinutes}`;
    const cur = sub.spec.bars === false ? undefined : this.forming.get(key);
    if (cur && --cur.refs === 0) {
      clearInterval(cur.timer);
      this.forming.delete(key);
    }
    if (![...this.subs.values()].some((x) => x.spec.ticker === ticker)) {
      this.endSchedule(ticker);
      // The feed keeps delivering this market for its grace, so what arrives meanwhile is kept for a page that comes back; when
      // the grace ends nothing more arrives, and what is held is dropped (or it would be old by the time it is used again).
      const timer = setTimeout(() => {
        this.lingering.delete(ticker);
        this.quotes.delete(ticker);
        this.statuses.delete(ticker);
        this.derived.delete(ticker);
        this.statusArrivals.delete(ticker);
        this.infos.delete(ticker);
        this.marks.delete(ticker);
        this.arrivals.delete(ticker);
      }, this.o.lingerMs ?? GRACE_MS);
      timer.unref?.();
      this.lingering.set(ticker, timer);
    }
    if (this.subs.size === 0) this.stopTimer();
  }

  stop(): void {
    this.stopped = true;
    this.stopTimer();
    for (const t of this.lingering.values()) clearTimeout(t);
    this.lingering.clear();
    for (const f of this.forming.values()) clearInterval(f.timer);
    this.forming.clear();
    for (const s of this.subs.values()) s.release();
    this.subs.clear();
    for (const s of this.schedules.values()) {
      clearTimeout(s.timer);
      clearTimeout(s.retryTimer);
      s.releaseEvent?.();
    }
    this.derived.clear();
    this.statusArrivals.clear();
    this.schedules.clear();
    for (const set of this.eventListeners.values()) for (const e of set) e.release();
    this.eventListeners.clear();
    this.marketListeners.clear();
    this.tradeListeners.clear();
    this.missedListeners.clear();
    this.lifecycleMissedListeners.clear();
    this.feedListeners.clear();
  }

  // ---- what the feed reports (wired by the core) -------------------------------------------

  onFeed = (state: FeedState, detail: string): void => {
    this.feedState = { state, detail };
    for (const l of [...this.feedListeners]) if (this.feedListeners.has(l)) this.safeCall(() => l(state, detail)); // one that throws is counted and the others are still told
  };

  onData = (m: FeedData): void => {
    // News of an event as a whole goes to whoever listens to the event, whether or not a page shows one of its markets.
    if (m.kind === 'fee-update') {
      this.tellEvent(m.eventTicker, { kind: 'fee-update', feeTypeOverride: m.feeTypeOverride, feeMultiplierOverride: m.feeMultiplierOverride });
      return;
    }
    if (m.kind === 'lifecycle' && m.event === 'created' && m.eventTicker !== null) {
      const { ticker, openTs, closeTs, priceLevelStructure, priceRanges, strikes } = m;
      this.tellEvent(m.eventTicker, { kind: 'market-created', ticker, openTs, closeTs, priceLevelStructure, priceRanges, strikes, unreadable: m.unreadable });
    }
    // A market nobody shows is kept only for the feed's grace (see `end`); a message after that is not kept, or the next time the
    // market is opened its first push would carry what was true long ago.
    if (!this.lingering.has(m.ticker) && ![...this.subs.values()].some((s) => s.spec.ticker === m.ticker)) return;
    switch (m.kind) {
      case 'ticker': {
        const q = this.quotes.get(m.ticker) ?? { ...EMPTY_QUOTE };
        this.quotes.set(m.ticker, {
          last: m.last ?? q.last,
          yesBid: m.yesBid ?? q.yesBid,
          yesAsk: m.yesAsk ?? q.yesAsk,
          volume: m.volume ?? q.volume,
          openInterest: m.openInterest ?? q.openInterest,
          ts: m.ts ?? q.ts,
        });
        this.mark(m.ticker, 'quote');
        // The quote goes to every forming bar of the market: its bid, ask and open interest. The time is taken as a trade's is.
        const merged = this.quotes.get(m.ticker)!;
        const arrived = Math.floor(this.now() / 1000);
        const ts = secondOrNow(m.ts, arrived);
        for (const f of this.forming.values()) {
          if (f.ticker !== m.ticker) continue;
          if (f.bar.quote({ ts, at: arrived, bid: merged.yesBid, ask: merged.yesAsk, openInterest: merged.openInterest })) this.mark(m.ticker, 'bar', f.periodMinutes);
        }
        return;
      }
      case 'trade': {
        // As the recorder does (`tradeSecond`), a time that is not a whole number or lies outside the windows is taken as now. A time inside them is kept as it is, even a little ahead of now (a clock that is off): such a trade is real and may close the bar.
        const nowSec = Math.floor(this.now() / 1000);
        const ts = secondOrNow(m.ts, nowSec);
        for (const f of this.forming.values()) {
          if (f.ticker !== m.ticker || !f.bar.add({ ts, price: m.yesPrice, count: m.count })) continue;
          this.mark(m.ticker, 'bar', f.periodMinutes);
          this.pushFinished(f);
        }
        this.tellTrade({ ticker: m.ticker, yesPrice: m.yesPrice, count: m.count, takerSide: m.takerSide, ts: m.ts, tsMs: m.tsMs });
        return;
      }
      case 'lifecycle': {
        this.noteInfo(m);
        const held = this.statuses.get(m.ticker);
        const next = statusOf(m, held);
        // A known outcome never goes back: a stage below the held one (`determined` after `settled`; `activated` or `deactivated` after any outcome) is ignored.
        if (next && settledStage(next.status) < settledStage(held?.status)) return;
        if (next) {
          this.statuses.set(m.ticker, next);
          this.statusArrivals.set(m.ticker, this.now());
          this.derived.delete(m.ticker); // Kalshi's word, not the hub's
          this.mark(m.ticker, 'status');
          this.reschedule(m.ticker, false); // Kalshi's word stands: only a time still to come can move it on
        } else if (m.event === 'created' || m.event === 'close_date_updated') {
          this.reschedule(m.ticker, true); // a close moved to a time already past closes the market now
        }
        return;
      }
    }
  };

  onBook = (ticker: string): void => this.mark(ticker, 'book');

  /** The recorder began or stopped recording this market: tell the pages that show it. */
  onRecording = (ticker: string): void => this.mark(ticker, 'recording');

  /** Trades were missed: every forming bar is reset from REST, and the trade listeners are told of the gap (`onTradesMissed`). */
  refreshBars = (): void => {
    for (const f of this.forming.values()) void this.refresh(f);
    for (const l of [...this.missedListeners]) if (this.missedListeners.has(l)) this.safeCall(l); // one removed during delivery is skipped
  };

  /**
   * A lifecycle message was missed: the listeners (`onLifecycleMissed`) are told, and every shown market's schedule is read again from
   * Kalshi (a status change may have been missed), as `refreshAll` does but without dropping what was derived: the answer replaces it.
   */
  lifecycleMissed = (): void => {
    for (const l of [...this.lifecycleMissedListeners]) if (this.lifecycleMissedListeners.has(l)) this.safeCall(l);
    if (this.stopped) return;
    for (const [ticker, s] of this.schedules) this.lookup(ticker, s, true);
  };

  /**
   * A new session is up (a reconnect or a wake): every forming bar is reset from REST, the statuses the hub derived are dropped
   * and every shown market's schedule is read again from Kalshi, since it replays nothing sent while improvedbroccoli wasn't listening.
   */
  refreshAll = (): void => {
    this.refreshBars();
    if (this.stopped) return;
    for (const [ticker, s] of this.schedules) {
      this.dropDerived(ticker);
      s.catalog = undefined; // as old as the statuses derived from it
      this.reschedule(ticker, false); // only Kalshi's own status and the times its messages gave remain to wait for
      this.lookup(ticker, s, true);
    }
  };

  // ---- internals ---------------------------------------------------------------------------------

  /** A market's first subscription: its schedule, from what is held and then from the catalog's answer. */
  private startSchedule(ticker: string): void {
    const s: Schedule = { catalog: undefined, releaseEvent: undefined, timer: undefined, lookups: 0, misses: 0, retryTimer: undefined };
    this.schedules.set(ticker, s);
    this.reschedule(ticker, true); // a page back inside the grace: the status and times held may already say what is due
    this.lookup(ticker, s, false);
  }

  /**
   * Asks for a market's schedule. A change already due in the answer is read again from Kalshi before it is used, since the
   * catalog's copy may be old (a market that settled while improvedbroccoli was closed must not become `closed` with no result). A failed or
   * empty answer is tried again later; an answer that a newer lookup has overtaken is dropped.
   */
  private lookup(ticker: string, s: Schedule, refresh: boolean): void {
    const ask = this.o.scheduleOf;
    if (!ask) return;
    clearTimeout(s.retryTimer);
    s.retryTimer = undefined;
    const mine = ++s.lookups;
    const askedAt = this.now(); // when the answer was asked for, for what it speaks for (`applyCatalog`)
    const current = () => !this.stopped && this.schedules.get(ticker) === s && s.lookups === mine; // its subscriptions may have ended meanwhile
    void (async () => {
      try {
        let answer = await ask(ticker, { refresh });
        if (answer && !refresh && current() && this.changeDue(ticker, answer)) answer = await ask(ticker, { refresh: true });
        if (!current()) return;
        if (!answer) {
          this.retryLater(ticker, s, refresh);
          return;
        }
        s.misses = 0;
        this.applyCatalog(ticker, s, answer, refresh ? askedAt : undefined);
      } catch {
        this.scheduleFailures += 1; // only lifecycle messages move its status meanwhile
        if (current()) this.retryLater(ticker, s, refresh);
      }
    })();
  }

  /** Looks the schedule up again after 5 s, then 30 s, then every minute, for as long as the market has subscriptions. */
  private retryLater(ticker: string, s: Schedule, refresh: boolean): void {
    clearTimeout(s.retryTimer);
    const wait = RETRY_MS[s.misses] ?? RETRY_LAST_MS;
    s.misses += 1;
    s.retryTimer = setTimeout(() => {
      s.retryTimer = undefined;
      if (!this.stopped && this.schedules.get(ticker) === s) this.lookup(ticker, s, refresh);
    }, wait);
    s.retryTimer.unref?.();
  }

  /** Whether the answer says a market is due to open or close by now (by the lifecycle messages' times where they gave any). */
  private changeDue(ticker: string, answer: MarketSchedule): boolean {
    const info = this.infos.get(ticker);
    const openTs = info?.openTs ?? answer.openTs;
    const closeTs = info?.closeTs ?? answer.closeTs;
    const held = this.statuses.get(ticker);
    const status = held && !this.derived.has(ticker) ? held.status : answer.status; // Kalshi's own word wins
    const nowMs = this.now();
    if (NOT_OPEN.has(status)) return openTs !== null && nowMs >= openTs * 1000;
    return status === 'active' && closeTs !== null && nowMs >= closeTs * 1000;
  }

  /**
   * The catalog has answered: a fresh answer replaces what was derived from an old one, and a settled one stands over any status
   * that is less far along, Kalshi's own included: that one must be older (a wake that missed the settlement), since an outcome
   * never goes back. A re-read (`freshAskedAtMs`) also replaces a status Kalshi sent that arrived before the read's cutoff (a
   * market reactivated while the link was down), unless the answer is behind it in the outcome stages.
   */
  private applyCatalog(ticker: string, s: Schedule, answer: MarketSchedule, freshAskedAtMs?: number): void {
    s.catalog = answer;
    if (freshAskedAtMs !== undefined) this.dropOldTimes(ticker, freshAskedAtMs - FRESH_READ_CACHE_MS); // a re-read after a reconnect or wake
    s.releaseEvent ??= this.o.feed.watchEvent(answer.eventTicker);
    this.dropDerived(ticker);
    const held = this.statuses.get(ticker); // after `dropDerived`: Kalshi's own, if any
    const stage = settledStage(answer.status);
    const heldStage = settledStage(held?.status);
    const cutoff = freshAskedAtMs === undefined ? undefined : freshAskedAtMs - FRESH_READ_CACHE_MS;
    const arrivedAt = this.statusArrivals.get(ticker);
    const replaces = held !== undefined && cutoff !== undefined && stage >= heldStage && arrivedAt !== undefined && arrivedAt < cutoff;
    if (stage > heldStage || replaces) {
      const result = answer.result ?? null;
      if (!held || held.status !== answer.status || held.result !== result) {
        this.statuses.set(ticker, { status: answer.status, result });
        this.mark(ticker, 'status');
      }
      this.statusArrivals.set(ticker, cutoff ?? this.now()); // Kalshi's word; a read's is stamped at its cutoff, as its times are
    }
    this.reschedule(ticker, true);
  }

  /**
   * A fresh read of the catalog supersedes the open and close times a lifecycle message gave before `cutoff` (as `noteFreshRead`
   * does for a market's strikes); one from a message at or after it stays. Tells the market's listeners if one went.
   */
  private dropOldTimes(ticker: string, cutoff: number): void {
    const prev = this.infos.get(ticker);
    const arrivals = this.arrivals.get(ticker);
    if (!prev || !arrivals) return;
    const info: LiveMarketInfo = { ...prev };
    let changed = false;
    for (const [field, key] of [['open_ts', 'openTs'], ['close_ts', 'closeTs']] as const) {
      const at = arrivals.get(field);
      if (at === undefined || at >= cutoff) continue;
      arrivals.delete(field);
      info[key] = null;
      changed = true;
    }
    if (!changed) return;
    this.infos.set(ticker, info);
    this.tellMarket(ticker, info);
  }

  /** Forgets a status the hub derived (never one Kalshi sent). */
  private dropDerived(ticker: string): void {
    if (!this.derived.delete(ticker)) return;
    this.statuses.delete(ticker);
    this.statusArrivals.delete(ticker);
    this.mark(ticker, 'status');
  }

  /** Sets a status the hub worked out from the schedule. */
  private setDerived(ticker: string, status: string, result: string | null): void {
    this.statuses.set(ticker, { status, result });
    this.statusArrivals.delete(ticker);
    this.derived.add(ticker);
    this.mark(ticker, 'status');
  }

  /** A market's last subscription has ended: no timer is left behind, and its event is no longer watched on its account. */
  private endSchedule(ticker: string): void {
    const s = this.schedules.get(ticker);
    if (!s) return;
    clearTimeout(s.timer);
    clearTimeout(s.retryTimer);
    s.releaseEvent?.();
    this.schedules.delete(ticker);
  }

  /**
   * Brings a market's status in line with its scheduled open and close, and sets the timer for the next of them. `catchUp` moves
   * the status past a time that has already come (the catalog's status, a timer, a moved close); without it (a status Kalshi has
   * just sent) only a time still to come is waited for, so a close that looks past never overrides Kalshi's `activated`.
   * The open moves `initialized` to `active`, the close `active` to `closed`; no other status is touched, and what is set is marked
   * as derived. A derived `closed` goes back to `active` when the close has been moved later.
   */
  private reschedule(ticker: string, catchUp: boolean): void {
    const s = this.schedules.get(ticker);
    if (!s || this.stopped) return;
    clearTimeout(s.timer);
    s.timer = undefined;
    const info = this.infos.get(ticker);
    const openTs = info?.openTs ?? s.catalog?.openTs ?? null; // the lifecycle messages are newer than the catalog
    const closeTs = info?.closeTs ?? s.catalog?.closeTs ?? null;
    const nowMs = this.now();
    let held = this.statuses.get(ticker);
    if (held?.status === 'closed' && this.derived.has(ticker) && closeTs !== null && nowMs < closeTs * 1000) {
      this.setDerived(ticker, 'active', held.result); // the close was moved later: Kalshi never said closed
      held = this.statuses.get(ticker);
    }
    const current = held?.status ?? s.catalog?.status ?? null;
    let next = current;
    if (catchUp) {
      if (next !== null && NOT_OPEN.has(next) && openTs !== null && nowMs >= openTs * 1000) next = 'active';
      if (next === 'active' && closeTs !== null && nowMs >= closeTs * 1000) next = 'closed';
    }
    if (next !== null && next !== current) {
      this.setDerived(ticker, next, held?.result ?? null);
    }
    const due = next !== null && NOT_OPEN.has(next) ? openTs : next === 'active' ? closeTs : null;
    if (due === null || due * 1000 <= nowMs) return;
    s.timer = setTimeout(() => this.reschedule(ticker, true), Math.min(due * 1000 - nowMs, SCHEDULE_CHECK_MS));
    s.timer.unref?.();
  }

  /**
   * Keeps what a lifecycle message says of a shown market's times, tick bands and strikes, and tells its listeners. A field the
   * message could not read is marked; a mark goes only when a message supplies its field readable.
   */
  private noteInfo(m: Extract<FeedData, { kind: 'lifecycle' }>): void {
    const prev = this.infos.get(m.ticker) ?? emptyInfo();
    let info: LiveMarketInfo;
    switch (m.event) {
      case 'created':
        info = {
          openTs: m.openTs ?? prev.openTs,
          closeTs: m.closeTs ?? prev.closeTs,
          priceLevelStructure: m.priceLevelStructure ?? prev.priceLevelStructure,
          priceRanges: m.priceRanges ?? prev.priceRanges,
          strikes: m.strikes ?? prev.strikes,
          unreadable: prev.unreadable,
        };
        break;
      case 'close_date_updated':
        if (m.closeTs === null) return;
        info = { ...prev, closeTs: m.closeTs };
        break;
      case 'price_level_structure_updated':
        // The new structure as a whole. With no readable steps (`priceRanges` null) the steps are gone and marked unreadable below.
        info = { ...prev, priceLevelStructure: m.priceLevelStructure, priceRanges: m.priceRanges };
        break;
      case 'metadata_updated': {
        if (!m.strikes) return;
        const k = m.strikes;
        const p = prev.strikes;
        // A field the update leaves out is unchanged. One it could not read is held under a mark: its old value, or a `custom_strike` cut short.
        info = { ...prev, strikes: { strikeType: k.strikeType ?? p.strikeType, floorStrike: k.floorStrike ?? p.floorStrike, capStrike: k.capStrike ?? p.capStrike, customStrike: k.customStrike ?? p.customStrike } };
        break;
      }
      default:
        return;
    }
    const marks = this.marks.get(m.ticker) ?? new Map<string, number>();
    for (const field of readableIn(m)) marks.delete(field);
    const at = this.now();
    this.stampArrivals(m, at);
    // Kalshi documents no `additional_metadata` on `metadata_updated` (its strikes are at the top), so one that can't be read there
    // costs nothing and is not marked: nothing on that message could ever clear the mark, but a fresh read of all four strikes.
    for (const field of m.unreadable) if (!(field === 'additional_metadata' && m.event === 'metadata_updated')) marks.set(field, at);
    // A `price_level_structure_updated` with no readable steps replaced the structure Kalshi last gave: the earlier read's steps no
    // longer hold, so `price_ranges` is marked until a later message or a fresh read supplies readable steps.
    if (m.event === 'price_level_structure_updated' && m.priceRanges === null) marks.set('price_ranges', at);
    this.marks.set(m.ticker, marks);
    info.unreadable = [...marks.keys()];
    this.infos.set(m.ticker, info);
    this.tellMarket(m.ticker, info);
  }

  /**
   * Notes when each strike, tick-band value and open or close time this message carries arrived. A message that replaces a whole group
   * (`created`'s strikes, a `price_level_structure_updated`'s bands) clears the stamp of a field it carries empty, along with
   * the value; one that leaves a field out keeps that field's value and stamp as they were.
   */
  private stampArrivals(m: Extract<FeedData, { kind: 'lifecycle' }>, at: number): void {
    const arrivals = this.arrivals.get(m.ticker) ?? new Map<string, number>();
    this.arrivals.set(m.ticker, arrivals);
    const put = (field: string, value: unknown, whole: boolean) => {
      if (value !== null && value !== undefined) arrivals.set(field, at);
      else if (whole) arrivals.delete(field);
    };
    // A time a message leaves out is unchanged, with its stamp (`noteInfo` keeps the held one).
    if (m.event === 'created') put('open_ts', m.openTs, false);
    if (m.event === 'created' || m.event === 'close_date_updated') put('close_ts', m.closeTs, false);
    if ((m.event === 'created' || m.event === 'metadata_updated') && m.strikes) {
      const whole = m.event === 'created';
      put('strike_type', m.strikes.strikeType, whole);
      put('floor_strike', m.strikes.floorStrike, whole);
      put('cap_strike', m.strikes.capStrike, whole);
      put('custom_strike', m.strikes.customStrike, whole);
    }
    if (m.event === 'created' || m.event === 'price_level_structure_updated') {
      const whole = m.event === 'price_level_structure_updated';
      put('price_ranges', m.priceRanges, whole);
      put('price_level_structure', m.priceLevelStructure, whole);
    }
  }

  private tellMarket(ticker: string, info: LiveMarketInfo): void {
    const set = this.marketListeners.get(ticker);
    for (const l of [...(set ?? [])]) if (set!.has(l)) this.safeCall(() => l(copyInfo(info))); // a copy each, so one listener can't change what another, or the hub, holds
  }

  private tellTrade(trade: LiveTrade): void {
    const set = this.tradeListeners.get(trade.ticker);
    if (!set) return;
    for (const l of [...set]) if (set.has(l)) this.safeCall(() => l({ ...trade })); // a copy each, so one listener can't change another's
  }

  private tellEvent(eventTicker: string, change: EventChange): void {
    const set = this.eventListeners.get(eventTicker);
    for (const e of [...(set ?? [])]) if (set!.has(e)) this.safeCall(() => e.listener(change)); // one removed during delivery is skipped
  }

  /** A listener that throws must not stop the others, nor the feed's delivery. */
  private safeCall(f: () => void): void {
    try {
      f();
    } catch {
      this.pushFailures += 1;
    }
  }

  private mark(ticker: string, what: keyof Sub['dirty'], period?: Period): void {
    for (const s of this.subs.values()) {
      if (s.spec.ticker !== ticker) continue;
      if (what === 'book' && !s.spec.book) continue;
      if (what === 'bar' && s.spec.bars === false) continue;
      if (what === 'bar' && period !== undefined && s.spec.periodMinutes !== period) continue;
      s.dirty[what] = true;
    }
  }

  private async refresh(f: Forming): Promise<void> {
    if (this.stopped) return;
    if (f.refreshing) {
      f.again = true; // the answer in flight was asked for before whatever called this; ask again when it lands
      return;
    }
    f.refreshing = true;
    try {
      const at = Math.floor(this.now() / 1000); // the time the request is made: its answer is for the bar that was forming THEN
      const rest = await this.o.forming(f.ticker, f.periodMinutes, at);
      if (this.stopped || this.forming.get(`${f.ticker}|${f.periodMinutes}`) !== f) return;
      if (rest !== undefined) {
        f.bar.reset(rest, at);
        this.mark(f.ticker, 'bar', f.periodMinutes);
        this.pushFinished(f);
      }
    } catch {
      this.refreshFailures += 1; // the bar built from trades is kept; the next refresh tries again
    } finally {
      f.refreshing = false;
      if (f.again && !this.stopped && this.forming.get(`${f.ticker}|${f.periodMinutes}`) === f) {
        f.again = false;
        void this.refresh(f);
      }
    }
  }

  /** Pushes, at once, a bar that has just finished (and the bar forming now) to the subscriptions that show this market and period. */
  private pushFinished(f: Forming): void {
    const finished = f.bar.takeFinished();
    if (!finished) return;
    try {
      this.o.onFinished?.(f.ticker, f.periodMinutes, finished);
    } catch {
      this.pushFailures += 1; // storing it is a courtesy: the push below must still go
    }
    for (const s of this.subs.values()) {
      if (s.spec.ticker !== f.ticker || s.spec.periodMinutes !== f.periodMinutes || s.spec.bars === false) continue;
      s.dirty.bar = false;
      this.pushes += 1;
      this.safePush(s, { type: 'live', id: s.id, ticker: s.spec.ticker, finished: [finished], bar: f.bar.current() });
    }
  }

  /** One failing push (a closed port, say) must not stop the others. */
  private safePush(s: Sub, message: CoreToUi): void {
    try {
      s.push(message);
    } catch {
      this.pushFailures += 1;
    }
  }

  private ensureTimer(): void {
    if (this.pushTimer) return;
    this.pushTimer = setInterval(() => this.flush(), this.o.pushIntervalMs ?? 250);
    this.pushTimer.unref?.();
  }

  private stopTimer(): void {
    clearInterval(this.pushTimer);
    this.pushTimer = undefined;
  }

  private flush(): void {
    for (const s of this.subs.values()) {
      const d = s.dirty;
      if (!d.quote && !d.book && !d.status && !d.bar && !d.recording) continue;
      const message: Extract<CoreToUi, { type: 'live' }> = { type: 'live', id: s.id, ticker: s.spec.ticker };
      if (d.quote) message.quote = this.quotes.get(s.spec.ticker) ?? { ...EMPTY_QUOTE };
      if (d.status) message.marketStatus = this.statuses.get(s.spec.ticker) ?? null;
      if (d.recording) message.recording = this.o.isRecording?.(s.spec.ticker) ?? false;
      if (d.bar) message.bar = this.forming.get(`${s.spec.ticker}|${s.spec.periodMinutes}`)?.bar.current() ?? null;
      if (d.book) {
        const b = this.o.feed.bookOf(s.spec.ticker, s.spec.bookLevels ?? this.o.maxBookLevels ?? 20);
        message.book = b ? ({ bids: b.bids, asks: b.asks, synced: b.synced, reliable: b.reliable, unavailable: b.unavailable } satisfies LiveBook) : null;
      }
      s.dirty = { quote: false, book: false, status: false, bar: false, recording: false };
      this.pushes += 1;
      this.safePush(s, message);
    }
  }
}
