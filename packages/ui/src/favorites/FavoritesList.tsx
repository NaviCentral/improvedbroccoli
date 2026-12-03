import { IconX } from '@tabler/icons-react';
import { useEffect, useState, type MouseEvent } from 'react';
import { MAX_FAVORITE_PERPS, type FavoriteStatus, type FavoritesOnly, type FavoritesSort, type SeriesRef, type WorkspaceFavorite, type WorkspaceFavoritePerp, type WorkspaceFavoriteSeries } from '@improvedbroccoli/protocol';
import { Button } from '../controls/Button';
import { SortChoice, type SortOption } from '../controls/SortChoice';
import { useTimeZone } from '../settings';
import { whenWords } from '../series/series-panel-model';
import { StatusWord } from '../theme/semantic';
import { FAVORITE_STATUS_WORDS } from './event-status';
import { HeldWords } from './HeldWords';
import { heldWords, sortFavoritePerps, sortFavoriteSeries, sortFavorites, toggleShown, type Held } from './sort-lists';
import styles from './FavoritesList.module.css';

/** The most favorites the workspace keeps (Kenning's decision 58). */
const MOST_FAVORITES = 50;

const SORT_OPTIONS: readonly SortOption<FavoritesSort>[] = [
  { value: 'added', label: 'Added' },
  { value: 'name', label: 'Name' },
  { value: 'closes', label: 'Closes' },
  { value: 'held', label: 'Held' },
];

export interface FavoritesListProps {
  /** The starred perps (the owner, 2026-12-03), newest first. */
  perps: readonly WorkspaceFavoritePerp[];
  /** Opens the perp's tab as a search pick would; `override` true for a Ctrl+click or a middle-click. */
  onOpenPerp: (ticker: string, override: boolean) => void;
  /** These perps out of the favorites (a ✕, or the ticked ones). */
  onRemovePerps: (tickers: readonly string[]) => void;
  /** The starred events, newest first, each with its status (null: not looked at yet). */
  favorites: readonly WorkspaceFavorite[];
  /** Opens the event as a search pick would; `override` true for a Ctrl+click or a middle-click. */
  onOpen: (eventTicker: string, override: boolean) => void;
  /** These events out of the favorites (a ✕, or the ticked ones). */
  onRemove: (eventTickers: readonly string[]) => void;
  /** "Remove all closed" passes ['closed', 'settled']; "Remove all settled" passes ['settled']. */
  onRemoveByStatus: (statuses: readonly FavoriteStatus[]) => void;
  /** The followed series (Kenning's decision 63), newest first; an entry's open count is its `seen` length, null before the first look. */
  series: readonly WorkspaceFavoriteSeries[];
  /** Opens the series' panel. */
  onOpenSeries: (ref: SeriesRef) => void;
  /** These series unfollowed (a ✕, or the ticked ones with "Remove selected"). */
  onRemoveSeries: (seriesTickers: readonly string[]) => void;
  /** The sort choice (Kenning's decision 63, point 5) and its change. */
  sort: FavoritesSort;
  onSort: (sort: FavoritesSort) => void;
  /** The one group shown when the other is hidden (Kenning's decision 63, point 6); null when both are. */
  only: FavoritesOnly | null;
  onOnly: (only: FavoritesOnly | null) => void;
  /** Each favorite's earliest close among its markets still trading (Unix seconds); null or absent when none or not looked at yet. */
  closes: ReadonlyMap<string, number | null>;
  /** Contracts held per event. */
  held: ReadonlyMap<string, Held>;
}

/** "N perps" and "N favorites" (the events), each with its limit noted when it is reached, and "N series" when series are followed. */
function countLine(perps: number, n: number, series: number): string {
  const parts: string[] = [];
  if (perps > 0) {
    const line = `${perps} ${perps === 1 ? 'perp' : 'perps'}`;
    parts.push(perps >= MAX_FAVORITE_PERPS ? `${line} (${MAX_FAVORITE_PERPS} at most)` : line);
  }
  if (n > 0) {
    const line = `${n} ${n === 1 ? 'favorite' : 'favorites'}`;
    parts.push(n >= MOST_FAVORITES ? `${line} (${MOST_FAVORITES} at most)` : line);
  }
  if (series > 0) parts.push(`${series} series`);
  return parts.join(' · ');
}

/** A followed series' open events, as the row says it. */
function openWords(seen: readonly string[] | null): string {
  if (seen === null) return 'looking…';
  return seen.length === 0 ? 'none open' : `${seen.length} open`;
}

const perpKey = (t: string): string => `perp:${t}`;
const eventKey = (t: string): string => `event:${t}`;
const seriesKey = (t: string): string => `series:${t}`;

/**
 * The owner's favorites as a section of the side panel (decision 54; the list was the toolbar star's dropdown, Kenning's decision 58). First
 * the starred perps (the owner, 2026-12-03), each its title over its ticker, a click opening its tab. Then each starred event with its status
 * from the local catalog, its close and its held contracts; a click opens it as a search pick would (Ctrl+click or a middle-click the other
 * way), and the footer removes the ticked ones or the closed or settled ones. Below them sit the followed series (Kenning's decision 63), each
 * opening its panel; the events or the series can be hidden (point 6), the perps always shown. The list is drawn in place, in a narrow
 * column: a row's title is cut short with the whole of it in its tooltip, and the section's body scrolls it.
 */
export function FavoritesList({
  perps,
  onOpenPerp,
  onRemovePerps,
  favorites,
  onOpen,
  onRemove,
  onRemoveByStatus,
  series,
  onOpenSeries,
  onRemoveSeries,
  sort,
  onSort,
  only,
  onOnly,
  closes,
  held,
}: FavoritesListProps) {
  const zone = useTimeZone();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());

  // The choice counts only while both groups have entries: an empty group never leaves the other hidden.
  const both = favorites.length > 0 && series.length > 0;
  const shown = both ? only : null;
  const showEvents = shown !== 'series';
  const showSeries = shown !== 'events';

  // Ticks for perps, events or series no longer in the list, or in a hidden group, are dropped.
  const keys = new Set([
    ...perps.map((p) => perpKey(p.ticker)),
    ...(showEvents ? favorites.map((f) => eventKey(f.eventTicker)) : []),
    ...(showSeries ? series.map((s) => seriesKey(s.seriesTicker)) : []),
  ]);
  const live = [...ticked].filter((k) => keys.has(k));
  const livePerps = perps.map((p) => p.ticker).filter((t) => live.includes(perpKey(t)));
  const liveEvents = favorites.map((f) => f.eventTicker).filter((t) => live.includes(eventKey(t)));
  const liveSeries = series.map((s) => s.seriesTicker).filter((t) => live.includes(seriesKey(t)));
  useEffect(() => {
    if (live.length !== ticked.size) setTicked(new Set(live));
  });

  const sortedPerps = sortFavoritePerps(perps, sort);
  const sortedEvents = sortFavorites(favorites, sort, closes, held);
  const sortedSeries = sortFavoriteSeries(series, sort);
  // Each group is headed whenever another is on show beside it.
  const eventsOn = showEvents && favorites.length > 0;
  const seriesOn = showSeries && series.length > 0;
  const perpsOn = perps.length > 0;
  const now = Math.floor(Date.now() / 1000);

  const hasClosed = showEvents && favorites.some((f) => f.status === 'closed' || f.status === 'settled');
  const hasSettled = showEvents && favorites.some((f) => f.status === 'settled');

  const tick = (key: string, on: boolean): void => {
    const next = new Set(live);
    if (on) next.add(key);
    else next.delete(key);
    setTicked(next);
  };
  /** A middle-click opens the other way (`open` is told so). */
  const onAux = (e: MouseEvent, open: () => void): void => {
    if (e.button !== 1) return;
    e.preventDefault();
    open();
  };
  const noMiddleScroll = (e: MouseEvent): void => {
    if (e.button === 1) e.preventDefault();
  };

  return (
    <div className={styles.root} data-testid="favorites-list">
      {perps.length === 0 && favorites.length === 0 && series.length === 0 ? (
        <div className={styles.empty}>No favorites yet. Star a perp or an event from its tab&apos;s header, or follow a series from its panel.</div>
      ) : (
        <>
          <div className={styles.count}>{countLine(perps.length, favorites.length, series.length)}</div>
          <div className={styles.sort}>
            <SortChoice value={sort} options={SORT_OPTIONS} onChange={onSort} testId="favorites-sort" />
            {both ? (
              <div className={styles.show} role="group" aria-label="Show" data-testid="favorites-show">
                <span className={styles.showLabel} aria-hidden="true">
                  Show:
                </span>
                {/* The last group shown can't be hidden: its chip says so (review, 2026-11-25). */}
                <Button variant="chip" pressed={showSeries} aria-disabled={shown === 'series' || undefined} title={shown === 'series' ? "The last group shown can't be hidden" : undefined} data-testid="favorites-show-series" onClick={() => onOnly(toggleShown(shown, 'series'))}>
                  Series
                </Button>
                <Button variant="chip" pressed={showEvents} aria-disabled={shown === 'events' || undefined} title={shown === 'events' ? "The last group shown can't be hidden" : undefined} data-testid="favorites-show-events" onClick={() => onOnly(toggleShown(shown, 'events'))}>
                  Events
                </Button>
              </div>
            ) : null}
          </div>
          {perpsOn ? (
            <>
              {eventsOn || seriesOn ? <div className={styles.heading}>Perps</div> : null}
              <ul className={styles.list} aria-label="Favorite perps">
                {sortedPerps.map((p) => {
                  const t = p.ticker;
                  return (
                    <li key={t} className={`${styles.row} ${styles.perpRow}`} data-testid={`favorite-perp-row-${t}`}>
                      <input
                        type="checkbox"
                        className={styles.tick}
                        checked={live.includes(perpKey(t))}
                        aria-label={`Select perp ${t}`}
                        data-testid={`favorite-perp-tick-${t}`}
                        onChange={(e) => tick(perpKey(t), e.target.checked)}
                      />
                      <button
                        type="button"
                        className={styles.main}
                        title={p.title === '' ? t : `${p.title} (${t})`}
                        data-testid={`favorite-perp-open-${t}`}
                        onClick={(e) => onOpenPerp(t, e.ctrlKey)}
                        onMouseDown={noMiddleScroll}
                        onAuxClick={(e) => onAux(e, () => onOpenPerp(t, true))}
                      >
                        <span className={styles.title}>{p.title === '' ? t : p.title}</span>
                        {p.title === '' ? null : <span className={styles.ticker}>{t}</span>}
                      </button>
                      <Button
                        variant="icon"
                        small
                        aria-label={`Remove perp ${t} from the favorites`}
                        title="Remove from the favorites"
                        data-testid={`favorite-perp-remove-${t}`}
                        onClick={() => onRemovePerps([t])}
                      >
                        <IconX size={14} aria-hidden="true" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
          {eventsOn ? (
            <>
              {perpsOn || seriesOn ? <div className={styles.heading}>Events</div> : null}
              <ul className={styles.list} aria-label="Favorite events">
                {sortedEvents.map((f) => {
                  const t = f.eventTicker;
                  const name = f.title === '' ? t : f.title;
                  // A close already past isn't shown: the catalog can be up to 15 minutes behind (review, 2026-11-25).
                  const close = closes.get(t) ?? null;
                  const closeTs = close !== null && close >= now ? close : null;
                  const heldText = heldWords(held.get(t));
                  const done = f.status === 'closed' || f.status === 'settled';
                  const facts = f.title !== '' || closeTs !== null || heldText !== '';
                  return (
                    // Two lines (the owner, 2026-11-25): the title and the status; then the ticker, the close and the held contracts. In the
                    // panel's narrow column the second line wraps (the ticker cut short first) instead of keeping columns aligned down the list.
                    <li key={t} className={styles.eventRow} data-testid={`favorite-row-${t}`}>
                      <input
                        type="checkbox"
                        className={`${styles.tick} ${styles.eventTick}`}
                        checked={live.includes(eventKey(t))}
                        aria-label={`Select ${t}`}
                        data-testid={`favorite-tick-${t}`}
                        onChange={(e) => tick(eventKey(t), e.target.checked)}
                      />
                      <button
                        type="button"
                        className={`${styles.main} ${styles.eventOpen}`}
                        title={name}
                        data-testid={`favorite-open-${t}`}
                        onClick={(e) => onOpen(t, e.ctrlKey)}
                        onMouseDown={noMiddleScroll}
                        onAuxClick={(e) => onAux(e, () => onOpen(t, true))}
                      >
                        <span className={styles.title}>{name}</span>
                      </button>
                      <span className={`${styles.status} ${styles.eventStatus} ${done ? styles.dim : ''}`} data-testid={`favorite-status-${t}`}>
                        <StatusWord word={f.status === null ? 'looking…' : FAVORITE_STATUS_WORDS[f.status]} />
                      </span>
                      {facts ? (
                        <span className={styles.facts}>
                          {f.title === '' ? null : (
                            <span className={styles.factTicker} title={t}>
                              {t}
                            </span>
                          )}
                          {closeTs !== null ? (
                            <span className={styles.fact} data-testid={`favorite-closes-${t}`}>
                              closes {whenWords(closeTs, now, zone)}
                            </span>
                          ) : null}
                          {heldText !== '' ? (
                            <span className={styles.fact} data-testid={`favorite-held-${t}`}>
                              <HeldWords held={held.get(t)} />
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                      <Button
                        variant="icon"
                        small
                        className={styles.eventRemove}
                        aria-label={`Remove ${t} from the favorites`}
                        title="Remove from the favorites"
                        data-testid={`favorite-remove-${t}`}
                        onClick={() => onRemove([t])}
                      >
                        <IconX size={14} aria-hidden="true" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
          {seriesOn ? (
            <>
              {perpsOn || eventsOn ? <div className={styles.heading}>Series</div> : null}
              <ul className={styles.list} aria-label="Followed series">
                {sortedSeries.map((s) => {
                  const t = s.seriesTicker;
                  return (
                    <li key={t} className={styles.row} data-testid={`favorite-series-row-${t}`}>
                      <input
                        type="checkbox"
                        className={styles.tick}
                        checked={live.includes(seriesKey(t))}
                        aria-label={`Select series ${t}`}
                        data-testid={`favorite-series-tick-${t}`}
                        onChange={(e) => tick(seriesKey(t), e.target.checked)}
                      />
                      <button
                        type="button"
                        className={styles.main}
                        title={s.title === '' ? t : `${s.title} (${t})`}
                        data-testid={`favorite-series-open-${t}`}
                        onClick={() => onOpenSeries({ seriesTicker: t, title: s.title })}
                      >
                        <span className={styles.title}>{s.title === '' ? t : s.title}</span>
                        {s.title === '' ? null : <span className={styles.ticker}>{t}</span>}
                      </button>
                      <span
                        className={`${styles.status} ${s.seen !== null && s.seen.length === 0 ? styles.dim : ''}`}
                        data-testid={`favorite-series-count-${t}`}
                      >
                        {openWords(s.seen)}
                      </span>
                      <Button
                        variant="icon"
                        small
                        aria-label={`Unfollow series ${t}`}
                        title="Unfollow the series"
                        data-testid={`favorite-series-remove-${t}`}
                        onClick={() => onRemoveSeries([t])}
                      >
                        <IconX size={14} aria-hidden="true" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
          <div className={styles.footer}>
            <Button
              small
              disabled={live.length === 0}
              data-testid="favorites-remove-selected"
              onClick={() => {
                if (livePerps.length > 0) onRemovePerps(livePerps);
                if (liveEvents.length > 0) onRemove(liveEvents);
                if (liveSeries.length > 0) onRemoveSeries(liveSeries);
                setTicked(new Set());
              }}
            >
              {live.length > 0 ? `Remove selected (${live.length})` : 'Remove selected'}
            </Button>
            <Button small disabled={!hasClosed} data-testid="favorites-remove-closed" onClick={() => onRemoveByStatus(['closed', 'settled'])}>
              Remove all closed
            </Button>
            <Button small disabled={!hasSettled} data-testid="favorites-remove-settled" onClick={() => onRemoveByStatus(['settled'])}>
              Remove all settled
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
