/**
 * High-low (decision 59; the parity phase's slice 3, step 3): a body from each bar's high to its low, in the series' colour (the accent),
 * TradingView's look unverified. A custom series of the chart library, so its last value, on the axis and as the price line, is the bar's
 * real close (`priceValueBuilder` ends with it; drawn as candles, it would be the low); it takes no part in the axis's range.
 */
import { customSeriesDefaultOptions, type CustomData, type CustomSeriesOptions, type CustomSeriesPricePlotValues, type CustomSeriesWhitespaceData, type ICustomSeriesPaneRenderer, type ICustomSeriesPaneView, type PaneRendererCustomData, type PriceToCoordinateConverter, type Time } from 'lightweight-charts';

export interface HighLowData extends CustomData<Time> {
  high: number;
  low: number;
  close: number;
}

type Target = Parameters<ICustomSeriesPaneRenderer['draw']>[0];

class HighLowRenderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, HighLowData> | null = null;
  options: CustomSeriesOptions | null = null;

  draw(target: Target, priceToY: PriceToCoordinateConverter): void {
    const { data, options } = this;
    if (!data || !options || data.visibleRange === null) return;
    const { from, to } = data.visibleRange;
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
      const w = Math.max(1, Math.round(data.barSpacing * data.conflationFactor * hr * 0.6));
      ctx.fillStyle = options.color;
      for (const b of data.bars.slice(from, to)) {
        const d = b.originalData as Partial<HighLowData>;
        if (d.high === undefined || d.low === undefined) continue;
        const [high, low] = [priceToY(d.high), priceToY(d.low)];
        if (high === null || low === null) continue;
        ctx.fillRect(Math.round(b.x * hr - w / 2), Math.round(high * vr), w, Math.max(1, Math.round((low - high) * vr)));
      }
    });
  }
}

export class HighLowSeries implements ICustomSeriesPaneView<Time, HighLowData, CustomSeriesOptions> {
  private readonly drawer = new HighLowRenderer();

  renderer(): ICustomSeriesPaneRenderer {
    return this.drawer;
  }

  update(data: PaneRendererCustomData<Time, HighLowData>, options: CustomSeriesOptions): void {
    this.drawer.data = data;
    this.drawer.options = options;
  }

  priceValueBuilder(d: HighLowData): CustomSeriesPricePlotValues {
    return [d.low, d.high, d.close];
  }

  isWhitespace(d: HighLowData | CustomSeriesWhitespaceData<Time>): d is CustomSeriesWhitespaceData<Time> {
    return (d as Partial<HighLowData>).close === undefined;
  }

  defaultOptions(): CustomSeriesOptions {
    return { ...customSeriesDefaultOptions };
  }
}
