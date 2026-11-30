/**
 * The owner's own position in a market, as the ladder and the event grid show it in a tab (docs/screen.md): what is held, and "P&L if it
 * wins", the position's payout if the market resolves YES less what it cost. Pure; `use-owner-positions.ts` brings the account's view.
 *
 * Units: a position in 0.01 contracts (positive YES, negative NO), its cost basis in $0.000001 (without fees; null when absent). A
 * contract pays a dollar, so a YES position of `n` units pays `n * 10000` if the market wins, and a NO position pays nothing then.
 */
import type { AccountPosition, EventLiveView } from '@improvedbroccoli/protocol';
import { moneyText, NONE } from './event-grid-model';
import { contractsText } from './ticket/ticket-model';

/** What the ladder and the grid take to run as a tab of the page (instead of holding their own event, picker and ticket). */
export interface OutcomesTab {
  tabId: string;
  /** The tab's own live view of its event; undefined while it is being read. */
  view: EventLiveView | undefined;
  /** The tab's selected market, highlighted. */
  selected: string | null;
  onSelect(ticker: string): void;
  /** The tab's YES or NO view: a price clicked fills the ticket on this view. */
  quoteSide: 'yes' | 'no';
}

/** $0.000001 paid out for one 0.01-contract unit. */
const MICRO_PER_UNIT = 10_000;

/** What the position pays if the market wins, less its cost, in $0.000001; null when nothing is held or the cost isn't known. */
export function pnlIfWins(p: Pick<AccountPosition, 'position' | 'marketExposure'> | undefined): number | null {
  if (!p || !Number.isSafeInteger(p.position) || p.position === 0) return null;
  if (p.marketExposure === null || !Number.isSafeInteger(p.marketExposure)) return null;
  return (p.position > 0 ? p.position * MICRO_PER_UNIT : 0) - p.marketExposure;
}

export interface OwnerPositionCells {
  /** "YES 3", "NO 2", or the dash. */
  position: string;
  /** The P&L if the market wins, signed: "+$1.50", "−$0.40"; the dash when nothing is held or its cost isn't known. */
  ifWins: string;
  tone: 'up' | 'down' | 'flat';
  /** The hover words for the position cell. */
  title: string;
}

/** The two cells of a market's row; `positions` is null while the account's view isn't read, and a market with no entry has nothing held. */
export function ownerPositionCells(positions: ReadonlyMap<string, AccountPosition> | null, ticker: string): OwnerPositionCells {
  if (positions === null) return { position: NONE, ifWins: NONE, tone: 'flat', title: "Your position isn't read yet." };
  const p = positions.get(ticker);
  if (!p || !Number.isSafeInteger(p.position) || p.position === 0) return { position: NONE, ifWins: NONE, tone: 'flat', title: 'You hold nothing in this market.' };
  const pnl = pnlIfWins(p);
  const side = p.position > 0 ? 'YES' : 'NO';
  return {
    position: `${side} ${contractsText(Math.abs(p.position))}`,
    ifWins: pnl === null ? NONE : moneyText(pnl),
    tone: pnl === null || pnl === 0 ? 'flat' : pnl > 0 ? 'up' : 'down',
    title: pnl === null ? `You hold ${side}; its cost isn't known.` : `You hold ${side}. If this market wins (resolves YES) it pays ${p.position > 0 ? 'its contracts at $1 each' : 'nothing'}, less what it cost.`,
  };
}

/** The account's positions by market. */
export function positionsByTicker(list: readonly AccountPosition[] | null): ReadonlyMap<string, AccountPosition> | null {
  return list === null ? null : new Map(list.map((p) => [p.ticker, p]));
}

/** A key of what a row's two cells show, so a push that leaves them as they were needn't redraw the row. */
export const ownerCellsKey = (c: OwnerPositionCells | null): string => (c === null ? '' : `${c.position}\u0001${c.ifWins}\u0001${c.tone}`);
