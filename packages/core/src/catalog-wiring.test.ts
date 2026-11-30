import type { CoreToUi, SyncStatus } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CandleService } from './candle-service';
import {
  CATALOG_SYNC_NOT_STOPPED,
  CATALOG_SYNC_REFUSED,
  CATALOG_WRONG_ENVIRONMENT,
  PROGRESS_LOG_MS,
  READY_LOOK_MS,
  STOP_WAIT_MS,
  startCatalog,
  type CatalogWiring,
} from './catalog-wiring';
import { FULL_SYNC_MAX_AGE_SECONDS, META_FULL_SYNC_AT, META_REFRESH_AT } from './catalog-sync';
import { KalshiHttpError } from './kalshi/client';
import { Priority } from './kalshi/rate-limiter';
import type { StorageService } from './storage/service';

// The real catalog sync, candle service, scheduler and status hub run against a fake client and a fake store, under fake timers. Nothing
// reaches Kalshi: the client is a set of stand-ins, and no test opens a socket or a file.

const T0 = Date.UTC(2026, 10, 17, 12, 0, 0);
const SECONDS_0 = Math.floor(T0 / 1000);
const SECRET = 'KXSECRETTICKER-26NOV17';

interface Fakes {
  meta: Record<string, string>;
  client: ReturnType<typeof makeClient>;
  store: ReturnType<typeof makeStore>;
  logs: string[];
  /** Calls that make the markets pages (the sync's market reads) fail. */
  failMarkets: { on: boolean };
}

function makeClient(environment: 'production', fails: { on: boolean }) {
  return {
    environment,
    seriesList: vi.fn(async (_category?: string, _priority?: Priority) => [] as unknown[]),
    markets: vi.fn((_q?: unknown, _priority?: Priority) =>
      (async function* () {
        if (fails.on) throw new Error('markets failed');
        yield [] as unknown[];
        yield [] as unknown[];
      })(),
    ),
    events: vi.fn((_q?: unknown, _priority?: Priority) =>
      (async function* () {
        yield [] as unknown[];
      })(),
    ),
    event: vi.fn(async (_t: string, _priority?: Priority): Promise<unknown> => {
      throw new Error(`no event ${SECRET}`);
    }),
    series: vi.fn(async (_t: string, _priority?: Priority): Promise<unknown> => {
      throw new Error('no series');
    }),
    market: vi.fn(async (ticker: string, _priority?: Priority): Promise<unknown> => marketOf(ticker)),
    historicalMarket: vi.fn(async (_t: string, _priority?: Priority): Promise<unknown> => {
      throw new Error('no market');
    }),
    historicalCutoff: vi.fn(async () => ({})),
    candles: vi.fn(async (_s: string, _t: string, _q: unknown, _priority?: Priority) => [] as unknown[]),
    historicalCandles: vi.fn(async () => [] as unknown[]),
  };
}

function marketOf(ticker: string) {
  return { ticker, eventTicker: 'KXEV-1', status: 'open', openTs: 100, closeTs: 200, expirationTs: 300, result: '', isCombo: false };
}

function makeStore(meta: Record<string, string>) {
  const ctx = (ticker: string) => ({
    market: marketOf(ticker),
    event: { eventTicker: 'KXEV-1', seriesTicker: 'KXSER' },
    series: { ticker: 'KXSER' },
    stale: false,
    syncedAt: SECONDS_0,
  });
  return {
    getMeta: vi.fn(async (key: string) => meta[key] ?? null),
    setMeta: vi.fn(async (key: string, value: string) => {
      meta[key] = value;
    }),
    upsertSeries: vi.fn(async (rows: unknown[]) => rows.length),
    upsertEvents: vi.fn(async (rows: unknown[]) => rows.length),
    upsertMarkets: vi.fn(async (rows: unknown[]) => rows.length),
    markUnseen: vi.fn(async () => 0),
    missingEventTickers: vi.fn(async (): Promise<string[]> => []),
    missingSeriesTickers: vi.fn(async (): Promise<string[]> => []),
    existingTickers: vi.fn(async (): Promise<string[]> => []),
    staleTickers: vi.fn(async (): Promise<string[]> => []),
    catalogStats: vi.fn(async () => ({ series: 3, events: 7, markets: 42, stale: 1, byStatus: {} })),
    getMarketContext: vi.fn(async (ticker: string) => ctx(ticker)),
    searchMarkets: vi.fn(),
  };
}

let wirings: CatalogWiring[] = [];

function setup(opts: { meta?: Record<string, string>; client?: 'production'; environment?: 'production'; recording?: () => string[] } = {}): Fakes & { w: CatalogWiring } {
  const meta: Record<string, string> = { environment: 'production', ...opts.meta };
  const failMarkets = { on: false };
  const client = makeClient(opts.client ?? 'production', failMarkets);
  const store = makeStore(meta);
  const logs: string[] = [];
  const w = startCatalog({
    client: client as never,
    storeApi: store as unknown as StorageService['api'],
    environment: opts.environment ?? 'production',
    recording: opts.recording,
    log: (line) => logs.push(line),
  });
  wirings.push(w);
  return { meta, client, store, logs, failMarkets, w };
}

const advance = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

/** A promise that the test settles by hand. */
function gate<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  wirings = [];
});

afterEach(() => {
  for (const w of wirings) w.stopSync();
  vi.useRealTimers();
});

describe('before the storage is up', () => {
  it('gives no services and no reads until storageReady, and starts no sync', async () => {
    const f = setup();
    expect(f.w.services()).toBeUndefined();
    expect(f.w.marketReads()).toBeUndefined();
    await advance(60_000);
    expect(f.client.seriesList).not.toHaveBeenCalled();
    expect(f.client.markets).not.toHaveBeenCalled();
    expect(f.logs.filter((l) => l.includes('sync starting'))).toEqual([]);
    f.w.storageReady();
    await advance(0); // the read path answers its probe
    const services = f.w.services();
    expect(services).toBeDefined();
    expect(services?.store).toBe(f.store);
    expect(services?.candles).toBeInstanceOf(CandleService);
    expect(f.w.marketReads()).toBeDefined();
    expect(typeof f.w.marketReads()?.forming).toBe('function');
    expect(typeof f.w.marketReads()?.scheduleOf).toBe('function');
  });

  it('waits for the read path: nothing is served or synced until a read answers, then the sync is not a failure', async () => {
    const f = setup();
    let rejects = 2;
    f.store.getMeta.mockImplementation(async (key: string) => {
      if (rejects > 0) {
        rejects -= 1;
        throw new Error('storage is unavailable');
      }
      return f.meta[key] ?? null;
    });
    f.w.storageReady();
    await advance(0);
    expect(f.store.getMeta).toHaveBeenCalledTimes(1); // the first look failed
    expect(f.w.services()).toBeUndefined();
    expect(f.w.marketReads()).toBeUndefined();
    await advance(READY_LOOK_MS - 1);
    expect(f.store.getMeta).toHaveBeenCalledTimes(1); // not before the next look is due
    await advance(1);
    expect(f.store.getMeta).toHaveBeenCalledTimes(2); // the second look failed too
    expect(f.w.services()).toBeUndefined();
    expect(f.store.catalogStats).not.toHaveBeenCalled(); // no read of the catalog before the read path answers
    expect(f.client.seriesList).not.toHaveBeenCalled();
    await advance(READY_LOOK_MS); // the third look answers
    expect(f.w.services()).toBeDefined();
    expect(f.w.marketReads()).toBeDefined();
    await advance(READY_LOOK_MS);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
    expect(f.logs.some((l) => l.includes('failed'))).toBe(false);
    expect(f.logs).toContain('catalog: full sync starting');
    // The probe has stopped asking: the look is the environment record, once more by the sync itself at most.
    const asked = f.store.getMeta.mock.calls.filter(([k]) => k === 'environment').length;
    await advance(READY_LOOK_MS * 5);
    expect(f.store.getMeta.mock.calls.filter(([k]) => k === 'environment').length).toBe(asked);
  });

  it('stopSync ends the probe: no further looks, and the gate stays shut', async () => {
    const f = setup();
    f.store.getMeta.mockRejectedValue(new Error('storage is unavailable'));
    f.w.storageReady();
    await advance(0);
    expect(f.store.getMeta).toHaveBeenCalledTimes(1);
    f.w.stopSync();
    expect(vi.getTimerCount()).toBe(0);
    await advance(READY_LOOK_MS * 5);
    expect(f.store.getMeta).toHaveBeenCalledTimes(1);
    expect(f.w.services()).toBeUndefined();
  });

  it('a look that is answered after stopSync opens nothing', async () => {
    const f = setup();
    const late = gate<string | null>();
    f.store.getMeta.mockReturnValue(late.promise);
    f.w.storageReady();
    await advance(0);
    f.w.stopSync();
    late.resolve('production');
    await advance(10);
    expect(f.w.services()).toBeUndefined();
    expect(f.store.catalogStats).not.toHaveBeenCalled();
  });

  it('syncs after storageReady, once, and storageReady twice changes nothing', async () => {
    const f = setup();
    f.w.storageReady();
    f.w.storageReady();
    await advance(0);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
    expect(f.store.catalogStats).toHaveBeenCalledTimes(2); // the size at the start, and the one after the sync
  });

  it('shows the catalog size from an earlier run before the first sync ends', async () => {
    const f = setup();
    f.client.seriesList.mockReturnValue(new Promise(() => undefined));
    const pushed: SyncStatus[] = [];
    f.w.status.subscribe(1, (m) => pushed.push((m as Extract<CoreToUi, { type: 'status' }>).sync));
    expect(pushed[0]).toMatchObject({ state: 'waiting', markets: 0 });
    f.w.storageReady();
    await advance(1000);
    expect(pushed.at(-1)).toMatchObject({ state: 'syncing', markets: 42 });
    expect(f.store.catalogStats).toHaveBeenCalledTimes(1);
  });
});

describe('whether the catalog is still filling (a search answer says so)', () => {
  it('is filling while no full sync has finished, and not once one has', async () => {
    const f = setup();
    f.w.storageReady();
    await advance(0); // the full sync runs to its end against the fake client
    expect(f.meta[META_FULL_SYNC_AT]).toBeDefined();
    await expect(f.w.services()?.catalogFilling()).resolves.toBe(false);
  });

  it('is filling while the first full sync is running', async () => {
    const f = setup();
    f.client.seriesList.mockReturnValue(new Promise(() => undefined));
    f.w.storageReady();
    await advance(1000);
    expect(f.meta[META_FULL_SYNC_AT]).toBeUndefined();
    await expect(f.w.services()?.catalogFilling()).resolves.toBe(true);
  });

  it('is filling while a full sync runs over a catalog whose last full sync is over 7 days old', async () => {
    const f = setup({ meta: { [META_FULL_SYNC_AT]: String(SECONDS_0 - 8 * 24 * 3600), [META_REFRESH_AT]: String(SECONDS_0 - 3600) } });
    f.client.seriesList.mockReturnValue(new Promise(() => undefined));
    f.w.storageReady();
    await advance(1000);
    expect(f.logs).toContain('catalog: full sync starting');
    await expect(f.w.services()?.catalogFilling()).resolves.toBe(true);
  });

  it('is not filling during an incremental sync', async () => {
    const f = setup({ meta: { [META_FULL_SYNC_AT]: String(SECONDS_0 - 3600), [META_REFRESH_AT]: String(SECONDS_0 - 3600) } });
    f.client.markets.mockReturnValue(
      (async function* () {
        await new Promise(() => undefined);
        yield [] as unknown[];
      })(),
    );
    f.w.storageReady();
    await advance(1000);
    expect(f.logs).toContain('catalog: incremental sync starting');
    await expect(f.w.services()?.catalogFilling()).resolves.toBe(false);
  });

  it('is still filling when the first full sync failed', async () => {
    const f = setup();
    f.client.seriesList.mockRejectedValue(new Error('down'));
    f.w.storageReady();
    await advance(1000);
    expect(f.meta[META_FULL_SYNC_AT]).toBeUndefined();
    await expect(f.w.services()?.catalogFilling()).resolves.toBe(true);
  });
});

describe('the kind of the first sync', () => {
  it('is full when no full sync has completed, at background priority', async () => {
    const f = setup();
    f.w.storageReady();
    await advance(0);
    expect(f.client.seriesList).toHaveBeenCalledWith(undefined, Priority.Background);
    expect(f.client.events.mock.calls.every(([, p]) => p === Priority.Background)).toBe(true);
    expect(f.client.markets.mock.calls.every(([, p]) => p === Priority.Background)).toBe(true);
    expect(f.logs).toContain('catalog: full sync starting');
    expect(f.meta[META_FULL_SYNC_AT]).toBeDefined();
  });

  it('is incremental when a full sync completed less than 7 days ago', async () => {
    const f = setup({ meta: { [META_FULL_SYNC_AT]: String(SECONDS_0 - 3600), [META_REFRESH_AT]: String(SECONDS_0 - 3600) } });
    f.w.storageReady();
    await advance(0);
    expect(f.client.seriesList).not.toHaveBeenCalled();
    expect(f.client.markets).toHaveBeenCalled();
    expect(f.client.markets.mock.calls[0]?.[0]).toHaveProperty('minUpdatedTs');
    expect(f.client.markets.mock.calls[0]?.[1]).toBe(Priority.Background);
    expect(f.logs).toContain('catalog: incremental sync starting');
  });

  it('is full when the last full sync is over 7 days old', async () => {
    const old = SECONDS_0 - FULL_SYNC_MAX_AGE_SECONDS - 60;
    const f = setup({ meta: { [META_FULL_SYNC_AT]: String(old), [META_REFRESH_AT]: String(old) } });
    f.w.storageReady();
    await advance(0);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
    expect(f.logs).toContain('catalog: full sync starting');
  });
});

describe('failure and the interval', () => {
  it('backs off after a failure: 30 s, doubling, up to 15 minutes', async () => {
    const f = setup();
    f.client.seriesList.mockRejectedValue(new Error('down'));
    f.w.storageReady();
    await advance(0);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
    expect(f.logs.at(-1)).toBe('catalog: the sync failed in series (unspecified); retrying in 30 s');
    await advance(29_999);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(f.client.seriesList).toHaveBeenCalledTimes(2);
    expect(f.logs.at(-1)).toBe('catalog: the sync failed in series (unspecified); retrying in 60 s');
    let calls = 2;
    // The rest of the sequence, one wait at a time.
    const waits = [60, 120, 240, 480, 900, 900];
    const said: string[] = [];
    for (const wait of waits) {
      await advance(wait * 1000 - 1);
      expect(f.client.seriesList).toHaveBeenCalledTimes(calls);
      await advance(1);
      calls += 1;
      expect(f.client.seriesList).toHaveBeenCalledTimes(calls);
      said.push(f.logs.at(-1) ?? '');
    }
    expect(said.map((l) => /retrying in (\d+) s/.exec(l)?.[1])).toEqual(['120', '240', '480', '900', '900', '900']);
  });

  it('waits 15 minutes after a good run, then syncs again (incrementally)', async () => {
    const f = setup();
    f.w.storageReady();
    await advance(0);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
    await advance(15 * 60_000 - 1);
    expect(f.client.markets.mock.calls.filter(([q]) => (q as { minUpdatedTs?: number } | undefined)?.minUpdatedTs !== undefined)).toHaveLength(0);
    await advance(1);
    expect(f.client.markets.mock.calls.filter(([q]) => (q as { minUpdatedTs?: number } | undefined)?.minUpdatedTs !== undefined)).toHaveLength(1);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
  });
});

describe('the shutdown', () => {
  it('stopSync aborts the run: it goes no further, and no later run starts', async () => {
    const f = setup();
    const hung = gate<unknown[]>();
    f.client.seriesList.mockReturnValue(hung.promise);
    f.w.storageReady();
    await advance(0);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
    f.w.stopSync();
    hung.resolve([]);
    await advance(0);
    expect(f.client.events).not.toHaveBeenCalled(); // the aborted run stopped at its next check
    expect(f.logs.some((l) => l.includes('failed'))).toBe(false); // an abort is not a failure
    await advance(60 * 60_000);
    expect(f.client.seriesList).toHaveBeenCalledTimes(1);
    expect(() => f.w.stopSync()).not.toThrow();
  });

  it('a run that ends after stopSync is not counted: the storage may be closing', async () => {
    const f = setup();
    const late = gate<string[]>();
    f.store.staleTickers.mockReturnValue(late.promise); // the last step of the run, after the run's last check of the abort
    f.w.storageReady();
    await advance(0);
    expect(f.store.staleTickers).toHaveBeenCalledTimes(1); // the run is at its last step
    expect(f.store.catalogStats).toHaveBeenCalledTimes(1); // the size at the start
    f.w.stopSync();
    late.resolve([]);
    await advance(10);
    expect(f.store.catalogStats).toHaveBeenCalledTimes(1);
    expect(f.logs.some((l) => l.includes('sync done'))).toBe(false);
  });

  it('stopSync before the storage is up starts nothing, and storageReady after it does not start a sync', async () => {
    const f = setup();
    f.w.stopSync();
    f.w.storageReady();
    await advance(60_000);
    expect(f.client.seriesList).not.toHaveBeenCalled();
    expect(f.w.services()).toBeUndefined();
  });

  it('stop() settles within the bound with a run that never settles, and does not reject', async () => {
    const f = setup();
    f.client.seriesList.mockReturnValue(new Promise(() => undefined));
    f.w.storageReady();
    await advance(0);
    let settled: 'no' | 'resolved' | 'rejected' = 'no';
    const p = f.w.stop();
    void p.then(
      () => (settled = 'resolved'),
      () => (settled = 'rejected'),
    );
    expect(STOP_WAIT_MS).toBe(1000); // the bound is one second, in literals so a longer one is seen
    await advance(999);
    expect(settled).toBe('no');
    await advance(1);
    expect(settled).toBe('resolved');
    expect(f.logs).toContain(CATALOG_SYNC_NOT_STOPPED);
    expect(f.w.stop()).toBe(p); // idempotent
  });

  it('stop() returns as soon as the run has settled, before the bound', async () => {
    const f = setup();
    const hung = gate<unknown[]>();
    f.client.seriesList.mockReturnValue(hung.promise);
    f.w.storageReady();
    await advance(0);
    let done = false;
    void f.w.stop().then(() => (done = true));
    await advance(10);
    expect(done).toBe(false); // waiting for the run
    hung.resolve([]);
    await advance(10); // far less than the bound
    expect(done).toBe(true);
    expect(f.client.events).not.toHaveBeenCalled(); // stop() aborted the run too
    expect(vi.getTimerCount()).toBe(0); // the bound's timer is cleared
    expect(f.logs).not.toContain(CATALOG_SYNC_NOT_STOPPED);
  });

  it('stop() with no run in flight resolves at once, and a run that rejects does not make it reject', async () => {
    const a = setup();
    await expect(a.w.stop()).resolves.toBeUndefined();
    const b = setup();
    const hung = gate<unknown[]>();
    b.client.seriesList.mockReturnValue(hung.promise);
    b.w.storageReady();
    await advance(0);
    const p = b.w.stop();
    hung.reject(new Error('boom'));
    await expect(p).resolves.toBeUndefined();
  });

  it('stops the status stream: a page hears nothing after stopSync', async () => {
    let n = 0;
    const f = setup({ recording: () => [`KXREC-${n}`] });
    const pushed: unknown[] = [];
    f.w.status.subscribe(1, (m) => pushed.push(m));
    await advance(2000);
    n += 1;
    await advance(2000);
    const before = pushed.length;
    expect(before).toBe(2); // the first, and the change
    f.w.stopSync();
    n += 1;
    await advance(10_000);
    expect(pushed.length).toBe(before);
  });
});

describe('the status', () => {
  it('goes waiting, syncing, idle, and a failed run shows the last count', async () => {
    const f = setup();
    const seen: SyncStatus[] = [];
    f.w.status.subscribe(1, (m) => seen.push((m as Extract<CoreToUi, { type: 'status' }>).sync));
    expect(seen[0]).toMatchObject({ state: 'waiting', kind: null });
    const hung = gate<unknown[]>();
    f.client.seriesList.mockReturnValue(hung.promise);
    f.w.storageReady();
    await advance(1000);
    expect(seen.at(-1)).toMatchObject({ state: 'syncing', kind: 'full', phase: 'series' });
    hung.resolve([]);
    await advance(2000);
    expect(seen.at(-1)).toMatchObject({ state: 'idle', kind: null, markets: 42, syncedAt: SECONDS_0 + 1 });
    // The next run (incremental) fails: failed, and the count stays.
    f.failMarkets.on = true;
    await advance(15 * 60_000);
    expect(seen.at(-1)).toMatchObject({ state: 'failed', kind: null, markets: 42 });
    expect(seen.map((s) => s.state)).toEqual(expect.arrayContaining(['waiting', 'syncing', 'idle', 'failed']));
  });

  it('shows each phase the sync reports', async () => {
    const f = setup();
    f.client.events.mockImplementation(() =>
      (async function* () {
        await new Promise(() => undefined);
        yield [] as unknown[];
      })(),
    );
    const seen: SyncStatus[] = [];
    f.w.status.subscribe(1, (m) => seen.push((m as Extract<CoreToUi, { type: 'status' }>).sync));
    f.w.storageReady();
    await advance(1000);
    expect(seen.at(-1)).toMatchObject({ state: 'syncing', kind: 'full', phase: 'events' });
  });

  it('shows what is being recorded, and the limit', async () => {
    const f = setup({ recording: () => ['KXREC-1', 'KXREC-2'] });
    const g = setup();
    const a: CoreToUi[] = [];
    const b: CoreToUi[] = [];
    f.w.status.subscribe(1, (m) => a.push(m));
    g.w.status.subscribe(1, (m) => b.push(m));
    expect(a[0]).toMatchObject({ type: 'status', id: 1, recording: { recording: ['KXREC-1', 'KXREC-2'], flagged: [], limit: 25 } });
    expect(b[0]).toMatchObject({ recording: { recording: [] } });
  });
});

describe('the market reads', () => {
  it('reach the candle service at background priority', async () => {
    const f = setup();
    f.w.storageReady();
    await advance(0);
    const reads = f.w.marketReads();
    expect(reads).toBeDefined();
    const at = SECONDS_0 - 7200 + 17; // the time of the bar wanted is the hub's, not the clock's
    await expect(reads?.forming('KXMKT-1', 1, at)).resolves.toBeNull();
    expect(f.client.candles).toHaveBeenCalledTimes(1);
    expect((f.client.candles.mock.calls[0]?.[2] as { endTs: number }).endTs).toBeLessThan(SECONDS_0 - 7000);
    expect(f.client.candles.mock.calls[0]?.[0]).toBe('KXSER');
    expect(f.client.candles.mock.calls[0]?.[3]).toBe(Priority.Background);

    const schedule = await reads?.scheduleOf('KXMKT-1', { refresh: true });
    expect(schedule).toEqual({ eventTicker: 'KXEV-1', status: 'open', openTs: 100, closeTs: 200, result: '' });
    expect(f.client.market).toHaveBeenCalledWith('KXMKT-1', Priority.Background);
  });

  it('answer from the catalog without Kalshi when no refresh is asked for', async () => {
    const f = setup();
    f.w.storageReady();
    await advance(0);
    const schedule = await f.w.marketReads()?.scheduleOf('KXMKT-1', {});
    expect(schedule?.eventTicker).toBe('KXEV-1');
    expect(f.client.market).not.toHaveBeenCalled();
  });

  it('are refused when the store holds the other environment, in a fixed phrase', async () => {
    const f = setup({ meta: { environment: 'demo' } });
    f.w.storageReady();
    await advance(0);
    expect(f.w.marketReads()).toBeDefined();
    await expect(f.w.marketReads()?.forming('KXMKT-1', 1, SECONDS_0)).rejects.toThrow(/each environment keeps its own data/);
    expect(f.client.candles).not.toHaveBeenCalled();
    // The sync is refused too, and says so in a fixed phrase.
    await advance(1000);
    expect(f.client.seriesList).not.toHaveBeenCalled();
    expect(f.logs).toContain(`${CATALOG_SYNC_REFUSED}; retrying in 30 s`);
    expect(f.logs.join('\n')).not.toContain('production');
  });
});

describe('the environment of the client', () => {
  it('a client for the other environment than the run serves nothing and syncs nothing', async () => {
    const f = setup({ client: 'demo' as never, environment: 'production' });
    expect(f.logs).toContain(CATALOG_WRONG_ENVIRONMENT);
    f.w.storageReady();
    expect(f.w.services()).toBeUndefined();
    expect(f.w.marketReads()).toBeUndefined();
    await advance(60_000);
    expect(f.client.seriesList).not.toHaveBeenCalled();
    expect(f.client.markets).not.toHaveBeenCalled();
    expect(f.store.getMeta).not.toHaveBeenCalled(); // not even a look at the store
  });

  it('a client for the other environment than the run leaves no scheduler polling for a gate that never opens', async () => {
    const f = setup({ client: 'demo' as never, environment: 'production' });
    expect(vi.getTimerCount()).toBe(0);
    f.w.storageReady();
    await advance(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows the status as failed, not waiting for ever', async () => {
    const f = setup({ client: 'demo' as never, environment: 'production' });
    const seen: SyncStatus[] = [];
    f.w.status.subscribe(1, (m) => seen.push((m as Extract<CoreToUi, { type: 'status' }>).sync));
    expect(seen[0]).toMatchObject({ state: 'failed' });
  });
});

describe('the log', () => {
  it('carries no ticker, and the warnings are counted', async () => {
    const f = setup();
    f.store.missingEventTickers.mockResolvedValueOnce([SECRET]);
    f.w.storageReady();
    await advance(1000);
    expect(f.client.event).toHaveBeenCalledWith(SECRET, Priority.Background); // the warning really arose
    expect(f.logs.length).toBeGreaterThan(0);
    for (const line of f.logs) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain('KXSECRET');
    }
    expect(f.logs.some((l) => /^catalog: full sync done in [\d.]+s: 0 markets written, 0 stale resolved, 1 warnings; the catalog holds 42 markets, 7 events, 3 series, 1 stale$/.test(l))).toBe(true);
  });

  it('carries no ticker when a run fails on one either', async () => {
    const f = setup();
    f.client.seriesList.mockRejectedValue(new Error(`bad ${SECRET}`));
    f.w.storageReady();
    await advance(0);
    expect(f.logs.join('\n')).not.toContain('KXSECRET');
    expect(f.logs.join('\n')).not.toContain('bad');
  });

  const progressLines = (logs: string[]): string[] => logs.filter((l) => /^catalog: full sync, /.test(l));
  const phaseOf = (line: string): string => /^catalog: full sync, (\w+):/.exec(line)![1]!;

  it('logs progress within a phase at most every 20 seconds, and each change of phase at once', async () => {
    const f = setup();
    f.w.storageReady();
    await advance(0);
    // Within one instant of the fake clock the sync reports series once, events twice, markets three times and filling twice: a line for
    // each phase's first report (a change of phase), none for the repeats inside a phase.
    expect(progressLines(f.logs).map(phaseOf)).toEqual(['series', 'events', 'markets', 'filling']);
    expect(PROGRESS_LOG_MS).toBe(20_000);
  });

  it('logs a change of phase at once even when the last line was less than 20 seconds ago', async () => {
    const f = setup();
    let slow = true;
    f.client.events.mockImplementation(() => {
      const wait = slow;
      slow = false;
      return (async function* () {
        yield [] as unknown[];
        if (wait) await new Promise((r) => setTimeout(r, 5000)); // the events phase takes 5 s, well inside the 20 s
        yield [] as unknown[];
      })();
    });
    f.w.storageReady();
    await advance(1000);
    expect(progressLines(f.logs).map(phaseOf)).toEqual(['series', 'events']); // the second events report is within 20 s: no line
    await advance(5000);
    expect(progressLines(f.logs).map(phaseOf)).toEqual(['series', 'events', 'markets', 'filling']); // the change to markets is not held back
  });

  it('shows a long filling phase moving: a line every 100 single reads', async () => {
    const f = setup();
    f.store.missingEventTickers.mockResolvedValueOnce(Array.from({ length: 250 }, (_, i) => `KXEV-${i}`));
    f.client.event.mockImplementation(async (t: string) => {
      await new Promise((r) => setTimeout(r, 1000)); // 100 reads are 100 s, well past the 20 s throttle
      return { eventTicker: t, seriesTicker: 'KXSER' };
    });
    f.w.storageReady();
    await advance(1000);
    await advance(260_000);
    const reads = progressLines(f.logs)
      .filter((l) => phaseOf(l) === 'filling')
      .map((l) => Number(/; (\d+) single reads started$/.exec(l)![1]));
    expect(reads).toEqual([0, 100, 200, 250]); // the change of phase, each 100 reads, and the end of the events
    expect(progressLines(f.logs).some((l) => l.includes('filling: 0 series, 199 events'))).toBe(true); // the counts move with it (the 200th read has not been written yet)
  });

  it('shows the missing series being read too: a line every 100 of them', async () => {
    const f = setup();
    f.store.missingSeriesTickers.mockResolvedValueOnce(Array.from({ length: 120 }, (_, i) => `KXSER-${i}`));
    f.client.series.mockImplementation(async (t: string) => {
      await new Promise((r) => setTimeout(r, 1000));
      return { ticker: t };
    });
    f.w.storageReady();
    await advance(1000);
    await advance(150_000);
    const reads = progressLines(f.logs)
      .filter((l) => phaseOf(l) === 'filling')
      .map((l) => Number(/; (\d+) single reads started$/.exec(l)![1]));
    expect(reads).toContain(100);
    expect(f.logs.some((l) => l.includes('sync done'))).toBe(true);
  });

  it('shows the stale markets being checked too: a line every 100 of them', async () => {
    const f = setup();
    f.store.staleTickers.mockResolvedValueOnce(Array.from({ length: 150 }, (_, i) => `KXSTALE-${i}`));
    f.client.market.mockImplementation(async (t: string) => {
      await new Promise((r) => setTimeout(r, 1000));
      return marketOf(t);
    });
    f.w.storageReady();
    await advance(1000);
    await advance(200_000);
    const reads = progressLines(f.logs)
      .filter((l) => phaseOf(l) === 'filling')
      .map((l) => Number(/; (\d+) single reads started$/.exec(l)![1]));
    expect(reads).toContain(100);
    expect(f.logs.some((l) => l.includes('sync done'))).toBe(true);
  });

  it('a logger that throws breaks nothing', async () => {
    const f = setup();
    const w = startCatalog({
      client: f.client as never,
      storeApi: f.store as unknown as StorageService['api'],
      environment: 'production',
      log: () => {
        throw new Error('log');
      },
    });
    wirings.push(w);
    w.storageReady();
    await advance(1000);
    expect(f.client.seriesList).toHaveBeenCalled();
    await expect(w.stop()).resolves.toBeUndefined();
  });
});

describe('the shutdown gaps', () => {
  it('after stopSync the services and the market reads are withdrawn', async () => {
    const f = setup();
    f.w.storageReady();
    await advance(0);
    expect(f.w.services()).toBeDefined();
    expect(f.w.marketReads()).toBeDefined();
    f.w.stopSync();
    expect(f.w.services()).toBeUndefined();
    expect(f.w.marketReads()).toBeUndefined();
  });

  it('a stop while the sync asks for its kind: no sync starts, and nothing is written to a storage that is closing', async () => {
    const f = setup();
    const kind = gate<string | null>();
    f.store.getMeta.mockImplementation((key: string) => (key === META_FULL_SYNC_AT ? kind.promise : Promise.resolve(f.meta[key] ?? null)));
    f.w.storageReady();
    await advance(1000);
    expect(f.store.getMeta).toHaveBeenCalledWith(META_FULL_SYNC_AT); // the run is waiting for its kind
    f.w.stopSync();
    kind.resolve(null);
    await advance(10);
    expect(f.logs.some((l) => l.includes('sync starting'))).toBe(false);
    expect(f.client.seriesList).not.toHaveBeenCalled();
    expect(f.store.setMeta).not.toHaveBeenCalled();
    expect(f.logs.some((l) => l.includes('failed'))).toBe(false); // an abort is not a failure
  });
});

describe('every client call the sync makes is at background priority', () => {
  it('series list, events, markets, a missing event and series, a stale market and the archive', async () => {
    const f = setup();
    f.store.missingEventTickers.mockResolvedValueOnce([SECRET]);
    f.store.missingSeriesTickers.mockResolvedValueOnce(['KXSER']);
    f.store.staleTickers.mockResolvedValueOnce(['KXSTALE-1']);
    f.client.market.mockRejectedValue(new Error('no market'));
    f.w.storageReady();
    await advance(1000);
    expect(f.logs.some((l) => l.includes('full sync done'))).toBe(true);
    const calls = {
      seriesList: f.client.seriesList.mock.calls,
      events: f.client.events.mock.calls,
      markets: f.client.markets.mock.calls,
      event: f.client.event.mock.calls,
      series: f.client.series.mock.calls,
      market: f.client.market.mock.calls,
      historicalMarket: f.client.historicalMarket.mock.calls,
    };
    for (const [name, list] of Object.entries(calls)) {
      expect(list.length, `${name} was called`).toBeGreaterThan(0);
      for (const call of list) expect(call[1], `${name}'s priority`).toBe(Priority.Background);
    }
  });
});

describe('the failure log', () => {
  const kinds: [string, () => Error, string][] = [
    ['a Kalshi answer', () => new KalshiHttpError(503, '/series', `body ${SECRET}`), 'HTTP 503'],
    ['a timeout', () => new Error(`request timed out for ${SECRET}`), 'timeout'],
    ['a type error', () => new TypeError(`bad ${SECRET}`), 'TypeError'],
    ['anything else', () => new Error(`odd ${SECRET}`), 'unspecified'],
    ['a name that is not on the list', () => Object.assign(new Error('odd'), { name: SECRET }), 'unspecified'],
  ];
  it.each(kinds)('names the phase and the kind for %s, never the text', async (_what, make, kind) => {
    const f = setup();
    f.client.seriesList.mockRejectedValue(make());
    f.w.storageReady();
    await advance(1000);
    expect(f.logs.at(-1)).toBe(`catalog: the sync failed in series (${kind}); retrying in 30 s`);
    expect(f.logs.join('\n')).not.toContain('KXSECRET');
  });

  it('names the phase the run was in: the kind lookup, and the markets', async () => {
    const a = setup();
    a.store.getMeta.mockImplementation(async (key: string) => {
      if (key === META_FULL_SYNC_AT) throw new Error('storage is unavailable');
      return a.meta[key] ?? null;
    });
    a.w.storageReady();
    await advance(1000);
    expect(a.logs.at(-1)).toBe('catalog: the sync failed in kind (storage unavailable); retrying in 30 s');
    const b = setup();
    b.failMarkets.on = true;
    b.w.storageReady();
    await advance(1000);
    expect(b.logs.at(-1)).toBe('catalog: the sync failed in markets (unspecified); retrying in 30 s');
  });

  it('names the phase of the run that failed, not of the run before: a run that fails at once is "kind" again', async () => {
    const f = setup();
    f.failMarkets.on = true;
    let kindDown = false;
    f.store.getMeta.mockImplementation(async (key: string) => {
      if (key === META_FULL_SYNC_AT && kindDown) throw new Error('storage is unavailable');
      return f.meta[key] ?? null;
    });
    f.w.storageReady();
    await advance(1000);
    expect(f.logs.at(-1)).toBe('catalog: the sync failed in markets (unspecified); retrying in 30 s'); // the first run got as far as the markets
    kindDown = true;
    await advance(30_000); // the retry fails before any phase is reported
    expect(f.logs.at(-1)).toBe('catalog: the sync failed in kind (storage unavailable); retrying in 60 s');
  });
});

describe('the progress line and the warnings, run after run', () => {
  it('logs a progress line again once 20 seconds have passed', async () => {
    const f = setup();
    let first = true;
    f.client.markets.mockImplementation(() => {
      const slow = first;
      first = false;
      return (async function* () {
        yield [] as unknown[];
        if (slow) await new Promise((r) => setTimeout(r, PROGRESS_LOG_MS));
        yield [] as unknown[];
      })();
    });
    f.w.storageReady();
    await advance(1000);
    const lines = () => f.logs.filter((l) => /^catalog: full sync, markets: /.test(l)).length; // the markets phase's own lines: a change of phase is not throttled
    expect(lines()).toBe(1);
    await advance(PROGRESS_LOG_MS - 2000); // 1 ms short of 20 s since the first line
    expect(lines()).toBe(1);
    await advance(2000);
    expect(lines()).toBe(2);
  });

  it('counts the warnings of one run only: the next run starts from none', async () => {
    const f = setup();
    f.store.missingEventTickers.mockResolvedValueOnce([SECRET]); // the first run only
    f.w.storageReady();
    await advance(1000);
    await advance(15 * 60_000);
    const done = f.logs.filter((l) => l.includes('sync done'));
    expect(done).toHaveLength(2);
    expect(done[0]).toContain(', 1 warnings');
    expect(done[1]).not.toContain('warnings');
  });
});
