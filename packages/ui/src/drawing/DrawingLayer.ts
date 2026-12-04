/**
 * An instrument's drawings on a chart (decision 57, 177a), as a primitive of the candle series, as the detectors' lines are drawn
 * (`chart/DetectorLines.ts`): each drawing's line (`segmentOf`) 2 px wide in the accent colour, the one under way dashed from its first
 * anchor to the crosshair, and a horizontal line's price on the price axis, as TradingView labels its own. Anchors are placed on the
 * bars the chart shows (`logicalOf`), so a drawing made at one interval sits at the same time and price at every other.
 */
import type { Drawing, DrawingPoint } from '@improvedbroccoli/protocol';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, ISeriesPrimitiveAxisView, Logical, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts';
import { logicalOf } from '../chart/candle-model';
import { segmentOf, shownPrice, type Placing, type Scales } from './drawing-model';

/** What the layer draws: the drawings, the one under way with the crosshair's point, and how the chart lays out time and price. */
export interface DrawingScene {
  drawings: readonly Drawing[];
  placing: Placing | null;
  hover: DrawingPoint | null;
  /** The chart's points' times, and its slot's length (s): where a time sits (`logicalOf`). */
  points: readonly { time: number }[];
  stepSec: number;
  view: 'yes' | 'no';
  colour: string;
  /** The axis label's text colour, on the line's colour. */
  labelText: string;
}

const EMPTY: DrawingScene = { drawings: [], placing: null, hover: null, points: [], stepSec: 60, view: 'yes', colour: '#000', labelText: '#fff' };

export class DrawingLayer implements ISeriesPrimitive<Time> {
  private scene: DrawingScene = EMPTY;
  private params: SeriesAttachedParameter<Time, SeriesType> | undefined;
  private readonly views: IPrimitivePaneView[] = [{ renderer: () => ({ draw: (target) => this.draw(target) }) }];
  private axisViews: ISeriesPrimitiveAxisView[] = [];

  attached(params: SeriesAttachedParameter<Time, SeriesType>): void {
    this.params = params;
  }

  detached(): void {
    this.params = undefined;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.axisViews;
  }

  updateAllViews(): void {
    const p = this.params;
    const { drawings, view, colour, labelText } = this.scene;
    if (!p) return;
    this.axisViews = drawings
      .filter((d) => d.kind === 'horizontalLine')
      .flatMap((d) => {
        const price = shownPrice(d.points[0]!.price, view);
        const y = p.series.priceToCoordinate(price);
        return y === null ? [] : [{ coordinate: () => y, text: () => p.series.priceFormatter().format(price), textColor: () => labelText, backColor: () => colour }];
      });
  }

  set(scene: DrawingScene): void {
    this.scene = scene;
    this.params?.requestUpdate();
  }

  private scales(width: number): Scales | null {
    const p = this.params;
    if (!p) return null;
    const scale = p.chart.timeScale();
    const { points, stepSec, view } = this.scene;
    return {
      x: (time) => {
        const l = logicalOf(points, time, stepSec);
        return l === null ? null : scale.logicalToCoordinate(l as Logical);
      },
      y: (price) => p.series.priceToCoordinate(shownPrice(price, view)),
      width,
    };
  }

  private draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
    const { drawings, placing, hover, colour } = this.scene;
    if (drawings.length === 0 && placing === null) return;
    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      const s = this.scales(mediaSize.width);
      if (!s) return;
      context.strokeStyle = colour;
      context.lineWidth = 2;
      const stroke = (seg: { x1: number; y1: number; x2: number; y2: number } | null) => {
        if (!seg) return;
        context.beginPath();
        context.moveTo(seg.x1, seg.y1);
        context.lineTo(seg.x2, seg.y2);
        context.stroke();
      };
      for (const d of drawings) stroke(segmentOf(d.kind, d.points, s));
      if (placing && hover) {
        context.setLineDash([6, 4]);
        stroke(segmentOf(placing.kind, [...placing.points, hover], s));
        context.setLineDash([]);
      }
    });
  }
}
