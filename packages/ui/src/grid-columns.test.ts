import { describe, expect, it } from 'vitest';
import { COLUMN_CHOICES, gridTracks, valueBasisOf, visibleColumns } from './grid-columns';

const EVERY = COLUMN_CHOICES.map((c) => c.id);

describe('the grid\'s columns from the settings', () => {
  it('null shows the default four, in a tab too', () => {
    expect(visibleColumns(null, false)).toEqual(['outcome', 'bid', 'ask', 'last']);
    expect(visibleColumns(null, true)).toEqual(['outcome', 'bid', 'ask', 'last']);
  });

  it('a saved list shows its columns in the grid\'s order, always the outcome, and the owner\'s two only in a tab', () => {
    expect(visibleColumns(['mine', 'bid', 'ask'], false)).toEqual(['outcome', 'bid', 'ask', 'mine']);
    expect(visibleColumns([], false)).toEqual(['outcome']);
    expect(visibleColumns(['ownerIfWins', 'bid', 'ownerPosition'], true)).toEqual(['outcome', 'bid', 'ownerPosition', 'ownerIfWins']);
    expect(visibleColumns(['ownerIfWins', 'bid', 'ownerPosition'], false)).toEqual(['outcome', 'bid']);
  });

  it('the default four fit the side panel', () => {
    expect(gridTracks(visibleColumns(null, true))).toEqual({ template: 'minmax(96px, 1fr) 56px 56px 56px', minWidth: 264 });
  });

  it('every column chosen gives each its track, the owner\'s two last', () => {
    const t = gridTracks(visibleColumns(EVERY, true));
    expect(t.minWidth).toBe(1504);
    expect(t.template).toBe('minmax(96px, 1fr) 68px 56px 56px 68px 56px 72px 76px 72px 76px 68px minmax(200px, 240px) 72px 76px 52px 76px minmax(84px, 132px) 84px 96px');
  });

  it('a hidden column leaves no track', () => {
    expect(gridTracks(visibleColumns(['bid', 'ask'], true))).toEqual({ template: 'minmax(96px, 1fr) 56px 56px', minWidth: 208 });
    expect(gridTracks(visibleColumns(['bid', 'ownerIfWins'], true))).toEqual({ template: 'minmax(96px, 1fr) 56px 96px', minWidth: 248 });
  });

  it('the value basis is the setting\'s, Fair for anything else', () => {
    expect(valueBasisOf('mine')).toBe('mine');
    expect(valueBasisOf('fair')).toBe('fair');
    expect(valueBasisOf(undefined)).toBe('fair');
  });
});
