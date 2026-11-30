/**
 * The Track record panel's figures, drawn as SVG in the tokens' colours through the stylesheet (as DistributionView is), from a
 * `TrackRecordView` (`track-record-model.ts`, which does the maths). Each figure says how many events it rests on, so
 * a score from 3 events can't be read as one from 300.
 */
import { useRef } from 'react';
import { niceTicks, quantileText, valueText } from './distribution-model';
import { eventShortLabel, eventsText, scoreText, shareText } from './track-record-labels';
import type { ReliabilityView, TrackEventRow, TrackRecordView } from './track-record-model';
import { useElementSize } from './use-element-size';
import s from './TrackRecordPanel.module.css';

/** The range figure shows this many of the newest events; the rest are counted under it. */
export const MAX_RANGE_ROWS = 60;

const ROW_H = 20;
const LABEL_W = 92;

/** The implied range (the middle 68%) of each settled event against the value it settled at, newest first, on one shared value axis. */
export function RangeFigure({ view, seriesTicker }: { view: TrackRecordView; seriesTicker: string }) {
  const host = useRef<HTMLDivElement>(null);
  const size = useElementSize(host, 160);
  const rows = view.events.slice(0, MAX_RANGE_ROWS);
  const withRange = view.events.filter((e) => e.range !== null && e.settledValue !== null).length;
  const { inside, outside, undetermined } = view.inside68;

  return (
    <section data-testid="track-record-range" data-events={view.events.length} aria-label="Implied range against the settled value" className={s.figure}>
      <div className={s.figureHead}>
        <span className={s.figureTitle}>Implied range against the settled value</span>
        <span className={s.count}>{eventsText(view.events.length)}</span>
      </div>
      <div className={s.legend}>
        Band: the middle 68% of the forecast, with its median. Dot: the settled value, green inside the band, red outside, amber when an open end makes it impossible to tell.
      </div>
      <div data-testid="track-record-range-summary" className={s.summary}>
        <span>
          inside <b>{inside}</b>
        </span>
        <span>
          outside <b>{outside}</b>
        </span>
        <span title="No distribution, no settled value, or an open end of the band in the way.">
          not told <b>{undetermined}</b>
        </span>
        <span className={s.muted}>({withRange} with a range and a value)</span>
      </div>
      <div ref={host} className={s.rangeHost}>
        <RangeRows rows={rows} seriesTicker={seriesTicker} w={size.w} />
      </div>
      {view.events.length > rows.length && <div className={s.muted}>{view.events.length - rows.length} older events are not drawn (they count in the figures below).</div>}
    </section>
  );
}

function rowText(e: TrackEventRow): string {
  const value = e.settledValue === null ? 'no settled value' : `settled ${valueText(e.settledValue)}`;
  if (!e.range) return `${e.eventTicker}: no distribution, ${value}`;
  const where = e.inside68 === true ? 'inside the band' : e.inside68 === false ? 'outside the band' : 'not told';
  return `${e.eventTicker}: range ${quantileText(e.range.low)} to ${quantileText(e.range.high)}, median ${quantileText(e.range.median)}, ${value} (${where})`;
}

function RangeRows({ rows, seriesTicker, w }: { rows: TrackEventRow[]; seriesTicker: string; w: number }) {
  const numbers: number[] = [];
  for (const e of rows) {
    if (e.range) numbers.push(e.range.low.value, e.range.high.value, e.range.median.value);
    if (e.settledValue !== null) numbers.push(e.settledValue);
  }
  if (rows.length === 0 || numbers.length === 0) return <div className={s.muted}>Nothing to draw.</div>;
  const lo = Math.min(...numbers);
  const hi = Math.max(...numbers);
  const margin = hi > lo ? (hi - lo) * 0.06 : 1;
  const d0 = lo - margin;
  const d1 = hi + margin;
  const left = LABEL_W + 8;
  const right = 14;
  const innerW = Math.max(40, w - left - right);
  const x = (v: number) => left + ((v - d0) / (d1 - d0)) * innerW;
  const plotH = rows.length * ROW_H;
  const height = plotH + 22;
  const ticks = niceTicks(d0, d1, Math.max(2, Math.floor(innerW / 90)));

  return (
    <svg className={s.svg} width={w} height={height} role="img" aria-label={`Implied range against the settled value for ${rows.length} events`}>
      {ticks.map((t) => (
        <g key={t}>
          <line className={s.grid} x1={x(t)} x2={x(t)} y1={0} y2={plotH} />
          <text className={s.axisText} x={x(t)} y={plotH + 14} textAnchor="middle">
            {valueText(t)}
          </text>
        </g>
      ))}
      {rows.map((e, i) => {
        const y = i * ROW_H + ROW_H / 2;
        const range = e.range;
        return (
          <g key={`${e.eventTicker}|${e.closeTs}`} data-testid="track-record-range-row" data-event={e.eventTicker} data-inside={e.inside68 === null ? 'unknown' : String(e.inside68)}>
            <title>{rowText(e)}</title>
            <text className={s.rowLabel} x={LABEL_W} y={y} textAnchor="end" dominantBaseline="middle">
              {eventShortLabel(e.eventTicker, seriesTicker)}
            </text>
            {range && (
              <>
                <rect className={s.band} x={x(range.low.value)} y={y - 6} width={Math.max(1, x(range.high.value) - x(range.low.value))} height={12} />
                {/* An open end is only the edge of a tail, not a measured place: its side is drawn dashed. */}
                {range.low.tail !== null && <line className={s.openEnd} x1={x(range.low.value)} x2={x(range.low.value)} y1={y - 6} y2={y + 6} />}
                {range.high.tail !== null && <line className={s.openEnd} x1={x(range.high.value)} x2={x(range.high.value)} y1={y - 6} y2={y + 6} />}
                <line className={s.medianMark} x1={x(range.median.value)} x2={x(range.median.value)} y1={y - 7} y2={y + 7} />
              </>
            )}
            {e.settledValue !== null ? (
              <circle className={e.inside68 === true ? s.dotInside : e.inside68 === false ? s.dotOutside : s.dotUnknown} cx={x(e.settledValue)} cy={y} r={4} />
            ) : (
              <text className={s.muted} x={left} y={y} dominantBaseline="middle">
                no settled value
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

const PAD = { left: 34, right: 10, top: 10, bottom: 22 };

/** The PIT histogram: how often the settled value fell in each tenth of the forecast. A good forecast fills the tenths evenly (the dashed line). */
export function PitFigure({ view }: { view: TrackRecordView }) {
  const host = useRef<HTMLDivElement>(null);
  const size = useElementSize(host, 160);
  const { bins, count } = view.pit;
  const h = 140;
  const innerW = Math.max(40, size.w - PAD.left - PAD.right);
  const innerH = h - PAD.top - PAD.bottom;
  const expected = count / bins.length;
  const top = Math.max(1, ...bins, expected) * 1.15;
  const y = (n: number) => PAD.top + innerH - (n / top) * innerH;
  const barW = innerW / bins.length;

  return (
    <section data-testid="track-record-pit" data-events={count} aria-label="PIT histogram" className={s.figure}>
      <div className={s.figureHead}>
        <span className={s.figureTitle}>Where the settled value fell in the forecast (PIT)</span>
        <span className={s.count}>
          {eventsText(count)} placed of {eventsText(view.counts.settled)}
        </span>
      </div>
      <div className={s.legend}>Tenths of the forecast from low to high; level bars mean the forecast was about right, a hump in the middle means it was too wide, humps at the ends too narrow.</div>
      {count === 0 && <div className={s.muted}>None could be placed in the forecast at this horizon.</div>}
      {/* The host is always there: the element's size is measured from the moment it mounts, so it can't appear later. */}
      <div ref={host} className={s.plotHost}>
        {count > 0 && (
          <svg className={s.svg} width={size.w} height={h} role="img" aria-label={`PIT histogram over ${count} events`}>
            <line className={s.axis} x1={PAD.left} x2={PAD.left + innerW} y1={y(0)} y2={y(0)} />
            {bins.map((n, i) => (
              <g key={i} data-testid="track-record-pit-bar" data-bin={i} data-count={n}>
                <title>{`${(i / bins.length).toFixed(1)} to ${((i + 1) / bins.length).toFixed(1)}: ${eventsText(n)}`}</title>
                <rect className={s.bar} x={PAD.left + i * barW + 1} y={y(n)} width={Math.max(1, barW - 2)} height={y(0) - y(n)} />
                {n > 0 && (
                  <text className={s.axisText} x={PAD.left + i * barW + barW / 2} y={y(n) - 3} textAnchor="middle">
                    {n}
                  </text>
                )}
              </g>
            ))}
            <line className={s.expected} x1={PAD.left} x2={PAD.left + innerW} y1={y(expected)} y2={y(expected)} />
            {[0, 0.5, 1].map((t) => (
              <text key={t} className={s.axisText} x={PAD.left + t * innerW} y={h - 6} textAnchor={t === 0 ? 'start' : t === 1 ? 'end' : 'middle'}>
                {t}
              </text>
            ))}
          </svg>
        )}
      </div>
    </section>
  );
}

/** The width ratio: how far the settled value was from the median, in half-widths of the middle 68%. */
export function WidthFigure({ view }: { view: TrackRecordView }) {
  const w = view.widthRatio;
  return (
    <section data-testid="track-record-width" data-events={w.count} aria-label="Width ratio" className={s.figure}>
      <div className={s.figureHead}>
        <span className={s.figureTitle}>Width ratio</span>
        <span className={s.count}>{eventsText(w.count)}</span>
      </div>
      <div className={s.legend}>
        The distance from the median to the settled value, in half-widths of the middle 68%. For a bell-shaped forecast that was right about its spread the median is near 0.67 and the mean near 0.8; above that the forecast was too narrow, below it too wide.
      </div>
      {w.count === 0 ? (
        <div className={s.muted}>No event has a ratio yet.</div>
      ) : (
        <div className={s.summary}>
          <span>
            mean <b data-testid="track-record-width-mean">{scoreText(w.mean)}</b>
          </span>
          <span>
            median <b data-testid="track-record-width-median">{scoreText(w.median)}</b>
          </span>
          <span>
            of <b>{eventsText(w.count)}</b>
          </span>
        </div>
      )}
      {(w.openTail > 0 || w.zeroWidth > 0) && (
        <div className={s.muted}>
          Left out: {w.openTail > 0 && `${eventsText(w.openTail)} with an open end in the band`}
          {w.openTail > 0 && w.zeroWidth > 0 && ', '}
          {w.zeroWidth > 0 && `${eventsText(w.zeroWidth)} whose band had no width`}.
        </div>
      )}
    </section>
  );
}

/** Reliability by price decile: the mean price of the markets in each tenth against how often they settled yes. On the diagonal is calibrated. */
export function ReliabilityFigure({ reliability }: { reliability: ReliabilityView }) {
  const host = useRef<HTMLDivElement>(null);
  const size = useElementSize(host, 160);
  const side = Math.min(300, Math.max(160, size.w));
  const innerW = side - PAD.left - PAD.right;
  const innerH = side - PAD.top - PAD.bottom - 6;
  const x = (p: number) => PAD.left + p * innerW;
  const y = (p: number) => PAD.top + (1 - p) * innerH;
  const points = reliability.buckets.filter((b) => b.count > 0 && b.meanPrice !== null && b.hitRate !== null);
  const biggest = Math.max(1, ...points.map((b) => b.count));

  return (
    <section data-testid="track-record-reliability" data-events={reliability.events} data-markets={reliability.markets} aria-label="Reliability" className={s.figure}>
      <div className={s.figureHead}>
        <span className={s.figureTitle}>Reliability by price decile</span>
        <span className={s.count}>
          {reliability.markets} markets in {eventsText(reliability.events)}
        </span>
      </div>
      <div className={s.legend}>The mean YES price of the markets in each tenth, against the share of them that settled yes. On the diagonal, the prices were honest.</div>
      {points.length === 0 && <div className={s.muted}>No market had a result and a price at this horizon.</div>}
      <div ref={host} className={s.plotHost}>
        {points.length > 0 && (
          <svg className={s.svg} width={side} height={side} role="img" aria-label={`Reliability over ${reliability.markets} markets`}>
            {[0, 0.5, 1].map((t) => (
              <g key={t}>
                <line className={s.grid} x1={PAD.left} x2={PAD.left + innerW} y1={y(t)} y2={y(t)} />
                <line className={s.grid} x1={x(t)} x2={x(t)} y1={PAD.top} y2={PAD.top + innerH} />
                <text className={s.axisText} x={PAD.left - 5} y={y(t)} textAnchor="end" dominantBaseline="middle">
                  {t * 100}%
                </text>
                <text className={s.axisText} x={x(t)} y={side - 8} textAnchor={t === 0 ? 'start' : t === 1 ? 'end' : 'middle'}>
                  {t * 100}%
                </text>
              </g>
            ))}
            <line className={s.diagonal} x1={x(0)} y1={y(0)} x2={x(1)} y2={y(1)} />
            <polyline className={s.reliabilityLine} fill="none" points={points.map((b) => `${x(b.meanPrice!).toFixed(1)},${y(b.hitRate!).toFixed(1)}`).join(' ')} />
            {points.map((b) => (
              <circle
                key={b.lo}
                data-testid="track-record-reliability-point"
                data-count={b.count}
                className={s.reliabilityDot}
                cx={x(b.meanPrice!)}
                cy={y(b.hitRate!)}
                r={3 + 4 * Math.sqrt(b.count / biggest)}
              >
                <title>{`${shareText(b.lo)} to ${shareText(b.hi)}: mean price ${shareText(b.meanPrice)}, settled yes ${shareText(b.hitRate)}, ${b.count} ${b.count === 1 ? 'market' : 'markets'}`}</title>
              </circle>
            ))}
          </svg>
        )}
      </div>
      {(reliability.skippedNoPrice > 0 || reliability.skippedNoResult > 0) && (
        <div className={s.muted}>
          Left out: {reliability.skippedNoResult > 0 && `${reliability.skippedNoResult} markets with no result`}
          {reliability.skippedNoResult > 0 && reliability.skippedNoPrice > 0 && ', '}
          {/* No probability, and a one-sided book or a spread wider than 10¢. */}
          {reliability.skippedNoPrice > 0 && `${reliability.skippedNoPrice} with no price or too wide a spread`}.
        </div>
      )}
    </section>
  );
}

/** The Brier and the log score, each with the events it averages and the events it could not score. */
export function ScoresFigure({ view }: { view: TrackRecordView }) {
  const { brier, log } = view;
  return (
    <section data-testid="track-record-scores" data-brier-events={brier.count} data-log-events={log.count} aria-label="Scores" className={s.figure}>
      <div className={s.figureHead}>
        <span className={s.figureTitle}>Scores</span>
      </div>
      <div className={s.scores}>
        <div className={s.score}>
          <span className={s.scoreName} title="The mean over the event's markets of (probability - outcome) squared, then averaged over events. Lower is better; 0 is perfect.">
            Brier
          </span>
          <b data-testid="track-record-brier">{scoreText(brier.mean)}</b>
          <span className={s.count}>
            {eventsText(brier.count)}
            {brier.skipped > 0 && `, ${brier.skipped} not scored`}
          </span>
        </div>
        <div className={s.score}>
          <span className={s.scoreName} title="Minus the natural log of the probability given to what happened, averaged over events, with the probability kept between 0.1% and 99.9%. Lower is better; 0 is perfect.">
            Log
          </span>
          <b data-testid="track-record-log">{scoreText(log.mean)}</b>
          <span className={s.count}>
            {eventsText(log.count)}
            {log.skipped > 0 && `, ${log.skipped} not scored`}
          </span>
        </div>
      </div>
      <div className={s.legend}>Lower is better. An event is not scored when a market has no result or no price; the log score also needs the results to single out one outcome: a bracket needs exactly one market that settled yes, and a threshold ladder is scored from the span between its highest yes strike and its lowest no strike.</div>
    </section>
  );
}
