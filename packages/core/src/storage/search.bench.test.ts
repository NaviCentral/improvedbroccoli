/**
 * Opt-in benchmark (IMPROVEDBROCCOLI_BENCH=1): how fast the minimal catalog search is over a
 * catalog as large as Kalshi's (about 211,000 markets). SYNTHETIC data only.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { syntheticEvent, syntheticMarket } from '../kalshi/fixtures';
import { parseEvent, parseMarket } from '../kalshi/parse';
import { MarketDataStore } from './store';

const bench = process.env.IMPROVEDBROCCOLI_BENCH === '1';

describe.skipIf(!bench)('catalog search at Kalshi scale', () => {
  it('searches 211,000 synthetic markets', { timeout: 300_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'improvedbroccoli-bench-'));
    const store = await MarketDataStore.open(dir, 'production');
    try {
      const subjects = ['Bitcoin', 'Ethereum', 'Fed rate', 'Election', 'Points scored', 'Temperature', 'Rainfall', 'Box office'];
      const total = 211_000;
      let batch = [];
      let events = [];
      const t0 = Date.now();
      for (let i = 0; i < total; i++) {
        // One event per 10 markets, with a title, so the search's join to the events finds a row.
        if (i % 10 === 0) events.push(parseEvent(syntheticEvent({ event_ticker: `KXBENCH${i / 10}-26JAN01`, title: `${subjects[i % subjects.length]} event ${i / 10}` })));
        batch.push(
          parseMarket(
            syntheticMarket({
              ticker: `KXBENCH${Math.floor(i / 10)}-26JAN01-T${i}`,
              event_ticker: `KXBENCH${Math.floor(i / 10)}-26JAN01`,
              title: `${subjects[i % subjects.length]} above level ${i} on game ${i % 977}?`,
              yes_sub_title: `Above ${i}`,
              volume_24h_fp: `${(i * 7) % 5000}.00`,
            }),
          ),
        );
        if (batch.length === 1000) {
          store.upsertEvents(events, 1_800_000_000);
          store.upsertMarkets(batch, 1_800_000_000);
          events = [];
          batch = [];
        }
      }
      console.log(`wrote ${total} markets in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

      for (const q of ['bitcoin', 'fed rate', 'kxbench12-26jan01', 'points scored game 5', 'zzzznomatch', 'a']) {
        const s = Date.now();
        const hits = store.searchMarkets(q, 50);
        console.log(`search "${q}": ${hits.length} hits in ${Date.now() - s} ms`);
        expect(hits.length).toBeLessThanOrEqual(50);
      }
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
