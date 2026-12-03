/**
 * Which columns the event grid shows and how wide its rows are, from the settings' `gridColumns` (null: the default four,
 * `DEFAULT_GRID_COLUMNS`; the outcome column is always shown; the ids are `COLUMN_CHOICES`', which the settings dialog lists). No
 * React. The tracks are set here (EventGridPanel.module.css reads them from `--grid-tracks`), so a hidden column leaves no gap.
 */
import { GRID_COLUMN_INFO, type GridColumnId } from './event-grid-model';
import { shownColumns } from './settings/settings-model';
import type { ValueBasis } from './value-model';

/** The tab's two columns after the grid's own: the owner's position, and "P&L if it wins" (`owner-position.ts`). */
export type OwnerColumnId = 'ownerPosition' | 'ownerIfWins';

/** A column the settings dialog offers: the grid's own, or one of the owner's two. */
export type ColumnChoiceId = GridColumnId | OwnerColumnId;

export interface ColumnChoice {
  id: ColumnChoiceId;
  head: string;
  /** What the column holds, for the heading's and the checkbox's hover note. */
  note: string;
}

/** The owner's two columns, shown only in an event's tab. */
export const OWNER_COLUMN_INFO: readonly (ColumnChoice & { id: OwnerColumnId })[] = [
  { id: 'ownerPosition', head: 'Position', note: 'What you hold in this market: YES or NO, and how many contracts' },
  { id: 'ownerIfWins', head: 'P&L if it wins', note: "What your position pays if this market wins (resolves YES), less what it cost; a NO position pays nothing then" },
];

/** Every column the settings dialog offers, in the grid's order: the grid's own, then the owner's two. */
export const COLUMN_CHOICES: readonly ColumnChoice[] = [...GRID_COLUMN_INFO, ...OWNER_COLUMN_INFO];

export const isOwnerColumn = (id: ColumnChoiceId): id is OwnerColumnId => id === 'ownerPosition' || id === 'ownerIfWins';

/** A column's grid track and its minimum width in pixels, in the order of `COLUMN_CHOICES`. */
const TRACKS: Record<ColumnChoiceId, { track: string; min: number }> = {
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
  ownerPosition: { track: '84px', min: 84 },
  ownerIfWins: { track: '96px', min: 96 },
};

const ALL_IDS: readonly ColumnChoiceId[] = COLUMN_CHOICES.map((c) => c.id);

/** The columns to show, in the grid's order, for the saved list; the owner's two only in a tab. */
export function visibleColumns(saved: readonly string[] | null, inTab: boolean): ColumnChoiceId[] {
  const shown = shownColumns(saved, ALL_IDS);
  return ALL_IDS.filter((id) => shown.has(id) && (inTab || !isOwnerColumn(id)));
}

/** The rows' `grid-template-columns` and minimum width for the shown columns. */
export function gridTracks(columns: readonly ColumnChoiceId[]): { template: string; minWidth: number } {
  const all = columns.map((id) => TRACKS[id]);
  return { template: all.map((t) => t.track).join(' '), minWidth: all.reduce((sum, t) => sum + t.min, 0) };
}

/** The basis of the value columns: the setting's, 'fair' for any other word. */
export const valueBasisOf = (setting: string | undefined): ValueBasis => (setting === 'mine' ? 'mine' : 'fair');
