/**
 * The hourly reader of the account's other records (step 6b; docs/ledger.md; KaDesk's decisions 22 and 23): settlements, deposits, withdrawals,
 * credits, subaccount transfers and internal (exchange-instance) transfers, copied from Kalshi into the trade ledger, each stored
 * exactly as received (its JSON). The round reads them in that order. Settlements and credits are read from the latest kept time minus a
 * margin, and never from before the records' start (records-start.ts: `min_ts` is at least one second before it, and with nothing kept it is
 * that); the other lists, the two transfer lists included, have no time filter at Kalshi and are read in full each round. A transfer's status
 * moves on (pending, then complete, or from 2026-12-03 failed: decision 28), so a changed version of one is normal and says nothing.
 *
 * **The records' start** (2026-01-01 00:00 US Eastern; decisions 7 and 25). An item of any list whose record time is before it is left out:
 * not written, not counted and not said, since it is the rule and not a problem (the lists read in full would say it every hour). An item
 * with no record time (none, one that doesn't parse, or Go's zero time) can't be placed either side of the start and is kept as before, so a
 * record Kalshi may not serve again is never lost for want of a time; the year's figures count such a record as unreadable.
 *
 * Kalshi serves a settlement's detail only from its live tier, so a settlement not read in time is lost for good. So nothing is skipped
 * and nothing is skipped silently:
 *  - Settlements are read for every subaccount the fills name and every one the account has (if the account's list can't be had, the
 *    fills' only, and the round says so).
 *  - Each list is first collected in full (up to the page limit), then written oldest first by record time (items without a time keep
 *    their order, after the timed ones). A failure while collecting writes nothing of that list, so the next round's window (from the
 *    latest kept time) can't have moved past unread items.
 *  - One bad record doesn't stop its list: a time below 0 (Go's zero time) is left off the record, not the record; a record the
 *    store refuses as unreadable is counted and the list goes on.
 *  - An item without its usual identity fields is kept as received under the key `hash:<sha256 of its JSON>`, and counted.
 *  - A list that can't be fetched or written, an item that can't be read, and a list longer than one round reads each say so in one
 *    fixed line. No line carries a ticker, an ID, an amount or any record text (the ledger's rule: nothing from a record is logged).
 */
import { createHash } from 'node:crypto';
import type { ReadAuth } from '../kalshi/client';
import { RECORDS_START_MIN_TS, RECORDS_START_MS } from './records-start';
import type { LedgerRecordInput, AddRecordResult, RecordKind } from './types';

/** A page of one of Kalshi's lists: its items as received, and the cursor of the next page ('' on the last). */
export interface RecordsPageLike {
  items: Record<string, unknown>[];
  cursor: string;
}


/** The part of the Kalshi client this reader uses (the real client fits). */
export type RecordsClient = {
  /** Every subaccount the account has (the primary, 0, included), distinct and ascending. */
  subaccountNumbers(auth: ReadAuth): Promise<number[]>;
  settlementsPage(auth: ReadAuth, q: { subaccount: number; minTs?: number; cursor?: string }): Promise<RecordsPageLike>;
  depositsPage(auth: ReadAuth, q: { cursor?: string }): Promise<RecordsPageLike>;
  withdrawalsPage(auth: ReadAuth, q: { cursor?: string }): Promise<RecordsPageLike>;
  creditHistoryPage(auth: ReadAuth, q: { minTs?: number; cursor?: string }): Promise<RecordsPageLike>;
  subaccountTransfersPage(auth: ReadAuth, q: { cursor?: string }): Promise<RecordsPageLike>;
  internalTransfersPage(auth: ReadAuth, q: { cursor?: string }): Promise<RecordsPageLike>;
};

/** The part of the ledger service this reader uses. */
export type RecordsLedger = {
  addRecord(input: LedgerRecordInput): Promise<AddRecordResult>;
  latestRecordTimeMs(kind: RecordKind, subaccount?: number): Promise<number | undefined>;
  fillSubaccounts(): Promise<number[]>;
  isReady(): boolean;
};

export interface AccountRecordsOptions {
  client: RecordsClient;
  ledger: RecordsLedger;
  /** The read key, when the core has one. */
  auth: () => ReadAuth | undefined;
  log: (line: string) => void;
  now?: () => number;
  /** Hourly (KaDesk's decision 21 point 4). */
  everyMs?: number;
  /** After start. */
  firstDelayMs?: number;
  /** Settlements and credits are read from the latest kept record time minus this (never from before the records' start). */
  marginMs?: number;
  /** Pages per list per round. */
  maxPages?: number;
}

export const DEFAULT_EVERY_MS = 3_600_000;
export const DEFAULT_FIRST_DELAY_MS = 60_000;
export const DEFAULT_MARGIN_MS = 7 * 24 * 3_600_000;
export const DEFAULT_MAX_PAGES = 200;

type ListName = 'settlements' | 'deposits' | 'withdrawals' | 'credits' | 'subaccount transfers' | 'internal transfers';

const NOT_READY = 'the ledger is not ready';

/** Ends the whole round (the ledger is not ready); never leaves this file. */
class RoundEnds extends Error {}

function isNotReady(e: unknown): boolean {
  return e instanceof Error && e.message === NOT_READY;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function parseTime(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
}

/** Seconds as milliseconds; undefined for anything but a positive safe integer (0 is Go's zero value for an int: no time, as `ts` is for fills). */
function secondsToMs(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && Number.isSafeInteger(v * 1000) ? v * 1000 : undefined;
}

export class AccountRecords {
  private readonly o: AccountRecordsOptions;
  private readonly now: () => number;
  private readonly everyMs: number;
  private readonly firstDelayMs: number;
  private readonly marginMs: number;
  private readonly maxPages: number;
  private first: ReturnType<typeof setTimeout> | undefined;
  private every: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  /** Bumped by `stop()`: a round of an earlier generation writes nothing more. */
  private generation = 0;

  constructor(o: AccountRecordsOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.everyMs = o.everyMs ?? DEFAULT_EVERY_MS;
    this.firstDelayMs = o.firstDelayMs ?? DEFAULT_FIRST_DELAY_MS;
    this.marginMs = o.marginMs ?? DEFAULT_MARGIN_MS;
    this.maxPages = o.maxPages ?? DEFAULT_MAX_PAGES;
  }

  start(): void {
    this.clearTimers();
    this.first = setTimeout(() => {
      this.first = undefined;
      void this.runNow();
      this.every = setInterval(() => void this.runNow(), this.everyMs);
      this.every.unref?.();
    }, this.firstDelayMs);
    this.first.unref?.();
  }

  stop(): void {
    this.clearTimers();
    this.generation++;
  }

  /** Runs a round, or returns the one in flight. Never rejects. */
  runNow(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const p = this.round(this.generation).catch(() => undefined);
    const done = p.finally(() => {
      if (this.inFlight === done) this.inFlight = undefined;
    });
    this.inFlight = done;
    return done;
  }

  private clearTimers(): void {
    if (this.first) clearTimeout(this.first);
    if (this.every) clearInterval(this.every);
    this.first = undefined;
    this.every = undefined;
  }

  private say(gen: number, line: string): void {
    if (gen !== this.generation) return;
    try {
      this.o.log(line);
    } catch {
      /* a failing log never ends a round */
    }
  }

  private async round(gen: number): Promise<void> {
    let key: ReadAuth | undefined;
    try {
      key = this.o.auth();
      if (!key || !this.o.ledger.isReady()) return;
    } catch {
      return;
    }
    const auth: ReadAuth = key;
    const counts = { added: 0, changed: 0, settlementChanged: false };
    try {
      await this.readSettlements(gen, auth, counts);
      await this.readSimple(gen, 'deposits', 'deposit', (cursor) => this.o.client.depositsPage(auth, { cursor }), counts);
      await this.readSimple(gen, 'withdrawals', 'withdrawal', (cursor) => this.o.client.withdrawalsPage(auth, { cursor }), counts);
      await this.readCredits(gen, auth, counts);
      await this.readTransfers(gen, 'subaccount transfers', 'subaccount-transfer', (cursor) => this.o.client.subaccountTransfersPage(auth, { cursor }), counts);
      await this.readTransfers(gen, 'internal transfers', 'internal-transfer', (cursor) => this.o.client.internalTransfersPage(auth, { cursor }), counts);
    } catch (e) {
      if (!(e instanceof RoundEnds)) {
        // Not expected (every step guards itself); say so rather than end silently.
        this.say(gen, 'ledger: account records round stopped; trying again next hour');
      }
    }
    if (counts.added > 0 || counts.changed > 0) {
      this.say(gen, `ledger: account records read (${counts.added} new, ${counts.changed} changed)`);
    }
  }

  private async readSettlements(gen: number, auth: ReadAuth, counts: Counts): Promise<void> {
    let failed = false;
    const tally: Tally = { unreadable: 0, hashed: 0 };
    let fills: number[];
    try {
      fills = await this.o.ledger.fillSubaccounts();
    } catch (e) {
      if (isNotReady(e)) throw new RoundEnds();
      this.say(gen, failureLine('settlements'));
      return;
    }
    let subaccounts = fills;
    try {
      const all = await this.o.client.subaccountNumbers(auth);
      if (!Array.isArray(all)) throw new Error('not a list');
      subaccounts = [...new Set([0, ...fills, ...all])].sort((a, b) => a - b);
    } catch {
      if (gen !== this.generation) return;
      this.say(gen, 'ledger: could not list the subaccounts; reading those the fills name');
    }
    if (gen !== this.generation) return;
    for (const subaccount of subaccounts) {
      if (gen !== this.generation) return;
      try {
        const latest = await this.o.ledger.latestRecordTimeMs('settlement', subaccount);
        const minTs = this.minTs(latest);
        await this.readPages(
          gen,
          'settlements',
          (cursor) => this.o.client.settlementsPage(auth, { subaccount, minTs, cursor }),
          (item) => buildInput(item, settlementSpec(subaccount), this.now()),
          counts,
          tally,
        );
      } catch (e) {
        if (isNotReady(e)) throw new RoundEnds();
        if (gen !== this.generation) return;
        failed = true;
      }
    }
    if (gen !== this.generation) return;
    if (failed) this.say(gen, failureLine('settlements'));
    this.sayTally(gen, 'settlements', tally);
  }

  private async readCredits(gen: number, auth: ReadAuth, counts: Counts): Promise<void> {
    await this.readList(gen, 'credits', async (tally) => {
      const minTs = this.minTs(await this.o.ledger.latestRecordTimeMs('credit'));
      await this.readPages(
        gen,
        'credits',
        (cursor) => this.o.client.creditHistoryPage(auth, { minTs, cursor }),
        (item) => buildInput(item, CREDIT_SPEC, this.now()),
        counts,
        tally,
      );
    });
  }

  private async readSimple(
    gen: number,
    list: 'deposits' | 'withdrawals',
    kind: 'deposit' | 'withdrawal',
    fetchPage: (cursor: string | undefined) => Promise<RecordsPageLike>,
    counts: Counts,
  ): Promise<void> {
    const spec = idTimeSpec(kind, 'id');
    await this.readList(gen, list, (tally) => this.readPages(gen, list, fetchPage, (item) => buildInput(item, spec, this.now()), counts, tally));
  }

  /** A transfer list has no time filter: it is read in full each round. A changed version (its status moves on) is normal and says nothing. */
  private async readTransfers(
    gen: number,
    list: 'subaccount transfers' | 'internal transfers',
    kind: 'subaccount-transfer' | 'internal-transfer',
    fetchPage: (cursor: string | undefined) => Promise<RecordsPageLike>,
    counts: Counts,
  ): Promise<void> {
    const spec = idTimeSpec(kind, 'transfer_id');
    await this.readList(gen, list, (tally) => this.readPages(gen, list, fetchPage, (item) => buildInput(item, spec, this.now()), counts, tally));
  }

  /** Runs one list's reading, saying its failure, and its unreadable and identity-less items, once. */
  private async readList(gen: number, list: ListName, read: (tally: Tally) => Promise<void>): Promise<void> {
    if (gen !== this.generation) return;
    const tally: Tally = { unreadable: 0, hashed: 0 };
    try {
      await read(tally);
    } catch (e) {
      if (isNotReady(e)) throw new RoundEnds();
      if (gen !== this.generation) return;
      this.say(gen, failureLine(list));
      this.sayTally(gen, list, tally);
      return;
    }
    if (gen !== this.generation) return;
    this.sayTally(gen, list, tally);
  }

  private sayTally(gen: number, list: ListName, tally: Tally): void {
    if (tally.hashed > 0) this.say(gen, hashedLine(tally.hashed, list));
    if (tally.unreadable > 0) this.say(gen, unreadableLine(tally.unreadable, list));
  }

  /**
   * Collects a list's pages in full (up to `maxPages`), leaving out each item timed before the records' start (an untimed one stays), then
   * writes its items oldest first by record time (items without one keep their
   * order, after the timed ones), adding what could not be read and what was kept under a hash to `tally`. A failure while collecting
   * writes nothing (nothing is counted either); a failure of a write throws, with what was written kept. Throws on a client or ledger
   * failure (the caller says it).
   */
  private async readPages(
    gen: number,
    list: ListName,
    fetchPage: (cursor: string | undefined) => Promise<RecordsPageLike>,
    toInput: (item: unknown) => Built | undefined,
    counts: Counts,
    tally: Tally,
  ): Promise<void> {
    const built: Built[] = [];
    let unreadable = 0;
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (gen !== this.generation) return;
      if (page >= this.maxPages) {
        this.say(gen, `ledger: ${list} has more pages than one round reads; the rest next hour`);
        break;
      }
      const result = await fetchPage(cursor);
      for (const item of result.items) {
        const b = safely(() => toInput(item));
        if (!b) unreadable++;
        else if (b.input.recordTimeMs === undefined || b.input.recordTimeMs >= RECORDS_START_MS) built.push(b);
        // else: timed before the records' start (decision 7), left out
      }
      if (!nonEmptyString(result.cursor)) break;
      cursor = result.cursor;
    }
    if (gen !== this.generation) return;
    tally.unreadable += unreadable;
    for (const b of oldestFirst(built)) {
      if (gen !== this.generation) return;
      let outcome: AddRecordResult;
      try {
        outcome = await this.o.ledger.addRecord(b.input);
      } catch (e) {
        if (e instanceof Error && e.message === BAD_RECORD) {
          tally.unreadable++;
          continue;
        }
        throw e;
      }
      if (gen !== this.generation) return;
      if (b.hashed) tally.hashed++;
      if (outcome === 'added') counts.added++;
      else if (outcome === 'changed') {
        counts.changed++;
        if (b.input.kind === 'settlement' && !counts.settlementChanged) {
          counts.settlementChanged = true;
          this.say(gen, 'ledger: a settlement record changed; both versions are kept');
        }
      }
    }
  }

  /** Unix seconds: the latest kept time less the margin, but never before the records' start, and the start itself when nothing is kept. */
  private minTs(latestMs: number | undefined): number {
    if (latestMs === undefined || !Number.isFinite(latestMs)) return RECORDS_START_MIN_TS;
    return Math.max(RECORDS_START_MIN_TS, Math.floor((latestMs - this.marginMs) / 1000));
  }
}

interface Counts {
  added: number;
  changed: number;
  settlementChanged: boolean;
}

function failureLine(list: ListName): string {
  return `ledger: could not read ${list} from Kalshi; trying again next hour`;
}

function unreadableLine(n: number, list: ListName): string {
  return `ledger: ${n} ${list} items could not be read`;
}

function hashedLine(n: number, list: ListName): string {
  return `ledger: ${n} ${list} items had no usual identity; kept under a hash of their text`;
}

/** What one list's reading counts, for its lines: items that could not be read, and items kept under a hash of their text. */
interface Tally {
  unreadable: number;
  hashed: number;
}

/** The ledger store's refusal of a malformed record (ledger-store.ts). */
const BAD_RECORD = 'a record could not be read';

/** An item made into its record, and whether its key is a hash (it lacked its usual identity fields). */
interface Built {
  input: LedgerRecordInput;
  hashed: boolean;
}

/** Writes the timed items oldest first, then the untimed ones, each group in the order received. */
function oldestFirst(items: Built[]): Built[] {
  const timed = items.filter((b) => b.input.recordTimeMs !== undefined);
  const untimed = items.filter((b) => b.input.recordTimeMs === undefined);
  timed.sort((a, b) => a.input.recordTimeMs! - b.input.recordTimeMs!);
  return [...timed, ...untimed];
}

function safely<T>(f: () => T | undefined): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

function asObject(item: unknown): Record<string, unknown> | undefined {
  return typeof item === 'object' && item !== null && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
}

/** How one list's items become records: the key from the usual identity fields (undefined when one is missing), and the record time. */
interface Spec {
  kind: RecordKind;
  subaccount?: number;
  keyOf(o: Record<string, unknown>): string | undefined;
  timeOf(o: Record<string, unknown>): number | undefined;
}

function settlementSpec(subaccount: number): Spec {
  return {
    kind: 'settlement',
    subaccount,
    keyOf: (o) => (nonEmptyString(o.ticker) && nonEmptyString(o.settled_time) ? `${subaccount}|${o.ticker}|${o.settled_time}` : undefined),
    timeOf: (o) => parseTime(o.settled_time),
  };
}

/** Deposits and withdrawals (`id`) and the two transfer lists (`transfer_id`): `created_ts` is in seconds. */
function idTimeSpec(kind: RecordKind, idField: 'id' | 'transfer_id'): Spec {
  return { kind, keyOf: (o) => (nonEmptyString(o[idField]) ? (o[idField] as string) : undefined), timeOf: (o) => secondsToMs(o.created_ts) };
}

const CREDIT_SPEC: Spec = {
  kind: 'credit',
  keyOf: (o) => (nonEmptyString(o.credit_id) ? o.credit_id : undefined),
  timeOf: (o) => parseTime(o.created_time),
};

/**
 * Makes an item into its record, as received (its JSON). An item without its usual identity fields is kept under the key
 * `hash:<sha256 of its JSON>`. A record time below 0 (Go's zero time) is left off. Undefined when the item has no JSON.
 */
function buildInput(item: unknown, spec: Spec, receivedAtMs: number): Built | undefined {
  const raw = JSON.stringify(item);
  if (typeof raw !== 'string') return undefined;
  const o = asObject(item);
  const usual = o ? spec.keyOf(o) : undefined;
  const key = usual ?? `hash:${createHash('sha256').update(raw).digest('hex')}`;
  const input: LedgerRecordInput = { kind: spec.kind, key, ...(spec.subaccount !== undefined ? { subaccount: spec.subaccount } : {}), receivedAtMs, raw };
  const time = o ? spec.timeOf(o) : undefined;
  if (time !== undefined && time >= 0) input.recordTimeMs = time;
  return { input, hashed: usual === undefined };
}
