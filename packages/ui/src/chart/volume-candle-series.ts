/**
 * Volume candles (decision 59; the parity phase's slice 3, step 3), TradingView's: candles each as wide as its volume among the bars in
 * view (the most-traded the full bar width, a bar with no volume a hairline), in the rising colour when it closed at or above its open,
 * else the falling one. A custom series of the chart library: what it draws is `chart-type.ts`'s (`displayData`); its prices the low,
 * the high and the close; it takes no part in the axis's range (the candles keep it, on the real bars).
 */
import { customSeriesDefaultOptions, type CustomData, type CustomSeriesOptions, type CustomSeriesPricePlotValues, type CustomSeriesWhitespaceData, type ICustomSeriesPaneRenderer, type ICustomSeriesPaneView, type PaneRendererCustomData, type PriceToCoordinateConverter, type Time } from 'lightweight-charts';

export interface VolumeCandleData extends CustomData<Time> {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface VolumeCandleOptions extends CustomSeriesOptions {
  upColor: string;
  downColor: string;
}

type Target = Parameters<ICustomSeriesPaneRenderer['draw']>[0];

/** A candle's width at its volume, as a share of the bar's: a hairline's share for none, the whole for the most in view. */
export const volumeShare = (volume: number, most: number): number => (most > 0 && volume > 0 ? 0.15 + 0.85 * Math.min(1, volume / most) : 0.15);

class VolumeCandleRenderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, VolumeCandleData> | null = null;
  options: VolumeCandleOptions | null = null;

  draw(target: Target, priceToY: PriceToCoordinateConverter): void {
    const { data, options } = this;
    if (!data || !options || data.visibleRange === null) return;
    const { from, to } = data.visibleRange;
    const bars = data.bars.slice(from, to).filter((b) => (b.originalData as Partial<VolumeCandleData>).close !== undefined);
    const most = Math.max(0, ...bars.map((b) => (b.originalData as VolumeCandleData).volume));
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
      const full = Math.max(1, data.barSpacing * data.conflationFactor * hr * 0.8);
      for (const b of bars) {
        const d = b.originalData as VolumeCandleData;
        const open = priceToY(d.open);
        const high = priceToY(d.high);
        const low = priceToY(d.low);
        const close = priceToY(d.close);
        if (open === null || high === null || low === null || close === null) continue;
        const x = b.x * hr;
        ctx.fillStyle = d.close >= d.open ? options.upColor : options.downColor;
        ctx.fillRect(Math.round(x - hr / 2), Math.round(high * vr), Math.max(1, Math.round(hr)), Math.max(1, Math.round((low - high) * vr)));
        const w = Math.max(1, full * volumeShare(d.volume, most));
        const top = Math.min(open, close) * vr;
        ctx.fillRect(Math.round(x - w / 2), Math.round(top), Math.round(w), Math.max(1, Math.round(Math.abs(close - open) * vr)));
      }
    });
  }
}

export class VolumeCandleSeries implements ICustomSeriesPaneView<Time, VolumeCandleData, VolumeCandleOptions> {
  private readonly drawer = new VolumeCandleRenderer();

  renderer(): ICustomSeriesPaneRenderer {
    return this.drawer;
  }

  update(data: PaneRendererCustomData<Time, VolumeCandleData>, options: VolumeCandleOptions): void {
    this.drawer.data = data;
    this.drawer.options = options;
  }

  priceValueBuilder(d: VolumeCandleData): CustomSeriesPricePlotValues {
    return [d.low, d.high, d.close];
  }

  isWhitespace(d: VolumeCandleData | CustomSeriesWhitespaceData<Time>): d is CustomSeriesWhitespaceData<Time> {
    return (d as Partial<VolumeCandleData>).close === undefined;
  }

  defaultOptions(): VolumeCandleOptions {
    return { ...customSeriesDefaultOptions, upColor: '#26a69a', downColor: '#ef5350' };
  }
}
