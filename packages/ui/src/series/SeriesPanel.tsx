/**
 * A series' panel (Kenning's decision 63): its open and upcoming events, read from Kalshi when it opens, over the page under the toolbar as a zoomed
 * section is (section-zoom.tsx): a dimmed backdrop and a lifted panel. A click on a row's name opens the event (the page opens it and closes
 * the panel); a star makes the event a favorite; "Follow the series" follows the series as a whole. Escape, the ✕ and a click on the
 * backdrop close it. The page gives it a positioned parent that covers the area below the toolbar.
 */
import { IconStar, IconX } from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import type { SeriesEventRow, SeriesPanelSort, SeriesRef } from '@improvedbroccoli/protocol';
import { liveClient } from '../channel';
import { Button } from '../controls/Button';
import { SortChoice, type SortOption } from '../controls/SortChoice';
import { HeldWords } from '../favorites/HeldWords';
import { heldWords, sortSeriesRows, type Held } from '../favorites/sort-lists';
import { useTimeZone } from '../settings';
import { StatusWord } from '../theme/semantic';
import { marketsWords, rowWhen } from './series-panel-model';
import s from './SeriesPanel.module.css';

export interface SeriesPanelProps {
  series: SeriesRef;
  /** The series is followed: the Follow star is filled. */
  followed: boolean;
  /** "Follow the series" pressed; `title` is the best title known (the reply's series title, else the ref's). */
  onToggleFollow: (title: string) => void;
  isStarred: (eventTicker: string) => boolean;
  onToggleStar: (eventTicker: string, title: string) => void;
  /** A row opened (a click; `override` true for a Ctrl+click or a middle-click). The page opens it and closes the panel. */
  onOpenEvent: (row: SeriesEventRow, override: boolean) => void;
  onClose: () => void;
  /** The sort choice (Kenning's decision 63, point 5) and its change. */
  sort: SeriesPanelSort;
  onSort: (sort: SeriesPanelSort) => void;
  /** Contracts held per event. */
  held: ReadonlyMap<string, Held>;
}

const SORT_OPTIONS: readonly SortOption<SeriesPanelSort>[] = [
  { value: 'kalshi', label: "Kalshi's order" },
  { value: 'name', label: 'Name' },
  { value: 'closes', label: 'Closes' },
  { value: 'held', label: 'Held' },
];

type Reading =
  | { kind: 'reading' }
  | { kind: 'failed'; message: string }
  | { kind: 'done'; title: string; events: SeriesEventRow[]; truncated: boolean; skipped: number };

export function SeriesPanel({ series, followed, onToggleFollow, isStarred, onToggleStar, onOpenEvent, onClose, sort, onSort, held }: SeriesPanelProps) {
  const zone = useTimeZone();
  const panel = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useState<Reading>({ kind: 'reading' });
  const [attempt, setAttempt] = useState(0);
  const { seriesTicker } = series;
  // The latest onClose, so the Escape listener below is registered once and keeps its place in line among the page's listeners.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // The read: on opening, when the series changes and on "Try again". A reply after unmount or for another series is dropped, and the
  // read is cancelled then (the core stops it). It gets 30 s: two Kalshi reads of up to 100 events each, with their markets.
  useEffect(() => {
    let live = true;
    const abort = new AbortController();
    setReading({ kind: 'reading' });
    liveClient
      .request({ type: 'series-events', seriesTicker }, 'series-events-result', 30_000, abort.signal)
      .then((reply) => {
        if (!live) return;
        setReading({ kind: 'done', title: reply.series?.title ?? '', events: reply.events, truncated: reply.truncated, skipped: reply.skipped });
      })
      .catch((err: unknown) => {
        if (!live) return;
        setReading({ kind: 'failed', message: err instanceof Error && err.message ? err.message : 'Kalshi could not be reached.' });
      });
    return () => {
      live = false;
      abort.abort();
    };
  }, [seriesTicker, attempt]);

  // The panel takes focus when it opens, so Escape and Tab work at once.
  useEffect(() => {
    panel.current?.focus();
  }, []);

  // Escape closes it (capture, so a dialog still in the page at this keystroke is seen first), unless a dialog, menu or list of its own is
  // open on screen: those take Escape for themselves. The panel is itself a dialog, so it is left out of that count.
  useEffect(() => {
    const doc = panel.current?.ownerDocument ?? document;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const open = Array.from(doc.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'));
      if (open.some((el) => el !== panel.current && !panel.current?.contains(el) && el.getClientRects().length > 0)) return;
      onCloseRef.current();
    };
    doc.addEventListener('keydown', onKey, true);
    return () => doc.removeEventListener('keydown', onKey, true);
  }, []);

  const knownTitle = (reading.kind === 'done' && reading.title) || series.title;
  const title = knownTitle || series.seriesTicker;
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const now = Math.floor(Date.now() / 1000);

  return (
    <div className={s.root}>
      <div className={s.backdrop} data-testid="series-backdrop" aria-hidden="true" onClick={onClose} />
      <div ref={panel} className={s.panel} role="dialog" aria-label={`Series ${title}`} tabIndex={-1} data-testid="series-panel">
        <div className={s.header}>
          <div className={s.name}>
            <span className={s.title}>{title}</span>
            <span className={s.ticker}>{series.seriesTicker}</span>
          </div>
          <SortChoice value={sort} options={SORT_OPTIONS} onChange={onSort} testId="series-sort" />
          <Button
            variant="bar"
            pressed={followed}
            className={s.follow}
            data-testid="series-follow"
            title={followed ? 'Unfollow the series' : 'Follow the series'}
            onClick={() => onToggleFollow(knownTitle)}
          >
            <IconStar size={16} aria-hidden="true" fill={followed ? 'currentColor' : 'none'} />
            Follow the series
          </Button>
          <Button variant="icon" small className={s.close} aria-label="Close the series" title="Close (Esc)" data-testid="series-close" onClick={onClose}>
            <IconX size={16} aria-hidden="true" />
          </Button>
        </div>
        <div className={s.body}>
          {reading.kind === 'reading' ? (
            <div className={s.note} data-testid="series-note">
              Reading the series&apos; events from Kalshi…
            </div>
          ) : reading.kind === 'failed' ? (
            <div className={`${s.note} ${s.failed}`} data-testid="series-note">
              <span>{reading.message}</span>
              <Button variant="secondary" small data-testid="series-retry" onClick={retry}>
                Try again
              </Button>
            </div>
          ) : (
            <>
              {reading.events.length === 0 ? (
                <div className={s.note} data-testid="series-note">
                  Kalshi lists no open or upcoming events for this series.
                </div>
              ) : null}
              {reading.truncated || reading.skipped > 0 ? (
                <div className={s.note} data-testid="series-note">
                  This list may be incomplete: Kalshi has more events than were read.
                </div>
              ) : null}
              <ul className={s.list}>
                {sortSeriesRows(reading.events, sort, held).map((row) => {
                  const rowTitle = row.title || row.eventTicker;
                  const starred = isStarred(row.eventTicker);
                  const when = rowWhen(row, now, zone);
                  const heldText = heldWords(held.get(row.eventTicker));
                  return (
                    <li key={row.eventTicker} className={s.row} data-testid={`series-row-${row.eventTicker}`} data-status={row.status}>
                      <button
                        type="button"
                        className={s.open}
                        data-testid={`series-open-${row.eventTicker}`}
                        onClick={(e: MouseEvent) => onOpenEvent(row, e.ctrlKey)}
                        onMouseDown={(e: MouseEvent) => {
                          if (e.button === 1) e.preventDefault();
                        }}
                        onAuxClick={(e: MouseEvent) => {
                          if (e.button === 1) onOpenEvent(row, true);
                        }}
                      >
                        <span className={s.rowTitle}>{rowTitle}</span>
                        {row.subTitle ? <span className={s.subTitle}>{row.subTitle}</span> : null}
                        <span className={s.ticker}>{row.eventTicker}</span>
                      </button>
                      <span className={s.status}>
                        <StatusWord word={row.status} />
                      </span>
                      <span className={s.when}>{when}</span>
                      <span className={s.markets}>{marketsWords(row.markets)}</span>
                      <span className={s.held} data-testid={heldText ? `series-held-${row.eventTicker}` : undefined}>
                        <HeldWords held={held.get(row.eventTicker)} />
                      </span>
                      <Button
                        variant="icon"
                        small
                        pressed={starred}
                        data-testid={`series-star-${row.eventTicker}`}
                        aria-label={starred ? `Remove ${rowTitle} from favorites` : `Add ${rowTitle} to favorites`}
                        title={starred ? 'Remove from favorites' : 'Add to favorites'}
                        onClick={() => onToggleStar(row.eventTicker, row.title)}
                      >
                        <IconStar size={16} aria-hidden="true" fill={starred ? 'currentColor' : 'none'} />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
