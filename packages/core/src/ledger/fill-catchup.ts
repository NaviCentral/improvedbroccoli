/**
 * Reads Kalshi's fills again over REST into the ledger (step 10a; KaDesk's decision 48, docs/ledger.md), so a fill the private feed missed is
 * still in the tax record. The fill channel carries no sequence numbers: a fill can go missing with no signal at all, and only a
 * regular read catches that.
 *
 * **When it reads** (the same moments as the order check, KaDesk's decision 48 point 2): `firstDelayMs` after `start`, after every `recheck`
 * (a stream start of the fill channel or a missed fill message; rounds asked that way start at least `FILL_MIN_ROUND_GAP_MS` apart, and
 * one asked while a round runs makes one more round after it), after a round that failed or found the ledger not ready, and `everyMs`
 * after a round that succeeded (the hourly backstop). A round that failed waits `FILL_BACKOFF_MS` (60 s, 2 min, 5 min, then 15 min
 * for every further one in a row; `retryMs` replaces the first), and a `recheck` while that wait runs starts no round before it is
 * over; a success resets it. A round that found the ledger not ready tries again after `retryMs`. When the next round is due is
 * judged on a monotonic clock, so a clock change or a sleep can't swap rounds.
 *
 * **What a round reads** (KaDesk's decision 48 point 3):
 *  1. From the mark (the start of the last round that succeeded) less `marginMs`. The first round of a run takes the mark the ledger
 *     stored (in Kalshi's time, see below); with none stored, it starts from the local midnight of the day of the earliest time the
 *     ledger holds (or of now, when it holds nothing; never later than now), less `marginMs`. Never from before the records' start
 *     (2026-01-01 00:00 US Eastern; decisions 7 and 25, records-start.ts): `min_ts` is at least one second before it. After a records
 *     backfill and before a mark is stored, the earliest time held can be early in 2026, and its local midnight in 2025.
 *  2. Every page of `GET /portfolio/fills` from there (`min_ts` in Unix seconds, every subaccount, 1000 a page) until the cursor is
 *     empty. A failed page, a cursor that comes again, or more pages than `maxPages` fails the round.
 *  3. Then Kalshi's cutoff for fills (`GET /historical/cutoff`, `trades_created_ts`): a read without it fails the round; when the start
 *     is before it, every page of `GET /historical/fills` the same way. The live list comes first and the cutoff after it, so a fill that
 *     moves to the historical tier meanwhile is still read.
 *  4. Each fill goes to the ledger as source `rest`, with the fill's own JSON, unless this round has read the same `tradeId` with the
 *     same JSON already (across both lists), or it is timed before the records' start (not recorded, counted or handed over, and not a
 *     failure; a fill without a usable time is unreadable, as in point 5); a copy with different JSON goes too, and the ledger counts the
 *     disagreement. The ledger keeps
 *     the first copy of a fill (KaDesk's decision 48 point 4); this module never rewrites one.
 *  5. A page with an item that could not be read (`skipped`) still has its readable fills recorded, and the round counts as failed: the
 *     next round reads it all again, and the mark stays where it was.
 *
 * **The mark and its clock.** A round's start is Kalshi's time (`kalshiNow`, the PC's clock plus the measured offset) when that is
 * known, else the PC's clock; the round notes which, and the monotonic time. The next round of the run reads from the smaller of the
 * mark and its own start less the monotonic time passed since the mark, so a clock that stepped forward since can't move the start past
 * what was read (a step back only reads more). The mark of a round is likewise the smaller of its start and the last mark moved on by the
 * monotonic time. After a round that succeeded with a start in Kalshi's time, the mark is stored in the ledger, but only once the ledger's
 * queue of fills is empty (waiting up to `FILL_DRAIN_WAIT_MS`; not drained in time, it is not stored that round): a stored mark never
 * runs ahead of what was written. A stored mark is never moved back by this module, and one that can't be stored is a line, not a failed
 * round (the in-run mark is kept). A start from the PC's clock is never stored. Min_ts's unit and edge are unverified in Kalshi's docs:
 * the 10-minute overlap and the dedupe make the read safe whatever they turn out to be.
 *
 * **The start-up hand-over** (Kenning's decision 62). `onFirstRound`, when given, is called once per run, right after the first round of the run that
 * succeeded (a round that failed doesn't call it; the next one that succeeds does), with every fill that round handed to the ledger, in
 * the order handed (the live list, then the historical one; a copy skipped as already read with the same JSON isn't repeated). It is
 * never called for a later round and never after `stop`; a throw from it is caught and is one fixed line (rate-limited like the others).
 * `beforeFirstRound`, when given, is awaited once per run too, but earlier: in the first round of the run that finds the ledger ready,
 * after that check and before the round reads or records anything, so what the ledger holds then is what it held before this run's
 * first catch-up (the start-up check's snapshot of its trade IDs). It is called once whether or not that round then succeeds (a later
 * round never calls it again, even after a failed first one), never while the ledger isn't ready, and never after `stop` (a `stop` while
 * it is awaited ends the round as a stopped one); a throw or rejection is caught, is one fixed line (rate-limited like the others), and
 * the round goes on.
 *
 * Nothing here throws (a clock that throws fails the round, and `recheck` never throws), and nothing is recorded, stored or scheduled
 * after `stop`. Lines are fixed phrases (never an ID, a ticker, a price or a Kalshi message); the only number is the count of fills
 * read. Each of the lines comes at most once every 10 minutes.
 */
import type { PrivateFill } from '../live/private-messages';
import type { FillReader, FillsQuery, FillsRead, RestFill } from '../kalshi/orders';
import { pcLocalMidnight } from './order-reconciler';
import { RECORDS_START_MIN_TS, RECORDS_START_MS } from './records-start';
import type { LedgerFillInput } from './types';

export const FILL_FIRST_DELAY_MS = 30_000;
export const FILL_RETRY_MS = 60_000;
export const FILL_EVERY_MS = 3_600_000;
export const FILL_MARGIN_MS = 600_000;
export const FILL_MIN_ROUND_GAP_MS = 2_000;
export const FILL_PAGE_LIMIT = 1000;
export const FILL_MAX_PAGES = 200;
/** The wait after the 1st, 2nd, 3rd and 4th-or-later failed round in a row (`retryMs`, when given, replaces the first). */
export const FILL_BACKOFF_MS: readonly number[] = [60_000, 120_000, 300_000, 900_000];
/** How long a round that succeeded waits for the ledger's queue of fills to empty before the mark is stored. */
export const FILL_DRAIN_WAIT_MS = 60_000;
export const FILL_DRAIN_POLL_MS = 1_000;
const LINE_EVERY_MS = 600_000;

const NOT_CHECKED = "ledger: Kalshi's fills could not be checked yet; trying again";
const UNREADABLE = 'ledger: a fill read from Kalshi could not be read; trying again';
const MARK_NOT_STORED = "ledger: the fill check's mark could not be stored; it is kept for this run";
const FIRST_ROUND_NOT_GIVEN = 'ledger: the start-up check could not be given the fills';
const SNAPSHOT_NOT_TAKEN = "ledger: the start-up check's snapshot could not be taken";

export interface FillCatchUpOptions {
  ledger: {
    isReady(): boolean;
    record(input: LedgerFillInput): void;
    earliestHeldMs(): Promise<number | undefined>;
    /** The fills queued and not yet written. */
    pending(): number;
    /** The mark stored by an earlier run (Unix ms in Kalshi's time), if any. */
    fillMarkMs(): Promise<number | undefined>;
    setFillMarkMs(ms: number): Promise<void>;
  };
  fills: FillReader;
  log: (line: string) => void;
  /** The PC's wall clock (default `Date.now`): used for a round's start only when `kalshiNow` gives undefined, and for `receivedAtMs` and the line limits. */
  now?: () => number;
  /** Kalshi's time now (the PC's clock plus the measured offset, step 9c-i), or undefined before the offset is measured. */
  kalshiNow?: () => number | undefined;
  /** A clock that never steps back, for when the next round is due (default `performance.now()`). */
  monotonicNow?: () => number;
  /** The local midnight that starts an instant's day (the PC's time zone by default). */
  localMidnight?: (ms: number) => number;
  firstDelayMs?: number;
  /** The wait after the first failed round in a row, and after a round that found the ledger not ready (default 60 s). */
  retryMs?: number;
  everyMs?: number;
  marginMs?: number;
  /** Pages per list (default 200, each of up to 1,000 fills). */
  maxPages?: number;
  /**
   * Called once per run, right after the first round of the run that succeeded, with every fill that round handed to the ledger, in the
   * order handed (live list, then historical; a fill skipped as already read with the same JSON isn't repeated). Not called for a failed
   * round (the next one that succeeds calls it), for a later round, or after `stop`. A throw is caught and logged as one fixed line.
   */
  onFirstRound?: (fills: readonly PrivateFill[]) => void;
  /**
   * Awaited at most once per run: in the first round that finds the ledger ready, after that check and before the round reads or records
   * anything (so nothing this round records is in the ledger yet). Called whether or not that round then succeeds, and never again in a
   * later round; not called after `stop` (a `stop` while it is awaited ends the round as a stopped one). A throw or rejection is caught
   * and logged as one fixed line, and the round goes on.
   */
  beforeFirstRound?: () => Promise<void>;
}

export interface FillCatchUpStats {
  /** Rounds that got past the ledger's readiness check (finished or stopped). */
  rounds: number;
  failed: number;
  /** Fills handed to the ledger, over all rounds (a fill read again in a later round counts again). */
  read: number;
  /** The start (Unix ms, Kalshi's time when known, else the PC's) of the last round that succeeded, as kept for the next round. */
  lastOkMs: number | undefined;
}

type Result = 'ok' | 'failed' | 'unreadable' | 'waiting' | 'stopped';

/** When a round started: its time, which clock gave it, and the monotonic time. */
interface Start {
  at: number;
  kalshi: boolean;
  mono: number;
}

/** What one round has gathered so far. */
interface Gathered {
  /** The raw JSON of each copy of a trade ID this round has recorded. */
  seen: Map<string, Set<string>>;
  read: number;
  /** An item or page could not be read. */
  unreadable: boolean;
  /** The ledger's `record` threw. */
  recordFailed: boolean;
  /** The fills handed to the ledger, in order; kept only while `onFirstRound` is still to be called. */
  handed: PrivateFill[];
}

export class FillCatchUp {
  private readonly o: FillCatchUpOptions;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly localMidnight: (ms: number) => number;
  private readonly firstDelayMs: number;
  private readonly retryMs: number;
  private readonly backoffMs: number[];
  private readonly everyMs: number;
  private readonly marginMs: number;
  private readonly maxPages: number;
  private stopped = false;
  /** The start of the last round that succeeded, with the monotonic time of that start. */
  private mark: number | undefined;
  private markMono: number | undefined;
  /** The mark the ledger holds (read at the first round, then what this run stored). */
  private stored: number | undefined;
  private storedLoaded = false;
  /** `onFirstRound` has been called (or there is none). */
  private firstGiven = false;
  /** `beforeFirstRound` has been called (or there is none). */
  private beforeGiven = false;
  private rounds = 0;
  private failed = 0;
  private read = 0;
  /** Failed rounds in a row, and the monotonic time before which a recheck starts no round. */
  private failStreak = 0;
  private backoffUntil: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerDueAt: number | undefined;
  /** A round asked for within `FILL_MIN_ROUND_GAP_MS` of the last one's start waits on this. */
  private soon: ReturnType<typeof setTimeout> | undefined;
  /** The wait for the ledger's queue to empty. */
  private sleepTimer: ReturnType<typeof setTimeout> | undefined;
  private sleepDone: (() => void) | undefined;
  private lastRoundAt: number | undefined;
  private inFlight: Promise<void> | undefined;
  /** A round was asked for while one was in flight: another runs after it. */
  private rerun = false;
  private lastLineAt = new Map<string, number>();

  constructor(o: FillCatchUpOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.monotonicNow = o.monotonicNow ?? ((): number => performance.now());
    this.localMidnight = o.localMidnight ?? pcLocalMidnight;
    this.firstDelayMs = o.firstDelayMs ?? FILL_FIRST_DELAY_MS;
    this.retryMs = o.retryMs ?? FILL_RETRY_MS;
    this.backoffMs = [this.retryMs, ...FILL_BACKOFF_MS.slice(1)];
    this.everyMs = o.everyMs ?? FILL_EVERY_MS;
    this.marginMs = o.marginMs ?? FILL_MARGIN_MS;
    this.maxPages = o.maxPages ?? FILL_MAX_PAGES;
  }

  /** The first round comes after `firstDelayMs`. */
  start(): void {
    if (this.stopped) return;
    this.schedule(this.firstDelayMs);
  }

  /** A stream start or a missed message on the fill channel: a round soon. Never throws. */
  recheck(): void {
    if (this.stopped) return;
    try {
      this.kick();
    } catch {
      // a recheck must never throw
    }
  }

  /** Timers cleared; nothing is recorded, stored or scheduled after it. */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
    if (this.soon !== undefined) clearTimeout(this.soon);
    this.soon = undefined;
    if (this.sleepTimer !== undefined) clearTimeout(this.sleepTimer);
    this.sleepTimer = undefined;
    const done = this.sleepDone;
    this.sleepDone = undefined;
    done?.();
  }

  stats(): FillCatchUpStats {
    return { rounds: this.rounds, failed: this.failed, read: this.read, lastOkMs: this.mark };
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The monotonic time, or undefined when the clock throws or gives no finite number. */
  private mono(): number | undefined {
    try {
      const m = this.monotonicNow();
      return typeof m === 'number' && Number.isFinite(m) ? m : undefined;
    } catch {
      return undefined;
    }
  }

  /** How long a recheck must still wait because the last rounds failed (0 when it need not). */
  private backoffRemaining(m: number | undefined): number {
    if (this.backoffUntil === undefined || m === undefined) return 0;
    return Math.max(0, this.backoffUntil - m);
  }

  /** The next round `ms` from now, unless one is due sooner already. */
  private schedule(ms: number): void {
    if (this.stopped) return;
    const m = this.mono();
    const dueAt = m === undefined ? undefined : m + ms;
    if (this.timer !== undefined) {
      if (dueAt !== undefined && this.timerDueAt !== undefined && this.timerDueAt <= dueAt) return;
      clearTimeout(this.timer);
    }
    this.timerDueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.run();
    }, ms);
    this.timer.unref?.();
  }

  /**
   * A round now, or right after the one in flight, or once `FILL_MIN_ROUND_GAP_MS` has passed since the last one started, and none
   * before the wait after failed rounds is over.
   */
  private kick(): void {
    if (this.stopped) return;
    if (this.inFlight) {
      this.rerun = true;
      return;
    }
    const m = this.mono();
    const wait = this.backoffRemaining(m);
    if (wait > 0) {
      this.schedule(wait); // the timer set after the failed round is that already; this only makes sure there is one
      return;
    }
    if (this.soon !== undefined) return;
    const since = this.lastRoundAt === undefined || m === undefined ? Infinity : m - this.lastRoundAt;
    if (since >= FILL_MIN_ROUND_GAP_MS || since < 0) {
      this.run();
      return;
    }
    this.soon = setTimeout(() => {
      this.soon = undefined;
      if (this.backoffRemaining(this.mono()) > 0) return; // a round failed meanwhile: its timer comes
      this.run();
    }, FILL_MIN_ROUND_GAP_MS - since);
    this.soon.unref?.();
  }

  /** Runs one round unless one is in flight, then schedules the next. Never throws. */
  private run(): void {
    if (this.stopped || this.inFlight) return;
    this.lastRoundAt = this.mono();
    const done: Promise<void> = this.round()
      .catch((): Result => 'failed')
      .then((result) => {
        if (this.inFlight === done) this.inFlight = undefined;
        if (this.stopped) return;
        const wait = this.afterRound(result);
        this.clearTimer();
        if (this.rerun) {
          this.rerun = false;
          this.kick(); // the one more round; its own end replaces the timer set next
        }
        this.schedule(wait);
      })
      .catch(() => undefined);
    this.inFlight = done;
  }

  /** Notes the round's result (the failure streak, the wait before a recheck may start a round) and gives the delay to the next one. */
  private afterRound(result: Result): number {
    if (result === 'ok') {
      this.failStreak = 0;
      this.backoffUntil = undefined;
      return this.everyMs;
    }
    if (result === 'waiting' || result === 'stopped') return this.retryMs;
    this.failStreak += 1;
    const wait = this.backoffMs[Math.min(this.failStreak, this.backoffMs.length) - 1] ?? this.retryMs;
    const m = this.mono();
    this.backoffUntil = m === undefined ? undefined : m + wait;
    return wait;
  }

  private async round(): Promise<Result> {
    if (this.stopped) return 'stopped';
    let ready = false;
    try {
      ready = this.o.ledger.isReady();
    } catch {
      ready = false;
    }
    if (!ready) return 'waiting';
    this.rounds += 1;
    await this.beforeFirstRound();
    if (this.stopped) return 'stopped';
    const g: Gathered = { seen: new Map(), read: 0, unreadable: false, recordFailed: false, handed: [] };
    let result: Result;
    let s: Start | undefined;
    try {
      s = this.startOfRound();
      result = await this.gather(s, g);
    } catch {
      result = 'failed'; // a clock, a reader or the ledger that threw: the round is tried again
    }
    if (this.stopped || result === 'stopped') return 'stopped';
    this.read += g.read;
    if (result === 'ok' && (g.unreadable || g.recordFailed)) result = g.unreadable ? 'unreadable' : 'failed';
    if (result === 'ok' && s !== undefined) {
      const mark = this.nextMark(s);
      this.mark = mark;
      this.markMono = s.mono;
      this.sayLimited('checked', `ledger: Kalshi's fills are checked (${g.read} read)`);
      this.giveFirstRound(g);
      if (s.kalshi) await this.storeMark(mark);
      return 'ok';
    }
    this.failed += 1;
    const unreadable = result === 'unreadable' || g.unreadable;
    this.sayLimited(unreadable ? 'unreadable' : 'failed', unreadable ? UNREADABLE : NOT_CHECKED);
    return unreadable ? 'unreadable' : 'failed';
  }

  /** Awaits `beforeFirstRound` once per run, before the round reads anything; a throw or rejection is a line. */
  private async beforeFirstRound(): Promise<void> {
    if (this.beforeGiven || this.stopped) return;
    this.beforeGiven = true;
    const cb = this.o.beforeFirstRound;
    if (cb === undefined) return;
    try {
      await cb();
    } catch {
      this.sayLimited('before-first-round', SNAPSHOT_NOT_TAKEN);
    }
  }

  /** Hands the first good round's fills to `onFirstRound`, once per run; a throw is a line. */
  private giveFirstRound(g: Gathered): void {
    if (this.firstGiven || this.stopped) return;
    this.firstGiven = true;
    const cb = this.o.onFirstRound;
    if (cb === undefined) return;
    try {
      cb(g.handed);
    } catch {
      this.sayLimited('first-round', FIRST_ROUND_NOT_GIVEN);
    }
  }

  /** The round's start: Kalshi's time when known, else the PC's; throws when a clock does or gives no finite number. */
  private startOfRound(): Start {
    const k = this.o.kalshiNow?.();
    const kalshi = typeof k === 'number' && Number.isFinite(k);
    const at = kalshi ? k : this.now();
    const mono = this.monotonicNow();
    if (typeof at !== 'number' || !Number.isFinite(at) || typeof mono !== 'number' || !Number.isFinite(mono)) {
      throw new Error('clock');
    }
    return { at, kalshi, mono };
  }

  /** The mark a round that succeeded sets: its start, but no later than the last mark moved on by the monotonic time passed. */
  private nextMark(s: Start): number {
    if (this.mark === undefined || this.markMono === undefined) return s.at;
    const moved = this.mark + (s.mono - this.markMono);
    return Number.isFinite(moved) ? Math.min(s.at, moved) : s.at;
  }

  /** The round's reads and records (see the header). */
  private async gather(s: Start, g: Gathered): Promise<Result> {
    const from = await this.startOfRead(s);
    if (from === undefined || this.stopped) return this.stopped ? 'stopped' : 'failed';
    const minTs = Math.max(RECORDS_START_MIN_TS, Math.floor(from / 1000)); // never from before the records' start (decision 25)
    const live = await this.readPages((cursor) => this.o.fills.getFills(query(minTs, cursor)), g);
    if (live !== 'ok') return live;
    const cutoff = await this.o.fills.historicalCutoff();
    if (this.stopped) return 'stopped';
    if (cutoff.kind !== 'ok') return 'failed';
    const tradesCreatedMs = cutoff.tradesCreatedMs;
    if (typeof tradesCreatedMs !== 'number' || !Number.isFinite(tradesCreatedMs)) return 'failed';
    if (from < tradesCreatedMs) {
      const old = await this.readPages((cursor) => this.o.fills.getHistoricalFills(query(minTs, cursor)), g);
      if (old !== 'ok') return old;
    }
    return 'ok';
  }

  /** Where the round reads from (Unix ms), or undefined when that can't be worked out. */
  private async startOfRead(s: Start): Promise<number | undefined> {
    if (this.mark !== undefined && this.markMono !== undefined) {
      const sinceMark = s.at - (s.mono - this.markMono); // where the mark is now, were this round's clock right
      const base = Number.isFinite(sinceMark) ? Math.min(this.mark, sinceMark) : this.mark;
      const from = base - this.marginMs;
      return Number.isFinite(from) ? from : undefined;
    }
    if (!this.storedLoaded) {
      try {
        const m = await this.o.ledger.fillMarkMs();
        if (this.stopped) return undefined;
        this.stored = typeof m === 'number' && Number.isSafeInteger(m) && m > 0 ? m : undefined;
        this.storedLoaded = true;
      } catch {
        // not read this round: it starts from the first day, and the next one asks again
      }
    }
    if (this.stored !== undefined) {
      const from = Math.min(this.stored, s.at) - this.marginMs;
      return Number.isFinite(from) ? from : undefined;
    }
    const held = await this.o.ledger.earliestHeldMs();
    const base = held === undefined ? s.at : held;
    if (typeof base !== 'number' || !Number.isFinite(base)) return undefined;
    const from = this.localMidnight(Math.min(base, s.at)) - this.marginMs;
    return Number.isFinite(from) ? from : undefined;
  }

  /**
   * Stores the mark in the ledger once its queue of fills is empty (waiting at most `FILL_DRAIN_WAIT_MS`); never moves a stored mark back.
   * A failure is a line, and the in-run mark stays.
   */
  private async storeMark(mark: number): Promise<void> {
    const ms = Math.floor(mark);
    if (!Number.isSafeInteger(ms) || ms <= 0) return;
    if (this.stored !== undefined && ms <= this.stored) return;
    try {
      for (let waited = 0; ; waited += FILL_DRAIN_POLL_MS) {
        if (this.stopped) return;
        if (this.o.ledger.pending() === 0) break;
        if (waited >= FILL_DRAIN_WAIT_MS) return; // not drained in time: not stored this round
        await this.sleep(FILL_DRAIN_POLL_MS);
      }
      if (this.stopped) return;
      await this.o.ledger.setFillMarkMs(ms);
      this.stored = ms;
    } catch {
      this.sayLimited('store', MARK_NOT_STORED);
    }
  }

  /** A wait that `stop` ends at once. */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.sleepDone = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = undefined;
        this.sleepDone = undefined;
        resolve();
      }, ms);
      this.sleepTimer.unref?.();
    });
  }

  /**
   * Every page of a list until the cursor is '', each fill recorded as it is read. 'failed' when a page fails, a cursor comes again or
   * the pages run out.
   */
  private async readPages(page: (cursor: string | undefined) => Promise<FillsRead>, g: Gathered): Promise<Result> {
    let cursor: string | undefined;
    const cursors = new Set<string>();
    for (let i = 0; i < this.maxPages; i++) {
      const read = await page(cursor);
      if (this.stopped) return 'stopped';
      if (read.kind !== 'ok') {
        if (read.code === 'unreadable') g.unreadable = true;
        return 'failed';
      }
      if (!Array.isArray(read.fills)) return 'failed';
      if (read.skipped !== 0) g.unreadable = true;
      for (const item of read.fills) {
        if (this.stopped) return 'stopped';
        this.take(item, g);
      }
      if (typeof read.cursor !== 'string') return 'failed';
      if (read.cursor === '') return 'ok';
      if (cursors.has(read.cursor)) return 'failed'; // it would page for ever
      cursors.add(read.cursor);
      cursor = read.cursor;
    }
    return 'failed';
  }

  /** One fill of a page: recorded unless this round has the same trade ID with the same JSON already. */
  private take(item: RestFill | undefined, g: Gathered): void {
    const id = item?.fill?.tradeId;
    const raw = item?.raw;
    if (item === undefined || typeof id !== 'string' || id === '' || typeof raw !== 'string') {
      g.unreadable = true;
      return;
    }
    // A fill without a usable time can't be placed either side of the records' start: unreadable, so the round fails and reads it again
    // (a parsed REST fill always has one). The exact cut at the start (decisions 7 and 25): a fill timed before it is not recorded, counted
    // or handed over. That is the rule, not a problem: the round still succeeds.
    const t = item.fill.tsMs;
    if (typeof t !== 'number' || !Number.isFinite(t)) {
      g.unreadable = true;
      return;
    }
    if (t < RECORDS_START_MS) return;
    let raws = g.seen.get(id);
    if (raws?.has(raw)) return;
    if (raws === undefined) {
      raws = new Set();
      g.seen.set(id, raws);
    }
    raws.add(raw);
    try {
      this.o.ledger.record({ source: 'rest', receivedAtMs: this.now(), fill: item.fill, raw });
      g.read += 1;
      if (this.o.onFirstRound !== undefined && !this.firstGiven) g.handed.push(item.fill);
    } catch {
      g.recordFailed = true;
    }
  }

  /** A line at most once every 10 minutes per kind (said every time when the clock throws). */
  private sayLimited(which: string, line: string): void {
    try {
      const t = this.now();
      if (typeof t === 'number' && Number.isFinite(t)) {
        const last = this.lastLineAt.get(which);
        if (last !== undefined && t >= last && t - last < LINE_EVERY_MS) return;
        this.lastLineAt.set(which, t);
      }
    } catch {
      // no usable clock: the line is said
    }
    this.say(line);
  }

  private say(line: string): void {
    try {
      this.o.log(line);
    } catch {
      // a failing log must not stop the catch-up
    }
  }
}

function query(minTs: number, cursor: string | undefined): FillsQuery {
  const q: FillsQuery = { minTs, limit: FILL_PAGE_LIMIT };
  if (cursor !== undefined) q.cursor = cursor;
  return q;
}
