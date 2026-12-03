import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PANEL_WIDTH,
  defaultPanel,
  fromSaved,
  isSectionOpen,
  MAX_PANEL_WIDTH,
  MIN_PANEL_WIDTH,
  MIN_SECTION_PX,
  moveSeparator,
  resetSizes,
  sectionWeight,
  setWidth,
  toggleCollapsed,
  toggleSection,
  toSaved,
} from './side-panel-model';

describe('the side panel model (decision 54)', () => {
  it('starts open, 340 wide, every section unfolded, and saves that as nothing', () => {
    expect(defaultPanel()).toEqual({ collapsed: false, width: 340, closed: [], sizes: {} });
    expect(DEFAULT_PANEL_WIDTH).toBe(340);
    expect(toSaved(defaultPanel())).toBeUndefined();
  });

  it('collapses and expands', () => {
    const folded = toggleCollapsed(defaultPanel());
    expect(folded.collapsed).toBe(true);
    expect(toSaved(folded)).toEqual({ collapsed: true });
    expect(toggleCollapsed(folded)).toEqual(defaultPanel());
  });

  it('clamps the width to 280 to 520 in whole pixels, and ignores a width that is not a number', () => {
    expect([MIN_PANEL_WIDTH, MAX_PANEL_WIDTH]).toEqual([280, 520]);
    const p = defaultPanel();
    expect(setWidth(p, 400.4).width).toBe(400);
    expect(setWidth(p, 100).width).toBe(280);
    expect(setWidth(p, 9000).width).toBe(520);
    expect(setWidth(p, Number.NaN)).toBe(p);
    expect(setWidth(p, Number.POSITIVE_INFINITY)).toBe(p);
    expect(setWidth(p, 340)).toBe(p);
    expect(toSaved(setWidth(p, 400))).toEqual({ width: 400 });
  });

  it('folds a section shut and unfolds it, in the order folded', () => {
    let p = toggleSection(defaultPanel(), 'book');
    expect(isSectionOpen(p, 'book')).toBe(false);
    expect(isSectionOpen(p, 'outcomes')).toBe(true);
    p = toggleSection(p, 'outcomes');
    expect(toSaved(p)).toEqual({ closed: ['book', 'outcomes'] });
    p = toggleSection(p, 'book');
    expect(p.closed).toEqual(['outcomes']);
    expect(toSaved(toggleSection(p, 'outcomes'))).toBeUndefined();
  });

  it('round-trips through the saved shape, with every field', () => {
    const p = { ...toggleSection(setWidth(toggleCollapsed(defaultPanel()), 500), 'book'), sizes: { outcomes: 4.5, account: 0.5 } };
    expect(toSaved(p)).toEqual({ collapsed: true, width: 500, closed: ['book'], sizes: { outcomes: 4.5, account: 0.5 } });
    expect(fromSaved(toSaved(p))).toEqual(p);
  });

  it("a dragged separator moves height between the two sections either side, keeping their total weight (the chart-first window's step 6)", () => {
    const p = defaultPanel();
    // Outcomes (3) over Book (2), 300 px and 200 px on screen: 60 px down gives Outcomes 360 and Book 140 of the same 5, kept as multipliers
    // of each one's own default (3.6 is 1.2 of 3, 1.4 is 0.7 of 2).
    const moved = moveSeparator(p, { id: 'outcomes', size: 3, weight: 3, px: 300 }, { id: 'book', size: 2, weight: 2, px: 200 }, 60);
    expect(moved.sizes).toEqual({ outcomes: 1.2, book: 0.7 });
    expect(sectionWeight(moved, 'outcomes', 3)).toBeCloseTo(3.6, 9);
    expect(sectionWeight(moved, 'account', 2)).toBe(2); // a section never dragged keeps its own
    // Neither falls under the least height: a drag past it stops there (Book's 56 px of 500 is 0.56 of the weight, 0.28 of its 2).
    const far = moveSeparator(p, { id: 'outcomes', size: 3, weight: 3, px: 300 }, { id: 'book', size: 2, weight: 2, px: 200 }, 1000);
    expect(far.sizes.book).toBeCloseTo((5 * MIN_SECTION_PX) / 500 / 2, 3);
    // Too short to share, or a move that isn't a number: nothing changes.
    expect(moveSeparator(p, { id: 'outcomes', size: 3, weight: 3, px: 50 }, { id: 'book', size: 2, weight: 2, px: 50 }, 10)).toBe(p);
    expect(moveSeparator(p, { id: 'outcomes', size: 3, weight: 3, px: 300 }, { id: 'book', size: 2, weight: 2, px: 200 }, Number.NaN)).toBe(p);
  });

  it("a section's multiplier means the same on every tab, whatever its default there (an event's Book is 2, a perp's 3)", () => {
    const onEvent = moveSeparator(defaultPanel(), { id: 'outcomes', size: 3, weight: 3, px: 300 }, { id: 'book', size: 2, weight: 2, px: 200 }, -20);
    // Book grew by a tenth of its share on the event tab, so on a perp tab it is a tenth over its own 3 there, not the event's weight.
    expect(onEvent.sizes.book).toBe(1.1);
    expect(sectionWeight(onEvent, 'book', 3)).toBeCloseTo(3.3, 9);
    // An id an object inherits is no multiplier.
    expect(sectionWeight(defaultPanel(), 'constructor', 2)).toBe(2);
  });

  it('a reset gives the two sections back their own defaults, and leaves the others', () => {
    const p = { ...defaultPanel(), sizes: { outcomes: 1.2, book: 0.7, account: 1.5 } };
    expect(resetSizes(p, ['outcomes', 'book']).sizes).toEqual({ account: 1.5 });
    expect(resetSizes(defaultPanel(), ['outcomes'])).toEqual(defaultPanel());
  });

  it('reads anything malformed as the default, field by field', () => {
    for (const bad of [undefined, null, 7, 'open', [], {}]) expect(fromSaved(bad)).toEqual(defaultPanel());
    expect(fromSaved({ collapsed: 'yes', width: '400', closed: 'book' })).toEqual(defaultPanel());
    expect(fromSaved({ collapsed: false })).toEqual(defaultPanel());
    // A width out of bounds is clamped; a closed list keeps only the ids that fit the rule, each once.
    expect(fromSaved({ width: 100 })).toEqual({ ...defaultPanel(), width: 280 });
    expect(fromSaved({ width: 1e9 })).toEqual({ ...defaultPanel(), width: 520 });
    expect(fromSaved({ width: Number.NaN })).toEqual(defaultPanel());
    expect(fromSaved({ closed: ['book', 'Book', '../x', 7, 'book', ''] })).toEqual({ ...defaultPanel(), closed: ['book'] });
    expect(fromSaved({ collapsed: true, extra: 1 })).toEqual({ ...defaultPanel(), collapsed: true });
    // The sizes keep only the ids that fit the rule with a weight in bounds.
    expect(fromSaved({ sizes: { outcomes: 2.5, Book: 1, book: 0, account: 1000, favorites: '1' } })).toEqual({ ...defaultPanel(), sizes: { outcomes: 2.5 } });
    expect(fromSaved({ sizes: [1, 2] })).toEqual(defaultPanel());
  });
});
