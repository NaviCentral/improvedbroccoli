/**
 * The event ladder: an event tab's Outcomes section when the event is a bracket or a threshold. The tab's event as one row per bracket
 * or strike, with the YES and NO prices, the last trade, volume, open interest and probability, and the owner's position and "P&L if it
 * wins"; below, the distribution. The logic is in `ladder-model.ts`.
 *
 * `usePolled` (below) is the read the event tab's outcomes chart makes (`OutcomesChart.tsx`).
 */
import type { EventGridMarket } from '@improvedbroccoli/protocol';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import table from './controls/table.module.css';
import text from './controls/text.module.css';
import { cacheHeld, cacheLanded, cacheLastRead, type LadderCache } from './ladder-cache';
import { isCancelled, onCoreReset, type Pending } from './data';
import { bookSums, gridDraw, gridRowId, selectedRow } from './event-grid-model';
import { DistributionView } from './DistributionView';
import { FollowToggle } from './FollowToggle';
import {
  heldFor,
  ladderCellsKey,
  ladderHead,
  ladderRowCells,
  LADDER_COLUMNS,
  landed,
  orderMarkets,
  probabilityNote,
  readDue,
  REFRESH_MS,
  type Held,
  type LadderColumnId,
  type LadderColumnInfo,
  type LadderRowCells,
} from './ladder-model';
import { ownerCellsKey, ownerPositionCells, type OutcomesTab, type OwnerPositionCells } from './owner-position';
import { ticketFillFor, ticketFillTitle, type TicketFill, type TicketFillCell } from './ticket/ticket-fill';
import { useOneClick } from './ticket/one-click';
import { useOwnerPositions } from './use-owner-positions';
import { SideWords } from './theme/semantic';
import s from './LadderPanel.module.css';

const NO_MARKETS: EventGridMarket[] = [];

/** A price cell's tooltip, one line each: what a click does (the ticket's words), then the cell's own note (the book isn't live, say), when it has one. */
const priceCellTitle = (fillTitle: string, note: string | null | undefined): string =>
  [fillTitle, note || null].filter((line): line is string => line !== null).join('\n');

/** The two columns after the ladder's own: the owner's position, and "P&L if it wins" (`owner-position.ts`). */
const OWNER_HEADS = [
  { id: 'ownerPosition', head: 'Position', note: 'What you hold in this market: YES or NO, and how many contracts' },
  { id: 'ownerIfWins', head: 'P&L if it wins', note: 'What your position pays if this market wins (resolves YES), less what it cost; a NO position pays nothing then' },
] as const;
const COLUMN_IDS: readonly LadderColumnId[] = LADDER_COLUMNS.map((c) => c.id);
const INFO_BY_ID = new Map<LadderColumnId, LadderColumnInfo>(LADDER_COLUMNS.map((c) => [c.id, c]));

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
  /** A plain click on a price cell that has a fill, with the click's count (the DOM event's `detail`): the panel's `cellClick`. */
  onPriceClick: (fill: TicketFill, detail: number) => void;
  /** The view a price click's fill is read in (YES: the ladder's cells are YES prices). */
  fillView: 'yes' | 'no';
  /** One-click armed: a plain click goes to the tab's order rule, and the price cells' titles say a click places at once. */
  armed: boolean;
  /** The owner's two cells; `ownerKey` is `ownerCellsKey(owner)`. */
  owner: OwnerPositionCells;
  ownerKey: string;
}

/** The ladder's four price cells, by column; which YES price each needs is `ticketFillFor`'s (ticket/ticket-fill.ts). */
const PRICE_CELLS: Partial<Record<LadderColumnId, TicketFillCell>> = {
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
        className={`${table.row} ${s.columns} ${s.row}`}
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
          if (fill !== null) {
            // A click goes to the panel's `cellClick` (the tab's `onCellClick`), and still reaches the row, which selects it.
            return (
              <span
                key={id}
                className={`${cellClass(col, cells)} ${s.clickable}`}
                data-column={id}
                data-fills={fill.side}
                title={priceCellTitle(ticketFillTitle(fill, props.armed), note)}
                onClick={(e) => {
                  // A Shift+click fills and places nothing (the owner's 1a, 2026-11-30): it used to add a payoff leg, never an order, so the cut
                  // of decision 19 doesn't turn it into one. The click still reaches the row, which selects it.
                  if (!e.shiftKey) props.onPriceClick(fill, e.detail);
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
        <span data-column="ownerPosition" className={`${table.cell} ${table.num}`} title={props.owner.title}>
          <SideWords text={props.owner.position} />
        </span>
        <span data-column="ownerIfWins" className={`${table.cell} ${table.num} ${props.owner.tone === 'up' ? table.up : props.owner.tone === 'down' ? table.down : ''}`} title={props.owner.title}>
          {props.owner.ifWins}
        </span>
      </div>
    );
  },
  (a, b) => a.ownerKey === b.ownerKey && a.onPriceClick === b.onPriceClick && a.fillView === b.fillView && a.armed === b.armed && a.cellsKey === b.cellsKey && a.selected === b.selected && a.ticker === b.ticker && a.book === b.book && a.onSelect === b.onSelect && a.yesBid === b.yesBid && a.yesAsk === b.yesAsk,
);

/**
 * One tab's Outcomes section: no picker and no subscription of its own (the tab's view is drawn), the tab's selected market
 * highlighted, a row click told to the tab, a plain price click given to `onCellClick`, and the owner's position and "P&L if it wins".
 * It shows no probability chart (the page's candle chart replaces it) and no next events (the tab is one event).
 */
export function LadderPanel({
  tab,
  onCellClick,
}: {
  tab: OutcomesTab;
  /** A price cell clicked: the fill `ticketFillFor` gave and the click's count (the DOM event's `detail`). */
  onCellClick: (fill: TicketFill, detail: number) => void;
}) {
  const view = tab.view;
  const eventTicker = view?.eventTicker;
  // The cells this table shows are always in YES terms (its prices don't flip with the tab's YES/NO view), so a click is read in YES
  // terms: passing the tab's NO view here would turn a shown YES bid of 52¢ into "buy NO at 47¢" (ticket-fill.ts reads cell names
  // relative to the side the table quotes). When the table shows NO prices in the NO view, pass the view.
  const fillView: 'yes' | 'no' = 'yes';
  // A plain click places at once only while One-click is armed (the tab's order rule, fluffyfiesta's decision 29 point 2), so the
  // titles say so. A change of the arm redraws the rows' titles.
  const armed = useOneClick();
  const positions = useOwnerPositions(true);
  // The tab's callbacks are read at the click, so the rows aren't drawn again when the tab hands over a new function.
  const tabNow = useRef(tab);
  tabNow.current = tab;
  const cellClickNow = useRef(onCellClick);
  cellClickNow.current = onCellClick;

  // A plain click on a price cell goes to `onCellClick`, read at the click.
  const cellClick = useCallback((fill: TicketFill, detail: number) => cellClickNow.current(fill, detail), []);

  // A click on a row selects that market in the tab.
  const select = useCallback((ticker: string) => tabNow.current.onSelect(ticker), []);

  // What to draw: as in the grid, an event Kalshi no longer has shows only its line. A tab with no view yet is being read, which the
  // state line says.
  const draw = gridDraw(eventTicker ?? tab.tabId, view, '');
  const rows = useMemo(() => (draw.rows && view ? orderMarkets(view.markets) : NO_MARKETS), [draw.rows, view]);
  const highlighted = selectedRow(rows, tab.selected ?? undefined);

  const line = draw.line;
  const sums = view ? bookSums(view) : undefined;
  const note = view && view.state === 'ready' ? probabilityNote(view.probability) : null;

  return (
    <div className={s.panel}>
      <div className={s.scroll}>
        {line.kind !== 'none' && (
          <div data-testid="ladder-state" data-state={line.kind} className={`${s.note} ${line.kind === 'failed' || line.kind === 'not-found' ? text.warning : text.secondary}`}>
            {line.kind === 'reading' && 'Reading the event…'}
            {line.kind === 'failed' && "Couldn't read the event from Kalshi; improvedbroccoli is trying again."}
            {line.kind === 'not-found' && 'Event not found: Kalshi has no such event.'}
          </div>
        )}
        {draw.header && view && eventTicker && (
          <div className={s.top}>
            <section className={s.event} aria-label="Event in view">
              <div className={s.header}>
                <div className={s.titleLine}>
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
                  <div className={`${s.columns} ${s.headRow}`}>
                    {LADDER_COLUMNS.map((col) => {
                      const head = ladderHead(col, view.probability);
                      return (
                        <span key={col.id} className={`${table.head} ${col.numeric ? table.num : ''}`} title={head.note}>
                          {head.text}
                        </span>
                      );
                    })}
                    {OWNER_HEADS.map((h) => (
                      <span key={h.id} className={`${table.head} ${table.num}`} title={h.note}>
                        {h.head}
                      </span>
                    ))}
                  </div>
                  {rows.map((m) => {
                    const cells = ladderRowCells(m);
                    const ownerCells = ownerPositionCells(positions, m.ticker);
                    return <LadderRow key={gridRowId(m)} ticker={m.ticker} cells={cells} cellsKey={ladderCellsKey(cells)} book={m.book} selected={m.ticker === highlighted} onSelect={select} yesBid={m.yesBid} yesAsk={m.yesAsk} onPriceClick={cellClick} fillView={fillView} armed={armed} owner={ownerCells} ownerKey={ownerCellsKey(ownerCells)} />;
                  })}
                </div>
              )}
              {draw.emptyNote && <div className={`${s.note} ${text.secondary}`}>Kalshi lists no markets in this event.</div>}
            </section>
          </div>
        )}
        {draw.header && view && eventTicker && rows.length > 0 && (
          <div className={s.lower}>
            <section className={s.distribution} aria-label="Distribution">
              <DistributionView distribution={view.distribution} probability={view.probability} />
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
