/**
 * The year-end values for the owner's US tax record (step 6b; docs/ledger.md; KaDesk's decision 22 point 7 and KaDesk's decision 23 point 2).
 *
 * At 23:59 US Eastern on 31 December, every open position is recorded with its market as Kalshi reports it, one record per position and
 * a summary last. A run starting within 2 minutes after the year's end is on time; a later one is late, because its positions already
 * include fills after the year's end. A failed on-time run (a failed market read included: a position is never recorded with no price)
 * is tried again about every 30 seconds while the window is open, and then the late path takes over. If improvedbroccoli wasn't running then,
 * the next check records the year late, marked late: the positions now, the ledger's fills since the year's end (read after the
 * positions), the tickers settled since, and each market's one-minute candle for the year's last minute. A failed candle read fails
 * the run, until the year has had three failed late runs; after that a market whose candle still can't be read is written with
 * `candle: null, candleError: true` (the summary counts them) so the year is not left open for ever.
 *
 * Both paths cover the union of the subaccounts the ledger has fills for and the subaccounts Kalshi lists (a failed listing fails the
 * run: a year marked done with a subaccount missing can't be redone); the summary says which. Each record says when that subaccount's
 * positions were read (`positionsReadAtMs`). Only the most recent year end is ever recorded. The summary is the "done" mark: a run
 * that fails before it is done again.
 *
 * Every line is a fixed phrase with the year and a count; no ticker, ID, amount or record text is ever logged.
 */
import type { ReadAuth } from '../kalshi/client';
import type { RecordsPageLike } from './account-records';
import type { AddRecordResult, FillBrief, LedgerRecordInput, RecordKind, StoredRecord } from './types';

/** The part of the Kalshi client this reader uses (the real client fits). */
export type YearEndClient = {
  /** Every subaccount the account has (0 included), ascending. */
  subaccountNumbers(auth: ReadAuth): Promise<number[]>;
  positionsPage(auth: ReadAuth, q: { subaccount: number; cursor?: string }): Promise<RecordsPageLike>;
  marketRaw(ticker: string): Promise<Record<string, unknown>>;
  minuteCandleRaw(ticker: string, endTs: number): Promise<Record<string, unknown> | undefined>;
  settlementsPage(auth: ReadAuth, q: { subaccount: number; minTs?: number; cursor?: string }): Promise<RecordsPageLike>;
};

/** The part of the ledger service this reader uses. */
export type YearEndLedger = {
  isReady(): boolean;
  addRecord(input: LedgerRecordInput): Promise<AddRecordResult>;
  getRecordVersions(kind: RecordKind, key: string): Promise<StoredRecord[]>;
  fillSubaccounts(): Promise<number[]>;
  fillsSince(fromMs: number): Promise<FillBrief[]>;
};

export interface YearEndOptions {
  client: YearEndClient;
  ledger: YearEndLedger;
  /** The read key, when the core has one. */
  auth: () => ReadAuth | undefined;
  log: (line: string) => void;
  now?: () => number;
  /** After start. */
  firstDelayMs?: number;
  /** Between checks (hourly). */
  checkEveryMs?: number;
}

export const DEFAULT_FIRST_DELAY_MS = 90_000;
export const DEFAULT_CHECK_EVERY_MS = 3_600_000;
/** A run starting within this long after the year's end is on time; later is late. */
export const ON_TIME_MS = 120_000;
/** A failed on-time run is tried again after this long. */
export const ON_TIME_RETRY_MS = 30_000;
/** From this many failed late runs of a year, a market whose candle can't be read is recorded without one. */
export const CANDLE_GIVE_UP_AFTER = 3;
const MAX_PAGES = 200;
const MINUTE_MS = 60_000;

const NOT_READY = 'the ledger is not ready';

/**
 * 23:59:00 US Eastern on 31 December of `year`, in Unix milliseconds. December is always Eastern Standard Time (UTC-5; US daylight time
 * never covers December), so this is 04:59:00 UTC on 1 January of the next year. The year's last minute ends one minute later (midnight
 * Eastern).
 */
export function yearEndMs(year: number): number {
  return Date.UTC(year + 1, 0, 1, 4, 59, 0);
}

/**
 * The first year whose end is recorded. improvedbroccoli's ledger began in November 2026 (step 6a), so an earlier year's end has no ledger behind
 * it: a late record for it would be today's positions dressed as that year's, and is never made.
 */
export const FIRST_YEAR = 2026;

/** The latest year whose year end is at or before `nowMs` (the precise timer arms for the year after it, whatever `FIRST_YEAR` is). */
function latestYearEnded(nowMs: number): number | undefined {
  if (!Number.isFinite(nowMs)) return undefined;
  let y = new Date(nowMs).getUTCFullYear() + 1;
  if (!Number.isFinite(y)) return undefined;
  while (yearEndMs(y) > nowMs) y--;
  return y;
}

function isNotReady(e: unknown): boolean {
  return e instanceof Error && e.message === NOT_READY;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function tickerOf(item: unknown): string | undefined {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined;
  const t = (item as Record<string, unknown>).ticker;
  return nonEmptyString(t) ? t : undefined;
}

export class YearEnd {
  private readonly o: YearEndOptions;
  private readonly now: () => number;
  private readonly firstDelayMs: number;
  private readonly checkEveryMs: number;
  private first: ReturnType<typeof setTimeout> | undefined;
  private every: ReturnType<typeof setInterval> | undefined;
  private precise: ReturnType<typeof setTimeout> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private inFlight: Promise<void> | undefined;
  /** A timer fired while a check was in flight: run once more when it ends, if the year changed or the on-time window is open. */
  private pending = false;
  /** The year the check in flight started for. */
  private startedYear: number | undefined;
  /** Failed late runs per year (in memory only). */
  private readonly lateFailures = new Map<number, number>();
  /** Bumped by `stop()`: a run of an earlier generation writes nothing more. */
  private generation = 0;

  constructor(o: YearEndOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.firstDelayMs = o.firstDelayMs ?? DEFAULT_FIRST_DELAY_MS;
    this.checkEveryMs = o.checkEveryMs ?? DEFAULT_CHECK_EVERY_MS;
  }

  start(): void {
    this.clearTimers();
    this.started = true;
    this.arm();
    this.first = setTimeout(() => {
      this.first = undefined;
      if (!this.started) return;
      void this.check();
      this.every = setInterval(() => void this.check(), this.checkEveryMs);
      this.every.unref?.();
    }, this.firstDelayMs);
    this.first.unref?.();
  }

  stop(): void {
    this.started = false;
    this.clearTimers();
    this.generation++;
  }

  /** Checks the most recent year end, or returns the check in flight. Never rejects. */
  check(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.arm();
    try {
      this.startedYear = latestYearEnded(this.now());
    } catch {
      this.startedYear = undefined;
    }
    const p = this.run(this.generation).catch(() => undefined);
    const done = p.finally(() => {
      if (this.inFlight === done) this.inFlight = undefined;
      this.afterCheck();
    });
    this.inFlight = done;
    return done;
  }

  /** A timer's call: checks now, or once more when the check in flight ends. */
  private wake(): void {
    if (!this.started) return;
    if (this.inFlight) {
      this.pending = true;
      return;
    }
    void this.check();
  }

  private afterCheck(): void {
    if (!this.pending) return;
    this.pending = false;
    if (!this.started) return;
    try {
      const t = this.now();
      const y = latestYearEnded(t);
      if (y !== undefined && (y !== this.startedYear || t - yearEndMs(y) <= ON_TIME_MS)) void this.check();
    } catch {
      /* a failing clock never ends the schedule */
    }
  }

  private scheduleRetry(gen: number): void {
    if (!this.started || gen !== this.generation) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.wake();
    }, ON_TIME_RETRY_MS);
    this.retry.unref?.();
  }

  private clearTimers(): void {
    if (this.first) clearTimeout(this.first);
    if (this.every) clearInterval(this.every);
    if (this.precise) clearTimeout(this.precise);
    if (this.retry) clearTimeout(this.retry);
    this.first = undefined;
    this.every = undefined;
    this.precise = undefined;
    this.retry = undefined;
    this.pending = false;
  }

  /** Sets the precise timer for the coming year end when it is less than one check interval away (re-armed at every check). */
  private arm(): void {
    if (this.precise) clearTimeout(this.precise);
    this.precise = undefined;
    if (!this.started) return;
    try {
      const t = this.now();
      const y = latestYearEnded(t);
      if (y === undefined) return;
      const delay = yearEndMs(y + 1) - t;
      if (!(delay > 0) || delay >= this.checkEveryMs) return;
      this.precise = setTimeout(() => {
        this.precise = undefined;
        this.wake();
      }, delay);
      this.precise.unref?.();
    } catch {
      /* a failing clock never ends the schedule */
    }
  }

  private say(gen: number, line: string): void {
    if (gen !== this.generation) return;
    try {
      this.o.log(line);
    } catch {
      /* a failing log never ends a run */
    }
  }

  private async run(gen: number): Promise<void> {
    let key: ReadAuth | undefined;
    let nowMs: number;
    try {
      key = this.o.auth();
      if (!key || !this.o.ledger.isReady()) return;
      nowMs = this.now();
    } catch {
      return;
    }
    const auth: ReadAuth = key;
    const year = latestYearEnded(nowMs);
    if (year === undefined || year < FIRST_YEAR) return; // no ledger behind an earlier year's end
    let onTime = false;
    let attempted = false;
    try {
      const done = await this.o.ledger.getRecordVersions('year-end', `${year}|summary`);
      if (gen !== this.generation || done.length > 0) return;
      onTime = nowMs - yearEndMs(year) <= ON_TIME_MS;
      attempted = true;
      if (onTime) {
        const n = await this.onTime(gen, auth, year, nowMs);
        if (n !== undefined) this.say(gen, `ledger: the year-end values for ${year} are recorded (${n} positions)`);
      } else {
        const n = await this.late(gen, auth, year, nowMs);
        if (n !== undefined) this.say(gen, `ledger: the year-end values for ${year} are recorded late (${n} markets)`);
      }
    } catch (e) {
      if (isNotReady(e)) return;
      this.say(gen, `ledger: the year-end values for ${year} could not be read; trying again later`);
      if (attempted && gen === this.generation) {
        if (onTime) this.scheduleRetry(gen);
        else this.lateFailures.set(year, (this.lateFailures.get(year) ?? 0) + 1);
      }
    }
  }

  /** The subaccounts to cover: those the ledger has fills for and those Kalshi lists, ascending. A failed listing fails the run. */
  private async subaccountList(auth: ReadAuth): Promise<number[]> {
    const fromFills = await this.o.ledger.fillSubaccounts();
    const listed = await this.o.client.subaccountNumbers(auth);
    return [...new Set([...fromFills, ...listed])].sort((a, b) => a - b);
  }

  /** Writes a record unless this run was stopped; returns false when it was (the run ends, silently). */
  private async write(gen: number, input: LedgerRecordInput): Promise<boolean> {
    if (gen !== this.generation) return false;
    await this.o.ledger.addRecord(input);
    return gen === this.generation;
  }

  private async readAll(gen: number, fetchPage: (cursor: string | undefined) => Promise<RecordsPageLike>): Promise<Record<string, unknown>[] | undefined> {
    const items: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (gen !== this.generation) return undefined;
      if (page >= MAX_PAGES) throw new Error('too many pages');
      const result = await fetchPage(cursor);
      if (gen !== this.generation) return undefined;
      items.push(...result.items);
      if (!nonEmptyString(result.cursor)) return items;
      cursor = result.cursor;
    }
  }

  /** The run at the year end itself; returns the number of positions recorded, or undefined when stopped. */
  private async onTime(gen: number, auth: ReadAuth, year: number, takenAtMs: number): Promise<number | undefined> {
    const at = yearEndMs(year);
    const subaccounts = await this.subaccountList(auth);
    if (gen !== this.generation) return undefined;
    let n = 0;
    for (const subaccount of subaccounts) {
      const items = await this.readAll(gen, (cursor) => this.o.client.positionsPage(auth, { subaccount, ...(cursor ? { cursor } : {}) }));
      if (!items) return undefined;
      const positionsReadAtMs = this.now();
      for (const item of items) {
        const ticker = tickerOf(item);
        if (ticker === undefined) continue;
        // A failed market read fails the run (it is tried again): a position is never recorded with no price.
        const market = await this.o.client.marketRaw(ticker);
        if (gen !== this.generation) return undefined;
        const raw = JSON.stringify({ year, late: false, takenAtMs, subaccount, positionsReadAtMs, position: item, market });
        const ok = await this.write(gen, { kind: 'year-end', key: `${year}|${subaccount}|${ticker}`, subaccount, recordTimeMs: at, receivedAtMs: takenAtMs, raw });
        if (!ok) return undefined;
        n++;
      }
    }
    const raw = JSON.stringify({ year, late: false, takenAtMs, positions: n, subaccounts });
    if (!(await this.write(gen, { kind: 'year-end', key: `${year}|summary`, recordTimeMs: at, receivedAtMs: takenAtMs, raw }))) return undefined;
    return n;
  }

  /** The late run; returns the number of markets recorded, or undefined when stopped. */
  private async late(gen: number, auth: ReadAuth, year: number, takenAtMs: number): Promise<number | undefined> {
    const at = yearEndMs(year);
    const candleEnd = (at + MINUTE_MS) / 1000;
    const subaccounts = await this.subaccountList(auth);
    if (gen !== this.generation) return undefined;
    // The positions and settlements of every subaccount first, then the fills: a fill landing between the reads is then only in the
    // positions (which `positionsReadAtMs` dates), never missing from both.
    const reads: Array<{ subaccount: number; held: Record<string, unknown>[]; settled: Record<string, unknown>[]; positionsReadAtMs: number }> = [];
    for (const subaccount of subaccounts) {
      const held = await this.readAll(gen, (cursor) => this.o.client.positionsPage(auth, { subaccount, ...(cursor ? { cursor } : {}) }));
      if (!held) return undefined;
      const positionsReadAtMs = this.now();
      const settled = await this.readAll(gen, (cursor) =>
        this.o.client.settlementsPage(auth, { subaccount, minTs: Math.floor(at / 1000), ...(cursor ? { cursor } : {}) }),
      );
      if (!settled) return undefined;
      reads.push({ subaccount, held, settled, positionsReadAtMs });
    }
    const allFills = await this.o.ledger.fillsSince(at);
    if (gen !== this.generation) return undefined;
    const giveUp = (this.lateFailures.get(year) ?? 0) >= CANDLE_GIVE_UP_AFTER;
    let n = 0;
    let fillCount = 0;
    let candleErrors = 0;
    for (const { subaccount, held, settled, positionsReadAtMs } of reads) {
      const positionNow = new Map<string, Record<string, unknown>>();
      for (const item of held) {
        const t = tickerOf(item);
        if (t !== undefined && !positionNow.has(t)) positionNow.set(t, item);
      }
      const settledSince = new Set<string>();
      for (const item of settled) {
        const t = tickerOf(item);
        if (t !== undefined) settledSince.add(t);
      }
      const fills = allFills.filter((f) => f.subaccount === subaccount);
      fillCount += fills.length;
      const tickers = new Set<string>([...positionNow.keys(), ...settledSince, ...fills.map((f) => f.ticker)]);
      for (const ticker of tickers) {
        if (gen !== this.generation) return undefined;
        // A failed candle read fails the run (it is tried again later), until the year has had CANDLE_GIVE_UP_AFTER failed late runs.
        let candle: Record<string, unknown> | null = null;
        let candleError = false;
        try {
          candle = (await this.o.client.minuteCandleRaw(ticker, candleEnd)) ?? null;
        } catch (e) {
          if (!giveUp || isNotReady(e)) throw e;
          candleError = true;
          candleErrors++;
        }
        if (gen !== this.generation) return undefined;
        const raw = JSON.stringify({
          year,
          late: true,
          takenAtMs,
          subaccount,
          positionsReadAtMs,
          positionNow: positionNow.get(ticker) ?? null,
          fillsSince: fills.filter((f) => f.ticker === ticker),
          settledSince: settledSince.has(ticker),
          candle,
          ...(candleError ? { candleError: true } : {}),
        });
        const ok = await this.write(gen, { kind: 'year-end', key: `${year}|${subaccount}|${ticker}`, subaccount, recordTimeMs: at, receivedAtMs: takenAtMs, raw });
        if (!ok) return undefined;
        n++;
      }
    }
    const raw = JSON.stringify({ year, late: true, takenAtMs, markets: n, fillsSince: fillCount, candleErrors, subaccounts });
    if (!(await this.write(gen, { kind: 'year-end', key: `${year}|summary`, recordTimeMs: at, receivedAtMs: takenAtMs, raw }))) return undefined;
    return n;
  }
}
