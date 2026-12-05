/**
 * The chart type's select in a tab's top bar (decision 59; the parity phase's slice 3): TradingView's types as they are built, in its
 * menu's order and with its names (`chart-type.ts`). The choice is the tab's (190a).
 */
import type { ChartType } from '@improvedbroccoli/protocol';
import { Select } from '../controls';
import { CHART_TYPE_MENU } from './chart-type';

const OPTIONS = CHART_TYPE_MENU.map((m) => ({ value: m.type, label: m.name }));

export function ChartTypeSelect({ value, onChange, testId }: { value: ChartType; onChange(t: ChartType): void; testId: string }) {
  return <Select<ChartType> ariaLabel="Chart type" testId={testId} value={value} options={OPTIONS} onChange={onChange} />;
}
