/**
 * The market a chart click is judged against, drawn across the chart (plan step 6; `ticket/chart-intent.ts`). A click below the best bid buys
 * at it, above the best ask buys the other side, and one inside the spread is refused, all against the live book's best YES bid and ask as
 * they are now. The chart's bid and ask lines are their history, so a click between them in the past is not inside the spread now (the
 * owner's checkpoint, 2026-11-28): these two lines show the market now, dashed, the full width of the chart, their prices on the axis (no label
 * inside the plot, where the library would draw it over the newest bars' fill markers).
 *
 * Pure, so it is tested in Node. Units are the ticket's: a YES price in $0.0001 (1 to 9999); a line's price is percent of the view, as the
 * owner's lines' (`owner-lines.ts`). In the NO view a YES ask at p is the NO bid at 100% less p, and the YES bid the NO ask. They are drawn only
 * on a book `chart-intent.ts` would judge a click against (its `soundBook`): both sides whole prices from 1 to 9999 and the bid below the ask.
 * On any other book every click is refused (`no-book`), and lines would only suggest otherwise.
 */
export interface MarketLine {
  key: 'market-bid' | 'market-ask';
  /** In percent of the view, 0 to 100. */
  price: number;
  tone: 'bid' | 'ask';
}

const UNITS = 10_000;
const priceOf = (p: unknown): number | null => (typeof p === 'number' && Number.isSafeInteger(p) && p >= 1 && p < UNITS ? p : null);

/** The best bid's and ask's lines in the view's terms; none unless both are whole prices from 1 to 9999 with the bid below the ask (a sound book). */
export function marketLines(yesBid: number | null | undefined, yesAsk: number | null | undefined, view: 'yes' | 'no'): MarketLine[] {
  const bid = priceOf(yesBid);
  const ask = priceOf(yesAsk);
  if (bid === null || ask === null || bid >= ask) return [];
  // The view's own bid and ask, in $0.0001: the NO view's bid is the YES ask mirrored, its ask the YES bid mirrored.
  const viewBid = view === 'no' ? (ask === null ? null : UNITS - ask) : bid;
  const viewAsk = view === 'no' ? (bid === null ? null : UNITS - bid) : ask;
  const out: MarketLine[] = [];
  if (viewAsk !== null) out.push({ key: 'market-ask', price: viewAsk / 100, tone: 'ask' });
  if (viewBid !== null) out.push({ key: 'market-bid', price: viewBid / 100, tone: 'bid' });
  return out;
}
