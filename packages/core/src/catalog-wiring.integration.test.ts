import { afterEach, describe, expect, it } from 'vitest';
import { startCatalog, type CatalogWiring } from './catalog-wiring';
import { SyntheticKalshi } from './kalshi/synthetic';
import { createKalshiRest } from './rest-wiring';
import type { StorageService } from './storage/service';
import { MarketDataStore } from './storage/store';
import { asyncApi } from './storage/testing';
import { useTempDir } from './test-support/temp-dir';

// `startCatalog` end to end, with real timers and no fakes of our own: the simulated Kalshi (`SyntheticKalshi`) behind the real client
// (`createKalshiRest`, simulated), the real sync, scheduler and candle service, and a real market-data store in a temporary folder. It
// answers whether a full sync completes and whether the hub's schedule lookup then answers for a simulated market. Nothing leaves the
// machine: the client's `fetch` is the simulated Kalshi's own.

const TICKER = 'KXSYNBUSY-TODAY-T50';
const tmp = useTempDir('improvedbroccoli-catalog-wiring-');

let wiring: CatalogWiring | undefined;
let store: MarketDataStore | undefined;

afterEach(async () => {
  await wiring?.stop();
  store?.close();
  wiring = undefined;
  store = undefined;
});

async function until(what: string, ok: () => boolean, limitMs = 12_000): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > limitMs) throw new Error(`gave up waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function start(readerUp: () => boolean) {
  const fake = new SyntheticKalshi({ environment: 'production' });
  const logs: string[] = [];
  const { client } = createKalshiRest({ environment: 'production', synthetic: true, fake, log: () => undefined });
  store = await MarketDataStore.open(tmp.dir, 'production');
  // The real reader starts after the writer: its calls fail with "storage is unavailable" until it is up.
  const real = asyncApi(store);
  const api = new Proxy(real, {
    get: (target, name: string) => {
      const method = (target as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name];
      const writes = ['upsertSeries', 'upsertEvents', 'upsertMarkets', 'markUnseen', 'setMeta', 'upsertCandles'];
      if (typeof method !== 'function' || writes.includes(name)) return method;
      return async (...a: unknown[]) => {
        if (!readerUp()) throw new Error('storage is unavailable');
        return method(...a);
      };
    },
  }) as unknown as StorageService['api'];
  wiring = startCatalog({ client, storeApi: api, environment: 'production', log: (l) => logs.push(l) });
  return { wiring, logs };
}

describe('startCatalog against the simulated Kalshi and a real store', () => {
  it('completes a full sync, and the schedule lookup then answers for a simulated market', async () => {
    const { wiring: w, logs } = await start(() => true);
    w.storageReady();
    await until('a sync to end', () => logs.some((l) => l.includes('sync done') || l.includes('sync failed')));
    expect(logs.filter((l) => l.includes('failed'))).toEqual([]);
    expect(logs.find((l) => l.includes('full sync done'))).toMatch(/the catalog holds [1-9]\d* markets/);

    const reads = w.marketReads();
    expect(reads).toBeDefined();
    const cached = await reads?.scheduleOf(TICKER, {});
    expect(cached).toMatchObject({ eventTicker: 'KXSYNBUSY-TODAY' });
    expect(typeof cached?.status).toBe('string');
    const fresh = await reads?.scheduleOf(TICKER, { refresh: true });
    expect(fresh).toEqual(cached);
  });

  it('with the reader up late: nothing is served or synced until it answers, then the first sync is not a failure', async () => {
    let up = false;
    const { wiring: w, logs } = await start(() => up);
    w.storageReady();
    await new Promise((r) => setTimeout(r, 1500)); // the writer is up and the reader is not: two looks
    expect(w.marketReads()).toBeUndefined();
    expect(w.services()).toBeUndefined();
    expect(logs).toEqual([]); // no sync started, so none failed
    up = true;
    await until('the gate to open', () => w.marketReads() !== undefined, 4000);
    await until('a sync to end', () => logs.some((l) => l.includes('sync done') || l.includes('sync failed')));
    expect(logs.filter((l) => l.includes('failed'))).toEqual([]);
    expect(await w.marketReads()?.scheduleOf(TICKER, {})).toMatchObject({ eventTicker: 'KXSYNBUSY-TODAY' });
  }, 30_000);
});
