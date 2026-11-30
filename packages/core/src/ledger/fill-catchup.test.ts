import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { CutoffRead, FillReader, FillsQuery, FillsRead, RestFill } from '../kalshi/orders';
import {
  FILL_BACKOFF_MS,
  FILL_DRAIN_POLL_MS,
  FILL_DRAIN_WAIT_MS,
  FILL_EVERY_MS,
  FILL_FIRST_DELAY_MS,
  FILL_MARGIN_MS,
  FILL_MAX_PAGES,
  FILL_MIN_ROUND_GAP_MS,
  FILL_PAGE_LIMIT,
  FILL_RETRY_MS,
  FillCatchUp,
  type FillCatchUpOptions,
} from './fill-catchup';
import { RECORDS_START_MIN_TS, RECORDS_START_MS } from './records-start';
import type { LedgerFillInput } from './types';

// The fill catch-up's rounds against a fake fill reader, a fake ledger and fake timers: everything here is synthetic.

const NOW = 1_800_000_000_000;
/** Not a whole second, so the Unix-seconds `minTs` must be floored. */
const MIDNIGHT = 1_799_990_000_123;
const HELD = 1_799_000_000_000;
const CHECKED = (n: number): string => `ledger: Kalshi's fills are checked (${n} read)`;
const NOT_CHECKED = "ledger: Kalshi's fills could not be checked yet; trying again";
const UNREADABLE = 'ledger: a fill read from Kalshi could not be read; trying again';
const MARK_NOT_STORED = "ledger: the fill check's mark could not be stored; it is kept for this run";
const START_UP_NOT_GIVEN = 'ledger: the start-up check could not be given the fills';
const SNAPSHOT_NOT_TAKEN = "ledger: the start-up check's snapshot could not be taken";
const FIXED_LINES = new Set([NOT_CHECKED, UNREADABLE, MARK_NOT_STORED, START_UP_NOT_GIVEN, SNAPSHOT_NOT_TAKEN]);
/** Kalshi's clock runs this far ahead of the PC's in the tests that give the catch-up Kalshi's time. */
const OFFSET = 7000;

function rf(id: string): RestFill {
  const fill = {
    tradeId: id,
    orderId: 'ORD-1',
    ticker: 'TICK-1',
    isTaker: true,
    outcomeSide: 'yes' as const,
    yesPrice: 4000,
    count: 100,
    fee: 0,
    tsMs: NOW - 5000,
  };
  return { fill, raw: JSON.stringify({ fill_id: id }) };
}
function page(ids: string[], cursor = '', skipped = 0): FillsRead {
  return { kind: 'ok', fills: ids.map(rf), cursor, skipped };
}
const FAILED: FillsRead = { kind: 'failed', code: 'unreadable' };
const FAILED_HTTP: FillsRead = { kind: 'failed', code: 'http-error' } as unknown as FillsRead;
const CUTOFF_OLD: CutoffRead = { kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: 1 };

interface Rig {
  c: FillCatchUp;
  lines: string[];
  recorded: LedgerFillInput[];
  live: FillsQuery[];
  hist: FillsQuery[];
  liveReads: FillsRead[];
  histReads: FillsRead[];
  cutoffs: CutoffRead[];
  cutoffCalls: () => number;
  ready: { value: boolean };
  earliest: { fn: ReturnType<typeof vi.fn> };
  midnightArgs: number[];
  order: string[];
  record: Mock<(input: LedgerFillInput) => void>;
  /** What the ledger's queue holds (`pending()`), the mark it has stored, and the calls to read and set it. */
  pendingN: { value: number };
  storedMark: { fn: ReturnType<typeof vi.fn> };
  setMark: { fn: ReturnType<typeof vi.fn> };
}

/** A ledger for a test that builds its own catch-up. */
function stubLedger(record: Mock<(input: LedgerFillInput) => void>): FillCatchUpOptions['ledger'] {
  return {
    isReady: () => true,
    record,
    earliestHeldMs: async () => HELD,
    pending: () => 0,
    fillMarkMs: async () => undefined,
    setFillMarkMs: async () => undefined,
  };
}

/** Reads are served from the queues in order; an empty queue gives an empty last page / the old cutoff. */
function rig(over: Partial<FillCatchUpOptions> = {}): Rig {
  const lines: string[] = [];
  const recorded: LedgerFillInput[] = [];
  const live: FillsQuery[] = [];
  const hist: FillsQuery[] = [];
  const liveReads: FillsRead[] = [];
  const histReads: FillsRead[] = [];
  const cutoffs: CutoffRead[] = [];
  const order: string[] = [];
  const ready = { value: true };
  const earliest = { fn: vi.fn(async (): Promise<number | undefined> => HELD) };
  const midnightArgs: number[] = [];
  const pendingN = { value: 0 };
  const storedMark = { fn: vi.fn(async (): Promise<number | undefined> => undefined) };
  const setMark = { fn: vi.fn(async (_ms: number): Promise<void> => undefined) };
  let cutoffCalls = 0;
  const fills: FillReader = {
    getFills: async (q) => {
      live.push({ ...q });
      order.push('live');
      return liveReads.shift() ?? page([]);
    },
    getHistoricalFills: async (q) => {
      hist.push({ ...q });
      order.push('hist');
      return histReads.shift() ?? page([]);
    },
    historicalCutoff: async () => {
      cutoffCalls += 1;
      order.push('cutoff');
      return cutoffs.shift() ?? CUTOFF_OLD;
    },
  };
  const record = vi.fn((input: LedgerFillInput): void => {
    recorded.push(input);
  });
  const c = new FillCatchUp({
    ledger: {
      isReady: () => ready.value,
      record,
      earliestHeldMs: () => earliest.fn(),
      pending: () => pendingN.value,
      fillMarkMs: () => storedMark.fn(),
      setFillMarkMs: (ms) => setMark.fn(ms),
    },
    fills,
    log: (l) => lines.push(l),
    now: () => Date.now(),
    monotonicNow: () => Date.now(),
    localMidnight: (ms) => {
      midnightArgs.push(ms);
      return MIDNIGHT;
    },
    ...over,
  });
  return {
    c,
    lines,
    recorded,
    live,
    hist,
    liveReads,
    histReads,
    cutoffs,
    cutoffCalls: () => cutoffCalls,
    ready,
    earliest,
    midnightArgs,
    order,
    record,
    pendingN,
    storedMark,
    setMark,
  };
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};
async function firstRound(r: Rig): Promise<void> {
  r.c.start();
  await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the first round', () => {
  it('waits firstDelayMs after start and does nothing before it', async () => {
    const r = rig();
    r.c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS - 1);
    expect(r.live).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(1);
  });

  it("starts from the local midnight of the earliest held time, less the margin, in whole Unix seconds", async () => {
    const r = rig();
    await firstRound(r);
    expect(r.midnightArgs).toEqual([HELD]);
    expect(r.live).toEqual([{ minTs: Math.floor((MIDNIGHT - FILL_MARGIN_MS) / 1000), limit: FILL_PAGE_LIMIT }]);
    expect(Number.isInteger(r.live[0]?.minTs)).toBe(true);
  });

  it('reads from 10 minutes before the first day by default (the margin in literal terms)', async () => {
    const r = rig();
    await firstRound(r);
    expect(r.live[0]?.minTs).toBe(Math.floor((MIDNIGHT - 600_000) / 1000));
    expect(FILL_MARGIN_MS).toBe(600_000);
  });

  it("never reads from before the records' start: a start before it (even before 1970) reads from one second before it", async () => {
    const r = rig({ localMidnight: () => 100_000 });
    await firstRound(r);
    expect(r.live).toEqual([{ minTs: RECORDS_START_MIN_TS, limit: FILL_PAGE_LIMIT }]);
  });

  it("after a backfill and before any stored mark, an early-2026 fill whose local midnight is in 2025 still reads from the records' start, both tiers", async () => {
    // The earliest fill held is 01:00 US Eastern on 2026-01-01; on a Mountain clock its day began at 00:00 MST on 2025-12-31 (07:00 UTC).
    const HOUR = 3_600_000;
    const r = rig({ localMidnight: () => RECORDS_START_MS - 22 * HOUR });
    expect(new Date(RECORDS_START_MS - 22 * HOUR).toISOString()).toBe('2025-12-31T07:00:00.000Z');
    r.earliest.fn.mockResolvedValue(RECORDS_START_MS + HOUR);
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: NOW, tradesCreatedMs: NOW }); // the start is before the cutoff: the older tier is read too
    await firstRound(r);
    expect(r.live).toEqual([{ minTs: RECORDS_START_MIN_TS, limit: FILL_PAGE_LIMIT }]);
    expect(r.hist).toEqual([{ minTs: RECORDS_START_MIN_TS, limit: FILL_PAGE_LIMIT }]);
  });

  it("records, counts and hands over no fill timed before the records' start that Kalshi returns anyway, and the round still succeeds", async () => {
    const handed: string[] = [];
    const r = rig({ onFirstRound: (fills) => handed.push(...fills.map((f) => f.tradeId)) });
    const at = (id: string, tsMs: number): RestFill => {
      const f = rf(id);
      return { ...f, fill: { ...f.fill, tsMs } };
    };
    r.liveReads.push({ kind: 'ok', fills: [at('before', RECORDS_START_MS - 1), at('at', RECORDS_START_MS), at('epoch', 0), at('later', NOW - 5000)], cursor: '', skipped: 0 });
    await firstRound(r);
    expect(r.recorded.map((x) => x.fill.tradeId)).toEqual(['at', 'later']);
    expect(handed).toEqual(['at', 'later']);
    expect(r.lines).toEqual([CHECKED(2)]);
  });

  it('starts from now when the ledger holds nothing', async () => {
    const r = rig();
    r.earliest.fn.mockResolvedValue(undefined);
    await firstRound(r);
    expect(r.midnightArgs).toEqual([NOW + FILL_FIRST_DELAY_MS]);
    expect(r.live.length).toBe(1);
  });

  it('never starts later than now, whatever the ledger says', async () => {
    const r = rig();
    r.earliest.fn.mockResolvedValue(NOW + 10 * 86_400_000);
    await firstRound(r);
    expect(r.midnightArgs).toEqual([NOW + FILL_FIRST_DELAY_MS]);
  });

  it('fails the round, quietly, when the earliest time is not a finite number or the read throws', async () => {
    const r = rig();
    r.earliest.fn.mockResolvedValueOnce(Number.NaN);
    await firstRound(r);
    expect(r.live).toEqual([]);
    expect(r.lines).toEqual([NOT_CHECKED]);
    r.earliest.fn.mockRejectedValueOnce(new Error('boom'));
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.live).toEqual([]);
    expect(r.c.stats().failed).toBe(2);
    await vi.advanceTimersByTimeAsync(FILL_BACKOFF_MS[1] ?? 0);
    expect(r.live.length).toBe(1);
  });

  it('fails the round when the local midnight throws or is not finite', async () => {
    const r = rig({
      localMidnight: () => {
        throw new Error('zone');
      },
    });
    await firstRound(r);
    expect(r.live).toEqual([]);
    expect(r.c.stats().failed).toBe(1);
    const r2 = rig({ localMidnight: () => Number.NaN });
    await firstRound(r2);
    expect(r2.live).toEqual([]);
    expect(r2.c.stats()).toMatchObject({ rounds: 1, failed: 1 });
  });

  it('records each fill as source rest with the time received and the fill JSON', async () => {
    const r = rig();
    r.liveReads.push(page(['T1', 'T2']));
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['T1', 'T2']);
    expect(r.recorded[0]).toEqual({ source: 'rest', receivedAtMs: NOW + FILL_FIRST_DELAY_MS, fill: rf('T1').fill, raw: rf('T1').raw });
    expect(r.lines).toEqual([CHECKED(2)]);
  });
});

describe('the mark and the next rounds', () => {
  it('sets the mark to the round start after a success: the next round reads from it less the margin, in seconds', async () => {
    const r = rig();
    await firstRound(r);
    const started = NOW + FILL_FIRST_DELAY_MS;
    expect(r.c.stats().lastOkMs).toBe(started);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live.length).toBe(2);
    expect(r.live[1]).toEqual({ minTs: Math.floor((started - FILL_MARGIN_MS) / 1000), limit: FILL_PAGE_LIMIT });
    expect(r.earliest.fn).toHaveBeenCalledTimes(1);
    expect(r.c.stats().lastOkMs).toBe(started + FILL_EVERY_MS);
  });

  it('comes again hourly after a success, and not sooner', async () => {
    const r = rig();
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS - 1);
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(2);
  });

  it('keeps the old mark when a round fails, and tries again after the retry delay', async () => {
    const r = rig();
    await firstRound(r);
    const mark = r.c.stats().lastOkMs;
    r.liveReads.push(FAILED_HTTP);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.c.stats().lastOkMs).toBe(mark);
    expect(r.c.stats().failed).toBe(1);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS - 1);
    expect(r.live.length).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(3);
    // the retry reads from the same mark
    expect(r.live[2]?.minTs).toBe(r.live[1]?.minTs);
  });

  it('waits retryMs when the ledger is not ready, reads nothing, says nothing, and goes on when it is', async () => {
    const r = rig();
    r.ready.value = false;
    await firstRound(r);
    expect(r.live).toEqual([]);
    expect(r.earliest.fn).not.toHaveBeenCalled();
    expect(r.lines).toEqual([]);
    expect(r.c.stats()).toMatchObject({ rounds: 0, failed: 0 });
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS - 1);
    expect(r.live).toEqual([]);
    r.ready.value = true;
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(1);
    expect(r.c.stats().rounds).toBe(1);
  });

  it('treats a ledger whose isReady throws as not ready', async () => {
    const r = rig();
    const c = new FillCatchUp({
      ledger: {
        ...stubLedger(r.record),
        isReady: () => {
          throw new Error('x');
        },
      },
      fills: { getFills: async () => page([]), getHistoricalFills: async () => page([]), historicalCutoff: async () => CUTOFF_OLD },
      log: () => undefined,
    });
    c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS + 2 * FILL_RETRY_MS);
    expect(c.stats().rounds).toBe(0);
    c.stop();
  });

  it('uses the delays it is given', async () => {
    const r = rig({ firstDelayMs: 100, retryMs: 200, everyMs: 300, marginMs: 5000 });
    r.c.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(r.live[0]?.minTs).toBe(Math.floor((MIDNIGHT - 5000) / 1000));
    await vi.advanceTimersByTimeAsync(300);
    expect(r.live.length).toBe(2);
    expect(r.live[1]?.minTs).toBe(Math.floor((NOW + 100 - 5000) / 1000));
  });

  it('a start after stop schedules nothing', async () => {
    const r = rig();
    r.c.stop();
    r.c.start();
    r.c.recheck();
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live).toEqual([]);
  });
});

describe('paging', () => {
  it('reads pages until the cursor is empty, passing each cursor on', async () => {
    const r = rig();
    r.liveReads.push(page(['A'], 'c1'), page(['B'], 'c2'), page(['C'], ''));
    await firstRound(r);
    expect(r.live.map((q) => q.cursor)).toEqual([undefined, 'c1', 'c2']);
    expect(r.live.every((q) => q.limit === FILL_PAGE_LIMIT)).toBe(true);
    expect(r.live.every((q) => q.minTs === r.live[0]?.minTs)).toBe(true);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A', 'B', 'C']);
    expect(r.lines).toEqual([CHECKED(3)]);
  });

  it('fails the round on a failed page, keeping what earlier pages gave and the old mark', async () => {
    const r = rig();
    r.liveReads.push(page(['A'], 'c1'), FAILED_HTTP);
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    expect(r.order).toEqual(['live', 'live']);
    expect(r.lines).toEqual([NOT_CHECKED]);
    expect(r.c.stats()).toMatchObject({ rounds: 1, failed: 1, lastOkMs: undefined });
  });

  it('a page that could not be read as a whole gets the "could not be read" line', async () => {
    const r = rig();
    r.liveReads.push(FAILED);
    await firstRound(r);
    expect(r.lines).toEqual([UNREADABLE]);
    expect(r.c.stats().failed).toBe(1);
  });

  it('fails the round on a repeated cursor', async () => {
    const r = rig();
    r.liveReads.push(page(['A'], 'c1'), page(['B'], 'c1'), page(['C'], 'c2'));
    await firstRound(r);
    expect(r.live.length).toBe(2);
    expect(r.order).not.toContain('cutoff');
    expect(r.lines).toEqual([NOT_CHECKED]);
    expect(r.c.stats().lastOkMs).toBeUndefined();
  });

  it('fails the round when the pages run past maxPages', async () => {
    const r = rig({ maxPages: 3 });
    for (let i = 0; i < 10; i++) r.liveReads.push(page([`F${i}`], `c${i}`));
    await firstRound(r);
    expect(r.live.length).toBe(3);
    expect(r.order).not.toContain('cutoff');
    expect(r.lines).toEqual([NOT_CHECKED]);
  });

  it('allows exactly maxPages pages when the last has an empty cursor', async () => {
    const r = rig({ maxPages: 3 });
    r.liveReads.push(page(['A'], 'c1'), page(['B'], 'c2'), page(['C'], ''));
    await firstRound(r);
    expect(r.live.length).toBe(3);
    expect(r.lines).toEqual([CHECKED(3)]);
  });

  it('defaults to 200 pages a list', () => {
    expect(FILL_MAX_PAGES).toBe(200);
  });

  it('fails the round on a page that is not shaped as promised, without throwing', async () => {
    const r = rig();
    r.liveReads.push({ kind: 'ok', fills: undefined as unknown as RestFill[], cursor: '', skipped: 0 });
    await firstRound(r);
    expect(r.lines).toEqual([NOT_CHECKED]);
    r.liveReads.push({ kind: 'ok', fills: [], cursor: undefined as unknown as string, skipped: 0 });
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.c.stats().failed).toBe(2);
  });
});

describe('the cutoff and the historical list', () => {
  it('reads the cutoff after the live pages, and the historical list only when from is before tradesCreatedMs', async () => {
    const r = rig();
    const from = MIDNIGHT - FILL_MARGIN_MS;
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: from + 1 });
    r.liveReads.push(page(['L1'], 'c1'), page(['L2']));
    r.histReads.push(page(['H1'], 'h1'), page(['H2']));
    await firstRound(r);
    expect(r.order).toEqual(['live', 'live', 'cutoff', 'hist', 'hist']);
    expect(r.hist.map((q) => q.cursor)).toEqual([undefined, 'h1']);
    expect(r.hist[0]).toEqual({ minTs: Math.floor(from / 1000), limit: FILL_PAGE_LIMIT });
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['L1', 'L2', 'H1', 'H2']);
    expect(r.lines).toEqual([CHECKED(4)]);
  });

  it('skips the historical list when from is at or after tradesCreatedMs', async () => {
    const r = rig();
    const from = MIDNIGHT - FILL_MARGIN_MS;
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: from });
    await firstRound(r);
    expect(r.order).toEqual(['live', 'cutoff']);
    expect(r.lines).toEqual([CHECKED(0)]);
  });

  it('fails the round on an ok cutoff without tradesCreatedMs, or with one that is not finite', async () => {
    const r = rig();
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1 }, { kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: Number.NaN });
    await firstRound(r);
    expect(r.order).toEqual(['live', 'cutoff']);
    expect(r.lines).toEqual([NOT_CHECKED]);
    expect(r.c.stats().lastOkMs).toBeUndefined();
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.c.stats().failed).toBe(2);
  });

  it('fails the round on a failed cutoff', async () => {
    const r = rig();
    r.cutoffs.push({ kind: 'failed', code: 'unreadable' });
    await firstRound(r);
    expect(r.hist).toEqual([]);
    expect(r.lines).toEqual([NOT_CHECKED]);
    expect(r.c.stats().failed).toBe(1);
  });

  it('fails the round on a failed historical page', async () => {
    const r = rig();
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW });
    r.histReads.push(FAILED_HTTP);
    await firstRound(r);
    expect(r.lines).toEqual([NOT_CHECKED]);
    expect(r.c.stats().lastOkMs).toBeUndefined();
  });

  it('each list has its own cursor check and page limit', async () => {
    const r = rig({ maxPages: 2 });
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW });
    r.liveReads.push(page(['A'], 'c1'), page(['B'], ''));
    r.histReads.push(page(['C'], 'c1'), page(['D'], 'c2'), page(['E'], ''));
    await firstRound(r);
    // the live list's "c1" is not a repeat in the historical list; the historical list runs past maxPages
    expect(r.hist.length).toBe(2);
    expect(r.lines).toEqual([NOT_CHECKED]);
  });
});

describe('dedupe', () => {
  it('records a tradeId once across pages and tiers', async () => {
    const r = rig();
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW });
    r.liveReads.push(page(['A', 'B'], 'c1'), page(['B', 'C']));
    r.histReads.push(page(['C', 'D', 'A']));
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A', 'B', 'C', 'D']);
    expect(r.lines).toEqual([CHECKED(4)]);
    expect(r.c.stats().read).toBe(4);
  });

  it('starts a new round with an empty seen set: a fill read again in a later round goes to the ledger again', async () => {
    const r = rig();
    r.liveReads.push(page(['A']), page(['A']));
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A', 'A']);
    expect(r.c.stats().read).toBe(2);
  });
});

describe('a page with items that could not be read', () => {
  it('records the readable ones, fails the round, keeps the mark and says the unreadable line', async () => {
    const r = rig();
    r.liveReads.push(page(['A', 'B'], 'c1', 2), page(['C'], '', 0));
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A', 'B', 'C']);
    expect(r.lines).toEqual([UNREADABLE]);
    expect(r.c.stats()).toMatchObject({ rounds: 1, failed: 1, lastOkMs: undefined });
    // the retry comes after retryMs, not an hour
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.live.length).toBe(3);
    expect(r.c.stats().lastOkMs).toBe(NOW + FILL_FIRST_DELAY_MS + FILL_RETRY_MS); // the retry read clean
  });

  it("a fill without a usable time can't be placed either side of the records' start: not recorded, and the round fails so it is read again", async () => {
    const r = rig();
    const noTime = (id: string, tsMs: unknown): RestFill => {
      const f = rf(id);
      return { ...f, fill: { ...f.fill, tsMs } as RestFill['fill'] };
    };
    r.liveReads.push({ kind: 'ok', fills: [noTime('nan', Number.NaN), noTime('text', '1780000000000'), rf('A')], cursor: '', skipped: 0 });
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    expect(r.lines).toEqual([UNREADABLE]);
    expect(r.c.stats()).toMatchObject({ rounds: 1, failed: 1, lastOkMs: undefined });
  });

  it('a skipped count on the last page of the historical list fails the round too', async () => {
    const r = rig();
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW });
    r.histReads.push(page(['H'], '', 1));
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['H']);
    expect(r.lines).toEqual([UNREADABLE]);
  });

  it('an item with no trade ID fails the round and is not recorded', async () => {
    const r = rig();
    const bad = rf('');
    r.liveReads.push({ kind: 'ok', fills: [bad, rf('A')], cursor: '', skipped: 0 });
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    expect(r.lines).toEqual([UNREADABLE]);
  });

  it('an item whose trade ID is not a string, or that has no fill, fails the round and is not recorded', async () => {
    const r = rig();
    const numeric = { fill: { ...rf('N').fill, tradeId: 5 as unknown as string }, raw: '{"fill_id":5}' };
    const missing = { fill: { ...rf('M').fill, tradeId: undefined as unknown as string }, raw: '{}' };
    const noFill = { raw: '{}' } as unknown as RestFill;
    r.liveReads.push({ kind: 'ok', fills: [numeric, missing, noFill, undefined as unknown as RestFill, rf('A')], cursor: '', skipped: 0 });
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    expect(r.lines).toEqual([UNREADABLE]);
    expect(r.c.stats()).toMatchObject({ failed: 1, read: 1, lastOkMs: undefined });
  });

  it('an item whose JSON is not a string fails the round and is not recorded', async () => {
    const r = rig();
    const noRaw = { fill: rf('N').fill } as unknown as RestFill;
    const numericRaw = { fill: rf('M').fill, raw: 7 } as unknown as RestFill;
    r.liveReads.push({ kind: 'ok', fills: [noRaw, numericRaw, rf('A')], cursor: '', skipped: 0 });
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    expect(r.lines).toEqual([UNREADABLE]);
    expect(r.c.stats()).toMatchObject({ failed: 1, read: 1, lastOkMs: undefined });
  });

  it('succeeds again, and sets the mark, once a round reads clean', async () => {
    const r = rig();
    r.liveReads.push(page(['A'], '', 1));
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.c.stats().lastOkMs).toBe(NOW + FILL_FIRST_DELAY_MS + FILL_RETRY_MS);
    expect(r.lines).toEqual([UNREADABLE, CHECKED(0)]);
  });
});

describe('a ledger or a reader that throws', () => {
  it('a record that throws fails the round and the others are still recorded', async () => {
    const r = rig();
    r.record.mockImplementationOnce(() => {
      throw new Error('disk');
    });
    r.liveReads.push(page(['A', 'B']));
    await firstRound(r);
    expect(r.record).toHaveBeenCalledTimes(2);
    expect(r.lines).toEqual([NOT_CHECKED]);
    expect(r.c.stats()).toMatchObject({ failed: 1, read: 1, lastOkMs: undefined });
  });

  it('a reader that throws or rejects fails the round and the catch-up goes on', async () => {
    const r = rig();
    const reader: FillReader = {
      getFills: vi
        .fn()
        .mockRejectedValueOnce(new Error('net'))
        .mockImplementationOnce(() => {
          throw new Error('sync');
        })
        .mockResolvedValue(page([])),
      getHistoricalFills: async () => page([]),
      historicalCutoff: async () => CUTOFF_OLD,
    };
    const c = new FillCatchUp({ ledger: stubLedger(r.record), fills: reader, log: (l) => r.lines.push(l), localMidnight: () => MIDNIGHT });
    c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
    expect(c.stats().failed).toBe(1);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(c.stats().failed).toBe(2);
    await vi.advanceTimersByTimeAsync(FILL_BACKOFF_MS[1] ?? 0);
    expect(c.stats()).toMatchObject({ rounds: 3, failed: 2 });
    expect(c.stats().lastOkMs).toBeDefined();
    c.stop();
  });

  it('a log that throws never escapes and never stops the rounds', async () => {
    const r = rig({
      log: () => {
        throw new Error('log');
      },
    });
    r.liveReads.push(FAILED_HTTP);
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.c.stats()).toMatchObject({ rounds: 2, failed: 1 });
    expect(r.c.stats().lastOkMs).toBeDefined();
  });

  it('a log that throws after a round that succeeded changes nothing: the mark is stored and the next round is an hour away', async () => {
    const r = rig({
      kalshiNow: () => Date.now() + OFFSET,
      log: () => {
        throw new Error('log');
      },
    });
    await firstRound(r);
    expect(r.c.stats()).toMatchObject({ rounds: 1, failed: 0 });
    expect(r.setMark.fn).toHaveBeenCalledExactlyOnceWith(NOW + FILL_FIRST_DELAY_MS + OFFSET);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS - 1);
    expect(r.c.stats().rounds).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.c.stats().rounds).toBe(2);
  });
});

describe('recheck', () => {
  it('starts a round at once when none ran lately', async () => {
    const r = rig();
    r.c.recheck();
    await flush();
    expect(r.live.length).toBe(1);
    expect(r.c.stats().rounds).toBe(1);
  });

  it('twice within 2 s runs one round now, and the second asked one waits until 2 s after the first began', async () => {
    const r = rig();
    r.c.recheck();
    await flush();
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    r.c.recheck();
    r.c.recheck();
    await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS - 500 - 1);
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(2);
    await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS);
    expect(r.live.length).toBe(2);
  });

  it('a recheck after 2 s runs at once', async () => {
    const r = rig();
    r.c.recheck();
    await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS);
    r.c.recheck();
    await flush();
    expect(r.live.length).toBe(2);
  });

  it('a round that sleeps through a wall-clock step back is still judged on the monotonic clock', async () => {
    let wallOffset = 0;
    const r = rig({ now: () => Date.now() + wallOffset });
    r.c.recheck();
    await flush();
    wallOffset = -10 * FILL_MIN_ROUND_GAP_MS;
    r.c.recheck();
    await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS - 1);
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(2);
  });

  it('a recheck during a round makes one more round after it, however many are asked', async () => {
    const r = rig();
    let release: (v: FillsRead) => void = () => undefined;
    const gate = new Promise<FillsRead>((res) => {
      release = res;
    });
    const reader: FillReader = {
      getFills: vi.fn().mockImplementationOnce(() => gate).mockResolvedValue(page([])),
      getHistoricalFills: async () => page([]),
      historicalCutoff: async () => CUTOFF_OLD,
    };
    const c = new FillCatchUp({ ledger: stubLedger(r.record), fills: reader, log: (l) => r.lines.push(l), localMidnight: () => MIDNIGHT });
    c.recheck();
    await flush();
    expect(reader.getFills).toHaveBeenCalledTimes(1);
    c.recheck();
    c.recheck();
    c.recheck();
    await flush();
    expect(reader.getFills).toHaveBeenCalledTimes(1);
    release(page(['A']));
    await flush();
    // the one more round waits for the 2 s gap
    expect(reader.getFills).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS);
    expect(reader.getFills).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS * 3);
    expect(reader.getFills).toHaveBeenCalledTimes(2);
    expect(c.stats().rounds).toBe(2);
    c.stop();
  });

  it('a recheck puts the next round after it on the hourly delay, not on a stale timer', async () => {
    const r = rig();
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS - 10_000);
    r.c.recheck();
    await flush();
    expect(r.live.length).toBe(2);
    // the hourly timer from the first round would have fired in 10 s; the recheck's round moved it a full hour out
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS - 1);
    expect(r.live.length).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(3);
  });

  it('a recheck while the last round failed starts no round before the wait is over; the round then comes once, on the timer', async () => {
    const r = rig();
    r.liveReads.push(FAILED_HTTP);
    await firstRound(r);
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    r.c.recheck();
    r.c.recheck();
    await flush();
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS - 10_000 - 1);
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(2);
    expect(r.c.stats().lastOkMs).toBeDefined();
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS - 1);
    expect(r.live.length).toBe(2);
  });

  it('a recheck asked during a round that then fails waits out the backoff too', async () => {
    const r = rig();
    let release: (v: FillsRead) => void = () => undefined;
    const gate = new Promise<FillsRead>((res) => {
      release = res;
    });
    const reader: FillReader = {
      getFills: vi.fn().mockImplementationOnce(() => gate).mockResolvedValue(page([])),
      getHistoricalFills: async () => page([]),
      historicalCutoff: async () => CUTOFF_OLD,
    };
    const c = new FillCatchUp({ ledger: stubLedger(r.record), fills: reader, log: (l) => r.lines.push(l), localMidnight: () => MIDNIGHT });
    c.recheck();
    await flush();
    c.recheck();
    release(FAILED_HTTP);
    await flush();
    expect(c.stats().failed).toBe(1);
    await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS * 3);
    expect(reader.getFills).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS - FILL_MIN_ROUND_GAP_MS * 3 - 1);
    expect(reader.getFills).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reader.getFills).toHaveBeenCalledTimes(2);
    c.stop();
  });

  it('a recheck waiting for the 2 s gap starts no round if a round failed meanwhile: the backoff holds it back too', async () => {
    const r = rig({ retryMs: 1500 });
    // round 1: the ledger is not ready, so it waits retryMs and has no backoff
    r.ready.value = false;
    r.c.recheck();
    await flush();
    expect(r.c.stats().rounds).toBe(0);
    r.ready.value = true;
    r.liveReads.push(FAILED_HTTP);
    // a recheck 0.5 s after it waits for the gap, until 2 s after round 1 began
    await vi.advanceTimersByTimeAsync(500);
    r.c.recheck();
    // the timer's round comes at 1.5 s and fails, which holds off rechecks until 3 s
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.live.length).toBe(1);
    expect(r.c.stats().failed).toBe(1);
    // at 2 s the waiting recheck finds the backoff running and starts nothing
    await vi.advanceTimersByTimeAsync(600);
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(899);
    expect(r.live.length).toBe(1);
    // at 3 s the round comes, once, on the timer
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(2);
    r.c.stop();
  });

  it('a recheck never throws, whichever clock throws, and the catch-up goes on once it stops throwing', async () => {
    const bad = { now: false, kalshi: false, mono: false };
    const boom = (): never => {
      throw new Error('clock');
    };
    const r = rig({
      now: () => (bad.now ? boom() : Date.now()),
      kalshiNow: () => (bad.kalshi ? boom() : undefined),
      monotonicNow: () => (bad.mono ? boom() : Date.now()),
    });
    bad.now = true;
    expect(() => r.c.recheck()).not.toThrow();
    await flush();
    expect(r.c.stats()).toMatchObject({ rounds: 1, failed: 1, lastOkMs: undefined });
    expect(r.live).toEqual([]);
    expect(r.record).not.toHaveBeenCalled();
    expect(r.lines).toEqual([NOT_CHECKED]);
    bad.now = false;
    bad.kalshi = true;
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(() => r.c.recheck()).not.toThrow();
    expect(r.c.stats()).toMatchObject({ rounds: 2, failed: 2 });
    expect(r.live).toEqual([]);
    bad.kalshi = false;
    bad.mono = true;
    await vi.advanceTimersByTimeAsync(FILL_BACKOFF_MS[1] ?? 0);
    expect(() => r.c.recheck()).not.toThrow();
    await flush();
    expect(r.c.stats().failed).toBeGreaterThanOrEqual(3);
    expect(() => r.c.start()).not.toThrow();
    bad.mono = false;
    await vi.advanceTimersByTimeAsync(2 * FILL_EVERY_MS);
    expect(r.live.length).toBeGreaterThanOrEqual(1);
    expect(r.c.stats().lastOkMs).toBeDefined();
    expect(() => r.c.stop()).not.toThrow();
  });
});

describe('stop', () => {
  it('clears the timers: nothing runs after it', async () => {
    const r = rig();
    r.c.start();
    r.c.stop();
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live).toEqual([]);
    const r2 = rig();
    await firstRound(r2);
    r2.c.stop();
    await vi.advanceTimersByTimeAsync(2 * FILL_EVERY_MS);
    expect(r2.live.length).toBe(1);
  });

  it('clears a round waiting on the 2 s gap, and recheck after stop does nothing', async () => {
    const r = rig();
    r.c.recheck();
    await flush();
    r.c.recheck();
    r.c.stop();
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live.length).toBe(1);
    r.c.recheck();
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live.length).toBe(1);
  });

  it('mid-round: nothing more is read or recorded, the mark stays, and no line is said or timer set', async () => {
    const r = rig();
    let release: (v: FillsRead) => void = () => undefined;
    const gate = new Promise<FillsRead>((res) => {
      release = res;
    });
    const getFills = vi.fn().mockResolvedValueOnce(page(['A'], 'c1')).mockImplementationOnce(() => gate);
    const reader: FillReader = { getFills, getHistoricalFills: async () => page([]), historicalCutoff: async () => CUTOFF_OLD };
    const c = new FillCatchUp({ ledger: stubLedger(r.record), fills: reader, log: (l) => r.lines.push(l), localMidnight: () => MIDNIGHT });
    c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
    expect(getFills).toHaveBeenCalledTimes(2);
    expect(r.record).toHaveBeenCalledTimes(1);
    c.stop();
    release(page(['B', 'C'], 'c2'));
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS * 2);
    expect(r.record).toHaveBeenCalledTimes(1);
    expect(getFills).toHaveBeenCalledTimes(2);
    expect(r.lines).toEqual([]);
    expect(c.stats().lastOkMs).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mid-round, between the items of a page: the rest of the page is not recorded', async () => {
    const r = rig();
    r.record.mockImplementationOnce((input: LedgerFillInput) => {
      r.recorded.push(input);
      r.c.stop();
    });
    r.liveReads.push(page(['A', 'B', 'C']));
    await firstRound(r);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    expect(r.lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mid-round, while the earliest time is read: nothing is read, recorded or said', async () => {
    const r = rig();
    let release: (v: number | undefined) => void = () => undefined;
    r.earliest.fn.mockImplementationOnce(() => new Promise<number | undefined>((res) => (release = res)));
    r.liveReads.push(page(['A']));
    await firstRound(r);
    r.c.stop();
    release(HELD);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live).toEqual([]);
    expect(r.recorded).toEqual([]);
    expect(r.lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("mid-round, while the stored mark is read: nothing is read, recorded or said", async () => {
    const r = rig();
    let release: (v: number | undefined) => void = () => undefined;
    r.storedMark.fn.mockImplementationOnce(() => new Promise<number | undefined>((res) => (release = res)));
    await firstRound(r);
    r.c.stop();
    release(NOW);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live).toEqual([]);
    expect(r.lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mid-round, while the cutoff is read: the live fills stay recorded, the historical list is not read, nothing is said', async () => {
    const r = rig();
    let release: (v: CutoffRead) => void = () => undefined;
    const gate = new Promise<CutoffRead>((res) => {
      release = res;
    });
    const getHistoricalFills = vi.fn(async (): Promise<FillsRead> => page(['H']));
    const reader: FillReader = { getFills: async () => page(['A']), getHistoricalFills, historicalCutoff: () => gate };
    const c = new FillCatchUp({ ledger: stubLedger(r.record), fills: reader, log: (l) => r.lines.push(l), localMidnight: () => MIDNIGHT });
    c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    c.stop();
    release({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW + 10 * FILL_EVERY_MS });
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS * 2);
    expect(getHistoricalFills).not.toHaveBeenCalled();
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    expect(r.lines).toEqual([]);
    expect(c.stats().lastOkMs).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mid-round, while the historical list is read: what it gives is not recorded, and nothing is said', async () => {
    const r = rig();
    let release: (v: FillsRead) => void = () => undefined;
    const gate = new Promise<FillsRead>((res) => {
      release = res;
    });
    const reader: FillReader = {
      getFills: async () => page(['A']),
      getHistoricalFills: () => gate,
      historicalCutoff: async () => ({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW + 10 * FILL_EVERY_MS }),
    };
    const c = new FillCatchUp({ ledger: stubLedger(r.record), fills: reader, log: (l) => r.lines.push(l), localMidnight: () => MIDNIGHT });
    c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    c.stop();
    release(page(['H1', 'H2']));
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS * 2);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    expect(r.lines).toEqual([]);
    expect(c.stats().lastOkMs).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('while the mark waits for the ledger to drain: nothing is stored, and no timer is left', async () => {
    const r = rig({ kalshiNow: () => Date.now() + OFFSET });
    r.pendingN.value = 4;
    await firstRound(r);
    expect(r.lines).toEqual([CHECKED(0)]);
    r.c.stop();
    r.pendingN.value = 0;
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.setMark.fn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mid-round, when the read in flight then fails: the round is not counted as failed and nothing is said', async () => {
    const r = rig();
    let fail: (e: Error) => void = () => undefined;
    const gate = new Promise<FillsRead>((_res, rej) => {
      fail = rej;
    });
    const getFills = vi.fn().mockImplementationOnce(() => gate);
    const reader: FillReader = { getFills, getHistoricalFills: async () => page([]), historicalCutoff: async () => CUTOFF_OLD };
    const c = new FillCatchUp({ ledger: stubLedger(r.record), fills: reader, log: (l) => r.lines.push(l), localMidnight: () => MIDNIGHT });
    c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
    expect(getFills).toHaveBeenCalledTimes(1);
    c.stop();
    fail(new Error('net'));
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS * 2);
    expect(c.stats()).toMatchObject({ rounds: 1, failed: 0, read: 0, lastOkMs: undefined });
    expect(r.lines).toEqual([]);
    expect(getFills).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mid-round, when a page arrives after it: even an empty one with a cursor is not followed', async () => {
    const r = rig();
    let release: (v: FillsRead) => void = () => undefined;
    const gate = new Promise<FillsRead>((res) => {
      release = res;
    });
    const getFills = vi.fn().mockImplementationOnce(() => gate).mockResolvedValue(page([]));
    const historicalCutoff = vi.fn(async (): Promise<CutoffRead> => CUTOFF_OLD);
    const reader: FillReader = { getFills, getHistoricalFills: async () => page([]), historicalCutoff };
    const c = new FillCatchUp({ ledger: stubLedger(r.record), fills: reader, log: (l) => r.lines.push(l), localMidnight: () => MIDNIGHT });
    c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
    c.stop();
    release(page([], 'c1'));
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(getFills).toHaveBeenCalledTimes(1);
    expect(historicalCutoff).not.toHaveBeenCalled();
    expect(r.lines).toEqual([]);
  });
});

describe('the lines', () => {
  it('says a line again when the PC clock has stepped back since the last one, not held to the 10 minutes', async () => {
    let step = 0;
    const r = rig({ now: () => Date.now() + step });
    r.liveReads.push(FAILED_HTTP, FAILED_HTTP);
    await firstRound(r);
    expect(r.lines).toEqual([NOT_CHECKED]);
    step = -3_600_000;
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.c.stats().failed).toBe(2);
    expect(r.lines).toEqual([NOT_CHECKED, NOT_CHECKED]);
  });

  it('says the failure line at most once every 10 minutes, each kind apart', async () => {
    const r = rig();
    for (let i = 0; i < 40; i++) r.liveReads.push(FAILED_HTTP);
    r.c.start();
    // rounds fail at 30 s, 90 s, 210 s and 510 s (waits of 60, 120 and 300 s): only the first says its line
    await vi.advanceTimersByTimeAsync(599_000);
    expect(r.lines).toEqual([NOT_CHECKED]);
    expect(r.c.stats().failed).toBe(4);
    // the next round is at 1410 s (a wait of 900 s), more than 600 s after the first line
    await vi.advanceTimersByTimeAsync(1_410_000 - 599_000);
    expect(r.c.stats().failed).toBe(5);
    expect(r.lines).toEqual([NOT_CHECKED, NOT_CHECKED]);
    // an unreadable page has its own line, not held back by the other's
    r.liveReads.length = 0;
    r.liveReads.push(page(['A'], '', 1));
    await vi.advanceTimersByTimeAsync(FILL_BACKOFF_MS[3] ?? 0);
    expect(r.lines).toEqual([NOT_CHECKED, NOT_CHECKED, UNREADABLE]);
  });

  it('says the checked line at most once every 10 minutes too', async () => {
    const r = rig();
    r.c.recheck();
    await flush();
    expect(r.lines).toEqual([CHECKED(0)]);
    await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS);
    r.c.recheck();
    await flush();
    expect(r.c.stats().rounds).toBe(2);
    await vi.advanceTimersByTimeAsync(597_000);
    r.c.recheck();
    await flush();
    expect(r.c.stats().rounds).toBe(3);
    expect(r.lines).toEqual([CHECKED(0)]);
    // 601 s after the first
    await vi.advanceTimersByTimeAsync(2_000);
    r.c.recheck();
    await flush();
    expect(r.c.stats().rounds).toBe(4);
    expect(r.lines).toEqual([CHECKED(0), CHECKED(0)]);
  });

  it('says the checked line after every round that succeeded, with the count, and nothing else', async () => {
    const r = rig();
    r.liveReads.push(page(['A', 'B']), page([]));
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.lines).toEqual([CHECKED(2), CHECKED(0)]);
  });

  it('every line is a fixed phrase: no ID, ticker, price or count of contracts comes into one', async () => {
    const r = rig();
    r.liveReads.push(page(['A'], 'c1', 1), FAILED_HTTP, FAILED, page(['B']));
    r.cutoffs.push({ kind: 'failed', code: 'unreadable' });
    r.c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS + 40 * FILL_RETRY_MS);
    expect(r.lines.length).toBeGreaterThan(0);
    for (const l of r.lines) {
      expect(FIXED_LINES.has(l) || /^ledger: Kalshi's fills are checked \(\d+ read\)$/.test(l)).toBe(true);
      expect(l).not.toMatch(/TICK-1|ORD-1|ORDER|4000|100|c1|"/);
    }
  });
});

describe("the mark's clock", () => {
  it('a clock that steps forward after a success does not move the next start past what was read', async () => {
    let step = 0;
    const r = rig({ now: () => Date.now() + step });
    await firstRound(r);
    const started = NOW + FILL_FIRST_DELAY_MS;
    step = 3 * 3_600_000;
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live[1]).toEqual({ minTs: Math.floor((started - FILL_MARGIN_MS) / 1000), limit: FILL_PAGE_LIMIT });
    // the mark is the first one moved on by the monotonic time, not the stepped clock
    expect(r.c.stats().lastOkMs).toBe(started + FILL_EVERY_MS);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live[2]?.minTs).toBe(Math.floor((started + FILL_EVERY_MS - FILL_MARGIN_MS) / 1000));
  });

  it('a clock that steps back only makes the next round read more', async () => {
    let step = 0;
    const r = rig({ now: () => Date.now() + step });
    await firstRound(r);
    const started = NOW + FILL_FIRST_DELAY_MS;
    step = -3 * 3_600_000;
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live[1]?.minTs).toBe(Math.floor((started - 3 * 3_600_000 - FILL_MARGIN_MS) / 1000));
  });

  it("starts a round from Kalshi's time when it is known, else from the PC's, and notes which", async () => {
    let known = true;
    const r = rig({ kalshiNow: () => (known ? Date.now() + OFFSET : undefined) });
    r.earliest.fn.mockResolvedValue(undefined);
    await firstRound(r);
    const started = NOW + FILL_FIRST_DELAY_MS;
    expect(r.midnightArgs).toEqual([started + OFFSET]);
    expect(r.c.stats().lastOkMs).toBe(started + OFFSET);
    known = false;
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    // the PC's clock is behind Kalshi's: the next round reads from the earlier of the two
    expect(r.live[1]?.minTs).toBe(Math.floor((started - FILL_MARGIN_MS) / 1000));
    expect(r.c.stats().lastOkMs).toBe(started + FILL_EVERY_MS);
  });

  it('a clock that answers a number that is not finite fails the round before anything is read or recorded', async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 'soon' as unknown as number]) {
      const pc = rig({ now: () => bad });
      await firstRound(pc);
      expect(pc.live).toEqual([]);
      expect(pc.record).not.toHaveBeenCalled();
      expect(pc.c.stats()).toMatchObject({ rounds: 1, failed: 1, lastOkMs: undefined });
      const mono = rig({ monotonicNow: () => bad });
      await firstRound(mono);
      expect(mono.live).toEqual([]);
      expect(mono.record).not.toHaveBeenCalled();
      expect(mono.c.stats()).toMatchObject({ rounds: 1, failed: 1, lastOkMs: undefined });
      pc.c.stop();
      mono.c.stop();
    }
  });

  it("uses the PC's clock when Kalshi's time is not a finite number", async () => {
    const r = rig({ kalshiNow: () => Number.NaN });
    r.earliest.fn.mockResolvedValue(undefined);
    await firstRound(r);
    expect(r.midnightArgs).toEqual([NOW + FILL_FIRST_DELAY_MS]);
  });
});

describe('the stored mark', () => {
  const STORED = NOW - 5_000_123;

  it('is read at the first round only and starts that round from it less the margin, without the first day', async () => {
    const r = rig();
    r.storedMark.fn.mockResolvedValue(STORED);
    await firstRound(r);
    expect(r.earliest.fn).not.toHaveBeenCalled();
    expect(r.midnightArgs).toEqual([]);
    expect(r.live[0]).toEqual({ minTs: Math.floor((STORED - FILL_MARGIN_MS) / 1000), limit: FILL_PAGE_LIMIT });
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.storedMark.fn).toHaveBeenCalledTimes(1);
    expect(r.live[1]?.minTs).toBe(Math.floor((NOW + FILL_FIRST_DELAY_MS - FILL_MARGIN_MS) / 1000));
  });

  it("with none stored, the first round uses the first day, and the ledger's mark is not asked again after", async () => {
    const r = rig();
    await firstRound(r);
    expect(r.midnightArgs).toEqual([HELD]);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.storedMark.fn).toHaveBeenCalledTimes(1);
    expect(r.earliest.fn).toHaveBeenCalledTimes(1);
  });

  it('a stored value that is not a whole number above 0 is no mark', async () => {
    for (const bad of [0, -5, Number.NaN, 1.5, Number.POSITIVE_INFINITY, undefined, '5' as unknown as number]) {
      const r = rig();
      r.storedMark.fn.mockResolvedValue(bad);
      await firstRound(r);
      expect(r.midnightArgs).toEqual([HELD]);
      r.c.stop();
    }
  });

  it('a mark that can not be read gives a first-day round, and the next round asks again', async () => {
    const r = rig();
    r.storedMark.fn.mockRejectedValueOnce(new Error('disk')).mockResolvedValue(STORED);
    r.liveReads.push(FAILED_HTTP);
    await firstRound(r);
    expect(r.midnightArgs).toEqual([HELD]);
    expect(r.c.stats().failed).toBe(1);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.storedMark.fn).toHaveBeenCalledTimes(2);
    expect(r.live[1]?.minTs).toBe(Math.floor((STORED - FILL_MARGIN_MS) / 1000));
  });

  it('is not asked for again after a failed first round: the retry starts from it too', async () => {
    const r = rig();
    r.storedMark.fn.mockResolvedValue(STORED);
    r.liveReads.push(FAILED_HTTP);
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.storedMark.fn).toHaveBeenCalledTimes(1);
    expect(r.live[1]?.minTs).toBe(r.live[0]?.minTs);
  });

  it('one later than the round start is held to the round start (nothing is read from the future)', async () => {
    const r = rig();
    r.storedMark.fn.mockResolvedValue(NOW + 10 * 86_400_000);
    await firstRound(r);
    expect(r.live[0]?.minTs).toBe(Math.floor((NOW + FILL_FIRST_DELAY_MS - FILL_MARGIN_MS) / 1000));
  });

  describe('storing it', () => {
    const kalshi = (): Partial<FillCatchUpOptions> => ({ kalshiNow: () => Date.now() + OFFSET });
    const START = NOW + FILL_FIRST_DELAY_MS + OFFSET;

    it('only after the ledger has written what it queued: waits, polling, then stores the round start', async () => {
      const r = rig(kalshi());
      r.pendingN.value = 3;
      await firstRound(r);
      expect(r.lines).toEqual([CHECKED(0)]);
      expect(r.c.stats().lastOkMs).toBe(START);
      expect(r.setMark.fn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(FILL_DRAIN_POLL_MS - 1);
      expect(r.setMark.fn).not.toHaveBeenCalled();
      r.pendingN.value = 0;
      await vi.advanceTimersByTimeAsync(1);
      expect(r.setMark.fn).toHaveBeenCalledTimes(1);
      expect(r.setMark.fn).toHaveBeenLastCalledWith(START);
      // the next round's mark is stored when it comes
      await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
      expect(r.setMark.fn).toHaveBeenCalledTimes(2);
      expect(r.setMark.fn).toHaveBeenLastCalledWith(START + FILL_DRAIN_POLL_MS + FILL_EVERY_MS);
    });

    it('stores at once when nothing is queued', async () => {
      const r = rig(kalshi());
      await firstRound(r);
      expect(r.setMark.fn).toHaveBeenCalledExactlyOnceWith(START);
    });

    it('is not stored when the queue is not empty within the wait: the round still counts, and the next one stores', async () => {
      const r = rig(kalshi());
      r.pendingN.value = 9;
      await firstRound(r);
      await vi.advanceTimersByTimeAsync(FILL_DRAIN_WAIT_MS);
      expect(r.setMark.fn).not.toHaveBeenCalled();
      expect(r.lines).toEqual([CHECKED(0)]);
      expect(r.c.stats()).toMatchObject({ rounds: 1, failed: 0, lastOkMs: START });
      r.pendingN.value = 0;
      await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
      expect(r.c.stats().rounds).toBe(2);
      expect(r.setMark.fn).toHaveBeenCalledExactlyOnceWith(START + FILL_DRAIN_WAIT_MS + FILL_EVERY_MS);
    });

    it("is not stored for a round started from the PC's clock", async () => {
      const r = rig();
      await firstRound(r);
      const r2 = rig({ kalshiNow: () => undefined });
      await firstRound(r2);
      await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
      expect(r.setMark.fn).not.toHaveBeenCalled();
      expect(r2.setMark.fn).not.toHaveBeenCalled();
      expect(r.c.stats().rounds).toBe(2);
    });

    it('is not stored after a round that failed', async () => {
      const r = rig(kalshi());
      r.liveReads.push(FAILED_HTTP, page(['A'], '', 1));
      await firstRound(r);
      await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
      expect(r.c.stats().failed).toBe(2);
      expect(r.setMark.fn).not.toHaveBeenCalled();
    });

    it('is never moved back: a stored mark after the round start stays', async () => {
      const r = rig(kalshi());
      r.storedMark.fn.mockResolvedValue(START + 1_000_000);
      await firstRound(r);
      expect(r.c.stats().rounds).toBe(1);
      expect(r.setMark.fn).not.toHaveBeenCalled();
    });

    it('is not stored again when it is the same as the stored mark', async () => {
      const r = rig(kalshi());
      r.storedMark.fn.mockResolvedValue(START);
      await firstRound(r);
      expect(r.c.stats().rounds).toBe(1);
      expect(r.setMark.fn).not.toHaveBeenCalled();
    });

    it('is stored when the stored mark is earlier than the round start', async () => {
      const r = rig(kalshi());
      r.storedMark.fn.mockResolvedValue(START - 1);
      await firstRound(r);
      expect(r.setMark.fn).toHaveBeenCalledExactlyOnceWith(START);
    });

    it("is never moved back by this run either: Kalshi's clock stepping back later stores nothing", async () => {
      let off = OFFSET;
      const r = rig({ kalshiNow: () => Date.now() + off });
      await firstRound(r);
      expect(r.setMark.fn).toHaveBeenCalledExactlyOnceWith(START);
      off = OFFSET - 3_600_000;
      await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
      expect(r.c.stats().rounds).toBe(2);
      expect(r.setMark.fn).toHaveBeenCalledTimes(1);
    });

    it('is a whole number of milliseconds', async () => {
      const r = rig({ kalshiNow: () => Date.now() + 0.7 });
      await firstRound(r);
      expect(r.setMark.fn).toHaveBeenCalledExactlyOnceWith(NOW + FILL_FIRST_DELAY_MS);
    });

    it('a store that rejects gives the line, the round still counts, the in-run mark is kept, and the next round tries again', async () => {
      const r = rig(kalshi());
      r.setMark.fn.mockRejectedValue(new Error('disk'));
      await firstRound(r);
      expect(r.lines).toEqual([CHECKED(0), MARK_NOT_STORED]);
      expect(r.c.stats()).toMatchObject({ rounds: 1, failed: 0, lastOkMs: START });
      // within 10 minutes: the checked line and this one are not said again
      await vi.advanceTimersByTimeAsync(FILL_MIN_ROUND_GAP_MS);
      r.c.recheck();
      await flush();
      expect(r.c.stats().rounds).toBe(2);
      expect(r.setMark.fn).toHaveBeenCalledTimes(2);
      expect(r.lines).toEqual([CHECKED(0), MARK_NOT_STORED]);
      // an hour on: both again, and the round read from the in-run mark
      await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
      expect(r.lines).toEqual([CHECKED(0), MARK_NOT_STORED, CHECKED(0), MARK_NOT_STORED]);
      expect(r.live[1]?.minTs).toBe(Math.floor((START - FILL_MARGIN_MS) / 1000));
    });

    it('a store that throws at once, or a queue count that throws, gives the line and no failed round', async () => {
      const r = rig(kalshi());
      r.setMark.fn.mockImplementation(() => {
        throw new Error('sync');
      });
      await firstRound(r);
      expect(r.lines).toEqual([CHECKED(0), MARK_NOT_STORED]);
      expect(r.c.stats()).toMatchObject({ rounds: 1, failed: 0 });
      const record = vi.fn();
      const setFillMarkMs = vi.fn(async (_ms: number): Promise<void> => undefined);
      const r2 = rig({
        ...kalshi(),
        ledger: {
          ...stubLedger(record),
          pending: () => {
            throw new Error('count');
          },
          setFillMarkMs,
        },
      });
      await firstRound(r2);
      expect(r2.lines).toEqual([CHECKED(0), MARK_NOT_STORED]);
      expect(r2.c.stats()).toMatchObject({ rounds: 1, failed: 0 });
      expect(setFillMarkMs).not.toHaveBeenCalled();
    });
  });
});

describe('a trade ID read more than once in a round', () => {
  const copy = (id: string, raw: string): RestFill => ({ fill: rf(id).fill, raw });
  const onePage = (fills: RestFill[], cursor = ''): FillsRead => ({ kind: 'ok', fills, cursor, skipped: 0 });

  it('with the same JSON goes to the ledger once, across pages and lists', async () => {
    const r = rig();
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW });
    r.liveReads.push(onePage([copy('A', 'x'), copy('A', 'x')], 'c1'), onePage([copy('A', 'x')]));
    r.histReads.push(onePage([copy('A', 'x')]));
    await firstRound(r);
    expect(r.recorded.map((i) => [i.fill.tradeId, i.raw])).toEqual([['A', 'x']]);
    expect(r.lines).toEqual([CHECKED(1)]);
  });

  it('with different JSON goes to the ledger once for each JSON, so the store can count the disagreement', async () => {
    const r = rig();
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW });
    r.liveReads.push(onePage([copy('A', 'x'), copy('A', 'y'), copy('A', 'x'), copy('B', 'x')]));
    r.histReads.push(onePage([copy('A', 'y'), copy('A', 'z')]));
    await firstRound(r);
    expect(r.recorded.map((i) => [i.fill.tradeId, i.raw])).toEqual([
      ['A', 'x'],
      ['A', 'y'],
      ['B', 'x'],
      ['A', 'z'],
    ]);
    expect(r.lines).toEqual([CHECKED(4)]);
  });
});

describe('the backoff after failed rounds', () => {
  it('has the waits of 60 s, 2 min, 5 min and 15 min', () => {
    expect(FILL_BACKOFF_MS).toEqual([60_000, 120_000, 300_000, 900_000]);
    expect(FILL_RETRY_MS).toBe(FILL_BACKOFF_MS[0]);
    expect(FILL_DRAIN_WAIT_MS).toBe(60_000);
    expect(FILL_DRAIN_POLL_MS).toBe(1_000);
  });

  it('steps up with each failed round in a row, stays at 15 min, and a success resets it', async () => {
    const r = rig();
    for (let i = 0; i < 6; i++) r.liveReads.push(FAILED_HTTP);
    r.c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
    expect(r.live.length).toBe(1);
    const waits = [60_000, 120_000, 300_000, 900_000, 900_000];
    for (const [i, wait] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(r.live.length).toBe(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(r.live.length).toBe(i + 2);
    }
    // the sixth failed round: another 15 min, and this one reads clean
    await vi.advanceTimersByTimeAsync(899_999);
    expect(r.live.length).toBe(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(7);
    expect(r.c.stats()).toMatchObject({ rounds: 7, failed: 6 });
    // reset: the next failure waits 60 s again
    r.liveReads.push(FAILED_HTTP);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live.length).toBe(8);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(r.live.length).toBe(8);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(9);
    r.c.stop();
  });

  it('retryMs, when given, replaces the first wait only', async () => {
    const r = rig({ retryMs: 1000 });
    r.liveReads.push(FAILED_HTTP, FAILED_HTTP, FAILED_HTTP);
    r.c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS);
    await vi.advanceTimersByTimeAsync(999);
    expect(r.live.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(2);
    await vi.advanceTimersByTimeAsync((FILL_BACKOFF_MS[1] ?? 0) - 1);
    expect(r.live.length).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(3);
    r.c.stop();
  });

  it('rounds that read an unreadable item back off too', async () => {
    const r = rig();
    r.liveReads.push(page(['A'], '', 1), page(['A'], '', 1));
    r.c.start();
    await vi.advanceTimersByTimeAsync(FILL_FIRST_DELAY_MS + FILL_RETRY_MS);
    expect(r.live.length).toBe(2);
    await vi.advanceTimersByTimeAsync((FILL_BACKOFF_MS[1] ?? 0) - 1);
    expect(r.live.length).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.live.length).toBe(3);
    r.c.stop();
  });
});

describe('the start-up hand-over (Kenning\'s decision 62)', () => {
  const ids = (calls: unknown[][], n: number): string[] => (calls[n]?.[0] as RestFill['fill'][]).map((f) => f.tradeId);

  it("is called once with the first good round's fills, the live list then the historical one, without a repeated copy", async () => {
    const onFirstRound = vi.fn();
    const r = rig({ onFirstRound });
    r.cutoffs.push({ kind: 'ok', ordersUpdatedMs: 1, tradesCreatedMs: NOW });
    r.liveReads.push(page(['L1', 'L2', 'L1']));
    r.histReads.push(page(['H1', 'L2']));
    await firstRound(r);
    expect(onFirstRound).toHaveBeenCalledTimes(1);
    expect(ids(onFirstRound.mock.calls, 0)).toEqual(['L1', 'L2', 'H1']);
    expect(ids(onFirstRound.mock.calls, 0)).toEqual(r.recorded.map((i) => i.fill.tradeId));
    r.c.stop();
  });

  it("is not called by a failed first round, then called by the next good one with that round's fills", async () => {
    const onFirstRound = vi.fn();
    const r = rig({ onFirstRound });
    r.liveReads.push(page(['A'], '', 1), page(['B']));
    await firstRound(r);
    expect(onFirstRound).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(onFirstRound).toHaveBeenCalledTimes(1);
    expect(ids(onFirstRound.mock.calls, 0)).toEqual(['B']);
    r.c.stop();
  });

  it('is not called for the second round', async () => {
    const onFirstRound = vi.fn();
    const r = rig({ onFirstRound });
    r.liveReads.push(page(['A']), page(['B']));
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(r.live.length).toBe(2);
    expect(onFirstRound).toHaveBeenCalledTimes(1);
    r.c.stop();
  });

  it('is not called when the catch-up is stopped during the first round', async () => {
    const onFirstRound = vi.fn();
    const r = rig({ onFirstRound });
    r.liveReads.push(page(['A']));
    r.record.mockImplementation(() => r.c.stop());
    await firstRound(r);
    expect(onFirstRound).not.toHaveBeenCalled();
  });

  it('catches a throw, logging the fixed line once, and the round still counts as checked', async () => {
    const onFirstRound = vi.fn(() => {
      throw new Error('boom with a secret');
    });
    const r = rig({ onFirstRound });
    r.liveReads.push(page(['A']), page(['B']));
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
    expect(onFirstRound).toHaveBeenCalledTimes(1);
    expect(r.lines.filter((l) => l === START_UP_NOT_GIVEN)).toEqual([START_UP_NOT_GIVEN]);
    expect(r.lines).toContain(CHECKED(1));
    r.c.stop();
  });

  it('awaits beforeFirstRound once, before the first fill is read or recorded', async () => {
    const seen: { recorded: number; reads: number }[] = [];
    let finished = false;
    const r = rig({
      beforeFirstRound: async () => {
        seen.push({ recorded: r.recorded.length, reads: r.live.length });
        await new Promise((resolve) => setTimeout(resolve, 5));
        finished = true;
      },
    });
    r.liveReads.push(page(['A']), page(['B']));
    r.record.mockImplementation((input) => {
      expect(finished).toBe(true);
      r.recorded.push(input);
    });
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_EVERY_MS + 10);
    expect(r.live.length).toBe(2);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A', 'B']);
    expect(seen).toEqual([{ recorded: 0, reads: 0 }]);
    r.c.stop();
  });

  it('does not call beforeFirstRound while the ledger is not ready, then calls it at the first ready round', async () => {
    const beforeFirstRound = vi.fn(async () => undefined);
    const r = rig({ beforeFirstRound });
    r.ready.value = false;
    r.liveReads.push(page(['A']));
    await firstRound(r);
    expect(beforeFirstRound).not.toHaveBeenCalled();
    expect(r.live).toEqual([]);
    r.ready.value = true;
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(beforeFirstRound).toHaveBeenCalledTimes(1);
    expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A']);
    r.c.stop();
  });

  it('does not call beforeFirstRound again after a failed first round', async () => {
    const beforeFirstRound = vi.fn(async () => undefined);
    const r = rig({ beforeFirstRound });
    r.liveReads.push(page(['A'], '', 1), page(['B']));
    await firstRound(r);
    await vi.advanceTimersByTimeAsync(FILL_RETRY_MS);
    expect(r.live.length).toBe(2);
    expect(beforeFirstRound).toHaveBeenCalledTimes(1);
    r.c.stop();
  });

  it('logs a throwing or rejecting beforeFirstRound once, and the round still records and hands over its fills', async () => {
    for (const hook of [
      (): Promise<void> => Promise.reject(new Error('boom with a secret')),
      (): Promise<void> => {
        throw new Error('boom with a secret');
      },
    ]) {
      const onFirstRound = vi.fn();
      const r = rig({ beforeFirstRound: hook, onFirstRound });
      r.liveReads.push(page(['A']), page(['B']));
      await firstRound(r);
      await vi.advanceTimersByTimeAsync(FILL_EVERY_MS);
      expect(r.lines.filter((l) => l === SNAPSHOT_NOT_TAKEN)).toEqual([SNAPSHOT_NOT_TAKEN]);
      expect(r.recorded.map((i) => i.fill.tradeId)).toEqual(['A', 'B']);
      expect(onFirstRound).toHaveBeenCalledTimes(1);
      expect(ids(onFirstRound.mock.calls, 0)).toEqual(['A']);
      r.c.stop();
    }
  });
});
