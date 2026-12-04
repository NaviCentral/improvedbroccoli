/**
 * An instrument's drawings on a chart (decision 57, 177a), as a primitive of the candle series, as the detectors' lines are drawn
 * (`chart/DetectorLines.ts`): each drawing's line (`segmentOf`) 2 px wide in the accent colour, the one under way dashed from its first
 * anchor to the crosshair, and a horizontal line's price on the price axis, as TradingView labels its own. Anchors are placed on the
 * bars the chart shows (`logicalOf`), so a drawing made at one interval sits at the same time and price at every other. The drawing
 * selected shows its handles (step 2): a square at each anchor of a trend line, one on a horizontal line at its anchor's time (or the
 * middle, its time off the chart). With the cursor in hand, the pointer over a drawing is a move cursor (the library's primitive hit
 * test), and `hit` tells the chart's hook what it is on.
 */
import type { Drawing, DrawingPoint } from '@improvedbroccoli/protocol';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, ISeriesPrimitiveAxisView, Logical, PrimitiveHoveredItem, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts';
import { logicalOf } from '../chart/candle-model';
import { hitTest, segmentOf, shownPrice, type Hit, type Placing, type Scales } from './drawing-model';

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
  /** The axis label's text colour, on the line's colour; the handles' inside. */
  labelText: string;
  background: string;
  /** The drawing selected (its handles shown), and whether the cursor is in hand (drawings can be taken). */
  selected: string | null;
  editable: boolean;
}

const EMPTY: DrawingScene = { drawings: [], placing: null, hover: null, points: [], stepSec: 60, view: 'yes', colour: '#000', labelText: '#fff', background: '#000', selected: null, editable: false };
/** A handle's side, px. */
const HANDLE_PX = 8;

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

  /** What the pointer at (x, y) on the pane is on (`hitTest`), or null. */
  hit(x: number, y: number): Hit | null {
    const s = this.scales(this.params?.chart.timeScale().width() ?? 0);
    return s ? hitTest(this.scene.drawings, s, x, y) : null;
  }

  /** The library's hit test: with the cursor in hand, a drawing under the pointer shows a move cursor. */
  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    if (!this.scene.editable) return null;
    const h = this.hit(x, y);
    return h ? { externalId: h.id, zOrder: 'normal', cursorStyle: 'move' } : null;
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
      const chosen = drawings.find((d) => d.id === this.scene.selected);
      const seg = chosen ? segmentOf(chosen.kind, chosen.points, s) : null;
      if (chosen && seg) {
        const at = s.x(chosen.points[0]!.time);
        const ends: [number, number][] = chosen.kind === 'trendLine' ? [[seg.x1, seg.y1], [seg.x2, seg.y2]] : [[at !== null && at >= 0 && at <= mediaSize.width ? at : mediaSize.width / 2, seg.y1]];
        context.lineWidth = 1.5;
        context.fillStyle = this.scene.background;
        for (const [x, y] of ends) {
          context.fillRect(x - HANDLE_PX / 2, y - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
          context.strokeRect(x - HANDLE_PX / 2, y - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
        }
      }
    });
  }
}
