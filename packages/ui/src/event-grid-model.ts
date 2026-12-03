/**
 * The event grid's logic: what each column shows, the header's book % and arbitrage flag, the "if none of these" row, the sorting
 * set up on TanStack Table, which market is highlighted and what the panel draws for its view's state. No React here, so it is tested in Node;
 * `EventGridPanel.tsx` draws it.
 *
 * Prices arrive in $0.0001 units and are shown as improvedbroccoli shows them everywhere (`priceText`: 4100 is "41%", the same number as cents);
 * quantities arrive in 0.01-contract units and are shown in contracts.
 */
import { createColumnHelper, createSortedRowModel, rowSortingFeature, sortFn_basic, tableFeatures } from '@tanstack/react-table';
import type { AccountReadState, EventAccount, EventArbitrage, EventArbitrageSide, EventCoverage, EventGridMarket, EventLiveView, EventProbabilitySource } from '@improvedbroccoli/protocol';
import { depthText, priceText, sizeText } from './book-format';
import { statusWords } from './market-status';
import { METHOD_LABELS, ownerText, probabilityHeading } from './owner-probabilities-model';
import { formatSigned, MINUS } from './theme/numbers';
import { isValueColumn, NONE, reasonPhrase, refreshBothFailedText, VALUE_COLUMN_INFO, valueCells, valueColumnNote, valueSortValue, type ValueBasis, type ValueColumnId, type ValueRowCells } from './value-model';

// What improvedbroccoli writes for a number it doesn't have, and the reason words, are in `value-model.ts` (the value cells need them, and this
// file draws those cells); they are kept here too, as the rest of the app and the tests know them by this file.
export { NONE, REASON_PHRASES, reasonPhrase } from './value-model';

/** How long the net taker flow looks back once it has run that long. */
export const FLOW_FULL_WINDOW_SEC = 900;

// ---- The columns -------------------------------------------------------------------------------------------------------------

export type GridColumnId = 'outcome' | 'bidQty' | 'bid' | 'ask' | 'askQty' | 'last' | 'probability' | 'mine' | ValueColumnId | 'volume' | 'openInterest' | 'weightOfMoney' | 'netTakerFlow' | 'status';

export interface GridColumnInfo {
  id: GridColumnId;
  /** The heading (the flow's says its window: `headText`). */
  head: string;
  /** What the column holds, for the heading's hover note. */
  note: string;
  /** Right-aligned, and sorted largest first on the first click. */
  numeric: boolean;
  /** Read from the live book: dimmed while the book isn't live. */
  fromBook: boolean;
}

/** The grid's columns, in order. */
export const GRID_COLUMN_INFO: readonly GridColumnInfo[] = [
  { id: 'outcome', head: 'Outcome', note: "The market's outcome", numeric: false, fromBook: false },
  { id: 'bidQty', head: 'Bid size', note: 'Contracts at the best YES bid', numeric: true, fromBook: true },
  { id: 'bid', head: 'Bid', note: 'The best YES bid', numeric: true, fromBook: true },
  { id: 'ask', head: 'Ask', note: 'The best YES ask', numeric: true, fromBook: true },
  { id: 'askQty', head: 'Ask size', note: 'Contracts at the best YES ask', numeric: true, fromBook: true },
  { id: 'last', head: 'Last', note: 'The last trade price', numeric: true, fromBook: false },
  // The heading and the note of the probability column follow the event's source (`headText`, `probabilityNote`).
  { id: 'probability', head: 'Fair', note: "The market's probability", numeric: true, fromBook: false },
  {
    id: 'mine',
    head: 'Mine',
    note: "Your own probability for this market, in percent with one decimal. Type one and press Enter (or leave the cell) to save it; clear the cell to remove it; Escape puts back the saved one. improvedbroccoli uses it as typed and never changes it by itself.",
    numeric: true,
    fromBook: false,
  },
  // The value columns, after "Mine". Their notes name the basis in use (`columnNote`), and what they sort by follows it.
  ...VALUE_COLUMN_INFO.map((c): GridColumnInfo => ({ id: c.id, head: c.head, note: valueColumnNote(c.id, 'fair'), numeric: c.numeric, fromBook: false })),
  { id: 'volume', head: 'Volume', note: 'Contracts traded in this market', numeric: true, fromBook: false },
  { id: 'openInterest', head: 'Open int.', note: 'Open interest: the contracts held open', numeric: true, fromBook: false },
  {
    id: 'weightOfMoney',
    head: 'WoM',
    note: "Weight of money: the YES bids' share of the contracts on the top 5 levels of each side of the book (provisional)",
    numeric: true,
    fromBook: true,
  },
  {
    id: 'netTakerFlow',
    head: 'Flow',
    note: 'Net taker flow: contracts bought by YES takers minus those bought by NO takers, over the last 15 minutes, or over the time the heading shows if that is shorter; it counts only while the live feed is up, and starts again after a gap in the trades or a reconnect (provisional)',
    numeric: true,
    fromBook: false,
  },
  { id: 'status', head: 'Status', note: "The market's status, when it isn't open", numeric: false, fromBook: false },
];

/** "15m" once the flow covers its full window, otherwise how long it has run: "4m", or "40s" in its first minute. */
export function flowWindowText(flowWindowSec: number): string {
  if (flowWindowSec >= FLOW_FULL_WINDOW_SEC) return '15m';
  const sec = Math.max(0, Math.floor(flowWindowSec));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m`;
}

/** A column's heading; the flow's carries its window, and the probability's is short ("Fair", "Ref."), its hover naming the method in use. */
export function headText(column: GridColumnInfo, view: Pick<EventLiveView, 'flowWindowSec' | 'probability'> | undefined): string {
  if (column.id === 'probability') return probabilityHeading(view?.probability);
  return column.id === 'netTakerFlow' ? `${column.head} ${flowWindowText(view?.flowWindowSec ?? 0)}` : column.head;
}

/** A column's heading note: the value columns say which basis they are worked against. */
export function columnNote(column: GridColumnInfo, basis: ValueBasis): string {
  return isValueColumn(column.id) ? valueColumnNote(column.id, basis) : column.note;
}

/** The probability heading's hover note: where the numbers come from (the method named, as the heading is only "Fair"), or why there are none. */
export function probabilityHeadNote(source: EventProbabilitySource | undefined): string {
  if (source?.kind === 'fair') return `Fair probabilities: the prices with the margin removed by the ${METHOD_LABELS[source.method].toLowerCase()} method, on an event proven to cover every outcome.`;
  if (source?.kind === 'reference') return "Reference prices: the middle of each strike's book. A threshold ladder has no margin to remove.";
  if (source?.kind === 'none') return `No probabilities: ${reasonPhrase(source.reason)}.`;
  return "The market's probability";
}

// ---- The cells ---------------------------------------------------------------------------------------------------------------

/** A best bid's or ask's resting size: whole contracts rounded down (`depthText`), as the book shows depth. */
const qtyText = (qty: number | null): string => (qty === null ? NONE : depthText(qty));

/** A count of hundredths as a number with its two decimals: 1235 is "12.35" (whole hundredths, so no floating-point rounding comes into it). */
const hundredthsText = (hundredths: number): string => `${Math.floor(hundredths / 100).toLocaleString('en-US')}.${String(hundredths % 100).padStart(2, '0')}`;

/**
 * A quantity in contracts, for the narrow volume and open-interest columns, where six digits and two decimals don't fit and a big
 * number would be cut off: below a million, whole contracts with thousands separators ("114,702"); from a million, millions with two
 * decimals ("12.35M"); from a billion, "1.23B". It is rounded to whole contracts first, so 999,999.6 contracts reads "1.00M", never
 * "1,000,000"; a number that rounds up to a thousand millions reads "1.00B", never "1000.00M". "<1" is an amount above zero but under
 * one contract (so it never reads as "0" or rounds up to a contract that isn't there). The exact value goes in the cell's hover
 * title (`sizeText`).
 */
export function wholeContractsText(qty: number | null): string {
  if (qty === null) return NONE;
  if (qty > 0 && qty < 100) return '<1';
  const contracts = Math.round(qty / 100);
  if (contracts < 1_000_000) return contracts.toLocaleString('en-US');
  const millions = Math.round(contracts / 10_000); // in hundredths of a million
  if (millions < 100_000) return `${hundredthsText(millions)}M`;
  return `${hundredthsText(Math.round(contracts / 10_000_000))}B`;
}

/** A probability (0 to 1) as a percentage with at most one decimal: 0.4125 is "41.3%". */
export function probabilityCellText(p: number | null): string {
  return p === null || !Number.isFinite(p) ? NONE : `${+(p * 100).toFixed(1)}%`;
}

/** Weight of money (0 to 1) as a whole percentage. */
export function weightText(w: number | null): string {
  return w === null ? NONE : `${Math.round(w * 100)}%`;
}

/** Net taker flow in contracts, signed: "+12", "−3.5", "0". */
export function flowText(qty: number): string {
  if (qty === 0) return '0';
  return qty < 0 ? `${MINUS}${sizeText(-qty)}` : `+${sizeText(qty)}`;
}

/**
 * The market's status in the words panels use, or nothing while it is open (`active`), and with its result once it has one, the
 * result first: "yes · settled". The result leads because the Status column is narrow and cuts long text short: "yes · determined,
 * awaiting settlement" still shows the part that matters. Only `yes` and `no` are results Kalshi sends; any other text is shown as it
 * is, never read as one.
 */
export function statusText(status: string, result: string | null = null): string {
  const words = statusWordsText(status);
  if (result === null || result === '') return words;
  return words === '' ? `result: ${result}` : `${result} · ${words}`;
}

/** The status words alone: nothing while open, a word not in the table as it is (an own-property check, so "constructor" isn't read as a function). */
function statusWordsText(status: string): string {
  if (status === 'active') return '';
  return Object.hasOwn(statusWords, status) ? statusWords[status]! : status;
}

/**
 * What the Status column sorts by: the status words first, then the result, so every "settled" market sits together, "no" before
 * "yes" among them, and one with no result comes before them. Sorting on the shown text wouldn't do it, as the result leads that text.
 * An open market with no result has no key (undefined), so it sorts last either way, like any blank.
 */
export function statusSortKey(status: string, result: string | null): string | undefined {
  const words = statusWordsText(status);
  const res = result ?? '';
  return words === '' && res === '' ? undefined : `${words}\u0001${res}`;
}

/** Why a book that isn't live is dimmed. */
const BOOK_NOTES: Record<EventGridMarket['book'], string> = {
  live: '',
  unreliable: "The order book is out of sync or doesn't agree with the ticker, so its prices are hidden until it is back in sync.",
  waiting: 'Waiting for the order book.',
  unavailable: 'The order book is unavailable for now.',
};

/** The mark on a market that doesn't pay $1, and why, for the hover note. Null for a market that pays $1. */
export function payoutMark(payout: EventGridMarket['payout']): { text: string; note: string } | null {
  if (payout === 'fraction') return { text: 'FRACTION', note: 'This market pays a fraction of $1 (its terms say so, or it is a ladder or escalator market), so improvedbroccoli shows no value numbers for it.' };
  if (payout === 'unknown') return { text: 'PAYOUT ?', note: "improvedbroccoli couldn't read this market's payout fields, so it isn't treated as paying $1 and gets no value numbers." };
  return null;
}

/** What a row shows, as text, with what the panel styles it by. */
export interface GridRowCells {
  text: Record<GridColumnId, string>;
  /** False while the book isn't `live`: its bid and ask (and what comes from the book) are dimmed. */
  bookLive: boolean;
  /** Why the book's cells are dimmed (empty when live). */
  bookNote: string;
  /** The exact volume and open interest (with their decimals), for the hover title of the rounded cells; null when there is none. */
  exact: { volume: string | null; openInterest: string | null };
  flowSign: 'up' | 'down' | 'flat';
  payout: { text: string; note: string } | null;
  /** The value columns' cells and hovers on the chosen basis, and the figures the row's popover shows. */
  value: ValueRowCells;
}

/** An exact quantity for a hover title: "114,702.49 contracts", but "1 contract" for exactly one. */
const exactContracts = (qty: number): string => `${sizeText(qty)} contract${qty === 100 ? '' : 's'}`;

export function rowCells(m: EventGridMarket, basis: ValueBasis = 'fair'): GridRowCells {
  const value = valueCells(m.value[basis], basis);
  return {
    text: {
      outcome: m.label || m.ticker,
      bidQty: qtyText(m.yesBidQty),
      bid: priceText(m.yesBid),
      ask: priceText(m.yesAsk),
      askQty: qtyText(m.yesAskQty),
      last: priceText(m.last),
      probability: probabilityCellText(m.probability),
      mine: ownerText(m.mine),
      ...value.text,
      volume: wholeContractsText(m.volume),
      openInterest: wholeContractsText(m.openInterest),
      weightOfMoney: weightText(m.weightOfMoney),
      netTakerFlow: flowText(m.netTakerFlow),
      status: statusText(m.status, m.result),
    },
    bookLive: m.book === 'live',
    bookNote: BOOK_NOTES[m.book] ?? '',
    exact: { volume: m.volume === null ? null : exactContracts(m.volume), openInterest: m.openInterest === null ? null : exactContracts(m.openInterest) },
    flowSign: m.netTakerFlow > 0 ? 'up' : m.netTakerFlow < 0 ? 'down' : 'flat',
    payout: payoutMark(m.payout),
    value,
  };
}

/** A key of everything a row shows: a push that leaves it the same needn't redraw the row. */
export function rowCellsKey(c: GridRowCells): string {
  return [...GRID_COLUMN_INFO.map((col) => c.text[col.id]), c.bookLive, c.bookNote, c.exact.volume ?? '', c.exact.openInterest ?? '', c.payout?.text ?? '', c.value.key].join('\u0001');
}

// ---- The header --------------------------------------------------------------------------------------------------------------

/** Σ of the best YES bids or asks as a percentage, or the "none" mark when not every market has that side. */
export function sumText(sum: number | null): string {
  return priceText(sum);
}

export interface BookSums {
  bids: string;
  asks: string;
  /** The hover note: what the sums are, and why one is missing. */
  note: string;
}

/** The header's book %: the overround check. */
export function bookSums(view: Pick<EventLiveView, 'bidSum' | 'askSum'>): BookSums {
  // The view doesn't say why a sum is blank, and a market with no bid or ask is only one of the reasons (the core also blanks a sum for
  // a market the latest read skipped, one created since the read, and one not active on both the feed and the read), so the note names
  // them together: it must never contradict a screen where every row shows a bid.
  const blank = view.bidSum === null || view.askSum === null;
  const why = blank
    ? " A sum is blank when a market has no bid or ask yet, the latest read skipped a market, a market was created since the read, or a market isn't active on both the live feed and the read."
    : '';
  return {
    bids: sumText(view.bidSum),
    asks: sumText(view.askSum),
    note: `The sums of the best YES bids and of the best YES asks across the event's markets: how far the prices add up to more or less than 100%.${why}`,
  };
}

/** Money in $0.000001 units (the core's pricing, packages/core/src/pricing: one cent is 10000) as dollars, signed and exact: "+$0.45", "+$0.0045", "−$1.234567" (at least two decimals, at most six). */
export function moneyText(units: number): string {
  const text = formatSigned(units / 1_000_000, 6, { plus: true }).replace(/(\.\d\d\d*?)0+$/, '$1');
  return text.startsWith('+') || text.startsWith(MINUS) ? `${text[0]}$${text.slice(1)}` : `$${text}`;
}

export interface ArbitrageSideFlag {
  side: 'YES' | 'NO';
  /** The profit after fees at the reference size. */
  profit: string;
}

export type ArbitrageDisplay =
  /** A flagged side, shown loud: only on a proven event, with a value, and flagged. */
  | { kind: 'flag'; sides: ArbitrageSideFlag[]; quantity: string; note: string }
  /** Nothing loud: a quiet word, and a hover note saying why. */
  | { kind: 'quiet'; text: string; note: string };

const sideNote = (name: string, side: EventArbitrageSide): string =>
  side.kind === 'value' ? `${name}: ${moneyText(side.profit)} after fees` : `${name}: not checked, as ${reasonPhrase(side.reason)}`;

/**
 * The arbitrage flag: shown only when the event is proven to cover every outcome, the flag has a value, and a side is
 * flagged. Otherwise a quiet word with a note saying why nothing is flagged.
 */
export function arbitrageDisplay(coverage: EventCoverage, arbitrage: EventArbitrage): ArbitrageDisplay {
  if (coverage.kind !== 'proven') return { kind: 'quiet', text: 'No arbitrage check', note: `Arbitrage is checked only on an event proven to cover every outcome; this one isn't, as ${reasonPhrase(coverage.reason)}.` };
  if (arbitrage.kind !== 'value') return { kind: 'quiet', text: 'No arbitrage check', note: `Arbitrage isn't checked, as ${reasonPhrase(arbitrage.reason)}.` };
  const quantity = `${sizeText(arbitrage.quantity)} contract${arbitrage.quantity === 100 ? '' : 's'}`;
  const sides: ArbitrageSideFlag[] = [];
  if (arbitrage.yes.kind === 'value' && arbitrage.yes.flagged) sides.push({ side: 'YES', profit: moneyText(arbitrage.yes.profit) });
  if (arbitrage.no.kind === 'value' && arbitrage.no.flagged) sides.push({ side: 'NO', profit: moneyText(arbitrage.no.profit) });
  const notes = `${sideNote('Buying YES on every market', arbitrage.yes)}; ${sideNote('buying NO on every market', arbitrage.no)} (at ${quantity}).`;
  if (sides.length > 0) return { kind: 'flag', sides, quantity, note: `Buying every market's ${sides.map((s) => s.side).join(' or ')} pays more than it costs after fees. ${notes}` };
  return { kind: 'quiet', text: 'No arbitrage', note: notes };
}

const NOT_PROVEN_TEXT = 'Not proven to cover every outcome';

/**
 * The "if none of these" row: present unless the event is proven to cover every outcome. Its reason, as a phrase, and the line the row shows (`text`). As a
 * guard, an arbitrage withheld as `not-proven` also puts it there, whatever the coverage says.
 */
export function noneOfTheseRow(coverage: EventCoverage, arbitrage?: EventArbitrage): { reason: string; phrase: string; text: string } | null {
  if (coverage.kind !== 'proven') {
    const phrase = reasonPhrase(coverage.reason);
    return { reason: coverage.reason, phrase, text: `${NOT_PROVEN_TEXT}: ${phrase}` };
  }
  // The reason here is that the event isn't proven, which the row's first words already say: don't say it twice.
  if (arbitrage?.kind === 'withheld' && arbitrage.reason === 'not-proven') return { reason: 'not-proven', phrase: reasonPhrase('not-proven'), text: `${NOT_PROVEN_TEXT}.` };
  return null;
}

// ---- Sorting, on TanStack Table ----------------------------------------------------------------------------------------------

/** The table's features: sorting only, on the client. Stable, at module scope, as TanStack asks. */
export const GRID_FEATURES = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { basic: sortFn_basic },
});

// ---- Natural order for names ---------------------------------------------------------------------------------------------------

/**
 * A number (a decimal's digits and point together; digit groups joined by commas, like "1,000" or "97,500.25", as one number so
 * "$999" sorts before "$1,000"; a minus sign only at the start or after a space or bracket), or the text between.
 */
const NATURAL_TOKEN = /(?<![\w.])-(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?|(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?/g;

function naturalTokens(text: string): (string | number)[] {
  const out: (string | number)[] = [];
  let at = 0;
  for (const m of text.matchAll(NATURAL_TOKEN)) {
    if (m.index > at) out.push(text.slice(at, m.index).toLowerCase());
    out.push(Number(m[0].replaceAll(',', '')));
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at).toLowerCase());
  return out;
}

/**
 * Compares two names so that a number, a decimal included, counts as a number: "80.5" comes after "80.25", and "Above 9" before
 * "Above 10". Text is compared without regard to case, and a number sorts before text where the two meet.
 */
export function naturalCompare(a: string, b: string): number {
  const x = naturalTokens(a);
  const y = naturalTokens(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i]!;
    const q = y[i]!;
    if (typeof p === 'number' && typeof q === 'number') {
      if (p !== q) return p < q ? -1 : 1;
    } else if (typeof p === 'number') return -1;
    else if (typeof q === 'number') return 1;
    else if (p !== q) return p < q ? -1 : 1;
  }
  return x.length - y.length;
}

const helper = createColumnHelper<typeof GRID_FEATURES, EventGridMarket>();

/** What each column sorts by: the raw number, not its text. A missing value is undefined, which sorts last either way. */
const SORT_VALUE: Record<Exclude<GridColumnId, ValueColumnId>, (m: EventGridMarket) => string | number | undefined> = {
  outcome: (m) => m.label || m.ticker,
  bidQty: (m) => m.yesBidQty ?? undefined,
  bid: (m) => m.yesBid ?? undefined,
  ask: (m) => m.yesAsk ?? undefined,
  askQty: (m) => m.yesAskQty ?? undefined,
  last: (m) => m.last ?? undefined,
  probability: (m) => m.probability ?? undefined,
  mine: (m) => m.mine ?? undefined,
  volume: (m) => m.volume ?? undefined,
  openInterest: (m) => m.openInterest ?? undefined,
  weightOfMoney: (m) => m.weightOfMoney ?? undefined,
  netTakerFlow: (m) => m.netTakerFlow,
  status: (m) => statusSortKey(m.status, m.result),
};

/** What a column sorts by on a basis: the value columns by the shown side's figures on that basis, the rest as above. */
const sortValueOf = (id: GridColumnId, basis: ValueBasis): ((m: EventGridMarket) => string | number | undefined) =>
  isValueColumn(id) ? (m) => valueSortValue(id, m.value[basis]) : SORT_VALUE[id];

const buildColumns = (basis: ValueBasis) =>
  helper.columns(
    GRID_COLUMN_INFO.map((col) =>
      helper.accessor(sortValueOf(col.id, basis), {
        id: col.id,
        sortFn: col.numeric ? 'basic' : (a, b, columnId) => naturalCompare(String(a.getValue(columnId)), String(b.getValue(columnId))),
        sortDescFirst: col.numeric,
        sortUndefined: 'last',
      }),
    ),
  );

/**
 * The column definitions TanStack sorts with, one set for each basis of the value columns (built once, so the table is given the same
 * array for as long as the basis stays). The headings and cells are drawn by the panel from `GRID_COLUMN_INFO` and `rowCells`, so
 * these never change as the view does.
 */
export const GRID_COLUMNS_BY_BASIS = { fair: buildColumns('fair'), mine: buildColumns('mine') } as const;
export const GRID_COLUMNS = GRID_COLUMNS_BY_BASIS.fair;

/**
 * The data array the table is given. TanStack memoizes its row model on the data array's identity alone, so a new
 * `columns` array over the same data re-sorts nothing: switching "Value against" while sorted by a value column would leave the old
 * order until the next push. A copy of the markets per basis (the panel keys it on `[markets, basis]`) is a new array exactly when the
 * markets or the basis change, which makes the table build and sort its rows again.
 */
export function gridData(markets: readonly EventGridMarket[]): EventGridMarket[] {
  return [...markets];
}

/** A row's id is its market's ticker, so the selection and React's keys survive a re-sort. */
export const gridRowId = (m: EventGridMarket): string => m.ticker;

/**
 * The rows in a held order: while the owner is editing a "Mine" cell the grid keeps its order, so a push that would
 * re-sort the rows (by volume, say) can't move the row being edited out from under the keyboard. The rows are put in the order of
 * `held` (their ids at the moment the holding began); a row that wasn't there (a new market) goes last, in the table's own order, and
 * an id no longer there is dropped. With nothing held, the rows are the table's.
 */
export function holdOrder<T extends { id: string }>(rows: readonly T[], held: readonly string[] | null): readonly T[] {
  if (held === null) return rows;
  const place = new Map(held.map((id, i) => [id, i]));
  const kept = rows.filter((r) => place.has(r.id)).sort((a, b) => place.get(a.id)! - place.get(b.id)!);
  return [...kept, ...rows.filter((r) => !place.has(r.id))];
}

// ---- Which event, and which market -------------------------------------------------------------------------------------------

/** What the track record's search box opens (`TrackRecordPanel.tsx`): an event, and the market picked in it. */
export interface GridSource {
  event: string | undefined;
  selected: string | undefined;
}

/** What picking a market in the track record's search box does (with its event, from the `market` reply). */
export function chooseMarket(eventTicker: string, ticker: string): GridSource {
  return { event: eventTicker, selected: ticker };
}

/** The ticker to highlight: the selected market, only when it is one of the event's. */
export function selectedRow(markets: readonly EventGridMarket[], selected: string | undefined): string | undefined {
  return selected !== undefined && markets.some((m) => m.ticker === selected) ? selected : undefined;
}

// ---- The panel's state line -------------------------------------------------------------------------------------------------

export type GridStateLine = { kind: 'none' } | { kind: 'reading' } | { kind: 'refused'; text: string } | { kind: 'failed' } | { kind: 'not-found' };

/** What a refused event says, with the core's words: the tab asks again by itself (`use-event-live.ts`). */
export const refusedWords = (text: string): string => `This event couldn't be read (${text}); improvedbroccoli asks again.`;

/** What the panel draws for the state: the state line, and whether the header and the rows show, the "if none of these" row, and whether the empty-event note shows. */
export interface GridDraw {
  line: GridStateLine;
  header: boolean;
  rows: boolean;
  /** The "if none of these" row, when there is one. */
  noneRow: ReturnType<typeof noneOfTheseRow>;
  emptyNote: boolean;
}

/**
 * What the grid and the ladder draw for their tab's view (undefined while the tab reads its event). An event Kalshi no longer has
 * keeps its earlier read's markets in the view, so that is not drawn: the `not-found` state shows only its line, never the old sums,
 * flag or rows under a warning that the event is gone. Any other state draws whatever the view holds; the "if none of these" row only
 * when the view is `ready` (not while it is reading or has failed).
 */
export function gridDraw(view: EventLiveView | undefined, error = ''): GridDraw {
  const line = stateLine(view, error);
  if (!view || view.state === 'not-found') return { line, header: false, rows: false, noneRow: null, emptyNote: false };
  const ready = view.state === 'ready';
  return {
    line,
    header: ready || view.markets.length > 0,
    rows: view.markets.length > 0,
    noneRow: ready ? noneOfTheseRow(view.coverage, view.arbitrage) : null,
    emptyNote: ready && view.markets.length === 0,
  };
}

/**
 * What the body says above (or instead of) the rows: the event is being read, the core refused it (`error`, its words, while no view is
 * held), it couldn't be read, Kalshi has no such event, or nothing.
 */
export function stateLine(view: EventLiveView | undefined, error = ''): GridStateLine {
  if (!view && error !== '') return { kind: 'refused', text: error };
  if (!view || view.state === 'reading') return { kind: 'reading' };
  if (view.state === 'failed') return { kind: 'failed' };
  if (view.state === 'not-found') return { kind: 'not-found' };
  return { kind: 'none' };
}

// ---- Refresh, per event ------------------------------------------------------------------------------------------------------

/** One event's Refresh: its request is out, or it failed (`text` is the whole note) and `at` is when, in whole Unix seconds. */
export type RefreshEntry = { state: 'out' } | { state: 'failed'; text: string; at: number };

/** Every event's Refresh state, by event ticker, so switching events and back neither loses a request nor sends it twice. An event with none has no entry. */
export type RefreshStates = ReadonlyMap<string, RefreshEntry>;

export const NO_REFRESH: RefreshStates = new Map();

/** The Refresh click: false when this event's request is already out (the button is then off, and a second one is never sent). */
export const canRefresh = (states: RefreshStates, event: string): boolean => states.get(event)?.state !== 'out';

/** This event's request goes out. */
export function refreshStarted(states: RefreshStates, event: string): RefreshStates {
  return new Map(states).set(event, { state: 'out' });
}

/** How a Refresh request ended: cancelled (the request itself was cancelled; a core reset rejects it with a plain error, which is a failure note like any other), refused or unreachable (`text` is the note), or answered with how each read ended. */
export type RefreshResult =
  | { kind: 'cancelled' }
  | { kind: 'failed'; text: string }
  | { kind: 'answer'; portfolio: AccountReadState; positions: AccountReadState };

/**
 * The state after this event's request ended. Only a request that is still out is settled, so a late answer changes nothing else. A
 * refusal says what the core said; an answer says "neither could be read" only when both reads failed (one that failed has its reason
 * on the account line); anything else leaves no note. `nowSec` is the time of the answer, in Unix seconds.
 */
export function refreshSettled(states: RefreshStates, event: string, result: RefreshResult, nowSec: number): RefreshStates {
  if (states.get(event)?.state !== 'out') return states;
  const next = new Map(states);
  if (result.kind === 'failed') next.set(event, { state: 'failed', text: result.text, at: Math.floor(nowSec) });
  else if (result.kind === 'answer' && result.portfolio === 'failed' && result.positions === 'failed') next.set(event, { state: 'failed', text: refreshBothFailedText, at: Math.floor(nowSec) });
  else next.delete(event);
  return next;
}

/**
 * Whether a failure note is out of date: a later push for its event shows both reads `read`, with each read time after the note was set
 * (whole seconds, so a read in the same second as the note doesn't count; the next one does).
 */
export function refreshNoteCleared(entry: RefreshEntry, account: Pick<EventAccount, 'portfolio' | 'positions'> | undefined): boolean {
  if (entry.state !== 'failed' || !account) return false;
  const { portfolio, positions } = account;
  return portfolio.state === 'read' && positions.state === 'read' && portfolio.readAt !== null && positions.readAt !== null && portfolio.readAt > entry.at && positions.readAt > entry.at;
}

/** The states without this event's note, when a push has cleared it (the same map when it hasn't, so React doesn't redraw). */
export function refreshPruned(states: RefreshStates, event: string, account: Pick<EventAccount, 'portfolio' | 'positions'> | undefined): RefreshStates {
  const entry = states.get(event);
  if (!entry || !refreshNoteCleared(entry, account)) return states;
  const next = new Map(states);
  next.delete(event);
  return next;
}

/** What the Refresh button and its note show for an event: whether its request is out, and the note ('' for none). */
export function refreshDraw(states: RefreshStates, event: string | undefined, account: Pick<EventAccount, 'portfolio' | 'positions'> | undefined): { out: boolean; error: string } {
  const entry = event === undefined ? undefined : states.get(event);
  if (!entry) return { out: false, error: '' };
  if (entry.state === 'out') return { out: true, error: '' };
  return { out: false, error: refreshNoteCleared(entry, account) ? '' : entry.text };
}
