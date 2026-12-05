/**
 * A chart's display series (decision 59; the parity phase's slice 3): the series of the chart's type, drawn over its candle series, which
 * is see-through then (`candleStyle`); none for candles. What it draws is `chart-type.ts`'s (`displayData`); it takes no part in the
 * price axis's range (the candles keep it, on the real bars), and its colours are the theme's: a line's (with markers, or stepped) and an
 * area's the accent, the bars', the columns' and the baseline's the rising and falling ones, the HLC area's fills those and its close the
 * accent (`hlc-area-series.ts`, a custom series).
 */
import type { ChartType } from '@improvedbroccoli/protocol';
import { AreaSeries, BarSeries, BaselineSeries, CandlestickSeries, HistogramSeries, LineSeries, LineType, type IChartApi, type ISeriesApi, type PriceFormat, type SeriesType } from 'lightweight-charts';
import { withAlpha } from '../theme/theme';
import type { ChartPoint } from './bar-grid';
import { baselineLevel, displayData, type TypeColours } from './chart-type';
import { HighLowSeries } from './high-low-series';
import { HlcAreaSeries } from './hlc-area-series';
import { VolumeCandleSeries } from './volume-candle-series';

/** The width of a line's, an area's and a baseline's line, px. */
const LINE_PX = 2;

export class DisplaySeries {
  private series: ISeriesApi<SeriesType> | null = null;
  private type: ChartType = 'candles';
  /** The points last drawn, drawn again when the colours change (hollow candles' and columns' colours are each bar's own). */
  private points: readonly ChartPoint[] = [];

  /**
   * `under` is the chart's candle series: the display series is put just under it at each type change, so everything resting on it
   * (the drawings, the detections' and fills' marks, the price lines), the volume, the indicators and the bid and ask lines, all made
   * after it or on it, are drawn over the type's series, not under (the library draws a series' primitives and price lines with it).
   */
  constructor(
    private readonly chart: IChartApi,
    private readonly priceFormat: () => PriceFormat,
    private readonly under: () => ISeriesApi<SeriesType> | undefined,
  ) {}

  /** Draws the chart as `type` (the series made afresh, the old one removed), over `points`; candles: none. */
  setType(type: ChartType, c: TypeColours, points: readonly ChartPoint[]): void {
    this.remove();
    this.type = type;
    if (type === 'candles') return;
    const common = { priceFormat: this.priceFormat(), autoscaleInfoProvider: () => null };
    this.series =
      type === 'hollowCandles' || type === 'heikinAshi'
        ? this.chart.addSeries(CandlestickSeries, { ...common, borderVisible: type === 'hollowCandles' })
        : type === 'highLow'
          ? (this.chart.addCustomSeries(new HighLowSeries(), common) as unknown as ISeriesApi<SeriesType>)
        : type === 'volumeCandles'
          ? (this.chart.addCustomSeries(new VolumeCandleSeries(), common) as unknown as ISeriesApi<SeriesType>)
      : type === 'bars'
        ? this.chart.addSeries(BarSeries, common)
        : type === 'line' || type === 'lineMarkers' || type === 'stepLine'
          ? this.chart.addSeries(LineSeries, { ...common, lineWidth: LINE_PX, pointMarkersVisible: type === 'lineMarkers', lineType: type === 'stepLine' ? LineType.WithSteps : LineType.Simple })
          : type === 'hlcArea'
            ? (this.chart.addCustomSeries(new HlcAreaSeries(), common) as unknown as ISeriesApi<SeriesType>)
          : type === 'area'
            ? this.chart.addSeries(AreaSeries, { ...common, lineWidth: LINE_PX })
            : type === 'baseline'
              ? this.chart.addSeries(BaselineSeries, { ...common, lineWidth: LINE_PX })
              : this.chart.addSeries(HistogramSeries, common);
    const below = this.under();
    if (below) this.series.setSeriesOrder(below.seriesOrder());
    this.points = points;
    this.colours(c);
  }

  /** The points drawn afresh (a column's colour reads the close before, and the baseline's level all of them). */
  setData(points: readonly ChartPoint[], c: TypeColours): void {
    this.points = points;
    const s = this.series;
    if (!s) return;
    s.setData(displayData(this.type, points, c) as never);
    const level = this.type === 'baseline' ? baselineLevel(points) : null;
    if (level !== null) s.applyOptions({ baseValue: { type: 'price', price: level } } as never);
  }

  /** The theme's colours, and the points drawn again in them (each bar's own colours are its data's). A custom series' axis label takes its `color`: the accent. */
  colours(c: TypeColours): void {
    const s = this.series;
    if (!s) return;
    const options =
      this.type === 'bars'
        ? { upColor: c.up, downColor: c.down }
        : this.type === 'volumeCandles'
          ? { upColor: c.up, downColor: c.down, color: c.accent }
          : this.type === 'highLow'
            ? { color: c.accent }
            : this.type === 'heikinAshi' || this.type === 'hollowCandles'
              ? { upColor: c.up, downColor: c.down, borderUpColor: c.up, borderDownColor: c.down, wickUpColor: c.up, wickDownColor: c.down }
        : this.type === 'line' || this.type === 'lineMarkers' || this.type === 'stepLine'
          ? { color: c.accent }
          : this.type === 'hlcArea'
            ? { highFill: withAlpha(c.up, 0.25), lowFill: withAlpha(c.down, 0.25), closeColor: c.accent, color: c.accent }
          : this.type === 'area'
            ? { lineColor: c.accent, topColor: withAlpha(c.accent, 0.28), bottomColor: withAlpha(c.accent, 0.02) }
            : this.type === 'baseline'
              ? { topLineColor: c.up, topFillColor1: withAlpha(c.up, 0.28), topFillColor2: withAlpha(c.up, 0.05), bottomLineColor: c.down, bottomFillColor1: withAlpha(c.down, 0.05), bottomFillColor2: withAlpha(c.down, 0.28) }
              : { color: c.up };
    s.applyOptions(options as never);
    this.setData(this.points, c);
  }

  /** The price axis's format changed (a perp's decimals). */
  formatChanged(): void {
    this.series?.applyOptions({ priceFormat: this.priceFormat() });
  }

  remove(): void {
    if (this.series) this.chart.removeSeries(this.series);
    this.series = null;
  }
}
