/**
 * The ladder's probability chart: each market's mid over time from Kalshi's candlesticks, with the live mids as the last
 * point. A bracket event is stacked areas, so the top edge is the sum of the mids and the overround shows as its height above 100%; a
 * threshold event is one line per strike. What is drawn is worked out in `probability-history-model.ts`.
 *
 * The chart is Lightweight Charts, built once and rebuilt only when its window changes (a pop-out is another document, and a chart is
 * bound to the one it was made in). The data is built, and set into the series, only when the history or the set of
 * markets changes (or the live slot rolls over); a push (up to 4 a second) moves just the live point of each series with `update()`,
 * since the history is up to some 29,000 points over 20 series (a push the data can't take in place, which only a live market it doesn't have yet makes, builds the data
 * again instead: `applyPush`; a history ahead of the local clock takes the live point on its newest bar). A new set of markets, or a change of period, starts the series again and
 * fits the view; new data otherwise leaves the view where it is. The axis is 0 to 100% (event contracts), and a stack that adds to more than 100%
 * makes it taller. Colours and the font are the theme's, from `canvasColors` (a canvas can't read the tokens), applied again when the
 * owner changes the up and down colours; the series' own colours are a spread of hues, since markets are categories, not directions.
 */
import type { EventHistoryMarket, EventHistoryPeriod } from '@improvedbroccoli/protocol';
import { AreaSeries, ColorType, createChart, LineSeries, type IChartApi, type ISeriesApi, type SeriesType, type Time, type UTCTimestamp } from 'lightweight-charts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { fitBasis, MAX_REFITS, refitAfterFrame } from './chart-fit';
import { applyPush, buildProbabilityChart, slotEnd, type LiveMid, type ProbabilityChartData, type ProbabilityChartKind, type SeriesPoint } from './probability-history-model';
import s from './ProbabilityChart.module.css';
import { useTimeZone } from './settings';
import { MINUS } from './theme/numbers';
import { canvasColors, useThemeVersion } from './theme/theme';
import { formatCrosshair, formatTick, type TimeZoneSetting } from './time-format';
import { useElementSize } from './use-element-size';

export interface ProbabilityChartProps {
  kind: ProbabilityChartKind;
  /** The history read for the event; null only while it is being read (or when it failed: see `failed`). */
  history: EventHistoryMarket[] | null;
  /** True when reading the history failed, so a null `history` is not "loading". */
  failed: boolean;
  /** The markets in the table's order, with their live mids. */
  live: LiveMid[];
  periodMinutes: EventHistoryPeriod;
}

/**
 * A price on the scale and under the crosshair: a percentage with at most two decimals and no trailing zeros (50%, 12.5%). The crosshair
 * can go below 0 in the scale's bottom margin; a negative takes the minus sign, and a value that rounds to zero has none. This stands in
 * for the chart shell's function of the same name, which improvedbroccoli doesn't copy.
 */
function formatScalePercent(v: number): string {
  const rounded = +v.toFixed(2); // -0 for a small negative, which `< 0` leaves unsigned
  return rounded < 0 ? `${MINUS}${-rounded}%` : `${rounded}%`;
}

const percentFormat = { type: 'custom' as const, minMove: 0.01, formatter: formatScalePercent };

/** The room left to the right of the newest point, in bars, so that the time axis' last label is not cut off at the chart's edge. */
const RIGHT_OFFSET_BARS = 4;

const toChartPoint = (p: SeriesPoint) => (p.value === null ? { time: p.time as UTCTimestamp } : { time: p.time as UTCTimestamp, value: p.value * 100 });

export function ProbabilityChart({ kind, history, failed, live, periodMinutes }: ProbabilityChartProps) {
  const liveRef = useRef(live);
  liveRef.current = live;
  /** Each market's last live mid that was not null: a book with no mid (both sides empty, crossed, or one side empty and the other not pinning the price: a lone bid under 90% or ask over 10%) has none, and the market keeps its last value then, as the history's bars do. */
  const heldMids = useRef(new Map<string, number>());

  // What makes the data build again: the history, the set of markets (their tickers, labels and order), and the live slot rolling over.
  // The live mids are not in this list: they are read from `liveRef`, and a push moves only the live point.
  const marketKey = live.map((l) => `${l.ticker}\u0000${l.label}`).join('\u0001');
  const nowSec = Date.now() / 1000;
  const liveTime = slotEnd(nowSec, periodMinutes);
  const built = useMemo(
    () => (history === null ? null : buildProbabilityChart({ kind, history, live: liveRef.current, periodMinutes, nowSec, held: heldMids.current })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `marketKey` stands for the markets in `liveRef`, and `liveTime` for `nowSec`; see above
    [kind, history, marketKey, periodMinutes, liveTime],
  );
  // What each push comes to: the live point of each series for the mids now, or, when the data can't take them as its last point (a live market it
  // doesn't have yet), the data built again from them. Anything else leaves `data` the object it was, so only that case builds on every push.
  const pushed = useMemo(
    () => (built === null ? null : applyPush(built, { kind, history: history ?? [], live, periodMinutes, nowSec: Date.now() / 1000, held: heldMids.current })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `kind`, `history` and `periodMinutes` are what `built` was made from
    [built, live],
  );
  const data = pushed?.data ?? null;
  const column = pushed?.column ?? null;

  const host = useRef<HTMLDivElement>(null);
  const size = useElementSize(host, 50);
  const zone = useTimeZone();
  const themeVersion = useThemeVersion();

  const chartRef = useRef<IChartApi | undefined>(undefined);
  /** What the chart holds: the data last set into the series (to tell a new build from a push), and the series, in the order they were added. */
  const seriesRef = useRef<{ key: string; data: ProbabilityChartData | null; api: ISeriesApi<SeriesType>[] }>({ key: '', data: null, api: [] });
  /** The newest data, read when the chart is fitted again after a frame. */
  const dataRef = useRef<ProbabilityChartData | null>(null);
  dataRef.current = data;
  /** The stacked axis' top as a fraction: the data's highest total, and what the pushes since have reached; read when the chart draws. */
  const highRef = useRef(1);
  /** The width the chart was last given, and a count of fits so that a frame's check belongs to the newest only. */
  const widthRef = useRef(0);
  const fitsRef = useRef(0);
  /** Changes when the panel has moved to another window, which builds the chart again; the effects below that use the chart run again with it. */
  const [generation, setGeneration] = useState(0);

  // Build the chart, and again when the panel moves to another window; remove it when the panel goes.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const doc = el.ownerDocument;
    const width = Math.max(el.clientWidth, 10);
    const chart = createChart(el, {
      // Lightweight Charts' attribution logo is styled by a <style> element the library injects, which the window's style policy
      // (`style-src 'self'`) refuses; the credit to TradingView is in docs/import.md.
      layout: { attributionLogo: false },
      autoSize: false,
      width,
      height: Math.max(el.clientHeight, 10),
      rightPriceScale: { autoScale: true, scaleMargins: { top: 0.05, bottom: 0.03 } },
      timeScale: { timeVisible: true, secondsVisible: false, rightOffset: RIGHT_OFFSET_BARS },
    });
    widthRef.current = width;
    chartRef.current = chart;
    seriesRef.current = { key: '', data: null, api: [] };
    // A move between windows is not always reported to an observer, so it is also looked for once a second, as the other panels do.
    const poll = setInterval(() => {
      if (host.current && host.current.ownerDocument !== doc) setGeneration((n) => n + 1);
    }, 1000);
    return () => {
      clearInterval(poll);
      chart.remove();
      chartRef.current = undefined;
      seriesRef.current = { key: '', data: null, api: [] };
    };
  }, [generation]);

  // The chart's size follows its container.
  useEffect(() => {
    widthRef.current = size.w;
    chartRef.current?.resize(size.w, size.h);
  }, [size.w, size.h, generation]);

  // The theme's colours and the time zone.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const c = canvasColors();
    chart.applyOptions({
      layout: { background: { type: ColorType.Solid, color: c.bg }, textColor: c.text, fontFamily: c.font },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      rightPriceScale: { borderColor: c.border },
      timeScale: { borderColor: c.border, tickMarkFormatter: (time: Time, mark: number) => formatTick(time as number, mark, zone as TimeZoneSetting, false) },
      localization: { timeFormatter: (time: Time) => formatCrosshair(time as number, zone as TimeZoneSetting, false) },
    });
  }, [themeVersion, zone, generation]);

  // The mids to hold for a null one later: the live ones of this push, which is the last the next null falls back to.
  useEffect(() => {
    for (const l of live) if (l.mid !== null) heldMids.current.set(l.ticker, l.mid);
  }, [live]);

  // The data: set into the series when it is new; otherwise only the live point of each series moves. A new set of markets makes the series again and fits the view.
  useEffect(() => {
    const chart = chartRef.current;
    const el = host.current;
    if (!chart || !el || !data) return;
    // The top of a stacked chart's axis: the data's highest total, and never below 100%, read when the chart draws.
    const stackedScale = () => ({ priceRange: { minValue: 0, maxValue: Math.max(100, highRef.current * 100) } });
    // A stacked chart's series each fill down to the axis, so the highest (the top of the stack) goes first and the lower ones are drawn over it.
    const inOrder = <T,>(items: T[]): T[] => (data.kind === 'stacked' ? [...items].reverse() : items);
    const held = seriesRef.current;

    if (held.data !== data) {
      // The period is in the key: a change from 1-minute to hourly bars is a different time scale, so the view is fitted again.
      const key = `${data.kind}|${periodMinutes}|${data.series.map((x) => `${x.ticker}:${x.color}`).join(',')}`;
      const fit = held.key !== key;
      if (fit) {
        for (const api of held.api) chart.removeSeries(api);
        const api = inOrder(data.series).map((x) =>
          data.kind === 'stacked'
            ? chart.addSeries(AreaSeries, { lineColor: x.color, topColor: x.color, bottomColor: x.color, lineWidth: 1, priceFormat: percentFormat, lastValueVisible: false, priceLineVisible: false, autoscaleInfoProvider: stackedScale })
            : chart.addSeries(LineSeries, { color: x.color, lineWidth: 2, priceFormat: percentFormat, lastValueVisible: false, priceLineVisible: false, autoscaleInfoProvider: fixedScale }),
        );
        seriesRef.current = { key, data, api };
      } else {
        held.data = data;
      }
      highRef.current = data.maxValue;
      // A line with no mid is a gap, which Lightweight Charts takes as a point with a time and no value.
      inOrder(data.series).forEach((x, i) => seriesRef.current.api[i]!.setData(x.points.map(toChartPoint) as never));
      if (fit) fitView(chart, el, 0);
      return;
    }

    if (column) {
      // A push: the live point only. Its time is the last the series hold (or the same slot's), so this replaces or adds one point.
      highRef.current = Math.max(highRef.current, column.maxValue);
      inOrder(column.points).forEach((p, i) => held.api[i]!.update(toChartPoint(p) as never));
    }
    // A push the data can't take in place arrives as new data (see `pushed`), which is set above. Nothing is left to do here without a column.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `fitView` only reads refs; `periodMinutes` is in the series' key through `data`
  }, [data, column, generation]);

  /**
   * The first view of a set of markets: everything, fitted. Lightweight Charts applies it on its next animation frame, and a pop-out can
   * have been given its real size only by then, so a frame later the size and the points are compared with those the fit was made on, and
   * it is made again if they differ (`refitAfterFrame`). The frame is the chart's own window's.
   */
  function fitView(chart: IChartApi, el: HTMLElement, refits: number): void {
    chart.timeScale().fitContent();
    const fittedOn = fitBasis((dataRef.current?.times ?? []).map((time) => ({ time })));
    const widthAtFit = widthRef.current;
    const fit = ++fitsRef.current;
    const win = el.ownerDocument.defaultView ?? window;
    win.requestAnimationFrame(() => {
      if (chartRef.current !== chart || fit !== fitsRef.current) return;
      const w = el.clientWidth;
      const resized = w > 0 && w !== widthAtFit;
      if (resized) {
        chart.resize(w, Math.max(el.clientHeight, 10));
        widthRef.current = w;
      }
      const holds = fitBasis((dataRef.current?.times ?? []).map((time) => ({ time })));
      if ((resized && refits < MAX_REFITS) || refitAfterFrame(fittedOn, holds, refits)) fitView(chart, el, refits + 1);
    });
  }

  // The legend and the total, from the newest point: the push's, or the data's own last.
  const lastPoints = data && !data.empty ? (column ? column.points : data.series.map((x) => x.points[x.points.length - 1]!)) : [];
  const top = data && !data.empty && data.kind === 'stacked' ? lastPoints[lastPoints.length - 1]?.value : undefined;

  return (
    <div className={s.root} data-testid="ladder-chart">
      {data && !data.empty && (
        <ul className={s.legend}>
          {data.series.map((x, i) => (
            <li key={x.ticker} className={s.item}>
              <span className={s.swatch} style={{ background: x.color }} />
              {x.label}
              {lastPoints[i]?.missing && (
                <span className={s.noMid} title="This market has had no mid yet in this window: both sides of its book are empty, the book is crossed, or one side is empty and the other doesn't pin the price (a lone bid under 90% or ask over 10%). A stacked chart counts it as 0; a line chart leaves a gap.">
                  no mid
                </span>
              )}
            </li>
          ))}
          {top != null && (
            <li className={s.total} title="The sum of the mids: above 100% is the book's overround.">
              total {formatScalePercent(top * 100)}
            </li>
          )}
        </ul>
      )}
      <div className={s.plot}>
        <div ref={host} className={s.host} />
        {history === null && <div className={s.status}>{failed ? "couldn't read the history" : 'loading'}</div>}
        {data?.empty && <div className={s.status}>no history</div>}
      </div>
    </div>
  );
}

/** A line chart's scale is 0 to 100%; the scale is fixed, not fitted to the data. */
const fixedScale = () => ({ priceRange: { minValue: 0, maxValue: 100 } });
