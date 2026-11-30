/**
 * An event tab's contracts and P&L for the tab strip (Kenning's decision 46, point 2): each open position marked at the price it could be closed
 * at now, less what it cost. A YES position is marked at the YES bid, a NO position at the NO bid (1 minus the YES ask); a held market
 * with no such bid, or with no known cost, makes the tab's P&L null ("—"), never a guess.
 *
 * Units, as the account panel's: a position is signed 0.01 contracts (YES positive), a price is $0.0001 (1 to 9999, anything else is no
 * price), `marketExposure` (the cost without fees) is $0.000001. A position of p hundredths at a price of q ten-thousandths is worth
 * p/100 × q/10000 dollars, which is exactly p × q micro-dollars. Pure: it reads only its arguments, and only the markets listed (the
 * event's) count, so a position in another event's market is ignored.
 */
import type { AccountPosition } from '@improvedbroccoli/protocol';
import type { TabSummary } from '../shell/tab-registry';
import { dollarsDown, dollarsUp } from '../ticket/ticket-model';
import { MINUS } from '../theme/numbers';

/** A price in $0.0001 units that is a real price (a whole number from 1 to 9999), else null: $0 and $1 are Kalshi's empty-side placeholders. */
function realPrice(units: number | null): number | null {
  return typeof units === 'number' && Number.isInteger(units) && units >= 1 && units <= 9999 ? units : null;
}

/**
 * The markets as a position may be valued at them (Kenning's decision 59): a market that isn't active (paused, closed, settling) has no bid or
 * ask here, so a position in it reads "—" on every screen, as the Account tab's `usableQuote` already has it.
 */
export function valuedMarkets<T extends { status: string; yesBid: number | null; yesAsk: number | null }>(markets: readonly T[]): T[] {
  return markets.map((m) => (m.status === 'active' ? m : { ...m, yesBid: null, yesAsk: null }));
}

/**
 * `yes` and `no`: the YES and the NO positions held in the listed markets, each summed in whole contracts (150 hundredths is 1.5) and not
 * netted against each other: both can be held across markets.
 * `pnlMicro`: the sum of each held position's closing value less its cost, null when any held market has no closing bid or no cost.
 * `stale` is false here: the tab knows whether its prices are live, and sets it.
 */
export function tabPnl(positions: AccountPosition[], markets: { ticker: string; yesBid: number | null; yesAsk: number | null }[]): TabSummary {
  const quotes = new Map(markets.map((m) => [m.ticker, m]));
  let yesHundredths = 0;
  let noHundredths = 0;
  let pnl: number | null = 0;
  for (const p of positions) {
    const market = quotes.get(p.ticker);
    if (!market || !Number.isFinite(p.position) || p.position === 0) continue;
    const yes = p.position > 0;
    if (yes) yesHundredths += p.position;
    else noHundredths -= p.position;
    const yesAsk = realPrice(market.yesAsk);
    const bid = yes ? realPrice(market.yesBid) : yesAsk === null ? null : 10_000 - yesAsk;
    if (pnl === null) continue;
    if (bid === null || p.marketExposure === null || !Number.isFinite(p.marketExposure)) {
      pnl = null;
      continue;
    }
    pnl += Math.abs(p.position) * bid - p.marketExposure;
  }
  return { yes: yesHundredths / 100, no: noHundredths / 100, pnlMicro: pnl, stale: false };
}

/** A P&L in $0.000001 units as signed dollars to the cent: a gain rounded down, a loss rounded up, so it never reads better than it is; "—" for none. */
export function pnlText(micro: number | null): string {
  if (micro === null || !Number.isSafeInteger(micro)) return '—';
  if (micro >= 0) return `+${dollarsDown(micro)}`;
  return `${MINUS}${dollarsUp(-micro)}`;
}
