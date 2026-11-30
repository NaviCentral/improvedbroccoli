/**
 * The event ladder's logic: the rows of the event in view with their NO prices and probabilities, the next events as compact columns,
 * what the probability chart is asked for, and the guard that keeps an answer for an event no longer in view from ever showing. No
 * React here, so it is tested in Node; `LadderPanel.tsx` draws it.
 *
 * Prices arrive in $0.0001 units, so a dollar is 10000 and a NO price is 10000 minus the YES price it is the other side of.
 */
import { MAX_EVENT_HISTORY_SLOTS, MAX_NEXT_EVENTS, ladderMid, type EventDistribution, type EventGridMarket, type EventHistoryPeriod, type EventLiveView, type EventProbabilitySource, type FairMethod, type NextEvent } from '@improvedbroccoli/protocol';
import { priceText } from './book-format';
import { METHOD_LABELS, probabilityHeading } from './owner-probabilities-model';
import { NONE, probabilityCellText, probabilityHeadNote, reasonPhrase, rowCells, type GridRowCells, type GridSource } from './event-grid-model';
import { zoneOf, type TimeZoneSetting } from './time-format';

/** A dollar, in the $0.0001 units prices come in. */
export const DOLLAR = 10_000;

/** How often the next events and the history are read again while the ladder is open. */
export const REFRESH_MS = 5 * 60 * 1000;

/** A key that comes back into view re-reads only when its last read (answer or failure) is older than this, so coming back to it must not call Kalshi each time. */
export const SHOW_REREAD_MS = 60 * 1000;

// ---- Prices ------------------------------------------------------------------------------------------------------------------

/** The NO price on the other side of a YES price: a NO bid is what a YES ask leaves of a dollar, and the NO ask what a YES bid leaves. Null stays null. */
export const noPrice = (yes: number | null): number | null => (yes === null ? null : DOLLAR - yes);

/**
 * The middle of the bid and the ask, the same everywhere the ladder shows one: the shared rule of `@improvedbroccoli/protocol` (`ladderMid`), which
 * the core's history uses too, so the chart's live point agrees with its bars (the owner's rule of 2026-11-22). In $0.0001 units.
 */
export const midOf = ladderMid;

/** A middle as the percentage text of every price; no middle is the usual dash. */
export const midText = (bid: number | null, ask: number | null): string => priceText(midOf(bid, ask));

/** One market's live middle for the chart: from 0 to 1, or null when it has no middle (see `midOf`). */
export interface LiveMid {
  ticker: string;
  label: string;
  mid: number | null;
}

export function liveMids(markets: readonly EventGridMarket[]): LiveMid[] {
  return markets.map((m) => {
    const mid = midOf(m.yesBid, m.yesAsk);
    return { ticker: m.ticker, label: m.label || m.ticker, mid: mid === null ? null : mid / DOLLAR };
  });
}

// ---- The rows ----------------------------------------------------------------------------------------------------------------

export type LadderColumnId = 'outcome' | 'yesBid' | 'yesBidQty' | 'yesAsk' | 'yesAskQty' | 'noBid' | 'noAsk' | 'last' | 'volume' | 'openInterest' | 'probability';

export interface LadderColumnInfo {
  id: LadderColumnId;
  head: string;
  note: string;
  numeric: boolean;
  /** Read from the live book: dimmed while the book isn't live. */
  fromBook: boolean;
}

export const LADDER_COLUMNS: readonly LadderColumnInfo[] = [
  { id: 'outcome', head: 'Outcome', note: "The market's outcome", numeric: false, fromBook: false },
  { id: 'yesBid', head: 'YES bid', note: 'The best YES bid', numeric: true, fromBook: true },
  { id: 'yesBidQty', head: 'Size', note: 'Contracts at the best YES bid', numeric: true, fromBook: true },
  { id: 'yesAsk', head: 'YES ask', note: 'The best YES ask', numeric: true, fromBook: true },
  { id: 'yesAskQty', head: 'Size', note: 'Contracts at the best YES ask', numeric: true, fromBook: true },
  { id: 'noBid', head: 'NO bid', note: 'The best NO bid: what the best YES ask leaves of a dollar', numeric: true, fromBook: true },
  { id: 'noAsk', head: 'NO ask', note: 'The best NO ask: what the best YES bid leaves of a dollar', numeric: true, fromBook: true },
  { id: 'last', head: 'Last', note: 'The last trade price', numeric: true, fromBook: false },
  { id: 'volume', head: 'Volume', note: 'Contracts traded in this market', numeric: true, fromBook: false },
  { id: 'openInterest', head: 'Open int.', note: 'Open interest: the contracts held open', numeric: true, fromBook: false },
  { id: 'probability', head: 'Prob.', note: "The market's probability: fair when improvedbroccoli can prove the event covers every outcome, the reference price on a threshold event", numeric: true, fromBook: false },
];

/**
 * A column's heading and hover: the probability column's follow the event's source, as the grid's do ("Fair", "Ref."), and read
 * "Prob." with the generic note when there is no source yet.
 */
export function ladderHead(col: LadderColumnInfo, probability: EventProbabilitySource | undefined): { text: string; note: string } {
  if (col.id !== 'probability' || !probability) return { text: col.head, note: col.note };
  return { text: probabilityHeading(probability), note: probabilityHeadNote(probability) };
}

/** What a row shows, as text; the numbers are the grid's own formatting (`rowCells`), so the two panels never disagree on a figure. */
export interface LadderRowCells {
  text: Record<LadderColumnId, string>;
  bookLive: boolean;
  /** Why the book's cells are dimmed (empty when live). */
  bookNote: string;
  /** The exact volume and open interest, for the hover title of the rounded cells. */
  exact: GridRowCells['exact'];
}

export function ladderRowCells(m: EventGridMarket): LadderRowCells {
  const base = rowCells(m);
  return {
    text: {
      outcome: base.text.outcome,
      yesBid: base.text.bid,
      yesBidQty: base.text.bidQty,
      yesAsk: base.text.ask,
      yesAskQty: base.text.askQty,
      noBid: priceText(noPrice(m.yesAsk)),
      noAsk: priceText(noPrice(m.yesBid)),
      last: base.text.last,
      volume: base.text.volume,
      openInterest: base.text.openInterest,
      probability: probabilityCellText(m.probability),
    },
    bookLive: base.bookLive,
    bookNote: base.bookNote,
    exact: base.exact,
  };
}

/** A key of everything a row shows: a push that leaves it the same needn't redraw the row. */
export function ladderCellsKey(c: LadderRowCells): string {
  return [...LADDER_COLUMNS.map((col) => c.text[col.id]), c.bookLive, c.bookNote, c.exact.volume ?? '', c.exact.openInterest ?? ''].join('\u0001');
}

/**
 * The markets in the order of their strikes: ascending by the floor (`strikeLo`; none is the lower open tail, which comes first), then
 * by the cap (`strikeHi`; none is the upper open tail, which comes last). A market with neither bound has no place in that order and
 * follows the ordered ones, in the read's order; when no market has a bound the read's order is kept whole. The sort is stable, so
 * markets with equal bounds keep the read's order too.
 */
export function orderMarkets<T extends { strikeLo: number | null; strikeHi: number | null }>(markets: readonly T[]): T[] {
  const bounded = markets.filter((m) => m.strikeLo !== null || m.strikeHi !== null);
  const unbounded = markets.filter((m) => m.strikeLo === null && m.strikeHi === null);
  const lo = (m: T): number => m.strikeLo ?? -Infinity;
  const hi = (m: T): number => m.strikeHi ?? Infinity;
  // Not a subtraction: two infinities of the same sign would give NaN.
  const cmp = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);
  bounded.sort((a, b) => cmp(lo(a), lo(b)) || cmp(hi(a), hi(b)));
  return [...bounded, ...unbounded];
}

/** Why the probability column is blank, as a note above the table; null when there are probabilities (their source is in the heading's hover note). */
export function probabilityNote(source: EventProbabilitySource): string | null {
  return source.kind === 'none' ? `No probabilities: ${reasonPhrase(source.reason)}.` : null;
}

/**
 * The method the distribution was drawn from when it isn't the event's own, else null. Only the worst-case method differs: it is a
 * per-side bound for trading, not a forecast, so the distribution of the outcome comes from the power method instead.
 */
export function distributionOtherMethod(source: EventProbabilitySource, distribution: EventDistribution | undefined): FairMethod | null {
  if (source.kind !== 'fair' || distribution?.kind !== 'value' || distribution.method === undefined) return null;
  return distribution.method === source.method ? null : distribution.method;
}

/** What the distribution's header says its probabilities are: "fair, power method", with a bracket when that isn't the event's own method. */
export function distributionSourceText(source: EventProbabilitySource, distribution: EventDistribution): string | null {
  if (source.kind === 'reference') return 'reference prices, margin not removed';
  if (source.kind !== 'fair') return null;
  const other = distributionOtherMethod(source, distribution);
  if (other === null) return `fair, ${METHOD_LABELS[source.method].toLowerCase()} method`;
  const own = METHOD_LABELS[source.method].toLowerCase();
  return `fair, ${METHOD_LABELS[other].toLowerCase()} method (${source.method === 'worst-case' ? `${own} is a per-side bound` : `the event's ${own} method isn't used here`})`;
}

/** What the heading's hover note says about where the probabilities come from; with the distribution, also which method it was drawn from when that differs. */
export function probabilitySourceNote(source: EventProbabilitySource, distribution?: EventDistribution): string {
  // The event's own method, not always power.
  if (source.kind === 'fair') {
    const other = distributionOtherMethod(source, distribution);
    const own = METHOD_LABELS[source.method].toLowerCase();
    const aside = other === null ? '' : source.method === 'worst-case' ? ` The distribution below uses the ${METHOD_LABELS[other].toLowerCase()} method instead: ${own} is a per-side bound for trading, not a forecast.` : ` The distribution below uses the ${METHOD_LABELS[other].toLowerCase()} method.`;
    return `Fair probabilities: the prices with the overround removed by the ${own} method, on an event proven to cover every outcome.${aside}`;
  }
  if (source.kind === 'reference') return "Reference prices: each strike's own price, with no margin removed.";
  return 'No probabilities for this event.';
}

// ---- The next events ---------------------------------------------------------------------------------------------------------

/**
 * Which next events to show: not the event in view (the core is asked to leave it out, and this keeps it out if it didn't), each
 * event once (the two lists the core reads can overlap), in the core's order (earliest close first), at most `limit`.
 */
export function nextEventsToShow(events: readonly NextEvent[], eventInView: string | undefined, limit: number = MAX_NEXT_EVENTS): NextEvent[] {
  const seen = new Set<string>();
  const out: NextEvent[] = [];
  for (const e of events) {
    if (e.eventTicker === eventInView || seen.has(e.eventTicker)) continue;
    seen.add(e.eventTicker);
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * A close time short, in the app's time zone setting: "Nov 12, 3:30 PM", and with the year ("Mar 19, 2028, 6:33 PM") when it differs
 * from the current year in that zone. `nowMs` is the current time, a parameter so tests can pin it.
 */
export function closeText(closeTs: number | null, zone: TimeZoneSetting = 'local', nowMs: number = Date.now()): string {
  if (closeTs === null) return NONE;
  const timeZone = zoneOf(zone);
  const at = new Date(closeTs * 1000);
  const yearIn = (d: Date): string => d.toLocaleString('en-US', { timeZone, year: 'numeric' });
  const sameYear = yearIn(at) === yearIn(new Date(nowMs));
  return at.toLocaleString('en-US', { timeZone, ...(sameYear ? {} : { year: 'numeric' as const }), month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export interface NextEventColumn {
  eventTicker: string;
  /** The sub-title, else the title, else the ticker. */
  heading: string;
  closes: string;
  /** Listed but not yet open: the column says so. */
  notYetOpen: boolean;
  markets: { ticker: string; label: string; mid: string }[];
  /** How many of the event's markets Kalshi listed that improvedbroccoli couldn't read (a hover note). */
  skipped: number;
}

export function nextEventColumn(e: NextEvent, zone: TimeZoneSetting = 'local', nowMs: number = Date.now()): NextEventColumn {
  return {
    eventTicker: e.eventTicker,
    heading: e.subTitle || e.title || e.eventTicker,
    closes: closeText(e.closeTs, zone, nowMs),
    notYetOpen: e.listed === 'unopened',
    // In the strike order of the rows, so a column reads the same way down as the table does.
    markets: orderMarkets(e.markets).map((m) => ({ ticker: m.ticker, label: m.label || m.ticker, mid: midText(m.yesBid, m.yesAsk) })),
    skipped: e.skipped,
  };
}

/**
 * The market to select when an event is opened from a next-event column: the one with the highest middle (by `midOf`; a tie goes to
 * the first by strike), or the first by strike when none has a middle. Undefined for an event with no markets.
 */
export function favouriteMarket(markets: readonly NextEvent['markets'][number][]): string | undefined {
  const ordered = orderMarkets(markets);
  let best: { ticker: string; mid: number } | undefined;
  for (const m of ordered) {
    const mid = midOf(m.yesBid, m.yesAsk);
    if (mid !== null && (best === undefined || mid > best.mid)) best = { ticker: m.ticker, mid };
  }
  return best?.ticker ?? ordered[0]?.ticker;
}

/**
 * What clicking a next event does: the view's event becomes that event, with its favourite market selected. An event with no markets
 * has none to select, so the selection is cleared.
 */
export function chooseEvent(next: Pick<NextEvent, 'eventTicker' | 'markets'>): GridSource {
  return { event: next.eventTicker, selected: favouriteMarket(next.markets) };
}

/** What the next-events read is asked to come after: the event in view's earliest market close, or null when none has one. */
export function afterTsOf(markets: readonly Pick<EventGridMarket, 'closeTs'>[]): number | null {
  return earliest(markets.map((m) => m.closeTs));
}

// ---- The history request -----------------------------------------------------------------------------------------------------

/** The part of a market the request is planned from. */
type Timed = Pick<EventGridMarket, 'openTs' | 'closeTs'>;

const earliest = (values: (number | null)[]): number | null => {
  const some = values.filter((v): v is number => v !== null);
  return some.length === 0 ? null : Math.min(...some);
};

export interface HistoryRange {
  periodMinutes: EventHistoryPeriod;
  fromTs: number;
  toTs: number;
}

/**
 * What the probability chart's history read asks for, or null when there is nothing to ask: no market, or markets that have not
 * opened yet.
 *
 * It ends now and starts at the earliest market's open time, moved back to the period's grid so that the slots end where the chart's
 * live slot does (an open time mid-period would put every slot end off the grid), but never earlier than the first slot that keeps the
 * read to `MAX_EVENT_HISTORY_SLOTS` (that slot is on the grid too, so the count holds however the core aligns its slots).
 *
 * The bars are 1-minute when the event's earliest close is within a day of `nowSec` (or has passed), hourly otherwise or when no market
 * has a close. Kalshi cuts an answer at 5,000 bars across all the markets, so when 1-minute bars for the whole range would be more than
 * that (slots times markets), the read uses hourly bars instead and keeps the whole window.
 *
 * `period` overrides that choice of bar size (the event tab's outcomes chart follows its candle chart's interval instead); the range's
 * rule is the same.
 */
export function historyRange(markets: readonly Timed[], nowSec: number, period?: EventHistoryPeriod): HistoryRange | null {
  if (markets.length === 0) return null;
  const toTs = Math.floor(nowSec);
  const open = earliest(markets.map((m) => m.openTs));
  if (open !== null && open >= toTs) return null;
  const periodMinutes = period ?? historyPeriod(markets, nowSec);
  const fromTs = historyStart(open, toTs, periodMinutes);
  return fromTs < toTs ? { periodMinutes, fromTs, toTs } : null;
}

/** Where a read for `periodMinutes` starts: the open time moved back to the period's grid, but never before the first slot that keeps the read to the cap. */
function historyStart(open: number | null, toTs: number, periodMinutes: EventHistoryPeriod): number {
  const slot = periodMinutes * 60;
  const capFrom = Math.ceil((toTs - MAX_EVENT_HISTORY_SLOTS * slot) / slot) * slot;
  return open === null ? capFrom : Math.max(Math.floor(open / slot) * slot, capFrom);
}

/**
 * The bar size `historyRange` reads with (see there for the rule). It is its own function so that the panel can name the period of an
 * event whose range is null (not opened yet, so nothing is read) by the same rule: one that closes within a day is a 1-minute event.
 */
export function historyPeriod(markets: readonly Timed[], nowSec: number): EventHistoryPeriod {
  const toTs = Math.floor(nowSec);
  const close = earliest(markets.map((m) => m.closeTs));
  if (close === null || close - toTs > 86_400) return 60;
  const open = earliest(markets.map((m) => m.openTs));
  return Math.ceil((toTs - historyStart(open, toTs, 1)) / 60) * markets.length > MAX_EVENT_HISTORY_SLOTS ? 60 : 1;
}

/** The chart's kind follows the event: stacked areas when its outcomes exclude one another, one line per market otherwise. */
export const chartKind = (mutuallyExclusive: boolean | null): 'stacked' | 'lines' => (mutuallyExclusive === true ? 'stacked' : 'lines');

/**
 * What the history and next-event reads are keyed by: the event and its series, once the push has said both for this event. Without
 * a key (nothing read yet, the push for another event, an event Kalshi doesn't have) nothing is asked.
 */
export function readKey(view: Pick<EventLiveView, 'eventTicker' | 'seriesTicker' | 'state'> | undefined, event: string | undefined): string | undefined {
  if (!view || event === undefined || view.eventTicker !== event || view.state === 'not-found' || !view.seriesTicker) return undefined;
  return `${event}|${view.seriesTicker}`;
}

/** What the history read is keyed by: as `readKey`, and nothing for an event with no markets, which has no history to ask for (the next events still use `readKey`). */
export function historyKey(view: Pick<EventLiveView, 'eventTicker' | 'seriesTicker' | 'state' | 'markets'> | undefined, event: string | undefined): string | undefined {
  return view && view.markets.length === 0 ? undefined : readKey(view, event);
}

/** When a read for `key` last ended, as an answer or as a failure (a read cancelled by a key change, an unmount or a reset is neither, and is not recorded). */
export interface LastRead {
  key: string;
  at: number;
}

/**
 * Whether a read is due when a key comes into view: at once for a new key or one never read, else once the last read is old. A
 * failed read counts as much as an answer: while Kalshi keeps failing, each return to a key would otherwise read again.
 */
export function readDue(lastRead: LastRead | undefined, key: string, nowMs: number): boolean {
  return lastRead === undefined || lastRead.key !== key || nowMs - lastRead.at > SHOW_REREAD_MS;
}

// ---- The stale-answer guard --------------------------------------------------------------------------------------------------

/** A read's last answer (or error) and the key it was read for. */
export interface Held<T> {
  key: string | undefined;
  value: T | undefined;
  error: string;
}

export const emptyHeld = <T>(key: string | undefined): Held<T> => ({ key, value: undefined, error: '' });

/**
 * What a held answer shows under the key in view now: the answer only when it was read for that key, otherwise nothing. The panel
 * reads through this on every render, so the answer for the event before is never shown, even for the one render before the effect
 * that clears it has run.
 */
export function heldFor<T>(held: Held<T>, key: string | undefined): { value: T | undefined; error: string } {
  return key !== undefined && held.key === key ? { value: held.value, error: held.error } : { value: undefined, error: '' };
}

/**
 * The state after an answer or an error comes in for `answeredKey`: dropped (the same state returned) unless that is still the key in
 * view. An error keeps the earlier answer for the same key, which still describes the event in view, and records the message; an
 * answer clears the error.
 */
export function landed<T>(held: Held<T>, answeredKey: string, inViewKey: string | undefined, result: { value: T } | { error: string }): Held<T> {
  if (answeredKey !== inViewKey) return held;
  if ('error' in result) return { key: answeredKey, value: held.key === answeredKey ? held.value : undefined, error: result.error };
  return { key: answeredKey, value: result.value, error: '' };
}
