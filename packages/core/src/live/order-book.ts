/**
 * One market's order book, in YES terms.
 *
 * The feed is always subscribed with `use_yes_price: true`, so the NO-side levels arrive already in YES terms: a NO bid at
 * 0.30 is reported at the YES price 0.70, and is a YES ASK at 0.70. So `bids` holds the YES-side levels and `asks` holds the
 * NO-side levels as they arrive, with no conversion here. The reader takes `use_yes_price: true` to put NO levels in YES terms,
 * which Kalshi's docs describe; it was confirmed against Kalshi's feed on 2026-11-19, when the live book's best bid and ask matched Kalshi's
 * market read (docs/market-data.md records it). The crossed-book alarm is a check on it.
 *
 * A snapshot replaces the whole book; a delta changes one level. A level whose count reaches zero is removed. A delta that
 * would take a level below zero means the book has diverged from Kalshi's: it is reported so the caller can resync.
 *
 * Pure. Prices are $0.0001 units and counts are 0.01-contract units (money.ts), never floats.
 */
export interface Level {
  price: number;
  qty: number;
}

export type Side = 'yes' | 'no';

export class OrderBook {
  /** YES-side levels: price -> count. */
  private readonly yes = new Map<number, number>();
  /** NO-side levels in YES terms (YES asks): price -> count. */
  private readonly no = new Map<number, number>();
  /** The exchange clock of the newest change applied, or null before any snapshot. */
  clock: number | null = null;

  /** Replaces the book. */
  snapshot(yes: readonly Level[], no: readonly Level[], clock: number | null): void {
    this.yes.clear();
    this.no.clear();
    for (const l of yes) if (l.qty > 0) this.yes.set(l.price, l.qty);
    for (const l of no) if (l.qty > 0) this.no.set(l.price, l.qty);
    this.clock = clock;
  }

  /**
   * Changes one level by `delta` (signed). Returns `false` if the level would have gone below zero, which means the book is
   * out of step with Kalshi's: the level is cleared, and the caller should resync.
   */
  delta(side: Side, price: number, delta: number, clock: number | null): boolean {
    const map = side === 'yes' ? this.yes : this.no;
    const next = (map.get(price) ?? 0) + delta;
    if (next > 0) map.set(price, next);
    else map.delete(price);
    if (clock !== null) this.clock = clock;
    return next >= 0;
  }

  /** Highest YES bid, or null. */
  bestBid(): Level | null {
    return best(this.yes, (a, b) => a > b);
  }

  /** Lowest YES ask (the best NO bid, in YES terms), or null. */
  bestAsk(): Level | null {
    return best(this.no, (a, b) => a < b);
  }

  /** Best YES bid at or above best YES ask: no real book is like that (the two would trade). */
  crossed(): boolean {
    const bid = this.bestBid();
    const ask = this.bestAsk();
    return bid !== null && ask !== null && bid.price >= ask.price;
  }

  /** The best `max` levels of each side: bids from the highest price down, asks from the lowest up. */
  levels(max: number): { bids: Level[]; asks: Level[] } {
    const sorted = (m: Map<number, number>, desc: boolean): Level[] =>
      [...m.entries()]
        .sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0]))
        .slice(0, max)
        .map(([price, qty]) => ({ price, qty }));
    return { bids: sorted(this.yes, true), asks: sorted(this.no, false) };
  }

  get levelCount(): number {
    return this.yes.size + this.no.size;
  }
}

function best(map: Map<number, number>, better: (a: number, b: number) => boolean): Level | null {
  let found: Level | null = null;
  for (const [price, qty] of map) if (found === null || better(price, found.price)) found = { price, qty };
  return found;
}
