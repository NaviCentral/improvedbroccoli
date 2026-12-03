/**
 * The owner's open perps position as the perp chart draws it (docs/plan.md, the chart-first window's gate: the owner "sees their Kalshi
 * position on it"). Pure, so it is tested in Node. From the shared account view (read-only; the app places no orders, decision 53): one
 * line per subaccount's position in the chart's ticker, in the view's order, at its entry as the underlying's price (the chart's values).
 * None without the market's spec or a readable list; an entry with no position, no usable entry price or a malformed field is skipped.
 */
import type { AccountView } from '@improvedbroccoli/protocol';
import { formatContracts, formatUnderlying, underlyingPrice, type PerpPriceSpec } from './perp-price';

export interface PositionLine {
  /** `ticker:subaccount`. */
  key: string;
  /** The entry as the underlying's price. */
  price: number;
  side: 'long' | 'short';
  /** The line's title on the plot: "Long 0.05". */
  title: string;
  /** The line in words over the plot: "Long 0.05 at 95,012.00". */
  label: string;
}

export function perpPositionLines(view: AccountView | undefined, ticker: string, spec: PerpPriceSpec | null): PositionLine[] {
  const list: unknown = view?.perpPositions;
  if (spec === null || !Array.isArray(list)) return [];
  const lines: PositionLine[] = [];
  for (const p of list) {
    if (typeof p !== 'object' || p === null || p.ticker !== ticker || !Number.isSafeInteger(p.subaccount) || !Number.isSafeInteger(p.position) || p.position === 0) continue;
    const price = underlyingPrice(p.entryPrice, spec);
    if (price === null) continue;
    const side = p.position > 0 ? 'long' : 'short';
    const title = `${side === 'long' ? 'Long' : 'Short'} ${formatContracts(Math.abs(p.position))}`;
    lines.push({ key: `${ticker}:${p.subaccount}`, price, side, title, label: `${title} at ${formatUnderlying(p.entryPrice, spec)}` });
  }
  return lines;
}
