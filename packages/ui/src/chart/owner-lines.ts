/**
 * The owner's resting orders and position on the event chart (docs/plan.md, "Orders from the chart (events), in detail", step 6; display
 * only). Pure, so it is tested in Node; `CandleChart.tsx` draws each line it returns as a price line on the candle series.
 *
 * The input is the account view the event tab already holds (`AccountView`: improvedbroccoli's open orders, the orders placed elsewhere and
 * the positions, each list null when it can't be read). Units are the account panel's: a price is $0.0001 (1 to 9999), a count and a
 * position 0.01 contracts (a position positive for YES), a cost $0.000001. The lines:
 *
 * - **An order is a line at its price in the view's terms,** as the candles are: in YES terms a YES buy is a bid and a YES sell an ask
 *   (a NO buy at p is a YES ask at 100% less p, a NO sell a YES bid there), and the NO view mirrors it (a YES bid at p is a NO ask at
 *   100% less p), so its colour is the chart's bid or ask line's. It is labelled with that side and its count ("Bid 1", "Ask 2.5"); one
 *   placed elsewhere adds "elsewhere" (it is cancelled on Kalshi's site). Orders of the same side, kind and price are one line with their
 *   counts summed, as two labels at one price would be unreadable.
 * - **The position is a line at its average price** (its cost over its size, in its own side's terms, then in the view's), labelled with
 *   its size, side and average in its own terms ("Position 2 NO @ 30¢"), so a NO position on the YES view (at 70%) still reads as bought
 *   at 30¢.
 * - **Nothing for what has no readable price:** an entry of another market, a malformed one, a price outside 1 to 9999, a count of 0, a
 *   flat position or one with no known cost, and an average outside 1 to 9999 (off the chart's 0 to 100%).
 *
 * The lines come top to bottom (highest price first), the position before an order at the same price.
 */
import type { AccountOrder, AccountOtherOrder, AccountPosition } from '@improvedbroccoli/protocol';
import { centsText, contractsText } from '../ticket/ticket-model';
import { formatScalePercent } from './candle-model';

/** What the event tab passes: the account view's lists, each null when it can't be read. */
export interface OwnerOrders {
  orders: readonly AccountOrder[] | null;
  elsewhere: readonly AccountOtherOrder[] | null;
  positions: readonly AccountPosition[] | null;
}

export interface OwnerLine {
  /** Stable while the line stands for the same thing, so the view moves or relabels a line rather than drawing it again. */
  key: string;
  /** In percent of the view, 0 to 100. */
  price: number;
  /** The bid's or the ask's colour, or the position's neutral one. */
  tone: 'bid' | 'ask' | 'position';
  /** Placed elsewhere (no key in improvedbroccoli: read-only). */
  elsewhere: boolean;
  /** The label beside the line: "Bid 1", "Ask 2 · elsewhere", "Position 1 YES @ 40¢". */
  title: string;
  /** The label with its price, for the chart's accessible list: "Bid 1 at 25%". */
  text: string;
  /**
   * The keys of improvedbroccoli's own orders the line stands for (step 6: a drag moves the one order of a line, its cross cancels them all); none for a line
   * of orders placed elsewhere (improvedbroccoli holds no key for them) and none for the position.
   */
  orderKeys: string[];
}

const UNITS = 10_000;

/** A whole price in $0.0001 units from 1 to 9999, else null. */
const priceOf = (p: unknown): number | null => (typeof p === 'number' && Number.isSafeInteger(p) && p >= 1 && p < UNITS ? p : null);

/** The order's side and price in the view's terms, or null for an entry that is not a whole order. */
function orderPlace(o: { side?: unknown; action?: unknown; price?: unknown }, view: 'yes' | 'no'): { tone: 'bid' | 'ask'; units: number } | null {
  const price = priceOf(o.price);
  if (price === null || (o.side !== 'yes' && o.side !== 'no') || (o.action !== 'buy' && o.action !== 'sell')) return null;
  const yesBid = (o.side === 'yes') === (o.action === 'buy');
  const yesUnits = o.side === 'yes' ? price : UNITS - price;
  if (view === 'yes') return { tone: yesBid ? 'bid' : 'ask', units: yesUnits };
  return { tone: yesBid ? 'ask' : 'bid', units: UNITS - yesUnits };
}

const line = (key: string, units: number, tone: OwnerLine['tone'], elsewhere: boolean, title: string, orderKeys: string[] = []): OwnerLine => {
  const price = units / 100;
  return { key, price, tone, elsewhere, title, text: `${title} at ${formatScalePercent(price)}`, orderKeys };
};

/** The lines for `ticker`'s market on the `view` chart; none without a market or an account view. */
export function ownerLines(ticker: string | null, view: 'yes' | 'no', owner: OwnerOrders | null | undefined): OwnerLine[] {
  if (ticker === null || !owner) return [];
  const out: OwnerLine[] = [];

  const pos = owner.positions?.find((p) => p?.ticker === ticker);
  if (pos && Number.isSafeInteger(pos.position) && pos.position !== 0 && Number.isSafeInteger(pos.marketExposure) && (pos.marketExposure as number) >= 0) {
    const size = Math.abs(pos.position);
    // Hundredths × $0.0001 is exactly $0.000001 (tab-pnl.ts), so the cost over the size is the average in $0.0001 of the position's own side.
    const average = (pos.marketExposure as number) / size;
    if (average >= 1 && average <= UNITS - 1) {
      const yes = pos.position > 0;
      const units = yes === (view === 'yes') ? average : UNITS - average;
      out.push(line('position', units, 'position', false, `Position ${contractsText(size)} ${yes ? 'YES' : 'NO'} @ ${centsText(Math.round(average))}`));
    }
  }

  // Each order adds its count to the line of its side, kind and price.
  const sums = new Map<string, { tone: 'bid' | 'ask'; units: number; elsewhere: boolean; count: number; orderKeys: string[] }>();
  const add = (list: readonly (AccountOrder | AccountOtherOrder)[] | null, elsewhere: boolean): void => {
    for (const o of list ?? []) {
      if (o?.ticker !== ticker || !Number.isSafeInteger(o.count) || o.count <= 0) continue;
      const place = orderPlace(o, view);
      if (place === null) continue;
      const key = `${place.tone}|${elsewhere ? 'elsewhere' : 'own'}|${place.units}`;
      // Only an own order has a key improvedbroccoli can act on; one placed elsewhere carries none.
      const own = !elsewhere && typeof (o as { orderKey?: unknown }).orderKey === 'string' ? [(o as AccountOrder).orderKey] : [];
      const held = sums.get(key);
      if (held) {
        held.count += o.count;
        held.orderKeys.push(...own);
      } else sums.set(key, { ...place, elsewhere, count: o.count, orderKeys: own });
    }
  };
  add(owner.orders, false);
  add(owner.elsewhere, true);
  for (const [key, o] of sums) {
    const title = `${o.tone === 'bid' ? 'Bid' : 'Ask'} ${contractsText(o.count)}${o.elsewhere ? ' · elsewhere' : ''}`;
    out.push(line(key, o.units, o.tone, o.elsewhere, title, o.orderKeys));
  }
  // Stable sort: the position (pushed first) stays before an order at its price.
  return out.sort((a, b) => b.price - a.price);
}
