/**
 * The recorder: while a market is watched by a live panel, it keeps every trade, a full order-book snapshot every
 * 60 seconds (and one whenever a book comes back in sync), and the SPANS during which it was actually recording, so that
 * everything outside them is a known gap.
 *
 * It only watches the feed; it does not subscribe to anything itself (the panels do). It is told about:
 *  - a market being watched or no longer watched (`onWatch`, after the feed's own grace),
 *  - the feed's state (a span is only open while the feed is live),
 *  - every trade for a watched market, and every change to a watched book (to see it go out of sync and come back),
 *  - trades that were missed (a gap on the trade channel).
 *
 * Writing is batched and goes through the storage writer (`store`). Nothing here may bring the core down: a failing write is
 * counted and retried, and the buffers are bounded (what overflows is dropped, counted, and marked as a gap). Only counts and
 * fixed phrases are logged: never a ticker, price or ID.
 */
import type { FeedState } from '@improvedbroccoli/protocol';
import type { AsyncApi, StoreApi } from '../storage/rpc';
import type {
  BookLevel, BookSnapshotRow, RetentionPolicy, SpanClose, SpanEndReason, SpanKind, SpanOpen, TradeRow,
} from '../storage/recorder-store';
import { DEFAULT_RETENTION } from '../storage/recorder-store';
import { TRADE_FUTURE_WINDOW_S, TRADE_PAST_WINDOW_S } from './constants';

export type RecorderStore = Pick<
  AsyncApi<StoreApi>,
  'putTrades' | 'putBookSnapshots' | 'openSpans' | 'touchSpans' | 'closeSpans' | 'closeDanglingSpans' | 'runRetentionStep' | 'checkpointWal' | 'fileStats'
>;

/** What the feed says about a watched book. */
export type BookStatus = 'reliable' | 'resyncing' | 'unavailable';

export interface RecordedTrade {
  ticker: string;
  tradeId: string;
  yesPrice: number;
  count: number;
  takerSide: 'yes' | 'no' | null;
  /**
   * Seconds, or null if Kalshi gave none. It is used only when it is a whole number inside the window `tradeSecond` allows; then
   * the second worked out from `tsMs` is, and then the second of receipt.
   */
  ts: number | null;
  /** Kalshi's own time in milliseconds (`ts_ms`), or null if it gave none. Stored beside `ts`, which stays whole seconds. */
  tsMs: number | null;
}

export interface RecorderOptions {
  store: RecorderStore;
  /** Milliseconds. Injectable for tests. */
  now?: () => number;
  /** The whole book of a market (all levels), or undefined if it has none. */
  book: (ticker: string) => { bids: BookLevel[]; asks: BookLevel[] } | undefined;
  /** Cheap: called for every book change. */
  bookStatus: (ticker: string) => BookStatus | undefined;
  /**
   * A line for the log. Fixed phrases and counts only. It may throw (the recorder catches that) but it must not return a rejecting
   * promise: an async `log` that rejects would escape the guard, as nothing here awaits it.
   */
  log?: (line: string) => void;
  /** A market began or stopped being recorded (a span opened or closed): its pages show whether it is. */
  onChange?: (ticker: string) => void;
  /** How often buffered rows are written. Default 1 s. */
  flushMs?: number;
  /** The most rows written in one call, and the size that triggers a write at once. Default 500. */
  maxBatch?: number;
  /** Book snapshots per market. Default 60 s. */
  snapshotEveryMs?: number;
  /** How often open spans are marked alive (so a crash can close them at the right time). Default 30 s. */
  touchEveryMs?: number;
  /** How often the recorder looks at its clock. Default 5 s. */
  tickMs?: number;
  /** A gap between two looks longer than this means the computer slept (or the process stalled). Default 20 s. */
  sleepGapMs?: number;
  /** Trades held while the store is unavailable; beyond this the oldest are dropped. Default 20 000. */
  maxBufferedTrades?: number;
  /** The same for book snapshots. Default 500. */
  maxBufferedSnapshots?: number;
  /** What the clean-up keeps: by default the rolling hour of decisions 18 and 21 (`DEFAULT_RETENTION`). Tests give others. */
  retention?: RetentionPolicy;
  /**
   * A trades span begins when the feed says Kalshi has CONFIRMED the market's trade subscription (`onTradesConfirmed`) or a trade has
   * arrived, not when the market is wanted or the socket opens: what happens before is a gap, and a span there would claim it was
   * recorded. Default true; false only for tests where a span begins when the market is wanted.
   */
  confirmTrades?: boolean;
  /** The first clean-up, and then how often. Defaults 60 s and 60 s: the hour kept is a rolling one (decision 18). */
  retentionFirstDelayMs?: number;
  retentionEveryMs?: number;
  /** How often at most the clean-up says what it deleted (the counts since its last line), and folds the log into the file. Default 1 h. */
  retentionLineEveryMs?: number;
}

export interface RecorderStats {
  tradesStored: number;
  tradesBuffered: number;
  snapshotsStored: number;
  spansOpened: number;
  spansOpen: number;
  /** Trades or snapshots thrown away because the store stayed unavailable and the buffer was full. */
  dropped: number;
  /** Writes that failed (and were retried). */
  writeFailures: number;
  danglingClosed: number;
}

interface Tracked {
  ticker: string;
  kind: SpanKind;
  /** When it opened (seconds). */
  startSec: number;
  /** Known once the open call has been answered: until then nothing says this span was recorded. */
  id: number | undefined;
  /** The "still alive" mark waiting to be written, if any (a newer one replaces it, so a long outage does not pile them up). */
  touchOp?: { t: 'touch'; tracked: Tracked; ts: number };
}
type SpanOp =
  | { t: 'open'; tracked: Tracked; ts: number }
  | { t: 'close'; tracked: Tracked; ts: number; reason: SpanEndReason }
  | { t: 'touch'; tracked: Tracked; ts: number };


const key = (kind: SpanKind, ticker: string): string => `${kind}|${ticker}`;

/** The smallest of the sorted seconds that is at or after `from` (a binary search), or undefined if there is none. */
function firstAtOrAfter(sorted: readonly number[], from: number): number | undefined {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < from) lo = mid + 1;
    else hi = mid;
  }
  return sorted[lo];
}

export class Recorder {
  private readonly o: RecorderOptions;
  private readonly now: () => number;
  private readonly wantTrades = new Set<string>();
  private readonly wantBook = new Set<string>();
  /** Spans that are open (an open call queued or answered, no close queued). */
  private readonly spans = new Map<string, Tracked>();
  private readonly lastSnapshot = new Map<string, number>();
  /** The time of the newest trade seen for each market (seconds): where a span ends if trades were missed after it. */
  private readonly lastTradeTs = new Map<string, number>();
  /** Markets whose trades Kalshi refused in this session: no span is opened for them until the next session. */
  private readonly refused = new Set<string>();
  /** The markets whose trade subscription Kalshi has confirmed in this session (or that have delivered a trade). */
  private readonly confirmed = new Set<string>();
  /** The oldest snapshot dropped for each market while storage was down: where its book span must end once storage is back. */
  private readonly droppedSnapshots = new Map<string, number>();
  /** After a failed write, the earliest time of the next try (ms), whatever asks for a write meanwhile. */
  private backoffUntil = 0;
  /** The last write failed: nothing is known to be recorded. */
  private failing = false;
  private spanOps: SpanOp[] = [];
  private trades: TradeRow[] = [];
  private snapshots: BookSnapshotRow[] = [];
  /** The rows of the trade write in flight: an overflow must not count them as dropped, they are being written. */
  private inflight = new Set<TradeRow>();
  /** The snapshots of the write in flight (they are never dropped to make room, for the same reason). */
  private inflightSnapshots = new Set<BookSnapshotRow>();
  private feedLive = false;
  private started = false;
  private startSec = 0;
  /** A quit has begun: the spans are closed (shutdown) and nothing the feed says afterwards counts. */
  private stopping = false;
  private stopped = false;
  /** The spans the last run left open have been closed (nothing is written before that). */
  private cleaned = false;
  /** The write in progress, if any (one at a time). */
  private current: Promise<boolean> | undefined;
  private flushAgain = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the pending write is due (ms), so a request for an earlier one can move it up. */
  private flushDue = 0;
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private retentionTimer: ReturnType<typeof setTimeout> | undefined;
  private snapshotEveryMs: number;
  private readonly retention: RetentionPolicy;
  /** What the clean-up has deleted since its last line, and when that line was said (undefined: not yet). */
  private readonly deletedSinceLine = { trades: 0, snapshots: 0, thinned: 0, spans: 0 };
  private lastRetentionLineMs: number | undefined;
  /** The last clean-up failed, or was skipped for the clock: its line is said once, until a clean-up goes through again. */
  private retentionFailed = false;
  private retentionSkipped = false;
  private lastTick = 0;
  private lastTouch = 0;
  private lastFailureLog = 0;
  private readonly counters: RecorderStats = {
    tradesStored: 0, tradesBuffered: 0, snapshotsStored: 0, spansOpened: 0, spansOpen: 0, dropped: 0, writeFailures: 0, danglingClosed: 0,
  };

  constructor(options: RecorderOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
    this.snapshotEveryMs = options.snapshotEveryMs ?? 60_000;
    this.retention = options.retention ?? DEFAULT_RETENTION;
  }

  private get sec(): number {
    return Math.floor(this.now() / 1000);
  }

  /**
   * Whether a market is being recorded now: a span of either kind is open AND has been written (so storage has it), and the last
   * write did not fail. A span still waiting to be written, or a store that is down, is not "recording".
   */
  isRecording(ticker: string): boolean {
    if (this.failing) return false;
    return this.spans.get(key('trades', ticker))?.id !== undefined || this.spans.get(key('book', ticker))?.id !== undefined;
  }

  /** The markets being recorded now (the same test as `isRecording`), each once. */
  recordingTickers(): string[] {
    if (this.failing) return [];
    const seen = new Set<string>();
    for (const tracked of this.spans.values()) if (tracked.id !== undefined) seen.add(tracked.ticker);
    return [...seen];
  }

  stats(): RecorderStats {
    return { ...this.counters, tradesBuffered: this.trades.length, spansOpen: this.spans.size };
  }

  /** The setting the owner can change while improvedbroccoli runs: how often a book snapshot is taken. What the clean-up keeps is fixed (decisions 18 and 21). */
  configure(settings: { snapshotEveryMs?: number }): void {
    if (settings.snapshotEveryMs !== undefined) this.snapshotEveryMs = settings.snapshotEveryMs;
  }

  /** Starts the clock. Nothing is written until the spans the last run left open have been closed. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.startSec = this.sec; // retention judges the clock by data older than this
    this.lastTick = this.now();
    this.lastTouch = this.now();
    this.tickTimer = setInterval(() => this.guard(() => this.tick()), this.o.tickMs ?? 5000);
    this.tickTimer.unref?.();
    this.scheduleRetention(this.o.retentionFirstDelayMs ?? 60_000);
    this.scheduleFlush(0);
  }

  // ---- What the feed tells it ------------------------------------------------------------------------

  /**
   * A market starts or stops being wanted recorded (`trades`: its trades; `book`: its order book), after the feed's grace. A book
   * watched without recording (the event grid's) is delivered but never announced here.
   */
  onWatch(ticker: string, kind: SpanKind, on: boolean): void {
    this.guard(() => {
      if (this.stopping) return;
      const want = kind === 'trades' ? this.wantTrades : this.wantBook;
      if (on) {
        want.add(ticker);
        if (kind === 'trades') this.openTrades(ticker);
        else this.bookChanged(ticker);
      } else {
        want.delete(ticker);
        if (kind === 'trades') this.confirmed.delete(ticker);
        this.closeSpan(kind, ticker, 'unwatched');
        if (kind === 'book') {
          this.lastSnapshot.delete(ticker);
          // Nothing to delete from `droppedSnapshots`: the close above consumed the record (a span must not claim snapshots that were dropped).
        } else {
          this.lastTradeTs.delete(ticker);
          // `refused` stays: the feed keeps the refusal for the whole session, so a re-watch in the same session is not subscribed
          // either (it is cleared when the session ends).
        }
      }
    });
  }

  /**
   * The connection ended: every span ends, whatever the feed goes on to say about its books and trades. `lastAliveMs` is when
   * something last arrived on it: the span ends THERE, not now (after a sleep, or a network cut nobody noticed for half a minute,
   * the time since is a hole, not recording).
   */
  onSessionEnd(lastAliveMs?: number): void {
    this.guard(() => {
      if (this.stopping) return;
      this.feedLive = false;
      this.refused.clear(); // a refusal lasts for the session
      this.confirmed.clear(); // and so does a confirmation
      const at = lastAliveMs === undefined ? undefined : Math.min(Math.floor(lastAliveMs / 1000), this.sec);
      this.closeAll('disconnect', at);
    });
  }

  /** Kalshi will not deliver this market's trades in this session: its trades span ends, and none is opened until the next session. */
  onRefusedTrades(ticker: string): void {
    this.guard(() => {
      if (this.stopping) return;
      this.refused.add(ticker);
      this.confirmed.delete(ticker);
      this.closeSpan('trades', ticker, 'refused');
    });
  }

  /** Kalshi confirmed the market's trade subscription: its trades are delivered from here, so its span begins now. */
  onTradesConfirmed(ticker: string): void {
    this.guard(() => {
      if (this.stopping || !this.wantTrades.has(ticker)) return;
      this.confirmed.add(ticker);
      this.openTrades(ticker);
    });
  }

  /** The feed's state changed. A span is only open while it is live. */
  onFeedState(state: FeedState): void {
    this.guard(() => {
      if (this.stopping) return;
      const live = state === 'live';
      if (live === this.feedLive) return;
      this.feedLive = live;
      if (!live) {
        this.confirmed.clear();
        this.closeAll('disconnect');
        return;
      }
      for (const t of this.wantTrades) this.openTrades(t);
      for (const t of this.wantBook) this.bookChanged(t);
    });
  }

  /** A trade for a watched market. */
  onTrade(trade: RecordedTrade): void {
    this.guard(() => {
      if (this.stopping || !this.wantTrades.has(trade.ticker)) return;
      this.confirmed.add(trade.ticker); // a trade means the market is being delivered
      this.openTrades(trade.ticker);
      const ts = this.tradeSecond(trade);
      // Never past the second the trade arrived, however far ahead its own time claims to be: a span ends here (onMissedTrades),
      // and a span must not claim a time that has not happened yet.
      this.lastTradeTs.set(trade.ticker, Math.max(this.lastTradeTs.get(trade.ticker) ?? 0, Math.min(ts, this.sec)));
      this.trades.push({
        ticker: trade.ticker,
        tradeId: trade.tradeId,
        ts,
        // The milliseconds are stored only when they are a whole number that agrees with the second chosen above; otherwise "none":
        // the store refuses a bad one, one bad row must not hold up a whole batch, and a stored time must not contradict `ts`.
        tsMs: trade.tsMs !== null && Number.isSafeInteger(trade.tsMs) && Math.floor(trade.tsMs / 1000) === ts ? trade.tsMs : null,
        yesPrice: trade.yesPrice,
        count: trade.count,
        takerSide: trade.takerSide,
      });
      if (this.trades.length > (this.o.maxBufferedTrades ?? 20_000)) this.overflow();
      else if (this.trades.length >= (this.o.maxBatch ?? 500)) this.scheduleFlush(0);
      else this.scheduleFlush();
    });
  }

  /**
   * The second a trade is stored under. One wild time must not hold up a write batch (the store refuses what is not
   * a whole number) or stretch a span to the far future or the distant past (`ts` ends spans and sets what the clean-up deletes), so
   * Kalshi's `ts` is used only when it is a whole number within 5 minutes ahead of the second of receipt or 30 days behind it; a
   * trade is delivered live, so the real gap is seconds, and the windows leave room for a clock that is off. When Kalshi gave no
   * `ts` but did give `ts_ms`, the second comes from the milliseconds, under the same check. Otherwise it is the second of receipt.
   */
  private tradeSecond(trade: RecordedTrade): number {
    const now = this.sec;
    const plausible = (s: unknown): s is number =>
      typeof s === 'number' && Number.isSafeInteger(s) && s >= now - TRADE_PAST_WINDOW_S && s <= now + TRADE_FUTURE_WINDOW_S;
    if (plausible(trade.ts)) return trade.ts;
    if (trade.ts === null && typeof trade.tsMs === 'number' && Number.isSafeInteger(trade.tsMs)) {
      const fromMs = Math.floor(trade.tsMs / 1000);
      if (plausible(fromMs)) return fromMs;
    }
    return now;
  }

  /**
   * Trades may have been missed (a gap in the trade sequence): each span ends at the newest trade seen before the gap and a new one
   * begins now, so the hole between them is visible, not inside a span.
   */
  onMissedTrades(): void {
    this.guard(() => {
      if (this.stopping) return;
      for (const t of [...this.wantTrades]) {
        const tracked = this.spans.get(key('trades', t));
        if (!tracked) continue;
        this.closeSpan('trades', t, 'resync', Math.max(tracked.startSec, this.lastTradeTs.get(t) ?? 0));
        this.openTrades(t);
      }
    });
  }

  /** A watched book changed: see whether it has gone out of sync, or come back. Called for every delta, so it is cheap. */
  bookChanged(ticker: string): void {
    this.guard(() => {
      if (this.stopping || !this.wantBook.has(ticker)) return;
      const status = this.o.bookStatus(ticker);
      const open = this.spans.has(key('book', ticker));
      if (status === 'reliable' && this.feedLive) {
        if (!open) {
          this.openSpan('book', ticker, this.sec);
          this.takeSnapshot(ticker); // one at each (re)sync
        }
      } else if (open) {
        this.closeSpan('book', ticker, status === 'unavailable' ? 'refused' : 'resync');
      }
    });
  }

  // ---- Spans -------------------------------------------------------------------------------------------

  private openTrades(ticker: string): void {
    if (!this.feedLive || !this.wantTrades.has(ticker) || this.refused.has(ticker) || this.spans.has(key('trades', ticker))) return;
    if (this.o.confirmTrades !== false && !this.confirmed.has(ticker)) return; // not yet delivered: what comes before is a gap
    this.openSpan('trades', ticker, this.sec);
  }

  private openSpan(kind: SpanKind, ticker: string, ts: number): void {
    const tracked: Tracked = { ticker, kind, startSec: ts, id: undefined };
    this.spans.set(key(kind, ticker), tracked);
    this.spanOps.push({ t: 'open', tracked, ts });
    this.counters.spansOpened += 1;
    this.changed(ticker);
    this.scheduleFlush();
  }

  private closeSpan(kind: SpanKind, ticker: string, reason: SpanEndReason, atSec?: number): void {
    const tracked = this.spans.get(key(kind, ticker));
    if (!tracked) return;
    this.spans.delete(key(kind, ticker));
    let ts = atSec ?? this.sec;
    let why = reason;
    if (kind === 'book') {
      // Snapshots dropped while storage was down: whatever ends this span (an unwatch, a disconnect, a resync) it ends where the first
      // was lost, not later, and the record is used up (a span opened afterwards is not the one that lost them).
      const lost = this.droppedSnapshots.get(ticker);
      if (lost !== undefined) {
        this.droppedSnapshots.delete(ticker);
        const at = Math.max(tracked.startSec, lost);
        if (at <= ts) {
          ts = at;
          why = 'storage';
        }
      }
    }
    this.spanOps.push({ t: 'close', tracked, ts, reason: why });
    this.changed(ticker);
    this.scheduleFlush();
  }

  private changed(ticker: string): void {
    try {
      this.o.onChange?.(ticker);
    } catch {
      this.counters.writeFailures += 1;
    }
  }

  private closeAll(reason: SpanEndReason, atSec?: number): void {
    for (const tracked of [...this.spans.values()]) this.closeSpan(tracked.kind, tracked.ticker, reason, atSec);
  }

  private takeSnapshot(ticker: string): void {
    const book = this.o.book(ticker);
    if (!book) return;
    // Copied: whatever the feed hands over may be changed afterwards, and the snapshot is written a moment later.
    const copy = (levels: readonly BookLevel[]): BookLevel[] => levels.map((l) => ({ price: l.price, qty: l.qty }));
    this.snapshots.push({ ticker, ts: this.sec, bids: copy(book.bids), asks: copy(book.asks) });
    this.lastSnapshot.set(ticker, this.now());
    // The limit is on the snapshots waiting, not on the ones in flight (those are on their way out, and are never dropped).
    if (this.snapshots.length - this.inflightSnapshots.size > (this.o.maxBufferedSnapshots ?? 500)) {
      // The oldest one NOT being written (one in flight may well be stored, so it must not be counted as lost).
      const at = this.snapshots.findIndex((r) => !this.inflightSnapshots.has(r));
      if (at >= 0) {
        const [dropped] = this.snapshots.splice(at, 1);
        this.counters.dropped += 1;
        // A span already closed whose close is still waiting to be written must not claim it either.
        this.clipQueuedCloses('book', new Map([[dropped!.ticker, [dropped!.ts]]]));
        // The span open now ends there once storage is back (or sooner, when something closes it: see closeSpan).
        const open = this.spans.get(key('book', dropped!.ticker));
        if (open && dropped!.ts >= open.startSec && !this.droppedSnapshots.has(dropped!.ticker)) this.droppedSnapshots.set(dropped!.ticker, dropped!.ts);
      }
    }
    this.scheduleFlush();
  }

  /**
   * A span that is already closed, with its close still waiting to be written (the store is down), must not claim a row that was
   * dropped: its end is brought back to the first dropped second inside it. `lost` holds, for each market, the seconds of the rows
   * dropped, sorted. The end is exclusive, so a row at exactly the end second is not inside, and the reason changes only when the end moves.
   */
  private clipQueuedCloses(kind: SpanKind, lost: ReadonlyMap<string, readonly number[]>): void {
    for (const op of this.spanOps) {
      if (op.t !== 'close' || op.tracked.kind !== kind) continue;
      const seconds = lost.get(op.tracked.ticker);
      if (!seconds) continue;
      const first = firstAtOrAfter(seconds, op.tracked.startSec);
      if (first === undefined || first >= op.ts) continue;
      op.ts = first;
      op.reason = 'storage';
    }
  }

  /** Once storage is back: the book span of a market that lost snapshots ends at the first one lost, and a new one begins. */
  private markDroppedSnapshots(): void {
    for (const [ticker, ts] of [...this.droppedSnapshots]) {
      this.droppedSnapshots.delete(ticker);
      const tracked = this.spans.get(key('book', ticker));
      if (!tracked) continue;
      this.closeSpan('book', ticker, 'storage', Math.max(tracked.startSec, ts));
      this.bookChanged(ticker);
    }
  }

  /**
   * The buffer is full because the store has been unavailable: the oldest trades go, and the hole is marked where it is: each
   * market's span ends at its first dropped trade and a new one begins at its oldest trade that was kept.
   */
  private overflow(): void {
    const excess = this.trades.length - Math.floor((this.o.maxBufferedTrades ?? 20_000) * 0.9);
    const dropped: TradeRow[] = [];
    this.trades = this.trades.filter((r) => {
      if (dropped.length >= excess || this.inflight.has(r)) return true;
      dropped.push(r);
      return false;
    });
    this.counters.dropped += dropped.length;
    const lost = new Map<string, number[]>(); // the seconds of the rows dropped, for each market, sorted
    for (const r of dropped) {
      const seconds = lost.get(r.ticker);
      if (seconds) seconds.push(r.ts);
      else lost.set(r.ticker, [r.ts]);
    }
    for (const seconds of lost.values()) seconds.sort((a, b) => a - b);
    const firstKept = new Map<string, number>();
    for (const r of this.trades) if (!firstKept.has(r.ticker)) firstKept.set(r.ticker, r.ts);
    this.clipQueuedCloses('trades', lost); // spans closed during the outage, their close not yet written
    for (const [t, seconds] of lost) {
      const tracked = this.spans.get(key('trades', t));
      if (!tracked) continue;
      // Only a row inside the open span puts a hole in it: rows from an earlier span, however old, do not (the book path says the same).
      const first = firstAtOrAfter(seconds, tracked.startSec);
      if (first === undefined) continue;
      this.closeSpan('trades', t, 'storage', first);
      if (this.feedLive && this.wantTrades.has(t) && !this.refused.has(t)) this.openSpan('trades', t, Math.max(first, firstKept.get(t) ?? this.sec));
    }
  }

  // ---- The clock -----------------------------------------------------------------------------------------

  private tick(): void {
    if (this.stopping) return;
    const nowMs = this.now();
    if (nowMs - this.lastTick > (this.o.sleepGapMs ?? 20_000)) {
      // The clock jumped: the computer slept (or the process stalled). Recording stopped when it was last seen working.
      this.closeAll('sleep', Math.floor(this.lastTick / 1000));
      for (const t of this.wantTrades) this.openTrades(t);
      for (const t of this.wantBook) this.bookChanged(t);
    }
    this.lastTick = nowMs;
    for (const t of this.wantBook) {
      if (!this.spans.has(key('book', t))) {
        this.bookChanged(t); // a book that came back without the feed saying so (a span ended because storage lost snapshots)
        continue;
      }
      if (nowMs - (this.lastSnapshot.get(t) ?? 0) >= this.snapshotEveryMs) {
        if (this.o.bookStatus(t) === 'reliable') this.takeSnapshot(t);
        else this.bookChanged(t);
      }
    }
    if (nowMs - this.lastTouch >= (this.o.touchEveryMs ?? 30_000)) {
      this.lastTouch = nowMs;
      for (const tracked of this.spans.values()) this.queueTouch(tracked);
      this.scheduleFlush();
    }
  }

  private queueTouch(tracked: Tracked): void {
    if (tracked.touchOp) {
      tracked.touchOp.ts = this.sec; // the mark still waiting is brought up to date, not followed by another
      return;
    }
    const op = { t: 'touch' as const, tracked, ts: this.sec };
    tracked.touchOp = op;
    this.spanOps.push(op);
  }

  // ---- Writing -------------------------------------------------------------------------------------------

  private scheduleFlush(delayMs?: number): void {
    if (this.stopped) return;
    const delay = delayMs ?? this.o.flushMs ?? 1000;
    // After a failure nothing is written before the backoff has passed, however many trades arrive meanwhile.
    const due = Math.max(this.now() + delay, this.backoffUntil);
    if (this.flushTimer) {
      if (due >= this.flushDue) return; // already coming sooner
      clearTimeout(this.flushTimer); // a full batch should not wait for the interval
    }
    this.flushDue = due;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      // A timer that was already pending when a write failed is not moved by the backoff, so it checks the backoff itself.
      if (!this.stopped && this.now() < this.backoffUntil) {
        this.scheduleFlush(0);
        return;
      }
      void this.flush();
    }, Math.max(0, due - this.now()));
    this.flushTimer.unref?.();
  }

  private setFailing(failing: boolean): void {
    if (this.failing === failing) return;
    this.failing = failing;
    for (const tracked of this.spans.values()) this.changed(tracked.ticker); // whether it is "recording" just changed
  }

  private pending(): boolean {
    return this.spanOps.length > 0 || this.trades.length > 0 || this.snapshots.length > 0;
  }

  /** Writes everything buffered. One at a time (a call during a write asks for another round and shares its result). */
  private flush(): Promise<boolean> {
    if (this.current) {
      this.flushAgain = true;
      return this.current;
    }
    this.current = this.runFlush().finally(() => {
      this.current = undefined;
    });
    return this.current;
  }

  /** A failure leaves what is left for the next try. */
  private async runFlush(): Promise<boolean> {
    let ok = true;
    try {
      do {
        this.flushAgain = false;
        ok = await this.flushOnce();
      } while (ok && (this.flushAgain || this.pending()));
    } catch {
      ok = false;
    }
    if (!ok) {
      this.counters.writeFailures += 1;
      const t = this.now();
      if (t - this.lastFailureLog > 10_000) {
        this.lastFailureLog = t;
        this.log(`recorder: a storage write failed (${this.counters.writeFailures} so far); it will be retried`);
      }
      const wait = Math.max(2000, (this.o.flushMs ?? 1000) * 2);
      this.backoffUntil = t + wait;
      this.setFailing(true);
      if (!this.stopped) this.scheduleFlush(wait);
    } else {
      this.backoffUntil = 0;
      this.setFailing(false);
      this.guard(() => this.markDroppedSnapshots());
    }
    return ok;
  }

  private async flushOnce(): Promise<boolean> {
    const store = this.o.store;
    if (!this.cleaned) {
      // The spans a crashed run left open are closed first, so they cannot be mistaken for ours.
      const closed = await store.closeDanglingSpans();
      this.counters.danglingClosed += closed;
      this.cleaned = true;
      if (closed > 0) this.log(`recorder: ${closed} span(s) left open by the last run were closed (it did not end with a clean quit)`);
    }
    // Trades and snapshots first: a span's "alive" mark or its end must never vouch for data that is not stored yet (a kill between
    // the two writes then leaves a span that claims LESS than was stored, not more). Rows are removed by identity afterwards:
    // while a call is in flight the buffer can lose its oldest rows (an overflow), and a count taken before would remove the wrong ones.
    const maxBatch = this.o.maxBatch ?? 500;
    while (this.trades.length > 0) {
      const batch = this.trades.slice(0, maxBatch);
      this.inflight = new Set(batch);
      try {
        const added = await store.putTrades(batch);
        this.trades = this.trades.filter((r) => !this.inflight.has(r));
        this.counters.tradesStored += added;
      } finally {
        this.inflight = new Set();
      }
    }
    if (this.snapshots.length > 0) {
      const batch = this.snapshots.slice();
      this.inflightSnapshots = new Set(batch);
      try {
        await store.putBookSnapshots(batch);
        this.snapshots = this.snapshots.filter((r) => !this.inflightSnapshots.has(r));
        this.counters.snapshotsStored += batch.length;
      } finally {
        this.inflightSnapshots = new Set();
      }
    }
    // Span changes in the order they happened, grouped into runs of the same kind.
    while (this.spanOps.length > 0) {
      const first = this.spanOps[0]!;
      let n = 1;
      while (n < this.spanOps.length && this.spanOps[n]!.t === first.t && n < 2000) n += 1;
      const run = this.spanOps.slice(0, n);
      if (first.t === 'open') {
        const ids = await store.openSpans(run.map((op) => ({ ticker: op.tracked.ticker, kind: op.tracked.kind, ts: op.ts }) satisfies SpanOpen));
        run.forEach((op, i) => {
          op.tracked.id = ids[i];
          if (this.spans.get(key(op.tracked.kind, op.tracked.ticker)) === op.tracked) this.changed(op.tracked.ticker); // now it is recorded
        });
      } else if (first.t === 'close') {
        const closes = run.filter((op) => op.tracked.id !== undefined).map((op) => ({ id: op.tracked.id!, ts: op.ts, reason: (op as Extract<SpanOp, { t: 'close' }>).reason }) satisfies SpanClose);
        if (closes.length > 0) await store.closeSpans(closes);
      } else {
        const byTs = new Map<number, number[]>();
        for (const op of run) if (op.tracked.id !== undefined) byTs.set(op.ts, [...(byTs.get(op.ts) ?? []), op.tracked.id]);
        for (const [ts, ids] of byTs) await store.touchSpans(ids, ts);
        for (const op of run) op.tracked.touchOp = undefined;
      }
      this.spanOps.splice(0, n);
    }
    return true;
  }

  // ---- Retention --------------------------------------------------------------------------------------------

  private scheduleRetention(delayMs: number): void {
    if (this.stopped) return;
    this.retentionTimer = setTimeout(() => {
      void this.runRetention().finally(() => this.scheduleRetention(this.o.retentionEveryMs ?? 60_000));
    }, delayMs);
    this.retentionTimer.unref?.();
  }

  /**
   * The clean-up, every minute: bounded steps, with pauses between them so the recorder's own writes are never held up for long. What it
   * deleted is said at most once an hour (the counts since the last line), with the log folded into the file then; a failure, and a skip for
   * the clock, are said once until a clean-up goes through again.
   */
  async runRetention(): Promise<void> {
    const total = this.deletedSinceLine;
    try {
      let skipped = false;
      for (let i = 0; i < 5000 && !this.stopped; i++) {
        // Under the clock guard the store keeps what was stored before this start and still cleans up this run's own rows.
        const r = await this.o.store.runRetentionStep(this.sec, this.retention, 5000, this.startSec);
        if (r.skipped === 'clock') skipped = true;
        total.trades += r.tradesDeleted;
        total.snapshots += r.snapshotsDeleted;
        total.thinned += r.snapshotsThinned;
        total.spans += r.spansDeleted;
        if (!r.more) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (skipped && !this.retentionSkipped) this.log('recorder: clean-up keeps what was stored before this start: none of it is newer than 30 days before the clock');
      this.retentionSkipped = skipped;
      this.retentionFailed = false;
      const at = this.now();
      const every = this.o.retentionLineEveryMs ?? 3_600_000;
      // A clock set back since the last line makes the next one due at once, so the line and the log's folding-in don't stop for as long.
      if (this.lastRetentionLineMs !== undefined && at >= this.lastRetentionLineMs && at - this.lastRetentionLineMs < every) return;
      this.lastRetentionLineMs = at;
      const cp = await this.o.store.checkpointWal();
      const file = await this.o.store.fileStats();
      this.log(
        `recorder: clean-up deleted ${total.trades} trades, ${total.snapshots} old and ${total.thinned} thinned snapshots, ${total.spans} spans; ` +
          `file ${(file.bytes / 1e6).toFixed(1)} MB (${(file.freeBytes / 1e6).toFixed(1)} MB free)${cp.complete ? '' : ', the log could not be folded in yet'}`,
      );
      total.trades = 0;
      total.snapshots = 0;
      total.thinned = 0;
      total.spans = 0;
    } catch {
      // A quit that cut it short is not a failure.
      if (!this.stopping && !this.retentionFailed) this.log('recorder: the clean-up failed and will run again later');
      if (!this.stopping) this.retentionFailed = true;
    }
  }

  // ---- Stopping --------------------------------------------------------------------------------------------

  /**
   * A quit has begun: every span ends now with the reason `shutdown`, and what the feed says as it is stopped (it will drop its
   * connection) is ignored. Call it BEFORE stopping the feed, or the spans would end as a disconnect. Safe to call twice.
   */
  beginShutdown(): void {
    if (this.stopping) return;
    this.guard(() => this.closeAll('shutdown'));
    this.stopping = true;
  }

  /** Closes every span (reason `shutdown`), writes what is buffered, and stops. Gives up after `timeoutMs`. */
  async stop(timeoutMs = 1500): Promise<void> {
    if (this.stopped) return;
    this.beginShutdown();
    this.stopped = true;
    clearInterval(this.tickTimer);
    clearTimeout(this.retentionTimer);
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)));
    try {
      await Promise.race([this.flush().then(() => undefined), gaveUp]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Every line for the log goes through here: a `log` option that throws must not bring the core down. */
  private log(line: string): void {
    try {
      this.o.log?.(line);
    } catch {
      // nothing: the log is the one place a failure cannot be reported
    }
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch {
      this.counters.writeFailures += 1; // a callback must never bring the core down
    }
  }
}
