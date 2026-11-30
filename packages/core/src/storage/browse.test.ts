/** The markets browser's queries: filters, sorts, paging, categories, rows by ticker, and the indexes behind them. */
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { event, market, series } from '../kalshi/fixtures';
import { browseStatement, MAX_BROWSE_LIMIT, type BrowseQuery } from './catalog-store';
import { MarketDataStore } from './store';

const tmp = useTempDir('improvedbroccoli-browse-');
let store: MarketDataStore;
beforeEach(async () => {
  store = await MarketDataStore.open(tmp.dir, 'production');
});
afterEach(async () => {
  store.close();
});

const NOW = 1_800_000_000;
const iso = (sec: number): string => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
const HOUR = 3600;
const DAY = 86_400;

/** Markets of two events (categories Politics and Sports) with different statuses, volumes and closing times. */
function seed(): void {
  store.upsertSeries([series({ ticker: 'KXPOL', category: 'Politics' }), series({ ticker: 'KXSPT', category: 'Sports' }), series({ ticker: 'KXNOEV', category: 'Misc' })], NOW);
  store.upsertEvents(
    [
      event({ event_ticker: 'KXPOL-E1', series_ticker: 'KXPOL', title: 'Senate control', category: 'Politics' }),
      event({ event_ticker: 'KXSPT-E1', series_ticker: 'KXSPT', title: 'Cup final', category: '' }), // the series' category applies
    ],
    NOW,
  );
  const m = (over: Record<string, unknown>) => market({ market_type: 'binary', ...over });
  store.upsertMarkets(
    [
      m({ ticker: 'KXPOL-E1-A', event_ticker: 'KXPOL-E1', title: 'Will the Reds win the Senate?', yes_sub_title: 'Reds', status: 'active', volume_24h_fp: '500.00', close_time: iso(NOW + 30 * 60) }),
      m({ ticker: 'KXPOL-E1-B', event_ticker: 'KXPOL-E1', title: 'Will the Blues win the Senate?', yes_sub_title: 'Blues', status: 'active', volume_24h_fp: '900.00', close_time: iso(NOW + 5 * HOUR) }),
      m({ ticker: 'KXPOL-E1-C', event_ticker: 'KXPOL-E1', title: 'Will turnout beat 50%?', yes_sub_title: 'Yes', status: 'active', volume_24h_fp: '10.00', close_time: iso(NOW + 3 * DAY) }),
      m({ ticker: 'KXPOL-E1-D', event_ticker: 'KXPOL-E1', title: 'Old question', yes_sub_title: 'Yes', status: 'finalized', volume_24h_fp: '1.00', close_time: iso(NOW - 2 * DAY) }),
      m({ ticker: 'KXSPT-E1-A', event_ticker: 'KXSPT-E1', title: 'Who wins the cup?', yes_sub_title: 'Home', status: 'active', volume_24h_fp: '700.00', close_time: iso(NOW + 20 * DAY) }),
      m({ ticker: 'KXSPT-E1-B', event_ticker: 'KXSPT-E1', title: 'Closed, awaiting result', yes_sub_title: 'Away', status: 'closed', volume_24h_fp: '5.00', close_time: iso(NOW - HOUR) }),
      m({ ticker: 'KXSPT-E1-C', event_ticker: 'KXSPT-E1', title: 'Determined', yes_sub_title: 'Draw', status: 'determined', volume_24h_fp: '2.00', close_time: iso(NOW - 3 * HOUR) }),
      m({ ticker: 'KXNOEV-X-A', event_ticker: 'KXNOEV-X', title: 'A market whose event was never synced', yes_sub_title: 'Yes', status: 'active', volume_24h_fp: '300.00', close_time: iso(NOW + 9 * DAY) }),
    ],
    NOW,
  );
}

const query = (over: Partial<BrowseQuery> = {}): BrowseQuery => ({ text: '', category: null, status: 'open', closing: 'any', sort: 'volume', offset: 0, limit: 50, ...over });
const tickers = (q: Partial<BrowseQuery>): string[] => store.browseMarkets(query(q), NOW).rows.map((r) => r.ticker);

describe('browsing the catalog', () => {
  it('shows the open markets, the busiest first, by default', () => {
    seed();
    expect(tickers({})).toEqual(['KXPOL-E1-B', 'KXSPT-E1-A', 'KXPOL-E1-A', 'KXNOEV-X-A', 'KXPOL-E1-C']);
  });

  it('filters by status: open, closed (closed and determined), settled, or all', () => {
    seed();
    expect(tickers({ status: 'closed' }).sort()).toEqual(['KXSPT-E1-B', 'KXSPT-E1-C']);
    expect(tickers({ status: 'settled' })).toEqual(['KXPOL-E1-D']);
    expect(tickers({ status: 'all' })).toHaveLength(8);
  });

  it('filters by category: an event\'s, or its series\' when the event has none, and a market without an event has none', () => {
    seed();
    expect(tickers({ category: 'Politics' }).sort()).toEqual(['KXPOL-E1-A', 'KXPOL-E1-B', 'KXPOL-E1-C']);
    expect(tickers({ category: 'Sports' })).toEqual(['KXSPT-E1-A']); // from the series
    expect(tickers({ category: 'Misc' })).toEqual([]); // its event was never synced: no category
    expect(tickers({ category: 'Nothing' })).toEqual([]);
    expect(store.catalogCategories()).toEqual(['Politics', 'Sports']);
  });

  it('filters by closing time: within the hour, the day, the week; never a market that has closed', () => {
    seed();
    expect(tickers({ closing: 'hour' })).toEqual(['KXPOL-E1-A']);
    expect(tickers({ closing: 'day' })).toEqual(['KXPOL-E1-B', 'KXPOL-E1-A']);
    expect(tickers({ closing: 'week' }).sort()).toEqual(['KXPOL-E1-A', 'KXPOL-E1-B', 'KXPOL-E1-C']);
    expect(tickers({ closing: 'day', status: 'all' })).not.toContain('KXSPT-E1-B'); // closed an hour ago
  });

  it('"open" is the active markets only (a paused one is not), and the day and week windows end where they say', () => {
    seed();
    store.upsertMarkets(
      [
        market({ ticker: 'KXPOL-E1-P', event_ticker: 'KXPOL-E1', status: 'inactive', close_time: iso(NOW + 2 * HOUR), volume_24h_fp: '5000.00' }),
        market({ ticker: 'KXPOL-E1-L', event_ticker: 'KXPOL-E1', status: 'active', close_time: iso(NOW + 30 * HOUR), volume_24h_fp: '1.00' }),
        market({ ticker: 'KXPOL-E1-W', event_ticker: 'KXPOL-E1', status: 'active', close_time: iso(NOW + 8 * DAY), volume_24h_fp: '1.00' }),
      ],
      NOW,
    );
    expect(tickers({ status: 'open' })).not.toContain('KXPOL-E1-P');
    expect(tickers({ status: 'all' })).toContain('KXPOL-E1-P');
    expect(tickers({ closing: 'day' })).not.toContain('KXPOL-E1-L'); // 30 hours is not within a day
    expect(tickers({ closing: 'week' })).toContain('KXPOL-E1-L');
    expect(tickers({ closing: 'week' })).not.toContain('KXPOL-E1-W');
  });

  it('sorts by the soonest to close, the ones with no closing time last', () => {
    seed();
    store.upsertMarkets([market({ ticker: 'KXPOL-E1-Z', event_ticker: 'KXPOL-E1', status: 'active', close_time: '', volume_24h_fp: '1000.00' })], NOW);
    const got = tickers({ sort: 'closing' });
    expect(got.slice(0, 5)).toEqual(['KXPOL-E1-A', 'KXPOL-E1-B', 'KXPOL-E1-C', 'KXNOEV-X-A', 'KXSPT-E1-A']);
    expect(got.at(-1)).toBe('KXPOL-E1-Z');
  });

  it('matches every word in the ticker, title, "yes" subtitle or the event\'s title, in any case', () => {
    seed();
    expect(tickers({ text: 'senate' }).sort()).toEqual(['KXPOL-E1-A', 'KXPOL-E1-B', 'KXPOL-E1-C']); // two by title, one by its event's title
    expect(tickers({ text: 'SENATE reds' })).toEqual(['KXPOL-E1-A']);
    expect(tickers({ text: 'kxspt cup' })).toEqual(['KXSPT-E1-A']);
    expect(tickers({ text: 'blues' })).toEqual(['KXPOL-E1-B']); // the subtitle
    expect(tickers({ text: 'nothing like this' })).toEqual([]);
  });

  it('treats % and _ in the text as characters, not wildcards', () => {
    seed();
    expect(tickers({ text: '%' })).toEqual(['KXPOL-E1-C']); // "Will turnout beat 50%?" is the only title with one
    expect(tickers({ text: '_' })).toEqual([]);
  });

  it('hides a market the last full sync did not see', () => {
    seed();
    store.markUnseen(NOW + 10); // everything was written at NOW: all flagged stale, except a settled market (its record is final)
    expect(tickers({ status: 'all' })).toEqual(['KXPOL-E1-D']);
    expect(tickers({ status: 'open' })).toEqual([]);
    expect(store.catalogCategories()).toEqual(['Politics']); // only the settled market's event is left
  });

  it('pages: a page, whether another follows, and the next page; a limit above the maximum is cut', () => {
    seed();
    const first = store.browseMarkets(query({ limit: 2 }), NOW);
    expect(first.rows.map((r) => r.ticker)).toEqual(['KXPOL-E1-B', 'KXSPT-E1-A']);
    expect(first.hasMore).toBe(true);
    const second = store.browseMarkets(query({ limit: 2, offset: 2 }), NOW);
    expect(second.rows.map((r) => r.ticker)).toEqual(['KXPOL-E1-A', 'KXNOEV-X-A']);
    expect(second.hasMore).toBe(true);
    const last = store.browseMarkets(query({ limit: 2, offset: 4 }), NOW);
    expect(last.rows.map((r) => r.ticker)).toEqual(['KXPOL-E1-C']);
    expect(last.hasMore).toBe(false);
    expect(store.browseMarkets(query({ limit: 100_000 }), NOW).rows.length).toBeLessThanOrEqual(MAX_BROWSE_LIMIT);
    expect(store.browseMarkets(query({ limit: 0 }), NOW).rows).toHaveLength(1); // at least one
    expect(store.browseMarkets(query({ offset: Number.MAX_VALUE }), NOW)).toEqual({ rows: [], hasMore: false }); // a huge offset is capped, not an error
  });

  it('gives each row what a table shows: the catalog\'s prices, volume, closing time and category', () => {
    seed();
    const row = store.browseMarkets(query({ text: 'reds' }), NOW).rows[0]!;
    expect(row).toMatchObject({
      ticker: 'KXPOL-E1-A',
      eventTicker: 'KXPOL-E1',
      title: 'Will the Reds win the Senate?',
      yesSubTitle: 'Reds',
      category: 'Politics',
      status: 'active',
      lastPrice: 4400,
      yesBid: 4200,
      yesAsk: 4500,
      volume24h: 50_000,
      closeTs: NOW + 30 * 60,
    });
  });
});

describe('rows by ticker', () => {
  it('returns the rows asked for, in the order asked, and leaves out what the catalog does not hold', () => {
    seed();
    expect(store.marketRows(['KXSPT-E1-A', 'KXNOPE-1', 'KXPOL-E1-A']).map((r) => r.ticker)).toEqual(['KXSPT-E1-A', 'KXPOL-E1-A']);
    expect(store.marketRows([])).toEqual([]);
  });

  it('keeps a stale market (it is on somebody\'s list), and gives at most the maximum', () => {
    seed();
    store.markUnseen(NOW + 10);
    expect(store.marketRows(['KXPOL-E1-A'])).toHaveLength(1);
    expect(store.marketRows(Array.from({ length: 500 }, () => 'KXPOL-E1-A')).length).toBeLessThanOrEqual(MAX_BROWSE_LIMIT);
  });
});

describe('the indexes behind it (migration 5)', () => {
  it('exist, and the real browse queries narrow by status (and closing window) through them instead of reading the whole table', async () => {
    store.close();
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path.join(tmp.dir, 'marketdata.db'), { readOnly: true });
    const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name);
    expect(names).toContain('markets_status_volume');
    expect(names).toContain('markets_status_close');
    const planOf = (over: Partial<BrowseQuery>): string => {
      const { sql, params } = browseStatement(query(over), NOW);
      return (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail).join(' | ');
    };
    for (const over of [{ status: 'open' }, { status: 'open', sort: 'closing' }, { status: 'closed' }, { status: 'settled' }, { status: 'open', closing: 'day' }] as const) {
      expect(planOf(over)).toMatch(/SEARCH m USING INDEX markets_status_(volume|close) \(status=/);
    }
    expect(planOf({ status: 'open', closing: 'day' })).toContain('close_ts>?'); // the window is a range on the index too
    raw.close();
    store = await MarketDataStore.open(tmp.dir, 'production'); // for the afterEach
  });
});
