/**
 * The event grid: a row for every market of an event, with the YES book's best prices and sizes, the last trade, volume, open
 * interest, weight of money and net taker flow, live from one event subscription that records nothing. The header has the book % (the
 * overround check) and the arbitrage flag, which shows only on an event proven to cover every outcome; any other event keeps an "if
 * none of these" row.
 *
 * The event and the selected market are the grid's own: a market picked in its search box opens that market's event with the market
 * selected, and a click on a row selects that market. The logic is in `event-grid-model.ts`; TanStack Table sorts the rows.
 *
 * The owner's own probabilities are the "Mine" column, typed into the rows and saved by the core. The sum and the scaling to 100%
 * (bracket events), the ladder's order check (threshold events) and the method menu are in `owner-probabilities-model.ts`. What the
 * core pushes (`mine`, `owner`) is the truth: a cell follows it whenever it isn't being edited. While a Mine cell has the focus the
 * rows keep their order, and Scale to 100% waits for every save to be answered and works from the values the core confirmed saved,
 * laid over the push.
 *
 * The value columns show, for the market's better side, the core's expected value and Kelly size against the fair probabilities or
 * the owner's, whichever "Value against" says (it starts at Fair). The value header says which bankroll Kelly
 * used and how the reads behind it went, and Refresh reads them again. A popover per row shows both sides in full. What is chosen and
 * worded is in `value-model.ts`.
 */
import { Popover, Portal } from '@ark-ui/react';
import type { EventGridMarket, EventLiveView, FairMethod, OwnerProbability } from '@improvedbroccoli/protocol';
import { useTable, type SortingState } from '@tanstack/react-table';
import { IconArrowDown, IconArrowUp, IconInfoCircle } from '@tabler/icons-react';
import { Fragment, memo, useCallback, useEffect, useId, useMemo, useReducer, useRef, useState, type KeyboardEvent } from 'react';
import { gridTracks, valueBasisOf, visibleColumns } from './grid-columns';
import { appSettings, useAppSettings } from './app-settings';
import { liveClient } from './channel';
import { Badge, Button, Icon, Select, TextInput, useCloseOnWindowBlur } from './controls';
import table from './controls/table.module.css';
import text from './controls/text.module.css';
import toolbar from './controls/toolbar.module.css';
import { getMarket, isCancelled, onCoreReset, refreshValue, setFairMethod, setOwnerProbabilities } from './data';
import { RequestFailed } from './request-client';
import {
  arbitrageDisplay,
  bookSums,
  canRefresh,
  chooseMarket,
  columnNote,
  GRID_COLUMN_INFO,
  GRID_COLUMNS_BY_BASIS,
  GRID_FEATURES,
  gridData,
  gridDraw,
  gridRowId,
  headText,
  holdOrder,
  NO_REFRESH,
  NONE,
  probabilityHeadNote,
  refreshDraw,
  refreshPruned,
  refreshSettled,
  refreshStarted,
  rowCells,
  rowCellsKey,
  selectedRow,
  type GridColumnId,
  type GridColumnInfo,
  type GridRowCells,
  type GridSource,
  type RefreshResult,
  type RefreshStates,
} from './event-grid-model';
import { MarketPicker } from './MarketPicker';
import {
  activityTotals,
  blurSaves,
  canScale,
  cellActivity,
  type CellActivity,
  confirmSaved,
  type ConfirmedValues,
  editDecision,
  excludedNote,
  ladderBreakNote,
  ladderBreaks,
  LADDER_BREAK_ROW_NOTE,
  methodNote,
  METHOD_OPTIONS,
  mineLock,
  mineSum,
  mineSumLine,
  overlaySaved,
  ownerNotes,
  ownerText,
  type OwnerNoteKind,
  scalable,
  scaleButton,
  scaleCancelledText,
  scaleRequests,
  settleConfirmed,
  withActivity,
} from './owner-probabilities-model';
import { clickAction, clickNeeds, clickSide, priceCellTitle, referenceQuantity, type PriceCell } from './payoff-clicks';
import { addClickedLeg } from './payoff-drafts';
import { ownerCellsKey, ownerPositionCells, type OutcomesTab, type OwnerPositionCells } from './owner-position';
import { requestTicketFill, ticketFillFor, ticketFillTitle, type TicketFill } from './ticket/ticket-fill';
import { useOneClick } from './ticket/one-click';
import { useEventLive } from './use-event-live';
import { useOwnerPositions } from './use-owner-positions';
import {
  bankrollPart,
  isValueColumn,
  positionsPart,
  refreshButton,
  refreshFailedText,
  VALUE_BASIS_OPTIONS,
  valueDetail,
  type AccountPart,
  type ValueBasis,
} from './value-model';
import { SideWords, Signed, StatusWord } from './theme/semantic';
import s from './EventGridPanel.module.css';

const NO_MARKETS: EventGridMarket[] = [];
const NO_FLAGS: ReadonlySet<string> = new Set();
const NO_CONFIRMED: ConfirmedValues = new Map();

/** The tab id of the calls made outside a page tab (the panel on its own): the window's one ticket fill and one payoff draft. */
const WINDOW_TAB = 'window';

/** The two columns a tab adds after the grid's own: the owner's position, and "P&L if it wins" (`owner-position.ts`). */
const OWNER_HEADS = [
  { id: 'ownerPosition', head: 'Position', note: 'What you hold in this market: YES or NO, and how many contracts' },
  { id: 'ownerIfWins', head: 'P&L if it wins', note: "What your position pays if this market wins (resolves YES), less what it cost; a NO position pays nothing then" },
] as const;

/** A request's failure in words: the core's own message. */
const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : 'the request failed');

/**
 * A request that got no answer in time, or whose connection was replaced while it was out: the core may well have saved it (a write
 * is never cancelled on the core), so the panel can't say "not saved".
 */
const isUnconfirmed = (err: unknown): boolean => err instanceof RequestFailed && (err.reason === 'timeout' || err.reason === 'reset');

/** What the panel says when it can't tell whether a save reached the core. */
const NOT_CONFIRMED = "Not confirmed: improvedbroccoli didn't hear back; the cell shows what improvedbroccoli holds.";

/** The core's words for a refused event read, then that improvedbroccoli asks again (`useEventLive` asks again every 5 seconds). */
const refusalLine = (message: string): string => `${message}${/[.!?]$/.test(message) ? '' : '.'} improvedbroccoli is trying again.`;

const INFO_BY_ID = new Map<string, GridColumnInfo>(GRID_COLUMN_INFO.map((c) => [c.id, c]));

/** A cell's classes: numbers right-aligned, the book's dimmed while it isn't live, the flow coloured by its sign. */
function cellClass(col: GridColumnInfo, cells: GridRowCells): string {
  const parts = [table.cell];
  if (col.numeric) parts.push(table.num);
  if (col.fromBook && !cells.bookLive) parts.push(text.secondary);
  else if (col.id === 'bid' || col.id === 'ask' || col.id === 'last') parts.push(text.strong);
  if (col.id === 'netTakerFlow' && cells.flowSign !== 'flat') parts.push(cells.flowSign === 'up' ? table.up : table.down);
  if (col.id === 'status') parts.push(text.secondary);
  // The better side's cells are greyed when neither side has an edge.
  if (isValueColumn(col.id) && cells.value.muted) parts.push(text.secondary);
  return parts.join(' ');
}

/** A cell's hover title: why a book cell is dimmed, the full status, or the exact volume and open interest behind the rounded numbers. */
function cellTitle(id: GridColumnId, col: GridColumnInfo, cells: GridRowCells): string | undefined {
  if (col.fromBook && !cells.bookLive) return cells.bookNote;
  if (id === 'status') return cells.text.status || undefined;
  if (isValueColumn(id)) return cells.value.title[id];
  if (id === 'probability' && cells.text.probability === NONE) return 'No probability for this market (see the heading).';
  if (id === 'volume') return cells.exact.volume ?? undefined;
  if (id === 'openInterest') return cells.exact.openInterest ?? undefined;
  return undefined;
}

/** The same method for the same event: how a held method is compared with the pushed one. */
const sameMethod = (a: { event: string | undefined; method: FairMethod }, b: { event: string | undefined; method: FairMethod }): boolean => a.event === b.event && a.method === b.method;

/** How long a saved value is shown after its save ended, while waiting for the core's push to bring it, before the cell goes back to whatever was pushed. */
const HOLD_MS = 2500;

/**
 * A value the owner just saved, held until the core's next push shows it (the push follows the "saved" answer a moment later, and
 * showing the old value in between would look as if the save was lost). It lets go as soon as the pushed value equals it, and
 * `HOLD_MS` after the save ends (`endHold`, called when the save is answered or has failed) whatever happens, so the pushed value is
 * always the truth in the end. The time runs from the end of the save, not its start, so a save that takes longer than the hold
 * doesn't flip the cell back while it is still saving.
 */
function useHeld<T>(pushed: T, same: (a: T, b: T) => boolean = Object.is) {
  const [held, setHeld] = useState<{ value: T; ended?: boolean } | null>(null);
  useEffect(() => {
    if (held && same(held.value, pushed)) setHeld(null);
  }, [held, pushed, same]);
  useEffect(() => {
    if (!held?.ended) return;
    const timer = setTimeout(() => setHeld(null), HOLD_MS);
    return () => clearTimeout(timer);
  }, [held]);
  /** The save of `value` has ended: its hold now runs out in `HOLD_MS`. A hold of another value (a later save) is left as it is. */
  const endHold = useCallback((value: T) => setHeld((h) => (h && !h.ended && same(h.value, value) ? { ...h, ended: true } : h)), [same]);
  return [held, setHeld, endHold] as const;
}

interface MineCellProps {
  ticker: string;
  label: string;
  /** The value the core pushed, in tenths of a percent. */
  pushed: number | null;
  /** Why the cell can't be edited (`mineLock`), or null. */
  lock: string | null;
  /** The ladder's order check marks this market. */
  flagged: boolean;
  /** Saves one value; resolves true when it was saved, false when the core refused (the panel shows its message). */
  onSave: (ticker: string, value: number | null) => Promise<boolean>;
  /** Says what is wrong with what was typed (an empty text takes that line away). */
  onProblem: (ticker: string, text: string) => void;
  /** Tells the panel what the cell is doing, or null when it is at rest, at once from the cell's handlers (the panel holds its row order and Scale to 100% by it). */
  onActivity: (ticker: string, activity: CellActivity | null) => void;
}

/**
 * One "Mine" cell: a text box showing the value as a percentage with one decimal. Enter saves it, and so does moving the focus
 * anywhere else in improvedbroccoli; Escape puts back the pushed value and keeps the focus in the box. A text that isn't a usable value is refused
 * where it stands (a red edge, and the reason on the line under the rows) with nothing sent. The box follows the pushed value except
 * while it is being edited or a save is out.
 *
 * A blur that the owner didn't cause doesn't save: the browser also blurs a box when the window loses the focus, when its row is
 * removed and when it is switched off, and saving a half-typed value then would write what the owner never confirmed. Every other
 * blur is the owner leaving the cell, so it saves (`blurSaves`). The box's state is read in a microtask after the blur, because
 * Chrome sends the blur of a removed box before detaching it.
 *
 * What the cell is doing goes to the panel at once from the handlers (not from an effect after the next render), so a click on
 * Scale right after a save starts sees that save.
 */
function MineCell(props: MineCellProps) {
  const { ticker, label, pushed, lock, onSave, onProblem, onActivity } = props;
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [sending, setSending] = useState(false);
  const [held, setHeld, endHold] = useHeld(pushed);
  const box = useRef<HTMLInputElement>(null);
  // Escape puts the saved text back, and the box then selects it again once it shows it (the focus never leaves the box).
  const reselect = useRef(false);
  useEffect(() => {
    if (reselect.current && draft === null) {
      reselect.current = false;
      box.current?.select();
    }
  });
  const hasDraft = draft !== null;
  // What the cell is doing, kept in step with the handlers rather than with the render, and told to the panel on every change.
  const live = useRef({ focused: false, draft: false, sending: false });
  const mounted = useRef(false);
  const tell = (patch: Partial<typeof live.current>) => {
    Object.assign(live.current, patch);
    if (mounted.current) onActivity(ticker, cellActivity(live.current));
  };
  useEffect(() => {
    mounted.current = true;
    onActivity(ticker, cellActivity(live.current));
    return () => {
      mounted.current = false;
      onActivity(ticker, null);
    };
  }, [onActivity, ticker]);
  // A box switched off (the owner's file went back to loading or failed) while it has the focus no longer holds the row order: the
  // browser may or may not send a blur for it, so the change is handled here.
  useEffect(() => {
    if (lock !== null && live.current.focused) tell({ focused: false });
  }, [lock]);
  // Edits are compared with what the box shows once saved, so typing the old value back after a save counts as a change.
  const current = held ? held.value : pushed;

  const stopEditing = () => {
    setDraft(null);
    setInvalid(false);
    tell({ draft: false });
    onProblem(ticker, '');
  };
  const commit = () => {
    if (draft === null || !live.current.draft || live.current.sending) return;
    const decision = editDecision(draft, current);
    if (decision.kind === 'unchanged') return stopEditing();
    if (decision.kind === 'invalid') {
      setInvalid(true);
      onProblem(ticker, `${label}: ${decision.reason}`);
      return;
    }
    stopEditing();
    setHeld({ value: decision.value });
    setSending(true);
    tell({ sending: true });
    void onSave(ticker, decision.value).then((saved) => {
      setSending(false);
      tell({ sending: false });
      if (!saved) setHeld(null); // refused or not confirmed: back to the pushed value
      else endHold(decision.value); // saved: the hold runs from now
    });
  };
  const keyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const edited = draft !== null;
      stopEditing();
      if (edited) reselect.current = true;
      else e.currentTarget.select();
    }
  };

  const state = lock ? 'locked' : sending ? 'saving' : invalid ? 'invalid' : draft !== null ? 'editing' : 'idle';
  return (
    // A click in the box is for the box: it must not select the row.
    <span className={`${table.cell} ${s.mineCell}`} onClick={(e) => e.stopPropagation()}>
      <TextInput
        ref={box}
        compact
        data-testid="event-mine-input"
        data-ticker={ticker}
        data-state={state}
        data-flag={props.flagged ? '' : undefined}
        className={s.mineInput}
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        aria-label={`Your probability for ${label}, in percent`}
        aria-invalid={invalid || undefined}
        aria-busy={sending || undefined}
        value={draft ?? ownerText(current)}
        readOnly={sending}
        disabled={lock !== null}
        title={lock ?? (invalid ? 'This value was refused; Escape puts back the saved one.' : hasDraft ? 'Not saved yet: press Enter to save it, or Escape to put back the saved one.' : props.flagged ? LADDER_BREAK_ROW_NOTE : undefined)}
        onFocus={(e) => {
          tell({ focused: true });
          e.currentTarget.select();
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          setInvalid(false);
          tell({ draft: true });
        }}
        onKeyDown={keyDown}
        onBlur={(e) => {
          tell({ focused: false });
          const input = e.currentTarget;
          // Asked now, while the browser still knows whether the window lost the focus (it answers false in the blur of a window
          // switch); whether the box is still in the page is asked after the blur is over.
          const windowFocused = document.hasFocus();
          queueMicrotask(() => {
            if (blurSaves({ connected: input.isConnected, windowFocused, disabled: input.disabled })) commit();
          });
        }}
      />
    </span>
  );
}

/** One side of the popover: its heading and its rows. */
function DetailSideView({ side }: { side: ReturnType<typeof valueDetail>['sides'][number] }) {
  return (
    <div data-testid="event-value-detail-side" data-side={side.side} data-better={side.better ? '' : undefined} className={s.detailSide}>
      <div className={`${s.detailSideHead} ${text.strong}`}>
        Buy {side.side.toUpperCase()}
        {side.better && <span className={text.secondary}> · shown in the grid</span>}
      </div>
      {side.rows
        .filter((r) => r.key !== 'buy')
        .map((r) => (
          <div key={r.key} data-testid="event-value-detail-row" data-row={r.key} className={s.detailRow}>
            <span className={text.secondary}>{r.label}</span>
            <span className={s.detailValue}>{r.text}</span>
          </div>
        ))}
    </div>
  );
}

/**
 * The popover of a row: both sides in full on the chosen basis, and Kelly for each. Its button sits at the end of the Kelly cell. A
 * click in the button or in the popover is not for the row, so it doesn't select it (the popover is drawn elsewhere in the page, but
 * React still sends its events up through the row).
 */
function ValuePopover({ ticker, label, cells }: { ticker: string; label: string; cells: GridRowCells }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useCloseOnWindowBlur(open, button, () => setOpen(false));
  // Worked out only while it is open: it changes with every push, and a closed popover shows nothing.
  const detail = open ? valueDetail(cells.value.detail, cells.value.basis, label) : null;
  return (
    <span className={s.detailAnchor} onClick={(e) => e.stopPropagation()}>
      <Popover.Root open={open} onOpenChange={(d) => setOpen(d.open)} lazyMount unmountOnExit positioning={{ placement: 'bottom-end', gutter: 4 }}>
        <Popover.Trigger ref={button} data-testid="event-value-detail-trigger" data-ticker={ticker} className={s.detailButton} aria-label={`Both sides in full for ${label}`} title="Both sides in full">
          <IconInfoCircle size={14} stroke={1.5} aria-hidden />
        </Popover.Trigger>
        <Portal>
          <Popover.Positioner>
            <Popover.Content data-testid="event-value-detail" data-ticker={ticker} className={s.detail}>
              {detail && (
                <>
                  <Popover.Title className={`${s.detailTitle} ${text.strong}`}>{detail.heading}</Popover.Title>
                  <div className={s.detailSides}>
                    {detail.sides.map((side) => (
                      <DetailSideView key={side.side} side={side} />
                    ))}
                  </div>
                  <Popover.Description className={`${s.detailNote} ${text.secondary}`}>{detail.note}</Popover.Description>
                </>
              )}
            </Popover.Content>
          </Popover.Positioner>
        </Portal>
      </Popover.Root>
    </span>
  );
}

interface RowProps {
  ticker: string;
  cells: GridRowCells;
  /** `rowCellsKey(cells)`: a push that leaves the row as it was doesn't redraw it. */
  cellsKey: string;
  status: string;
  book: EventGridMarket['book'];
  payout: EventGridMarket['payout'];
  /** The owner's probability the core pushed (tenths of a percent), and why it can't be edited (`mineLock`), if it can't. */
  mine: number | null;
  mineLock: string | null;
  /** The ladder's order check marks the row. */
  mineFlag: boolean;
  selected: boolean;
  columns: readonly GridColumnId[];
  /** A plain click on a Bid or an Ask that has a fill, with the click's count (the DOM event's `detail`): the panel's `cellClick`. */
  onPriceClick: (fill: TicketFill, detail: number) => void;
  /** The view a price click's fill is read in (YES: the grid's cells are YES prices). */
  fillView: 'yes' | 'no';
  /** One-click armed and a plain click goes to the tab's order rule: the Bid and Ask titles say a click places at once. */
  armed: boolean;
  /** The owner's two cells, in a tab only; `ownerKey` is `ownerCellsKey(owner)`. */
  owner: OwnerPositionCells | null;
  ownerKey: string;
  /** The market's YES bid and YES ask ($0.0001), null when missing: a cell fills the ticket, or a Shift+click adds a leg to the Payoff, only when the YES price it needs is there, as in the ladder. */
  yesBid: number | null;
  yesAsk: number | null;
  onSelect: (ticker: string) => void;
  /** Adds the leg a Shift+click on the row's Bid (`yesBid`) or Ask (`yesAsk`) means; the click still reaches the row. */
  onAddLeg: (ticker: string, cell: PriceCell) => void;
  onSaveMine: (ticker: string, value: number | null) => Promise<boolean>;
  onMineProblem: (ticker: string, text: string) => void;
  onMineActivity: (ticker: string, activity: CellActivity | null) => void;
}

const GridRow = memo(
  function GridRow(props: RowProps) {
    const { cells } = props;
    return (
      <div
        data-testid="event-row"
        data-ticker={props.ticker}
        data-selected={props.selected ? '' : undefined}
        data-book={props.book}
        data-status={props.status}
        data-payout={props.payout}
        data-mine-flag={props.mineFlag ? '' : undefined}
        className={`${table.row} ${s.columns} ${props.owner ? s.withOwner : ''} ${s.row}`}
        onClick={() => props.onSelect(props.ticker)}
      >
        {props.columns.map((id) => {
          const col = INFO_BY_ID.get(id)!;
          if (id === 'outcome') {
            return (
              <span key={id} className={`${table.cell} ${s.outcome}`} title={`${cells.text.outcome} (${props.ticker})`}>
                <span className={s.label}>{cells.text.outcome}</span>
                {cells.payout && (
                  <Badge data-testid="event-payout-mark" tone="neutral" className={s.mark} title={cells.payout.note}>
                    {cells.payout.text}
                  </Badge>
                )}
              </span>
            );
          }
          if (id === 'mine') {
            return (
              <MineCell
                key={id}
                ticker={props.ticker}
                label={cells.text.outcome}
                pushed={props.mine}
                lock={props.mineLock}
                flagged={props.mineFlag}
                onSave={props.onSaveMine}
                onProblem={props.onMineProblem}
                onActivity={props.onMineActivity}
              />
            );
          }
          if (id === 'valueKelly') {
            return (
              <span key={id} className={`${cellClass(col, cells)} ${s.kellyCell}`}>
                <span data-testid="event-value-kelly" className={s.kellyText} title={cellTitle(id, col, cells)}>
                  {cells.text[id]}
                </span>
                <ValuePopover ticker={props.ticker} label={cells.text.outcome} cells={cells} />
              </span>
            );
          }
          if (id === 'bid' || id === 'ask') {
            const cell: PriceCell = id === 'bid' ? 'yesBid' : 'yesAsk';
            const fill = ticketFillFor(cell, { ticker: props.ticker, yesBid: props.yesBid, yesAsk: props.yesAsk }, props.fillView);
            const adds = clickNeeds(cell) === 'bid' ? props.yesBid !== null : props.yesAsk !== null;
            // A cell without the YES price it needs does nothing, so it is a plain cell.
            if (fill !== null || adds) {
              return (
                <span
                  key={id}
                  data-column={id}
                  data-adds={adds ? clickSide(cell) : undefined}
                  data-fills={fill ? fill.side : undefined}
                  className={`${cellClass(col, cells)} ${s.addsCell}`}
                  title={priceCellTitle(fill ? ticketFillTitle(fill, props.armed) : null, cell, cellTitle(id, col, cells))}
                  onClick={(e) => {
                    if (clickAction(e.shiftKey) === 'leg') props.onAddLeg(props.ticker, cell);
                    else if (fill) props.onPriceClick(fill, e.detail);
                  }}
                >
                  {cells.text[id]}
                </span>
              );
            }
            return (
              <span key={id} data-column={id} className={cellClass(col, cells)} title={cellTitle(id, col, cells)}>
                {cells.text[id]}
              </span>
            );
          }
          return (
            <span key={id} data-testid={isValueColumn(id) ? `event-${id}` : undefined} className={cellClass(col, cells)} title={cellTitle(id, col, cells)}>
              {id === 'valueEv' || id === 'valueEvPct' ? (
                cells.value.muted ? cells.text[id] : <Signed text={cells.text[id]} />
              ) : id === 'valueSide' ? (
                // No edge on either side: the cell's grey stands, the side uncoloured (review, 2026-11-25).
                cells.value.muted ? cells.text[id] : <SideWords text={cells.text[id]} />
              ) : id === 'status' ? (
                <StatusWord word={cells.text[id]} />
              ) : (
                cells.text[id]
              )}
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
  (a, b) => a.ownerKey === b.ownerKey && a.onPriceClick === b.onPriceClick && a.fillView === b.fillView && a.armed === b.armed && a.cellsKey === b.cellsKey && a.selected === b.selected && a.ticker === b.ticker && a.status === b.status && a.book === b.book && a.payout === b.payout && a.mine === b.mine && a.mineLock === b.mineLock && a.mineFlag === b.mineFlag && a.columns === b.columns && a.yesBid === b.yesBid && a.yesAsk === b.yesAsk && a.onSelect === b.onSelect && a.onAddLeg === b.onAddLeg && a.onSaveMine === b.onSaveMine && a.onMineProblem === b.onMineProblem && a.onMineActivity === b.onMineActivity,
);

/** Loading says so quietly (no warning: it is the normal first moment); a file that couldn't be read is a warning. */
const OWNER_NOTE_IDS: Record<OwnerNoteKind, string> = { loading: 'event-owner-loading', failed: 'event-owner-failed', notice: 'event-owner-notice' };

interface HeaderProps {
  eventTicker: string;
  /** In an event tab the page's header already gives the title, so this one does not repeat it. */
  inTab: boolean;
  view: EventLiveView;
  /** The method the menu shows: the one just chosen while its save is out, else the pushed one. */
  method: FairMethod;
  /** Why the menu can't be used now (the file isn't read, or a change is out), or null. */
  methodLock: string | null;
  onMethod: (method: FairMethod) => void;
  /** The basis of the value columns, and the way to change it. */
  basis: ValueBasis;
  onBasis: (basis: ValueBasis) => void;
  /** The Refresh button: whether its request is out, what a failed one said (empty for none), and the click. */
  refreshOut: boolean;
  refreshError: string;
  onRefresh: () => void;
}

/** An account part's class: warnings in the warning colour, quiet states greyed. */
const partClass = (p: AccountPart): string | undefined => (p.tone === 'warning' ? text.warning : p.tone === 'secondary' ? text.secondary : undefined);

/**
 * The header above the rows: the event's title (outside a tab only; a tab's header already shows it), the book % and the arbitrage flag (or a quiet word saying why there is none), then,
 * on a bracket event, the menu of the method that removes the margin, and what is wrong with the owner's probabilities file.
 */
function GridHeader(props: HeaderProps) {
  const { view } = props;
  const sums = bookSums(view);
  const arb = arbitrageDisplay(view.coverage, view.arbitrage);
  const methodWords = methodNote(view.coverage);
  const notes = ownerNotes(view.owner);
  const methodLabel = useId();
  const basisLabel = useId();
  const bankroll = bankrollPart(view.account);
  const positions = positionsPart(view.account);
  const refresh = refreshButton(props.refreshOut);
  return (
    <div className={s.header}>
      <div className={s.titleLine}>
        {!props.inTab && (
          <span data-testid="event-title" className={`${s.title} ${text.strong}`} title={view.subTitle ?? undefined}>
            {view.title ?? props.eventTicker}
          </span>
        )}
        <span className={text.secondary}>{props.eventTicker}</span>
      </div>
      <div className={s.factsLine}>
        <span data-testid="event-book-sums" className={s.sums} title={sums.note}>
          <span className={text.heading}>Book %</span>
          <span>
            Bids <span data-testid="event-bid-sum" className={`${s.sum} ${text.strong}`}>{sums.bids}</span>
          </span>
          <span>
            Asks <span data-testid="event-ask-sum" className={`${s.sum} ${text.strong}`}>{sums.asks}</span>
          </span>
        </span>
        {arb.kind === 'flag' ? (
          <span data-testid="event-arbitrage" data-sides={arb.sides.map((x) => x.side).join(' ')} className={s.flag} title={arb.note}>
            <Badge tone="success">ARBITRAGE</Badge>
            <span>
              {arb.sides.map((x, i) => (
                <Fragment key={x.side}>
                  {i > 0 && '; '}
                  Buy <SideWords text={x.side} /> on every market: <Signed text={x.profit} />
                </Fragment>
              ))}{' '}
              on {arb.quantity}, after fees
            </span>
          </span>
        ) : (
          <span data-testid="event-arbitrage-none" className={text.secondary} title={arb.note}>
            {arb.text}
          </span>
        )}
        {view.mutuallyExclusive === true && (
          <span className={s.method}>
            <span className={text.heading} id={methodLabel}>
              Method
            </span>
            <Select
              small
              testId="event-method"
              labelledBy={methodLabel}
              value={props.method}
              options={METHOD_OPTIONS}
              onChange={props.onMethod}
              disabled={props.methodLock !== null}
              title={props.methodLock ?? 'How the margin is removed from the prices to get fair probabilities'}
            />
            {methodWords && (
              <span data-testid="event-method-note" className={text.secondary}>
                {methodWords}
              </span>
            )}
          </span>
        )}
      </div>
      <div data-testid="event-value-line" className={s.factsLine}>
        <span className={s.method}>
          <span className={text.heading} id={basisLabel}>
            Value against
          </span>
          <Select
            small
            testId="event-value-basis"
            labelledBy={basisLabel}
            value={props.basis}
            options={VALUE_BASIS_OPTIONS}
            onChange={props.onBasis}
            title="Which probabilities the value columns are worked against: the fair ones, or your own"
          />
        </span>
        <span data-testid="event-account-bankroll" data-tone={bankroll.tone} data-read-at={view.account.portfolio.readAt ?? ""} className={partClass(bankroll)} title={bankroll.title}>
          {bankroll.text}
        </span>
        <span data-testid="event-account-positions" data-tone={positions.tone} data-read-at={view.account.positions.readAt ?? ""} className={partClass(positions)} title={positions.title}>
          {positions.text}
        </span>
        <Button small data-testid="event-value-refresh" disabled={refresh.disabled} title={refresh.title} onClick={props.onRefresh}>
          {refresh.label}
        </Button>
        {props.refreshError && (
          <span data-testid="event-value-refresh-error" role="alert" className={text.warning}>
            {props.refreshError}
          </span>
        )}
      </div>
      {notes.map((n) => (
        <div key={n.kind} data-testid={OWNER_NOTE_IDS[n.kind]} className={n.kind === 'failed' ? text.warning : text.secondary}>
          {n.text}
        </div>
      ))}
    </div>
  );
}

/**
 * With `tab` the grid is one tab's Outcomes section: no picker and no subscription of its own (the tab's view is drawn), the tab's
 * selected market highlighted, a row click told to the tab, a price click filling the tab's ticket on the tab's view, a Shift+click
 * adding a leg to the tab's payoff draft, and two more columns, the owner's position and "P&L if it wins". Without it the grid is
 * its own window panel, as before. With `onCellClick` a plain price click goes to it instead of the ticket fill.
 */
export function EventGridPanel({
  tab,
  onCellClick,
}: {
  tab?: OutcomesTab;
  /** A price cell clicked: the fill `ticketFillFor` gave and the click's count (the DOM event's `detail`). Given, it replaces the ticket fill; absent, a click fills the ticket as today. */
  onCellClick?: (fill: TicketFill, detail: number) => void;
} = {}) {
  const [own, setOwn] = useState<GridSource>({ event: undefined, selected: undefined });
  const [sorting, setSorting] = useState<SortingState>([]);
  // Which probabilities the value columns are worked against, and which columns show: the global settings (docs/screen.md, "Settings").
  const appSettingsView = useAppSettings().settings;
  const basis = valueBasisOf(appSettingsView.valueAgainst);
  const setBasis = useCallback((next: ValueBasis): void => {
    void appSettings.save({ ...appSettings.getSnapshot().settings, valueAgainst: next });
  }, []);
  const shownIds = useMemo(() => visibleColumns(appSettingsView.gridColumns), [appSettingsView.gridColumns]);
  const tracks = gridTracks(shownIds, tab !== undefined);
  const live = useEventLive(tab ? undefined : own.event);
  const view = tab ? tab.view : live.view;
  const error = tab ? '' : live.error;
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

  // A plain click on a Bid or an Ask: `onCellClick` when given (read at the click), else the ticket fill for this tab, as before.
  const cellClick = useCallback(
    (fill: TicketFill, detail: number) => {
      const given = cellClickNow.current;
      if (given) given(fill, detail);
      else requestTicketFill(fill, tabId);
    },
    [tabId],
  );

  // A click on a row selects that market in this event (in a tab, the tab's choice).
  const select = useCallback(
    (ticker: string) => {
      if (tabNow.current) tabNow.current.onSelect(ticker);
      else if (eventTicker) setOwn(chooseMarket(eventTicker, ticker));
    },
    [eventTicker],
  );

  // A Shift+click on a Bid or an Ask adds a leg to the Payoff. The size is the reference size setting. The callback changes only with
  // the event or that setting, so a push doesn't redraw the rows.
  const referenceSize = appSettingsView.referenceSize;
  const addLeg = useCallback(
    (ticker: string, cell: PriceCell) => {
      if (!eventTicker) return;
      addClickedLeg(tabId, eventTicker, { ticker, side: clickSide(cell), quantity: referenceQuantity(referenceSize) });
    },
    [tabId, eventTicker, referenceSize],
  );

  // A market picked in the search box opens its event, with that market selected. Its event comes from the catalog's record of it.
  const [pickNote, setPickNote] = useState('');
  const [pickerKey, setPickerKey] = useState(0);
  const lookup = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => lookup.current?.(), []);
  const pick = (ticker: string) => {
    lookup.current?.();
    setPickNote('Opening its event…');
    const pending = getMarket(ticker, false);
    lookup.current = pending.cancel;
    pending.promise.then(
      ({ market }) => {
        lookup.current = undefined;
        setPickerKey((k) => k + 1); // empty again, ready for the next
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

  // What to draw: an event Kalshi no longer has shows only its line and the picker, not the earlier read's markets (`gridDraw`).
  // A tab with no view yet is being read, which the state line says (an undefined event would say "pick").
  const draw = gridDraw(tab ? (eventTicker ?? tab.tabId) : eventTicker, view, error);
  const markets = draw.rows && view ? view.markets : NO_MARKETS;
  // A new array per basis, so a switch of "Value against" re-sorts at once (TanStack only looks at the data's identity).
  const tableData = useMemo(() => gridData(markets), [markets, basis]);
  const grid = useTable({
    features: GRID_FEATURES,
    columns: GRID_COLUMNS_BY_BASIS[basis],
    data: tableData,
    getRowId: gridRowId,
    state: { sorting },
    onSortingChange: setSorting,
    enableMultiSort: false,
  });
  const headers = grid.getHeaderGroups()[0]?.headers ?? [];
  const highlighted = selectedRow(markets, tab ? (tab.selected ?? undefined) : own.selected);
  const line = draw.line;
  const none = draw.noneRow;

  // ---- Refresh: the portfolio value and this event's positions, read again now. The state is kept per event, so a request out for
  // one event isn't sent twice after switching away and back, and a late answer for another event changes nothing here. A failure
  // note goes once a later push for its event shows both reads good (`refreshNoteCleared`).
  const [refreshStates, setRefreshStates] = useState<RefreshStates>(NO_REFRESH);
  const refreshAccount = view && view.eventTicker === eventTicker ? view.account : undefined;
  const refreshShown = refreshDraw(refreshStates, eventTicker, refreshAccount);
  useEffect(() => {
    if (eventTicker) setRefreshStates((r) => refreshPruned(r, eventTicker, refreshAccount));
  }, [eventTicker, refreshAccount]);
  const runRefresh = () => {
    if (!eventTicker || !canRefresh(refreshStates, eventTicker)) return;
    const event = eventTicker;
    setRefreshStates((r) => refreshStarted(r, event));
    const settle = (result: RefreshResult) => {
      const nowSec = Date.now() / 1000; // when the answer arrives, not when the updater runs
      setRefreshStates((r) => refreshSettled(r, event, result, nowSec));
    };
    refreshValue(event).promise.then(
      (answer) => settle({ kind: 'answer', ...answer }),
      (err: unknown) => settle(isCancelled(err) ? { kind: 'cancelled' } : { kind: 'failed', text: refreshFailedText(reasonOf(err)) }),
    );
  };

  // ---- The owner's probabilities: saving them, the sum and the scaling, the ladder's order check, the method.
  const owner = view?.owner;
  const ownerReady = owner?.state === 'ready';
  /**
   * What went wrong last, with the event it came from and the market it belongs to ('' for the panel's own: scaling and the method):
   * a refusal of the core, or a value that couldn't be read. It is shown only for its own event, and is gone when the event changes.
   */
  const [problem, setProblem] = useState<{ event: string | undefined; ticker: string; text: string; sent?: readonly OwnerProbability[] } | null>(null);
  /** How many requests are out (saves, a scaling, a method change): scaling waits for them, so it works from values that are in. */
  const [busy, setBusy] = useState(0);
  /**
   * A click on Scale to 100% made while a save was out, with its event: it runs once that save is answered (see `scaleClick`). The ref
   * is the same value for the callbacks that must see it at once; the state is for drawing.
   */
  const [queued, setQueuedState] = useState<string | undefined>(undefined);
  const queuedRef = useRef<string | undefined>(undefined);
  const setQueued = useCallback((event: string | undefined) => {
    queuedRef.current = event;
    setQueuedState(event);
  }, []);
  /**
   * What each Mine cell is doing, by market (a cell at rest has no entry). The ref is written the moment a cell reports, so a click
   * reads what the cells are doing now, not what the last render saw; the state makes the panel draw it.
   */
  const activityRef = useRef<Readonly<Record<string, CellActivity>>>({});
  const [activity, setActivity] = useState<Readonly<Record<string, CellActivity>>>(activityRef.current);
  const reportActivity = useCallback((ticker: string, a: CellActivity | null) => {
    const next = withActivity(activityRef.current, ticker, a);
    if (next === activityRef.current) return;
    activityRef.current = next;
    setActivity(next);
  }, []);
  const { holding, drafting, sending } = activityTotals(activity);
  // Scale waits for a save to be answered, not for the push that follows: what the core confirmed is kept below until the push shows it.
  const saving = busy > 0 || sending;
  /**
   * The values the core answered "saved" for that its push doesn't show yet, for one event. Scale works from the pushed values with
   * these laid over them, so a Scale click after a cell's hold ran out, or later, never goes back to the old values. An entry goes
   * when the push shows it, and all go when the event changes or the core is replaced. The ref is the truth (a save's answer and a
   * click can both arrive between two renders); the counter makes the panel draw again.
   */
  const confirmedRef = useRef<{ event: string | undefined; values: ConfirmedValues }>({ event: eventTicker, values: NO_CONFIRMED });
  const [confirmedVersion, bumpConfirmed] = useReducer((n: number) => n + 1, 0);
  /** The row order kept while a Mine cell has the focus (see where it is used, below); `bumpHold` draws again after it is let go of. */
  const heldOrder = useRef<{ event: string | undefined; ids: string[] } | null>(null);
  const [, bumpHold] = useReducer((n: number) => n + 1, 0);
  const confirmedFor = (event: string | undefined): ConfirmedValues => (confirmedRef.current.event === event ? confirmedRef.current.values : NO_CONFIRMED);
  // The push the owner is looking at: a save remembers the value it replaced, so a push by someone else is told from one that is behind.
  // It is set while drawing, not in an effect: a save sent after a push was drawn but before that push's effects ran must still
  // remember that push, or the overlay could let go of a saved value too early.
  const viewRef = useRef(view);
  viewRef.current = view;
  const confirm = useCallback((event: string, saved: readonly OwnerProbability[], sentOver: readonly EventGridMarket[]) => {
    const cur = confirmedRef.current;
    if (cur.event !== event) return; // a late answer for an event the panel has left
    confirmedRef.current = { event, values: confirmSaved(cur.values, saved, sentOver) };
    bumpConfirmed();
  }, []);

  // The method just chosen is shown until the core's push brings it. It is tied to its event, and a late failure lets go of it only
  // if it is still the one that was sent.
  const methodPushed = useMemo(() => ({ event: eventTicker, method: owner?.method ?? 'power' }), [eventTicker, owner?.method]);
  const [methodHeld, setMethodHeld, endMethodHold] = useHeld(methodPushed, sameMethod);
  /** The events whose method change is out: the menu waits for it. */
  const [methodOut, setMethodOut] = useState<readonly (string | undefined)[]>([]);

  // Everything above belongs to one event: another one starts clean.
  useEffect(() => {
    setProblem(null);
    setQueued(undefined);
    confirmedRef.current = { event: eventTicker, values: NO_CONFIRMED };
  }, [eventTicker, setQueued]);
  // A replaced core pushes its own truth, which may not hold what the old one confirmed: start again with no overlay.
  useEffect(
    () =>
      onCoreReset(() => {
        confirmedRef.current = { event: confirmedRef.current.event, values: NO_CONFIRMED };
        bumpConfirmed();
        // A "not confirmed" line is about the old core's save; the new core's push is the truth.
        setProblem((p) => (p?.sent ? null : p));
        // The order kept for a focus that has already gone is let go of now, not a frame later; a cell still focused keeps its hold.
        if (!activityTotals(activityRef.current).holding && heldOrder.current) {
          heldOrder.current = null;
          bumpHold();
        }
      }),
    [],
  );
  // The push has caught up with a confirmed value: the overlay lets go of it.
  useEffect(() => {
    const cur = confirmedRef.current;
    if (!view || cur.event !== eventTicker) return;
    const values = settleConfirmed(cur.values, view.markets);
    if (values === cur.values) return;
    confirmedRef.current = { event: cur.event, values };
    bumpConfirmed();
  }, [view, eventTicker]);

  // A "not confirmed" line goes once a push shows every value that was sent (the core had saved it after all).
  useEffect(() => {
    if (!view) return;
    setProblem((p) => {
      if (!p?.sent || p.event !== view.eventTicker) return p;
      const shown = new Map(view.markets.map((m) => [m.ticker, m.mine]));
      return p.sent.every((v) => shown.has(v.marketTicker) && shown.get(v.marketTicker) === v.value) ? null : p;
    });
  }, [view]);

  /** Drops a remembered Scale click that belongs to `event` and says so, with the reason, on the problem line. */
  const cancelScale = useCallback(
    (event: string, reason: string) => {
      if (queuedRef.current !== event) return;
      setQueued(undefined);
      setProblem({ event, ticker: '', text: scaleCancelledText(reason) });
    },
    [setQueued],
  );
  const raise = useCallback(
    (ticker: string, message: string, sent?: readonly OwnerProbability[]) => {
      if (message) {
        // A failure, or a value to put right, in this event drops a Scale click that was waiting for it, and the line says so.
        const dropped = eventTicker !== undefined && queuedRef.current === eventTicker;
        if (dropped) setQueued(undefined);
        setProblem({ event: eventTicker, ticker, text: dropped ? scaleCancelledText(message) : message, sent });
      } else setProblem((p) => (p && p.event === eventTicker && p.ticker === ticker ? null : p));
    },
    [eventTicker, setQueued],
  );
  const saveMine = useCallback(
    async (ticker: string, value: number | null): Promise<boolean> => {
      if (!eventTicker) return false;
      const event = eventTicker;
      const sentOver = viewRef.current?.markets ?? NO_MARKETS; // what the push showed when this save was sent
      setBusy((n) => n + 1);
      try {
        await setOwnerProbabilities(event, [{ marketTicker: ticker, value }]).promise;
        confirm(event, [{ marketTicker: ticker, value }], sentOver); // before the busy count drops, so no Scale run sees the old push without it
        raise(ticker, '');
        return true;
      } catch (err) {
        if (isCancelled(err)) cancelScale(event, 'the save was interrupted.');
        else if (isUnconfirmed(err)) raise(ticker, NOT_CONFIRMED, [{ marketTicker: ticker, value }]);
        else raise(ticker, `Not saved: ${reasonOf(err)}`);
        return false;
      } finally {
        setBusy((n) => n - 1);
      }
    },
    [eventTicker, raise, confirm, cancelScale],
  );

  // The markets the sum and the scaling work on: only those that pay $1, as the owner last saved them.
  const { counted, excluded } = useMemo(() => scalable(markets), [markets]);
  const saved = useMemo(() => overlaySaved(counted, confirmedFor(eventTicker)), [counted, eventTicker, confirmedVersion]);
  const sum = useMemo(() => mineSum(saved), [saved]);
  /** Scales the values to 100% (never done by itself): the values that change, as one request, or several when there are more than the core takes at once. */
  const runScale = async () => {
    if (!eventTicker || !view) return;
    const event = eventTicker;
    // From the pushed values with every confirmed save laid over them, read now: a push that is behind a save never sends old values back.
    const groups: OwnerProbability[][] = scaleRequests(overlaySaved(counted, confirmedFor(event)));
    setBusy((n) => n + 1);
    try {
      for (const [i, values] of groups.entries()) {
        try {
          const sentOver = viewRef.current?.markets ?? NO_MARKETS;
          await setOwnerProbabilities(event, values).promise;
          confirm(event, values, sentOver);
        } catch (err) {
          if (!isCancelled(err)) {
            const done = groups.length > 1 ? ` (${i} of ${groups.length} requests confirmed saved)` : '';
            if (isUnconfirmed(err)) raise('', `Scale not confirmed${done}: improvedbroccoli didn't hear back; the cells show what improvedbroccoli holds.`, values);
            else raise('', `Not scaled${done}: ${reasonOf(err)}`);
          }
          return;
        }
      }
      raise('', '');
    } finally {
      setBusy((n) => n - 1);
    }
  };
  /**
   * A click on Scale to 100%. The button looks disabled while a save is out (it scales from the values the core has confirmed, which
   * must include the owner's last change), but it still takes the click and remembers it, because a click that lands just after typing
   * is the very one that starts the save: leaving the cell saves it, and a button that really switched itself off at that moment would
   * lose the click (the browser drops the click on a disabled button). The remembered click runs as soon as every save is answered; it
   * doesn't wait for the push, because the confirmed values stand in for it. A value typed but not saved (refused, or the window lost
   * the focus) is not scaled around: it is named, and the click does nothing. What the cells are doing is read from the ref, which
   * the cells write the moment they act.
   */
  const scaleClick = () => {
    if (!eventTicker || !ownerReady) return;
    const now = activityTotals(activityRef.current);
    if (now.drafting) {
      raise('', "Not scaled: a value you typed isn't saved yet. Press Enter in its cell to save it, or Escape to put back the saved one.");
      return;
    }
    if (saving || now.sending) setQueued(eventTicker);
    else void runScale();
  };
  // The remembered click runs once no save is out and no cell holds an unsaved value; it is dropped, with the reason on the problem
  // line, if the file stops being readable or a value is typed and not saved (an event change drops it silently: the line is gone too).
  useEffect(() => {
    if (queued === undefined) return;
    if (queued !== eventTicker) setQueued(undefined);
    else if (!ownerReady) cancelScale(queued, "your probabilities can't be read right now.");
    else if (drafting) cancelScale(queued, "a value you typed isn't saved yet.");
    else if (!saving) {
      setQueued(undefined);
      if (canScale(sum)) void runScale();
    }
  });
  const changeMethod = async (next: FairMethod) => {
    if (!eventTicker || methodOut.includes(eventTicker)) return;
    const event = eventTicker;
    setMethodHeld({ value: { event, method: next } });
    setMethodOut((out) => [...out, event]);
    setBusy((n) => n + 1);
    try {
      await setFairMethod(event, next).promise;
      endMethodHold({ event, method: next }); // answered: the hold runs from now
      raise('', '');
    } catch (err) {
      setMethodHeld((h) => (h && h.value.event === event && h.value.method === next ? null : h));
      if (!isCancelled(err)) raise('', `Method not saved: ${reasonOf(err)}`);
    } finally {
      setMethodOut((out) => {
        const i = out.indexOf(event);
        return i < 0 ? out : [...out.slice(0, i), ...out.slice(i + 1)];
      });
      setBusy((n) => n - 1);
    }
  };
  // While a Mine cell has the focus the rows keep the order they had when it got it, so a push that re-sorts them can't move the row
  // under the owner's hands; the order is taken again when the focus leaves. An unfocused draft (an invalid entry left red) holds
  // nothing: it stays where it is and its row may move.
  // The hold is let go of a frame after the focus leaves, not at once: moving from one Mine cell to the next blurs the first before the
  // second gets the focus, and letting go in between would re-sort the rows while the mouse button is still down. If another cell
  // takes the focus within the frame the same order simply carries on.
  const sortedRows = grid.getRowModel().rows;
  if (heldOrder.current && heldOrder.current.event !== eventTicker) heldOrder.current = null; // another event: at once
  if (holding && !heldOrder.current) heldOrder.current = { event: eventTicker, ids: sortedRows.map((r) => r.id) };
  useEffect(() => {
    if (holding || !heldOrder.current) return;
    const frame = requestAnimationFrame(() => {
      heldOrder.current = null;
      bumpHold();
    });
    return () => cancelAnimationFrame(frame);
  }, [holding]);
  const shownRows = holdOrder(sortedRows, heldOrder.current?.ids ?? null);
  const breaks = useMemo(() => (view?.mutuallyExclusive === false ? ladderBreaks(markets) : NO_FLAGS), [markets, view?.mutuallyExclusive]);
  const sumLine = mineSumLine(sum);
  const breakNote = ladderBreakNote(breaks);
  const notCounted = excludedNote(excluded);
  // The sum line and the ladder note are about the owner's values, which the core sends only once the file is read; before that they
  // would read like "nothing typed" (the header says the file couldn't be read). A problem of a save still shows.
  const showSum = ownerReady && view?.mutuallyExclusive === true;
  const showBreak = ownerReady && !!breakNote;
  const shownProblem = problem && problem.event === eventTicker ? problem.text : '';
  const methodLock = !ownerReady ? (owner?.state === 'loading' ? 'Available once your probabilities are read.' : "Available once your probabilities can be read; the method shown is the default until then.") : eventTicker && methodOut.includes(eventTicker) ? 'The method change is being saved.' : null;
  const shownMethod = methodHeld && methodHeld.value.event === eventTicker ? methodHeld.value.method : undefined;
  // Scale looks off while a save is out; it really is off only when a click couldn't mean anything (`scaleButton`).
  const scaleUi = scaleButton({ ownerState: owner?.state, saving, drafting, queued: queued !== undefined, sum });

  return (
    <div className={s.panel}>
      {!tab && (
        <div className={toolbar.toolbar}>
          <MarketPicker key={pickerKey} client={liveClient} onPick={pick} />
          {pickNote && <span className={toolbar.note}>{pickNote}</span>}
        </div>
      )}
      {draw.header && view && (
        <GridHeader
          eventTicker={eventTicker!}
          inTab={tab !== undefined}
          view={view}
          method={shownMethod ?? view.owner.method}
          methodLock={methodLock}
          onMethod={(m) => void changeMethod(m)}
          basis={basis}
          onBasis={setBasis}
          refreshOut={refreshShown.out}
          refreshError={refreshShown.error}
          onRefresh={runRefresh}
        />
      )}
      <div data-testid="event-grid-body" className={`${table.table} ${s.body}`}>
        {line.kind !== 'none' && (
          <div data-testid="event-state" data-state={line.kind} className={`${s.note} ${line.kind === 'error' || line.kind === 'failed' || line.kind === 'not-found' ? text.warning : text.secondary}`}>
            {line.kind === 'pick' && 'Search for a market above to open its event.'}
            {line.kind === 'reading' && 'Reading the event…'}
            {line.kind === 'failed' && "Couldn't read the event from Kalshi; improvedbroccoli is trying again."}
            {line.kind === 'not-found' && 'Event not found: Kalshi has no such event.'}
            {line.kind === 'error' && refusalLine(line.message)}
          </div>
        )}
        {markets.length > 0 && (
          <div className={s.rows} style={{ minWidth: tracks.minWidth, ['--grid-tracks' as string]: tracks.template }}>
            <div className={`${s.columns} ${tab ? s.withOwner : ''} ${s.headRow}`}>
              {headers.filter((header) => shownIds.includes(header.column.id as GridColumnId)).map((header) => {
                const info = INFO_BY_ID.get(header.column.id)!;
                const sorted = header.column.getIsSorted();
                return (
                  <span
                    key={header.id}
                    data-testid="event-head"
                    data-column={info.id}
                    data-sort={sorted || 'none'}
                    className={`${table.head} ${info.numeric ? table.num : ''}`}
                    title={info.id === 'probability' && view ? probabilityHeadNote(view.probability) : columnNote(info, basis)}
                  >
                    <button type="button" className={`${s.sort} ${info.numeric ? s.sortNum : ''}`} onClick={header.column.getToggleSortingHandler()}>
                      {headText(info, view)}
                      {sorted && <Icon icon={sorted === 'asc' ? IconArrowUp : IconArrowDown} size={12} />}
                    </button>
                  </span>
                );
              })}
              {tab &&
                OWNER_HEADS.map((h) => (
                  <span key={h.id} data-testid="event-head" data-column={h.id} className={`${table.head} ${table.num}`} title={h.note}>
                    {h.head}
                  </span>
                ))}
            </div>
            {shownRows.map((row) => {
              const cells = rowCells(row.original, basis);
              const ownerCells = tab ? ownerPositionCells(positions, row.original.ticker) : null;
              return (
                <GridRow
                  key={row.id}
                  ticker={row.original.ticker}
                  cells={cells}
                  cellsKey={rowCellsKey(cells)}
                  status={row.original.status}
                  book={row.original.book}
                  payout={row.original.payout}
                  mine={row.original.mine}
                  mineLock={owner ? mineLock(owner, row.original.payout) : null}
                  mineFlag={breaks.has(row.original.ticker)}
                  selected={row.id === highlighted}
                  columns={shownIds}
                  onPriceClick={cellClick}
                  fillView={fillView}
                  armed={armed}
                  owner={ownerCells}
                  ownerKey={ownerCellsKey(ownerCells)}
                  yesBid={row.original.yesBid}
                  yesAsk={row.original.yesAsk}
                  onSelect={select}
                  onAddLeg={addLeg}
                  onSaveMine={saveMine}
                  onMineProblem={raise}
                  onMineActivity={reportActivity}
                />
              );
            })}
            {none && (
              <div data-testid="event-none-row" data-reason={none.reason} className={`${s.columns} ${s.row} ${s.noneRow}`}>
                <span className={`${table.cell} ${s.outcome}`}>If none of these</span>
                <span
                  className={`${table.cell} ${s.noneNote} ${text.secondary}`}
                  title="improvedbroccoli can't prove that this event's markets cover every outcome, so the result may be none of them."
                >
                  {none.text}
                </span>
              </div>
            )}
          </div>
        )}
        {draw.emptyNote && <div className={`${s.note} ${text.secondary}`}>Kalshi lists no markets in this event.</div>}
      </div>
      {markets.length > 0 && view && (showSum || showBreak || shownProblem) && (
        <div data-testid="event-mine-footer" className={s.footer}>
          {showSum && (
            <div className={s.sumLine}>
              <span data-testid="event-mine-sum" data-total={sum.total} data-off={sum.off ? '' : undefined} className={sum.off ? text.warning : text.strong}>
                {sumLine.text}
              </span>
              {sumLine.flag && (
                <Badge data-testid="event-mine-off" tone="warning" title="Your probabilities for this event's markets should add up to exactly 100%. improvedbroccoli uses them as typed.">
                  {sumLine.flag}
                </Badge>
              )}
              {sumLine.missing && (
                <span data-testid="event-mine-missing" className={text.secondary}>
                  {sumLine.missing}
                </span>
              )}
              <Button
                small
                data-testid="event-mine-scale"
                className={s.scale}
                disabled={scaleUi.disabled}
                aria-disabled={saving || undefined}
                data-waiting={saving ? '' : undefined}
                title={scaleUi.title}
                onClick={scaleClick}
              >
                {scaleUi.label}
              </Button>
              {notCounted && (
                <span data-testid="event-mine-excluded" className={text.secondary}>
                  {notCounted}
                </span>
              )}
            </div>
          )}
          {showBreak && (
            <div data-testid="event-mine-ladder-note" className={text.warning}>
              {breakNote}
            </div>
          )}
          {shownProblem && (
            <div data-testid="event-mine-problem" role="alert" className={text.danger}>
              {shownProblem}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
