/**
 * The core's ledger service (docs/ledger.md; step 6a): takes fills from the private feed (and later from REST reads) and gets each one
 * written to the ledger through its worker thread, in order, one write at a time, never losing one while the core runs.
 *
 * The queue lives in memory. The head is sent with `addFill`; it leaves the queue only once the store has answered (added, repeat, extra
 * or conflict) or has refused it for good. If the worker goes away (an unavailable or unanswered call, or its exit), or the write fails
 * for a passing reason (a full disk, a locked file, an unknown error), the head stays, the worker is started again with a growing wait,
 * and the head is sent again: the store skips an exact repeat, so a fill written just before a crash is not doubled. Only a fill the
 * store refuses for a permanent reason (the same fill would fail again) is dropped, with a line (the raw recording and step 10's REST
 * read are the way back for it); the queue goes on.
 *
 * Beside the queue (step 6b) the service passes five calls of the account-records readers to the same worker: `addRecord`,
 * `latestRecordTimeMs`, `fillSubaccounts`, `getRecordVersions` and `fillsSince` (and, step 10a, `earliestHeldMs`, `fillMarkMs` and `setFillMarkMs`; and `getFill`; and, for the page's chart markers, `marketFills`: a read of one market's newest fills in the trading account, docs/ledger.md; and, for the ledger export (Kenning's decision 66), `exportSource`: a read of every fill and the latest version of every record; and, for the records backfill, `backfillTickers`: the markets the fills name and those already settled). They are not queued and do not touch the queue, its counters or the restart logic: when the
 * service is not ready they reject at once ('the ledger is not ready'), otherwise they give the client's answer or error as it is (the
 * reader reads the same records again next hour, so a failure loses nothing; the fill path notices a dead worker on its own).
 * The daily backup's call, `backUpDaily` (step 6c), is passed the same way: a backup not made is tried again the next hour. While the
 * worker copies the file, the fills sent meanwhile wait behind it in order (the client counts their time from the backup's answer).
 * So are the committed orders' calls (step 7a): `commitOrder`, `addOrderStep`, `dayCost`, `latestLocalDate`, `openOrders`, `endedOrdersSince` (step 14), `getOrder`
 * `orderSteps` and `orderKeyFor`. Whoever commits an order (the gateway, step 9) must not send it unless the commit was answered.
 * So are the audit log's (step 9c-iii): `addAudit`, `auditRows` and `auditCount` (the audit writer queues and retries the rows).
 *
 * Nothing logged here carries a fill's ID, ticker, price, count or text: fixed phrases only.
 */
import type { PrivateFill } from '../live/private-messages';
import { LedgerClient } from './ledger-client';
import type { ExportRecord } from './ledger-export';
import type {
  AddRecordResult,
  AuditAddResult,
  AuditInput,
  AuditRow,
  CommittedOrder,
  DailyBackupResult,
  EndedOrder,
  FillBrief,
  LedgerEnvironment,
  LedgerFillInput,
  LedgerRecordInput,
  LedgerWorkerLike,
  OrderCommitInput,
  OrderCommitResult,
  OrderEvent,
  OrderStepInput,
  OrderStepResult,
  RecordKind,
  StoredFill,
  StoredRecord,
} from './types';

export type LedgerClientLike = Pick<LedgerClient, 'alive' | 'call' | 'onExit' | 'close'>;

export interface LedgerServiceOptions {
  environment: LedgerEnvironment;
  file: string;
  /** Makes the worker thread (the core passes `() => new Worker(path, { workerData: { file, environment } })`). */
  spawn: () => LedgerWorkerLike;
  log: (line: string) => void;
  now?: () => number;
  /** A test seam; defaults to LedgerClient.start. */
  startClient?: (spawn: () => LedgerWorkerLike) => Promise<LedgerClientLike>;
  /** The wait before the first retry of a start, doubling (default 1000). */
  restartBaseMs?: number;
  /** The longest wait between starts (default 60000). */
  restartMaxMs?: number;
}

export interface LedgerServiceStats {
  added: number;
  repeats: number;
  conflicts: number;
  extras: number;
  rejected: number;
  restarts: number;
}

/** The only reasons a failed start may put in the log; anything else is replaced. */
const START_REASONS: ReadonlySet<string> = new Set([
  'the ledger was given no file or environment',
  'the ledger file belongs to the other environment',
  'the ledger file is newer than this improvedbroccoli',
  'the ledger file could not be opened',
  'the ledger worker stopped',
  'the ledger did not start in time',
]);
const UNKNOWN_START_REASON = 'the ledger could not be started';

/** A call rejected with one of these means the worker is gone (or not answering), not that the store refused the fill. */
const WORKER_GONE = new Set(['the ledger is unavailable', 'the ledger did not answer']);

/** The only refusals that drop a fill: the same fill would fail again. Any other rejection is treated as passing. */
const PERMANENT = new Set([
  'a fill could not be read',
  'the ledger was asked something it does not do',
  'the ledger could not be asked',
]);

const FAILED_START_LINE_EVERY_MS = 60_000;
const WRITE_FAILED_LINE_EVERY_MS = 60_000;
/** The part of the shutdown's bound kept for closing the worker. */
const CLOSE_SHARE_MS = 1000;

export class LedgerService {
  private readonly o: LedgerServiceOptions;
  private readonly now: () => number;
  private readonly startClient: (spawn: () => LedgerWorkerLike) => Promise<LedgerClientLike>;
  private readonly baseMs: number;
  private readonly maxMs: number;

  private readonly queue: LedgerFillInput[] = [];
  private client: LedgerClientLike | undefined;
  private began = false;
  private connecting = false;
  private everReady = false;
  private nextDelayMs: number;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private lastFailLogAt: number | undefined;
  private lastWriteFailLogAt: number | undefined;
  /** Identifies the call in flight; a settled call that is no longer the current one is ignored. */
  private sendSeq = 0;
  private inFlight: number | undefined;
  /** `record` ignores new fills and `isReady` is false; the queue still drains. */
  private stopping = false;
  /** Nothing starts, sends or restarts any more. */
  private closed = false;
  private stopPromise: Promise<void> | undefined;
  private drainWaiters: Array<() => void> = [];
  private readonly counts: LedgerServiceStats = {
    added: 0,
    repeats: 0,
    conflicts: 0,
    extras: 0,
    rejected: 0,
    restarts: 0,
  };

  constructor(o: LedgerServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.startClient = o.startClient ?? ((spawn) => LedgerClient.start(spawn));
    this.baseMs = o.restartBaseMs ?? 1000;
    this.maxMs = o.restartMaxMs ?? 60_000;
    this.nextDelayMs = this.baseMs;
  }

  /** Starts the ledger's worker; a failed start is tried again with a growing wait, for ever, until `stop`. */
  begin(): void {
    if (this.began || this.stopping) return;
    this.began = true;
    this.connect();
  }

  /** Queues a fill (in order) and returns at once. After `stop` it is ignored: fills arrive only while the feed runs. */
  record(input: LedgerFillInput): void {
    if (this.stopping) return;
    let copy = input;
    try {
      copy = structuredClone(input); // a later change to the event's fill by another listener must not change the queued one
    } catch {
      // a fill is never dropped for this; the original is queued
    }
    this.queue.push(copy);
    this.pump();
  }

  /** A worker is up and alive and the service is not stopped. */
  isReady(): boolean {
    try {
      return !this.stopping && this.client !== undefined && this.client.alive;
    } catch {
      return false;
    }
  }

  /** Writes one account record (step 6b). Not queued: the reader reads the same records again next hour, so a failure here loses nothing. */
  addRecord(input: LedgerRecordInput): Promise<AddRecordResult> {
    return this.ask((client) => client.call('addRecord', structuredClone(input)) as Promise<AddRecordResult>);
  }

  latestRecordTimeMs(kind: RecordKind, subaccount?: number): Promise<number | undefined> {
    return this.ask(
      (client) =>
        (subaccount === undefined ? client.call('latestRecordTimeMs', kind) : client.call('latestRecordTimeMs', kind, subaccount)) as Promise<
          number | undefined
        >,
    );
  }

  fillSubaccounts(): Promise<number[]> {
    return this.ask((client) => client.call('fillSubaccounts') as Promise<number[]>);
  }

  /** Every kept version of one record, oldest first. */
  getRecordVersions(kind: RecordKind, key: string): Promise<StoredRecord[]> {
    return this.ask((client) => client.call('getRecordVersions', kind, key) as Promise<StoredRecord[]>);
  }

  /** The fills at or after `fromMs`, oldest first, in brief. */
  fillsSince(fromMs: number): Promise<FillBrief[]> {
    return this.ask((client) => client.call('fillsSince', fromMs) as Promise<FillBrief[]>);
  }

  /** The newest `limit` fills of one market and one account at or after `fromMs`, oldest first (a read only: the page's chart markers). */
  marketFills(ticker: string, fromMs: number, limit: number, subaccount: number): Promise<PrivateFill[]> {
    return this.ask((client) => client.call('marketFills', ticker, fromMs, limit, subaccount) as Promise<PrivateFill[]>);
  }

  /** The whole ledger for the export (Kenning's decision 66): every fill (its subaccount resolved) oldest first, and the latest version of every account record. A read only. */
  exportSource(): Promise<{ fills: PrivateFill[]; records: ExportRecord[] }> {
    return this.ask((client) => client.call('exportSource') as Promise<{ fills: PrivateFill[]; records: ExportRecord[] }>);
  }

  /** The markets the ledger's fills name (every subaccount, production rows), and those with a settlement or market-result record (the records backfill's read). Writes nothing. */
  backfillTickers(): Promise<{ held: string[]; settled: string[] }> {
    return this.ask((client) => client.call('backfillTickers') as Promise<{ held: string[]; settled: string[] }>);
  }

  /** One fill as the ledger holds it (with where it first came from), or undefined when it holds none by that trade ID. */
  getFill(tradeId: string): Promise<StoredFill | undefined> {
    return this.ask((client) => client.call('getFill', tradeId) as Promise<StoredFill | undefined>);
  }

  /** The earliest time the ledger holds a fill or an order event (step 10a), or undefined when it holds neither. */
  earliestHeldMs(): Promise<number | undefined> {
    return this.ask((client) => client.call('earliestHeldMs') as Promise<number | undefined>);
  }

  /** The fill catch-up's mark kept in the ledger (step 10a), or undefined when there is none. */
  fillMarkMs(): Promise<number | undefined> {
    return this.ask((client) => client.call('fillMarkMs') as Promise<number | undefined>);
  }

  /** Keeps the fill catch-up's mark in the ledger (step 10a). Not queued. */
  setFillMarkMs(ms: number): Promise<void> {
    return this.ask((client) => client.call('setFillMarkMs', ms) as Promise<void>);
  }

  /** Makes the daily backup when one is due (step 6c; the store decides from the backups' names, with `nowMs` the core's clock). */
  backUpDaily(nowMs: number): Promise<DailyBackupResult> {
    return this.ask((client) => client.call('backUpDaily', nowMs) as Promise<DailyBackupResult>);
  }

  /** Commits an order before it's sent (step 7a). The order must not be sent unless this resolves. */
  commitOrder(input: OrderCommitInput): Promise<OrderCommitResult> {
    return this.ask((client) => client.call('commitOrder', structuredClone(input)) as Promise<OrderCommitResult>);
  }

  /** Adds a later step to a committed order. */
  addOrderStep(input: OrderStepInput): Promise<OrderStepResult> {
    return this.ask((client) => client.call('addOrderStep', structuredClone(input)) as Promise<OrderStepResult>);
  }

  /** The day's cost for a local date, $0.000001 units, counting the given subaccount's orders only (KaDesk's decision 58 point 1). */
  dayCost(localDate: string, subaccount: number): Promise<number> {
    return this.ask((client) => client.call('dayCost', localDate, subaccount) as Promise<number>);
  }

  /** The latest local date any order was committed for. */
  latestLocalDate(): Promise<string | undefined> {
    return this.ask((client) => client.call('latestLocalDate') as Promise<string | undefined>);
  }

  /** The orders not yet done, oldest commit first. */
  openOrders(): Promise<CommittedOrder[]> {
    return this.ask((client) => client.call('openOrders') as Promise<CommittedOrder[]>);
  }

  /** The orders ended as executed or canceled since a time (Unix ms), newest end first, at most `limit`, each with whether its cancel was asked (step 14). */
  endedOrdersSince(sinceMs: number, limit: number): Promise<EndedOrder[]> {
    return this.ask((client) => client.call('endedOrdersSince', sinceMs, limit) as Promise<EndedOrder[]>);
  }

  getOrder(orderKey: string): Promise<CommittedOrder | undefined> {
    return this.ask((client) => client.call('getOrder', orderKey) as Promise<CommittedOrder | undefined>);
  }

  /** Every row of one order, oldest first. */
  orderSteps(orderKey: string): Promise<OrderEvent[]> {
    return this.ask((client) => client.call('orderSteps', orderKey) as Promise<OrderEvent[]>);
  }

  /** The key of the order whose rows first named this Kalshi order ID, or undefined (step 7b). */
  orderKeyFor(orderId: string): Promise<string | undefined> {
    return this.ask((client) => client.call('orderKeyFor', orderId) as Promise<string | undefined>);
  }

  /** Adds one row to the audit log (step 9c-iii). Not queued here: the audit writer queues and tries again. */
  addAudit(input: AuditInput): Promise<AuditAddResult> {
    let copy: AuditInput;
    try {
      copy = structuredClone(input);
    } catch {
      // a row that can't be cloned can never be written: the audit writer drops this message for good, so it must not loop on it
      return Promise.reject(new Error('the ledger could not be asked'));
    }
    return this.ask((client) => client.call('addAudit', copy) as Promise<AuditAddResult>);
  }

  /** The audit rows, oldest first, a page at a time (`afterId` and `limit` as the store takes them). */
  auditRows(afterId?: number, limit?: number): Promise<AuditRow[]> {
    return this.ask((client) => client.call('auditRows', ...this.optional(afterId, limit)) as Promise<AuditRow[]>);
  }

  auditCount(): Promise<number> {
    return this.ask((client) => client.call('auditCount') as Promise<number>);
  }

  /** The arguments given, up to the last one that is not undefined (so a call without them sends none). */
  private optional(...args: Array<number | undefined>): number[] {
    let n = args.length;
    while (n > 0 && args[n - 1] === undefined) n--;
    return args.slice(0, n) as number[];
  }

  /** One call outside the fill queue: rejected at once when the service is not ready, otherwise the client's answer or error as it is. */
  private ask<T>(send: (client: LedgerClientLike) => Promise<T>): Promise<T> {
    const client = this.client;
    if (!this.isReady() || client === undefined) return Promise.reject(new Error('the ledger is not ready'));
    try {
      return Promise.resolve(send(client));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /** The queue's length, the fill in flight included. */
  pending(): number {
    return this.queue.length;
  }

  stats(): LedgerServiceStats {
    return { ...this.counts };
  }

  /**
   * Stops taking fills, waits until the queue is empty or the drain's share of the bound passes (a worker that went away is still
   * started again meanwhile), says how many fills are left, then stops the restart timer and closes the worker with the rest of the
   * bound. The whole stop finishes within `timeoutMs`. Never rejects; a second call returns the same promise.
   */
  stop(timeoutMs = 3000): Promise<void> {
    this.stopPromise ??= this.doStop(timeoutMs).catch(() => undefined);
    return this.stopPromise;
  }

  private async doStop(timeoutMs: number): Promise<void> {
    this.stopping = true;
    const drainMs = Math.max(0, timeoutMs - CLOSE_SHARE_MS);
    const closeMs = Math.max(0, timeoutMs - drainMs);
    await this.untilDrained(drainMs);
    this.closed = true;
    const left = this.queue.length;
    if (left > 0) this.say(`ledger: ${left} fills not yet written at shutdown`);
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.inFlight = undefined;
    const client = this.client;
    this.client = undefined;
    if (client) await this.closeWithin(client, closeMs);
  }

  /** Closes the client, giving up waiting after `ms`. Never rejects. */
  private closeWithin(client: LedgerClientLike, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        Promise.resolve(client.close()).then(done, done);
      } catch {
        done(); // close never throws; a throw here must not escape either
      }
    });
  }

  private untilDrained(timeoutMs: number): Promise<void> {
    if (this.queue.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.drainWaiters.push(finish);
    });
  }

  private notifyDrained(): void {
    if (this.queue.length > 0 || this.drainWaiters.length === 0) return;
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const w of waiters) this.guard(w);
  }

  private connect(): void {
    if (this.closed || this.connecting || this.client) return;
    this.connecting = true;
    Promise.resolve()
      .then(() => this.startClient(this.o.spawn))
      .then(
        (client) => {
          this.connecting = false;
          this.guard(() => this.started(client));
        },
        (err: unknown) => {
          this.connecting = false;
          this.guard(() => this.startFailed(err));
        },
      );
  }

  private started(client: LedgerClientLike): void {
    if (this.closed) {
      this.closeQuietly(client);
      return;
    }
    let alive = false;
    try {
      client.onExit(() => this.guard(() => this.gone(client)));
      alive = client.alive;
    } catch {
      alive = false;
    }
    if (!alive) {
      // already dead at its start: a failed start, with no ready line
      this.closeQuietly(client);
      this.startFailed(new Error('the ledger worker stopped'));
      return;
    }
    this.client = client;
    this.say(this.everReady ? 'ledger: ready again' : 'ledger: ready');
    this.everReady = true;
    if (this.queue.length === 0) this.nextDelayMs = this.baseMs;
    this.pump();
  }

  private startFailed(err: unknown): void {
    const message = err instanceof Error ? err.message : '';
    const reason = START_REASONS.has(message) ? message : UNKNOWN_START_REASON;
    const t = this.now();
    if (this.lastFailLogAt === undefined || t - this.lastFailLogAt >= FAILED_START_LINE_EVERY_MS || t < this.lastFailLogAt) {
      this.lastFailLogAt = t;
      this.say(`ledger: could not start (${reason}); trying again`);
    }
    this.scheduleRestart();
  }

  /** The worker went away: the head stays queued, and a new worker is started after the wait. */
  private gone(client: LedgerClientLike): void {
    if (this.closed || client !== this.client) return;
    this.client = undefined;
    this.inFlight = undefined;
    this.counts.restarts++;
    this.say('ledger: the ledger stopped; restarting');
    this.closeQuietly(client);
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (this.closed || this.restartTimer !== undefined) return;
    const delay = this.nextDelayMs;
    this.nextDelayMs = Math.min(this.maxMs, this.nextDelayMs * 2);
    const timer = setTimeout(() => {
      this.restartTimer = undefined;
      this.guard(() => this.connect());
    }, delay);
    timer.unref?.();
    this.restartTimer = timer;
  }

  private pump(): void {
    const client = this.client;
    if (this.closed || !client || this.inFlight !== undefined || this.queue.length === 0) return;
    const head = this.queue[0]!;
    const seq = ++this.sendSeq;
    this.inFlight = seq;
    let call: Promise<unknown>;
    try {
      call = Promise.resolve(client.call('addFill', head));
    } catch (err) {
      call = Promise.reject(err);
    }
    call.then(
      (result) => this.guard(() => this.settled(seq, client, { ok: true, result })),
      (err: unknown) => this.guard(() => this.settled(seq, client, { ok: false, err })),
    );
  }

  private settled(
    seq: number,
    client: LedgerClientLike,
    outcome: { ok: true; result: unknown } | { ok: false; err: unknown },
  ): void {
    if (this.closed || this.inFlight !== seq) return; // the worker went away meanwhile; the head is sent again
    this.inFlight = undefined;
    if (outcome.ok) {
      const result = outcome.result;
      this.queue.shift();
      if (result === 'added') {
        this.counts.added++;
        this.say('ledger: a fill recorded');
      } else if (result === 'repeat') this.counts.repeats++;
      else if (result === 'extra') this.counts.extras++;
      else if (result === 'conflict') {
        this.counts.conflicts++;
        this.say('ledger: a fill differs from the one already recorded; both are kept');
      }
      this.nextDelayMs = this.baseMs;
    } else {
      const message = outcome.err instanceof Error ? outcome.err.message : undefined;
      if (message !== undefined && PERMANENT.has(message)) {
        this.queue.shift();
        this.counts.rejected++;
        this.say('ledger: a fill could not be recorded');
      } else {
        // The worker is gone, or the write failed for a passing reason (or an unknown one): the head stays and the worker is restarted.
        if (message === undefined || !WORKER_GONE.has(message)) this.sayWriteFailed();
        this.gone(client);
        return;
      }
    }
    this.notifyDrained();
    this.pump();
  }

  private sayWriteFailed(): void {
    const t = this.now();
    if (this.lastWriteFailLogAt !== undefined && t >= this.lastWriteFailLogAt && t - this.lastWriteFailLogAt < WRITE_FAILED_LINE_EVERY_MS) return;
    this.lastWriteFailLogAt = t;
    this.say('ledger: a fill could not be written yet; trying again');
  }

  private closeQuietly(client: LedgerClientLike): void {
    try {
      void Promise.resolve(client.close()).catch(() => undefined);
    } catch {
      // never escapes
    }
  }

  private say(line: string): void {
    try {
      this.o.log(line);
    } catch {
      // a failing log must not stop the ledger
    }
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch {
      // nothing escapes; keep going
    }
  }
}
