/**
 * The perp tab's top bar (docs/plan.md, "The chart-first window, in detail", step 1; decision 54): across the top of the tab, the title
 * and the ticker with the favorite star after them (the owner, 2026-12-03), the interval chips and the Bid/Ask chip (the chart's controls, as the event tab's top bar has them), the Indicators
 * button (decision 55), then the figures `perp-header.ts` returns in one wrapping row, each a label and a value, and the market read's
 * note. The chart below it fills the rest of the tab; the book is the side panel's.
 */
import type { ChartInterval, ChartType } from '@improvedbroccoli/protocol';
import { IconMathFunction } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { INTERVALS } from '../chart/candle-model';
import { ChartTypeSelect } from '../chart/ChartTypeSelect';
import { QuotesChip } from '../chart/QuotesChip';
import { Button, Icon } from '../controls';
import toolbar from '../controls/toolbar.module.css';
import { FavoriteStar } from '../favorites/FavoriteStar';
import type { PerpHeaderModel, PriceText } from './perp-header';
import { MARK_KINDS, setMarkShown, useMarksShown } from './perp-marks';
import s from './PerpTab.module.css';

function Fact({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <span className={s.fact} data-testid={testId}>
      <span className={s.label}>{label}</span> <span className={s.value}>{children}</span>
    </span>
  );
}

/** The underlying's price, then the price per contract in the secondary colour. */
function Price({ p }: { p: PriceText }) {
  return (
    <>
      {p.underlying} <span className={s.perContract}>{p.perContract}</span>
    </>
  );
}

export interface PerpTopBarProps {
  model: PerpHeaderModel;
  /** The market read's note ("no such perp", "couldn't read the perp"), or null. */
  note: string | null;
  /** Whether the perp is among the favorites, and the star's toggle. */
  starred: boolean;
  onToggleStar(): void;
  interval: ChartInterval;
  onInterval(i: ChartInterval): void;
  /** The chart's type, the tab's (decision 59), and its change. */
  chartType: ChartType;
  onChartType(t: ChartType): void;
  /** Opens the Indicators dialog (decision 55). */
  onIndicators(): void;
  /** The Templates menu beside Indicators (decision 60, 197a). */
  templates: ReactNode;
}

export function PerpTopBar({ model, note, starred, onToggleStar, interval, onInterval, chartType, onChartType, onIndicators, templates }: PerpTopBarProps) {
  return (
    <div className={s.topBar} data-testid="perp-topbar">
      <span className={s.title}>{model.title || model.ticker}</span>
      {model.ticker !== '' && model.title !== '' && <span className={s.ticker}>{model.ticker}</span>}
      <FavoriteStar starred={starred} onToggle={onToggleStar} testId="perp-star" />
      <div className={toolbar.divider} />
      <div className={toolbar.group} role="group" aria-label="Interval">
        {INTERVALS.map((i) => (
          <Button key={i.value} variant="chip" small pressed={i.value === interval} data-testid={`perp-interval-${i.label}`} onClick={() => onInterval(i.value)}>
            {i.label}
          </Button>
        ))}
      </div>
      <ChartTypeSelect value={chartType} onChange={onChartType} testId="perp-chart-type" />
      <div className={toolbar.divider} />
      <QuotesChip testId="perp-quotes" />
      <MarkChips />
      <div className={toolbar.divider} />
      <Button variant="chip" small title="Add an indicator (/)" data-testid="perp-indicators" onClick={onIndicators}>
        <Icon icon={IconMathFunction} size={14} />
        Indicators
      </Button>
      {templates}
      <div className={toolbar.divider} />
      <div className={s.figures}>
        <Fact label="Last" testId="perp-last">
          <Price p={model.last} />
        </Fact>
        <Fact label="Mark" testId="perp-mark">
          <Price p={model.settlementMark} />
        </Fact>
        <Fact label="Liquidation mark">
          <Price p={model.liquidationMark} />
        </Fact>
        <Fact label="Index" testId="perp-index">
          <Price p={model.index} />
        </Fact>
        <Fact label="Funding" testId="perp-funding">
          {model.fundingRate} <span className={s.perContract}>{model.nextFunding}</span>
        </Fact>
        <Fact label="Leverage" testId="perp-leverage">
          {model.leverage}
          {model.leverageByNotional.map((e) => (
            <span key={e.notional} className={s.perContract}>
              {' '}
              {e.notional} {e.leverage}
            </span>
          ))}
        </Fact>
        <Fact label="Volume 24h">{model.volume24h}</Fact>
        <Fact label="Open interest">{model.openInterest}</Fact>
        <Fact label="Status">{model.status}</Fact>
        <Fact label="Hours">{model.schedule}</Fact>
        {note !== null && <span className={s.note}>{note}</span>}
      </div>
    </div>
  );
}

/** The marks' and the index's switches (decision 58, 185a): a chip each, its line on every perp chart while pressed. */
function MarkChips() {
  const shown = useMarksShown();
  return (
    <div className={toolbar.group} role="group" aria-label="Lines">
      {MARK_KINDS.map(({ kind, chip, name }) => (
        <Button key={kind} variant="chip" small pressed={shown[kind]} title={`${shown[kind] ? 'Hide' : 'Show'} the ${name.toLowerCase()}'s line`} data-testid={`perp-marks-${kind}`} onClick={() => setMarkShown(kind, !shown[kind])}>
          {chip}
        </Button>
      ))}
    </div>
  );
}

