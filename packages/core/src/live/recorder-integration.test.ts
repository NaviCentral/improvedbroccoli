/**
 * The recorder against the real feed (over a real socket to the fake Kalshi) and the real store: trades and book snapshots
 * land in the database, the spans show where recording stopped, a crash leaves spans that the next start closes.
 */
import { generateKeyPairSync } from 'node:crypto';
import { loadSigner } from '@improvedbroccoli/kalshi-sign';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MarketDataStore } from '../storage/store';
import { asyncApi } from '../storage/testing';
import { useTempDir } from '../test-support/temp-dir';
import { until as waitUntil } from '../test-support/wait';
import { LiveFeed } from './feed';
import { Recorder } from './recorder';
import { SyntheticKalshiWs } from './synthetic-ws';

const KEY_ID = '11111111-2222-3333-4444-555555555551';
const TICKER = 'KXSYNBUSY-TODAY-T55';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = (cond: () => boolean | Promise<boolean>, what: string, ms = 5000) => waitUntil(cond, what, ms);
const pair = generateKeyPairSync('ed25519');
const lv = (price: number, qty: number): [number, number] => [price, qty];

const tmp = useTempDir('improvedbroccoli-recint-');
let store: MarketDataStore;
let server: SyntheticKalshiWs;
let feed: LiveFeed;
let recorder: Recorder;
let url: string;
/** Set to stand for a process that has died: the first recorder's writes never get anywhere. */
let crashed = false;

beforeEach(async () => {
  crashed = false;
  store = await MarketDataStore.open(tmp.dir, 'production');
  server = new SyntheticKalshiWs({ pingIntervalMs: 60 });
  server.addKey(KEY_ID, pair.publicKey);
  url = (await server.start()).url;
});
afterEach(async () => {
  feed?.stop();
  await recorder?.stop(200);
  await server.stop();
  try {
    store.close();
  } catch {
    /* closed by the test */
  }
});

/** Wired as the core will wire it, with fast timings. */
function build(opts: { snapshotEveryMs?: number } = {}) {
  const real = asyncApi(store);
  const api = new Proxy(real, {
    get: (target, name: string) => (...args: unknown[]) => (crashed ? new Promise(() => undefined) : (target as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args)),
  });
  recorder = new Recorder({
    store: api,
    book: (t) => {
      const b = feed.bookOf(t, Number.MAX_SAFE_INTEGER);
      return b ? { bids: b.bids, asks: b.asks } : undefined;
    },
    bookStatus: (t) => feed.bookStatus(t),
    flushMs: 20,
    tickMs: 20,
    touchEveryMs: 60,
    snapshotEveryMs: opts.snapshotEveryMs ?? 100,
    sleepGapMs: 5000,
    retentionFirstDelayMs: 86_400_000,
  });
  feed = new LiveFeed({
    environment: 'production',
    url,
    graceMs: 60,
    backoffBaseMs: 20,
    backoffMaxMs: 80,
    jitter: 0,
    pingTimeoutMs: 600,
    watchdogMs: 30,
    resyncMinIntervalMs: 40,
    snapshotWaitMs: 150,
    onState: (s) => recorder.onFeedState(s),
    onData: (m) => {
      if (m.kind === 'trade') recorder.onTrade({ ticker: m.ticker, tradeId: m.tradeId, yesPrice: m.yesPrice, count: m.count, takerSide: m.takerSide, ts: m.ts, tsMs: m.tsMs });
    },
    onBook: (t) => recorder.bookChanged(t),
    onSessionEnd: (lastAliveMs) => recorder.onSessionEnd(lastAliveMs),
    onRefused: (t) => recorder.onRefusedTrades(t),
    onWatch: (t, kind, on) => recorder.onWatch(t, kind, on),
    onTradesConfirmed: (t) => recorder.onTradesConfirmed(t),
    onMissedTrades: () => recorder.onMissedTrades(),
  });
  recorder.start();
  return { api };
}

const signer = () => ({ signer: loadSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keyId: KEY_ID });
const tradesOf = () => store.getTrades(TICKER, 0, 2e9, 1000);
const spansOf = () => store.getSpans(TICKER, 0, 2e9);

describe('the recorder with the real feed and store', () => {
  it('records the trades and book snapshots of a watched market, in spans that are open while it is delivered', async () => {
    build();
    server.setBook(TICKER, [lv(4000, 100), lv(4200, 50)], [lv(4600, 70), lv(4500, 30)]);
    feed.setKey(signer());
    feed.watch(TICKER, { book: true });
    await until(() => feed.bookStatus(TICKER) === 'reliable', 'the book');
    for (let i = 0; i < 5; i++) server.pushTrade(TICKER, 4300 + i, i + 1, i % 2 ? 'no' : 'yes');
    await until(() => tradesOf().length === 5, 'the trades stored');
    expect(tradesOf().map((t) => t.yesPrice)).toEqual([4300, 4301, 4302, 4303, 4304]);
    await until(() => store.getBookSnapshots(TICKER, 0, 2e9, 100).length >= 2, 'snapshots (the first at the sync, then by the clock)');
    const snap = store.getBookSnapshots(TICKER, 0, 2e9, 100)[0]!;
    expect(snap.bids[0]).toEqual({ price: 4200, qty: 50 });
    expect(snap.asks[0]).toEqual({ price: 4500, qty: 30 });
    const spans = spansOf();
    expect(spans.map((s) => s.kind).sort()).toEqual(['book', 'trades']);
    expect(spans.every((s) => s.endTs === null)).toBe(true);
  });

  it("stores Kalshi's millisecond time of each trade beside its second", async () => {
    build();
    server.setBook(TICKER, [lv(4000, 100)], [lv(4600, 70)]);
    feed.setKey(signer());
    feed.watch(TICKER, { book: true });
    await until(() => spansOf().length === 2, 'both spans');
    // The recorder believes a time only near the clock (5 minutes ahead, 30 days behind), so this one is a few seconds ago; the message
    // carries milliseconds only, and the second is worked out from them.
    const tsMs = Math.floor((Date.now() - 5_000) / 1000) * 1000 + 123;
    server.pushTrade(TICKER, 4310, 1, 'yes', tsMs);
    await until(() => tradesOf().length === 1, 'the trade stored');
    expect(tradesOf()[0]).toMatchObject({ ts: Math.floor(tsMs / 1000), tsMs });
  });

  it("the real store takes a batch of trades with bad times: every one is written, none blocks the rest", async () => {
    // The recorder alone, against the real store: the same bad times its own test uses.
    recorder = new Recorder({
      store: asyncApi(store),
      book: () => undefined,
      bookStatus: () => undefined,
      confirmTrades: false,
      flushMs: 20,
      tickMs: 20,
      retentionFirstDelayMs: 86_400_000,
    });
    recorder.start();
    recorder.onFeedState('live');
    recorder.onWatch(TICKER, 'trades', true);
    const DAY = 86_400;
    const now = Math.floor(Date.now() / 1000);
    const bad: { ts: number | null; tsMs: number | null }[] = [
      { ts: now + DAY, tsMs: null }, // far in the future
      { ts: now + 5 * 3600, tsMs: (now + 5 * 3600) * 1000 + 7 }, // five hours ahead, with milliseconds that agree with it
      { ts: now - 31 * DAY, tsMs: null }, // long ago
      { ts: 1.5, tsMs: null }, // fractional
      { ts: Number.NaN, tsMs: null },
      { ts: Number.MAX_SAFE_INTEGER + 2, tsMs: null }, // unsafe
      { ts: -1, tsMs: null },
      { ts: now - 3, tsMs: 1.5 }, // a good second, a fractional millisecond time
      { ts: now - 3, tsMs: Number.NaN },
      { ts: now - 3, tsMs: Number.MAX_SAFE_INTEGER }, // a whole number, but not this second
      { ts: null, tsMs: 123_456 }, // only milliseconds, in 1970
      { ts: null, tsMs: (now - 7) * 1000 + 999 }, // only milliseconds, and good
      { ts: now - 3, tsMs: (now - 3) * 1000 + 250 }, // fully good
    ];
    bad.forEach((t, i) => recorder.onTrade({ ticker: TICKER, tradeId: `bad${i}`, yesPrice: 4200, count: 1, takerSide: 'yes', ...t }));
    await until(() => tradesOf().length === bad.length, 'every trade stored');
    const rows = new Map(tradesOf().map((r) => [r.tradeId, r]));
    const later = Math.floor(Date.now() / 1000);
    for (let i = 0; i < bad.length; i++) {
      const row = rows.get(`bad${i}`)!;
      expect(row).toBeDefined();
      // Whatever came in, what is stored is a whole second inside the window, and milliseconds only when they agree with it.
      expect(Number.isSafeInteger(row.ts)).toBe(true);
      expect(row.ts).toBeGreaterThanOrEqual(now - 30 * DAY);
      expect(row.ts).toBeLessThanOrEqual(later);
      if (row.tsMs !== null) expect(Math.floor(row.tsMs / 1000)).toBe(row.ts);
    }
    expect(rows.get('bad11')).toMatchObject({ ts: now - 7, tsMs: (now - 7) * 1000 + 999 });
    expect(rows.get('bad12')).toMatchObject({ ts: now - 3, tsMs: (now - 3) * 1000 + 250 });
    expect(rows.get('bad7')!.tsMs).toBeNull();
    expect(rows.get('bad1')!.tsMs).toBeNull(); // the time was not believed, so its milliseconds are not kept either
  });

  it('a lost connection closes the spans (disconnect); the reconnect opens new ones, with a fresh snapshot', async () => {
    build();
    server.setBook(TICKER, [lv(4000, 100)], [lv(4600, 70)]);
    feed.setKey(signer());
    feed.watch(TICKER, { book: true });
    await until(() => spansOf().length === 2, 'both spans');
    const before = store.getBookSnapshots(TICKER, 0, 2e9, 1000).length;
    server.disconnectAll();
    await until(() => spansOf().filter((s) => s.endReason === 'disconnect').length === 2, 'the disconnect to be marked');
    await until(() => spansOf().filter((s) => s.endTs === null).length === 2, 'new spans after the reconnect');
    server.pushTrade(TICKER, 4310, 1);
    await until(() => tradesOf().length === 1, 'a trade after the reconnect');
    await until(() => store.getBookSnapshots(TICKER, 0, 2e9, 1000).length > before, 'a snapshot after the reconnect');
    const [oldTrades, oldBook] = ['trades', 'book'].map((k) => spansOf().find((s) => s.kind === k && s.endReason === 'disconnect')!);
    const [newTrades, newBook] = ['trades', 'book'].map((k) => spansOf().find((s) => s.kind === k && s.endTs === null)!) as [NonNullable<ReturnType<typeof spansOf>[number]>, NonNullable<ReturnType<typeof spansOf>[number]>];
    expect(spansOf()).toHaveLength(4); // no zero-length spans from the order of the feed's own announcements
    expect(newTrades.startTs).toBeGreaterThanOrEqual(oldTrades!.endTs!);
    expect(newBook.startTs).toBeGreaterThanOrEqual(oldBook!.endTs!);
  });

  it('a market let go after the grace ends its spans (unwatched) and records nothing more', async () => {
    build();
    server.setBook(TICKER, [lv(4000, 100)], [lv(4600, 70)]);
    feed.setKey(signer());
    const release = feed.watch(TICKER, { book: true });
    await until(() => spansOf().length === 2, 'both spans');
    release();
    await until(() => spansOf().every((s) => s.endReason === 'unwatched'), 'the spans to close after the grace');
    const count = store.getBookSnapshots(TICKER, 0, 2e9, 1000).length;
    await sleep(300);
    expect(store.getBookSnapshots(TICKER, 0, 2e9, 1000).length).toBe(count);
  });

  it('records nothing of a book shown unrecorded (the event grid), then all of it while a panel shows the market, and nothing after its grace', async () => {
    build();
    server.setBook(TICKER, [lv(4000, 100)], [lv(4600, 70)]);
    feed.setKey(signer());
    const grid = feed.watch(TICKER, { book: true, record: false });
    await until(() => feed.bookStatus(TICKER) === 'reliable', 'the book');
    server.pushTrade(TICKER, 4300, 1);
    await sleep(300); // several snapshot intervals and flushes
    expect(spansOf()).toEqual([]);
    expect(tradesOf()).toEqual([]);
    expect(store.getBookSnapshots(TICKER, 0, 2e9, 100)).toEqual([]);
    // A book panel opens on the same market: its book is already in sync, so its span and a snapshot begin at once.
    const panel = feed.watch(TICKER, { book: true });
    await until(() => spansOf().filter((s) => s.kind === 'book').length === 1, 'the book span');
    await until(() => store.getBookSnapshots(TICKER, 0, 2e9, 100).length >= 1, 'the snapshot at the start of the span');
    await until(() => spansOf().length === 2, 'the trades span');
    server.pushTrade(TICKER, 4310, 2);
    await until(() => tradesOf().length === 1, 'the trade');
    panel();
    await until(() => spansOf().every((s) => s.endReason === 'unwatched'), 'the spans to close after the grace');
    const count = store.getBookSnapshots(TICKER, 0, 2e9, 1000).length;
    server.pushTrade(TICKER, 4320, 3);
    await sleep(300);
    expect(feed.bookStatus(TICKER)).toBe('reliable'); // the grid still has its book
    expect(store.getBookSnapshots(TICKER, 0, 2e9, 1000).length).toBe(count);
    expect(tradesOf()).toHaveLength(1);
    expect(spansOf()).toHaveLength(2);
    grid();
  });

  it('a book recorded, then shown unrecorded too: the panel leaving ends its spans, and a panel that comes again starts new ones from the synced book', async () => {
    build();
    server.setBook(TICKER, [lv(4000, 100)], [lv(4600, 70)]);
    feed.setKey(signer());
    const panel = feed.watch(TICKER, { book: true });
    await until(() => spansOf().length === 2, 'both spans');
    const grid = feed.watch(TICKER, { book: true, record: false });
    panel();
    await until(() => spansOf().every((s) => s.endReason === 'unwatched'), 'the spans to close after the grace');
    const before = store.getBookSnapshots(TICKER, 0, 2e9, 1000).length;
    const ended = spansOf().find((s) => s.kind === 'book')!;
    const again = feed.watch(TICKER, { book: true });
    await until(() => spansOf().filter((s) => s.kind === 'book' && s.endTs === null).length === 1, 'a new book span');
    await until(() => store.getBookSnapshots(TICKER, 0, 2e9, 1000).length > before, 'a snapshot at its start');
    const opened = spansOf().find((s) => s.kind === 'book' && s.endTs === null)!;
    expect(opened.startTs).toBeGreaterThanOrEqual(ended.endTs!);
    again();
    grid();
  });

  it('a clean stop ends the spans with the reason shutdown', async () => {
    build();
    server.setBook(TICKER, [lv(4000, 100)], [lv(4600, 70)]);
    feed.setKey(signer());
    feed.watch(TICKER, { book: true });
    await until(() => spansOf().length === 2, 'both spans');
    server.pushTrade(TICKER, 4310, 1);
    await until(() => tradesOf().length === 1, 'the trade');
    await recorder.stop();
    expect(spansOf().map((s) => s.endReason)).toEqual(['shutdown', 'shutdown']);
  });

  it('after a crash (no stop) the next start closes the spans at the time they were last seen alive, with the reason crash', async () => {
    build();
    server.setBook(TICKER, [lv(4000, 100)], [lv(4600, 70)]);
    feed.setKey(signer());
    feed.watch(TICKER, { book: true });
    await until(() => spansOf().length === 2, 'both spans');
    await sleep(250); // a few "alive" marks
    const lastSeen = Math.max(...spansOf().map((s) => s.lastSeenTs));
    // The process dies: nothing more is written, and nothing is closed. (A second recorder stands for the next run.)
    crashed = true;
    feed.stop();
    const next = new Recorder({ store: asyncApi(store), book: () => undefined, bookStatus: () => undefined, flushMs: 20, retentionFirstDelayMs: 86_400_000 });
    next.start();
    await until(() => spansOf().every((s) => s.endTs !== null), 'the crash to be noticed');
    expect(spansOf().map((s) => s.endReason)).toEqual(['crash', 'crash']);
    expect(spansOf().every((s) => s.endTs! >= lastSeen - 1 && s.endTs! <= lastSeen + 1)).toBe(true);
    expect(next.stats().danglingClosed).toBe(2);
    await next.stop(200);
  });
});
