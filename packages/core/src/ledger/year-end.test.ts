import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReadAuth } from '../kalshi/client';
import type { RecordsPageLike } from './account-records';
import type { AddRecordResult, FillBrief, LedgerRecordInput, RecordKind, StoredRecord } from './types';
import { FIRST_YEAR, YearEnd, yearEndMs, type YearEndClient, type YearEndLedger, type YearEndOptions } from './year-end';

// The year-end reader against a fake client, a fake ledger and fake timers: everything here is synthetic.

const MARK = 'ZZ-MARKER-7731';
const AUTH = { signer: {}, keyId: 'synthetic-key' } as unknown as ReadAuth;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const NOT_READY = 'the ledger is not ready';
const YE = yearEndMs(2026);

type Pages = Array<RecordsPageLike | Error>;
const none: Pages = [{ items: [], cursor: '' }];

class FakeClient implements YearEndClient {
  positions: Record<number, Pages> = {};
  settlements: Record<number, Pages> = {};
  markets: Record<string, Record<string, unknown> | Error> = {};
  candles: Record<string, Record<string, unknown> | undefined | Error> = {};
  hold?: Promise<void>;
  /** What Kalshi lists (the real client's list includes 0). */
  listed: number[] = [0];
  listError?: Error;
  subaccountNumbers = vi.fn(async (_a: ReadAuth) => {
    if (this.listError) throw this.listError;
    return this.listed;
  });
  positionsPage = vi.fn(async (_a: ReadAuth, q: { subaccount: number; cursor?: string }) => {
    if (this.hold) await this.hold;
    return this.serve(this.positions[q.subaccount] ?? none, q.cursor);
  });
  settlementsPage = vi.fn(async (_a: ReadAuth, q: { subaccount: number; minTs?: number; cursor?: string }) =>
    this.serve(this.settlements[q.subaccount] ?? none, q.cursor),
  );
  marketRaw = vi.fn(async (ticker: string) => {
    const m = this.markets[ticker] ?? { ticker, last_price: 50, note: MARK };
    if (m instanceof Error) throw m;
    return m;
  });
  minuteCandleRaw = vi.fn(async (ticker: string, _endTs: number) => {
    const c = ticker in this.candles ? this.candles[ticker] : { ticker, close: 51, note: MARK };
    if (c instanceof Error) throw c;
    return c;
  });
  private serve(pages: Pages, cursor: string | undefined): RecordsPageLike {
    const page = pages[cursor ? Number(cursor.slice(1)) : 0] ?? { items: [], cursor: '' };
    if (page instanceof Error) throw page;
    return { items: page.items, cursor: page.cursor };
  }
}

class FakeLedger implements YearEndLedger {
  ready = true;
  subaccounts = [0];
  fills: FillBrief[] = [];
  store = new Map<string, StoredRecord[]>();
  added: LedgerRecordInput[] = [];
  /** Throws on the n-th addRecord (1-based). */
  failAt?: { n: number; error: Error };
  versionsError?: Error;
  isReady = vi.fn(() => this.ready);
  fillSubaccounts = vi.fn(async () => this.subaccounts);
  fillsSince = vi.fn(async (_fromMs: number) => this.fills);
  getRecordVersions = vi.fn(async (kind: RecordKind, key: string) => {
    if (this.versionsError) throw this.versionsError;
    return this.store.get(`${kind}|${key}`) ?? [];
  });
  addRecord = vi.fn(async (input: LedgerRecordInput): Promise<AddRecordResult> => {
    const n = this.added.length + 1;
    this.added.push(input);
    if (this.failAt && this.failAt.n === n) throw this.failAt.error;
    this.store.set(`${input.kind}|${input.key}`, [{ kind: input.kind, key: input.key, environment: 'production', receivedAtMs: input.receivedAtMs, raw: input.raw }]);
    return 'added';
  });
  hasSummary(year: number): void {
    this.store.set(`year-end|${year}|summary`, [{ kind: 'year-end', key: `${year}|summary`, environment: 'production', receivedAtMs: 0, raw: '{}' }]);
  }
}

let client: FakeClient;
let ledger: FakeLedger;
let lines: string[];
let auth: ReadAuth | undefined;
let authCalls: number;
let clock: number;

function make(over: Partial<YearEndOptions> = {}): YearEnd {
  return new YearEnd({
    client,
    ledger,
    auth: () => {
      authCalls++;
      return auth;
    },
    log: (l) => lines.push(l),
    now: () => clock,
    ...over,
  });
}

const position = (ticker: string): Record<string, unknown> => ({ ticker, position: 5, note: MARK });
const rec = (key: string): Record<string, unknown> => {
  const r = ledger.added.find((a) => a.key === key);
  if (!r) throw new Error('no record');
  return JSON.parse(r.raw) as Record<string, unknown>;
};

beforeEach(() => {
  vi.useFakeTimers();
  client = new FakeClient();
  ledger = new FakeLedger();
  lines = [];
  auth = AUTH;
  authCalls = 0;
  clock = YE + MINUTE;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('yearEndMs', () => {
  it('is 23:59 on 31 December US Eastern (UTC-5) for 2026, 2027 and 2030', () => {
    expect(new Date(yearEndMs(2026)).toISOString()).toBe('2027-01-01T04:59:00.000Z');
    expect(new Date(yearEndMs(2027)).toISOString()).toBe('2028-01-01T04:59:00.000Z');
    expect(new Date(yearEndMs(2030)).toISOString()).toBe('2031-01-01T04:59:00.000Z');
  });

  it('reads as 23:59 on 31 December in America/New_York, for several years including a leap year', () => {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    for (const y of [2026, 2027, 2028, 2030, 2035]) {
      const p = Object.fromEntries(f.formatToParts(new Date(yearEndMs(y))).map((x) => [x.type, x.value]));
      expect([p.year, p.month, p.day, p.hour, p.minute]).toEqual([String(y), '12', '31', '23', '59']);
    }
  });
});

describe('the schedule', () => {
  beforeEach(() => {
    ledger.hasSummary(2025);
  });

  it('checks after the first delay, then every hour', async () => {
    vi.setSystemTime(YE - 5 * 24 * HOUR);
    const y = make({ now: undefined });
    y.start();
    await vi.advanceTimersByTimeAsync(89_999);
    expect(authCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(authCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(authCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(authCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(authCalls).toBe(3);
    y.stop();
  });

  it('uses the given first delay and interval', async () => {
    vi.setSystemTime(YE - 5 * 24 * HOUR);
    const y = make({ now: undefined, firstDelayMs: 1000, checkEveryMs: 5000 });
    y.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(authCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(authCalls).toBe(2);
    y.stop();
  });

  it('sets the precise timer only when the year end is less than an hour away, and records at the year end itself', async () => {
    vi.setSystemTime(YE - 2 * HOUR);
    const y = make({ now: undefined });
    y.start();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(authCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(1); // the hourly interval only
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(authCalls).toBe(2);
    expect(vi.getTimerCount()).toBe(2); // the interval and the precise timer, now under an hour away
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    await vi.advanceTimersByTimeAsync(YE - Date.now());
    expect(Date.now()).toBe(YE);
    expect(authCalls).toBe(3);
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A', '2026|summary']);
    expect(rec('2026|summary').late).toBe(false);
    y.stop();
  });

  it('does not run two checks at once', async () => {
    let release!: () => void;
    client.hold = new Promise<void>((r) => (release = r));
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    const y = make();
    const a = y.check();
    const b = y.check();
    await vi.advanceTimersByTimeAsync(0);
    release();
    await Promise.all([a, b]);
    expect(client.positionsPage).toHaveBeenCalledTimes(1);
    expect(ledger.added).toHaveLength(2);
  });

  it('stop() ends the timers and a run in flight writes and says nothing more', async () => {
    vi.setSystemTime(YE - 5 * 24 * HOUR);
    const y = make({ now: undefined });
    y.start();
    y.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(authCalls).toBe(0);

    let release!: () => void;
    client.hold = new Promise<void>((r) => (release = r));
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    clock = YE + MINUTE;
    const z = make();
    const p = z.check();
    await vi.advanceTimersByTimeAsync(0);
    z.stop();
    release();
    await p;
    expect(ledger.added).toHaveLength(0);
    expect(lines).toEqual([]);
  });

  it('arms the precise timer at the start, so a year end under an interval away is checked at the year end', async () => {
    vi.setSystemTime(YE - 10_000);
    const y = make({ now: () => Date.now(), firstDelayMs: 10 * HOUR, checkEveryMs: HOUR });
    y.start();
    expect(vi.getTimerCount()).toBe(2); // the first timer and the precise timer
    await vi.advanceTimersByTimeAsync(10_000);
    expect(authCalls).toBe(1);
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|summary']);
    y.stop();
  });

  it('stop() clears the running interval and the precise timer', async () => {
    vi.setSystemTime(YE - 10_000);
    const y = make({ now: undefined, firstDelayMs: 1000, checkEveryMs: HOUR });
    y.start();
    await vi.advanceTimersByTimeAsync(1000); // the first check ran: the interval runs and the precise timer is armed
    expect(authCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(2);
    y.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(authCalls).toBe(1);
    expect(ledger.added).toEqual([]);
  });

  it('a run stopped while reading no positions writes no summary and says nothing', async () => {
    let release!: () => void;
    client.hold = new Promise<void>((r) => (release = r));
    const z = make();
    const p = z.check();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.positionsPage).toHaveBeenCalledTimes(1);
    z.stop();
    release();
    await p;
    expect(ledger.added).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('a run that fails after stop() says nothing and writes nothing', async () => {
    let fail!: (e: Error) => void;
    client.hold = new Promise<void>((_, rej) => (fail = rej));
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    const z = make();
    const p = z.check();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.positionsPage).toHaveBeenCalledTimes(1);
    z.stop();
    fail(new Error(MARK));
    await p;
    expect(lines).toEqual([]);
    expect(ledger.added).toEqual([]);
  });
});

describe('nothing to do', () => {
  it('does nothing when the clock is not a number', async () => {
    for (const bad of [NaN, Infinity]) {
      clock = bad;
      await make().check();
    }
    expect(ledger.getRecordVersions).not.toHaveBeenCalled();
    expect(client.positionsPage).not.toHaveBeenCalled();
    expect(ledger.added).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('does nothing without a read key', async () => {
    auth = undefined;
    await make().check();
    expect(ledger.getRecordVersions).not.toHaveBeenCalled();
    expect(client.positionsPage).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('does nothing when the ledger is not ready', async () => {
    ledger.ready = false;
    await make().check();
    expect(ledger.getRecordVersions).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('does nothing when the year summary exists', async () => {
    ledger.hasSummary(2026);
    await make().check();
    expect(ledger.getRecordVersions).toHaveBeenCalledWith('year-end', '2026|summary');
    expect(client.positionsPage).not.toHaveBeenCalled();
    expect(ledger.added).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('records only the most recent year end, never older ones', async () => {
    clock = Date.UTC(2028, 5, 1);
    await make().check();
    expect(ledger.getRecordVersions).toHaveBeenCalledTimes(1);
    expect(ledger.getRecordVersions).toHaveBeenCalledWith('year-end', '2027|summary');
    expect(ledger.added.every((a) => a.key.startsWith('2027|'))).toBe(true);
    expect(rec('2027|summary').late).toBe(true);
  });

  it('takes the previous year just before the year end, and the new one at it', async () => {
    clock = yearEndMs(2027) - 1;
    await make().check();
    expect(ledger.getRecordVersions).toHaveBeenLastCalledWith('year-end', '2026|summary');
    ledger.getRecordVersions.mockClear();
    clock = yearEndMs(2027);
    await make().check();
    expect(ledger.getRecordVersions).toHaveBeenLastCalledWith('year-end', '2027|summary');
  });

  it('records no year end before 2026, when the ledger began, but still arms the timer for 2026', async () => {
    clock = YE - 1; // 2025's end has passed, 2026's hasn't
    await make().check();
    expect(ledger.getRecordVersions).not.toHaveBeenCalled();
    expect(ledger.added).toEqual([]);
    expect(FIRST_YEAR).toBe(2026);
  });
});

describe('on time', () => {
  it('records each subaccount\'s positions with their markets over all pages, and the summary last', async () => {
    ledger.subaccounts = [0, 3];
    client.positions[0] = [
      { items: [position('SYN-A')], cursor: 'p1' },
      { items: [position('SYN-B')], cursor: '' },
    ];
    client.positions[3] = [{ items: [position('SYN-C')], cursor: '' }];
    clock = YE + 2 * MINUTE;
    await make().check();
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A', '2026|0|SYN-B', '2026|3|SYN-C', '2026|summary']);
    expect(client.positionsPage.mock.calls.map((c) => [c[1].subaccount, c[1].cursor])).toEqual([
      [0, undefined],
      [0, 'p1'],
      [3, undefined],
    ]);
    expect(client.marketRaw.mock.calls.map((c) => c[0])).toEqual(['SYN-A', 'SYN-B', 'SYN-C']);
    const first = added(0);
    expect(first.kind).toBe('year-end');
    expect(first.subaccount).toBe(0);
    expect(first.recordTimeMs).toBe(YE);
    expect(first.receivedAtMs).toBe(clock);
    expect(rec('2026|3|SYN-C')).toEqual({
      year: 2026,
      late: false,
      takenAtMs: clock,
      subaccount: 3,
      positionsReadAtMs: clock,
      position: position('SYN-C'),
      market: { ticker: 'SYN-C', last_price: 50, note: MARK },
    });
    const summary = added(3);
    expect(summary.subaccount).toBeUndefined();
    expect(summary.recordTimeMs).toBe(YE);
    expect(JSON.parse(summary.raw)).toEqual({ year: 2026, late: false, takenAtMs: clock, positions: 3, subaccounts: [0, 3] });
    expect(lines).toEqual(['ledger: the year-end values for 2026 are recorded (3 positions)']);
  });

  it('skips an item without a ticker', async () => {
    client.positions[0] = [{ items: [position('SYN-A'), { position: 1 }, { ticker: '' }, position('SYN-B')], cursor: '' }];
    await make().check();
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A', '2026|0|SYN-B', '2026|summary']);
    expect(rec('2026|summary').positions).toBe(2);
    expect(lines).toEqual(['ledger: the year-end values for 2026 are recorded (2 positions)']);
  });

  it('fails the run, with no summary, when a market read fails: no position is recorded with no price', async () => {
    client.positions[0] = [{ items: [position('SYN-A'), position('SYN-B')], cursor: '' }];
    client.markets['SYN-B'] = new Error(MARK);
    await make().check();
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A']);
    expect(ledger.store.has('year-end|2026|summary')).toBe(false);
    expect(lines).toEqual(['ledger: the year-end values for 2026 could not be read; trying again later']);
  });

  it('tries a failed run again every 30 seconds while the window is open, then the late path takes over', async () => {
    vi.setSystemTime(YE + 10_000);
    const y = make({ now: () => Date.now(), firstDelayMs: 1, checkEveryMs: 10 * HOUR });
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.markets['SYN-A'] = new Error(MARK);
    y.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.marketRaw).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(client.marketRaw).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // 40 s after the year end: on time
    expect(client.marketRaw).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000); // 70 s: on time
    expect(client.marketRaw).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30_000); // 100 s: on time
    expect(client.marketRaw).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(30_000); // 130 s: more than 2 minutes after, so late, and no market is read
    expect(client.marketRaw).toHaveBeenCalledTimes(4);
    expect(rec('2026|summary').late).toBe(true);
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A', '2026|summary']);
    expect(lines.at(-1)).toBe('ledger: the year-end values for 2026 are recorded late (1 markets)');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(client.positionsPage).toHaveBeenCalledTimes(5); // no more tries once done
    y.stop();
  });

  it('retries a failed on-time run, which then succeeds on time', async () => {
    vi.setSystemTime(YE + 5_000);
    const y = make({ now: () => Date.now(), firstDelayMs: 1, checkEveryMs: 10 * HOUR });
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.markets['SYN-A'] = new Error(MARK);
    y.start();
    await vi.advanceTimersByTimeAsync(1);
    client.markets['SYN-A'] = { ticker: 'SYN-A', last_price: 9 };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rec('2026|0|SYN-A').market).toEqual({ ticker: 'SYN-A', last_price: 9 });
    expect(rec('2026|summary').late).toBe(false);
    y.stop();
  });

  it('stops retrying when stopped', async () => {
    vi.setSystemTime(YE + 5_000);
    const y = make({ now: () => Date.now(), firstDelayMs: 1, checkEveryMs: 10 * HOUR });
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.markets['SYN-A'] = new Error(MARK);
    y.start();
    await vi.advanceTimersByTimeAsync(1);
    y.stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(client.marketRaw).toHaveBeenCalledTimes(1);
  });

  it('records when each subaccount had its positions read, with each record', async () => {
    ledger.subaccounts = [0, 1];
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.positions[1] = [{ items: [position('SYN-B')], cursor: '' }];
    client.positionsPage.mockImplementation(async (_a, q) => {
      clock += 7;
      return { items: (client.positions[q.subaccount]?.[0] as RecordsPageLike).items, cursor: '' };
    });
    const start = clock;
    await make().check();
    expect(rec('2026|0|SYN-A').positionsReadAtMs).toBe(start + 7);
    expect(rec('2026|1|SYN-B').positionsReadAtMs).toBe(start + 14);
    expect(rec('2026|0|SYN-A').takenAtMs).toBe(start);
  });

  it('covers the union of the ledger and Kalshi subaccounts, ascending, and says so in the summary', async () => {
    ledger.subaccounts = [3, 0];
    client.listed = [0, 1, 3];
    client.positions[1] = [{ items: [position('SYN-B')], cursor: '' }];
    await make().check();
    expect(client.positionsPage.mock.calls.map((c) => c[1].subaccount)).toEqual([0, 1, 3]);
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|1|SYN-B', '2026|summary']);
    expect(rec('2026|summary').subaccounts).toEqual([0, 1, 3]);
  });

  it('fails the run, with nothing written, when the subaccount listing fails', async () => {
    client.listError = new Error(MARK);
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    await make().check();
    expect(client.positionsPage).not.toHaveBeenCalled();
    expect(ledger.added).toEqual([]);
    expect(lines).toEqual(['ledger: the year-end values for 2026 could not be read; trying again later']);
  });

  it('records a summary of 0 positions when none are held', async () => {
    await make().check();
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|summary']);
    expect(lines).toEqual(['ledger: the year-end values for 2026 are recorded (0 positions)']);
  });

  it('is on time up to 2 minutes after the year end, and late after', async () => {
    clock = YE + 2 * MINUTE;
    await make().check();
    expect(rec('2026|summary').late).toBe(false);
    ledger.added = [];
    ledger.store.clear();
    clock = YE + 2 * MINUTE + 1;
    await make().check();
    expect(rec('2026|summary').late).toBe(true);
  });
});

describe('late', () => {
  const fill = (tradeId: string, ticker: string, subaccount: number): FillBrief => ({ tradeId, ticker, subaccount, tsMs: YE + 2 * MINUTE });

  it('records positions now, fills since and settled since per market, with the year\'s last minute candle', async () => {
    clock = YE + 11 * MINUTE;
    ledger.subaccounts = [0, 2];
    client.listed = [0, 2];
    client.positions[0] = [
      { items: [position('SYN-A')], cursor: 'p1' },
      { items: [position('SYN-B')], cursor: '' },
    ];
    client.settlements[0] = [{ items: [{ ticker: 'SYN-E', note: MARK }], cursor: '' }];
    ledger.fills = [fill('t1', 'SYN-C', 0), fill('t2', 'SYN-A', 0), fill('t3', 'SYN-D', 2), fill('t4', 'SYN-C', 0)];
    client.candles['SYN-B'] = undefined;
    await make().check();

    expect(ledger.fillsSince).toHaveBeenCalledWith(YE);
    expect(client.settlementsPage.mock.calls.map((c) => c[1].minTs)).toEqual([Math.floor(YE / 1000), Math.floor(YE / 1000)]);
    expect(client.minuteCandleRaw.mock.calls.map((c) => c[1])).toEqual(Array(5).fill((YE + MINUTE) / 1000));
    expect(ledger.added.map((a) => a.key)).toEqual([
      '2026|0|SYN-A',
      '2026|0|SYN-B',
      '2026|0|SYN-E',
      '2026|0|SYN-C',
      '2026|2|SYN-D',
      '2026|summary',
    ]);
    expect(added(0).recordTimeMs).toBe(YE);
    expect(added(0).subaccount).toBe(0);
    expect(rec('2026|0|SYN-A')).toEqual({
      year: 2026,
      late: true,
      takenAtMs: clock,
      subaccount: 0,
      positionsReadAtMs: clock,
      positionNow: position('SYN-A'),
      fillsSince: [fill('t2', 'SYN-A', 0)],
      settledSince: false,
      candle: { ticker: 'SYN-A', close: 51, note: MARK },
    });
    expect(rec('2026|0|SYN-B').candle).toBeNull();
    expect(rec('2026|0|SYN-C').positionNow).toBeNull();
    expect(rec('2026|0|SYN-C').fillsSince).toEqual([fill('t1', 'SYN-C', 0), fill('t4', 'SYN-C', 0)]);
    expect(rec('2026|0|SYN-E')).toMatchObject({ positionNow: null, fillsSince: [], settledSince: true });
    expect(rec('2026|2|SYN-D')).toMatchObject({ subaccount: 2, positionNow: null, fillsSince: [fill('t3', 'SYN-D', 2)], settledSince: false });
    expect(JSON.parse(added(5).raw)).toEqual({ year: 2026, late: true, takenAtMs: clock, markets: 5, fillsSince: 4, candleErrors: 0, subaccounts: [0, 2] });
    expect(lines).toEqual(['ledger: the year-end values for 2026 are recorded late (5 markets)']);
  });

  it('stamps every late record and the summary: kind year-end, the year end as the record time, the time taken as the received time', async () => {
    clock = YE + 11 * MINUTE;
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    ledger.fills = [fill('t1', 'SYN-C', 0)];
    await make().check();
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A', '2026|0|SYN-C', '2026|summary']);
    for (const a of ledger.added) {
      expect(a.kind).toBe('year-end');
      expect(a.recordTimeMs).toBe(YE);
      expect(a.receivedAtMs).toBe(clock);
    }
    expect(added(0).subaccount).toBe(0);
    expect(added(2).subaccount).toBeUndefined();
    expect(ledger.store.has('year-end|2026|summary')).toBe(true);
  });

  it('dates each subaccount\'s positions by when they were read, not by the time taken', async () => {
    clock = YE + HOUR;
    ledger.subaccounts = [0, 1];
    client.listed = [0, 1];
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.positions[1] = [{ items: [position('SYN-B')], cursor: '' }];
    client.positionsPage.mockImplementation(async (_a, q) => {
      clock += 7;
      return { items: (client.positions[q.subaccount]?.[0] as RecordsPageLike).items, cursor: '' };
    });
    const start = clock;
    await make().check();
    expect(rec('2026|0|SYN-A')).toMatchObject({ late: true, takenAtMs: start, positionsReadAtMs: start + 7 });
    expect(rec('2026|1|SYN-B')).toMatchObject({ late: true, takenAtMs: start, positionsReadAtMs: start + 14 });
  });

  it('reads the settlements over all pages, passing the cursor on', async () => {
    clock = YE + HOUR;
    client.settlements[0] = [
      { items: [{ ticker: 'SYN-E' }], cursor: 'p1' },
      { items: [{ ticker: 'SYN-F' }], cursor: '' },
    ];
    await make().check();
    expect(client.settlementsPage.mock.calls.map((c) => c[1].cursor)).toEqual([undefined, 'p1']);
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-E', '2026|0|SYN-F', '2026|summary']);
    expect(rec('2026|0|SYN-F').settledSince).toBe(true);
  });

  it('takes the first of a repeated held position', async () => {
    clock = YE + HOUR;
    client.positions[0] = [{ items: [{ ticker: 'SYN-A', position: 1 }, { ticker: 'SYN-A', position: 2 }], cursor: '' }];
    await make().check();
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A', '2026|summary']);
    expect(rec('2026|0|SYN-A').positionNow).toEqual({ ticker: 'SYN-A', position: 1 });
  });

  it('records a summary of 0 markets when nothing was held, traded or settled', async () => {
    clock = YE + HOUR;
    await make().check();
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|summary']);
    expect(rec('2026|summary')).toEqual({ year: 2026, late: true, takenAtMs: clock, markets: 0, fillsSince: 0, candleErrors: 0, subaccounts: [0] });
    expect(lines).toEqual(['ledger: the year-end values for 2026 are recorded late (0 markets)']);
  });

  it('fails the run (to try again) when a candle read fails', async () => {
    clock = YE + HOUR;
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.candles['SYN-A'] = new Error(MARK);
    await make().check();
    expect(ledger.added).toEqual([]);
    expect(lines).toEqual(['ledger: the year-end values for 2026 could not be read; trying again later']);
  });

  it('reads the fills after the positions of every subaccount', async () => {
    clock = YE + HOUR;
    const order: string[] = [];
    client.positionsPage.mockImplementation(async (_a, q) => {
      order.push(`positions${q.subaccount}`);
      return { items: [], cursor: '' };
    });
    ledger.fillsSince.mockImplementation(async () => {
      order.push('fills');
      return [];
    });
    ledger.subaccounts = [0, 1];
    await make().check();
    expect(order).toEqual(['positions0', 'positions1', 'fills']);
  });

  it('writes a market with an unreadable candle with candleError only after three failed late runs', async () => {
    clock = YE + HOUR;
    client.positions[0] = [{ items: [position('SYN-A'), position('SYN-B')], cursor: '' }];
    client.candles['SYN-A'] = new Error(MARK);
    const y = make();
    for (let i = 0; i < 3; i++) {
      await y.check();
      expect(ledger.store.has('year-end|2026|summary')).toBe(false);
      expect(lines.at(-1)).toBe('ledger: the year-end values for 2026 could not be read; trying again later');
    }
    expect(lines).toHaveLength(3);
    expect(ledger.added).toEqual([]);
    await y.check();
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A', '2026|0|SYN-B', '2026|summary']);
    expect(rec('2026|0|SYN-A')).toMatchObject({ candle: null, candleError: true });
    expect(rec('2026|0|SYN-B').candleError).toBeUndefined();
    expect(rec('2026|0|SYN-B').candle).not.toBeNull();
    expect(rec('2026|summary').candleErrors).toBe(1);
    expect(lines.at(-1)).toBe('ledger: the year-end values for 2026 are recorded late (2 markets)');
  });

  it('counts failed late runs per year: a new year starts again at none', async () => {
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.candles['SYN-A'] = new Error(MARK);
    const y = make();
    clock = YE + HOUR;
    for (let i = 0; i < 3; i++) await y.check();
    clock = yearEndMs(2027) + HOUR;
    await y.check();
    expect(ledger.added).toEqual([]);
    expect(lines).toHaveLength(4);
  });
});

describe('failures', () => {
  it('says so once and tries again next time, which finishes the year', async () => {
    client.positions[0] = [
      { items: [position('SYN-A')], cursor: 'p1' },
      new Error(MARK),
    ];
    client.positions[1] = [{ items: [position('SYN-B')], cursor: 'p1' }, new Error(MARK)];
    ledger.subaccounts = [0, 1];
    const y = make();
    await y.check();
    expect(lines).toEqual(['ledger: the year-end values for 2026 could not be read; trying again later']);
    expect(ledger.store.has('year-end|2026|summary')).toBe(false);

    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.positions[1] = [{ items: [position('SYN-B')], cursor: '' }];
    lines.length = 0;
    clock += 30_000;
    await y.check();
    expect(lines).toEqual(['ledger: the year-end values for 2026 are recorded (2 positions)']);
    expect(ledger.store.has('year-end|2026|summary')).toBe(true);
  });

  it('is done again as a late run when the retry comes more than 2 minutes after', async () => {
    client.positions[0] = [new Error(MARK)];
    const y = make();
    await y.check();
    expect(lines).toHaveLength(1);
    client.positions[0] = none;
    lines.length = 0;
    clock = YE + HOUR;
    await y.check();
    expect(lines).toEqual(['ledger: the year-end values for 2026 are recorded late (0 markets)']);
  });

  it('says so when a ledger write fails, and leaves no summary', async () => {
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    ledger.failAt = { n: 1, error: new Error(MARK) };
    await make().check();
    expect(lines).toEqual(['ledger: the year-end values for 2026 could not be read; trying again later']);
    expect(ledger.added.map((a) => a.key)).toEqual(['2026|0|SYN-A']);
  });

  it('says so when the ledger cannot be queried', async () => {
    ledger.versionsError = new Error(MARK);
    await make().check();
    expect(lines).toEqual(['ledger: the year-end values for 2026 could not be read; trying again later']);
  });

  it('ends quietly on a not-ready rejection, from the query or a write', async () => {
    ledger.versionsError = new Error(NOT_READY);
    await make().check();
    expect(lines).toEqual([]);

    ledger.versionsError = undefined;
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    ledger.failAt = { n: 1, error: new Error(NOT_READY) };
    await make().check();
    expect(lines).toEqual([]);
    expect(ledger.added).toHaveLength(1);
  });

  it('survives a throwing log, a throwing key lookup and a throwing clock', async () => {
    await make({
      log: () => {
        throw new Error(MARK);
      },
    }).check();
    expect(ledger.store.has('year-end|2026|summary')).toBe(true);
    await expect(
      make({
        auth: () => {
          throw new Error(MARK);
        },
      }).check(),
    ).resolves.toBeUndefined();
    await expect(
      make({
        now: () => {
          throw new Error(MARK);
        },
      }).check(),
    ).resolves.toBeUndefined();
  });
});

describe('the precise timer', () => {
  const summary = (year: number): StoredRecord => ({ kind: 'year-end', key: `${year}|summary`, environment: 'production', receivedAtMs: 0, raw: '{}' });

  it('runs once more when it fires while a check is in flight and the year to record changed', async () => {
    const YE27 = yearEndMs(2027);
    vi.setSystemTime(YE27 - 10_000);
    const y = make({ now: () => Date.now(), firstDelayMs: 10 * HOUR, checkEveryMs: HOUR });
    y.start(); // arms the precise timer, 10 seconds ahead
    let slow!: () => void;
    ledger.getRecordVersions.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (slow = r));
      return [summary(2026)];
    });
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    const p = y.check(); // 2026 is done, but the check is slow
    await vi.advanceTimersByTimeAsync(10_000); // the precise timer fires while it is in flight
    expect(ledger.getRecordVersions).toHaveBeenCalledTimes(1);
    expect(client.positionsPage).not.toHaveBeenCalled();
    slow();
    await p;
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.getRecordVersions).toHaveBeenLastCalledWith('year-end', '2027|summary');
    expect(ledger.added.map((a) => a.key)).toEqual(['2027|0|SYN-A', '2027|summary']);
    expect(rec('2027|summary').late).toBe(false);
    y.stop();
  });

  it('does not run again after a check in flight when the year is the same and the window is closed', async () => {
    vi.setSystemTime(YE + HOUR);
    const y = make({ now: () => Date.now(), firstDelayMs: 10 * HOUR, checkEveryMs: 10 * HOUR });
    y.start();
    let slow!: () => void;
    ledger.getRecordVersions.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (slow = r));
      return [summary(2026)];
    });
    const p = y.check();
    await vi.advanceTimersByTimeAsync(0);
    (y as unknown as { wake(): void }).wake();
    slow();
    await p;
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.getRecordVersions).toHaveBeenCalledTimes(1);
    y.stop();
  });

  it('runs once more after a check in flight when the year changed, though the window is closed', async () => {
    clock = YE + HOUR;
    const y = make({ firstDelayMs: 10 * HOUR, checkEveryMs: 10 * HOUR });
    y.start();
    let slow!: () => void;
    ledger.getRecordVersions.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (slow = r));
      return [summary(2026)];
    });
    const p = y.check();
    await vi.advanceTimersByTimeAsync(0);
    (y as unknown as { wake(): void }).wake();
    clock = yearEndMs(2027) + HOUR; // a new year, long past its on-time window
    slow();
    await p;
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.getRecordVersions).toHaveBeenCalledTimes(2);
    expect(ledger.getRecordVersions).toHaveBeenLastCalledWith('year-end', '2027|summary');
    y.stop();
  });

  it('runs once more after a check in flight when the on-time window is open, though the year is the same', async () => {
    clock = YE + 10_000;
    const y = make({ firstDelayMs: 10 * HOUR, checkEveryMs: 10 * HOUR });
    y.start();
    let slow!: () => void;
    ledger.getRecordVersions.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (slow = r));
      return [summary(2026)];
    });
    const p = y.check();
    await vi.advanceTimersByTimeAsync(0);
    (y as unknown as { wake(): void }).wake();
    clock = YE + 30_000;
    slow();
    await p;
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.getRecordVersions).toHaveBeenCalledTimes(2);
    expect(ledger.getRecordVersions).toHaveBeenLastCalledWith('year-end', '2026|summary');
    y.stop();
  });

  it('a failing clock after a check in flight does not reject the check', async () => {
    clock = YE + HOUR;
    let boom = false;
    const y = make({
      firstDelayMs: 10 * HOUR,
      checkEveryMs: 10 * HOUR,
      now: () => {
        if (boom) throw new Error(MARK);
        return clock;
      },
    });
    y.start();
    let slow!: () => void;
    ledger.getRecordVersions.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (slow = r));
      return [summary(2026)];
    });
    const p = y.check();
    await vi.advanceTimersByTimeAsync(0);
    (y as unknown as { wake(): void }).wake();
    boom = true;
    slow();
    await expect(p).resolves.toBeUndefined();
    expect(ledger.getRecordVersions).toHaveBeenCalledTimes(1);
    y.stop();
  });
});

describe('what is logged', () => {
  it('never carries a ticker, an amount or any record text', async () => {
    ledger.subaccounts = [0, 1];
    client.positions[0] = [{ items: [position('SYN-A')], cursor: '' }];
    client.markets['SYN-A'] = new Error(MARK);
    const y = make();
    await y.check();
    ledger.store.clear();
    clock = YE + HOUR;
    ledger.fills = [{ tradeId: MARK, ticker: 'SYN-Q', subaccount: 0, tsMs: YE + MINUTE }];
    client.candles['SYN-Q'] = new Error(MARK);
    await y.check();
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) {
      expect(l).not.toContain(MARK);
      expect(l).not.toContain('SYN-');
      expect(l).toMatch(/^ledger: the year-end values for 2026 /);
    }
  });
});

function added(i: number): LedgerRecordInput {
  const r = ledger.added[i];
  if (!r) throw new Error('no record');
  return r;
}
