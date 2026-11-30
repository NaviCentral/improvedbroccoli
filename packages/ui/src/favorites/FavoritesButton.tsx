import { IconStar, IconX } from '@tabler/icons-react';
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { FavoriteStatus, FavoritesOnly, FavoritesSort, SeriesRef, WorkspaceFavorite, WorkspaceFavoriteSeries } from '@improvedbroccoli/protocol';
import { Button } from '../controls/Button';
import { SortChoice, type SortOption } from '../controls/SortChoice';
import { useTimeZone } from '../settings';
import { whenWords } from '../series/series-panel-model';
import { StatusWord } from '../theme/semantic';
import { FAVORITE_STATUS_WORDS } from './event-status';
import { HeldWords } from './HeldWords';
import { heldWords, sortFavoriteSeries, sortFavorites, toggleShown, type Held } from './sort-lists';
import styles from './FavoritesButton.module.css';

/** The most favorites the workspace keeps (Kenning's decision 58). */
const MOST_FAVORITES = 50;

const SORT_OPTIONS: readonly SortOption<FavoritesSort>[] = [
  { value: 'added', label: 'Added' },
  { value: 'name', label: 'Name' },
  { value: 'closes', label: 'Closes' },
  { value: 'held', label: 'Held' },
];

export interface FavoritesButtonProps {
  /** The starred events, newest first, each with its status (null: not looked at yet). */
  favorites: readonly WorkspaceFavorite[];
  /** How many favorites changed status since the list was last opened: a mark on the button when above 0. */
  unseen: number;
  /** The list was opened: the caller clears the mark. */
  onSeen: () => void;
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

/** "N favorites" with the limit noted when it is reached, and "· N series" when series are followed. */
function countLine(n: number, series: number): string {
  const parts: string[] = [];
  if (n > 0) {
    const line = `${n} ${n === 1 ? 'favorite' : 'favorites'}`;
    parts.push(n >= MOST_FAVORITES ? `${line} (${MOST_FAVORITES} at most)` : line);
  }
  if (series > 0) parts.push(`${series} series`);
  return parts.join(' \u00b7 ');
}

/** A followed series' open events, as the row says it. */
function openWords(seen: readonly string[] | null): string {
  if (seen === null) return 'looking\u2026';
  return seen.length === 0 ? 'none open' : `${seen.length} open`;
}

const eventKey = (t: string): string => `event:${t}`;
const seriesKey = (t: string): string => `series:${t}`;

/**
 * The star in the toolbar (Kenning's decision 58) and the list of the owner's favorites behind it: each event with its status from the local catalog,
 * a click opens it as a search pick would, and the footer removes the ticked ones or the closed or settled ones. A mark on the star says
 * some favorite changed status since the list was last opened. Below them sit the followed series (Kenning's decision 63), each opening its panel; either group can be hidden (point 6).
 */
export function FavoritesButton({
  favorites,
  unseen,
  onSeen,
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
}: FavoritesButtonProps) {
  const zone = useTimeZone();
  const [open, setOpen] = useState(false);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const star = useRef<HTMLButtonElement>(null);
  const seen = useRef(onSeen);
  seen.current = onSeen;

  // While the list is open, what changes is seen; a click outside closes it.
  useEffect(() => {
    if (open) seen.current();
    else setTicked((prev) => (prev.size === 0 ? prev : new Set()));
  }, [open, unseen]);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e: globalThis.MouseEvent): void => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  // The choice counts only while both groups have entries: an empty group never leaves the other hidden.
  const both = favorites.length > 0 && series.length > 0;
  const shown = both ? only : null;
  const showEvents = shown !== 'series';
  const showSeries = shown !== 'events';

  // Ticks for events or series no longer in the list, or in a hidden group, are dropped.
  const keys = new Set([
    ...(showEvents ? favorites.map((f) => eventKey(f.eventTicker)) : []),
    ...(showSeries ? series.map((s) => seriesKey(s.seriesTicker)) : []),
  ]);
  const live = [...ticked].filter((k) => keys.has(k));
  const liveEvents = favorites.map((f) => f.eventTicker).filter((t) => live.includes(eventKey(t)));
  const liveSeries = series.map((s) => s.seriesTicker).filter((t) => live.includes(seriesKey(t)));
  useEffect(() => {
    if (live.length !== ticked.size) setTicked(new Set(live));
  });

  const sortedEvents = sortFavorites(favorites, sort, closes, held);
  const sortedSeries = sortFavoriteSeries(series, sort);
  const now = Math.floor(Date.now() / 1000);

  const hasClosed = showEvents && favorites.some((f) => f.status === 'closed' || f.status === 'settled');
  const hasSettled = showEvents && favorites.some((f) => f.status === 'settled');

  const pick = (eventTicker: string, override: boolean): void => {
    setOpen(false);
    star.current?.focus();
    onOpen(eventTicker, override);
  };
  const pickSeries = (ref: SeriesRef): void => {
    setOpen(false);
    star.current?.focus();
    onOpenSeries(ref);
  };
  const tick = (key: string, on: boolean): void => {
    const next = new Set(live);
    if (on) next.add(key);
    else next.delete(key);
    setTicked(next);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !open) return;
    e.stopPropagation();
    setOpen(false);
    star.current?.focus();
  };
  const onAux = (e: MouseEvent, eventTicker: string): void => {
    if (e.button !== 1) return;
    e.preventDefault();
    pick(eventTicker, true);
  };

  return (
    <div className={styles.root} ref={root} onKeyDown={onKeyDown}>
      <Button
        ref={star}
        variant="icon"
        className={styles.star}
        aria-label={unseen > 0 ? `Favorites, ${unseen} changed` : 'Favorites'}
        title="Favorites"
        aria-expanded={open}
        aria-haspopup="true"
        data-testid="favorites-button"
        onClick={() => setOpen(!open)}
      >
        <IconStar size={16} aria-hidden="true" />
        {unseen > 0 ? (
          <span className={styles.mark} data-testid="favorites-mark" aria-hidden="true" />
        ) : null}
      </Button>
      {open ? (
        <div className={styles.panel} role="region" aria-label="Favorites" data-testid="favorites-panel">
          {favorites.length === 0 && series.length === 0 ? (
            <div className={styles.empty}>No favorites yet. Star an event from its tab&apos;s header, or follow a series from its panel.</div>
          ) : (
            <>
              <div className={styles.count}>{countLine(favorites.length, series.length)}</div>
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
              {showEvents && favorites.length > 0 ? (
                <>
                  {both && showSeries ? <div className={styles.heading}>Events</div> : null}
                  <ul className={`${styles.list} ${styles.eventList}`}>
                    {sortedEvents.map((f) => {
                      const t = f.eventTicker;
                      // A close already past isn't shown: the catalog can be up to 15 minutes behind (review, 2026-11-25).
                      const close = closes.get(t) ?? null;
                      const closeTs = close !== null && close >= now ? close : null;
                      const heldText = heldWords(held.get(t));
                      const done = f.status === 'closed' || f.status === 'settled';
                      return (
                        // Two lines (the owner, 2026-11-25): the title and the status; then the ticker, the close and the held contracts, each in
                        // its own column, aligned down the list (the list is one grid; each row a subgrid).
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
                            data-testid={`favorite-open-${t}`}
                            onClick={(e) => pick(t, e.ctrlKey)}
                            onMouseDown={(e) => {
                              if (e.button === 1) e.preventDefault();
                            }}
                            onAuxClick={(e) => onAux(e, t)}
                          >
                            <span className={styles.title}>{f.title === '' ? t : f.title}</span>
                          </button>
                          <span className={`${styles.status} ${styles.eventStatus} ${done ? styles.dim : ''}`} data-testid={`favorite-status-${t}`}>
                            <StatusWord word={f.status === null ? 'looking…' : FAVORITE_STATUS_WORDS[f.status]} />
                          </span>
                          {f.title === '' ? null : <span className={`${styles.ticker} ${styles.eventTicker}`}>{t}</span>}
                          {closeTs !== null ? (
                            <span className={`${styles.fact} ${styles.eventCloses}`} data-testid={`favorite-closes-${t}`}>
                              closes {whenWords(closeTs, now, zone)}
                            </span>
                          ) : null}
                          {heldText !== '' ? (
                            <span className={`${styles.fact} ${styles.eventHeld}`} data-testid={`favorite-held-${t}`}>
                              <HeldWords held={held.get(t)} />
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
              {showSeries && series.length > 0 ? (
                <>
                  {both && showEvents ? <div className={styles.heading}>Series</div> : null}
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
                            data-testid={`favorite-series-open-${t}`}
                            onClick={() => pickSeries({ seriesTicker: t, title: s.title })}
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
      ) : null}
    </div>
  );
}
