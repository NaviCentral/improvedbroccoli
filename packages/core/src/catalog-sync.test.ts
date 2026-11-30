import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CatalogSync,
  FULL_SYNC_MAX_AGE_SECONDS,
  GUARDED_RECHECK_SECONDS,
  INCREMENTAL_OVERLAP_SECONDS,
  META_FULL_SYNC_AT,
  META_REFRESH_AT,
  type CatalogClient,
  type SyncProgress,
} from './catalog-sync';
import { KalshiHttpError, type EventQuery, type MarketQuery } from './kalshi/client';
import { event, market, series } from './kalshi/fixtures';
import type { KalshiEvent, Market, Series } from './kalshi/types';
import { MarketDataStore } from './storage/store';
import { asyncApi } from './storage/testing';
import { useTempDir } from './test-support/temp-dir';

const mk = (ticker: string, status: string, extra: Record<string, unknown> = {}): Market =>
  market({ ticker, status, event_ticker: `EV-${ticker.split('-')[1] ?? 'X'}`, ...extra });
const ev = (eventTicker: string, seriesTicker = 'KXTEST'): KalshiEvent =>
  event({ event_ticker: eventTicker, series_ticker: seriesTicker });
const se = (ticker: string): Series => series({ ticker });

/** A fake Kalshi: serves canned pages, records every call, and can be told to fail. */
class FakeClient implements CatalogClient {
  environment: 'production' = 'production';
  calls: string[] = [];
  marketQueries: MarketQuery[] = [];
  seriesAll: Series[] = [se('KXTEST')];
  eventsByStatus: Record<string, KalshiEvent[]> = {};
  marketsByStatus: Record<string, Market[]> = {};
  updated: Market[] = [];
  eventByTicker = new Map<string, KalshiEvent>();
  seriesByTicker = new Map<string, Series>();
  /** Single-market lookups: the live endpoint, then the archive. A ticker in neither is a 404. */
  liveMarkets = new Map<string, Market>();
  archivedMarkets = new Map<string, Market>();
  /** Errors to throw (instead of 404) for event lookups, by ticker. */
  eventErrors = new Map<string, Error>();
  failMarketsFor: string | undefined;
  pageSize = 2;

  async seriesList(): Promise<Series[]> {
    this.calls.push('seriesList');
    return this.seriesAll;
  }
  async *markets(q: MarketQuery = {}): AsyncGenerator<Market[]> {
    this.marketQueries.push(q);
    this.calls.push(`markets:${q.status ?? (q.minUpdatedTs !== undefined ? 'updated' : 'all')}`);
    if (q.status !== undefined && q.status === this.failMarketsFor) throw new KalshiHttpError(500, '/markets', 'boom');
    const all = q.minUpdatedTs !== undefined ? this.updated : (this.marketsByStatus[q.status ?? ''] ?? []);
    for (let i = 0; i < all.length; i += this.pageSize) yield all.slice(i, i + this.pageSize);
  }
  async *events(q: EventQuery = {}): AsyncGenerator<KalshiEvent[]> {
    this.calls.push(`events:${q.status}`);
    const all = this.eventsByStatus[q.status ?? ''] ?? [];
    for (let i = 0; i < all.length; i += this.pageSize) yield all.slice(i, i + this.pageSize);
  }
  async market(ticker: string): Promise<Market> {
    this.calls.push(`market:${ticker}`);
    const m = this.liveMarkets.get(ticker);
    if (!m) throw new KalshiHttpError(404, `/markets/${ticker}`, 'not found');
    return m;
  }
  async historicalMarket(ticker: string): Promise<Market> {
    this.calls.push(`historicalMarket:${ticker}`);
    const m = this.archivedMarkets.get(ticker);
    if (!m) throw new KalshiHttpError(404, `/historical/markets/${ticker}`, 'not found');
    return m;
  }
  async event(ticker: string): Promise<KalshiEvent> {
    this.calls.push(`event:${ticker}`);
    const failure = this.eventErrors.get(ticker);
    if (failure) throw failure;
    const e = this.eventByTicker.get(ticker);
    if (!e) throw new KalshiHttpError(404, `/events/${ticker}`, 'not found');
    return e;
  }
  async series(ticker: string): Promise<Series> {
    this.calls.push(`series:${ticker}`);
    const s = this.seriesByTicker.get(ticker);
    if (!s) throw new KalshiHttpError(404, `/series/${ticker}`, 'not found');
    return s;
  }
}

const tmp = useTempDir('improvedbroccoli-sync-');
let store: MarketDataStore;
let client: FakeClient;
let clock: number;
let progress: SyncProgress[];
let warnings: string[];

const api = () => asyncApi(store);

function makeSync() {
  return new CatalogSync({
    client,
    store: api(),
    now: () => clock,
    onProgress: (p) => progress.push(p),
    onWarning: (w) => warnings.push(w),
  });
}

/** A small Kalshi universe: open, paused and closed markets, plus ones a full sync must leave out. */
function universe(c: FakeClient) {
  c.eventsByStatus = { open: [ev('EV-A'), ev('EV-B')], closed: [ev('EV-C')] };
  c.marketsByStatus = {
    open: [mk('KXT-A', 'active'), mk('KXT-B', 'active'), mk('KXT-A2', 'active', { event_ticker: 'EV-A' })],
    paused: [mk('KXT-P', 'inactive', { event_ticker: 'EV-B' })],
    closed: [mk('KXT-C', 'closed', { event_ticker: 'EV-C' })],
  };
}

beforeEach(async () => {
  store = await MarketDataStore.open(tmp.dir, 'production');
  client = new FakeClient();
  clock = 1_800_000_000;
  progress = [];
  warnings = [];
});
afterEach(async () => {
  try {
    store.close();
  } catch {
    /* closed by the test */
  }
});

describe('the first run is a full sync', () => {
  it('writes series, events and every open, paused and closed market, and records completion', async () => {
    universe(client);
    const sync = makeSync();
    expect(await sync.nextKind()).toBe('full');
    const r = await sync.run();
    expect(r).toMatchObject({ kind: 'full', markets: 5, events: 3, series: 1, stale: 0, resolved: 0 });
    expect(store.catalogStats()).toMatchObject({ series: 1, events: 3, markets: 5, stale: 0 });
    expect(store.getMeta(META_FULL_SYNC_AT)).toBe(String(clock));
    expect(store.getMeta(META_REFRESH_AT)).toBe(String(clock));
    expect(client.calls).toEqual([
      'seriesList',
      'events:open',
      'events:closed',
      'markets:open',
      'markets:paused',
      'markets:closed',
    ]);
  });

  it('asks for combos to be excluded and never asks for unopened or settled markets', async () => {
    universe(client);
    await makeSync().run();
    expect(client.marketQueries.map((q) => q.status)).toEqual(['open', 'paused', 'closed']);
  });

  it('drops any settled or unopened market that slips into a page', async () => {
    universe(client);
    client.marketsByStatus.open!.push(mk('KXT-X', 'finalized'), mk('KXT-Y', 'initialized'));
    await makeSync().run();
    expect(store.getMarketContext('KXT-X')).toBeNull();
    expect(store.getMarketContext('KXT-Y')).toBeNull();
    expect(store.catalogStats().markets).toBe(5);
  });

  it('reports progress by phase', async () => {
    universe(client);
    await makeSync().run();
    const phases = [...new Set(progress.map((p) => p.phase))];
    expect(phases).toEqual(['series', 'events', 'markets', 'filling']);
    expect(progress.filter((p) => p.phase === 'markets').at(-1)).toMatchObject({ kind: 'full', markets: 5 });
  });

  it('reports progress during the filling phase: every 100 single reads, with the count growing', async () => {
    universe(client);
    for (let i = 0; i < 250; i++) {
      client.marketsByStatus.open!.push(mk(`KXT-F${i}`, 'active', { event_ticker: `EV-F${i}` })); // 250 events in no page
      client.eventByTicker.set(`EV-F${i}`, ev(`EV-F${i}`));
    }
    const r = await makeSync().run();
    expect(r.events).toBe(253);
    const filling = progress.filter((p) => p.phase === 'filling');
    const reads = filling.map((p) => p.reads);
    expect(reads).toEqual([0, 100, 200, 250]); // the start of the phase, each 100 reads, and the end of the events (the stale pass's start)
    expect(filling.find((p) => p.reads === 200)!.events).toBe(3 + 199); // the events written so far move with it
  });

  it('reports progress while the stale markets are looked up, every 100', async () => {
    universe(client);
    client.marketsByStatus.open = Array.from({ length: 250 }, (_, i) => mk(`KXT-S${i}`, 'active', { event_ticker: 'EV-A' }));
    const sync = makeSync();
    await sync.run();
    clock += 100;
    client.marketsByStatus.open = []; // all 250 vanish: too big a drop to believe at once, so the next full run applies it
    await sync.run({ kind: 'full' });
    clock += 100;
    progress = [];
    await sync.run({ kind: 'full' });
    const reads = progress.filter((p) => p.phase === 'filling').map((p) => p.reads);
    expect(reads).toEqual(expect.arrayContaining([100, 200]));
  });

  it('fills in events and series that the paged lists did not include', async () => {
    universe(client);
    client.marketsByStatus.open!.push(mk('KXT-Z', 'active', { event_ticker: 'EV-Z' })); // its event is in no page
    client.eventByTicker.set('EV-Z', ev('EV-Z', 'KXOTHER'));
    client.seriesByTicker.set('KXOTHER', se('KXOTHER'));
    const r = await makeSync().run();
    expect(r).toMatchObject({ events: 4, series: 2 });
    expect(store.getMarketContext('KXT-Z')?.series?.ticker).toBe('KXOTHER');
    expect(client.calls).toContain('event:EV-Z');
    expect(client.calls).toContain('series:KXOTHER');
  });

  it('warns and carries on when a missing event cannot be fetched', async () => {
    universe(client);
    client.marketsByStatus.open!.push(mk('KXT-Z', 'active', { event_ticker: 'EV-Z' })); // no canned event: 404
    const r = await makeSync().run();
    expect(r.markets).toBe(6);
    expect(warnings).toEqual(['event EV-Z could not be fetched: Kalshi 404 on /events/EV-Z: not found']);
    expect(store.getMeta(META_FULL_SYNC_AT)).toBe(String(clock)); // still a completed run
  });
});

describe('staleness after a full sync', () => {
  it('flags a market the sync did not see, and never deletes it', async () => {
    universe(client);
    await makeSync().run();

    clock += 100;
    client.marketsByStatus.paused = []; // KXT-P is no longer returned
    const r = await makeSync().run({ kind: 'full' });
    expect(r.stale).toBe(1);
    expect(store.getMarketContext('KXT-P')).toMatchObject({ stale: true });
    expect(store.catalogStats().markets).toBe(5); // still there
  });

  it('flags nothing when the run fails part-way, and keeps what was written', async () => {
    universe(client);
    await makeSync().run();
    const before = store.catalogStats();

    clock += 100;
    client.failMarketsFor = 'closed'; // the third market query fails
    client.marketsByStatus.open = [mk('KXT-NEW', 'active')];
    await expect(makeSync().run({ kind: 'full' })).rejects.toThrow(/boom/);

    expect(store.catalogStats().stale).toBe(0); // an unfinished run proves nothing about absence
    expect(store.catalogStats().markets).toBe(before.markets + 1); // the partial write is kept
    expect(store.getMeta(META_FULL_SYNC_AT)).toBe('1800000000'); // still the earlier run
    expect(store.getMeta(META_REFRESH_AT)).toBe('1800000000');
  });

  it('retries a full sync after a first run failed', async () => {
    universe(client);
    client.failMarketsFor = 'paused';
    const sync = makeSync();
    await expect(sync.run()).rejects.toThrow();
    expect(store.getMeta(META_FULL_SYNC_AT)).toBeNull();
    expect(await sync.nextKind()).toBe('full');
    client.failMarketsFor = undefined;
    expect((await sync.run()).kind).toBe('full');
  });
});

describe('a full sync that sees far fewer markets than the last', () => {
  it('flags nothing stale at first, and says so, because an outage looks like this', async () => {
    universe(client);
    await makeSync().run(); // 5 markets
    clock += 100;
    client.marketsByStatus = { open: [mk('KXT-A', 'active')], paused: [], closed: [] }; // 1 of 5 comes back
    const r = await makeSync().run({ kind: 'full' });
    expect(r).toMatchObject({ kind: 'full', stale: 0, guarded: true });
    expect(store.catalogStats().stale).toBe(0);
    expect(warnings.some((w) => w.includes('far below the previous 5'))).toBe(true);
    // It still counts as a full sync, but is recorded as old enough that the confirming one is due in 6 hours.
    const sync = makeSync();
    expect(await sync.nextKind()).toBe('incremental');
    clock += GUARDED_RECHECK_SECONDS - 10;
    expect(await sync.nextKind()).toBe('incremental');
    clock += 20;
    expect(await sync.nextKind()).toBe('full');
  });

  it('applies it when the next full sync agrees, since the market really shrank', async () => {
    universe(client);
    await makeSync().run();
    clock += 100;
    client.marketsByStatus = { open: [mk('KXT-A', 'active')], paused: [], closed: [] };
    await makeSync().run({ kind: 'full' });
    clock += 100;
    const r = await makeSync().run({ kind: 'full' });
    expect(r).toMatchObject({ guarded: false, stale: 4 });
  });

  it('does not accept a second low result that is far ABOVE the first low one', async () => {
    universe(client);
    client.marketsByStatus.open = Array.from({ length: 995 }, (_, i) => mk(`KXT-W${i}`, 'active', { event_ticker: 'EV-A' }));
    await makeSync().run(); // 997 markets
    clock += 100;
    client.marketsByStatus.open = Array.from({ length: 98 }, (_, i) => mk(`KXT-W${i}`, 'active', { event_ticker: 'EV-A' })); // an outage: 100
    expect(await makeSync().run({ kind: 'full' })).toMatchObject({ guarded: true });
    clock += 100;
    client.marketsByStatus.open = Array.from({ length: 698 }, (_, i) => mk(`KXT-W${i}`, 'active', { event_ticker: 'EV-A' })); // 700: low, but not what the outage saw
    expect(await makeSync().run({ kind: 'full' })).toMatchObject({ guarded: true, stale: 0 });
  });

  it('does not accept a second result that is low against both yardsticks', async () => {
    universe(client);
    await makeSync().run(); // 5
    clock += 100;
    client.marketsByStatus = { open: [mk('KXT-A', 'active'), mk('KXT-B', 'active')], paused: [], closed: [] }; // 2 (below 80% of 5)
    await makeSync().run({ kind: 'full' });
    clock += 100;
    client.marketsByStatus = { open: [], paused: [], closed: [] }; // 0: nothing like 2 either
    expect(await makeSync().run({ kind: 'full' })).toMatchObject({ guarded: true, stale: 0 });
  });

  it('accepts a drop of up to 20% at once, and the first full sync of all', async () => {
    universe(client);
    expect(await makeSync().run()).toMatchObject({ guarded: false });
    clock += 100;
    client.marketsByStatus.paused = []; // 4 of 5: exactly 80%
    expect(await makeSync().run({ kind: 'full' })).toMatchObject({ guarded: false, stale: 1 });
  });
});

describe('a clock that steps backwards', () => {
  it('still updates the catalog, because a run never starts earlier than the one before it', async () => {
    universe(client);
    await makeSync().run();
    const firstStart = Number(store.getMeta(META_REFRESH_AT));
    clock -= 5000; // the clock was corrected backwards
    client.marketsByStatus.open![0] = mk('KXT-A', 'active', { last_price_dollars: '0.9100' });
    const r = await makeSync().run({ kind: 'full' });
    expect(Number(store.getMeta(META_REFRESH_AT))).toBeGreaterThan(firstStart);
    expect(r.stale).toBe(0);
    expect(store.getMarketContext('KXT-A')!.market.lastPrice).toBe(9100); // not skipped as older
  });
});

describe('stale markets and a clock that steps backwards', () => {
  it('still resolves a stale market, whose write must not look older than the record it replaces', async () => {
    universe(client);
    await makeSync().run();
    client.marketsByStatus.paused = []; // KXT-P drops out
    clock += 100;
    const flagged = await makeSync().run({ kind: 'full' }); // 4 of 5 is believed: KXT-P is stale, and nothing knows it yet
    expect(flagged).toMatchObject({ stale: 1, resolved: 0 });
    clock -= 5000; // the clock was corrected backwards
    client.liveMarkets.set('KXT-P', mk('KXT-P', 'finalized', { event_ticker: 'EV-B' }));
    const r = await makeSync().run({ kind: 'incremental' });
    expect(r.resolved).toBe(1);
    expect(store.getMarketContext('KXT-P')!.stale).toBe(false);
    expect(store.getMarketContext('KXT-P')!.market.status).toBe('finalized');
  });
});

describe('a run on a dead network', () => {
  it('gives up after five failures in a row instead of working through every missing event', async () => {
    universe(client);
    client.marketsByStatus.open = Array.from({ length: 40 }, (_, i) => mk(`KXT-Q${i}`, 'active', { event_ticker: `EV-Q${i}` }));
    client.event = async (t: string) => {
      client.calls.push(`event:${t}`);
      throw new KalshiHttpError(503, '/events', 'unavailable');
    };
    await expect(makeSync().run()).rejects.toMatchObject({ status: 503 });
    expect(client.calls.filter((c) => c.startsWith('event:'))).toHaveLength(5);
    expect(store.getMeta(META_FULL_SYNC_AT)).toBeNull(); // not a completed run
  });

  it('keeps going when failures are scattered among successes', async () => {
    universe(client);
    client.marketsByStatus.open = Array.from({ length: 12 }, (_, i) => mk(`KXT-Q${i}`, 'active', { event_ticker: `EV-Q${i}` }));
    let n = 0;
    client.event = async (t: string) => {
      client.calls.push(`event:${t}`);
      n += 1;
      if (n % 3 !== 0) throw new KalshiHttpError(503, '/events', 'unavailable'); // two failures, then one success
      return ev(t);
    };
    const r = await makeSync().run();
    expect(r.events).toBeGreaterThan(3);
    expect(store.getMeta(META_FULL_SYNC_AT)).toBe(String(clock));
  });

  it('does not count answers Kalshi gave that are unusable: a 400, a 403 or a malformed body', async () => {
    universe(client);
    client.marketsByStatus.open = Array.from({ length: 20 }, (_, i) => mk(`KXT-Q${i}`, 'active', { event_ticker: `EV-Q${i}` }));
    client.event = async (t: string) => {
      client.calls.push(`event:${t}`);
      const n = client.calls.filter((c) => c.startsWith('event:')).length;
      if (n % 3 === 0) throw new TypeError('event: not an object'); // a body that couldn't be read
      throw new KalshiHttpError(n % 3 === 1 ? 400 : 403, '/events', 'refused');
    };
    const r = await makeSync().run();
    expect(r.kind).toBe('full'); // the run completes, and is recorded
    expect(store.getMeta(META_FULL_SYNC_AT)).toBe(String(clock));
    expect(client.calls.filter((c) => c.startsWith('event:'))).toHaveLength(20);
  });

  it('remembers a ticker that fails for good, so the same session does not ask twice', async () => {
    universe(client);
    client.marketsByStatus.open!.push(mk('KXT-Z', 'active', { event_ticker: 'EV-Z' }));
    client.eventErrors.set('EV-Z', new KalshiHttpError(400, '/events/EV-Z', 'refused'));
    const sync = makeSync();
    await sync.run();
    clock += 10;
    client.calls = [];
    await sync.run({ kind: 'full' });
    expect(client.calls).not.toContain('event:EV-Z');
  });

  it('counts a failed connection, a timeout and a rate limit as transient', async () => {
    const failures = [
      new TypeError('fetch failed'),
      Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
      new KalshiHttpError(429, '/events', 'slow down'),
    ];
    for (const err of failures) {
      universe(client);
      client.marketsByStatus.open = Array.from({ length: 20 }, (_, i) => mk(`KXT-Q${i}`, 'active', { event_ticker: `EV-Q${i}` }));
      client.calls = [];
      client.event = async (t: string) => {
        client.calls.push(`event:${t}`);
        throw err;
      };
      await expect(makeSync().run()).rejects.toBeDefined();
      expect(client.calls.filter((c) => c.startsWith('event:'))).toHaveLength(5);
    }
  });

  it('does not count a 404 as a failure: Kalshi answered', async () => {
    universe(client);
    client.marketsByStatus.open = Array.from({ length: 20 }, (_, i) => mk(`KXT-Q${i}`, 'active', { event_ticker: `EV-Q${i}` })); // no canned events: all 404
    const r = await makeSync().run();
    expect(r.kind).toBe('full');
    expect(client.calls.filter((c) => c.startsWith('event:'))).toHaveLength(20);
  });

  it('gives up on stale-market lookups too, counting both endpoints', async () => {
    universe(client);
    client.marketsByStatus.open = Array.from({ length: 12 }, (_, i) => mk(`KXT-S${i}`, 'active', { event_ticker: 'EV-A' }));
    await makeSync().run();
    clock += 100;
    client.marketsByStatus.open = [mk('KXT-S0', 'active', { event_ticker: 'EV-A' })]; // most vanish...
    await makeSync().run({ kind: 'full' }); // ...which is not believed at once
    clock += 100;
    const down = (prefix: string) => async (t: string) => {
      client.calls.push(`${prefix}:${t}`);
      throw new KalshiHttpError(503, '/markets', 'unavailable');
    };
    client.market = down('market');
    client.historicalMarket = down('historicalMarket');
    client.calls = [];
    await expect(makeSync().run({ kind: 'full' })).rejects.toMatchObject({ status: 503 });
    expect(client.calls.filter((c) => /^(market|historicalMarket):/.test(c))).toHaveLength(5);
  });
});

describe('stale markets', () => {
  async function fullThenDrop(ticker: string) {
    universe(client);
    await makeSync().run();
    clock += 100;
    client.marketsByStatus.paused = client.marketsByStatus.paused!.filter((m) => m.ticker !== ticker);
  }

  it('brings a market that settled while improvedbroccoli was closed up to date, in the same run', async () => {
    await fullThenDrop('KXT-P');
    client.liveMarkets.set('KXT-P', mk('KXT-P', 'finalized', { event_ticker: 'EV-B', result: 'no' }));
    const r = await makeSync().run({ kind: 'full' });
    expect(r).toMatchObject({ stale: 1, resolved: 1 });
    const got = store.getMarketContext('KXT-P')!;
    expect(got.stale).toBe(false);
    expect(got.market).toMatchObject({ status: 'finalized', result: 'no' });
    expect(store.catalogStats().stale).toBe(0);
  });

  it('falls back to the archive for a market the live endpoint does not know', async () => {
    await fullThenDrop('KXT-P');
    client.archivedMarkets.set('KXT-P', mk('KXT-P', 'finalized', { event_ticker: 'EV-B' }));
    const r = await makeSync().run({ kind: 'full' });
    expect(r.resolved).toBe(1);
    expect(client.calls).toContain('market:KXT-P');
    expect(client.calls).toContain('historicalMarket:KXT-P');
    expect(store.getMarketContext('KXT-P')!.stale).toBe(false);
  });

  it('leaves a market that neither endpoint knows stale, with a warning, and tries again next run', async () => {
    await fullThenDrop('KXT-P');
    const r = await makeSync().run({ kind: 'full' });
    expect(r).toMatchObject({ stale: 1, resolved: 0 });
    expect(store.getMarketContext('KXT-P')!.stale).toBe(true);
    expect(warnings.some((w) => w.includes('stale market KXT-P'))).toBe(true);

    client.liveMarkets.set('KXT-P', mk('KXT-P', 'finalized', { event_ticker: 'EV-B' })); // Kalshi knows it later
    clock += 100;
    const next = await makeSync().run({ kind: 'incremental' });
    expect(next.resolved).toBe(1);
    expect(store.getMarketContext('KXT-P')!.stale).toBe(false);
  });

  it('does not store a combo that comes back for a stale ticker', async () => {
    await fullThenDrop('KXT-P');
    client.liveMarkets.set('KXT-P', mk('KXT-P', 'active', { event_ticker: 'EV-B', mve_collection_ticker: 'KXMVE-C' }));
    const r = await makeSync().run({ kind: 'full' });
    expect(r.resolved).toBe(0);
    expect(store.getMarketContext('KXT-P')!.stale).toBe(true);
  });

  it('re-checks only a few hundred per run and leaves the rest for the next', async () => {
    universe(client);
    client.marketsByStatus.open = Array.from({ length: 700 }, (_, i) => mk(`KXT-N${i}`, 'active', { event_ticker: 'EV-A' }));
    await makeSync().run();
    clock += 100;
    client.marketsByStatus.open = []; // all 700 vanish from the lists
    const sync = makeSync();
    expect(await sync.run({ kind: 'full' })).toMatchObject({ guarded: true, stale: 0 }); // too big a drop to believe at once
    clock += 100;
    client.calls = [];
    const first = await sync.run({ kind: 'full' }); // the same again: believed
    expect(first.resolved).toBe(0); // none are known to Kalshi, but 500 were tried
    expect(client.calls.filter((c) => c.startsWith('market:')).length).toBe(500);

    // The 500 that Kalshi doesn't know are not asked about again, so the next run reaches the other 200.
    client.calls = [];
    clock += 100;
    await sync.run({ kind: 'incremental' });
    const asked = client.calls.filter((c) => c.startsWith('market:'));
    expect(asked).toHaveLength(200);
    expect(new Set(asked).size).toBe(200);
  });

  it('resolves a market that sorts behind more than 500 that Kalshi has never heard of', async () => {
    universe(client);
    client.marketsByStatus.open = [
      ...Array.from({ length: 500 }, (_, i) => mk(`KXT-A${String(i).padStart(3, '0')}`, 'active', { event_ticker: 'EV-A' })),
      mk('KXT-ZZ', 'active', { event_ticker: 'EV-A' }),
    ];
    const sync = makeSync();
    await sync.run();
    clock += 100;
    client.marketsByStatus.open = [];
    client.liveMarkets.set('KXT-ZZ', mk('KXT-ZZ', 'finalized', { event_ticker: 'EV-A' }));
    await sync.run({ kind: 'full' }); // too big a drop to believe at once
    clock += 100;
    expect((await sync.run({ kind: 'full' })).resolved).toBe(0); // the 500 unknowns came first
    clock += 100;
    expect((await sync.run({ kind: 'incremental' })).resolved).toBe(1);
    expect(store.getMarketContext('KXT-ZZ')!.stale).toBe(false);
  });

  it('asks again about a stale market after a failure that is not a 404', async () => {
    await fullThenDrop('KXT-P');
    const flaky = new KalshiHttpError(500, '/markets/KXT-P', 'down');
    client.market = async () => {
      throw flaky;
    };
    const sync = makeSync();
    await sync.run({ kind: 'full' });
    client.calls = [];
    clock += 100;
    await sync.run({ kind: 'incremental' });
    expect(client.calls).toContain('historicalMarket:KXT-P'); // not written off
  });
});

describe('events and series that cannot be fetched', () => {
  beforeEach(() => {
    universe(client);
    client.marketsByStatus.open!.push(mk('KXT-Z', 'active', { event_ticker: 'EV-Z' })); // its event is in no page
  });

  it('is not asked for again once Kalshi says it does not exist', async () => {
    const sync = makeSync();
    await sync.run();
    expect(client.calls.filter((c) => c === 'event:EV-Z')).toHaveLength(1);
    clock += 10;
    client.calls = [];
    await sync.run({ kind: 'full' });
    expect(client.calls).not.toContain('event:EV-Z'); // a 404 is remembered for this session
  });

  it('is asked for again after a failure that is not a 404', async () => {
    client.eventErrors.set('EV-Z', new KalshiHttpError(500, '/events/EV-Z', 'down'));
    const sync = makeSync();
    await sync.run();
    clock += 10;
    client.calls = [];
    await sync.run({ kind: 'full' });
    expect(client.calls).toContain('event:EV-Z'); // transient: try again
  });

  it('does not starve the events behind more than a run-full of unfetchable ones', async () => {
    // 3,001 events Kalshi doesn't have sort ahead of EV-Y, and one run fills at most 3,000.
    client.pageSize = 500;
    client.marketsByStatus.open!.push(
      ...Array.from({ length: 3001 }, (_, i) => mk(`KXT-Q${i}`, 'active', { event_ticker: `EV-${String(i).padStart(4, '0')}` })),
      mk('KXT-Y', 'active', { event_ticker: 'EV-Y' }),
    );
    client.eventByTicker.set('EV-Y', ev('EV-Y'));
    const sync = makeSync();
    await sync.run();
    expect(store.getMarketContext('KXT-Y')?.event).toBeNull(); // the first run used up its allowance on the others
    clock += 10;
    await sync.run({ kind: 'incremental' });
    expect(store.getMarketContext('KXT-Y')?.event?.eventTicker).toBe('EV-Y'); // the 404s are remembered, so it is reached
  });

  it('ends the run when STORAGE fails, instead of calling it a fetch failure', async () => {
    client.eventByTicker.set('EV-Z', ev('EV-Z'));
    const failing = { ...api(), upsertEvents: async (list: KalshiEvent[], at: number) => {
      if (list.some((e) => e.eventTicker === 'EV-Z')) throw new Error('disk is full');
      return api().upsertEvents(list, at);
    } };
    const sync = new CatalogSync({ client, store: failing, now: () => clock, onWarning: (w) => warnings.push(w) });
    await expect(sync.run()).rejects.toThrow(/disk is full/);
    expect(warnings.some((w) => w.includes('could not be fetched'))).toBe(false);
    expect(store.getMeta(META_FULL_SYNC_AT)).toBeNull(); // not a completed run
  });
});

describe('incremental runs', () => {
  beforeEach(async () => {
    universe(client);
    await makeSync().run();
    client.calls = [];
    client.marketQueries = [];
    clock += 3600;
  });

  it('runs incrementally after a recent full sync, asking only for markets updated since', async () => {
    const sync = makeSync();
    expect(await sync.nextKind()).toBe('incremental');
    client.updated = [mk('KXT-A', 'closed', { yes_bid_dollars: '0.9000' })];
    const r = await sync.run();
    expect(r).toMatchObject({ kind: 'incremental', markets: 1, stale: 0 });
    expect(client.marketQueries).toEqual([{ minUpdatedTs: 1_800_000_000 - INCREMENTAL_OVERLAP_SECONDS }]);
    expect(client.calls).not.toContain('seriesList'); // no full listing
    expect(store.getMarketContext('KXT-A')?.market).toMatchObject({ status: 'closed', yesBid: 9000 });
    expect(store.getMeta(META_REFRESH_AT)).toBe(String(clock));
    expect(store.getMeta(META_FULL_SYNC_AT)).toBe('1800000000'); // unchanged
  });

  it('adds a newly opened market, and updates one that has settled', async () => {
    client.updated = [mk('KXT-NEW', 'active'), mk('KXT-B', 'finalized', { result: 'yes' })];
    await makeSync().run();
    expect(store.getMarketContext('KXT-NEW')?.market.status).toBe('active');
    expect(store.getMarketContext('KXT-B')?.market).toMatchObject({ status: 'finalized', result: 'yes' });
  });

  it('does not add a settled or unopened market the catalog never held', async () => {
    client.updated = [mk('KXT-OLD', 'finalized'), mk('KXT-SOON', 'initialized'), mk('KXT-OK', 'active')];
    const r = await makeSync().run();
    expect(r.markets).toBe(1);
    expect(store.getMarketContext('KXT-OLD')).toBeNull();
    expect(store.getMarketContext('KXT-SOON')).toBeNull();
  });

  it('flags nothing stale', async () => {
    client.updated = [];
    expect((await makeSync().run()).stale).toBe(0);
    expect(store.catalogStats().stale).toBe(0);
  });

  it('does a full sync again once the last one is over 7 days old', async () => {
    clock = 1_800_000_000 + FULL_SYNC_MAX_AGE_SECONDS + 1;
    expect(await makeSync().nextKind()).toBe('full');
    clock = 1_800_000_000 + FULL_SYNC_MAX_AGE_SECONDS;
    expect(await makeSync().nextKind()).toBe('incremental');
  });

  it('cannot run incrementally with no earlier sync', async () => {
    store.close();
    await tmp.reset();
    store = await MarketDataStore.open(tmp.dir, 'production');
    await expect(makeSync().run({ kind: 'incremental' })).rejects.toThrow(/earlier sync/);
  });
});

describe('running', () => {
  it('shares one run between concurrent callers', async () => {
    universe(client);
    const sync = makeSync();
    const a = sync.run();
    const b = sync.run();
    expect(b).toBe(a);
    await a;
    expect(client.calls.filter((c) => c === 'seriesList')).toHaveLength(1);
    // ...and a later call starts a fresh run.
    clock += 10;
    const next = sync.run();
    expect(next).not.toBe(a);
    await next; // finish it before the store is closed
  });

  it('stops when told to', async () => {
    universe(client);
    const ctl = new AbortController();
    ctl.abort();
    await expect(makeSync().run({ signal: ctl.signal })).rejects.toThrow(/aborted/);
    expect(store.getMeta(META_FULL_SYNC_AT)).toBeNull();
  });
});

describe("the client's environment", () => {
  it("refuses to run with a client of another environment than the store's, before asking Kalshi anything", async () => {
    universe(client);
    client.environment = 'demo' as never;
    await expect(makeSync().run()).rejects.toThrow(
      "the catalog sync's Kalshi client is for demo, but its store holds production data: each environment keeps its own data",
    );
    expect(client.calls).toEqual([]);
    expect(await store.getMeta('catalog.full_sync_at')).toBeNull();
  });

  it('refuses to run when the store records no environment', async () => {
    universe(client);
    const real = api();
    const store = { ...real, getMeta: async (key: string) => (key === 'environment' ? null : real.getMeta(key)) };
    const sync = new CatalogSync({ client, store, now: () => clock });
    await expect(sync.run()).rejects.toThrow("the catalog sync's Kalshi client is for production, but its store holds no known environment");
    expect(client.calls).toEqual([]);
  });
});
