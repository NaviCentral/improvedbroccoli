/**
 * An instrument's drawings on a chart (decision 57, 177a), as a primitive of the candle series, as the detectors' lines are drawn
 * (`chart/DetectorLines.ts`): each drawing's shape (`shapeOf`) in the accent colour, its lines 2 px wide, its dashed lines 1 px, its
 * inside filled faintly and its levels' words beside them; the one under way dashed to the crosshair; and a horizontal line's or
 * ray's price on the price axis, as TradingView labels its own. Anchors are placed on the bars the chart shows (`logicalOf`), so a
 * drawing made at one interval sits at the same time and price at every other. The drawing selected shows its handles (step 2): a
 * square at each of its anchors (a horizontal line's at its anchor's time, or the middle, its time off the chart). With the cursor in
 * hand, the pointer over a drawing is a move cursor (the library's primitive hit test), and `hit` tells the chart's hook what it is on.
 */
import type { Drawing, DrawingPoint } from '@improvedbroccoli/protocol';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, ISeriesPrimitiveAxisView, Logical, PrimitiveHoveredItem, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts';
import { logicalOf } from '../chart/candle-model';
import { hitTest, measureOf, shapeOf, shownPrice, type Hit, type Placing, type Scales, type Shape } from './drawing-model';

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
  /** The theme's font, for the words; the up and down colours, for the measure. */
  font: string;
  up: string;
  down: string;
  /** The measure shown (its second point the pointer's while it is placed), or none. */
  measure: { a: DrawingPoint; b: DrawingPoint } | null;
  /** The drawing selected (its handles shown), and whether the cursor is in hand (drawings can be taken). */
  selected: string | null;
  editable: boolean;
}

const EMPTY: DrawingScene = { drawings: [], placing: null, hover: null, points: [], stepSec: 60, view: 'yes', colour: '#000', labelText: '#fff', background: '#000', font: 'sans-serif', up: '#0f0', down: '#f00', measure: null, selected: null, editable: false };
/** A handle's side, px. */
const HANDLE_PX = 8;

export class DrawingLayer implements ISeriesPrimitive<Time> {
  private scene: DrawingScene = EMPTY;
  private params: SeriesAttachedParameter<Time, SeriesType> | undefined;
  private readonly views: IPrimitivePaneView[] = [{ renderer: () => ({ draw: (target) => this.draw(target) }) }];
  private axisViews: ISeriesPrimitiveAxisView[] = [];
  /** A canvas of its own to measure words on. */
  private measuring: CanvasRenderingContext2D | null | undefined;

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
      .filter((d) => d.kind === 'horizontalLine' || d.kind === 'horizontalRay')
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
    const s = this.scales(this.params?.chart.timeScale().width() ?? 0, this.params?.chart.panes()[0]?.getHeight() ?? 0);
    return s ? hitTest(this.scene.drawings, s, x, y) : null;
  }

  /** The library's hit test: with the cursor in hand, a drawing under the pointer shows a move cursor. */
  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    if (!this.scene.editable) return null;
    const h = this.hit(x, y);
    return h ? { externalId: h.id, zOrder: 'normal', cursorStyle: 'move' } : null;
  }

  private scales(width: number, height: number): Scales | null {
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
      height,
      shown: (price) => shownPrice(price, view),
      format: (value) => p.series.priceFormatter().format(value),
      textWidth: (text, size) => {
        const ctx = (this.measuring ??= document.createElement('canvas').getContext('2d'));
        if (!ctx) return text.length * size * 0.6;
        ctx.font = `${size}px ${this.scene.font}`;
        return ctx.measureText(text).width;
      },
    };
  }

  /** The bars from one time to another on the chart's points (whole, as the measure counts them). */
  private barsBetween(from: number, to: number): number {
    const { points, stepSec } = this.scene;
    const [a, b] = [logicalOf(points, from, stepSec), logicalOf(points, to, stepSec)];
    return a === null || b === null ? 0 : Math.round(b - a);
  }

  private draw(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
    const { drawings, placing, hover, colour, measure } = this.scene;
    if (drawings.length === 0 && placing === null && measure === null) return;
    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      const s = this.scales(mediaSize.width, mediaSize.height);
      if (!s) return;
      context.strokeStyle = colour;
      context.fillStyle = colour;
      const stroke = (seg: { x1: number; y1: number; x2: number; y2: number }) => {
        context.beginPath();
        context.moveTo(seg.x1, seg.y1);
        context.lineTo(seg.x2, seg.y2);
        context.stroke();
      };
      const paint = (shape: Shape | null, underWay: boolean) => {
        if (!shape) return;
        if (shape.fill) {
          context.globalAlpha = 0.12;
          context.beginPath();
          shape.fill.forEach((p, i) => (i === 0 ? context.moveTo(p.x, p.y) : context.lineTo(p.x, p.y)));
          context.closePath();
          context.fill();
          context.globalAlpha = 1;
        }
        context.lineWidth = 2;
        context.setLineDash(underWay ? [6, 4] : []);
        shape.lines.forEach(stroke);
        context.lineWidth = 1;
        context.setLineDash([4, 4]);
        shape.dashed.forEach(stroke);
        context.setLineDash([]);
        context.textBaseline = 'bottom';
        for (const l of shape.labels) {
          context.font = `${l.size}px ${this.scene.font}`;
          context.fillText(l.text, l.x + 2, l.y - 2);
        }
      };
      for (const d of drawings) paint(shapeOf(d, s), false);
      if (placing && hover) paint(shapeOf({ kind: placing.kind, points: [...placing.points, hover] }, s), true);
      const m = this.scene.measure;
      const ruler = m ? measureOf(m.a, m.b, this.barsBetween(m.a.time, m.b.time), s) : null;
      if (ruler) {
        context.strokeStyle = context.fillStyle = ruler.up ? this.scene.up : this.scene.down;
        paint(ruler.shape, false);
        context.strokeStyle = context.fillStyle = colour;
      }
      const chosen = drawings.find((d) => d.id === this.scene.selected);
      if (chosen && shapeOf(chosen, s)) {
        const handles = chosen.points.flatMap((p) => {
          const [x, y] = [s.x(p.time), s.y(p.price)];
          if (x === null || y === null) return [];
          // A horizontal line's handle stays on the pane when its anchor's time is off it.
          return [[chosen.kind === 'horizontalLine' && (x < 0 || x > mediaSize.width) ? mediaSize.width / 2 : x, y] as const];
        });
        context.lineWidth = 1.5;
        context.fillStyle = this.scene.background;
        for (const [x, y] of handles) {
          context.fillRect(x - HANDLE_PX / 2, y - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
          context.strokeRect(x - HANDLE_PX / 2, y - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
        }
      }
    });
  }
}
