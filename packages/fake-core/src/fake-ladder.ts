/**
 * The fake core's event ladder side (KaDesk's decision 62): the two reads the window's ladder panel makes, `next-events` (a series' next
 * events) and `event-history` (an event's probability history). Not money path, never shipped, synthetic data only. Each answer
 * follows the real core's: `DataChannel.runLadder` (packages/core/src/data-channel.ts) through `nextEvents` and `eventHistory` in
 * packages/core/src/events/ladder-reads.ts.
 *
 * A test sets what Kalshi would list: `core.ladder.setNextEvents(series, events)` (built with `nextEvent`) and
 * `core.ladder.setHistory(event, periodMinutes, markets)` (built with `historyMarket`). The fake then applies the real core's rules:
 *
 * - **next-events:** the set events of the series, less `excludeEventTicker`; with `afterTs`, only those closing after it (the real
 *   core asks Kalshi for events with a market closing after it: here the event's earliest close stands for that); the earliest close
 *   first, a null close last, then by ticker; at most `limit`; `skipped` is the number the test gave (`setNextEvents`'s option, default 0). A series the test
 *   has not set answers `events: []`, `skipped: 0`, as the real core does for a series Kalshi lists nothing for.
 * - **event-history:** the grid the real core builds: one point per `periodMinutes` slot of [fromTs, toTs), `ts` the slot's END, oldest
 *   first. A market's bars (`{ ts, mid }`, `ts` the bar's end, as Kalshi stamps it) land in the slot whose end is the first at or after
 *   it, the latest of a slot's bars winning; a bar ending at or before `fromTs` or after the last slot's end is ignored; a bar whose
 *   `mid` is null (no mid: crossed, or one side empty without pinning the price) is skipped; a slot with no bar carries the last mid forward, and is null before the first.
 *   The markets come in the order the test set them. An event (or period) the test has not set answers `markets: []`,
 *   `incomplete: false`.
 *
 * `failNext` refuses the next ladder request in the real core's form (`{ type: 'error', id, message }`, with `code: 'not-found'` for a
 * Kalshi 404): of either kind, or only of the kind it names (`kind`), the other kind being answered meanwhile.
 *
 * Where it differs from the real core, knowingly: no Kalshi cap (the real core trims the range to the newest slots when markets times
 * slots pass 5,000 and marks the answer `incomplete`; here every slot is answered), each list read's cap of 4 events is not played,
 * and every answer is at once, so a cancel never meets one in flight.
 */
import type { CoreToUi, EventHistoryMarket, EventHistoryPeriod, EventHistoryPoint, NextEvent, NextEventMarket, UiToCore } from '@improvedbroccoli/protocol';

/** A far-off close (Unix seconds), as event-view.ts's: a built event is open and not about to close. */
const CLOSE_TS = 4_000_000_000;
const DEFAULT_YES_BID = 4700;
const DEFAULT_YES_ASK = 5100;

/** One market of a next event, from a short spec; every field of the protocol's `NextEventMarket` may be set, and the rest take plain defaults. */
export interface NextEventMarketSpec extends Partial<NextEventMarket> {
  ticker: string;
}

/** A next event from a short spec; every field of the protocol's `NextEvent` may be set (the markets as specs), and the rest take plain defaults. */
export interface NextEventSpec extends Partial<Omit<NextEvent, 'markets'>> {
  eventTicker: string;
  /** Default: two markets, `${eventTicker}-A` and `${eventTicker}-B`. */
  markets?: NextEventMarketSpec[];
}

/** One market of a next event, with every field filled (core-side builder, like `eventMarket`). */
export function nextEventMarket(spec: NextEventMarketSpec): NextEventMarket {
  return {
    ticker: spec.ticker,
    label: spec.label ?? `Outcome ${spec.ticker}`,
    status: spec.status ?? 'active',
    yesBid: spec.yesBid === undefined ? DEFAULT_YES_BID : spec.yesBid,
    yesAsk: spec.yesAsk === undefined ? DEFAULT_YES_ASK : spec.yesAsk,
    strikeLo: spec.strikeLo === undefined ? null : spec.strikeLo,
    strikeHi: spec.strikeHi === undefined ? null : spec.strikeHi,
  };
}

/** One next event with every field filled: listed `unopened`, closing far off, no title words but a plain title, nothing skipped. */
export function nextEvent(spec: NextEventSpec): NextEvent {
  const markets = spec.markets ?? [{ ticker: `${spec.eventTicker}-A` }, { ticker: `${spec.eventTicker}-B` }];
  return {
    eventTicker: spec.eventTicker,
    title: spec.title === undefined ? `Fake event ${spec.eventTicker}` : spec.title,
    subTitle: spec.subTitle === undefined ? null : spec.subTitle,
    listed: spec.listed ?? 'unopened',
    closeTs: spec.closeTs === undefined ? CLOSE_TS : spec.closeTs,
    markets: markets.map(nextEventMarket),
    skipped: spec.skipped ?? 0,
  };
}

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
 * no such series or event') and with `kind`, the one request kind to refuse (both when left out).
 */
export type LadderFailure = string | { message: string; code?: 'not-found'; kind?: 'next-events' | 'event-history' };

export interface FakeLadderOptions {
  push(message: CoreToUi): void;
}

export class FakeLadder {
  /** When set, the next ladder request (of its `kind`, or either kind) is answered `error` with these words, and this goes back to null. */
  failNext: LadderFailure | null = null;

  private readonly o: FakeLadderOptions;
  private readonly next = new Map<string, { events: NextEvent[]; skipped: number }>();
  private readonly history = new Map<string, { markets: HistoryMarketSpec[]; incomplete: boolean }>();
  private stopped = false;

  constructor(o: FakeLadderOptions) {
    this.o = o;
  }

  /**
   * Sets (replaces) the events Kalshi lists for the series. Pass `nextEvent(...)` values. `skipped` is what the answer says of whole events
   * Kalshi listed that couldn't be read (default 0).
   */
  setNextEvents(seriesTicker: string, events: NextEvent[], opts: { skipped?: number } = {}): void {
    this.next.set(seriesTicker, { events: structuredClone(events), skipped: opts.skipped ?? 0 });
  }

  /** Forgets the series' events: a later read answers none. */
  clearNextEvents(seriesTicker: string): void {
    this.next.delete(seriesTicker);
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
    if (m.type !== 'next-events' && m.type !== 'event-history') return false;
    const failure = this.failNext;
    const f = failure === null ? null : typeof failure === 'string' ? { message: failure } : failure;
    if (f !== null && (f.kind === undefined || f.kind === m.type)) {
      this.failNext = null;
      this.o.push({ type: 'error', id: m.id, message: f.message, ...(f.code ? { code: f.code } : {}) });
      return true;
    }
    if (m.type === 'next-events') {
      const { events, skipped } = this.nextEvents(m.seriesTicker, m.excludeEventTicker, m.afterTs, m.limit);
      this.o.push({ type: 'next-events-result', id: m.id, seriesTicker: m.seriesTicker, events, skipped });
      return true;
    }
    const { markets, incomplete } = this.eventHistory(m.eventTicker, m.periodMinutes, m.fromTs, m.toTs);
    this.o.push({ type: 'event-history-result', id: m.id, eventTicker: m.eventTicker, periodMinutes: m.periodMinutes, markets, incomplete });
    return true;
  }

  /** ladder-reads.ts `nextEvents`: without the event in view, the earliest close first (a null close last, then by ticker), at most `limit`. */
  private nextEvents(seriesTicker: string, exclude: string | null, afterTs: number | null, limit: number): { events: NextEvent[]; skipped: number } {
    const set = this.next.get(seriesTicker) ?? { events: [], skipped: 0 };
    const byTicker = new Map<string, NextEvent>();
    for (const e of set.events) {
      if (e.eventTicker === exclude) continue;
      if (afterTs !== null && (e.closeTs === null || e.closeTs <= afterTs)) continue;
      const have = byTicker.get(e.eventTicker);
      if (have === undefined || e.listed === 'open') byTicker.set(e.eventTicker, e); // an event in both reads: the open entry is kept
    }
    const events = [...byTicker.values()].sort(byClose).slice(0, limit);
    // `skipped` is the whole events Kalshi listed that couldn't be read: the events' own `skipped` are their markets', not counted here.
    return { events: structuredClone(events), skipped: set.skipped };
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

/** ladder-reads.ts's order: the earliest close first, a null close last, then by ticker. */
function byClose(a: NextEvent, b: NextEvent): number {
  if (a.closeTs !== b.closeTs) {
    if (a.closeTs === null) return 1;
    if (b.closeTs === null) return -1;
    return a.closeTs - b.closeTs;
  }
  return a.eventTicker < b.eventTicker ? -1 : a.eventTicker > b.eventTicker ? 1 : 0;
}
