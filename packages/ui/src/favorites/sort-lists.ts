/**
 * Sorting the favorites list and the series panel (Kenning's decision 63, point 5). Pure: each sort returns a new array, never touches its input,
 * and every tie falls back to the input order.
 */
import type { FavoritesOnly, FavoritesSort, SeriesEventRow, SeriesPanelSort, WorkspaceFavorite, WorkspaceFavoritePerp, WorkspaceFavoriteSeries } from '@improvedbroccoli/protocol';

/** Contracts held in an event, per side, in whole contracts (0.01 units / 100), each ≥ 0. */
export interface Held {
  yes: number;
  no: number;
}

/** "YES 3", "NO 2", "YES 2 · NO 2" (never netted); '' when none or undefined. */
export function heldWords(h: Held | undefined): string {
  if (!h) return '';
  const y = h.yes > 0;
  const n = h.no > 0;
  if (y && n) return `YES ${h.yes} · NO ${h.no}`;
  if (y) return `YES ${h.yes}`;
  if (n) return `NO ${h.no}`;
  return '';
}

const total = (h: Held | undefined): number => (h ? h.yes + h.no : 0);

/** Sorts a copy by `cmp`, ties kept in the input order. */
function stableSort<T>(items: readonly T[], cmp: (a: T, b: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => cmp(a.item, b.item) || a.index - b.index)
    .map((x) => x.item);
}

/** Soonest first; a null close after every number; two nulls tie. */
function byClose(a: number | null | undefined, b: number | null | undefined): number {
  const x = a ?? null;
  const y = b ?? null;
  if (x === null) return y === null ? 0 : 1;
  if (y === null) return -1;
  return x - y;
}

/** Case-insensitive, with numbers read as numbers ("Nov 3" before "Nov 25"; review, 2026-11-25). */
const NAMES = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const byName = (nameA: string, tickerA: string, nameB: string, tickerB: string): number =>
  NAMES.compare(nameA || tickerA, nameB || tickerB) || tickerA.localeCompare(tickerB);

export function sortFavorites(
  favs: readonly WorkspaceFavorite[],
  by: FavoritesSort,
  closes: ReadonlyMap<string, number | null>,
  held: ReadonlyMap<string, Held>,
): WorkspaceFavorite[] {
  const close = (f: WorkspaceFavorite) => closes.get(f.eventTicker);
  const closesCmp = (a: WorkspaceFavorite, b: WorkspaceFavorite) => byClose(close(a), close(b));
  switch (by) {
    case 'name':
      return stableSort(favs, (a, b) => byName(a.title, a.eventTicker, b.title, b.eventTicker));
    case 'closes':
      return stableSort(favs, closesCmp);
    case 'held':
      return stableSort(favs, (a, b) => total(held.get(b.eventTicker)) - total(held.get(a.eventTicker)) || closesCmp(a, b));
    default:
      return [...favs];
  }
}

export function sortFavoriteSeries(series: readonly WorkspaceFavoriteSeries[], by: FavoritesSort): WorkspaceFavoriteSeries[] {
  if (by === 'name') return stableSort(series, (a, b) => byName(a.title, a.seriesTicker, b.title, b.seriesTicker));
  return [...series];
}

/** The starred perps (the owner, 2026-12-03): by ticker for Name, since a perp's title leads with its contract size ("0.0001 BTC") and its
 *  ticker with the underlying; as added for every other choice (a perp has no close, and its held size isn't in contracts of an event). */
export function sortFavoritePerps(perps: readonly WorkspaceFavoritePerp[], by: FavoritesSort): WorkspaceFavoritePerp[] {
  if (by === 'name') return stableSort(perps, (a, b) => byName('', a.ticker, '', b.ticker));
  return [...perps];
}

/** The choice after a click on a group's Show chip: hiding the shown group of two leaves the other only; showing the hidden one shows both; the last group shown can't be hidden (the choice unchanged). */
export function toggleShown(only: FavoritesOnly | null, group: FavoritesOnly): FavoritesOnly | null {
  if (only === null) return group === 'events' ? 'series' : 'events';
  return only === group ? only : null;
}

export function sortSeriesRows(rows: readonly SeriesEventRow[], by: SeriesPanelSort, held: ReadonlyMap<string, Held>): SeriesEventRow[] {
  const closesCmp = (a: SeriesEventRow, b: SeriesEventRow) => byClose(a.closeTs, b.closeTs);
  switch (by) {
    case 'name':
      return stableSort(rows, (a, b) => byName(a.title, a.eventTicker, b.title, b.eventTicker));
    case 'closes':
      return stableSort(rows, closesCmp);
    case 'held':
      return stableSort(rows, (a, b) => total(held.get(b.eventTicker)) - total(held.get(a.eventTicker)) || closesCmp(a, b));
    default:
      return [...rows];
  }
}
