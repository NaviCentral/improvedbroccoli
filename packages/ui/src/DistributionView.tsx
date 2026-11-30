/**
 * The distribution of an event's outcome, drawn under the ladder: 50 quantile dots on a value axis, the cumulative curve
 * above them, the median, the middle 68% shaded as the "expected range", and the mean when the open-ended outcomes are small enough to allow one.
 * The median and the expected range are named in the heading (with a key to their marks), never in the plot, so no label can lie over another or over the line.
 * The plot fills what its container gives it, and is drawn again at the size it has.
 * The maths is `distribution-model.ts`; this places it. It is an SVG, in the tokens' colours through its stylesheet, so a change of the
 * theme needs no redraw logic. A quantile in an open tail is drawn at the tail's edge, hollow and labelled ("below 70"), because the
 * tail has no shape to put it in.
 *
 * Where the probabilities come from is said in the header: fair (with the method the bins came from, and a word when that is not the
 * event's own), or reference prices (the margin is not removed from them). A threshold ladder whose prices were out of order is marked "adjusted".
 * With no distribution, the view says only why.
 */
import type { EventDistribution, EventProbabilitySource } from '@improvedbroccoli/protocol';
import { useMemo, useRef } from 'react';
import { buildDistribution, moveText, niceTicks, noShapeText, quantileText, shapeNotes, stackDots, valueText, type DistributionShape } from './distribution-model';
import s from './DistributionView.module.css';
import { reasonPhrase } from './event-grid-model';
import { distributionSourceText, probabilitySourceNote } from './ladder-model';
import { useElementSize } from './use-element-size';

export interface DistributionViewProps {
  distribution: EventDistribution;
  probability: EventProbabilitySource;
}

export function DistributionView({ distribution, probability }: DistributionViewProps) {
  return (
    <div className={s.root} data-testid="ladder-distribution">
      {distribution.kind === 'none' ? (
        <div className={s.none}>No distribution: {reasonPhrase(distribution.reason)}.</div>
      ) : (
        <DistributionPlot distribution={distribution} probability={probability} />
      )}
    </div>
  );
}

function DistributionPlot({ distribution, probability }: { distribution: Extract<EventDistribution, { kind: 'value' }>; probability: EventProbabilitySource }) {
  const { bins, adjusted } = distribution;
  const shape = useMemo(() => buildDistribution(bins), [bins]);
  const host = useRef<HTMLDivElement>(null);
  const size = useElementSize(host, 80);
  // The method the bins came from, which is not the event's own when that is worst-case (a per-side bound, not a forecast).
  const source = distributionSourceText(probability, distribution);

  return (
    <>
      <div className={s.head}>
        <span className={s.lead}>Market-implied</span>
        {source && (
          <span className={s.chip} data-testid="ladder-distribution-source" title={probabilitySourceNote(probability, distribution)}>
            {source}
          </span>
        )}
        {adjusted && (
          <span className={s.chip} title="The ladder's prices were out of order, so the distribution comes from the closest ordered set (the monotone fit).">
            adjusted
          </span>
        )}
        {shape ? <Summary shape={shape} /> : <span className={s.muted}>{noShapeText(bins)}</span>}
      </div>
      {shape && shapeNotes(shape).map((note) => <div key={note} className={s.note}>{note}</div>)}
      <div ref={host} className={s.plot}>
        {shape && <Chart shape={shape} w={size.w} h={size.h} />}
      </div>
    </>
  );
}

function Summary({ shape }: { shape: DistributionShape }) {
  return (
    <span className={s.summary}>
      <span title="Half the probability is below this value and half above.">
        <i className={s.keyMedian} />
        median: <b>{quantileText(shape.median)}</b>
      </span>
      <span title="The middle 68% of the distribution: 16% of the probability lies below this range and 16% above it.">
        <i className={s.keyBand} />
        expected range: <b>{moveText(shape.low68, shape.high68)}</b>
      </span>
      {shape.mean ? (
        <span title="The open-ended outcomes (“or below”, “or above”) are taken at their edges, so the mean is approximate.">
          mean: <b>≈ {valueText(shape.mean.value)}</b>
        </span>
      ) : (
        <span className={s.muted} title="The open-ended outcomes (“or below”, “or above”) have no known values, so a mean can't be told when they hold 2% or more.">
          no mean ({shape.meanNote})
        </span>
      )}
    </span>
  );
}

const PAD = { left: 40, right: 14, top: 8, bottom: 24 };
/** The gap between the curve's area and the dots' strip under it, which holds the tails' labels. */
const MID_GAP = 16;
/** The dots' strip takes this share of what is left, but never more than `MAX_STRIP` (dots are at most 5 wide, so a tall panel gives the rest to the curve). */
const STRIP_SHARE = 0.4;
const MAX_STRIP = 100;
/** The least height the dots' strip has, below the gap, in a short panel. */
const MIN_STRIP = 16;

function Chart({ shape, w, h }: { shape: DistributionShape; w: number; h: number }) {
  const innerW = Math.max(10, w - PAD.left - PAD.right);
  const baseline = h - PAD.bottom;
  const curveTop = PAD.top + 4;
  // The dots' strip takes a share, capped, and the curve the rest, so the plot is full at any height; a short panel still leaves the strip `MIN_STRIP`.
  const room = baseline - curveTop - MID_GAP;
  const stripHeight = Math.max(MIN_STRIP, Math.min(MAX_STRIP, room * STRIP_SHARE));
  const curveHeight = Math.max(8, room - stripHeight);
  const curveBottom = curveTop + curveHeight;
  const stripTop = curveBottom + MID_GAP;

  // The axis reaches a little past the outermost edges, so the dots and the curve's steps at an edge are not on the frame.
  const span = shape.max - shape.min;
  const margin = span > 0 ? span * 0.06 : 1;
  const d0 = shape.min - margin;
  const d1 = shape.max + margin;
  const x = (v: number) => PAD.left + ((v - d0) / (d1 - d0)) * innerW;
  const yCurve = (cum: number) => curveBottom - cum * (curveBottom - curveTop);

  const ticks = niceTicks(d0, d1, Math.max(2, Math.floor(innerW / 90)));
  const px = shape.dots.map((d) => x(d.value));
  const { rows, radius, shown, hidden } = stackDots(px, baseline - stripTop - 4);
  const gap = radius * 2 + 1;
  const dotY = (row: number) => baseline - radius - 1 - row * gap;

  const curvePath = [{ x: d0, cum: 0 }, ...shape.curve, { x: d1, cum: 1 }].map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.x).toFixed(1)},${yCurve(p.cum).toFixed(1)}`).join(' ');

  const bandL = x(shape.low68.value);
  const bandR = x(shape.high68.value);
  const medianX = x(shape.median.value);
  // A tail's column is labelled above its top dot that is drawn; the dots a capped column left out are counted in the label.
  const tallest = (tail: 'below' | 'above') => shape.dots.reduce((top, d, i) => (d.tail === tail && shown[i] ? Math.max(top, rows[i]! + 1) : top), 0);
  const hiddenIn = (tail: 'below' | 'above') => shape.dots.filter((d, i) => d.tail === tail && !shown[i]).length;
  const tailLabel = (tail: 'below' | 'above') => {
    const n = hiddenIn(tail);
    return `${quantileText(shape.dots.find((d) => d.tail === tail)!)}${n > 0 ? ` (+${n} more)` : ''}`;
  };
  // Hidden dots that are not in a tail (a closed bin narrower than a dot, holding much of the mass): counted above their column.
  const hiddenColumns = new Map<number, number>();
  shape.dots.forEach((d, i) => {
    if (!shown[i] && d.tail === null) hiddenColumns.set(Math.round(px[i]!), (hiddenColumns.get(Math.round(px[i]!)) ?? 0) + 1);
  });
  const columnTop = (col: number) => shape.dots.reduce((top, d, i) => (shown[i] && Math.round(px[i]!) === col ? Math.max(top, rows[i]! + 1) : top), 0);

  const label = `Market-implied distribution: median ${quantileText(shape.median)}, expected range ${moveText(shape.low68, shape.high68)}`;

  return (
    <svg className={s.svg} width={w} height={h} role="img" aria-label={label}>
      {/* the cumulative axis, 0 to 100% */}
      {[0, 0.5, 1].map((c) => (
        <g key={c}>
          <line className={s.grid} x1={PAD.left} x2={PAD.left + innerW} y1={yCurve(c)} y2={yCurve(c)} />
          <text className={s.axisText} x={PAD.left - 6} y={yCurve(c)} textAnchor="end" dominantBaseline="middle">
            {c * 100}%
          </text>
        </g>
      ))}

      {/* the value axis */}
      <line className={s.axis} x1={PAD.left} x2={PAD.left + innerW} y1={baseline} y2={baseline} />
      {ticks.map((t) => (
        <g key={t}>
          <line className={s.axis} x1={x(t)} x2={x(t)} y1={baseline} y2={baseline + 4} />
          <text className={s.axisText} x={x(t)} y={baseline + 15} textAnchor="middle">
            {valueText(t)}
          </text>
        </g>
      ))}

      {/* the expected range: the middle 68% (named in the heading, not here) */}
      <rect className={s.band} x={bandL} y={PAD.top} width={Math.max(1, bandR - bandL)} height={baseline - PAD.top}>
        <title>{`Expected range: the middle 68%, ${moveText(shape.low68, shape.high68)}`}</title>
      </rect>

      <path className={s.curve} d={curvePath} />

      {/* the median */}
      <line className={s.median} x1={medianX} x2={medianX} y1={PAD.top} y2={baseline}>
        <title>{`Median: ${quantileText(shape.median)}`}</title>
      </line>

      {/* the mean, when there is one: a dashed line and a diamond on the axis */}
      {shape.mean && <MeanMark cx={x(shape.mean.value)} top={stripTop} baseline={baseline} text={`Mean ≈ ${valueText(shape.mean.value)}`} />}

      {/* the 50 dots; a tail's are hollow; a column too tall for the strip is capped */}
      {shape.dots.map((d, i) =>
        shown[i] ? (
          <circle key={i} className={d.tail ? s.dotTail : s.dot} cx={px[i]} cy={dotY(rows[i]!)} r={radius}>
            <title>{`${(d.p * 100).toFixed(0)}%: ${quantileText(d)}`}</title>
          </circle>
        ) : null,
      )}
      {hidden > 0 &&
        [...hiddenColumns].map(([col, n]) => (
          <text key={col} className={s.tailText} x={col} y={dotY(Math.max(1, columnTop(col)) - 1) - radius - 4} textAnchor="middle">
            {`+${n} more`}
          </text>
        ))}

      {/* the tails' labels: above the column of dots at the edge */}
      {tallest('below') > 0 && (
        <text className={s.tailText} x={x(shape.dots.find((d) => d.tail === 'below')!.value) - radius} y={dotY(tallest('below') - 1) - radius - 4} textAnchor="start">
          {tailLabel('below')}
        </text>
      )}
      {tallest('above') > 0 && (
        <text className={s.tailText} x={x(shape.dots.find((d) => d.tail === 'above')!.value) + radius} y={dotY(tallest('above') - 1) - radius - 4} textAnchor="end">
          {tailLabel('above')}
        </text>
      )}
    </svg>
  );
}

function MeanMark({ cx, top, baseline, text }: { cx: number; top: number; baseline: number; text: string }) {
  const r = 4;
  return (
    <g>
      <line className={s.mean} x1={cx} x2={cx} y1={top} y2={baseline} />
      <polygon className={s.meanDiamond} points={`${cx},${baseline - r} ${cx + r},${baseline} ${cx},${baseline + r} ${cx - r},${baseline}`}>
        <title>{text}</title>
      </polygon>
    </g>
  );
}
