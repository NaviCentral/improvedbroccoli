/**
 * Markets that are recorded because a watchlist flags them, not because a panel is open. The recorder records the
 * markets the live feed is delivering; a pin is a standing watch on a market (its trades and order book), held for as long as
 * the market is flagged, so the recorder has something to record when no panel shows it.
 *
 * `apply` takes the flagged markets as they are now: a market that was not pinned gets a watch, one that is no longer flagged loses
 * its watch, one that stays keeps the watch it has. At most `max` are held, whatever is asked for.
 */
export interface RecordingPinsOptions {
  /** Wants a market's live data (trades and order book); returns the way to stop. */
  watch: (ticker: string) => () => void;
  /** The most markets held (the watchlist store enforces the same limit; this one cannot be got round by a bad file). */
  max?: number;
}

export class RecordingPins {
  private readonly held = new Map<string, () => void>();

  constructor(private readonly o: RecordingPinsOptions) {}

  /** The markets pinned now. */
  get tickers(): string[] {
    return [...this.held.keys()];
  }

  /** The most markets that can be pinned. */
  get limit(): number {
    return this.o.max ?? 25;
  }

  apply(flagged: readonly string[]): void {
    const wanted = new Set(flagged.slice(0, this.limit));
    for (const [ticker, release] of [...this.held]) {
      if (wanted.has(ticker)) continue;
      this.held.delete(ticker);
      release();
    }
    for (const ticker of wanted) {
      if (this.held.has(ticker)) continue;
      this.held.set(ticker, this.o.watch(ticker));
    }
  }

  /** Lets go of every pin (the core is stopping). */
  releaseAll(): void {
    this.apply([]);
  }
}
