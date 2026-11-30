/**
 * The fake core's event ladder side (KaDesk's decision 62): `event-history` (an event's probability history), the read the event tab's
 * outcomes chart makes. Not money path, never shipped, synthetic data only. Its answer follows the real core's: `DataChannel.runLadder`
 * (packages/core/src/data-channel.ts) through `eventHistory` in packages/core/src/events/ladder-reads.ts. The fake doesn't answer
 * `next-events` (nothing in the window asks it): such a request is answered "not in the fake core".
 *
 * A test sets what Kalshi would list: `core.ladder.setHistory(event, periodMinutes, markets)` (built with `historyMarket`). The fake
 * then applies the real core's rules:
 *
 * - **event-history:** the grid the real core builds: one point per `periodMinutes` slot of [fromTs, toTs), `ts` the slot's END, oldest
 *   first. A market's bars (`{ ts, mid }`, `ts` the bar's end, as Kalshi stamps it) land in the slot whose end is the first at or after
 *   it, the latest of a slot's bars winning; a bar ending at or before `fromTs` or after the last slot's end is ignored; a bar whose
 *   `mid` is null (no mid: crossed, or one side empty without pinning the price) is skipped; a slot with no bar carries the last mid forward, and is null before the first.
 *   The markets come in the order the test set them. An event (or period) the test has not set answers `markets: []`,
 *   `incomplete: false`.
 *
 * `failNext` refuses the next history request in the real core's form (`{ type: 'error', id, message }`, with `code: 'not-found'` for
 * a Kalshi 404).
 *
 * Where it differs from the real core, knowingly: no Kalshi cap (the real core trims the range to the newest slots when markets times
 * slots pass 5,000 and marks the answer `incomplete`; here every slot is answered), and every answer is at once, so a cancel never
 * meets one in flight.
 */
import type { CoreToUi, EventHistoryMarket, EventHistoryPeriod, EventHistoryPoint, UiToCore } from '@improvedbroccoli/protocol';

/** One bar a test gives the history: `ts` is the bar's end (Unix seconds); `mid` from 0 to 1, or null for a bar with no mid (crossed, or one side empty and not pinning the price: the rule is `ladderMid` in the protocol). */
export interface HistoryBar {
  ts: number;
  mid: number | null;
}

/** One market's bars, in the order the answer lists the markets. */
export interface HistoryMarketSpec {
  ticker: string;
  bars: HistoryBar[];
}

/** A market's bars for `setHistory`. */
export function historyMarket(ticker: string, bars: HistoryBar[]): HistoryMarketSpec {
  return { ticker, bars: bars.map((b) => ({ ...b })) };
}

/**
 * What `failNext` takes: the words the page is told, or the words with `code: 'not-found'` (a Kalshi 404: the real words are 'Kalshi has
 * no such series or event').
 */
export type LadderFailure = string | { message: string; code?: 'not-found' };

export interface FakeLadderOptions {
  push(message: CoreToUi): void;
}

export class FakeLadder {
  /** When set, the next history request is answered `error` with these words, and this goes back to null. */
  failNext: LadderFailure | null = null;

  private readonly o: FakeLadderOptions;
  private readonly history = new Map<string, { markets: HistoryMarketSpec[]; incomplete: boolean }>();
  private stopped = false;

  constructor(o: FakeLadderOptions) {
    this.o = o;
  }

  /** Sets (replaces) the bars of the event's markets for one period. `incomplete` is what the answer says. Pass `historyMarket(...)` values. */
  setHistory(eventTicker: string, periodMinutes: EventHistoryPeriod, markets: HistoryMarketSpec[], opts: { incomplete?: boolean } = {}): void {
    this.history.set(historyKey(eventTicker, periodMinutes), { markets: structuredClone(markets), incomplete: opts.incomplete === true });
  }

  /** Forgets the event's bars for the period: a later read answers no markets. */
  clearHistory(eventTicker: string, periodMinutes: EventHistoryPeriod): void {
    this.history.delete(historyKey(eventTicker, periodMinutes));
  }

  stop(): void {
    this.stopped = true;
  }

  /** The requests this side answers. True when it handled `m` (the answer was pushed). */
  handle(m: UiToCore): boolean {
    if (this.stopped) return false;
    if (m.type !== 'event-history') return false;
    const failure = this.failNext;
    if (failure !== null) {
      const f = typeof failure === 'string' ? { message: failure } : failure;
      this.failNext = null;
      this.o.push({ type: 'error', id: m.id, message: f.message, ...(f.code ? { code: f.code } : {}) });
      return true;
    }
    const { markets, incomplete } = this.eventHistory(m.eventTicker, m.periodMinutes, m.fromTs, m.toTs);
    this.o.push({ type: 'event-history-result', id: m.id, eventTicker: m.eventTicker, periodMinutes: m.periodMinutes, markets, incomplete });
    return true;
  }

  /** ladder-reads.ts `eventHistory`: the slot grid, the latest bar with a mid per slot, the last mid carried forward. */
  private eventHistory(eventTicker: string, periodMinutes: EventHistoryPeriod, fromTs: number, toTs: number): { markets: EventHistoryMarket[]; incomplete: boolean } {
    const set = this.history.get(historyKey(eventTicker, periodMinutes));
    if (set === undefined) return { markets: [], incomplete: false };
    const period = periodMinutes * 60;
    const slots = Math.ceil((toTs - fromTs) / period);
    const endOfSlot = (k: number): number => fromTs + (k + 1) * period;
    const lastEnd = endOfSlot(slots - 1);
    const markets = set.markets.map((m) => {
      const midOfSlot = new Map<number, number>();
      for (const bar of [...m.bars].sort((a, b) => a.ts - b.ts)) {
        if (bar.ts <= fromTs || bar.ts > lastEnd || bar.mid === null) continue;
        midOfSlot.set(Math.ceil((bar.ts - fromTs) / period) - 1, bar.mid);
      }
      const points: EventHistoryPoint[] = [];
      let carried: number | null = null;
      for (let k = 0; k < slots; k++) {
        carried = midOfSlot.get(k) ?? carried;
        points.push({ ts: endOfSlot(k), mid: carried });
      }
      return { ticker: m.ticker, points };
    });
    return { markets, incomplete: set.incomplete };
  }
}

function historyKey(eventTicker: string, periodMinutes: EventHistoryPeriod): string {
  return `${eventTicker}|${periodMinutes}`;
}

