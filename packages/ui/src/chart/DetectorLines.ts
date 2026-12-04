/**
 * The lines a shown detector draws (`DetectorLine`: step 5's levels, step 6's trendlines and channels), as a primitive of the candle
 * series: Lightweight Charts' own price lines run the whole width, and a detector's line runs from its first swing to the bar it ended at. Each is 1 px, over the
 * candles, in the colour it is given; one whose ends aren't on the chart's time scale is skipped.
 */
import type { DetectorLine } from '@improvedbroccoli/detect';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, SeriesAttachedParameter, SeriesType, Time, UTCTimestamp } from 'lightweight-charts';

export interface ColouredLine {
  line: DetectorLine;
  colour: string;
}

export class DetectorLines implements ISeriesPrimitive<Time> {
  private lines: readonly ColouredLine[] = [];
  private params: SeriesAttachedParameter<Time, SeriesType> | undefined;
  private readonly views: IPrimitivePaneView[] = [{ renderer: () => ({ draw: (target) => this.draw(target) }) }];

  attached(params: SeriesAttachedParameter<Time, SeriesType>): void {
    this.params = params;
  }

  detached(): void {
    this.params = undefined;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  set(lines: readonly ColouredLine[]): void {
    this.lines = lines;
    this.params?.requestUpdate();
  }

  private draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
    const params = this.params;
    if (!params || this.lines.length === 0) return;
    const scale = params.chart.timeScale();
    target.useMediaCoordinateSpace(({ context }) => {
      context.lineWidth = 1;
      for (const { line, colour } of this.lines) {
        const x1 = scale.timeToCoordinate(line.from.time as UTCTimestamp);
        const x2 = scale.timeToCoordinate(line.to.time as UTCTimestamp);
        const y1 = params.series.priceToCoordinate(line.from.price);
        const y2 = params.series.priceToCoordinate(line.to.price);
        if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
        context.strokeStyle = colour;
        context.beginPath();
        context.moveTo(x1, Math.round(y1) + 0.5);
        context.lineTo(x2, Math.round(y2) + 0.5);
        context.stroke();
      }
    });
  }
}
