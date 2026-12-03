/**
 * What the Account tab's positions table shows beside a position's cost: the bid on the side held, its value and its unrealised P&L
 * (Kenning's decisions 46 and 54; a guarded path, on the money path's screen). There is no rule of its own here: the marking is `tabPnl`'s (the event
 * tab's), called for one position. A YES held is valued at the YES bid, a NO at the NO bid (1 minus the YES ask), in whole numbers of
 * micro-dollars, so the value is exact; the P&L is the value less the cost. No bid on the held side, no cost, or prices that aren't live
 * give "—", never a guess. Texts: the value rounds down, a gain rounds down and a loss up (`pnlText`), the bid is a price as the box shows it.
 * `positionTotals` is the compact panel's total row (the side panel's Account section; the owner's ask, 2026-11-25, for the event tab's
 * former "This event"): the lines' own figures summed, nothing marked anew. `ifWinsText` is its "If YES" column (the same ask): the
 * grid's own figure (`pnlIfWins`) and text (`moneyText`).
 */
import { tabPnl, pnlText } from '../event-tab/tab-pnl';
import { moneyText } from '../event-grid-model';
import { pnlIfWins } from '../owner-position';
import { priceText } from '../live-market-state';
import { dollarsDown, dollarsUp } from '../money-text';
import type { PositionRow } from './account-model';

export const NO_MARK = '—';

/** The market's bid and ask on the YES side, in $0.0001 (what a live quote holds). */
export interface BidQuote {
  yesBid: number | null;
  yesAsk: number | null;
}

export interface PositionMarks {
  bid: string;
  value: string;
  pnl: string;
}

const NONE: PositionMarks = { bid: NO_MARK, value: NO_MARK, pnl: NO_MARK };

type MarkedRow = Pick<PositionRow, 'ticker' | 'signed' | 'costMicro'>;

/** The value and the P&L in $0.000001 behind the texts: null where a text is "—" (no quote, no bid on the side held, no cost). */
function markMicros(row: MarkedRow, quote: BidQuote | undefined): { valueMicro: number | null; pnlMicro: number | null } {
  if (quote === undefined || row.ticker === null) return { valueMicro: null, pnlMicro: null };
  const quotes = [{ ticker: row.ticker, yesBid: quote.yesBid, yesAsk: quote.yesAsk }];
  // The value is the marking with a cost of nothing; the P&L is the same marking less the cost, as the tab's own.
  const valueMicro = tabPnl([{ ticker: row.ticker, position: row.signed, marketExposure: 0 }], quotes).pnlMicro;
  if (valueMicro === null) return { valueMicro: null, pnlMicro: null };
  const pnlMicro = row.costMicro === null ? null : tabPnl([{ ticker: row.ticker, position: row.signed, marketExposure: row.costMicro }], quotes).pnlMicro;
  return { valueMicro, pnlMicro };
}

/** `quote` is the market's live quote, or undefined when it isn't subscribed or isn't live now: then all three are "—". */
export function positionMarks(row: MarkedRow, quote: BidQuote | undefined): PositionMarks {
  const { valueMicro, pnlMicro } = markMicros(row, quote);
  if (valueMicro === null) return NONE;
  // The bid is the value over the contracts held (both exact integers in 0.0001 and 0.01 units).
  const bid = Math.round(valueMicro / Math.abs(row.signed));
  return { bid: priceText(bid), value: dollarsDown(valueMicro), pnl: pnlText(pnlMicro) };
}

/**
 * The compact panel's total row: the lines' cost, value and P&L, each summed exactly from the lines' own figures and shown as a line's is
 * (the cost rounded up, the value down, a gain down and a loss up). A sum is "—" when any line's figure is: never a total of part of the
 * lines.
 * `quote` is undefined for a line not valued now (as `positionMarks` takes it).
 */
export function positionTotals(lines: readonly { row: MarkedRow; quote: BidQuote | undefined }[]): { cost: string; value: string; pnl: string } {
  const sum = (xs: readonly (number | null)[]): number | null => (xs.some((x) => x === null) ? null : xs.reduce<number>((a, x) => a + (x as number), 0));
  const marks = lines.map((l) => markMicros(l.row, l.quote));
  const cost = sum(lines.map((l) => l.row.costMicro));
  const value = sum(marks.map((m) => m.valueMicro));
  return { cost: cost === null ? NO_MARK : dollarsUp(cost), value: value === null ? NO_MARK : dollarsDown(value), pnl: pnlText(sum(marks.map((m) => m.pnlMicro))) };
}

/** The position's P&L if its market resolves YES (YES shares pay $1 each, NO shares nothing), less its cost: the grid's "P&L if it wins",
 *  figure and text; "—" when the cost isn't known. It doesn't depend on a bid, so it shows whether or not prices are live. */
export function ifWinsText(row: Pick<PositionRow, 'signed' | 'costMicro'>): string {
  const micro = pnlIfWins({ position: row.signed, marketExposure: row.costMicro });
  return micro === null ? NO_MARK : moneyText(micro);
}

/** Its total (the owner's choice, 2026-11-25): the one market's figure when one is held; blank with several, since only one market of
 *  an event can win and the rows' figures add up to no outcome that can happen. */
export function ifWinsTotal(rows: readonly Pick<PositionRow, 'signed' | 'costMicro'>[]): string {
  return rows.length === 1 ? ifWinsText(rows[0]!) : '';
}
