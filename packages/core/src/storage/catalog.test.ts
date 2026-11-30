import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  market,
  syntheticEvent,
  syntheticLiveCandle,
  syntheticSeries,
} from '../kalshi/fixtures';
import { useTempDir } from '../test-support/temp-dir';
import { parseCandle, parseEvent, parseMarket, parseSeries } from '../kalshi/parse';
import type { Market } from '../kalshi/types';
import { transaction } from './catalog-store';
import { MarketDataStore } from './store';

/** A market as the catalog keeps it: without `exchangeIndexGiven`, which only the gateway's fresh read of a market needs (step 9c-i). */
function kept(m: Market): Market {
  const { exchangeIndexGiven: _given, ...rest } = m;
  return rest;
}

const tmp = useTempDir('improvedbroccoli-catalog-');
let store: MarketDataStore;

beforeEach(async () => {
  store = await MarketDataStore.open(tmp.dir, 'production');
});
afterEach(async () => {
  try {
    store.close();
  } catch {
    /* closed by the test */
  }
});

const NOW = 1_800_000_000;

describe('markets', () => {
  it('round-trips every mapped field', () => {
    const m = market({ cap_strike: 60, result: 'yes', settlement_value_dollars: '1.0000' });
    store.upsertMarkets([m], NOW);
    const got = store.getMarketContext(m.ticker)!;
    expect(got.market).toEqual(kept(m));
    expect(got.stale).toBe(false);
    expect(got.syncedAt).toBe(NOW);
    expect(got.event).toBeNull(); // not synced yet
    expect(got.series).toBeNull();
  });

  it('round-trips nulls and empty text', () => {
    const m = parseMarket({ ticker: 'KXTEST-BARE', event_ticker: 'KXTEST' });
    store.upsertMarkets([m], NOW);
    expect(store.getMarketContext('KXTEST-BARE')!.market).toEqual(kept(m));
  });

  it('updates in place on a second upsert, and clears a stale flag', () => {
    store.upsertMarkets([market({ status: 'active' })], NOW);
    expect(store.markUnseen(NOW + 10)).toBe(1);
    expect(store.getMarketContext('KXTEST-26JAN01-T50')!.stale).toBe(true);

    store.upsertMarkets([market({ status: 'closed', yes_bid_dollars: '0.9000' })], NOW + 20);
    const got = store.getMarketContext('KXTEST-26JAN01-T50')!;
    expect(got.market.status).toBe('closed');
    expect(got.market.yesBid).toBe(9000);
    expect(got.stale).toBe(false); // seen again
    expect(store.catalogStats().markets).toBe(1);
  });

  it('keeps the tick bands exactly', () => {
    const m = market({
      price_ranges: [
        { start: '0.0000', end: '0.1000', step: '0.0010' },
        { start: '0.1000', end: '0.9000', step: '0.0100' },
      ],
    });
    store.upsertMarkets([m], NOW);
    expect(store.getMarketContext(m.ticker)!.market.priceRanges).toEqual([
      { start: 0, end: 1000, step: 10 },
      { start: 1000, end: 9000, step: 100 },
    ]);
  });

  it('rolls a batch back if one record cannot be written', () => {
    const good = market({ ticker: 'KXTEST-GOOD' });
    const bad = { ...market({ ticker: 'KXTEST-BAD' }), title: { not: 'text' } as unknown as string };
    expect(() => store.upsertMarkets([good, bad], NOW)).toThrow();
    expect(store.catalogStats().markets).toBe(0); // the good one was rolled back with it
  });
});

describe('events and series', () => {
  it('joins a market to its event and series', () => {
    const m = market();
    store.upsertMarkets([m], NOW);
    store.upsertEvents([parseEvent(syntheticEvent())], NOW);
    store.upsertSeries([parseSeries(syntheticSeries({ fee_type: 'quadratic_with_maker_fees', fee_multiplier: 0.5 }))], NOW);
    const got = store.getMarketContext(m.ticker)!;
    expect(got.event).toEqual(parseEvent(syntheticEvent()));
    expect(got.series?.feeType).toBe('quadratic_with_maker_fees');
    expect(got.series?.feeMultiplier).toBe('0.5');
    expect(got.series?.tags).toEqual(['Synthetic', 'Test']);
    expect(got.series?.settlementSources).toBe('[{"name":"Synthetic Source","url":"https://source.test"}]');
  });

  it('reports events and series that markets and events refer to but are missing', () => {
    store.upsertMarkets([market(), market({ ticker: 'KXOTHER-1', event_ticker: 'KXOTHER' })], NOW);
    expect(store.missingEventTickers(10).sort()).toEqual(['KXOTHER', 'KXTEST-26JAN01']);
    store.upsertEvents([parseEvent(syntheticEvent())], NOW);
    expect(store.missingEventTickers(10)).toEqual(['KXOTHER']);
    expect(store.missingSeriesTickers(10)).toEqual(['KXTEST']);
    store.upsertSeries([parseSeries(syntheticSeries())], NOW);
    expect(store.missingSeriesTickers(10)).toEqual([]);
  });

  it('lists missing tickers in order, and skips excluded ones so they cannot starve the rest', () => {
    store.upsertMarkets(
      ['E', 'D', 'C', 'B', 'A'].map((x) => market({ ticker: `KXTEST-${x}`, event_ticker: `EV-${x}` })),
      NOW,
    );
    expect(store.missingEventTickers(2)).toEqual(['EV-A', 'EV-B']);
    expect(store.missingEventTickers(2, ['EV-A', 'EV-B'])).toEqual(['EV-C', 'EV-D']);
    store.upsertEvents(['A', 'B', 'C'].map((x) => parseEvent(syntheticEvent({ event_ticker: `EV-${x}`, series_ticker: `S-${x}` }))), NOW);
    expect(store.missingSeriesTickers(10, ['S-B'])).toEqual(['S-A', 'S-C']);
  });

  it('lists stale tickers in order', () => {
    store.upsertMarkets([market({ ticker: 'KXTEST-B' }), market({ ticker: 'KXTEST-A' }), market({ ticker: 'KXTEST-C' })], NOW);
    expect(store.staleTickers(10)).toEqual([]);
    store.upsertMarkets([market({ ticker: 'KXTEST-C' })], NOW + 10);
    store.markUnseen(NOW + 10);
    expect(store.staleTickers(10)).toEqual(['KXTEST-A', 'KXTEST-B']);
    expect(store.staleTickers(1)).toEqual(['KXTEST-A']);
  });

  it('respects the limit on missing tickers', () => {
    store.upsertMarkets(
      Array.from({ length: 5 }, (_, i) => market({ ticker: `KXTEST-${i}`, event_ticker: `EV-${i}` })),
      NOW,
    );
    expect(store.missingEventTickers(3)).toHaveLength(3);
  });
});

describe('the fields schema v6 adds', () => {
  const filled = {
    customStrike: '{"Team":"KC","Points":"3"}',
    functionalStrike: '{"0":"0","100":"1"}',
    settlementBoundsType: 'default',
    expirationValue: '72.5',
    feeWaiverExpirationTs: NOW + 86_400,
  };
  const empty = { customStrike: null, functionalStrike: null, settlementBoundsType: null, expirationValue: null, feeWaiverExpirationTs: null };
  const event = (feeTypeOverride: string | null, feeMultiplierOverride: string | null) => ({
    ...parseEvent(syntheticEvent()),
    feeTypeOverride,
    feeMultiplierOverride,
  });

  it("round-trips a market's strike fields, settled value and fee waiver, text exactly as given", () => {
    const m: Market = { ...market(), ...filled, floorStrike: '0.0000001', capStrike: '1500000000000000000000' };
    store.upsertMarkets([m], NOW);
    expect(store.getMarketContext(m.ticker)!.market).toEqual(kept(m));
  });

  it('round-trips them as null when Kalshi sends none', () => {
    const m: Market = { ...market(), ...empty };
    store.upsertMarkets([m], NOW);
    expect(store.getMarketContext(m.ticker)!.market).toEqual(kept(m));
  });

  it("round-trips an event's fee overrides, and none as null", () => {
    store.upsertMarkets([market()], NOW);
    store.upsertEvents([event('quadratic_with_maker_fees', '0.0175')], NOW);
    expect(store.getMarketContext(market().ticker)!.event).toEqual(event('quadratic_with_maker_fees', '0.0175'));
    store.upsertEvents([event(null, null)], NOW + 1);
    expect(store.getMarketContext(market().ticker)!.event).toEqual(event(null, null));
  });

  it('follows the rule of every other field: an older write changes none of them, an equal or newer one replaces them', () => {
    const a: Market = { ...market(), ...filled };
    store.upsertMarkets([a], NOW + 10);
    store.upsertMarkets([{ ...a, ...empty }], NOW); // a sync page fetched before
    expect(store.getMarketContext(a.ticker)!.market).toEqual(kept(a));
    const settled: Market = { ...a, expirationValue: '80', feeWaiverExpirationTs: null };
    store.upsertMarkets([settled], NOW + 10);
    expect(store.getMarketContext(a.ticker)!.market).toEqual(kept(settled));

    store.upsertEvents([event('quadratic', '0.035')], NOW + 10);
    store.upsertEvents([event(null, null)], NOW);
    expect(store.getMarketContext(a.ticker)!.event).toEqual(event('quadratic', '0.035'));
  });
});

describe('search', () => {
  beforeEach(() => {
    store.upsertMarkets(
      [
        market({ ticker: 'KXBTC-26JAN-T100', title: 'Bitcoin above $100,000?', yes_sub_title: 'Above 100k', volume_24h_fp: '500.00' }),
        market({ ticker: 'KXBTC-26JAN-T90', title: 'Bitcoin above $90,000?', yes_sub_title: 'Above 90k', volume_24h_fp: '900.00' }),
        market({ ticker: 'KXETH-26JAN-T5', title: 'Ethereum above $5,000?', yes_sub_title: 'Above 5k', volume_24h_fp: '100.00' }),
        market({ ticker: 'KXPCT-1', title: '100% of the vote_share', yes_sub_title: 'All' }),
      ],
      NOW,
    );
  });

  it('matches the ticker or the title, case-insensitively', () => {
    expect(store.searchMarkets('bitcoin', 10).map((h) => h.ticker)).toEqual(['KXBTC-26JAN-T90', 'KXBTC-26JAN-T100']);
    expect(store.searchMarkets('KXETH', 10).map((h) => h.ticker)).toEqual(['KXETH-26JAN-T5']);
    expect(store.searchMarkets('above 5k', 10).map((h) => h.ticker)).toEqual(['KXETH-26JAN-T5']);
  });

  it('requires every word to match', () => {
    expect(store.searchMarkets('bitcoin 100,000', 10).map((h) => h.ticker)).toEqual(['KXBTC-26JAN-T100']);
    expect(store.searchMarkets('bitcoin ethereum', 10)).toEqual([]);
  });

  it('orders the busiest market first', () => {
    const hits = store.searchMarkets('above', 10);
    expect(hits.map((h) => h.ticker)).toEqual(['KXBTC-26JAN-T90', 'KXBTC-26JAN-T100', 'KXETH-26JAN-T5']);
    expect(hits[0]?.volume24h).toBe(90000);
  });

  it('treats % and _ as plain characters, not wildcards', () => {
    expect(store.searchMarkets('100%', 10).map((h) => h.ticker)).toEqual(['KXPCT-1']);
    expect(store.searchMarkets('vote_share', 10).map((h) => h.ticker)).toEqual(['KXPCT-1']);
    expect(store.searchMarkets('vote%share', 10)).toEqual([]);
    expect(store.searchMarkets('%', 10).map((h) => h.ticker)).toEqual(['KXPCT-1']); // only the literal %
  });

  it('survives hostile input', () => {
    expect(store.searchMarkets("x'; DROP TABLE markets; --", 10)).toEqual([]);
    expect(store.catalogStats().markets).toBe(4);
    expect(store.searchMarkets('', 10)).toEqual([]);
    expect(store.searchMarkets('   ', 10)).toEqual([]);
  });

  it('clamps the limit', () => {
    expect(store.searchMarkets('kx', 2)).toHaveLength(2);
    expect(store.searchMarkets('kx', 0)).toHaveLength(1); // at least one
    expect(store.searchMarkets('kx', 5000).length).toBeLessThanOrEqual(100);
  });

  it("carries the event's title, null without one, and doesn't match a word of it (the owner's choice: speed)", () => {
    expect(store.searchMarkets('bitcoin', 10).map((h) => h.eventTitle)).toEqual([null, null]);
    store.upsertEvents([parseEvent(syntheticEvent({ title: 'Zebra census' }))], NOW);
    expect(store.searchMarkets('zebra', 10)).toEqual([]);
    expect(store.searchMarkets('bitcoin', 10).map((h) => h.eventTitle)).toEqual(['Zebra census', 'Zebra census']);
  });

  it('hides stale markets', () => {
    store.markUnseen(NOW + 1);
    expect(store.searchMarkets('bitcoin', 10)).toEqual([]);
  });
});

describe('a series (Kenning\'s decision 63)', () => {
  it('is found by its ticker in any case, and lists its events with a market open', () => {
    const ev = (t: string) => parseEvent(syntheticEvent({ event_ticker: t, series_ticker: 'KXTEST', title: `T ${t}` }));
    store.upsertSeries([parseSeries(syntheticSeries())], NOW);
    store.upsertEvents([ev('KXTEST-A'), ev('KXTEST-B'), ev('KXTEST-C')], NOW);
    store.upsertMarkets([market({ ticker: 'C-1', event_ticker: 'KXTEST-C' })], NOW);
    store.upsertMarkets([market({ ticker: 'A-1', event_ticker: 'KXTEST-A' }), market({ ticker: 'B-1', event_ticker: 'KXTEST-B', status: 'closed' })], NOW + 5);
    store.markUnseen(NOW + 1); // C's market is stale
    expect(store.seriesRef(' kxtest ')).toEqual({ seriesTicker: 'KXTEST', title: expect.any(String) });
    expect([store.seriesRef('KXNONE'), store.seriesRef('KXTEST X')]).toEqual([null, null]);
    expect(store.seriesOpenEvents('KXTEST')).toEqual({ known: true, events: [{ eventTicker: 'KXTEST-A', title: 'T KXTEST-A' }] });
    expect(store.seriesOpenEvents('KXNONE')).toEqual({ known: false, events: [] });
  });
});

describe('stats and staleness', () => {
  it('counts rows and statuses', () => {
    store.upsertSeries([parseSeries(syntheticSeries())], NOW);
    store.upsertEvents([parseEvent(syntheticEvent())], NOW);
    store.upsertMarkets(
      [
        market({ ticker: 'KXTEST-1', status: 'active' }),
        market({ ticker: 'KXTEST-2', status: 'active' }),
        market({ ticker: 'KXTEST-3', status: 'closed' }),
      ],
      NOW,
    );
    expect(store.catalogStats()).toEqual({ series: 1, events: 1, markets: 3, stale: 0, byStatus: { active: 2, closed: 1 } });
  });

  it('flags only unseen, unsettled markets as stale, and never deletes any', () => {
    store.upsertMarkets(
      [
        market({ ticker: 'KXTEST-OLD', status: 'active' }),
        market({ ticker: 'KXTEST-DONE', status: 'finalized' }),
      ],
      NOW,
    );
    store.upsertMarkets([market({ ticker: 'KXTEST-NEW', status: 'active' })], NOW + 100);
    expect(store.markUnseen(NOW + 100)).toBe(1); // only OLD: DONE is final, NEW was seen
    expect(store.getMarketContext('KXTEST-OLD')!.stale).toBe(true);
    expect(store.getMarketContext('KXTEST-DONE')!.stale).toBe(false);
    expect(store.getMarketContext('KXTEST-NEW')!.stale).toBe(false);
    expect(store.catalogStats()).toMatchObject({ markets: 3, stale: 1 });
    expect(store.markUnseen(NOW + 100)).toBe(0); // already flagged
  });

  it('never replaces a record with an older one, but does with an equal or newer one', () => {
    const at = (price: string) => market({ ticker: 'KXTEST-A', last_price_dollars: price });
    store.upsertMarkets([at('0.7000')], NOW + 50); // an on-demand refresh
    store.upsertMarkets([at('0.1000')], NOW); // a sync page fetched before it
    expect(store.getMarketContext('KXTEST-A')!.market.lastPrice).toBe(7000);
    expect(store.getMarketContext('KXTEST-A')!.syncedAt).toBe(NOW + 50);
    store.upsertMarkets([at('0.8000')], NOW + 50); // the same second
    expect(store.getMarketContext('KXTEST-A')!.market.lastPrice).toBe(8000);
    store.upsertMarkets([at('0.9000')], NOW + 60);
    expect(store.getMarketContext('KXTEST-A')!.market.lastPrice).toBe(9000);
  });

  it('applies the same rule to events and series', () => {
    store.upsertMarkets([market({ ticker: 'KXTEST-A' })], NOW + 10);
    store.upsertEvents([parseEvent(syntheticEvent({ title: 'Newer' }))], NOW + 10);
    store.upsertEvents([parseEvent(syntheticEvent({ title: 'Older' }))], NOW);
    expect(store.getMarketContext('KXTEST-A')!.event?.title).toBe('Newer');
    store.upsertSeries([parseSeries(syntheticSeries({ title: 'Newer series' }))], NOW + 10);
    store.upsertSeries([parseSeries(syntheticSeries({ title: 'Older series' }))], NOW);
    expect(store.getMarketContext('KXTEST-A')!.series?.title).toBe('Newer series');
  });

  it('lists stale tickers in order, skipping any it is told to exclude', () => {
    store.upsertMarkets(['KXTEST-C', 'KXTEST-A', 'KXTEST-B'].map((ticker) => market({ ticker })), NOW);
    store.markUnseen(NOW + 1);
    expect(store.staleTickers(10)).toEqual(['KXTEST-A', 'KXTEST-B', 'KXTEST-C']);
    expect(store.staleTickers(10, ['KXTEST-A'])).toEqual(['KXTEST-B', 'KXTEST-C']);
    expect(store.staleTickers(1, ['KXTEST-A'])).toEqual(['KXTEST-B']);
  });

  it('finds which of many tickers exist, past SQLite parameter chunks', () => {
    store.upsertMarkets(
      Array.from({ length: 700 }, (_, i) => market({ ticker: `KXTEST-${i}` })),
      NOW,
    );
    const ask = Array.from({ length: 1400 }, (_, i) => `KXTEST-${i}`);
    expect(store.existingTickers(ask)).toHaveLength(700);
    expect(store.existingTickers([])).toEqual([]);
  });
});

describe('candles', () => {
  const end = 1_800_000_000;
  const candle = (n: number, o: Record<string, unknown> = {}) => parseCandle(syntheticLiveCandle(end + n * 3600, o), 60);

  it('round-trips candles, including quiet bars with only a previous price', () => {
    const quiet = parseCandle(syntheticLiveCandle(end + 7200, { price: { previous_dollars: '0.1100' }, volume_fp: '0.00' }), 60);
    store.putCandles('KXTEST-A', 60, [candle(0), candle(1), quiet]);
    const got = store.getCandles('KXTEST-A', 60, end, end + 7200);
    expect(got).toEqual([candle(0), candle(1), quiet]);
    expect(got[2]!.price.close).toBeNull();
    expect(got[2]!.price.previous).toBe(1100);
    expect(got[0]!.openTs).toBe(end - 3600); // derived from the end stamp
  });

  it('filters by end stamp and keeps tickers and periods apart', () => {
    store.putCandles('KXTEST-A', 60, [candle(0), candle(1), candle(2)]);
    store.putCandles('KXTEST-B', 60, [candle(0)]);
    store.putCandles('KXTEST-A', 1, [parseCandle(syntheticLiveCandle(end, {}), 1)]);
    expect(store.getCandles('KXTEST-A', 60, end + 3600, end + 3600)).toHaveLength(1);
    expect(store.getCandles('KXTEST-A', 60, end, end + 7200)).toHaveLength(3);
    expect(store.getCandles('KXTEST-B', 60, end, end + 7200)).toHaveLength(1);
    expect(store.getCandles('KXTEST-A', 1, end, end)).toHaveLength(1);
    expect(store.getCandles('KXTEST-A', 60, end + 99999, end + 999999)).toEqual([]);
  });

  it('replaces a bar that is written again (the last bar of a live market changes)', () => {
    store.putCandles('KXTEST-A', 60, [candle(0, { volume_fp: '1.00' })]);
    store.putCandles('KXTEST-A', 60, [candle(0, { volume_fp: '9.00' })]);
    const got = store.getCandles('KXTEST-A', 60, end, end);
    expect(got).toHaveLength(1);
    expect(got[0]!.volume).toBe(900);
  });

  it('records and merges coverage in the same call', () => {
    store.putCandles('KXTEST-A', 60, [candle(0)], { lo: 100, hi: 200 });
    store.putCandles('KXTEST-A', 60, [candle(1)], { lo: 201, hi: 300 }); // touches: joins
    store.putCandles('KXTEST-A', 60, [], { lo: 500, hi: 600 }); // a quiet stretch with no bars is still covered
    expect(store.getCoverage('KXTEST-A', 60)).toEqual([
      { lo: 100, hi: 300 },
      { lo: 500, hi: 600 },
    ]);
    expect(store.getCoverage('KXTEST-A', 1)).toEqual([]);
    expect(store.getCoverage('KXTEST-B', 60)).toEqual([]);
  });

  it("keeps each period's coverage apart: recording one leaves the market's other periods alone", () => {
    store.putCandles('KXTEST-A', 1, [], { lo: 100, hi: 200 });
    store.putCandles('KXTEST-A', 60, [], { lo: 500, hi: 600 });
    expect(store.getCoverage('KXTEST-A', 1)).toEqual([{ lo: 100, hi: 200 }]);
    expect(store.getCoverage('KXTEST-A', 60)).toEqual([{ lo: 500, hi: 600 }]);
  });

  it('records no coverage if the write fails', () => {
    const wrongPeriod = parseCandle(syntheticLiveCandle(end, {}), 1);
    expect(() => store.putCandles('KXTEST-A', 60, [candle(0), wrongPeriod], { lo: 1, hi: 2 })).toThrow(/period/);
    expect(store.getCoverage('KXTEST-A', 60)).toEqual([]);
    expect(store.getCandles('KXTEST-A', 60, 0, 9e12)).toEqual([]); // the good candle rolled back too
  });
});

describe('transaction', () => {
  function withDb(fn: (db: DatabaseSync) => void): void {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE t (x INTEGER) STRICT');
      fn(db);
    } finally {
      db.close();
    }
  }
  const count = (db: DatabaseSync): number => (db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n;

  it('rolls back a failure while the transaction is still open, and passes on its error', () => {
    withDb((db) => {
      expect(() =>
        transaction(db, () => {
          db.exec('INSERT INTO t VALUES (1)');
          throw new Error('the write failed');
        }),
      ).toThrow('the write failed');
      expect(db.isTransaction).toBe(false);
      expect(count(db)).toBe(0);
    });
  });

  it('rolls back when the COMMIT itself fails, and passes on its error', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON');
      db.exec('CREATE TABLE p (id INTEGER PRIMARY KEY) STRICT');
      db.exec('CREATE TABLE c (pid INTEGER REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED) STRICT');
      // A deferred foreign key is checked at COMMIT, so the COMMIT fails and leaves the transaction open.
      expect(() => transaction(db, () => db.exec('INSERT INTO c VALUES (1)'))).toThrow(/FOREIGN KEY/);
      expect(db.isTransaction).toBe(false);
      expect((db.prepare('SELECT COUNT(*) AS n FROM c').get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }
  });

  it('passes on the error that failed it when SQLite has already rolled back, not a rollback error', () => {
    withDb((db) => {
      expect(() =>
        transaction(db, () => {
          db.exec('INSERT INTO t VALUES (1)');
          db.exec('ROLLBACK'); // as SQLite does by itself after a full disk or an I/O error
          throw new Error('disk is full');
        }),
      ).toThrow('disk is full');
      expect(db.isTransaction).toBe(false);
      expect(count(db)).toBe(0);
    });
  });
});
