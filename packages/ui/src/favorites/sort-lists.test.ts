import { describe, expect, it } from 'vitest';
import type { SeriesEventRow, WorkspaceFavorite, WorkspaceFavoritePerp, WorkspaceFavoriteSeries } from '@improvedbroccoli/protocol';
import { heldByEvent } from './held-by-event';
import { heldWords, sortFavoritePerps, sortFavoriteSeries, sortFavorites, sortSeriesRows, toggleShown, type Held } from './sort-lists';

const fav = (eventTicker: string, title = ''): WorkspaceFavorite => ({ eventTicker, title, status: null });
const tickers = (l: readonly { eventTicker: string }[]) => l.map((x) => x.eventTicker);

describe('sorting the favorites', () => {
  const favs = [fav('E-C', 'cherry'), fav('E-A', 'Banana'), fav('E-B', ''), fav('E-D', 'apple')];
  const closes = new Map<string, number | null>([['E-C', 300], ['E-A', 100], ['E-B', null]]);
  const held = new Map<string, Held>([['E-C', { yes: 1, no: 0 }], ['E-A', { yes: 1, no: 0 }], ['E-B', { yes: 0, no: 4 }]]);

  it('as added keeps the order, in a new array', () => {
    const out = sortFavorites(favs, 'added', closes, held);
    expect(tickers(out)).toEqual(['E-C', 'E-A', 'E-B', 'E-D']);
    expect(out).not.toBe(favs);
  });
  it('by name ignores case and falls back to the ticker', () => {
    expect(tickers(sortFavorites(favs, 'name', closes, held))).toEqual(['E-D', 'E-A', 'E-C', 'E-B']);
  });
  it('by close puts the soonest first, and closed or unseen ones last in the input order', () => {
    expect(tickers(sortFavorites(favs, 'closes', closes, held))).toEqual(['E-A', 'E-C', 'E-B', 'E-D']);
  });
  it('by held puts the most first, ties by close, and not-held last', () => {
    expect(tickers(sortFavorites(favs, 'held', closes, held))).toEqual(['E-B', 'E-A', 'E-C', 'E-D']);
  });
  it('sorts followed series by name only', () => {
    const series: WorkspaceFavoriteSeries[] = [
      { seriesTicker: 'KXB', title: 'Zed', seen: null },
      { seriesTicker: 'KXA', title: '', seen: null },
    ];
    expect(sortFavoriteSeries(series, 'name').map((s) => s.seriesTicker)).toEqual(['KXA', 'KXB']);
    expect(sortFavoriteSeries(series, 'closes').map((s) => s.seriesTicker)).toEqual(['KXB', 'KXA']);
  });

  it('sorts starred perps by ticker for Name, not by their title, and as added otherwise', () => {
    const perps: WorkspaceFavoritePerp[] = [
      { ticker: 'KXETHPERP', title: '0.001 ETH' },
      { ticker: 'KXBTCPERP', title: '0.0001 BTC' },
      { ticker: 'KXADAPERP', title: '100 ADA' },
    ];
    expect(sortFavoritePerps(perps, 'name').map((p) => p.ticker)).toEqual(['KXADAPERP', 'KXBTCPERP', 'KXETHPERP']);
    for (const by of ['added', 'closes', 'held'] as const) expect(sortFavoritePerps(perps, by)).toEqual(perps);
    expect(sortFavoritePerps(perps, 'added')).not.toBe(perps);
  });
});

describe('sorting the series panel', () => {
  const row = (eventTicker: string, title: string, closeTs: number | null): SeriesEventRow => ({
    eventTicker, title, subTitle: '', status: 'open', openTs: null, closeTs, markets: 1, busiestTicker: null,
  });
  const rows = [row('S-1', 'Mango', 300), row('S-2', 'apricot', null), row('S-3', 'Lime', 100)];
  const held = new Map<string, Held>([['S-1', { yes: 2, no: 0 }], ['S-2', { yes: 0, no: 5 }]]);

  it('by name, close and held', () => {
    expect(tickers(sortSeriesRows(rows, 'kalshi', held))).toEqual(['S-1', 'S-2', 'S-3']);
    expect(tickers(sortSeriesRows(rows, 'name', held))).toEqual(['S-2', 'S-3', 'S-1']);
    expect(tickers(sortSeriesRows(rows, 'closes', held))).toEqual(['S-3', 'S-1', 'S-2']);
    expect(tickers(sortSeriesRows(rows, 'held', held))).toEqual(['S-2', 'S-1', 'S-3']);
  });
});

describe('heldWords', () => {
  it('prints each side and never nets them', () => {
    expect(heldWords({ yes: 3, no: 0 })).toBe('YES 3');
    expect(heldWords({ yes: 0, no: 2.5 })).toBe('NO 2.5');
    expect(heldWords({ yes: 2, no: 2 })).toBe('YES 2 · NO 2');
    expect(heldWords({ yes: 0, no: 0 })).toBe('');
    expect(heldWords(undefined)).toBe('');
  });
});

describe('heldByEvent', () => {
  it('adds up the markets of an event per side and leaves out a market whose event is unknown', () => {
    const positions = [
      { ticker: 'M-1', position: 300, marketExposure: null },
      { ticker: 'M-2', position: -200, marketExposure: null },
      { ticker: 'M-3', position: 100, marketExposure: null },
    ];
    const out = heldByEvent(positions, new Map([['M-1', 'E-1'], ['M-2', 'E-1']]));
    expect([...out.entries()]).toEqual([['E-1', { yes: 3, no: 2 }]]);
    expect(heldByEvent(null, new Map()).size).toBe(0);
  });

  it('adds hundredths as integers, so 10 and 20 hundredths make 0.3', () => {
    const positions = [
      { ticker: 'M-1', position: 10, marketExposure: null },
      { ticker: 'M-2', position: 20, marketExposure: null },
      { ticker: 'M-3', position: -10, marketExposure: null },
      { ticker: 'M-4', position: -20, marketExposure: null },
    ];
    const out = heldByEvent(positions, new Map([['M-1', 'E-1'], ['M-2', 'E-1'], ['M-3', 'E-1'], ['M-4', 'E-1']]));
    expect(out.get('E-1')).toEqual({ yes: 0.3, no: 0.3 });
  });
});

describe('toggleShown', () => {
  it('hides the clicked group of two, shows a hidden one, and never hides the last shown', () => {
    expect(toggleShown(null, 'events')).toBe('series');
    expect(toggleShown(null, 'series')).toBe('events');
    expect(toggleShown('series', 'events')).toBeNull();
    expect(toggleShown('events', 'series')).toBeNull();
    expect(toggleShown('series', 'series')).toBe('series');
    expect(toggleShown('events', 'events')).toBe('events');
  });
});
