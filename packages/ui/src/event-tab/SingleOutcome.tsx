/**
 * The Outcomes section of an event with one market (docs/screen.md, "Event types"): a one-row table of the market's prices with the
 * owner's position and its P&L (Kenning's decision 46: marked at the price it could be closed at now, less its cost; "—" with no bid).
 * Prices are $0.0001 units as the grid's; the position's size is 0.01 contracts.
 */
import type { AccountPosition, EventGridMarket } from '@improvedbroccoli/protocol';
import table from '../controls/table.module.css';
import { priceText } from '../book-format';
import { statusText } from '../live-market-state';
import { contractsText } from '../ticket/ticket-model';
import { SideWords, StatusWord } from '../theme/semantic';
import s from './EventTab.module.css';
import { pnlText, tabPnl, valuedMarkets } from './tab-pnl';

export interface SingleOutcomeProps {
  market: EventGridMarket;
  /** The owner's position in this market (undefined: none held); ignored while `positionsKnown` is false. */
  position: AccountPosition | undefined;
  /** False while the account's positions can't be read: the position and P&L show a dash, never "none". */
  positionsKnown: boolean;
  selected: boolean;
  onSelect(ticker: string): void;
}

function positionWords(position: AccountPosition | undefined, known: boolean): string {
  if (!known) return '—';
  if (!position || position.position === 0) return 'none';
  return `${position.position > 0 ? 'YES' : 'NO'} ${contractsText(Math.abs(position.position))}`;
}

export function SingleOutcome({ market, position, positionsKnown, selected, onSelect }: SingleOutcomeProps) {
  const held = positionsKnown && position !== undefined && position.position !== 0;
  // Valued only while the market is active (Kenning's decision 59).
  const pnl = held ? tabPnl([position], valuedMarkets([market])).pnlMicro : null;
  const tone = pnl === null || pnl === 0 ? '' : pnl > 0 ? table.up : table.down;
  const status = statusText({ status: market.status, result: market.result });
  return (
    <table className={table.table} data-testid="single-outcome">
      <thead>
        <tr>
          <th className={table.head}>Outcome</th>
          <th className={`${table.head} ${table.num}`}>Bid</th>
          <th className={`${table.head} ${table.num}`}>Ask</th>
          <th className={`${table.head} ${table.num}`}>Last</th>
          <th className={`${table.head} ${table.num}`}>Position</th>
          <th className={`${table.head} ${table.num}`}>P&amp;L</th>
        </tr>
      </thead>
      <tbody>
        <tr
          className={`${table.row} ${table.clickable} ${selected ? table.selected : ''}`}
          data-selected={selected ? 'true' : undefined}
          data-testid={`outcome-row-${market.ticker}`}
          onClick={() => onSelect(market.ticker)}
        >
          <td className={`${table.cell} ${s.singleName}`} title={market.ticker}>
            {market.label || market.ticker}
            <span className={s.singleStatus}>
              <StatusWord word={status} />
            </span>
          </td>
          <td className={`${table.cell} ${table.num}`}>{priceText(market.yesBid)}</td>
          <td className={`${table.cell} ${table.num}`}>{priceText(market.yesAsk)}</td>
          <td className={`${table.cell} ${table.num}`}>{priceText(market.last)}</td>
          <td className={`${table.cell} ${table.num}`} data-testid="single-position">
            <SideWords text={positionWords(position, positionsKnown)} />
          </td>
          <td className={`${table.cell} ${table.num} ${tone}`} data-testid="single-pnl">
            {held ? pnlText(pnl) : '—'}
          </td>
        </tr>
      </tbody>
    </table>
  );
}
