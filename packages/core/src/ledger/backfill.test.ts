import { describe, expect, it, vi } from 'vitest';
import type { FillReader, FillsQuery, FillsRead, RestFill } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { PrivateFill } from '../live/private-messages';
import { createRecordsBackfill, type BackfillDeps } from './backfill';
import { FILL_MAX_PAGES, FILL_PAGE_LIMIT } from './fill-catchup';
import { RECORDS_START_MIN_TS, RECORDS_START_MS } from './records-start';

// The records backfill against fake deps: everything here is synthetic.

const NOW = 1_800_000_000_000;
/** A fill's time well inside the records (2026-05-28), unless a test gives its own. */
const IN_2026 = 1_780_000_000_000;

const rest = (id: string, ticker?: string, tsMs: number | null = IN_2026): RestFill => ({
  fill: { tradeId: id, ...(ticker === undefined ? {} : { ticker }), ...(tsMs === null ? {} : { tsMs }) } as PrivateFill,
  raw: `{"trade_id":"${id}"}`,
});
/** A page of fills each with its own time: `[id, ticker, tsMs]`. */
const pageAt = (items: [string, string, number | null][], cursor = ''): FillsRead => ({
  kind: 'ok',
  fills: items.map(([id, ticker, tsMs]) => rest(id, ticker, tsMs)),
  cursor,
  skipped: 0,
});
const page = (ids: string[], cursor = '', skipped = 0): FillsRead => ({ kind: 'ok', fills: ids.map((id) => rest(id)), cursor, skipped });
/** A page whose fills each name a market: `id@TICKER`. */
const pageOf = (items: string[], cursor = ''): FillsRead => ({
  kind: 'ok',
  fills: items.map((i) => rest(i.split('@')[0] ?? i, i.split('@')[1])),
  cursor,
  skipped: 0,
});
const mkt = (over: Partial<Market> = {}): Market =>
  ({ status: 'finalized', result: 'yes', settlementValue: null, settlementTs: 1_790_000_000, closeTs: 1_789_000_000, ...over }) as Market;

const E_FILLS = "Kalshi's fills could not all be read. Try again in a moment.";
const E_DRAINED = "improvedbroccoli's ledger is still writing what was read; try again in a moment.";
const E_MARKETS = "Kalshi couldn't be reached for the market results; read again to continue.";

interface Rig {
  deps: BackfillDeps;
  calls: string[];
  recorded: string[][];
  results: { ticker: string; settledMs: number; raw: string }[];
  signals: AbortSignal[];
}

/** The reader's pages: the live tier's, then the older tier's, each read once from the records' start. */
function rig(over: Partial<BackfillDeps> = {}, live: FillsRead[] = [page([])], old: FillsRead[] = [page([])]): Rig {
  const calls: string[] = [];
  const recorded: string[][] = [];
  const results: Rig['results'] = [];
  const signals: AbortSignal[] = [];
  let liveAt = 0;
  let oldAt = 0;
  const fills: FillReader = {
    async getFills(q: FillsQuery): Promise<FillsRead> {
      calls.push(`live:${q.cursor ?? ''}:${q.limit}:${q.minTs ?? 'none'}`);
      return live[liveAt++] ?? page([]);
    },
    async getHistoricalFills(q: FillsQuery): Promise<FillsRead> {
      calls.push(`old:${q.cursor ?? ''}:${q.limit}:${q.minTs ?? 'none'}`);
      return old[oldAt++] ?? page([]);
    },
    async historicalCutoff() {
      throw new Error('the backfill never asks for the cutoff');
    },
  };
  const deps: BackfillDeps = {
    fills,
    record: async (f) => {
      recorded.push(f.map((x) => x.fill.tradeId));
      return f.length - 1;
    },
    drained: async () => true,
    tickers: async () => ({ held: [], settled: [] }),
    market: async (t, signal) => {
      calls.push(`market:${t}`);
      signals.push(signal);
      return mkt();
    },
    addResult: async (i) => {
      results.push(i);
      return true;
    },
    now: () => NOW,
    ...over,
  };
  return { deps, calls, recorded, results, signals };
}

async function finished(b: ReturnType<typeof createRecordsBackfill>): Promise<void> {
  await vi.waitFor(() => expect(b.state().status).not.toBe('running'), { timeout: 2000 });
}

/** A promise settled from outside, for holding a dep part-way. */
function gate<T = void>(): { promise: Promise<T>; open: (v: T) => void } {
  let open!: (v: T) => void;
  const promise = new Promise<T>((r) => (open = r));
  return { promise, open };
}

describe('the records backfill', () => {
  it("reads each tier once from the records' start, with no subaccount, in order, and counts what it read and what was new", async () => {
    const r = rig({}, [page(['a', 'b'], 'c1'), page(['c'])], [page(['e', 'f'])]);
    const b = createRecordsBackfill(r.deps);
    expect(b.state().status).toBe('idle');
    b.start();
    expect(b.state().status).toBe('running');
    expect(b.state().step).toBe('Reading fills from Kalshi…');
    expect(b.state().startedAtMs).toBe(NOW);
    await finished(b);
    expect(r.calls).toEqual([`live::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`, `live:c1:${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`, `old::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`]);
    expect(r.recorded).toEqual([['a', 'b'], ['c'], ['e', 'f']]);
    expect(b.state()).toMatchObject({
      status: 'done',
      step: '',
      fillsRead: 5,
      fillsAdded: 2, // the fake counts all but one of each page as new: 1 + 0 + 1
      marketsToRead: 0,
      marketsRead: 0,
      resultsAdded: 0,
      marketsSkipped: 0,
      marketsFailed: 0,
      fillsUnreadable: 0,
      resultsFromClose: 0,
      startedAtMs: NOW,
      endedAtMs: NOW,
      error: null,
    });
  });

  it("says what it is doing in the owner's words", async () => {
    const steps: string[] = [];
    const r = rig({}, [page(['a', 'b'], 'c1'), page(['c'])]);
    const reader = r.deps.fills;
    const record = r.deps.record;
    let b!: ReturnType<typeof createRecordsBackfill>;
    r.deps.record = async (f) => {
      steps.push(b.state().step);
      return record(f);
    };
    r.deps.fills = {
      ...reader,
      getHistoricalFills: async (q) => {
        steps.push(b.state().step);
        return reader.getHistoricalFills(q);
      },
    };
    r.deps.tickers = async () => {
      steps.push(b.state().step);
      return { held: ['M1', 'M2', 'M3'], settled: [] };
    };
    r.deps.market = async () => {
      steps.push(b.state().step);
      return mkt();
    };
    b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(steps).toEqual([
      'Reading fills from Kalshi…',
      'Reading fills from Kalshi: 2 so far…',
      "Reading fills from Kalshi's older records…", // as the older records are asked for
      "Reading fills from Kalshi's older records…", // as the market list is asked for (the older list had no fill)
      'Reading market results: 0 of 3',
      'Reading market results: 1 of 3',
      'Reading market results: 2 of 3',
    ]);
    expect(b.state().step).toBe('');
  });

  it('groups thousands in the counts', async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `f${i}`);
    const seen: string[] = [];
    const r = rig({}, [page(ids, 'c1'), page(ids)]);
    let b!: ReturnType<typeof createRecordsBackfill>;
    const record = r.deps.record;
    r.deps.record = async (f) => {
      const n = await record(f);
      seen.push(b.state().step);
      return n;
    };
    b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(seen[1]).toBe('Reading fills from Kalshi: 1,000 so far…'); // the step before this page's counts are added
    expect(b.state().fillsRead).toBe(2000);
  });

  it("waits for the ledger's queue after each page, before the next page, and before the market list", async () => {
    const g = gate<boolean>();
    const pending: string[] = [];
    const r = rig({}, [page(['a'], 'c1'), page(['b'])]);
    r.deps.record = async (f) => {
      pending.push(...f.map((x) => x.fill.tradeId)); // the writes stay pending until drained says so
      r.calls.push('record');
      return f.length;
    };
    let drains = 0;
    r.deps.drained = async () => {
      r.calls.push('drained');
      return drains++ === 0 ? g.promise : true;
    };
    r.deps.tickers = async () => {
      r.calls.push('tickers');
      return { held: [], settled: [] };
    };
    const b = createRecordsBackfill(r.deps);
    b.start();
    await vi.waitFor(() => expect(r.calls).toEqual([`live::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`, 'record', 'drained']));
    await new Promise((res) => setTimeout(res, 20));
    expect(r.calls).toEqual([`live::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`, 'record', 'drained']); // the second page isn't asked for while the queue is full
    expect(b.state().status).toBe('running');
    g.open(true);
    await finished(b);
    expect(r.calls).toEqual([
      `live::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`,
      'record',
      'drained',
      `live:c1:${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`,
      'record',
      'drained',
      `old::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`,
      'drained', // before the market list, whatever the last page was
      'tickers',
    ]);
    expect(b.state().status).toBe('done');
  });

  it('fails the run in plain words when the ledger does not empty its queue in time, after a page or before the market list', async () => {
    const afterPage = rig({ drained: async () => false, tickers: async () => { throw new Error('not reached'); } }, [page(['a'], 'c1'), page(['b'])]);
    const a = createRecordsBackfill(afterPage.deps);
    a.start();
    await finished(a);
    expect(a.state()).toMatchObject({ status: 'failed', error: E_DRAINED, step: '', endedAtMs: NOW, fillsRead: 1 });
    expect(afterPage.calls).toEqual([`live::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`]); // no second page

    let n = 0;
    const beforeTickers = rig({ drained: async () => ++n < 1, tickers: async () => { throw new Error('not reached'); } });
    const t = createRecordsBackfill(beforeTickers.deps);
    t.start();
    await finished(t);
    expect(t.state()).toMatchObject({ status: 'failed', error: E_DRAINED });

    const throwing = createRecordsBackfill(rig({ drained: async () => { throw new Error('queue broke'); } }, [page(['a'])]).deps);
    throwing.start();
    await finished(throwing);
    expect(throwing.state()).toMatchObject({ status: 'failed', error: E_DRAINED });
  });

  it("cancelling while the ledger's queue empties ends as cancelled, not failed, and the wait's signal is the run's", async () => {
    const g = gate<boolean>();
    let signal: AbortSignal | undefined;
    const r = rig(
      {
        drained: (sg) => {
          signal = sg;
          return g.promise;
        },
      },
      [page(['a'])],
    );
    const b = createRecordsBackfill(r.deps);
    b.start();
    await vi.waitFor(() => expect(signal).toBeDefined());
    b.cancel();
    expect(signal?.aborted).toBe(true);
    g.open(false); // what a real wait gives when the signal fires
    await new Promise((res) => setTimeout(res, 20));
    expect(b.state()).toMatchObject({ status: 'cancelled', error: null });
  });

  it('writes a market result from Kalshi\'s read: yes, no and scalar, in improvedbroccoli\'s units, with the exact record text', async () => {
    const markets: Record<string, Market | null> = {
      Y: mkt({ result: 'yes', settlementTs: 1_790_000_001 }),
      N: mkt({ result: 'no', status: 'settled', settlementTs: 1_790_000_002 }),
      S: mkt({ result: 'scalar', settlementValue: 3750, settlementTs: 1_790_000_003 }),
      YV: mkt({ result: 'yes', settlementValue: 10000, settlementTs: 1_790_000_004 }), // a value that agrees is trusted
      NV: mkt({ result: 'no', settlementValue: 0, settlementTs: 1_790_000_005 }),
      C: mkt({ result: 'yes', settlementTs: null, closeTs: 1_789_000_004 }),
    };
    const r = rig({
      tickers: async () => ({ held: Object.keys(markets), settled: [] }),
      market: async (t) => markets[t] ?? null,
    });
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(r.results).toEqual([
      { ticker: 'Y', settledMs: 1_790_000_001_000, raw: '{"ticker":"Y","status":"finalized","result":"yes","yes_payout":10000,"settled_ms":1790000001000}' },
      { ticker: 'N', settledMs: 1_790_000_002_000, raw: '{"ticker":"N","status":"settled","result":"no","yes_payout":0,"settled_ms":1790000002000}' },
      { ticker: 'S', settledMs: 1_790_000_003_000, raw: '{"ticker":"S","status":"finalized","result":"scalar","yes_payout":3750,"settled_ms":1790000003000}' },
      { ticker: 'YV', settledMs: 1_790_000_004_000, raw: '{"ticker":"YV","status":"finalized","result":"yes","yes_payout":10000,"settled_ms":1790000004000}' },
      { ticker: 'NV', settledMs: 1_790_000_005_000, raw: '{"ticker":"NV","status":"finalized","result":"no","yes_payout":0,"settled_ms":1790000005000}' },
      {
        ticker: 'C',
        settledMs: 1_789_000_004_000,
        raw: '{"ticker":"C","status":"finalized","result":"yes","yes_payout":10000,"settled_ms":1789000004000,"settled_ms_from":"close"}',
      },
    ]);
    expect(b.state()).toMatchObject({ status: 'done', marketsToRead: 6, marketsRead: 6, resultsAdded: 6, marketsSkipped: 0, marketsFailed: 0 });
  });

  it('skips a market not settled, with no result, void, scalar without a value, or not on Kalshi, and counts one whose read fails apart, and goes on', async () => {
    const markets: Record<string, Market | null | 'throws'> = {
      OPEN: mkt({ status: 'active', result: null }),
      DECIDED: mkt({ status: 'determined', result: 'yes' }),
      EMPTY: mkt({ result: '' }),
      VOID: mkt({ result: 'void' }),
      SCALAR: mkt({ result: 'scalar', settlementValue: null }),
      GONE: null,
      FAILS: 'throws',
      GOOD: mkt({ result: 'no' }),
    };
    const r = rig({
      tickers: async () => ({ held: Object.keys(markets), settled: [] }),
      market: async (t) => {
        const m = markets[t];
        if (m === 'throws') throw new Error('429 from Kalshi');
        return m ?? null;
      },
    });
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(r.results.map((x) => x.ticker)).toEqual(['GOOD']);
    expect(b.state()).toMatchObject({ status: 'done', error: null, marketsToRead: 8, marketsRead: 8, resultsAdded: 1, marketsSkipped: 6, marketsFailed: 1 });
  });

  it("records nothing for a yes or no result whose settlement value disagrees with it, and counts it skipped", async () => {
    const markets: Record<string, Market> = {
      YES9000: mkt({ result: 'yes', settlementValue: 9000 }),
      YES0: mkt({ result: 'yes', settlementValue: 0 }),
      NO10000: mkt({ result: 'no', settlementValue: 10000 }),
      NO500: mkt({ result: 'no', settlementValue: 500 }),
      FINE: mkt({ result: 'yes', settlementValue: 10000 }),
    };
    const r = rig({
      tickers: async () => ({ held: Object.keys(markets), settled: [] }),
      market: async (t) => markets[t] ?? null,
    });
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(r.results.map((x) => x.ticker)).toEqual(['FINE']);
    expect(b.state()).toMatchObject({ status: 'done', resultsAdded: 1, marketsSkipped: 4, marketsFailed: 0 });
  });

  it('counts the results recorded with the close time apart', async () => {
    const markets: Record<string, Market> = {
      C1: mkt({ settlementTs: null, closeTs: 1_789_000_001 }),
      C2: mkt({ result: 'no', settlementTs: null, closeTs: 1_789_000_002 }),
      C3: mkt({ settlementTs: null, closeTs: 1_789_000_003 }), // the ledger already had it: not recorded now, not counted
      S1: mkt({ settlementTs: 1_790_000_001 }),
    };
    const r = rig({
      tickers: async () => ({ held: Object.keys(markets), settled: [] }),
      market: async (t) => markets[t] ?? null,
      addResult: async (i) => i.ticker !== 'C3',
    });
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(b.state()).toMatchObject({ status: 'done', resultsAdded: 3, resultsFromClose: 2, marketsSkipped: 0 });
  });

  it('counts failed market reads apart, ends the run when the fifth in a row fails, and a read that works starts the count again', async () => {
    const tickers = ['F1', 'F2', 'F3', 'F4', 'OK', 'F5', 'F6', 'F7', 'F8', 'GONE'];
    const throwsAt = (t: string): boolean => t.startsWith('F');
    const a = rig({
      tickers: async () => ({ held: tickers, settled: [] }),
      market: async (t) => {
        if (throwsAt(t)) throw new Error('KXTICKER-1 secret 503');
        return t === 'GONE' ? null : mkt();
      },
    });
    const ra = createRecordsBackfill(a.deps);
    ra.start();
    await finished(ra);
    expect(ra.state()).toMatchObject({ status: 'done', error: null, marketsRead: 10, resultsAdded: 1, marketsFailed: 8, marketsSkipped: 1 }); // four, a success, four, then a market Kalshi lacks

    const calls: string[] = [];
    const b = rig({
      tickers: async () => ({ held: ['F1', 'F2', 'F3', 'F4', 'F5', 'F6'], settled: [] }),
      market: async (t) => {
        calls.push(t);
        throw new Error('503');
      },
    });
    const rb = createRecordsBackfill(b.deps);
    rb.start();
    await finished(rb);
    expect(calls).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
    expect(rb.state()).toMatchObject({ status: 'failed', error: E_MARKETS, marketsFailed: 5, resultsAdded: 0, step: '' });
    expect(rb.state().error).not.toMatch(/F\d|503/);
  });

  it('adds the markets of the fills this run read to the markets to read, once each, and leaves out those that have a record', async () => {
    const r = rig(
      {
        tickers: async () => ({ held: ['A', 'B'], settled: ['B', 'Y'] }),
      },
      [pageOf(['f1@X', 'f2@Y', 'f3@A'], 'c1'), pageOf(['f4@X'])],
      [pageOf(['f5@Z', 'f6'])],
    );
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(r.calls.filter((c) => c.startsWith('market:')).sort()).toEqual(['market:A', 'market:X', 'market:Z']);
    expect(b.state()).toMatchObject({ status: 'done', marketsToRead: 3, marketsRead: 3, resultsAdded: 3 });
  });

  it('does not count a result the ledger already had, and does not read a market that already has a record or the same market twice', async () => {
    const r = rig({
      tickers: async () => ({ held: ['A', 'B', 'A', 'C'], settled: ['B'] }),
      addResult: async (i) => i.ticker === 'A',
    });
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(r.calls).toEqual([`live::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`, `old::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`, 'market:A', 'market:C']);
    expect(b.state()).toMatchObject({ marketsToRead: 2, marketsRead: 2, resultsAdded: 1, marketsSkipped: 0 });
  });

  it("asks every page of both tiers from one second before the records' start (2026-01-01 00:00 US Eastern), never from the beginning", async () => {
    const r = rig({}, [page(['a'], 'c1'), page(['b'], 'c2'), page(['c'])], [page(['d'], 'o1'), page(['e'])]);
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    const asked = r.calls.filter((c) => c.startsWith('live:') || c.startsWith('old:'));
    expect(asked).toHaveLength(5);
    for (const c of asked) expect(c.endsWith(`:${RECORDS_START_MIN_TS}`)).toBe(true);
    expect(RECORDS_START_MIN_TS).toBe(RECORDS_START_MS / 1000 - 1);
  });

  it("records no fill timed before the records' start that Kalshi returns anyway, counts none of them and reads none of their markets", async () => {
    const r = rig(
      {},
      [pageAt([['before', 'OLD', RECORDS_START_MS - 1], ['at', 'AT', RECORDS_START_MS], ['epoch', 'ZERO', 0]], 'c1'), pageAt([['after', 'NEW', RECORDS_START_MS + 1]])],
      [pageAt([['older', 'OLDER', RECORDS_START_MS - 86_400_000], ['untimed', 'NOTIME', null]])],
    );
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(r.recorded).toEqual([['at'], ['after']]); // the older tier's page held nothing from 2026: nothing is handed over
    expect(r.calls.filter((c) => c.startsWith('market:')).sort()).toEqual(['market:AT', 'market:NEW']);
    expect(b.state()).toMatchObject({ status: 'done', fillsRead: 2, fillsUnreadable: 1, marketsToRead: 2 }); // the untimed fill counts as unreadable
  });

  it("goes on past a page that held only fills from before the records' start", async () => {
    const r = rig({}, [pageAt([['old', 'OLD', RECORDS_START_MS - 1]], 'c1'), pageAt([['new', 'NEW', RECORDS_START_MS]])]);
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(r.calls.filter((c) => c.startsWith('live:'))).toEqual([`live::${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`, `live:c1:${FILL_PAGE_LIMIT}:${RECORDS_START_MIN_TS}`]);
    expect(r.recorded).toEqual([['new']]);
    expect(b.state()).toMatchObject({ status: 'done', fillsRead: 1 });
  });

  it("fails the run in plain words when a page cannot be read, with nothing of Kalshi's text, and says so for each way a page goes wrong", async () => {
    const failed: FillsRead = { kind: 'failed', code: 'unreadable' };
    const cases: [string, FillsRead[], Partial<BackfillDeps>][] = [
      ['a page that failed', [failed], {}],
      ['a cursor that comes again', [page(['a'], 'c1'), page(['b'], 'c1')], {}],
      ['a reader that throws', [], { fills: { getFills: async () => { throw new Error('boom'); }, getHistoricalFills: async () => page([]), historicalCutoff: async () => { throw new Error('x'); } } }],
    ];
    for (const [, live, over] of cases) {
      const r = rig({ tickers: async () => { throw new Error('not reached'); }, ...over }, live);
      const b = createRecordsBackfill(r.deps);
      b.start();
      await finished(b);
      const s = b.state();
      expect(s.status).toBe('failed');
      expect(s.error).toBe(E_FILLS);
      expect(s.step).toBe('');
      expect(s.endedAtMs).toBe(NOW);
    }
  });

  it('records the readable fills of a page with unreadable items, counts the unreadable ones, goes on to the next page and ends done', async () => {
    const r = rig({}, [page(['a'], 'c1', 2), page(['b'], 'c2', 0), page([], 'c3', 1), page(['c'])], [page(['d'], '', 3)]);
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(r.recorded).toEqual([['a'], ['b'], ['c'], ['d']]);
    expect(b.state()).toMatchObject({ status: 'done', error: null, fillsRead: 4, fillsUnreadable: 6 });
  });

  it('fails when the pages run past the cap', async () => {
    let n = 0;
    const r = rig();
    r.deps.fills = { ...r.deps.fills, getFills: async () => page([], `c${n++}`) };
    const b = createRecordsBackfill(r.deps);
    b.start();
    await finished(b);
    expect(n).toBe(FILL_MAX_PAGES);
    expect(b.state()).toMatchObject({ status: 'failed', error: E_FILLS });
  });

  it('fails in plain words when the ledger or the market list cannot be had', async () => {
    const l = createRecordsBackfill(rig({ record: async () => { throw new Error('disk'); } }, [page(['a'])]).deps);
    l.start();
    await finished(l);
    expect(l.state()).toMatchObject({ status: 'failed', error: "improvedbroccoli's ledger could not keep what was read. Try again in a moment." });

    const t = createRecordsBackfill(rig({ tickers: async () => { throw new Error('KXTICKER-1 db'); } }).deps);
    t.start();
    await finished(t);
    expect(t.state()).toMatchObject({ status: 'failed', error: "improvedbroccoli's ledger could not list the markets traded. Try again in a moment." });

    const w = createRecordsBackfill(
      rig({ tickers: async () => ({ held: ['A'], settled: [] }), addResult: async () => { throw new Error('db'); } }).deps,
    );
    w.start();
    await finished(w);
    expect(w.state()).toMatchObject({ status: 'failed', error: "improvedbroccoli's ledger could not keep what was read. Try again in a moment." });
  });

  it('cancels mid-run: the state says so at once, nothing read after it is recorded, and the market read\'s signal is aborted', async () => {
    const g = gate<Market | null>();
    const r = rig({
      tickers: async () => ({ held: ['A', 'B'], settled: [] }),
    });
    r.deps.market = async (t, signal) => {
      r.calls.push(`market:${t}`);
      r.signals.push(signal);
      return g.promise;
    };
    const b = createRecordsBackfill(r.deps);
    b.start();
    await vi.waitFor(() => expect(r.calls.filter((c) => c.startsWith('market:'))).toEqual(['market:A']));
    expect(r.signals[0]?.aborted).toBe(false);
    b.cancel();
    expect(b.state()).toMatchObject({ status: 'cancelled', step: '', endedAtMs: NOW, error: null });
    expect(r.signals[0]?.aborted).toBe(true);
    g.open(mkt());
    await new Promise((res) => setTimeout(res, 20));
    expect(r.results).toEqual([]);
    expect(r.calls.filter((c) => c.startsWith('market:'))).toEqual(['market:A']);
    expect(b.state().status).toBe('cancelled');
    expect(b.state().marketsRead).toBe(0);
  });

  it('cancels between fill pages', async () => {
    const g = gate<FillsRead>();
    const r = rig();
    let reads = 0;
    r.deps.fills = {
      ...r.deps.fills,
      getFills: async () => {
        reads++;
        return reads === 1 ? page(['a'], 'c1') : g.promise;
      },
    };
    const b = createRecordsBackfill(r.deps);
    b.start();
    await vi.waitFor(() => expect(reads).toBe(2));
    b.cancel();
    g.open(page(['b'], 'c2'));
    await new Promise((res) => setTimeout(res, 20));
    expect(reads).toBe(2);
    expect(r.recorded).toEqual([['a']]);
    expect(b.state()).toMatchObject({ status: 'cancelled', fillsRead: 1 });
  });

  it('ignores start during a run, keeps a finished run\'s state until the next start, and a cancelled run can be run again', async () => {
    const g = gate<FillsRead>();
    const r = rig();
    const live = vi.fn(() => g.promise);
    r.deps.fills = { ...r.deps.fills, getFills: live };
    const b = createRecordsBackfill(r.deps);
    b.start();
    b.start();
    expect(live).toHaveBeenCalledTimes(1);
    g.open(page([]));
    await finished(b);
    const done = b.state();
    expect(done.status).toBe('done');
    expect(b.state()).toEqual(done);
    b.cancel(); // nothing is running: no change
    expect(b.state()).toEqual(done);
    b.start();
    expect(b.state()).toMatchObject({ status: 'running', fillsRead: 0, endedAtMs: null });
    expect(live).toHaveBeenCalledTimes(2);
    await finished(b);
    b.start();
    b.cancel();
    expect(b.state().status).toBe('cancelled');
    b.start();
    expect(b.state().status).toBe('running');
    await finished(b);
    expect(b.state().status).toBe('done');
  });

  it('stop ends a run with no change to the state after, and no run begins after it', async () => {
    const g = gate<FillsRead>();
    const r = rig();
    r.deps.fills = { ...r.deps.fills, getFills: () => g.promise };
    const b = createRecordsBackfill(r.deps);
    b.start();
    b.stop();
    const before = b.state();
    g.open(page(['a']));
    await new Promise((res) => setTimeout(res, 20));
    expect(b.state()).toEqual(before);
    expect(r.recorded).toEqual([]);
    b.start();
    expect(b.state()).toEqual(before);
  });

  it('hands back a copy of the state', () => {
    const b = createRecordsBackfill(rig().deps);
    const s = b.state();
    s.status = 'done';
    expect(b.state().status).toBe('idle');
  });
});
