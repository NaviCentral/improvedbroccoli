/**
 * All of an event's outcomes together, in the tab's Candles section (docs/plan.md, "The chart, read-only, in detail", step 3): the
 * carried probability chart (`ProbabilityChart`: each market's mid over time, stacked areas for a bracket event and one line per market
 * otherwise), fed as the ladder panel feeds it outside a tab. The history is the core's event-history read, at the slots that follow the
 * candle chart's interval (`outcomes-chart-model.ts`); the live point moves with the event's pushes, which the tab already has.
 *
 * The history is read when the chart is shown on an active tab and again every 5 minutes, and is kept by key outside the component, so a
 * chart shown again within the minute paints its last answer without asking Kalshi again (`readDue`). A hidden tab reads nothing and keeps
 * what it drew. An answer for a key no longer in view is dropped (`heldFor`, `landed`). The reads are the ladder panel's (`usePolled`); a
 * core restart reads again once the new core's first ready view arrives (`RestartRead`), since the chart keeps its key through it.
 */
import type { ChartInterval, EventLiveView } from '@improvedbroccoli/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import text from '../controls/text.module.css';
import { getEventHistory, onCoreReset, type EventHistoryReply } from '../data';
import type { LadderCache } from '../ladder-cache';
import { chartKind, liveMids, orderMarkets } from '../ladder-model';
import { usePolled } from '../LadderPanel';
import { ProbabilityChart } from '../ProbabilityChart';
import { coreRestarted, historyNotes, NO_RESTART, outcomesKey, outcomesPeriod, outcomesRange, viewArrived } from './outcomes-chart-model';
import s from './EventTab.module.css';

/** The last answers by key (event, series and slot size), outside the tabs; a core restart empties it (the answers came from the old core). */
const historyCache: LadderCache<EventHistoryReply> = new Map();
onCoreReset(() => historyCache.clear());

export interface OutcomesChartProps {
  /** The event view to draw (`outcomesSource`): the markets, their live mids, the series and whether the outcomes exclude one another. */
  source: EventLiveView;
  /** The candle chart's interval, which the slot size follows. */
  interval: ChartInterval;
  /** False while the tab is hidden: nothing is read. */
  active: boolean;
}

export function OutcomesChart({ source, interval, active }: OutcomesChartProps) {
  const period = outcomesPeriod(interval);
  const key = outcomesKey(source, period);
  const sourceNow = useRef(source);
  sourceNow.current = source;
  // A core restart: the view drawn then is the old core's, and the next one the new core's first, which reads again.
  const [restart, setRestart] = useState(NO_RESTART);
  useEffect(() => onCoreReset(() => setRestart((r) => coreRestarted(r, sourceNow.current))), []);
  useEffect(() => setRestart((r) => viewArrived(r, source)), [source]);
  const read = () => {
    const v = sourceNow.current;
    const range = outcomesRange(v.markets, period, Date.now() / 1000);
    // No range: no market has opened yet, so there is nothing to read; an empty answer, which the chart shows as "no history".
    if (!range) return { promise: Promise.resolve({ periodMinutes: period, markets: [], incomplete: false }), cancel: () => undefined };
    return getEventHistory(v.seriesTicker!, v.eventTicker, range.periodMinutes, range.fromTs, range.toTs);
  };
  const history = usePolled(key, historyCache, read, { on: active, restarts: restart.reads });
  // The markets in strike order, as the ladder shows them (named outcomes keep the read's order): the chart orders its series by them.
  const live = useMemo(() => liveMids(orderMarkets(source.markets)), [source.markets]);
  const notes = historyNotes(history);

  return (
    <div className={s.outcomesChart} data-testid="outcomes-chart">
      <div className={s.outcomesPlot}>
        <ProbabilityChart
          key={source.eventTicker}
          kind={chartKind(source.mutuallyExclusive)}
          history={history.value?.markets ?? null}
          failed={notes.failed}
          live={live}
          periodMinutes={history.value?.periodMinutes ?? period}
        />
      </div>
      {notes.stale && (
        <div data-testid="outcomes-history-stale" className={`${s.chartNote} ${text.warning}`} title={history.error}>
          Couldn&apos;t refresh the history; the chart shows the last read, and improvedbroccoli tries again at the next refresh.
        </div>
      )}
      {notes.incomplete && (
        <div data-testid="outcomes-history-incomplete" className={`${s.chartNote} ${text.secondary}`}>
          Some of the history couldn&apos;t be read, so the chart may have gaps.
        </div>
      )}
    </div>
  );
}
