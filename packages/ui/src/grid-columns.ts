/**
 * Which columns the event grid shows and how wide its rows are, from the settings' `gridColumns` (null: every column; the outcome
 * column is always shown; the ids are the settings dialog's, `GRID_COLUMN_INFO`'s). No React. The tracks are the stylesheet's own
 * (EventGridPanel.module.css), so a hidden column leaves no gap.
 */
import { GRID_COLUMN_INFO, type GridColumnId } from './event-grid-model';
import { shownColumns } from './settings/settings-model';
import type { ValueBasis } from './value-model';

/** A column's grid track and its minimum width in pixels, in the order of `GRID_COLUMN_INFO`. */
const TRACKS: Record<GridColumnId, { track: string; min: number }> = {
  outcome: { track: 'minmax(96px, 1fr)', min: 96 },
  bidQty: { track: '68px', min: 68 },
  bid: { track: '56px', min: 56 },
  ask: { track: '56px', min: 56 },
  askQty: { track: '68px', min: 68 },
  last: { track: '56px', min: 56 },
  probability: { track: '72px', min: 72 },
  mine: { track: '76px', min: 76 },
  valueSide: { track: '72px', min: 72 },
  valueEv: { track: '76px', min: 76 },
  valueEvPct: { track: '68px', min: 68 },
  valueKelly: { track: 'minmax(200px, 240px)', min: 200 },
  volume: { track: '72px', min: 72 },
  openInterest: { track: '76px', min: 76 },
  weightOfMoney: { track: '52px', min: 52 },
  netTakerFlow: { track: '76px', min: 76 },
  status: { track: 'minmax(84px, 132px)', min: 84 },
};

/** The tab's two extra columns, after the status: the owner's position and "P&L if it wins". */
const OWNER_TRACKS = [
  { track: '84px', min: 84 },
  { track: '96px', min: 96 },
];

const ALL_IDS: readonly GridColumnId[] = GRID_COLUMN_INFO.map((c) => c.id);

/** The columns to show, in the grid's order, for the saved list. */
export function visibleColumns(saved: readonly string[] | null): GridColumnId[] {
  const shown = shownColumns(saved, ALL_IDS);
  return ALL_IDS.filter((id) => shown.has(id));
}

/** The rows' `grid-template-columns` and minimum width for the shown columns (the owner's two after them in a tab). */
export function gridTracks(columns: readonly GridColumnId[], withOwner: boolean): { template: string; minWidth: number } {
  const all = [...columns.map((id) => TRACKS[id]), ...(withOwner ? OWNER_TRACKS : [])];
  return { template: all.map((t) => t.track).join(' '), minWidth: all.reduce((sum, t) => sum + t.min, 0) };
}

/** The basis of the value columns: the setting's, 'fair' for any other word. */
export const valueBasisOf = (setting: string | undefined): ValueBasis => (setting === 'mine' ? 'mine' : 'fair');
