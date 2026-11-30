/**
 * The Payoff panel's risk graph: the result under every outcome as one step each
 * along the line, filled from the zero line, with the maximum profit and loss and "close now" as labelled lines and a mark at each
 * breakeven. The geometry is `payoffGraph` (pure, tested on its own); this only measures the width and draws the SVG.
 */
import type { PayoffFigures } from '@improvedbroccoli/protocol';
import { useMemo, useRef } from 'react';
import type { PayoffDisplay } from './payoff-model';
import { payoffGraph } from './payoff-graph';
import { signTone } from './theme/semantic';
import { useElementSize } from './use-element-size';
import s from './PayoffRiskGraph.module.css';

export interface PayoffRiskGraphProps {
  /** The figures the summary shows (`view.figures.value`). */
  figures: PayoffFigures;
  /** `display.outcomes`: each outcome's range, result and probabilities in words, for the hover text. */
  outcomes: PayoffDisplay['outcomes'];
  /** While updating the graph is dimmed with the summary. */
  dimmed: boolean;
}

/** The graph's height, px: fixed, so the summary below it stays in place. */
const HEIGHT = 150;

export function PayoffRiskGraph({ figures, outcomes, dimmed }: PayoffRiskGraphProps) {
  const host = useRef<HTMLDivElement>(null);
  const size = useElementSize(host, 1);
  const width = size.w;
  const graph = useMemo(() => payoffGraph(figures, width, HEIGHT), [figures, width]);

  return (
    <div ref={host} className={`${s.host} ${dimmed ? s.dimmed : ''}`}>
      {graph ? <Svg graph={graph} outcomes={outcomes} /> : null}
    </div>
  );
}

/** A line label's colour by the sign of its figure ("Best case +$1.20"): the gain or loss colour, the secondary grey when zero or "—". Display only. */
function figureClass(label: string): string {
  const at = label.search(/[+−-]/);
  const tone = at < 0 ? null : signTone(label.slice(at));
  return tone === 'gain' ? s.textGain ?? '' : tone === 'loss' ? s.textLoss ?? '' : '';
}

function Svg({ graph, outcomes }: { graph: NonNullable<ReturnType<typeof payoffGraph>>; outcomes: PayoffDisplay['outcomes'] }) {
  const { plot, zeroY } = graph;
  const summary = graph.lines
    .filter((line) => line.kind !== 'close-now')
    .map((line) => line.text)
    .join(', ');
  const toneClass = { up: s.up, down: s.down, flat: s.flat };
  return (
    <svg
      className={s.svg}
      data-testid="payoff-graph"
      width={graph.width}
      height={graph.height}
      viewBox={`0 0 ${graph.width} ${graph.height}`}
      role="img"
      aria-label={summary ? `Risk graph: ${summary}` : 'Risk graph'}
    >
      {graph.steps.map((step) => {
        const o = outcomes[step.index];
        const bar = Math.max(step.bottom - step.top, step.tone === 'flat' ? 1 : 0);
        return (
          <g key={step.index}>
            {o ? <title>{`${o.range}: ${o.settle} · market ${o.market} · mine ${o.mine}`}</title> : null}
            {/* The whole column answers the pointer, so a thin bar is still easy to hover. */}
            <rect className={s.hit} x={step.x} y={plot.top} width={step.width} height={plot.bottom - plot.top} />
            <rect
              className={`${s.step} ${toneClass[step.tone]}`}
              data-testid="payoff-graph-step"
              data-index={step.index}
              data-tone={step.tone}
              x={step.x}
              y={step.top}
              width={step.width}
              height={bar}
            />
          </g>
        );
      })}
      <line className={s.zero} x1={plot.left} x2={plot.right} y1={zeroY} y2={zeroY} />
      {graph.lines.map((line) => (
        <g key={line.kind}>
          <line className={`${s.line} ${line.kind === 'close-now' ? s.dashed : ''}`} data-testid="payoff-graph-line" data-kind={line.kind} x1={plot.left} x2={plot.right} y1={line.y} y2={line.y} />
          <text className={`${s.text} ${figureClass(line.text)}`} x={plot.right} y={line.labelY} textAnchor="end">
            {line.text}
          </text>
        </g>
      ))}
      {graph.breakevens.map((mark) => (
        <g key={mark.x}>
          <line className={s.tick} data-testid="payoff-graph-breakeven" x1={mark.x} x2={mark.x} y1={zeroY - 5} y2={zeroY + 5} />
          {mark.showText ? (
            <text className={s.text} x={mark.textX} y={plot.top - 4} textAnchor="middle">
              {mark.text}
            </text>
          ) : null}
        </g>
      ))}
      {graph.labels.map((label) => (
        <text key={label.index} className={s.text} data-testid="payoff-graph-label" data-index={label.index} x={label.x} y={plot.bottom + 12} textAnchor="middle">
          {label.text}
        </text>
      ))}
    </svg>
  );
}
