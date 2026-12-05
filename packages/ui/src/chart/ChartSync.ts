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
 * - It throws when no bar is in view (its price scale has no first value), so a crosshair then is not shown. It keeps a crosshair set so
 *   by its pixel, not its time, putting it there again (with no `sourceEvent`) when the view or the data changes, and holds a time
 *   that is off screen to the nearest bar in view: so another chart's is put back on its time at each such move, and is none while its
 *   bar is out of view.
 * - A span set takes effect at the chart's next frame, so its range handler sees it late: a change of the span with no press or wheel
 *   of the chart's own since another chart's was shown there is that one's, and isn't told back (the wheel's half-second window would
 *   otherwise take it for the owner's).
 *
 * A chart moved to another's span arms its history on scroll first (`followed`), as the owner's own scroll would, so it reads what it
 * lacks of the span; its own range handler sees no press or wheel of its own, so it tells the hub nothing back.
 */
import type { ChartInterval } from '@improvedbroccoli/protocol';
import type { IChartApi, ISeriesApi, MouseEventParams, SeriesType, Time } from 'lightweight-charts';
import { useCallback, useEffect, useRef } from 'react';
import type { ChartPoint } from './bar-grid';
import { chartSync, crosshairOn, instantOf, logicalAtTime, pointTimeOf, timeAtLogical, type ChartSync, type CrosshairAt } from './chart-sync';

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
  /** The owner scrolled or zoomed the chart (a press on it, `pressed`, or its last wheel at `wheelMs`): the others show its span, if the switch is on. */
  moved(pressed: boolean, wheelMs: number): void;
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
  /** Another chart's crosshair shown here, kept so the library's moving it (below) is put right; null when none is. */
  const following = useRef<CrosshairAt | null>(null);
  /** When another chart's span was last shown here (performance.now()): a range change after it, with no press or wheel here since, is that one, not the owner's. */
  const followedAt = useRef(-Infinity);

  /** Another chart's crosshair shown here: on the bar holding its time while that bar is in view, else none. */
  const show = useCallback((at: CrosshairAt | null) => {
    const a = attached.current;
    following.current = at;
    if (!a) return;
    const iv = now.current.interval;
    const on = at === null ? null : crosshairOn(a.points(), at, iv, now.current.instrument);
    const index = on === null ? null : logicalAtTime(a.points(), on.time, iv);
    const view = a.chart.timeScale().getVisibleLogicalRange();
    if (on === null || index === null || view === null || index < view.from || index > view.to) return a.chart.clearCrosshairPosition();
    try {
      a.chart.setCrosshairPosition(on.price, on.time as Time, a.candles);
    } catch {
      a.chart.clearCrosshairPosition(); // no bar in view (the library's precondition, above): no crosshair
    }
  }, []);

  const attach = useCallback(
    (chart: IChartApi, candles: ISeriesApi<SeriesType>, points: () => readonly ChartPoint[], followed: () => void) => {
      const onCrosshair = (p: MouseEventParams<Time>) => {
        const { tabId: id, instrument: key, interval: iv } = now.current;
        if (p.point === undefined || p.logical === undefined) return hub.crosshair(id, null);
        // The library moved the crosshair itself (new data, or a change of view, keeps its pixel, not its time): another chart's is put
        // back on its time; the owner's own, resting here, is left as it is.
        if (p.sourceEvent === undefined) {
          if (following.current !== null) show(following.current);
          return;
        }
        following.current = null;
        const time = timeAtLogical(points(), p.logical, iv);
        // The price only from the price's pane: in an indicator's, the pointer's height is on that pane's scale.
        const price = p.paneIndex === 0 ? candles.coordinateToPrice(p.point.y) : null;
        if (time !== null) hub.crosshair(id, { instant: instantOf(time, iv), price, instrument: key });
      };
      chart.subscribeCrosshairMove(onCrosshair);
      attached.current = { chart, candles, points, followed, onCrosshair };
    },
    [hub, show],
  );

  const detach = useCallback(() => {
    const a = attached.current;
    if (!a) return;
    a.chart.unsubscribeCrosshairMove(a.onCrosshair);
    attached.current = null;
  }, []);

  const moved = useCallback(
    (pressed: boolean, wheelMs: number) => {
      const a = attached.current;
      const range = a?.chart.timeScale().getVisibleLogicalRange();
      // A change of the span after another chart's was shown here, with no press here and no wheel since, is that one's: not told back.
      if (!a || !range || (!pressed && wheelMs < followedAt.current)) return;
      const { tabId: id, interval: iv } = now.current;
      const [from, to] = [timeAtLogical(a.points(), range.from, iv), timeAtLogical(a.points(), range.to, iv)];
      if (from !== null && to !== null) hub.range(id, { from: instantOf(from, iv), to: instantOf(to, iv) });
    },
    [hub],
  );

  useEffect(() => {
    if (!shown) return;
    const leave = hub.join(tabId, {
      crosshair: show,
      range(r) {
        const a = attached.current;
        if (!a) return;
        const iv = now.current.interval;
        const [from, to] = [logicalAtTime(a.points(), pointTimeOf(r.from, iv), iv), logicalAtTime(a.points(), pointTimeOf(r.to, iv), iv)];
        if (from === null || to === null) return;
        followedAt.current = performance.now();
        a.followed();
        a.chart.timeScale().setVisibleLogicalRange({ from, to });
      },
    });
    return () => {
      leave();
      // Hidden, it shows no other chart's crosshair: shown again, it would be a stale one.
      following.current = null;
      attached.current?.chart.clearCrosshairPosition();
    };
  }, [hub, tabId, shown, show]);

  return { attach, detach, moved };
}
