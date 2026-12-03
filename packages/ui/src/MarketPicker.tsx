import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { Timers } from './data-port';
import { EMPTY_STATE, MarketSearch, isStale, statusLine, type SearchClient, type SearchState } from './market-search';

const label: CSSProperties = { fontSize: 12, textTransform: 'uppercase', letterSpacing: 1, opacity: 0.7 };

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The market picker: the owner types words or a ticker, the core's catalog answers, and picking a result (Enter or a click) calls
 * `onPick` with its ticker. An event's ticker finds that event's markets, because the search matches the text anywhere in a ticker.
 * Up and Down move the highlight (kept in view), Escape clears the field, and leaving the field closes the list. Results show the
 * catalog's last-synced status, greyed while the feed is not LIVE (`feedLive` false), like the other panels' values; rows for older text
 * are greyed too. A combobox: the field owns a listbox and points at its highlighted option.
 *
 * The page's toolbar has its own search (shell/Toolbar.tsx); this is the flat picker of the track record's section (TrackRecordPanel.tsx).
 */
export function MarketPicker({
  client,
  onPick,
  feedLive,
}: {
  client: SearchClient;
  onPick: (ticker: string) => void;
  feedLive?: boolean;
}) {
  const [state, setState] = useState<SearchState>(EMPTY_STATE);
  const search = useRef<MarketSearch | null>(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const listId = useId();
  const optionId = (i: number): string => `${listId}-opt-${i}`;
  const listRef = useRef<HTMLUListElement | null>(null);
  /** The row the mouse last pointed at: a highlight that follows the mouse is already in view, so it is not scrolled to. */
  const hovered = useRef<number | null>(null);

  // One search per client; it dies with the picker, so a late answer reaches nobody.
  useEffect(() => {
    const s = new MarketSearch(client, realTimers, setState);
    search.current = s;
    setState(s.current);
    return () => {
      s.dispose();
      if (search.current === s) search.current = null;
    };
  }, [client]);

  // The highlighted row stays in view when the keys (or a new answer) move it, not when the mouse does.
  useEffect(() => {
    if (state.closed || state.highlight < 0 || hovered.current === state.highlight) return;
    const el = listRef.current?.children[state.highlight];
    if (el instanceof HTMLElement && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [state.highlight, state.rows, state.closed]);

  const pick = (index?: number): void => {
    const ticker = search.current?.pick(index);
    if (ticker !== undefined) onPickRef.current(ticker);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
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
        pick();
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
  return (
    <section aria-label="Market picker" style={{ display: 'grid', gap: 8 }}>
      <div style={label}>Find a market</div>
      <input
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
          search.current?.dismiss();
        }}
        placeholder="Words, a ticker or an event's ticker"
        spellCheck={false}
        autoComplete="off"
        style={{ padding: '6px 8px', fontSize: 14 }}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label="Markets found"
        hidden={!expanded}
        aria-busy={stale}
        // The input keeps the focus (a click on a row or the scrollbar must not blur it and close the list).
        onMouseDown={(e) => e.preventDefault()}
        ref={listRef}
        style={{
          listStyle: 'none',
          margin: 0,
          padding: 0,
          maxHeight: 320,
          overflowY: 'auto',
          border: '1px solid #444',
          opacity: stale ? 0.5 : 1,
        }}
      >
        {expanded
          ? state.rows.map((row, i) => (
              <li
                key={row.ticker}
                id={optionId(i)}
                role="option"
                aria-selected={i === state.highlight}
                // The input keeps the focus: the mouse-down must not take it, and the click picks.
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => {
                  hovered.current = i;
                  search.current?.hover(i);
                }}
                onClick={() => pick(i)}
                onAuxClick={(e) => {
                  if (e.button === 1) pick(i);
                }}
                style={{ padding: '6px 8px', cursor: 'pointer', background: i === state.highlight ? '#2a3a55' : 'transparent', display: 'grid', gap: 2 }}
              >
                <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between' }}>
                  <span style={{ fontSize: 14, fontWeight: 700 }}>{row.ticker}</span>
                  {row.status ? <span style={{ fontSize: 12, opacity: feedLive === false ? 0.45 : 0.8 }}>{row.status}</span> : null}
                </div>
                <div style={{ fontSize: 14 }}>
                  {row.title}
                  {row.sub ? <span style={{ opacity: 0.7 }}> ({row.sub})</span> : null}
                </div>
                {row.event ? <div style={{ fontSize: 12, opacity: 0.7 }}>Event {row.event}</div> : null}
              </li>
            ))
          : null}
      </ul>
      <div aria-live="polite" style={{ fontSize: 14, color: state.phase === 'not-ready' || state.phase === 'failed' ? '#e8c766' : undefined, opacity: message === '' ? 1 : 0.85 }}>
        {message}
      </div>
    </section>
  );
}
