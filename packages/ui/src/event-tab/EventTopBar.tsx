/**
 * The event tab's top bar (docs/plan.md, "The chart-first window, in detail", step 2; decision 54), across the top of the tab as the perp
 * tab's is (`perp/PerpTopBar.tsx`): the headline (`event-header.ts`: the title, Kalshi's sub-title when it adds words, the close and the
 * status) with the favorite star after the title, then the chart's controls, which the tab owns: the interval chips, the YES/NO view,
 * the Bid/Ask chip, the price axis's Fit / 0–100% and, for an event of more than one market, the Show choice between the selected
 * market's candles and all the outcomes together (`outcomes-chart-model.ts`), and the Indicators button (decision 55). The chart below it
 * fills the rest of the tab.
 */
import { IconMathFunction } from '@tabler/icons-react';
import type { ChartInterval, ChartType } from '@improvedbroccoli/protocol';
import { Fragment, type ReactNode } from 'react';
import { INTERVALS } from '../chart/candle-model';
import { ScaleChips } from '../chart/CandleChart';
import { ChartTypeSelect } from '../chart/ChartTypeSelect';
import { QuotesChip } from '../chart/QuotesChip';
import { Button } from '../controls/Button';
import { Icon } from '../controls/Icon';
import toolbar from '../controls/toolbar.module.css';
import { FavoriteStar } from '../favorites/FavoriteStar';
import { StatusWord, toneClass } from '../theme/semantic';
import type { CandlesChoice } from './outcomes-chart-model';
import s from './EventTab.module.css';

export interface EventTopBarProps {
  /** The headline's parts in order: the title first, then the facts (`event-header.ts`), each a span. */
  headline: readonly string[];
  /** The status word among the facts, or undefined: shown in its meaning's colour when it ends the headline. */
  status: string | undefined;
  starred: boolean;
  onToggleStar(): void;
  interval: ChartInterval;
  onInterval(i: ChartInterval): void;
  view: 'yes' | 'no';
  onView(v: 'yes' | 'no'): void;
  /** The market chart's type, the tab's (decision 59), and its change. */
  chartType: ChartType;
  onChartType(t: ChartType): void;
  /** The Show choice: offered only for an event of more than one market; `choice` is what the candles area shows. */
  show: { offered: boolean; choice: CandlesChoice; onChoice(c: CandlesChoice): void };
  /** Opens the Indicators dialog (decision 55); absent while the candles area shows all the outcomes (the indicators are the market chart's). */
  onIndicators: (() => void) | undefined;
  /** The Templates menu beside Indicators (decision 60, 197a); none while the candles area shows all the outcomes. */
  templates: ReactNode;
}

export function EventTopBar({ headline, status, starred, onToggleStar, interval, onInterval, view, onView, chartType, onChartType, show, onIndicators, templates }: EventTopBarProps) {
  return (
    <div className={s.header} data-testid="tab-header">
      {headline.map((part, i) => (
        <Fragment key={i}>
          <span className={i === 0 ? s.title : s.fact}>{i > 0 && i === headline.length - 1 && part === status ? <StatusWord word={part} /> : part}</span>
          {i === 0 && <FavoriteStar starred={starred} onToggle={onToggleStar} testId="tab-star" />}
        </Fragment>
      ))}
      <div className={toolbar.divider} />
      <div className={toolbar.group} role="group" aria-label="Interval">
        {INTERVALS.map((i) => (
          <Button key={i.value} variant="chip" small pressed={i.value === interval} data-testid={`chart-interval-${i.label}`} onClick={() => onInterval(i.value)}>
            {i.label}
          </Button>
        ))}
      </div>
      <div className={toolbar.divider} />
      <div className={toolbar.group} role="group" aria-label="View">
        <Button variant="chip" small pressed={view === 'yes'} data-testid="chart-view-yes" onClick={() => onView('yes')}>
          <span className={toneClass('yes')}>YES</span>
        </Button>
        <Button variant="chip" small pressed={view === 'no'} data-testid="chart-view-no" onClick={() => onView('no')}>
          <span className={toneClass('no')}>NO</span>
        </Button>
      </div>
      <div className={toolbar.divider} />
      <ChartTypeSelect value={chartType} onChange={onChartType} testId="chart-type" />
      <div className={toolbar.divider} />
      <QuotesChip testId="chart-quotes" />
      <div className={toolbar.divider} />
      <ScaleChips />
      <div className={toolbar.divider} />
      <Button variant="chip" small title={onIndicators ? 'Add an indicator (/)' : "The indicators are This market's chart's"} disabled={!onIndicators} data-testid="chart-indicators" onClick={onIndicators}>
        <Icon icon={IconMathFunction} size={14} />
        Indicators
      </Button>
      {templates}
      {show.offered && (
        <>
          <div className={toolbar.divider} />
          <div className={toolbar.group} role="group" aria-label="Show">
            <Button variant="chip" small pressed={show.choice === 'market'} data-testid="candles-show-market" onClick={() => show.onChoice('market')}>
              This market
            </Button>
            <Button variant="chip" small pressed={show.choice === 'outcomes'} data-testid="candles-show-outcomes" onClick={() => show.onChoice('outcomes')}>
              All outcomes
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
