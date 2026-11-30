/**
 * The toolbar at the top of the window (docs/screen.md, rules 3 and 6): the search history's button and the field, which says before Enter
 * what Enter will do, then the account-wide summary (open orders, the day's cost of its cap), the favorites, the alerts and the settings
 * button (Kenning's decision 58 added the history and the favorites). The page decides what a pick does (PageShell); this only shows it.
 */
import { IconSettings } from '@tabler/icons-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import type { AccountView, SeriesRef } from '@improvedbroccoli/protocol';
import { AlertsButton } from '../alerts/AlertsButton';
import { Button } from '../controls/Button';
import { FavoritesButton, type FavoritesButtonProps } from '../favorites/FavoritesButton';
import { liveClient } from '../channel';
import type { Timers } from '../data-port';
import { EMPTY_STATE, MarketSearch, isStale, statusLine, type PickerRow, type SearchState } from '../market-search';
import { StatusWord } from '../theme/semantic';
import { HistoryButton, type HistoryButtonProps } from './HistoryButton';
import { sharedAccountClient } from './shared-account';
import { eventRowWords, openOrders, summaryWords, type DayCost } from './toolbar-model';
import s from './Toolbar.module.css';

/** The newest account view from the shared subscription (null until one arrives, and again while the account is unavailable). */
function useAccountView(): AccountView | null {
  const [view, setView] = useState<AccountView | null>(null);
  useEffect(
    () =>
      sharedAccountClient.state((e) => {
        if (e.kind === 'state') setView(e.state);
        else setView(null);
      }),
    [],
  );
  return view;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface ToolbarSearchProps {
  /** `eventRow`: the pick is an event's row, which opens the event without choosing a market (the ticker is its busiest market's, to find the event). */
  onPick: (ticker: string, override: boolean, eventRow: boolean) => void;
  /** A series' row was picked (Kenning's decision 63): the page opens its panel. */
  onSeries: (series: SeriesRef) => void;
  /** A perp's row was picked (the chart phase): the page opens or goes to its tab, by the same rules as an event (`override` as for an event). */
  onPerp: (ticker: string, override: boolean) => void;
  feedLive: boolean;
  hint: (row: PickerRow | null, override: boolean) => string;
  inputRef: Ref<HTMLInputElement>;
  disabled: boolean;
}

/**
 * The toolbar's search: a combobox whose list leads with events (docs/screen.md, rule 3): an event's row (its title as its tab shortens it,
 * its ticker, its status) with its markets beneath in words (each with its ticker, small). Every row is an option the arrow keys, Enter and
 * a click reach: an event row opens the event and leaves a tab already open for it on its selected market, a market row opens the event with that market selected, and
 * Ctrl+Enter or a middle-click does the opposite of the tab mode, as before. The perps found follow the events as their own group, each row
 * marked "perp" (with its asset class) so it reads as one; a perp's row opens its tab by the same rules. The count line sits above the rows, never over them.
 */
function ToolbarSearch({ onPick, onSeries, onPerp, feedLive, hint, inputRef, disabled }: ToolbarSearchProps) {
  const [ctrl, setCtrl] = useState(false);
  const [state, setState] = useState<SearchState>(EMPTY_STATE);
  const search = useRef<MarketSearch | null>(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onSeriesRef = useRef(onSeries);
  onSeriesRef.current = onSeries;
  const onPerpRef = useRef(onPerp);
  onPerpRef.current = onPerp;
  const listId = useId();
  const optionId = (i: number): string => `${listId}-opt-${i}`;
  const listRef = useRef<HTMLUListElement | null>(null);
  /** The row the mouse last pointed at: a highlight that follows the mouse is already in view, so it is not scrolled to. */
  const hovered = useRef<number | null>(null);

  useEffect(() => {
    const m = new MarketSearch(liveClient, realTimers, setState, true);
    search.current = m;
    setState(m.current);
    return () => {
      m.dispose();
      if (search.current === m) search.current = null;
    };
  }, []);

  useEffect(() => {
    if (state.closed || state.highlight < 0 || hovered.current === state.highlight) return;
    const el = listRef.current?.children[state.highlight];
    if (el instanceof HTMLElement && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [state.highlight, state.rows, state.closed]);

  const pick = (index?: number, override = false): void => {
    const m = search.current;
    const row = m ? m.current.rows[index ?? m.current.highlight] : undefined;
    const ticker = m?.pick(index);
    if (ticker === undefined) return;
    // A series' row opens its panel; Ctrl, Ctrl+click and a middle-click make no difference to it.
    if (row?.kind === 'series') onSeriesRef.current({ seriesTicker: row.ticker, title: row.title });
    else if (row?.kind === 'perp') onPerpRef.current(ticker, override);
    else onPickRef.current(ticker, override, row?.kind === 'event');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Control') setCtrl(true);
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        hovered.current = null;
        search.current?.move('down');
        break;
      case 'ArrowUp':
        e.preventDefault();
        hovered.current = null;
        search.current?.move('up');
        break;
      case 'Enter':
        if (e.nativeEvent.isComposing) break; // Enter confirms an IME composition, it doesn't pick
        e.preventDefault();
        pick(undefined, e.ctrlKey);
        break;
      case 'Escape':
        if (e.nativeEvent.isComposing) break; // Escape cancels an IME composition, it doesn't clear
        e.preventDefault();
        search.current?.clear();
        break;
    }
  };

  const expanded = !state.closed && state.rows.length > 0;
  const stale = expanded && isStale(state);
  const message = statusLine(state);
  const hotRow = expanded && state.highlight >= 0 ? (state.rows[state.highlight] ?? null) : null;
  const hintText = hotRow?.kind === 'series' ? "Enter shows the series' events" : hint(hotRow, ctrl);
  const failing = state.phase === 'not-ready' || state.phase === 'failed';
  return (
    <section aria-label="Market picker" className={s.search}>
      <input
        ref={inputRef}
        disabled={disabled}
        onKeyUp={(e) => {
          if (e.key === 'Control') setCtrl(false);
        }}
        role="combobox"
        aria-label="Search markets"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={expanded && state.highlight >= 0 ? optionId(state.highlight) : undefined}
        value={state.text}
        onChange={(e) => {
          hovered.current = null;
          search.current?.setText(e.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setCtrl(false);
          search.current?.dismiss();
        }}
        placeholder="Words, a ticker or an event's ticker"
        spellCheck={false}
        autoComplete="off"
        className={s.field}
      />
      {hintText ? (
        <span data-testid="enter-label" aria-live="polite" className={s.enterLabel}>
          {hintText}
        </span>
      ) : null}
      <div className={message !== '' || expanded ? `${s.popup} ${s.popupOn}` : s.popup}>
        <div aria-live="polite" className={`${s.count} ${failing ? s.countWarn : ''}`}>
          {message}
        </div>
        <ul
          id={listId}
          role="listbox"
          aria-label="Markets found"
          hidden={!expanded}
          aria-busy={stale}
          // The input keeps the focus (a click on a row or the scrollbar must not blur it and close the list).
          onMouseDown={(e) => e.preventDefault()}
          ref={listRef}
          className={`${s.list} ${stale ? s.stale : ''}`}
        >
          {expanded
            ? state.rows.map((row, i) => (
                <li
                  key={`${row.kind}:${row.ticker}`}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === state.highlight}
                  // The input keeps the focus: the mouse-down must not take it, and the click picks.
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => {
                    hovered.current = i;
                    search.current?.hover(i);
                  }}
                  onClick={(e) => pick(i, e.ctrlKey)}
                  onAuxClick={(e) => {
                    if (e.button === 1) pick(i, true);
                  }}
                  data-kind={row.kind === 'series' || row.kind === 'perp' ? row.kind : undefined}
                  data-testid={row.kind === 'series' ? 'search-series-row' : row.kind === 'perp' ? 'search-perp-row' : undefined}
                  className={`${row.kind === 'market' ? s.marketRow : s.eventRow} ${i === state.highlight ? s.hot : ''}`}
                >
                  {row.kind === 'perp' ? (
                    <>
                      <span className={s.eventName}>{row.title !== '' ? row.title : row.ticker}</span>
                      {row.title !== '' ? <span className={s.faint}>{row.ticker}</span> : null}
                      <span className={`${s.faint} ${s.seriesWords}`}>{row.sub !== '' ? `perp · ${row.sub}` : 'perp'}</span>
                      {row.status && row.status !== 'open' ? <span className={`${s.status} ${feedLive ? '' : s.dim}`}><StatusWord word={row.status} /></span> : null}
                    </>
                  ) : row.kind === 'series' ? (
                    <>
                      <span className={s.eventName}>{row.title !== '' ? row.title : row.ticker}</span>
                      {row.title !== '' ? <span className={s.faint}>{row.ticker}</span> : null}
                      <span className={`${s.faint} ${s.seriesWords}`}>series · its events</span>
                    </>
                  ) : row.kind === 'event' ? (
                    <>
                      <span className={s.eventName}>{eventRowWords(row.eventTitle, row.event || row.ticker)}</span>
                      <span className={s.faint}>{row.event || row.ticker}</span>
                      {row.status ? <span className={`${s.status} ${feedLive ? '' : s.dim}`}><StatusWord word={row.status} /></span> : null}
                    </>
                  ) : (
                    <>
                      <span className={s.marketLabel}>{row.label}</span>
                      {row.status && row.status !== 'open' ? <span className={`${s.status} ${feedLive ? '' : s.dim}`}><StatusWord word={row.status} /></span> : null}
                      <span className={s.faint}>{row.ticker}</span>
                    </>
                  )}
                </li>
              ))
            : null}
        </ul>
      </div>
    </section>
  );
}

export interface ToolbarProps {
  /** What Enter will do for this result (null: none highlighted), with the override held; the workspace model's `enterLabel`. */
  hint: (row: PickerRow | null, override: boolean) => string;
  /** A result was picked (Enter, a click, Ctrl+Enter, a Ctrl+click or a middle-click: `override`); `eventRow` when it was an event's row (no market chosen). */
  onPick: (ticker: string, override: boolean, eventRow: boolean) => void;
  /** A series' row was picked (Kenning's decision 63): the page opens its panel. */
  onSeries: (series: SeriesRef) => void;
  /** A perp's row was picked: the page opens or goes to its tab (`override` as for an event). */
  onPerp: (ticker: string, override: boolean) => void;
  /** False until the saved tabs are read: the field waits. */
  ready: boolean;
  fieldRef: Ref<HTMLInputElement>;
  /** A line about the last pick that opened nothing (the cap, a market that couldn't be read), or null. */
  note: string | null;
  onOpenSettings: () => void;
  feedLive: boolean;
  /** The search history's button, left of the field (Kenning's decision 58); it waits with the field. */
  history: Omit<HistoryButtonProps, 'disabled'>;
  /** The favorites' button, beside the alerts (Kenning's decision 58). */
  favorites: FavoritesButtonProps;
}

export function Toolbar({ hint, onPick, onSeries, onPerp, ready, fieldRef, note, onOpenSettings, feedLive, history, favorites }: ToolbarProps) {
  const view = useAccountView();
  const day: DayCost | null = view?.day ?? null;
  const words = summaryWords(openOrders(view?.orders, view?.elsewhereCount), day);
  return (
    <div className={s.toolbar} role="toolbar" aria-label="Page toolbar" data-testid="page-toolbar">
      <HistoryButton {...history} disabled={!ready} />
      <ToolbarSearch disabled={!ready} inputRef={fieldRef} feedLive={feedLive} hint={hint} onPick={onPick} onSeries={onSeries} onPerp={onPerp} />
      {note ? (
        <span className={s.note} role="status" data-testid="toolbar-note">
          {note}
        </span>
      ) : null}
      <span className={s.spacer} />
      <span className={s.summary} data-testid="toolbar-summary">
        {words.orders} · {words.day}
      </span>
      <FavoritesButton {...favorites} />
      <AlertsButton />
      <Button variant="icon" aria-label="Settings" title="Settings" data-testid="settings-button" onClick={onOpenSettings}>
        <IconSettings size={18} aria-hidden="true" />
      </Button>
    </div>
  );
}
