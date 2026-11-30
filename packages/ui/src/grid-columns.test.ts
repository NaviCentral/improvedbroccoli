import { describe, expect, it } from 'vitest';
import { GRID_COLUMN_INFO } from './event-grid-model';
import { gridTracks, valueBasisOf, visibleColumns } from './grid-columns';

describe('the grid\'s columns from the settings', () => {
  it('null shows every column, in the grid\'s order', () => {
    expect(visibleColumns(null)).toEqual(GRID_COLUMN_INFO.map((c) => c.id));
  });

  it('a saved list shows its columns and always the outcome', () => {
    expect(visibleColumns(['bid', 'ask', 'mine'])).toEqual(['outcome', 'bid', 'ask', 'mine']);
    expect(visibleColumns([])).toEqual(['outcome']);
  });

  it('every column shown gives the stylesheet\'s own template and minimum width', () => {
    const t = gridTracks(visibleColumns(null), false);
    expect(t.minWidth).toBe(1324);
    expect(t.template).toBe('minmax(96px, 1fr) 68px 56px 56px 68px 56px 72px 76px 72px 76px 68px minmax(200px, 240px) 72px 76px 52px 76px minmax(84px, 132px)');
  });

  it('a hidden column leaves no track, and a tab adds its two after the rest', () => {
    const cols = visibleColumns(['bid', 'ask']);
    expect(gridTracks(cols, false)).toEqual({ template: 'minmax(96px, 1fr) 56px 56px', minWidth: 208 });
    expect(gridTracks(cols, true)).toEqual({ template: 'minmax(96px, 1fr) 56px 56px 84px 96px', minWidth: 388 });
  });

  it('the value basis is the setting\'s, Fair for anything else', () => {
    expect(valueBasisOf('mine')).toBe('mine');
    expect(valueBasisOf('fair')).toBe('fair');
    expect(valueBasisOf(undefined)).toBe('fair');
  });
});
