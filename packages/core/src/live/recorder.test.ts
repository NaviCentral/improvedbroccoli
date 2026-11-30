import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookSnapshotRow, SpanClose, SpanOpen, TradeRow } from '../storage/recorder-store';
import { Recorder, type BookStatus, type RecorderOptions, type RecorderStore } from './recorder';

const T0 = 1_000_000_000_000; // ms
const DAY_S = 86_400;

interface FakeSpan { id: number; ticker: string; kind: string; start: number; end: number | null; reason: string | null; seen: number }

/** An in-memory stand-in for the storage writer, with a switch to make it fail. */
function fakeStore() {
  const st = {
    calls: [] as string[],
    trades: [] as TradeRow[],
    snapshots: [] as BookSnapshotRow[],
    spans: [] as FakeSpan[],
    down: false,
    hang: false,
    dangling: 0,
    retention: [] as { more?: boolean; skipped?: 'clock' }[],
    /** While set, `putTrades` waits for it (a write that is in flight). */
    hold: undefined as undefined | Promise<void>,
    /** The same for `putBookSnapshots`. */
    holdSnapshots: undefined as undefined | Promise<void>,
    retentionCalls: 0,
    /** The policy each clean-up step was given. */
    policies: [] as unknown[],
    checkpoints: 0,
  };
  const gate = async (name: string): Promise<void> => {
    st.calls.push(name);
    if (st.hang) await new Promise(() => undefined);
    if (st.down) throw new Error('storage is unavailable');
  };
  const store: RecorderStore = {
    closeDanglingSpans: async () => {
      await gate('closeDanglingSpans');
      for (const sp of st.spans) if (sp.end === null) { sp.end = sp.seen; sp.reason = 'crash'; }
      return st.dangling;
    },
    putTrades: async (rows) => {
      await gate('putTrades');
      if (st.hold) await st.hold;
      let added = 0;
      for (const r of rows) if (!st.trades.some((t) => t.ticker === r.ticker && t.tradeId === r.tradeId)) { st.trades.push(r); added += 1; }
      return added;
    },
    putBookSnapshots: async (rows) => {
      await gate('putBookSnapshots');
      if (st.holdSnapshots) await st.holdSnapshots;
      st.snapshots.push(...rows);
      return rows.length;
    },
    openSpans: async (list: SpanOpen[]) => {
      await gate('openSpans');
      return list.map((s) => {
        const sp: FakeSpan = { id: st.spans.length + 1, ticker: s.ticker, kind: s.kind, start: s.ts, end: null, reason: null, seen: s.ts };
        st.spans.push(sp);
        return sp.id;
      });
    },
    touchSpans: async (ids, ts) => {
      await gate('touchSpans');
      for (const sp of st.spans) if (ids.includes(sp.id) && sp.end === null) sp.seen = Math.max(sp.seen, ts);
    },
    closeSpans: async (list: SpanClose[]) => {
      await gate('closeSpans');
      for (const c of list) {
        const sp = st.spans.find((x) => x.id === c.id);
        if (sp && sp.end === null) { sp.end = Math.max(sp.start, c.ts); sp.reason = c.reason; }
      }
    },
    runRetentionStep: async (_now, policy) => {
      await gate('runRetentionStep');
      st.retentionCalls += 1;
      st.policies.push(policy);
      const r = st.retention.shift() ?? { more: false };
      return { tradesDeleted: 3, snapshotsThinned: 2, snapshotsDeleted: 1, spansDeleted: 0, more: false, ...r };
    },
    checkpointWal: async () => {
      await gate('checkpointWal');
      st.checkpoints += 1;
      return { complete: true, walPages: 0 };
    },
    fileStats: async () => ({ bytes: 5_000_000, freeBytes: 1_000_000 }),
  };
  return { st, store };
}

const level = (price: number, qty: number) => ({ price, qty });
const secs = (ms: number) => Math.floor(ms / 1000);

function setup(over: Partial<RecorderOptions> = {}) {
  const f = fakeStore();
  const book = { status: 'reliable' as BookStatus | undefined, bids: [level(4100, 5)], asks: [level(4200, 3)] };
  const logs: string[] = [];
  const rec = new Recorder({
    store: f.store,
    confirmTrades: false, // these tests: a span begins when the market is wanted (see "confirmed trade subscriptions")
    now: () => Date.now(),
    book: () => ({ bids: book.bids, asks: book.asks }),
    bookStatus: () => book.status,
    log: (l) => logs.push(l),
    ...over,
  });
  return { rec, ...f, book, logs };
}

const trade = (n: number, over: Partial<Parameters<Recorder['onTrade']>[0]> = {}) => ({
  ticker: 'KX-A', tradeId: `t${n}`, yesPrice: 4200, count: n, takerSide: 'yes' as const, ts: secs(T0) + n, tsMs: null as number | null, ...over,
});
/** Lets writes happen: one flush interval, and the promises it starts. */
const flush = async (ms = 1000) => { await vi.advanceTimersByTimeAsync(ms); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe('the start', () => {
  it('closes the spans a crashed run left open BEFORE anything else is written', async () => {
    const { rec, st } = setup();
    st.dangling = 2;
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1));
    rec.start();
    await flush();
    expect(st.calls[0]).toBe('closeDanglingSpans');
    expect(st.calls.indexOf('openSpans')).toBeGreaterThan(0);
    expect(rec.stats().danglingClosed).toBe(2);
  });

  it('says how many spans a crashed run left open (a count, nothing else), and says nothing after a clean run', async () => {
    const crashed = setup();
    crashed.st.dangling = 3;
    crashed.rec.start();
    await flush();
    expect(crashed.logs).toEqual(['recorder: 3 span(s) left open by the last run were closed (it did not end with a clean quit)']);
    const clean = setup();
    clean.rec.start();
    await flush();
    expect(clean.logs).toEqual([]);
  });

  it('does not close its own new spans as dangling: the clean-up happens once, first', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    await flush(31_000);
    expect(st.calls.filter((c) => c === 'closeDanglingSpans')).toHaveLength(1);
    expect(st.spans[0]!.end).toBeNull();
  });

  it('when storage is not up yet it waits and retries, and loses nothing', async () => {
    const { rec, st } = setup();
    st.down = true;
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1));
    await flush(5000);
    expect(st.trades).toEqual([]);
    expect(rec.stats().writeFailures).toBeGreaterThan(0);
    st.down = false;
    await flush(5000);
    expect(st.calls).toContain('closeDanglingSpans');
    expect(st.trades.map((t) => t.tradeId)).toEqual(['t1']);
    expect(st.spans).toHaveLength(1);
  });
});

describe('trades and their spans', () => {
  it('records the trades of a watched market while the feed is live, in one span', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1));
    rec.onTrade(trade(2));
    await flush();
    expect(st.trades.map((t) => t.tradeId)).toEqual(['t1', 't2']);
    expect(st.spans).toEqual([expect.objectContaining({ ticker: 'KX-A', kind: 'trades', start: secs(T0), end: null })]);
    expect(rec.stats()).toMatchObject({ tradesStored: 2, spansOpened: 1, spansOpen: 1 });
  });

  it('ignores trades of a market nobody watches', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onTrade(trade(1));
    await flush();
    expect(st.trades).toEqual([]);
    expect(st.spans).toEqual([]);
  });

  it('keeps a trade the same twice only once (the store ignores a repeated trade id), and counts only new ones', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1));
    await flush();
    rec.onTrade(trade(1));
    rec.onTrade(trade(2));
    await flush();
    expect(st.trades).toHaveLength(2);
    expect(rec.stats().tradesStored).toBe(2);
  });

  it('uses the time of receipt when Kalshi gave no time', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1, { ts: null }));
    await flush();
    expect(st.trades[0]!.ts).toBe(secs(T0));
  });

  it("passes Kalshi's millisecond time on beside the second, and none for one that is missing or not a whole number", async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1, { tsMs: (secs(T0) + 1) * 1000 + 250 }));
    rec.onTrade(trade(2)); // none given
    rec.onTrade(trade(3, { tsMs: 1.5 }));
    rec.onTrade(trade(4, { tsMs: Number.NaN }));
    rec.onTrade(trade(5, { tsMs: (secs(T0) + 5) * 1000 + 0.5 })); // agrees with the second, but is not a whole number of milliseconds
    await flush();
    expect(st.trades.map((t) => [t.tradeId, t.ts, t.tsMs])).toEqual([
      ['t1', secs(T0) + 1, (secs(T0) + 1) * 1000 + 250],
      ['t2', secs(T0) + 2, null],
      ['t3', secs(T0) + 3, null],
      ['t4', secs(T0) + 4, null],
      ['t5', secs(T0) + 5, null],
    ]);
  });

  it("works the second out from the milliseconds when Kalshi gave no second, under the same check, else uses the second of receipt", async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    const now = secs(T0);
    rec.onTrade(trade(1, { ts: null, tsMs: (now - 7) * 1000 + 999 })); // rounded down
    rec.onTrade(trade(2, { ts: null, tsMs: 123_456 })); // 1970: not believed
    rec.onTrade(trade(3, { ts: null, tsMs: (now + 2 * DAY_S) * 1000 })); // two days ahead: not believed
    rec.onTrade(trade(4, { ts: null, tsMs: 1.5 })); // not a whole number of milliseconds
    rec.onTrade(trade(5, { ts: null, tsMs: Number.MAX_SAFE_INTEGER })); // a whole number, but far beyond the window
    rec.onTrade(trade(6, { ts: null, tsMs: null }));
    await flush();
    expect(st.trades.map((t) => [t.tradeId, t.ts, t.tsMs])).toEqual([
      ['t1', now - 7, (now - 7) * 1000 + 999],
      ['t2', now, null], // the milliseconds say 1970, the second is now: they disagree, so they are not stored
      ['t3', now, null],
      ['t4', now, null],
      ['t5', now, null],
      ['t6', now, null],
    ]);
  });

  it("uses Kalshi's second only within 5 minutes ahead of receipt and 30 days behind it, and never lets a bad one hold up the batch", async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    const now = secs(T0);
    const given: [number, number | null, number?][] = [
      [1, now + 300], // the edge of the window ahead: believed
      [2, now + 301], // beyond it
      [3, now - 30 * DAY_S], // the edge of the window behind: believed
      [4, now - 30 * DAY_S - 1], // beyond it
      [5, 1.5], // not a whole number
      [6, Number.NaN],
      [7, Number.MAX_SAFE_INTEGER + 2], // not a safe integer
      [8, -1],
      [9, now - 3], // an ordinary trade: believed
      [10, now - 2.5], // not a whole number, though inside the window
      [11, now + 2 * DAY_S, (now - 5) * 1000], // a second given but out of bounds: the milliseconds are not used instead
    ];
    for (const [n, ts, tsMs] of given) rec.onTrade(trade(n, tsMs === undefined ? { ts } : { ts, tsMs }));
    await flush();
    expect(st.trades).toHaveLength(given.length); // every one was written
    expect(st.trades.map((t) => [t.tradeId, t.ts])).toEqual([
      ['t1', now + 300], ['t2', now], ['t3', now - 30 * DAY_S], ['t4', now], ['t5', now], ['t6', now], ['t7', now], ['t8', now], ['t9', now - 3], ['t10', now], ['t11', now],
    ]);
  });

  it('opens no span until the feed is live, and opens them all when it comes up', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-B', 'trades', true);
    await flush();
    expect(st.spans).toEqual([]);
    rec.onFeedState('connecting');
    rec.onFeedState('live');
    await flush();
    expect(st.spans.map((s) => s.ticker).sort()).toEqual(['KX-A', 'KX-B']);
  });

  it('a lost connection ends every span (disconnect); the next live session opens new ones', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-A', 'book', true);
    await flush();
    vi.setSystemTime(T0 + 60_000);
    rec.onFeedState('reconnecting');
    await flush();
    expect(st.spans.filter((s) => s.reason === 'disconnect')).toHaveLength(2);
    expect(st.spans.every((s) => s.end === secs(T0) + 60)).toBe(true);
    vi.setSystemTime(T0 + 70_000);
    rec.onFeedState('live');
    await flush();
    const open = st.spans.filter((s) => s.end === null);
    expect(open.map((s) => `${s.kind}:${s.start}`)).toEqual([`trades:${secs(T0) + 70}`, `book:${secs(T0) + 70}`]);
  });

  it('the end of a session ends every span as a disconnect, and what the feed says next (unsynced books, missed trades) opens nothing', async () => {
    const { rec, st, book } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-A', 'book', true);
    await flush();
    rec.onSessionEnd();
    book.status = 'resyncing';
    rec.bookChanged('KX-A');
    rec.onMissedTrades();
    rec.onFeedState('reconnecting');
    await flush();
    expect(st.spans).toHaveLength(2);
    expect(st.spans.map((s) => s.reason)).toEqual(['disconnect', 'disconnect']);
  });

  it('an unwatched market (after the feed\'s grace) ends its spans with the reason unwatched, and later trades are ignored', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-A', 'book', true);
    await flush();
    rec.onWatch('KX-A', 'trades', false);
    rec.onWatch('KX-A', 'book', false);
    rec.onTrade(trade(9));
    await flush();
    expect(st.spans.map((s) => s.reason)).toEqual(['unwatched', 'unwatched']);
    expect(st.trades).toEqual([]);
  });

  it('missed trades end the span and begin another at once, so the hole is visible', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    vi.setSystemTime(T0 + 2000);
    rec.onTrade(trade(2)); // a trade at T0 + 2 s: the last thing seen before the gap
    vi.setSystemTime(T0 + 9000);
    rec.onMissedTrades();
    await flush();
    // the hole is BETWEEN the spans: the first ends at the last trade seen, the next begins when the gap was noticed
    expect(st.spans).toEqual([
      expect.objectContaining({ kind: 'trades', end: secs(T0) + 2, reason: 'resync' }),
      expect.objectContaining({ kind: 'trades', start: secs(T0) + 9, end: null }),
    ]);
  });

  it('with no trade seen since the span began, missed trades end it where it began (it claims nothing it did not see)', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    vi.setSystemTime(T0 + 9000);
    rec.onMissedTrades();
    await flush();
    expect(st.spans[0]).toMatchObject({ start: secs(T0), end: secs(T0), reason: 'resync' });
  });

  it('writes in batches no bigger than the limit, and at once when a batch is full', async () => {
    const { rec, st } = setup({ maxBatch: 100 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    for (let i = 0; i < 250; i++) rec.onTrade(trade(i));
    await vi.advanceTimersByTimeAsync(0); // no flush interval has passed: the full batches went anyway
    expect(st.trades.length).toBeGreaterThanOrEqual(200);
    await flush();
    expect(st.trades).toHaveLength(250);
    expect(st.calls.filter((c) => c === 'putTrades').length).toBeGreaterThanOrEqual(3);
  });
});

describe('the order book', () => {
  it('opens a book span and takes a snapshot the moment the book is reliable, then one a minute', async () => {
    const { rec, st, book } = setup();
    rec.start();
    rec.onFeedState('live');
    book.status = 'resyncing';
    rec.onWatch('KX-A', 'book', true);
    rec.bookChanged('KX-A');
    await flush();
    expect(st.spans.filter((s) => s.kind === 'book')).toEqual([]);
    book.status = 'reliable';
    rec.bookChanged('KX-A');
    await flush();
    expect(st.spans.filter((s) => s.kind === 'book')).toHaveLength(1);
    expect(st.snapshots).toHaveLength(1);
    expect(st.snapshots[0]).toMatchObject({ ticker: 'KX-A', ts: secs(T0) + 1, bids: [level(4100, 5)], asks: [level(4200, 3)] });
    await flush(59_000);
    expect(st.snapshots).toHaveLength(1);
    await flush(6000);
    expect(st.snapshots).toHaveLength(2);
    await flush(60_000);
    expect(st.snapshots).toHaveLength(3);
  });

  it('repeated book changes while reliable do not open spans or take snapshots', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    rec.bookChanged('KX-A');
    for (let i = 0; i < 100; i++) rec.bookChanged('KX-A');
    await flush();
    expect(st.spans.filter((s) => s.kind === 'book')).toHaveLength(1);
    expect(st.snapshots).toHaveLength(1);
  });

  it('opens no book span and takes no snapshot while the feed is not live, and opens the span when the feed comes up', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onWatch('KX-A', 'book', true); // the book is reliable, but the feed is not live
    rec.bookChanged('KX-A');
    await flush(10_000); // the clock looks too
    expect(st.spans).toEqual([]);
    expect(st.snapshots).toEqual([]);
    rec.onFeedState('live');
    await flush();
    expect(st.spans.filter((s) => s.kind === 'book')).toHaveLength(1);
    expect(st.snapshots).toHaveLength(1);
  });

  it('a book that stops being reliable without a book change is not snapshotted when the snapshot is due: its span ends (resync) instead', async () => {
    const { rec, st, book } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    await flush();
    expect(st.snapshots).toHaveLength(1);
    book.status = 'resyncing'; // no bookChanged: only the clock notices
    await flush(65_000);
    expect(st.snapshots).toHaveLength(1);
    expect(st.spans.filter((s) => s.kind === 'book')).toEqual([expect.objectContaining({ reason: 'resync' })]);
  });

  it("a book watched again starts its snapshot clock afresh: with no snapshot taken at the (re)sync, the next look takes one, not a minute after the old one", async () => {
    let have = true;
    const { rec, st } = setup({ book: () => (have ? { bids: [level(4100, 5)], asks: [level(4200, 3)] } : undefined) });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    await flush(10_000);
    expect(st.snapshots).toHaveLength(1);
    rec.onWatch('KX-A', 'book', false);
    have = false; // the book is not there yet when it is watched again: the span opens, no snapshot is taken
    rec.onWatch('KX-A', 'book', true);
    have = true;
    await flush(5000); // the next look
    await flush(2000);
    expect(st.snapshots).toHaveLength(2);
  });

  it('a book that goes out of sync ends its span (resync) and records nothing until it is back, then starts again with a snapshot', async () => {
    const { rec, st, book } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    rec.bookChanged('KX-A');
    await flush();
    vi.setSystemTime(T0 + 20_000);
    book.status = 'resyncing';
    rec.bookChanged('KX-A');
    await flush(100_000); // a minute and more with no snapshots
    expect(st.snapshots).toHaveLength(1);
    expect(st.spans[0]).toMatchObject({ reason: 'resync', end: secs(T0) + 20 });
    book.status = 'reliable';
    rec.bookChanged('KX-A');
    await flush();
    expect(st.snapshots).toHaveLength(2);
    expect(st.spans.filter((s) => s.end === null)).toHaveLength(1);
  });

  it('a book Kalshi refused ends its span with the reason refused', async () => {
    const { rec, st, book } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    rec.bookChanged('KX-A');
    await flush();
    book.status = 'unavailable';
    rec.bookChanged('KX-A');
    await flush();
    expect(st.spans[0]!.reason).toBe('refused');
  });

  it('records the book only for markets whose book is watched', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.bookChanged('KX-A');
    await flush(70_000);
    expect(st.snapshots).toEqual([]);
  });

  it('a snapshot is a copy: a later change to the book, replaced or changed in place, does not alter what was queued', async () => {
    const { rec, st, book } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    rec.bookChanged('KX-A');
    book.bids[0]!.qty = 999; // the feed's own arrays, changed in place before the write happens
    book.asks.push(level(9999, 1));
    book.bids = [level(1, 1)];
    await flush();
    expect(st.snapshots[0]!.bids).toEqual([level(4100, 5)]);
    expect(st.snapshots[0]!.asks).toEqual([level(4200, 3)]);
  });
});

describe('the clock', () => {
  it('marks open spans alive every 30 seconds, so a crash can close them at the right time', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    await flush(35_000);
    expect(st.spans[0]!.seen).toBeGreaterThanOrEqual(secs(T0) + 30);
    expect(st.calls).toContain('touchSpans');
  });

  it('a long jump of the clock (sleep) ends the spans at the last time it was seen working, and starts new ones', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush(10_000); // ticks at 5 s and 10 s: the last look was at T0 + 10 s
    vi.setSystemTime(T0 + 3_600_000); // an hour passes with no timer firing
    await flush(5000); // the next look sees the jump
    await flush(1000); // and its changes are written
    expect(st.spans[0]).toMatchObject({ reason: 'sleep', end: secs(T0) + 10 });
    expect(st.spans[1]).toMatchObject({ end: null });
    expect(st.spans[1]!.start).toBeGreaterThanOrEqual(secs(T0) + 3600);
  });

  it('a book that is reliable again without a book change is picked up at the next look of the clock: its span opens with a snapshot', async () => {
    const { rec, st, book } = setup();
    rec.start();
    rec.onFeedState('live');
    book.status = 'resyncing';
    rec.onWatch('KX-A', 'book', true);
    await flush(6000);
    expect(st.spans.filter((s) => s.kind === 'book')).toEqual([]);
    book.status = 'reliable'; // nobody calls bookChanged
    await flush(6000);
    expect(st.spans.filter((s) => s.kind === 'book')).toHaveLength(1);
    expect(st.snapshots).toHaveLength(1);
  });
});

describe('when storage fails', () => {
  it('keeps trades and span changes in order, retries, and loses nothing', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    st.down = true;
    rec.onTrade(trade(1));
    rec.onTrade(trade(2));
    vi.setSystemTime(T0 + 1000);
    rec.onFeedState('reconnecting');
    await flush(10_000);
    expect(st.trades).toEqual([]);
    expect(st.spans[0]!.end).toBeNull();
    expect(rec.stats().writeFailures).toBeGreaterThan(0);
    st.down = false;
    await flush(5000);
    expect(st.trades.map((t) => t.tradeId)).toEqual(['t1', 't2']);
    expect(st.spans[0]).toMatchObject({ reason: 'disconnect', end: secs(T0) + 1 });
  });

  it('a full buffer drops the oldest trades, counts them, and marks the hole as a span break (storage)', async () => {
    const { rec, st } = setup({ maxBufferedTrades: 100 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    st.down = true;
    for (let i = 0; i < 150; i++) rec.onTrade(trade(i));
    expect(rec.stats().dropped).toBeGreaterThan(0);
    expect(rec.stats().tradesBuffered).toBeLessThanOrEqual(100);
    st.down = false;
    await flush(5000);
    expect(st.spans.some((s) => s.reason === 'storage')).toBe(true);
    expect(st.trades.length + rec.stats().dropped).toBe(150);
  });

  it('only logs about it now and then, and never mentions a market or a price', async () => {
    const { rec, st, logs } = setup();
    st.down = true;
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-SECRET-TICKER', 'trades', true);
    rec.onTrade(trade(1, { ticker: 'KX-SECRET-TICKER', yesPrice: 4321 }));
    await flush(60_000);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.length).toBeLessThan(10);
    expect(logs.join('\n')).not.toMatch(/SECRET|4321/);
  });
});

describe('stopping', () => {
  it('ends every span with the reason shutdown and writes what it holds', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-A', 'book', true);
    rec.bookChanged('KX-A');
    await flush();
    rec.onTrade(trade(1));
    await rec.stop();
    expect(st.trades).toHaveLength(1);
    expect(st.spans.map((s) => s.reason)).toEqual(['shutdown', 'shutdown']);
  });

  it('beginShutdown ends the spans as a shutdown and ignores what the feed says as it is stopped (its connection drops)', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-A', 'book', true);
    await flush();
    rec.beginShutdown();
    rec.beginShutdown(); // twice is harmless
    rec.onSessionEnd(); // the feed stopping drops its connection
    rec.onFeedState('reconnecting');
    rec.onTrade(trade(7));
    await rec.stop();
    expect(st.spans.map((s) => s.reason)).toEqual(['shutdown', 'shutdown']);
    expect(st.spans).toHaveLength(2);
    expect(st.trades).toEqual([]);
  });

  it('waits for a write already under way, not just starts another', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    rec.onTrade(trade(1));
    await vi.advanceTimersByTimeAsync(1000); // the write starts
    rec.onTrade(trade(2));
    await rec.stop();
    expect(st.trades.map((t) => t.tradeId)).toEqual(['t1', 't2']);
  });

  it('gives up after its time limit when storage hangs, so a quit is never held up', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    st.hang = true;
    rec.onTrade(trade(1));
    let done = false;
    void rec.stop(1500).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1400);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toBe(true);
  });

  it('ignores everything after it has stopped, and stopping twice is harmless', async () => {
    const { rec, st } = setup();
    rec.start();
    await rec.stop();
    await rec.stop();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1));
    await flush(5000);
    expect(st.trades).toEqual([]);
    expect(st.spans).toEqual([]);
  });
});

describe('settings that change while it runs', () => {
  it('takes snapshots at the interval it is given, from the next look at its clock', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    rec.bookChanged('KX-A');
    await flush();
    expect(st.snapshots).toHaveLength(1);
    rec.configure({ snapshotEveryMs: 15_000 });
    await flush(20_000);
    expect(st.snapshots.length).toBeGreaterThanOrEqual(2);
    expect(st.snapshots.length).toBeLessThanOrEqual(3);
    rec.configure({ snapshotEveryMs: 300_000 });
    const before = st.snapshots.length;
    await flush(120_000);
    expect(st.snapshots).toHaveLength(before); // five minutes now
    await flush(190_000);
    expect(st.snapshots.length).toBeGreaterThan(before);
  });

  it('the clean-up keeps the rolling hour of decisions 18 and 21 by default: every trade and snapshot of the last 60 minutes, none thinned', async () => {
    const { rec, st } = setup();
    rec.start();
    await flush(61_000);
    expect(st.policies.at(-1)).toEqual({ tradesSec: 3600, snapshotFullSec: 3600, snapshotThinSec: 3600 });
  });

  it('a configure of the snapshot interval leaves what is kept as it was built, and a stray retention in it is ignored', async () => {
    const { rec, st } = setup({ retention: { tradesSec: 10, snapshotFullSec: 2, snapshotThinSec: 5 } });
    rec.start();
    rec.configure({ snapshotEveryMs: 15_000 });
    rec.configure({ retention: { tradesSec: 1, snapshotFullSec: 1, snapshotThinSec: 1 } } as unknown as { snapshotEveryMs?: number });
    await flush(61_000);
    expect(st.policies.at(-1)).toEqual({ tradesSec: 10, snapshotFullSec: 2, snapshotThinSec: 5 });
  });
});

describe('confirmed trade subscriptions', () => {
  const spansOf = (st: { spans: { kind: string; start: number }[] }) => st.spans.filter((s) => s.kind === 'trades');

  it('opens no trades span for a wanted market until Kalshi confirms the subscription, and starts it at the confirmation, not before', async () => {
    const { rec, st } = setup({ confirmTrades: true });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush(2000); // the subscription is still being confirmed: these seconds are a gap
    expect(spansOf(st)).toEqual([]);
    rec.onTradesConfirmed('KX-A');
    await flush();
    expect(spansOf(st)).toHaveLength(1);
    expect(spansOf(st)[0]!.start).toBeGreaterThanOrEqual(secs(T0) + 2);
  });

  it('a trade that arrives means the market is delivered: the span opens', async () => {
    const { rec, st } = setup({ confirmTrades: true });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1));
    await flush();
    expect(spansOf(st)).toHaveLength(1);
  });

  it('a confirmation lasts for the session only: after a disconnect the market needs confirming again', async () => {
    const { rec, st } = setup({ confirmTrades: true });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTradesConfirmed('KX-A');
    await flush();
    expect(spansOf(st)).toHaveLength(1);
    rec.onFeedState('reconnecting');
    await flush();
    rec.onFeedState('live');
    await flush(3000);
    expect(spansOf(st)).toHaveLength(1); // no new span yet
    rec.onTradesConfirmed('KX-A');
    await flush();
    expect(spansOf(st)).toHaveLength(2);
    // the same through the end of a session
    rec.onSessionEnd(Date.now());
    rec.onFeedState('live');
    await flush(2000);
    expect(spansOf(st)).toHaveLength(2);
  });

  it('a market that is no longer wanted, or was refused, must be confirmed again; a confirmation for one that is not wanted is ignored', async () => {
    const { rec, st } = setup({ confirmTrades: true });
    rec.start();
    rec.onFeedState('live');
    rec.onTradesConfirmed('KX-NONE'); // nobody wants it yet: ignored, and not remembered either
    rec.onWatch('KX-NONE', 'trades', true);
    await flush(2000);
    expect(spansOf(st)).toEqual([]); // wanted now, but never confirmed
    rec.onWatch('KX-NONE', 'trades', false);
    rec.onWatch('KX-A', 'trades', true);
    rec.onTradesConfirmed('KX-A');
    await flush();
    expect(spansOf(st).map((s) => s)).toHaveLength(1);
    rec.onWatch('KX-A', 'trades', false);
    rec.onWatch('KX-A', 'trades', true);
    await flush(2000);
    expect(spansOf(st)).toHaveLength(1); // wanted again, not confirmed again
    rec.onTradesConfirmed('KX-A');
    await flush();
    expect(spansOf(st)).toHaveLength(2);
    rec.onRefusedTrades('KX-A');
    rec.onTradesConfirmed('KX-A'); // refused for the session: no span
    await flush(2000);
    expect(spansOf(st)).toHaveLength(2);
  });

  it('missed trades end the span and begin another at once (the subscription is still confirmed)', async () => {
    const { rec, st } = setup({ confirmTrades: true });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTradesConfirmed('KX-A');
    await flush();
    rec.onMissedTrades();
    await flush();
    expect(spansOf(st)).toHaveLength(2);
  });
});

describe('a clean-up that needs no settings (decisions 18 and 21)', () => {
  it('runs a minute after the start with no settings given, on the rolling hour, and says nothing of waiting', async () => {
    const { rec, st, logs } = setup();
    rec.start();
    await flush(59_000);
    expect(st.retentionCalls).toBe(0);
    await flush(2000);
    expect(st.retentionCalls).toBe(1);
    expect(st.policies).toEqual([{ tradesSec: 3600, snapshotFullSec: 3600, snapshotThinSec: 3600 }]);
    expect(logs.some((l) => l.includes('waiting for the settings'))).toBe(false);
  });

  it('runs on the policy it was built with, when given one', async () => {
    const { rec, st } = setup({ retention: { tradesSec: 10, snapshotFullSec: 2, snapshotThinSec: 5 } });
    rec.start();
    await flush(61_000);
    expect(st.policies).toEqual([{ tradesSec: 10, snapshotFullSec: 2, snapshotThinSec: 5 }]);
  });
});

describe('retention', () => {
  it('runs a minute after the start, in steps with pauses while there is more, then folds the log in and logs counts only', async () => {
    const { rec, st, logs } = setup();
    st.retention = [{ more: true }, { more: true }, { more: false }];
    rec.start();
    await flush(59_000);
    expect(st.retentionCalls).toBe(0);
    await flush(1100);
    expect(st.retentionCalls).toBe(1); // a step, then a pause before the next
    await flush(250);
    expect(st.retentionCalls).toBe(2);
    await flush(250);
    expect(st.retentionCalls).toBe(3);
    expect(st.checkpoints).toBe(1);
    const line = logs.find((l) => l.includes('clean-up'))!;
    expect(line).toMatch(/deleted 9 trades, 3 old and 6 thinned snapshots, 0 spans; file 5\.0 MB \(1\.0 MB free\)/);
  });

  it('a clean-up with more to do takes no further step once the recorder has stopped', async () => {
    const { rec, st } = setup();
    st.retention = [{ more: true }, { more: true }, { more: false }];
    rec.start();
    await flush(60_100);
    expect(st.retentionCalls).toBe(1); // a step, then a pause before the next
    await rec.stop();
    await flush(2000);
    expect(st.retentionCalls).toBe(1);
  });

  it('runs again every minute, so the hour kept is a rolling one', async () => {
    const { rec, st } = setup();
    rec.start();
    await flush(61_000);
    expect(st.retentionCalls).toBe(1);
    await flush(60_000);
    expect(st.retentionCalls).toBe(2);
    await flush(60_000);
    expect(st.retentionCalls).toBe(3);
  });

  it('says what it deleted at most once an hour, with the counts since its last line, and folds the log in only then', async () => {
    const { rec, st, logs } = setup();
    const lines = () => logs.filter((l) => l.includes('clean-up deleted'));
    rec.start();
    await flush(61_000); // the first clean-up says its line
    expect(lines()).toHaveLength(1);
    expect(st.checkpoints).toBe(1);
    await flush(59 * 60_000); // 59 more clean-ups, each deleting, and no line
    expect(st.retentionCalls).toBe(60);
    expect(lines()).toHaveLength(1);
    expect(st.checkpoints).toBe(1);
    await flush(60_000); // the clean-up an hour after the line says the next one: the counts of the 60 since
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toMatch(/deleted 180 trades, 60 old and 120 thinned snapshots, 0 spans; file 5\.0 MB/);
    expect(st.checkpoints).toBe(2);
  });

  it('a clock set back since the last line makes the next one due at once, so the line and the folding-in do not stop for a day', async () => {
    const { rec, st, logs } = setup();
    const lines = () => logs.filter((l) => l.includes('clean-up deleted'));
    rec.start();
    await flush(61_000);
    expect(lines()).toHaveLength(1);
    vi.setSystemTime(Date.now() - 86_400_000); // set back a day
    await flush(60_000);
    expect(lines()).toHaveLength(2);
    expect(st.checkpoints).toBe(2);
  });

  it('a skip for the clock is said once while it lasts', async () => {
    const { rec, st, logs } = setup();
    st.retention = [{ skipped: 'clock' }, { skipped: 'clock' }, { skipped: 'clock' }];
    rec.start();
    await flush(4 * 60_000);
    expect(st.retentionCalls).toBeGreaterThanOrEqual(3);
    expect(logs.filter((l) => l.includes('clean-up keeps what was stored before this start'))).toHaveLength(1);
  });

  it('a clean-up that keeps failing is said once until one goes through, then once again for a new failure', async () => {
    const { rec, st, logs } = setup();
    const failed = () => logs.filter((l) => l.includes('clean-up failed')).length;
    rec.start();
    st.down = true;
    await flush(4 * 60_000); // several failed clean-ups
    expect(failed()).toBe(1);
    st.down = false;
    await flush(60_000); // one goes through
    st.down = true;
    await flush(60_000);
    expect(failed()).toBe(2);
    st.down = false;
  });

  it('a failing clean-up is reported once and does not stop the recorder', async () => {
    const { rec, st, logs } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    st.down = true;
    await flush(61_000);
    st.down = false;
    rec.onTrade(trade(1));
    await flush(5000);
    expect(logs.filter((l) => l.includes('clean-up failed'))).toHaveLength(1);
    expect(st.trades).toHaveLength(1);
  });
});

describe('a callback must never bring the core down', () => {
  it('survives a feed that throws when asked about a book', async () => {
    const { rec } = setup({
      bookStatus: () => {
        throw new Error('boom');
      },
    });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    expect(() => rec.bookChanged('KX-A')).not.toThrow();
    await flush(10_000);
    expect(rec.stats().writeFailures).toBeGreaterThan(0);
  });
});

describe('telling the pages whether a market is recorded', () => {
  it('reports a change whenever a span of the market opens or closes, and says whether it is recording now', async () => {
    const changes: string[] = [];
    const { rec } = setup({ onChange: (t) => changes.push(t) });
    rec.start();
    expect(rec.isRecording('KX-A')).toBe(false);
    rec.onWatch('KX-A', 'trades', true); // the feed is not live yet: no span, no change
    expect(rec.isRecording('KX-A')).toBe(false);
    rec.onFeedState('live');
    expect(rec.isRecording('KX-A')).toBe(false); // the span is queued, not yet written: not "recording" yet
    await flush();
    expect(rec.isRecording('KX-A')).toBe(true);
    expect(changes.length).toBeGreaterThanOrEqual(2); // opened, then written
    expect(new Set(changes)).toEqual(new Set(['KX-A']));
    rec.onWatch('KX-A', 'book', true);
    await flush();
    rec.onWatch('KX-A', 'trades', false);
    expect(rec.isRecording('KX-A')).toBe(true); // the book is still being recorded
    rec.onWatch('KX-A', 'book', false);
    expect(rec.isRecording('KX-A')).toBe(false);
    expect(rec.isRecording('KX-B')).toBe(false);
  });

  it('reports a change at once when a span closes (unwatched, or the session ends), not only when one opens', async () => {
    const changes: string[] = [];
    const { rec } = setup({ onChange: (t) => changes.push(t) });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-B', 'trades', true);
    await flush();
    changes.length = 0;
    rec.onWatch('KX-A', 'trades', false);
    expect(changes).toEqual(['KX-A']);
    changes.length = 0;
    rec.onSessionEnd();
    expect(changes).toEqual(['KX-B']);
  });

  it('a lost connection means it is not recording, and a callback that throws changes nothing else', async () => {
    const { rec, st } = setup({
      onChange: () => {
        throw new Error('boom');
      },
    });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    expect(rec.isRecording('KX-A')).toBe(true);
    rec.onSessionEnd();
    expect(rec.isRecording('KX-A')).toBe(false);
    await flush();
    expect(st.spans[0]).toMatchObject({ reason: 'disconnect' });
  });
});

describe('what a span claims', () => {
  it('a session that ended ends its spans where something last arrived, not when it was noticed (a sleep, a silent network cut)', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-A', 'book', true);
    await flush();
    vi.setSystemTime(T0 + 3_600_000); // an hour later the feed reports the connection dead
    rec.onSessionEnd(T0 + 12_000); // the last ping came 12 seconds in
    await flush();
    expect(st.spans.map((s) => [s.reason, s.end])).toEqual([['disconnect', secs(T0) + 12], ['disconnect', secs(T0) + 12]]);
  });

  it('it never ends a span in the future, and with no time given it is now', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    vi.setSystemTime(T0 + 20_000);
    rec.onSessionEnd(T0 + 99_000_000);
    await flush();
    expect(st.spans[0]!.end).toBe(secs(T0) + 20);
    const again = setup();
    again.rec.start();
    again.rec.onFeedState('live');
    again.rec.onWatch('KX-A', 'trades', true);
    await flush();
    const at = Math.floor(Date.now() / 1000);
    again.rec.onSessionEnd();
    await flush();
    expect(again.st.spans[0]!.end).toBe(at);
  });

  it('a trade time is believed up to 5 minutes ahead of receipt, not more, and a time ahead never ends a span in the future', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    const now = secs(T0);
    rec.onTrade(trade(1, { ts: now + 4 * 60, tsMs: (now + 4 * 60) * 1000 + 5 })); // 4 minutes ahead: believed
    rec.onTrade(trade(2, { ts: now + 6 * 60, tsMs: (now + 6 * 60) * 1000 + 5 })); // 6 minutes ahead: not believed, and its milliseconds are dropped with it
    await flush();
    expect(st.trades.map((t) => [t.tradeId, t.ts, t.tsMs])).toEqual([
      ['t1', now + 4 * 60, (now + 4 * 60) * 1000 + 5],
      ['t2', now, null],
    ]);
  });

  it('a trade 5 hours ahead, then a gap in the trades, ends the span at or before the second the trade arrived', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    const arrived = secs(T0) + 1;
    vi.setSystemTime(T0 + 1_000);
    rec.onTrade(trade(1, { ts: arrived + 5 * 3600 }));
    vi.setSystemTime(T0 + 20_000);
    rec.onMissedTrades();
    await flush();
    const closed = st.spans.find((s) => s.reason === 'resync');
    expect(closed).toBeDefined();
    expect(closed!.end).toBeLessThanOrEqual(arrived);
    // Even a believed time ahead (4 minutes) is only ever claimed up to the second it arrived.
    vi.setSystemTime(T0 + 30_000);
    const receipt = secs(T0) + 30;
    rec.onTrade(trade(2, { ts: receipt + 4 * 60 }));
    vi.setSystemTime(T0 + 40_000);
    rec.onMissedTrades();
    await flush();
    const ends = st.spans.filter((s) => s.reason === 'resync').map((s) => s.end!);
    expect(ends).toHaveLength(2);
    expect(ends[1]).toBe(receipt);
  });

  it('a market Kalshi refuses on the trade channel ends its trades span (refused), gets none for the rest of the session, and tries again in the next', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    rec.onRefusedTrades('KX-A');
    rec.onTrade(trade(1)); // a trade for a market that was refused: it cannot happen, but it must not reopen a span
    rec.onMissedTrades();
    await flush();
    expect(st.spans.map((s) => [s.reason, s.end !== null])).toEqual([['refused', true]]);
    expect(rec.isRecording('KX-A')).toBe(false);
    rec.onSessionEnd();
    rec.onFeedState('reconnecting');
    rec.onFeedState('live');
    await flush();
    expect(st.spans).toHaveLength(2);
    expect(st.spans[1]!.end).toBeNull();
  });

  it('an overflow ends each market span at its first DROPPED trade and begins the next at its oldest KEPT one', async () => {
    const { rec, st } = setup({ maxBufferedTrades: 100 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    vi.setSystemTime(T0 + 3_600_000); // an hour on: "now" is nowhere near the times of the trades below
    st.down = true;
    for (let i = 1; i <= 101; i++) rec.onTrade(trade(i)); // trade(i) is at T0 + i s; the 101st overflows and the oldest are dropped
    const dropped = rec.stats().dropped;
    expect(dropped).toBe(11); // down to 90
    st.down = false;
    await flush(5000);
    const first = st.spans[0]!;
    expect(first).toMatchObject({ reason: 'storage', end: secs(T0) + 1 }); // the first dropped trade
    expect(st.spans[1]).toMatchObject({ start: secs(T0) + 12 }); // the oldest kept trade: the 12th
    expect(st.trades.map((t) => t.tradeId)[0]).toBe('t12');
  });

  it('snapshots dropped while storage was down end the book span at the first one lost, once storage is back, and a new one begins', async () => {
    const takenAt: number[] = []; // the time of each snapshot taken; its price (5000 + its number) says which it was
    const { rec, st } = setup({
      maxBufferedSnapshots: 3,
      snapshotEveryMs: 1000,
      tickMs: 1000,
      book: () => {
        takenAt.push(secs(Date.now()));
        return { bids: [level(5000 + takenAt.length, 1)], asks: [] };
      },
    });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    await flush();
    st.down = true;
    await flush(10_000); // several snapshots taken, none written, some dropped
    expect(rec.stats().dropped).toBeGreaterThan(0);
    st.down = false;
    await flush(10_000);
    const first = st.spans.find((s) => s.kind === 'book')!;
    expect(first.reason).toBe('storage');
    // the span ends at the EARLIEST snapshot that was lost (the first taken that is not among those stored)
    const stored = new Set(st.snapshots.map((x) => x.bids[0]!.price));
    const firstLost = takenAt.findIndex((_, i) => !stored.has(5000 + i + 1));
    expect(firstLost).toBeGreaterThan(0);
    expect(first.end).toBe(takenAt[firstLost]);
    expect(st.spans.filter((s) => s.kind === 'book' && s.end === null)).toHaveLength(1);
  });
});

describe('gaps: no span claims a row that was dropped', () => {
  // A stored span claims a second when start <= second < end (or while it is still open).
  const claims = (sp: { start: number; end: number | null }, ts: number) => sp.start <= ts && (sp.end === null || ts < sp.end);

  it('a trades span closed during the outage (its close still queued) ends at its first dropped trade; a span opened later, which lost nothing, is left alone', async () => {
    const { rec, st } = setup({ maxBufferedTrades: 100, sleepGapMs: 1e12 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush(); // span S1 is stored
    st.down = true;
    vi.setSystemTime(T0 + 10_000);
    for (let i = 1; i <= 10; i++) rec.onTrade(trade(i)); // seconds 1 to 10, received at second 10
    vi.setSystemTime(T0 + 3_600_000);
    rec.onMissedTrades(); // S1's close is queued at the newest trade (second 10); S2 opens an hour on
    for (let i = 11; i <= 101; i++) rec.onTrade(trade(i)); // the 101st overflows: the first 11 go (seconds 1 to 11)
    expect(rec.stats().dropped).toBe(11);
    st.down = false;
    await flush(5000);
    expect(st.spans[0]).toMatchObject({ reason: 'storage', end: secs(T0) + 1 }); // S1: not at 10, as if the dropped trades were kept
    // S2 lost nothing (its rows are from later than the dropped ones): it is neither closed nor replaced, so nothing claims the hour between
    expect(st.spans).toHaveLength(2);
    expect(st.spans[1]).toMatchObject({ start: secs(T0) + 3600, end: null, reason: null });
    for (let i = 1; i <= 12; i++) for (const sp of st.spans) expect(claims(sp, secs(T0) + i)).toBe(false);
    expect(claims(st.spans[0]!, secs(T0) + 1800) || claims(st.spans[1]!, secs(T0) + 1800)).toBe(false);
    expect(st.trades.map((t) => t.tradeId)[0]).toBe('t12');
  });

  it('a span that ended exactly at a dropped trade keeps its reason: the end is exclusive, so nothing it claims was lost', async () => {
    const { rec, st } = setup({ maxBufferedTrades: 100, sleepGapMs: 1e12 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush(); // S1 is stored, from second 0
    st.down = true;
    vi.setSystemTime(T0 + 5000);
    rec.onTrade(trade(5)); // the first trade is at second 5, received then
    rec.onMissedTrades(); // S1 ends at second 5 (resync) and S2 begins there
    for (let i = 6; i <= 105; i++) rec.onTrade(trade(i)); // the 101st trade overflows: seconds 5 to 15 go, among them the one at S1's end
    expect(rec.stats().dropped).toBe(11);
    st.down = false;
    await flush(5000);
    expect(st.spans[0]).toMatchObject({ start: secs(T0), end: secs(T0) + 5, reason: 'resync' });
  });

  it('two spans closed during the outage: a dropped row inside the first does not shorten the second', async () => {
    const { rec, st } = setup({ maxBufferedTrades: 100, sleepGapMs: 1e12 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush(); // S1 is stored, from second 0
    st.down = true;
    vi.setSystemTime(T0 + 11_000);
    for (let i = 1; i <= 11; i++) rec.onTrade(trade(i)); // seconds 1 to 11
    vi.setSystemTime(T0 + 12_000);
    rec.onMissedTrades(); // S1 ends at 11, S2 begins at 12
    vi.setSystemTime(T0 + 20_000);
    rec.onTrade(trade(20));
    rec.onMissedTrades(); // S2 ends at 20, S3 begins at 20
    for (let i = 21; i <= 109; i++) rec.onTrade(trade(i)); // the 101st trade overflows: seconds 1 to 11 go
    expect(rec.stats().dropped).toBe(11);
    st.down = false;
    await flush(5000);
    expect(st.spans).toHaveLength(3);
    expect(st.spans[0]).toMatchObject({ reason: 'storage', end: secs(T0) + 1 });
    expect(st.spans[1]).toMatchObject({ start: secs(T0) + 12, end: secs(T0) + 20, reason: 'resync' }); // no row of it was lost
    expect(st.spans[2]).toMatchObject({ start: secs(T0) + 20, end: null });
  });

  it('a trades span whose market was unwatched during the outage ends at its first dropped trade when ANOTHER market overflows the buffer', async () => {
    const { rec, st } = setup({ maxBufferedTrades: 100 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-B', 'trades', true);
    await flush();
    st.down = true;
    for (let i = 1; i <= 50; i++) rec.onTrade(trade(i)); // KX-A
    vi.setSystemTime(T0 + 3_600_000);
    rec.onWatch('KX-A', 'trades', false); // closed at "now", an hour after its trades; no span open for it any more
    for (let i = 1; i <= 51; i++) rec.onTrade(trade(100 + i, { ticker: 'KX-B' })); // the 101st trade overflows: KX-A's first 11 go
    expect(rec.stats().dropped).toBe(11);
    st.down = false;
    await flush(5000);
    const a = st.spans.find((s) => s.ticker === 'KX-A')!;
    expect(a).toMatchObject({ reason: 'storage', end: secs(T0) + 1 });
    for (let i = 1; i <= 11; i++) expect(claims(a, secs(T0) + i)).toBe(false);
  });

  /** Books of two markets whose snapshots are numbered (the price says which it was), so what was lost can be read from what was stored. */
  function snapshotSetup(maxBufferedSnapshots = 3) {
    const taken: { ticker: string; ts: number; price: number }[] = [];
    const s = setup({
      maxBufferedSnapshots,
      snapshotEveryMs: 1000,
      tickMs: 1000,
      book: (ticker) => {
        const price = 5000 + taken.length;
        taken.push({ ticker, ts: secs(Date.now()), price });
        return { bids: [level(price, 1)], asks: [] };
      },
    });
    const lost = (ticker: string) => {
      const stored = new Set(s.st.snapshots.map((x) => x.bids[0]!.price));
      return taken.filter((t) => t.ticker === ticker && !stored.has(t.price));
    };
    return { ...s, taken, lost };
  }

  type Ctx = Pick<ReturnType<typeof snapshotSetup>, 'st' | 'book'>;
  it.each([
    ['the market is unwatched', (rec: Recorder) => rec.onWatch('KX-A', 'book', false)],
    ['the session ends', (rec: Recorder) => rec.onSessionEnd()],
    ['the feed stops being live', (rec: Recorder) => rec.onFeedState('reconnecting')],
    ['the book goes out of sync', (rec: Recorder, { book }: Ctx) => { book.status = 'resyncing'; rec.bookChanged('KX-A'); }],
    // a quit writes at once: the store is back by then (else the close would never be written, and nothing could be read from it)
    ['the app quits', async (rec: Recorder, { st }: Ctx) => { st.down = false; await rec.stop(); }],
  ])('a book span that ends during the outage because %s ends at the first dropped snapshot, not now', async (_name, end) => {
    const { rec, st, lost, book } = snapshotSetup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    await flush();
    st.down = true;
    await flush(10_000); // snapshots taken and not written, the oldest dropped
    expect(rec.stats().dropped).toBeGreaterThan(0);
    vi.setSystemTime(Date.now() + 60_000);
    await end(rec, { st, book }); // the span ends a minute after the snapshots were dropped
    st.down = false;
    await flush(5000);
    const lostA = lost('KX-A');
    expect(lostA.length).toBeGreaterThan(0);
    const span = st.spans.find((s) => s.kind === 'book')!;
    expect(span).toMatchObject({ reason: 'storage', end: lostA[0]!.ts });
    for (const l of lostA) expect(claims(span, l.ts)).toBe(false);
  });

  it('a book span closed during the outage (its close still queued) ends at the first snapshot dropped later, when ANOTHER market fills the buffer', async () => {
    const { rec, st, lost } = snapshotSetup(5);
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    rec.onWatch('KX-B', 'book', true);
    st.down = true; // from the start: nothing is written
    await flush(1000); // two snapshots of each (at the sync and at the first look): four waiting, the limit is five
    vi.setSystemTime(Date.now() + 5000);
    rec.onWatch('KX-A', 'book', false); // closed at "now", some seconds after its last snapshot
    expect(rec.stats().dropped).toBe(0);
    await flush(5000); // KX-B goes on taking snapshots: the buffer overflows and KX-A's go first
    expect(rec.stats().dropped).toBeGreaterThan(0);
    st.down = false;
    await flush(5000);
    const lostA = lost('KX-A');
    expect(lostA.length).toBeGreaterThan(0);
    const span = st.spans.find((s) => s.kind === 'book' && s.ticker === 'KX-A')!;
    expect(span).toMatchObject({ reason: 'storage', end: lostA[0]!.ts });
    for (const l of lostA) expect(claims(span, l.ts)).toBe(false);
  });
});

describe('gaps: the record of dropped snapshots belongs to the span that lost them', () => {
  const claims = (sp: { start: number; end: number | null }, ts: number) => sp.start <= ts && (sp.end === null || ts < sp.end);

  it('snapshots dropped from an OLD book span (closed by a resync, its close still queued) do not shorten the span opened since', async () => {
    const { rec, st, book } = setup({ maxBufferedSnapshots: 1, snapshotEveryMs: 3_600_000, sleepGapMs: 1e12 });
    rec.start();
    rec.onFeedState('live');
    st.down = true; // from the start: nothing is written
    rec.onWatch('KX-A', 'book', true); // span B1 and its snapshot (second 0)
    vi.setSystemTime(T0 + 5000);
    book.status = 'resyncing';
    rec.bookChanged('KX-A'); // B1 ends at second 5, its close queued
    vi.setSystemTime(T0 + 10_000);
    book.status = 'reliable';
    rec.bookChanged('KX-A'); // B2 and its snapshot (second 10): two snapshots over the limit of one, so the one of second 0 goes
    expect(rec.stats().dropped).toBe(1);
    st.down = false;
    await flush(5000);
    expect(st.spans).toHaveLength(2); // B2 was not closed and replaced
    expect(st.spans[0]).toMatchObject({ start: secs(T0), end: secs(T0), reason: 'storage' }); // B1 lost its only snapshot
    expect(st.spans[1]).toMatchObject({ start: secs(T0) + 10, end: null, reason: null });
    expect(claims(st.spans[1]!, secs(T0) + 10)).toBe(true);
  });

  it('a span that ends before the first snapshot it lost keeps the earlier end and its own reason', async () => {
    const taken: number[] = [];
    const { rec, st } = setup({
      maxBufferedSnapshots: 3,
      snapshotEveryMs: 1000,
      tickMs: 1000,
      sleepGapMs: 1e12,
      book: () => {
        taken.push(secs(Date.now()));
        return { bids: [level(5000, 1)], asks: [] };
      },
    });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    await flush(3000); // the snapshots of seconds 0 to 2 are written, and the one of second 3 (taken after the write) still waits
    const waiting = taken.length - 1; // the one still waiting is the oldest in the buffer, so the first to be dropped
    st.down = true;
    await flush(10_000); // snapshots are taken and not written; the oldest are dropped
    expect(rec.stats().dropped).toBeGreaterThan(0);
    const firstLost = taken[waiting]!;
    expect(firstLost).toBeGreaterThan(secs(T0));
    vi.setSystemTime(Date.now() + 60_000);
    rec.onSessionEnd((firstLost - 1) * 1000); // the last sign of life came before it
    st.down = false;
    await flush(5000);
    expect(st.spans.find((x) => x.kind === 'book')).toMatchObject({ end: firstLost - 1, reason: 'disconnect' });
  });
});

describe('a log that throws', () => {
  const boom = () => {
    throw new Error('log is broken');
  };

  it('does not stop the recorder recording, and no flush, timer or quit rejects or throws', async () => {
    const { rec, st } = setup({ log: boom });
    st.dangling = 2; // the first write logs about the crashed run's spans
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onTrade(trade(1));
    await flush();
    expect(st.trades.map((t) => t.tradeId)).toEqual(['t1']);
    expect(rec.stats().writeFailures).toBe(0); // the throwing log did not fail the write
    await flush(60_000); // the clean-up's line is logged from a timer
    st.down = true;
    rec.onTrade(trade(2));
    await flush(5000); // the failed write is logged inside the flush
    expect(rec.stats().writeFailures).toBeGreaterThan(0);
    st.down = false;
    await flush(5000);
    expect(st.trades.map((t) => t.tradeId)).toEqual(['t1', 't2']);
    await expect(rec.stop()).resolves.toBeUndefined();
  });

  it('a skipped clean-up and a clean-up that reports say so once each, through the guard (a throwing log is not taken for a failed clean-up)', async () => {
    const lines: string[] = [];
    const { rec, st } = setup({
      log: (l) => {
        lines.push(l);
        throw new Error('log is broken');
      },
    });
    st.retention.push({ skipped: 'clock' });
    await rec.runRetention();
    expect(lines).toHaveLength(2); // the guard's line, then the first clean-up's own
    expect(lines[0]).toContain('clean-up keeps what was stored before this start');
    expect(lines[1]).toContain('clean-up deleted');
    expect(st.checkpoints).toBe(1);
    await rec.runRetention(); // within the hour: no line, and the throwing log stopped nothing
    expect(lines).toHaveLength(2);
    expect(st.checkpoints).toBe(1);
  });

  it('a failing clean-up and a clean-up that reports do not reject either', async () => {
    const { rec, st } = setup({ log: boom });
    st.down = true;
    await expect(rec.runRetention()).resolves.toBeUndefined(); // fails: the line from its catch
    st.down = false;
    await expect(rec.runRetention()).resolves.toBeUndefined(); // succeeds: the report line
    expect(st.checkpoints).toBe(1);
  });
});

describe('retention, refusals, backoff and snapshots in flight', () => {
  it('retention judges the clock by data from before this start: it is given the second the recorder started', async () => {
    const calls: unknown[][] = [];
    const { rec, store } = setup({ retentionFirstDelayMs: 1000 });
    const original = store.runRetentionStep;
    store.runRetentionStep = async (...args: Parameters<typeof original>) => {
      calls.push(args);
      return original(...args);
    };
    rec.start();
    vi.setSystemTime(T0 + 30_000); // later in the run, the clock has moved on
    await flush(2000);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]![3]).toBe(secs(T0)); // (the fourth argument, after the policy and the limit)
  });

  it('a market refused on the trade channel stays refused when its panel closes and reopens in the same session (the feed never subscribes it)', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    rec.onRefusedTrades('KX-A');
    rec.onWatch('KX-A', 'trades', false); // the panel closes (after the feed's grace)
    rec.onWatch('KX-A', 'trades', true); // and opens again
    await flush();
    expect(st.spans).toHaveLength(1);
    expect(rec.isRecording('KX-A')).toBe(false);
    rec.onSessionEnd(); // a new session subscribes it afresh
    rec.onFeedState('live');
    await flush();
    expect(st.spans).toHaveLength(2);
    expect(rec.isRecording('KX-A')).toBe(true);
  });

  it('a flush timer that was already pending when a write failed still waits for the backoff', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    let fail!: (e: Error) => void;
    st.hold = new Promise<void>((_, reject) => (fail = reject));
    rec.onTrade(trade(1));
    await vi.advanceTimersByTimeAsync(1000); // the write begins and is held
    rec.onTrade(trade(2)); // a timer comes due 1 s on
    st.hold = undefined;
    fail(new Error('storage went away'));
    await vi.advanceTimersByTimeAsync(0);
    const attempts = () => st.calls.filter((c) => c === 'putTrades').length;
    const before = attempts();
    await vi.advanceTimersByTimeAsync(1500); // that timer fires inside the 2-second backoff: it must not write
    expect(attempts()).toBe(before);
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts()).toBeGreaterThan(before);
    expect(st.trades.map((t) => t.tradeId).sort()).toEqual(['t1', 't2']);
  });

  it('a snapshot being written is never counted as dropped: stored plus dropped is exactly what was taken', async () => {
    let taken = 0;
    const { rec, st } = setup({
      maxBufferedSnapshots: 3,
      snapshotEveryMs: 1000,
      tickMs: 1000,
      book: () => {
        taken += 1;
        return { bids: [level(5000 + taken, 1)], asks: [] };
      },
    });
    let release!: () => void;
    st.holdSnapshots = new Promise<void>((resolve) => (release = resolve));
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    await vi.advanceTimersByTimeAsync(3500); // a batch goes out and is held, and more snapshots are taken meanwhile
    expect(st.calls.filter((c) => c === 'putBookSnapshots')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000); // many more: the buffer is over its limit, with the batch in flight
    st.holdSnapshots = undefined;
    release();
    await rec.stop();
    expect(st.snapshots.length + rec.stats().dropped).toBe(taken);
  });
});

describe('writing', () => {
  it('writes trades and snapshots BEFORE the span changes, so a span never vouches for data that is not stored', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-A', 'book', true);
    rec.bookChanged('KX-A');
    rec.onTrade(trade(1));
    await flush();
    const writes = st.calls.filter((c) => c !== 'closeDanglingSpans');
    expect(writes.indexOf('putTrades')).toBeLessThan(writes.indexOf('openSpans'));
    expect(writes.indexOf('putBookSnapshots')).toBeLessThan(writes.indexOf('openSpans'));
    st.calls.length = 0;
    rec.onTrade(trade(2));
    rec.onWatch('KX-A', 'trades', false);
    rec.onWatch('KX-A', 'book', false);
    await flush();
    expect(st.calls.indexOf('putTrades')).toBeLessThan(st.calls.indexOf('closeSpans'));
  });

  it('the trades written while a write was in flight are not lost when an overflow trims the buffer meanwhile', async () => {
    const { rec, st } = setup({ maxBufferedTrades: 100, maxBatch: 50 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    let release!: () => void;
    st.hold = new Promise<void>((resolve) => (release = resolve));
    for (let i = 1; i <= 60; i++) rec.onTrade(trade(i)); // a batch of 50 goes out and is held
    await vi.advanceTimersByTimeAsync(10);
    for (let i = 61; i <= 150; i++) rec.onTrade(trade(i)); // the buffer overflows while that write is in flight
    const dropped = rec.stats().dropped;
    st.hold = undefined;
    release();
    await flush(5000);
    // every trade is either stored or counted as dropped: none vanishes uncounted
    expect(st.trades.length + dropped).toBe(150);
    // and the newest ones are among those stored
    expect(st.trades.some((t) => t.tradeId === 't150')).toBe(true);
  });

  it('snapshots taken while a write is in flight survive it: only the batch that was written is removed from the buffer', async () => {
    const { rec, st, book } = setup({ maxBufferedSnapshots: 3, snapshotEveryMs: 1000, tickMs: 1000 });
    let n = 0;
    const advance = async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        book.bids = [level(5000 + ++n, 1)]; // every snapshot is different
        await vi.advanceTimersByTimeAsync(1000);
      }
    };
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'book', true);
    await advance(1);
    st.down = true;
    await advance(5); // snapshots are taken and cannot be written: the buffer is full (3)
    st.down = false;
    let release!: () => void;
    st.holdSnapshots = new Promise<void>((resolve) => (release = resolve));
    await advance(3); // the retry begins: a batch of 3 goes out and is held...
    const heldBatchStarted = st.calls.filter((c) => c === 'putBookSnapshots').length;
    expect(heldBatchStarted).toBeGreaterThan(1);
    await advance(5); // ...and meanwhile more are taken (the batch in flight is never dropped to make room; the waiting ones are trimmed)
    const latestPrice = 5000 + n;
    st.holdSnapshots = undefined;
    release();
    await vi.advanceTimersByTimeAsync(10); // no further tick: only what was already in the buffer can be written now
    // the newest snapshot taken while the write was in flight was written, not removed together with the batch
    expect(st.snapshots.some((x) => x.bids[0]!.price === latestPrice)).toBe(true);
  });

  it('after a failed write nothing is tried again before the backoff has passed, however many trades arrive', async () => {
    const { rec, st } = setup({ maxBatch: 10 });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    st.down = true;
    rec.onTrade(trade(0));
    await flush(1100); // the write fails
    const attempts = () => st.calls.filter((c) => c === 'putTrades').length;
    const before = attempts();
    for (let i = 1; i <= 100; i++) rec.onTrade(trade(i)); // each full batch would ask for a write at once
    await vi.advanceTimersByTimeAsync(1500);
    expect(attempts()).toBe(before); // still inside the 2-second backoff
    await flush(1500);
    expect(attempts()).toBeGreaterThan(before);
  });

  it('a long outage does not pile up "alive" marks: one is waiting for each span, and it carries the latest time', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    st.down = true;
    await flush(300_000); // ten of the 30-second marks fall due
    st.calls.length = 0;
    st.down = false;
    await flush(10_000);
    expect(st.calls.filter((c) => c === 'touchSpans')).toHaveLength(1);
    expect(st.spans[0]!.seen).toBeGreaterThanOrEqual(secs(T0) + 270);
  });

  it('a market is "recording" only when its span has been written and the last write worked', async () => {
    const { rec, st } = setup();
    st.down = true;
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush(5000);
    expect(rec.isRecording('KX-A')).toBe(false); // nothing is stored
    st.down = false;
    await flush(5000);
    expect(rec.isRecording('KX-A')).toBe(true);
    st.down = true;
    rec.onTrade(trade(1));
    await flush(5000);
    expect(rec.isRecording('KX-A')).toBe(false); // writes are failing again
    st.down = false;
    await flush(5000);
    expect(rec.isRecording('KX-A')).toBe(true);
  });

  it('tells the pages when a span has been written, and when writes start or stop failing', async () => {
    const changes: string[] = [];
    const { rec, st } = setup({ onChange: (t) => changes.push(t) });
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    await flush();
    changes.length = 0;
    st.down = true;
    rec.onTrade(trade(1));
    await flush(3000);
    expect(changes).toContain('KX-A'); // it stopped being "recording"
    changes.length = 0;
    st.down = false;
    await flush(5000);
    expect(changes).toContain('KX-A'); // and is again
  });
});

describe('the clean-up', () => {
  it("says when the clock does not fit what was stored before the start, which is kept, and still counts this run's own clean-up", async () => {
    const { rec, st, logs } = setup();
    st.retention = [{ skipped: 'clock' }];
    rec.start();
    await flush(61_000);
    expect(logs.filter((l) => l.includes('clean-up keeps what was stored before this start'))).toHaveLength(1);
    expect(logs.some((l) => /clean-up deleted 3 trades, 1 old and 2 thinned snapshots/.test(l))).toBe(true); // the store's counts, kept by it
    expect(st.checkpoints).toBe(1);
  });

  it("the skip line fits the log's 120 characters", () => {
    expect('recorder: clean-up keeps what was stored before this start: none of it is newer than 30 days before the clock'.length).toBeLessThanOrEqual(120);
  });

  it('a quit that cuts the clean-up short is not reported as a failure; the same failure without a quit is', async () => {
    const quit = setup();
    quit.st.retention = [{ more: true }, { more: true }];
    quit.rec.start();
    await flush(60_100); // the first step runs, then a pause before the next
    expect(quit.st.retentionCalls).toBe(1);
    quit.st.down = true; // the store goes away as the quit begins
    void quit.rec.stop(50);
    await flush(2000); // the loop ends, and folding the log in fails
    expect(quit.logs.some((l) => l.includes('clean-up failed'))).toBe(false);
    const fail = setup();
    fail.st.retention = [{ more: true }, { more: true }];
    fail.rec.start();
    await flush(60_100);
    fail.st.down = true; // the same, with no quit
    await flush(2000);
    expect(fail.logs.some((l) => l.includes('clean-up failed'))).toBe(true);
  });
});

describe('which markets are being recorded', () => {
  it('lists each market once, only when a span has been written, and none while the store is failing', async () => {
    const { rec, st } = setup();
    rec.start();
    rec.onFeedState('live');
    rec.onWatch('KX-A', 'trades', true);
    rec.onWatch('KX-A', 'book', true);
    rec.onWatch('KX-B', 'trades', true);
    expect(rec.recordingTickers()).toEqual([]); // spans are waiting to be written
    await flush();
    expect(rec.recordingTickers().sort()).toEqual(['KX-A', 'KX-B']);
    rec.onWatch('KX-B', 'trades', false);
    await flush();
    expect(rec.recordingTickers()).toEqual(['KX-A']);
    st.down = true;
    rec.onTrade(trade(1));
    await flush(1100); // a write fails
    expect(rec.recordingTickers()).toEqual([]);
    expect(rec.isRecording('KX-A')).toBe(false); // the same answer as isRecording
  });
});

