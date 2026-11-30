/**
 * The Candles section's choice between the selected market's candles and all the event's outcomes together (docs/plan.md, "The chart,
 * read-only, in detail", step 3), with no drawing in it: whether the choice is offered, what the section shows, the slot size and range
 * the outcomes chart's history is read at for the candle chart's interval, which event view it is read for, and the heading's words.
 * `EventTab.tsx` and `OutcomesChart.tsx` draw what these return.
 *
 * The choice is the tab's view only: it isn't saved with the tab (the saved tab state is the protocol's, which this doesn't change).
 */
import type { ChartInterval, EventGridMarket, EventHistoryPeriod, EventLiveView } from '@improvedbroccoli/protocol';
import { historyRange, type HistoryRange } from '../ladder-model';

/** What the Candles section shows: the selected market's candles, or every outcome's mid over time. */
export type CandlesChoice = 'market' | 'outcomes';

/** The choice is offered for an event of more than one market: a single-market event's outcomes chart would be its one market again. */
export const offersOutcomes = (marketCount: number): boolean => marketCount > 1;

/** What the section shows for the owner's choice: the outcomes only while the event offers them, the market's candles otherwise. */
export function candlesShow(choice: CandlesChoice, marketCount: number): CandlesChoice {
  return choice === 'outcomes' && offersOutcomes(marketCount) ? 'outcomes' : 'market';
}

/**
 * The slots the outcomes chart reads for the candle chart's interval. The core's event-history read serves only 1-minute and hourly
 * slots, so the interval maps to the nearest of them that is no coarser: 1m, 5m and 15m read 1-minute slots; 1h, 4h and 1d hourly ones.
 */
export function outcomesPeriod(interval: ChartInterval): EventHistoryPeriod {
  return interval < 60 ? 1 : 60;
}

/** The part of a market the read is planned from. */
type Timed = Pick<EventGridMarket, 'openTs' | 'closeTs'>;

/**
 * What the history read asks for at `periodMinutes`, or null when there is nothing to ask (no market, or none opened yet): the ladder's
 * rule (`historyRange` in ladder-model.ts) at the slot size the candle chart's interval chose. It ends now and starts at the earliest
 * market's open, moved back to the period's grid, but never earlier than the first slot that keeps the read to `MAX_EVENT_HISTORY_SLOTS`.
 * When slots times markets pass Kalshi's 5,000, the core keeps the newest slots that fit (a shorter history, still ending now).
 */
export function outcomesRange(markets: readonly Timed[], periodMinutes: EventHistoryPeriod, nowSec: number): HistoryRange | null {
  return historyRange(markets, nowSec, periodMinutes);
}

/**
 * The event view the outcomes chart is drawn from: the tab's view while it is ready for the tab's event, else the last ready one of the
 * same event (a re-read or a failed read pushes a view with no markets, which must not blank the chart), and none for an event Kalshi
 * no longer has or once the tab holds another event.
 */
export function outcomesSource(view: EventLiveView | undefined, held: EventLiveView | undefined, eventTicker: string): EventLiveView | undefined {
  if (view?.eventTicker === eventTicker && view.state === 'ready') return view;
  if (view?.eventTicker === eventTicker && view.state === 'not-found') return undefined;
  return held?.eventTicker === eventTicker ? held : undefined;
}

/** What the history read is keyed by: the event, its series and the slot size; none without a series or with no markets (nothing to read). */
export function outcomesKey(source: Pick<EventLiveView, 'eventTicker' | 'seriesTicker' | 'markets'> | undefined, periodMinutes: EventHistoryPeriod): string | undefined {
  if (!source || !source.seriesTicker || source.markets.length === 0) return undefined;
  return `${source.eventTicker}|${source.seriesTicker}|${periodMinutes}`;
}

/** The section's heading: the selected market's name over its candles; over the outcomes, the slot size drawn, as the candle chart names its intervals. */
export function candlesHeading(show: CandlesChoice, selectedName: string | null, periodMinutes: EventHistoryPeriod): string {
  if (show === 'outcomes') return `Candles · All outcomes · ${periodMinutes === 1 ? '1m' : '1h'}`;
  return selectedName ? `Candles · ${selectedName}` : 'Candles';
}

/** What a history read's state comes to under the chart: failed (nothing to draw), stale (a refresh failed over a held answer), incomplete (Kalshi's answer has gaps). */
export function historyNotes(history: { value: { incomplete: boolean } | undefined; error: string }): { failed: boolean; stale: boolean; incomplete: boolean } {
  return {
    failed: history.error !== '' && history.value === undefined,
    stale: history.error !== '' && history.value !== undefined,
    incomplete: history.value?.incomplete === true,
  };
}

/**
 * A core restart and the history read it owes. The restart empties the history's cache, but the chart keeps drawing the last ready view of
 * its event, so the read's key doesn't change and nothing would be read until the next 5-minute refresh. The view in hand at the restart
 * is the old core's (the restart is told before the new core answers); the first other view is the new core's first ready one, and
 * `reads` goes up with it, which the read runs again on.
 */
export interface RestartRead {
  /** The view in hand at a restart, while the new core's first view is awaited; null otherwise. */
  awaiting: object | null;
  /** Restarts whose new view has come. */
  reads: number;
}

export const NO_RESTART: RestartRead = { awaiting: null, reads: 0 };

/** The core restarted while `inHand` was the view drawn. */
export const coreRestarted = (r: RestartRead, inHand: object): RestartRead => ({ awaiting: inHand, reads: r.reads });

/** The view drawn is now `view`: the new core's first one when a restart awaits it and it isn't the one held through the restart. */
export const viewArrived = (r: RestartRead, view: object): RestartRead => (r.awaiting !== null && view !== r.awaiting ? { awaiting: null, reads: r.reads + 1 } : r);
