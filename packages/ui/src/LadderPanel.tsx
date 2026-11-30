/**
 * The event ladder: the event in view as one row per bracket or strike, with the YES and NO prices, the last trade, volume, open
 * interest and probability; the series' next events as compact columns beside it, as an options chain shows expirations; and below,
 * the probability chart and the distribution.
 *
 * Like the event grid it holds its own event, set from its search box or a next-event column, and a click on a row selects that market.
 * Only the event in view has the live feed (one subscription that records nothing); the next events and the chart's history are read
 * when the panel opens or its event changes, and again every 5 minutes. An answer for an event no longer in view is dropped
 * (`heldFor`). The logic is in `ladder-model.ts`.
 */
import { MAX_NEXT_EVENTS, type EventGridMarket, type EventLiveView, type NextEvent } from '@improvedbroccoli/protocol';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import table from './controls/table.module.css';
import text from './controls/text.module.css';
import toolbar from './controls/toolbar.module.css';
import { useAppSettings } from './app-settings';
import { liveClient } from './channel';
import { cacheHeld, cacheLanded, cacheLastRead, type LadderCache } from './ladder-cache';
import { getEventHistory, getMarket, getNextEvents, isCancelled, onCoreReset, type EventHistoryReply, type Pending } from './data';
import { bookSums, chooseMarket, gridDraw, gridRowId, selectedRow, type GridSource } from './event-grid-model';
import { DistributionView } from './DistributionView';
import { FollowToggle } from './FollowToggle';
import {
  afterTsOf,
  chartKind,
  chooseEvent,
  heldFor,
  historyKey,
  historyPeriod,
  historyRange,
  ladderCellsKey,
  ladderHead,
  ladderRowCells,
  LADDER_COLUMNS,
  landed,
  liveMids,
  nextEventColumn,
  nextEventsToShow,
  orderMarkets,
  probabilityNote,
  readDue,
  readKey,
  REFRESH_MS,
  type Held,
  type LadderColumnId,
  type LadderColumnInfo,
  type LadderRowCells,
} from './ladder-model';
import { MarketPicker } from './MarketPicker';
import { clickAction, clickNeeds, clickSide, priceCellTitle, referenceQuantity, type PriceCell } from './payoff-clicks';
import { addClickedLeg } from './payoff-drafts';
import { ownerCellsKey, ownerPositionCells, type OutcomesTab, type OwnerPositionCells } from './owner-position';
import { requestTicketFill, ticketFillFor, ticketFillTitle, type TicketFill } from './ticket/ticket-fill';
import { useOneClick } from './ticket/one-click';
import { ProbabilityChart } from './ProbabilityChart';
import { useTimeZone } from './settings';
import type { TimeZoneSetting } from './time-format';
import { useEventLive } from './use-event-live';
import { useOwnerPositions } from './use-owner-positions';
import { SideWords } from './theme/semantic';
import s from './LadderPanel.module.css';

const NO_MARKETS: EventGridMarket[] = [];

/** The tab id of the calls made outside a page tab (the panel on its own): the window's one ticket fill and one payoff draft. */
const WINDOW_TAB = 'window';

/** The two columns a tab adds after the ladder's own: the owner's position, and "P&L if it wins" (`owner-position.ts`). */
const OWNER_HEADS = [
  { id: 'ownerPosition', head: 'Position', note: 'What you hold in this market: YES or NO, and how many contracts' },
  { id: 'ownerIfWins', head: 'P&L if it wins', note: 'What your position pays if this market wins (resolves YES), less what it cost; a NO position pays nothing then' },
] as const;
const COLUMN_IDS: readonly LadderColumnId[] = LADDER_COLUMNS.map((c) => c.id);
const INFO_BY_ID = new Map<LadderColumnId, LadderColumnInfo>(LADDER_COLUMNS.map((c) => [c.id, c]));

/** The core's words for a refused event read, then that improvedbroccoli asks again (`useEventLive` asks again every 5 seconds). */
const refusalLine = (message: string): string => `${message}${/[.!?]$/.test(message) ? '' : '.'} improvedbroccoli is trying again.`;

/**
 * The last answers of the two reads, outside the panel: the panel's state holds an answer but not its read time, which `readDue`
 * needs across a switch back to an earlier event. A core restart empties both (the answers came from
 * the old core).
 */
const nextCache: LadderCache<{ events: NextEvent[]; skipped: number }> = new Map();
const historyCache: LadderCache<EventHistoryReply> = new Map();
onCoreReset(() => {
  nextCache.clear();
  historyCache.clear();
});

/**
 * A read made when `key` comes into view and again every 5 minutes, its answer held with the key it was read for. A different key
 * starts clean, an answer or an error that comes in after the key moved on is dropped, and a failure keeps the last answer for the
 * same key and is tried again at the next refresh.
 *
 * The read is made when the key comes into view. `readDue` stops a key that comes back within a minute from reading again, so it
 * doesn't call Kalshi each time, even while Kalshi keeps failing. The last answer and its read time are kept in `cache` by key, not in
 * the panel, so a key that comes back paints the answer at once and reads only when that interval has passed.
 *
 * A core restart makes no read here: the old core's request in flight is dropped (its failure is the old connection's, not Kalshi's),
 * and the live view, which the restart also resets, takes the key away and brings it back with the new core's first push, which reads
 * afresh. A read posted on the reset itself would be cancelled by that at once. A caller whose key outlives the restart (the event
 * tab's outcomes chart keeps its last ready view) says when to read again with `restarts`: each change reads, as a new key would.
 *
 * `on` false (the event tab's outcomes chart on a hidden tab) reads nothing and still returns the last answer for the key.
 */
export function usePolled<T>(
  key: string | undefined,
  cache: LadderCache<T>,
  read: () => Pending<T>,
  { on = true, restarts = 0 }: { on?: boolean; restarts?: number } = {},
): { value: T | undefined; error: string } {
  const [held, setHeld] = useState<Held<T>>(() => cacheHeld(cache, key));
  const readNow = useRef(read);
  const keyNow = useRef(key);
  useEffect(() => {
    readNow.current = read;
    keyNow.current = key;
  });
  useEffect(() => {
    // Another key takes what the cache holds for it, nothing of an earlier key (which may not make this read wait either).
    setHeld((prev) => (prev.key === key ? prev : cacheHeld(cache, key)));
    if (key === undefined || !on) return;
    let live = true;
    let pending: Pending<T> | undefined;
    const run = () => {
      pending?.cancel();
      const mine = readNow.current();
      pending = mine;
      mine.promise.then(
        (value) => {
          if (!live || pending !== mine) return;
          cacheLanded(cache, key, { value }, Date.now());
          setHeld((prev) => landed(prev, key, keyNow.current, { value }));
        },
        (err: unknown) => {
          if (!live || pending !== mine || isCancelled(err)) return;
          // A failure counts as a read for `readDue`; a cancelled one (above) is not recorded as a read.
          const error = err instanceof Error ? err.message : 'the read failed';
          cacheLanded(cache, key, { error }, Date.now());
          setHeld((prev) => landed(prev, key, keyNow.current, { error }));
        },
      );
    };
    if (readDue(cacheLastRead(cache, key), key, Date.now())) run();
    const timer = setInterval(run, REFRESH_MS);
    const stopReset = onCoreReset(() => {
      pending?.cancel();
      pending = undefined;
      cache.clear();
    });
    return () => {
      live = false;
      clearInterval(timer);
      stopReset();
      pending?.cancel();
    };
  }, [key, cache, on, restarts]);
  // For the render before the effect has moved the held answer to a new key, the cache's answer for it shows at once.
  return heldFor(held.key === key ? held : cacheHeld(cache, key), key);
}

/** A cell's classes: numbers right-aligned, the book's dimmed while it isn't live. */
function cellClass(col: LadderColumnInfo, cells: LadderRowCells): string {
  const parts = [table.cell];
  if (col.numeric) parts.push(table.num);
  if (col.fromBook && !cells.bookLive) parts.push(text.secondary);
  else if (col.id === 'yesBid' || col.id === 'yesAsk' || col.id === 'last') parts.push(text.strong);
  return parts.join(' ');
}

interface RowProps {
  ticker: string;
  cells: LadderRowCells;
  /** `ladderCellsKey(cells)`: a push that leaves the row as it was doesn't redraw it. */
  cellsKey: string;
  book: EventGridMarket['book'];
  selected: boolean;
  onSelect: (ticker: string) => void;
  /** The market's YES bid and YES ask ($0.0001), from the numbers, not the text; null when missing. The NO ask is the YES bid's other side, and the NO bid the YES ask's. */
  yesBid: number | null;
  yesAsk: number | null;
  onAddLeg: (ticker: string, cell: PriceCell) => void;
  /** A plain click on a price cell that has a fill, with the click's count (the DOM event's `detail`): the panel's `cellClick`. */
  onPriceClick: (fill: TicketFill, detail: number) => void;
  /** The view a price click's fill is read in (YES: the ladder's cells are YES prices). */
  fillView: 'yes' | 'no';
  /** One-click armed and a plain click goes to the tab's order rule: the price cells' titles say a click places at once. */
  armed: boolean;
  /** The owner's two cells, in a tab only; `ownerKey` is `ownerCellsKey(owner)`. */
  owner: OwnerPositionCells | null;
  ownerKey: string;
}

/** The ladder's four price cells, by column; which YES price each needs is `clickNeeds` (payoff-clicks.ts). */
const PRICE_CELLS: Partial<Record<LadderColumnId, PriceCell>> = {
  yesBid: 'yesBid',
  yesAsk: 'yesAsk',
  noBid: 'noBid',
  noAsk: 'noAsk',
};

const LadderRow = memo(
  function LadderRow(props: RowProps) {
    const { cells } = props;
    return (
      <div
        data-testid="ladder-row"
        data-ticker={props.ticker}
        data-selected={props.selected ? '' : undefined}
        data-book={props.book}
        className={`${table.row} ${s.columns} ${props.owner ? s.withOwner : ''} ${s.row}`}
        onClick={() => props.onSelect(props.ticker)}
      >
        {COLUMN_IDS.map((id) => {
          const col = INFO_BY_ID.get(id)!;
          if (id === 'outcome') {
            return (
              <span key={id} className={`${table.cell} ${s.outcome}`} title={`${cells.text.outcome} (${props.ticker})`}>
                {cells.text.outcome}
              </span>
            );
          }
          const priceCell = PRICE_CELLS[id];
          const note = col.fromBook && !cells.bookLive ? cells.bookNote : id === 'volume' ? cells.exact.volume : id === 'openInterest' ? cells.exact.openInterest : null;
          const fill = priceCell === undefined ? null : ticketFillFor(priceCell, { ticker: props.ticker, yesBid: props.yesBid, yesAsk: props.yesAsk }, props.fillView);
          const adds = priceCell !== undefined && (clickNeeds(priceCell) === 'bid' ? props.yesBid !== null : props.yesAsk !== null);
          if (priceCell !== undefined && (fill !== null || adds)) {
            // A plain click goes to the panel's `cellClick` (the ticket fill, or the tab's `onCellClick`) and a Shift+click adds a leg to
            // the Payoff section. Either still reaches the row, which selects it.
            return (
              <span
                key={id}
                className={`${cellClass(col, cells)} ${s.adds}`}
                data-column={id}
                data-adds={adds ? clickSide(priceCell) : undefined}
                data-fills={fill ? fill.side : undefined}
                title={priceCellTitle(fill ? ticketFillTitle(fill, props.armed) : null, priceCell, note)}
                onClick={(e) => {
                  if (adds && clickAction(e.shiftKey) === 'leg') props.onAddLeg(props.ticker, priceCell);
                  else if (fill) props.onPriceClick(fill, e.detail);
                }}
              >
                {cells.text[id]}
              </span>
            );
          }
          return (
            <span key={id} className={cellClass(col, cells)} data-column={id} title={note ?? undefined}>
              {cells.text[id]}
            </span>
          );
        })}
        {props.owner && (
          <>
            <span data-column="ownerPosition" className={`${table.cell} ${table.num}`} title={props.owner.title}>
              <SideWords text={props.owner.position} />
            </span>
            <span data-column="ownerIfWins" className={`${table.cell} ${table.num} ${props.owner.tone === 'up' ? table.up : props.owner.tone === 'down' ? table.down : ''}`} title={props.owner.title}>
              {props.owner.ifWins}
            </span>
          </>
        )}
      </div>
    );
  },
  (a, b) => a.ownerKey === b.ownerKey && a.onPriceClick === b.onPriceClick && a.fillView === b.fillView && a.armed === b.armed && a.cellsKey === b.cellsKey && a.selected === b.selected && a.ticker === b.ticker && a.book === b.book && a.onSelect === b.onSelect && a.yesBid === b.yesBid && a.yesAsk === b.yesAsk && a.onAddLeg === b.onAddLeg,
);

/** The next events, as compact columns. */
function NextEvents(props: { events: NextEvent[] | undefined; skipped: number; error: string; zone: TimeZoneSetting; onPick: (event: NextEvent) => void }) {
  const { events, error } = props;
  return (
    <aside className={s.next} aria-label="Next events">
      <div className={`${text.heading} ${s.nextHeading}`}>Next events</div>
      {error && (
        <div data-testid="ladder-next-note" data-state="error" className={`${s.note} ${text.warning}`} title={error}>
          Couldn&apos;t read the next events; improvedbroccoli tries again at the next refresh.
        </div>
      )}
      {events === undefined && !error && (
        <div data-testid="ladder-next-note" data-state="reading" className={`${s.note} ${text.secondary}`}>
          Reading the next events…
        </div>
      )}
      {events !== undefined && events.length === 0 && !error && (
        <div data-testid="ladder-next-note" data-state="none" className={`${s.note} ${text.secondary}`}>
          Next event not listed yet
        </div>
      )}
      {events !== undefined && events.length > 0 && (
        <div className={s.nextColumns}>
          {events.map((e) => {
            const col = nextEventColumn(e, props.zone);
            return (
              <button key={col.eventTicker} type="button" data-testid="ladder-next" data-event={col.eventTicker} data-listed={e.listed} className={s.nextColumn} title={`Show ${col.eventTicker}${col.skipped > 0 ? ` (${col.skipped} market${col.skipped === 1 ? '' : 's'} couldn't be read)` : ''}`} onClick={() => props.onPick(e)}>
                <span className={`${s.nextTitle} ${text.strong}`}>{col.heading}</span>
                <span className={text.secondary}>{col.notYetOpen ? 'not yet open' : `closes ${col.closes}`}</span>
                {col.notYetOpen && col.closes !== '–' && <span className={text.secondary}>{`closes ${col.closes}`}</span>}
                {col.markets.map((m) => (
                  <span key={m.ticker} className={s.nextMarket}>
                    <span className={s.nextLabel} title={m.ticker}>
                      {m.label}
                    </span>
                    <span className={text.strong}>{m.mid}</span>
                  </span>
                ))}
              </button>
            );
          })}
        </div>
      )}
      {props.skipped > 0 && (
        <div data-testid="ladder-next-skipped" className={`${s.note} ${text.secondary}`}>
          {props.skipped} event{props.skipped === 1 ? '' : 's'} couldn&apos;t be read and {props.skipped === 1 ? 'is' : 'are'} left out.
        </div>
      )}
    </aside>
  );
}

/**
 * With `tab` the ladder is one tab's Outcomes section: no picker and no subscription of its own (the tab's view is drawn), the tab's
 * selected market highlighted, a row click told to the tab, a price click filling the tab's ticket on the tab's view, a Shift+click
 * adding a leg to the tab's payoff draft, and two more columns, the owner's position and "P&L if it wins". It shows no probability
 * chart (the page's candle chart replaces it) and no next events (the tab is one event), and reads no history. Without `tab` the
 * ladder is its own window panel, as before. With `onCellClick` a plain price click goes to it instead of the ticket fill.
 */
export function LadderPanel({
  tab,
  onCellClick,
}: {
  tab?: OutcomesTab;
  /** A price cell clicked: the fill `ticketFillFor` gave and the click's count (the DOM event's `detail`). Given, it replaces the ticket fill; absent, a click fills the ticket as today. */
  onCellClick?: (fill: TicketFill, detail: number) => void;
} = {}) {
  const [own, setOwn] = useState<GridSource>({ event: undefined, selected: undefined });
  const feed = useEventLive(tab ? undefined : own.event);
  const view = tab ? tab.view : feed.view;
  const error = tab ? '' : feed.error;
  const eventTicker = tab ? view?.eventTicker : own.event;
  const tabId = tab?.tabId ?? WINDOW_TAB;
  // The cells this table shows are always in YES terms (its prices don't flip with the tab's YES/NO view), so a click is read in YES
  // terms: passing the tab's NO view here would turn a shown YES bid of 52¢ into "buy NO at 47¢" (ticket-fill.ts reads cell names
  // relative to the side the table quotes). When the table shows NO prices in the NO view, pass the view.
  const fillView: 'yes' | 'no' = 'yes';
  // A plain click places at once only while One-click is armed and the click goes to `onCellClick` (the tab's order rule, fluffyfiesta's decision 29
  // point 2); without it a click fills the ticket whatever the arm, so the titles say so. A change of either redraws the rows' titles.
  const oneClick = useOneClick();
  const armed = oneClick && onCellClick !== undefined;
  const positions = useOwnerPositions(tab !== undefined);
  // The tab's callbacks are read at the click, so the rows aren't drawn again when the tab hands over a new function.
  const tabNow = useRef(tab);
  tabNow.current = tab;
  const cellClickNow = useRef(onCellClick);
  cellClickNow.current = onCellClick;

  // A plain click on a price cell: `onCellClick` when given (read at the click), else the ticket fill for this tab, as before.
  const cellClick = useCallback(
    (fill: TicketFill, detail: number) => {
      const given = cellClickNow.current;
      if (given) given(fill, detail);
      else requestTicketFill(fill, tabId);
    },
    [tabId],
  );

  // The search box's pending market lookup: a later choice (a row, a next event, another pick) cancels it, so a slow one can't override that choice.
  const [pickNote, setPickNote] = useState('');
  const [pickerKey, setPickerKey] = useState(0);
  const lookup = useRef<(() => void) | undefined>(undefined);
  const cancelLookup = useCallback(() => {
    lookup.current?.();
    lookup.current = undefined;
    setPickNote('');
  }, []);

  // A click on a row selects that market in this event.
  const select = useCallback(
    (ticker: string) => {
      if (tabNow.current) {
        tabNow.current.onSelect(ticker);
        return;
      }
      if (!eventTicker) return;
      cancelLookup();
      setOwn(chooseMarket(eventTicker, ticker));
    },
    [eventTicker, cancelLookup],
  );

  // A Shift+click on a bid or an ask adds a leg to the Payoff section, as many as the reference size, to the event the rows belong to.
  const quantity = referenceQuantity(useAppSettings().settings.referenceSize);
  const rowsEvent = view?.eventTicker;
  const addLeg = useCallback(
    (ticker: string, cell: PriceCell) => {
      if (rowsEvent) addClickedLeg(tabId, rowsEvent, { ticker, side: clickSide(cell), quantity });
    },
    [tabId, rowsEvent, quantity],
  );

  // A click on a next event: the view moves to that event with its favourite market selected.
  const pickEvent = useCallback(
    (next: NextEvent) => {
      cancelLookup();
      setOwn(chooseEvent(next));
    },
    [cancelLookup],
  );

  // A market picked in the search box opens its event, with that market selected (as in the grid).
  useEffect(() => () => lookup.current?.(), []);
  const pick = (ticker: string) => {
    lookup.current?.();
    setPickNote('Opening its event…');
    const pending = getMarket(ticker, false);
    lookup.current = pending.cancel;
    pending.promise.then(
      ({ market }) => {
        lookup.current = undefined;
        setPickerKey((k) => k + 1);
        if (!market.eventTicker) {
          setPickNote('improvedbroccoli has no event for this market.');
          return;
        }
        setPickNote('');
        setOwn(chooseMarket(market.eventTicker, market.ticker));
      },
      (err: unknown) => {
        if (isCancelled(err)) return;
        lookup.current = undefined;
        setPickNote(err instanceof Error ? err.message : 'could not open the event');
      },
    );
  };

  // What to draw: as in the grid, an event Kalshi no longer has shows only its line and the picker.
  // A tab with no view yet is being read, which the state line says (an undefined event would say "pick").
  const draw = gridDraw(tab ? (eventTicker ?? tab.tabId) : eventTicker, view, error);
  const rows = useMemo(() => (draw.rows && view ? orderMarkets(view.markets) : NO_MARKETS), [draw.rows, view]);
  const highlighted = selectedRow(rows, tab ? (tab.selected ?? undefined) : own.selected);

  // The next events and the history are read for the event in view, once the push has said its series.
  const key = tab ? undefined : readKey(view, eventTicker);
  const zone = useTimeZone();
  const viewNow = useRef<EventLiveView | undefined>(undefined);
  useEffect(() => {
    viewNow.current = view;
  });
  const next = usePolled<{ events: NextEvent[]; skipped: number }>(key, nextCache, () => {
    const v = viewNow.current!;
    return getNextEvents(v.seriesTicker!, v.eventTicker, afterTsOf(v.markets), MAX_NEXT_EVENTS);
  });
  const history = usePolled<EventHistoryReply>(tab ? undefined : historyKey(view, eventTicker), historyCache, () => {
    const v = viewNow.current!;
    const range = historyRange(v.markets, Date.now() / 1000);
    // No range means no market has opened yet, so there is no history to read: an empty answer, which the chart shows as "no history" rather than as an
    // error. Its period is the one the range would have had, so the live slot is the right size for an event that closes within a day.
    if (!range) return { promise: Promise.resolve({ periodMinutes: historyPeriod(v.markets, Date.now() / 1000), markets: [], incomplete: false }), cancel: () => undefined };
    return getEventHistory(v.seriesTicker!, v.eventTicker, range.periodMinutes, range.fromTs, range.toTs);
  });

  const shownNext = useMemo(() => (next.value === undefined ? undefined : nextEventsToShow(next.value.events, eventTicker)), [next.value, eventTicker]);
  // `rows` are in strike order, and so is `live`: the chart orders its series by it.
  const live = useMemo(() => liveMids(rows), [rows]);
  const period = history.value?.periodMinutes ?? historyPeriod(rows, Date.now() / 1000);
  const historyFailed = history.error !== '' && history.value === undefined;
  // A refresh that fails over a held history keeps it drawn and says so, as the next events do.
  const historyStale = history.error !== '' && history.value !== undefined;
  const line = draw.line;
  const sums = view ? bookSums(view) : undefined;
  const note = view && view.state === 'ready' ? probabilityNote(view.probability) : null;

  return (
    <div className={`${s.panel} ${tab ? s.tabPanel : ''}`}>
      {!tab && (
        <div className={toolbar.toolbar}>
          <MarketPicker key={pickerKey} client={liveClient} onPick={pick} />
          {pickNote && <span className={toolbar.note}>{pickNote}</span>}
        </div>
      )}
      <div className={s.scroll}>
        {line.kind !== 'none' && (
          <div data-testid="ladder-state" data-state={line.kind} className={`${s.note} ${line.kind === 'error' || line.kind === 'failed' || line.kind === 'not-found' ? text.warning : text.secondary}`}>
            {line.kind === 'pick' && 'Search for a market above to open its event.'}
            {line.kind === 'reading' && 'Reading the event…'}
            {line.kind === 'failed' && "Couldn't read the event from Kalshi; improvedbroccoli is trying again."}
            {line.kind === 'not-found' && 'Event not found: Kalshi has no such event.'}
            {line.kind === 'error' && refusalLine(line.message)}
          </div>
        )}
        {draw.header && view && eventTicker && (
          <div className={s.top}>
            <section className={s.event} aria-label="Event in view">
              <div className={s.header}>
                <div className={s.titleLine}>
                  {!tab && (
                    <span data-testid="ladder-title" className={`${s.title} ${text.strong}`} title={view.subTitle ?? undefined}>
                      {view.title ?? eventTicker}
                    </span>
                  )}
                  <span className={text.secondary}>{eventTicker}</span>
                  <FollowToggle seriesTicker={view.seriesTicker ?? undefined} />
                </div>
                {sums && (
                  <span data-testid="ladder-book-sums" className={s.sums} title={sums.note}>
                    <span className={text.heading}>Book %</span>
                    <span>
                      Bids <span className={`${s.sum} ${text.strong}`}>{sums.bids}</span>
                    </span>
                    <span>
                      Asks <span className={`${s.sum} ${text.strong}`}>{sums.asks}</span>
                    </span>
                  </span>
                )}
                {note && (
                  <span data-testid="ladder-probability-note" className={`${s.probabilityNote} ${text.secondary}`}>
                    {note}
                  </span>
                )}
              </div>
              {rows.length > 0 && (
                <div data-testid="ladder-table" className={`${table.table} ${s.rows}`}>
                  <div className={`${s.columns} ${tab ? s.withOwner : ''} ${s.headRow}`}>
                    {LADDER_COLUMNS.map((col) => {
                      const head = ladderHead(col, view.probability);
                      return (
                        <span key={col.id} className={`${table.head} ${col.numeric ? table.num : ''}`} title={head.note}>
                          {head.text}
                        </span>
                      );
                    })}
                    {tab &&
                      OWNER_HEADS.map((h) => (
                        <span key={h.id} className={`${table.head} ${table.num}`} title={h.note}>
                          {h.head}
                        </span>
                      ))}
                  </div>
                  {rows.map((m) => {
                    const cells = ladderRowCells(m);
                    const ownerCells = tab ? ownerPositionCells(positions, m.ticker) : null;
                    return <LadderRow key={gridRowId(m)} ticker={m.ticker} cells={cells} cellsKey={ladderCellsKey(cells)} book={m.book} selected={m.ticker === highlighted} onSelect={select} yesBid={m.yesBid} yesAsk={m.yesAsk} onAddLeg={addLeg} onPriceClick={cellClick} fillView={fillView} armed={armed} owner={ownerCells} ownerKey={ownerCellsKey(ownerCells)} />;
                  })}
                </div>
              )}
              {draw.emptyNote && <div className={`${s.note} ${text.secondary}`}>Kalshi lists no markets in this event.</div>}
            </section>
            {!tab && <NextEvents events={shownNext} skipped={next.value?.skipped ?? 0} error={next.error} zone={zone} onPick={pickEvent} />}
          </div>
        )}
        {draw.header && view && eventTicker && rows.length > 0 && (
          <div className={s.lower}>
            {!tab && (
              <section className={s.chart} aria-label="Probability chart">
              <div className={s.chartBody}>
                <ProbabilityChart key={eventTicker} kind={chartKind(view.mutuallyExclusive)} history={history.value?.markets ?? null} failed={historyFailed} live={live} periodMinutes={period} />
              </div>
              {historyStale && (
                <div data-testid="ladder-history-stale" className={`${s.chartNote} ${text.warning}`} title={history.error}>
                  Couldn&apos;t refresh the history; the chart shows the last read, and improvedbroccoli tries again at the next refresh.
                </div>
              )}
              {history.value?.incomplete && (
                <div data-testid="ladder-history-incomplete" className={`${s.chartNote} ${text.secondary}`}>
                  Some of the history couldn&apos;t be read, so the chart may have gaps.
                </div>
              )}
              </section>
            )}
            <section className={s.distribution} aria-label="Distribution">
              <DistributionView distribution={view.distribution} probability={view.probability} />
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
