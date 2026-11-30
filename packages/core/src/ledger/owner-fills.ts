/**
 * The owner's fills as the page's chart shows them (a read of the ledger's fills, nothing written): markers in the terms of the side the
 * owner bought or sold. Account data: it goes to the owner's page and is never logged.
 *
 * Kalshi reports a fill on the YES book: `outcomeSide` yes is a bid (the YES price is what was paid for YES), no an ask (what was paid for NO
 * is 1 less the YES price). The YES position (signed) before a fill is `postPosition` less the fill's own change, or, for a fill without
 * `postPosition` (Kalshi's REST fills carry none), the previous fill's `postPosition`, or else the next fill's `postPosition` less that
 * fill's own change (the neighbours are of the same account and market, in the read's order); with none known the fill is a buy of its
 * outcome side. A fill is a BUY of its outcome side unless it reduced a position of the other side, when it is a SELL of the side that was
 * held: a YES ask against a YES position sells YES at the YES price; a YES bid against a NO position sells NO at 1 less the YES price. A
 * fill that crosses zero is two markers: a sell of the side held for the part that closes it, then a buy of the other side for the rest.
 */
import { MAX_OWNER_FILLS, type OwnerFill } from '@improvedbroccoli/protocol';
import type { PrivateFill } from '../live/private-messages';

/** $1 in $0.0001 units. */
const DOLLAR = 10_000;

/** The YES position's change by a fill: a YES bid adds, a YES ask (the NO side's fill) takes away. */
const deltaOf = (f: PrivateFill): number => (f.outcomeSide === 'yes' ? f.count : -f.count);

/**
 * One fill as markers (none when a marker's price is not 1 to 9999 or the count is not above 0), given the YES position before it (undefined
 * when not known: a buy of its outcome side). A fill gives two when it crossed zero.
 */
export function ownerFillsOf(f: PrivateFill, before?: number): OwnerFill[] {
  if (!(f.count > 0)) return [];
  const ts = Math.floor(f.tsMs / 1000);
  const delta = deltaOf(f);
  const marker = (side: 'yes' | 'no', action: 'buy' | 'sell', count: number): OwnerFill[] => {
    const price = side === 'yes' ? f.yesPrice : DOLLAR - f.yesPrice;
    return Number.isInteger(price) && price >= 1 && price <= 9999 && count > 0 ? [{ ts, side, action, price, count }] : [];
  };
  const reducing = before !== undefined && ((delta < 0 && before > 0) || (delta > 0 && before < 0));
  if (!reducing) return marker(f.outcomeSide, 'buy', f.count);
  // Reducing: the side that was held is the side sold (a YES ask sells YES; a YES bid sells NO).
  const held: 'yes' | 'no' = delta < 0 ? 'yes' : 'no';
  const closing = Math.min(Math.abs(before), f.count);
  const rest = f.count - closing;
  return [...marker(held, 'sell', closing), ...(rest > 0 ? marker(f.outcomeSide, 'buy', rest) : [])];
}

/**
 * The page's answer for a market's fills: `read` is the ledger's read of the market's fills (one account) at or after a time in ms, oldest
 * first (the limit is the read's). Fills that make no marker are skipped.
 */
export async function readOwnerFills(
  read: (ticker: string, fromMs: number, limit: number) => Promise<PrivateFill[]>,
  ticker: string,
  fromTs: number,
): Promise<OwnerFill[]> {
  const fills = await read(ticker, fromTs * 1000, MAX_OWNER_FILLS);
  const same = (a: PrivateFill, b: PrivateFill): boolean => a.ticker === b.ticker && (a.subaccount ?? 0) === (b.subaccount ?? 0);
  const out: OwnerFill[] = [];
  fills.forEach((f, i) => {
    let before: number | undefined;
    if (f.postPosition !== undefined) before = f.postPosition - deltaOf(f);
    else {
      const prev = fills[i - 1];
      const next = fills[i + 1];
      if (prev && same(prev, f) && prev.postPosition !== undefined) before = prev.postPosition;
      else if (next && same(next, f) && next.postPosition !== undefined) before = next.postPosition - deltaOf(next);
    }
    out.push(...ownerFillsOf(f, before));
  });
  return out;
}
