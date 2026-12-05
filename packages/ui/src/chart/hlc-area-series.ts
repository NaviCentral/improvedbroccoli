/**
 * The HLC area (decision 59; the parity phase's slice 3, step 2), TradingView's: each bar's high, low and close, the area between the
 * highs and the closes filled in one colour, between the closes and the lows in another, the closes a line over them; a slot with no
 * candle breaks the area. A custom series of the chart library: what it draws is `chart-type.ts`'s (`displayData`), its prices the low,
 * the high and the close (the axis's range and the last value are the close's series' own, the candles keeping the axis: it takes no part).
 */
import { customSeriesDefaultOptions, type CustomData, type CustomSeriesOptions, type CustomSeriesPricePlotValues, type CustomSeriesWhitespaceData, type ICustomSeriesPaneRenderer, type ICustomSeriesPaneView, type PaneRendererCustomData, type PriceToCoordinateConverter, type Time } from 'lightweight-charts';

export interface HlcData extends CustomData<Time> {
  high: number;
  low: number;
  close: number;
}

export interface HlcAreaOptions extends CustomSeriesOptions {
  /** The fill between the highs and the closes, and between the closes and the lows. */
  highFill: string;
  lowFill: string;
  /** The closes' line, and its width (px). */
  closeColor: string;
  closeWidth: number;
}

type Target = Parameters<ICustomSeriesPaneRenderer['draw']>[0];

class HlcAreaRenderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, HlcData> | null = null;
  options: HlcAreaOptions | null = null;

  draw(target: Target, priceToY: PriceToCoordinateConverter): void {
    const { data, options } = this;
    if (!data || !options || data.visibleRange === null) return;
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
      // The bars in view (and one each side, so the area reaches the edges), in runs broken by a slot with no candle.
      const runs: { x: number; high: number; low: number; close: number }[][] = [];
      let run: { x: number; high: number; low: number; close: number }[] = [];
      const from = Math.max(0, data.visibleRange!.from - 1);
      const to = Math.min(data.bars.length, data.visibleRange!.to + 1);
      for (let i = from; i < to; i++) {
        const b = data.bars[i]!;
        const d = b.originalData as Partial<HlcData>;
        const [high, low, close] = [d.high, d.low, d.close].map((p) => (p === undefined ? null : priceToY(p)));
        if (high === null || low === null || close === null || high === undefined || low === undefined || close === undefined) {
          if (run.length > 0) runs.push(run);
          run = [];
          continue;
        }
        run.push({ x: b.x * hr, high: high * vr, low: low * vr, close: close * vr });
      }
      if (run.length > 0) runs.push(run);
      const band = (r: typeof run, top: 'high' | 'close', bottom: 'close' | 'low', fill: string) => {
        ctx.beginPath();
        r.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p[top]) : ctx.lineTo(p.x, p[top])));
        for (let i = r.length - 1; i >= 0; i--) ctx.lineTo(r[i]!.x, r[i]![bottom]);
        ctx.closePath();
        ctx.fillStyle = fill;
        ctx.fill();
      };
      for (const r of runs) {
        band(r, 'high', 'close', options.highFill);
        band(r, 'close', 'low', options.lowFill);
        ctx.beginPath();
        r.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.close) : ctx.lineTo(p.x, p.close)));
        ctx.strokeStyle = options.closeColor;
        ctx.lineWidth = options.closeWidth * hr;
        ctx.stroke();
      }
    });
  }
}

export class HlcAreaSeries implements ICustomSeriesPaneView<Time, HlcData, HlcAreaOptions> {
  private readonly drawer = new HlcAreaRenderer();

  renderer(): ICustomSeriesPaneRenderer {
    return this.drawer;
  }

  update(data: PaneRendererCustomData<Time, HlcData>, options: HlcAreaOptions): void {
    this.drawer.data = data;
    this.drawer.options = options;
  }

  priceValueBuilder(d: HlcData): CustomSeriesPricePlotValues {
    return [d.low, d.high, d.close];
  }

  isWhitespace(d: HlcData | CustomSeriesWhitespaceData<Time>): d is CustomSeriesWhitespaceData<Time> {
    return (d as Partial<HlcData>).close === undefined;
  }

  defaultOptions(): HlcAreaOptions {
    return { ...customSeriesDefaultOptions, highFill: 'rgba(38,166,154,0.25)', lowFill: 'rgba(239,83,80,0.25)', closeColor: '#2962ff', closeWidth: 2 };
  }
}
