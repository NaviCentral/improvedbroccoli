/**
 * A chart's part in crosshair and date range sync (decision 60, 195a; `chart-sync.ts`): while shown, it joins the page's hub under its
 * tab's id. It tells the hub where the owner's pointer is on it and, when the chart calls `moved` on a scroll or zoom of the owner's own
 * (`ownersMove`), the span of time it shows; it shows another chart's crosshair and span when the hub tells it.
 *
 * Library facts (lightweight-charts 5.3.0's source, read 2026-12-05):
 * - `setCrosshairPosition` moves the crosshair without firing the chart's crosshair handlers, and `clearCrosshairPosition` likewise, so a
 *   chart shown another's crosshair tells nothing back. The library also moves a chart's crosshair itself when its data changes, firing
 *   the handlers with no `sourceEvent`; only the pointer's carry one, and only those are told.
 * - Its own time-to-bar lookup takes the first bar at or after a time (a 1h chart would show 11:00 for 10:37), so the bar is found here.
 * - It throws when no bar is in view (its price scale has no first value), so a crosshair then is not shown.
 *
 * A chart moved to another's span arms its history on scroll first (`followed`), as the owner's own scroll would, so it reads what it
 * lacks of the span; its own range handler sees no press or wheel of its own, so it tells the hub nothing back.
 */
import type { ChartInterval } from '@improvedbroccoli/protocol';
import type { IChartApi, ISeriesApi, MouseEventParams, SeriesType, Time } from 'lightweight-charts';
import { useCallback, useEffect, useRef } from 'react';
import type { ChartPoint } from './bar-grid';
import { chartSync, crosshairOn, instantOf, logicalAtTime, pointTimeOf, timeAtLogical, type ChartSync } from './chart-sync';

export interface ChartSyncOptions {
  tabId: string;
  /** The instrument and view shown (`instrumentKey`): a crosshair from a chart of the same keeps its price. */
  instrument: string;
  interval: ChartInterval;
  shown: boolean;
}

export interface ChartSyncPart {
  /** The chart made: its candle series, its points as held, and its history armed (a span followed). */
  attach(chart: IChartApi, candles: ISeriesApi<SeriesType>, points: () => readonly ChartPoint[], followed: () => void): void;
  detach(): void;
  /** The owner scrolled or zoomed the chart: the others show its span, if the switch is on. */
  moved(): void;
}

interface Attached {
  chart: IChartApi;
  candles: ISeriesApi<SeriesType>;
  points: () => readonly ChartPoint[];
  followed: () => void;
  onCrosshair: (p: MouseEventParams<Time>) => void;
}

export function useChartSync({ tabId, instrument, interval, shown }: ChartSyncOptions, hub: ChartSync = chartSync): ChartSyncPart {
  const now = useRef({ tabId, instrument, interval });
  now.current = { tabId, instrument, interval };
  const attached = useRef<Attached | null>(null);

  const attach = useCallback(
    (chart: IChartApi, candles: ISeriesApi<SeriesType>, points: () => readonly ChartPoint[], followed: () => void) => {
      const onCrosshair = (p: MouseEventParams<Time>) => {
        const { tabId: id, instrument: key, interval: iv } = now.current;
        if (p.point === undefined || p.logical === undefined) return hub.crosshair(id, null);
        if (p.sourceEvent === undefined) return;
        const time = timeAtLogical(points(), p.logical, iv);
        const price = candles.coordinateToPrice(p.point.y);
        if (time !== null && price !== null) hub.crosshair(id, { instant: instantOf(time, iv), price, instrument: key });
      };
      chart.subscribeCrosshairMove(onCrosshair);
      attached.current = { chart, candles, points, followed, onCrosshair };
    },
    [hub],
  );

  const detach = useCallback(() => {
    const a = attached.current;
    if (!a) return;
    a.chart.unsubscribeCrosshairMove(a.onCrosshair);
    attached.current = null;
  }, []);

  const moved = useCallback(() => {
    const a = attached.current;
    const range = a?.chart.timeScale().getVisibleLogicalRange();
    if (!a || !range) return;
    const { tabId: id, interval: iv } = now.current;
    const [from, to] = [timeAtLogical(a.points(), range.from, iv), timeAtLogical(a.points(), range.to, iv)];
    if (from !== null && to !== null) hub.range(id, { from: instantOf(from, iv), to: instantOf(to, iv) });
  }, [hub]);

  useEffect(() => {
    if (!shown) return;
    return hub.join(tabId, {
      crosshair(at) {
        const a = attached.current;
        if (!a) return;
        const on = at === null ? null : crosshairOn(a.points(), at, now.current.interval, now.current.instrument);
        if (on === null) return a.chart.clearCrosshairPosition();
        try {
          a.chart.setCrosshairPosition(on.price, on.time as Time, a.candles);
        } catch {
          a.chart.clearCrosshairPosition(); // no bar in view (the library's precondition, above): no crosshair
        }
      },
      range(r) {
        const a = attached.current;
        if (!a) return;
        const iv = now.current.interval;
        const [from, to] = [logicalAtTime(a.points(), pointTimeOf(r.from, iv), iv), logicalAtTime(a.points(), pointTimeOf(r.to, iv), iv)];
        if (from === null || to === null) return;
        a.followed();
        a.chart.timeScale().setVisibleLogicalRange({ from, to });
      },
    });
  }, [hub, tabId, shown]);

  return { attach, detach, moved };
}
