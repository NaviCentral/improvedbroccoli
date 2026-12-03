import { describe, expect, it } from 'vitest';
import { DEFAULT_PANEL_WIDTH, defaultPanel, fromSaved, isSectionOpen, MAX_PANEL_WIDTH, MIN_PANEL_WIDTH, setWidth, toggleCollapsed, toggleSection, toSaved } from './side-panel-model';

describe('the side panel model (decision 54)', () => {
  it('starts open, 340 wide, every section unfolded, and saves that as nothing', () => {
    expect(defaultPanel()).toEqual({ collapsed: false, width: 340, closed: [] });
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
    const p = toggleSection(setWidth(toggleCollapsed(defaultPanel()), 500), 'book');
    expect(toSaved(p)).toEqual({ collapsed: true, width: 500, closed: ['book'] });
    expect(fromSaved(toSaved(p))).toEqual(p);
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
  });
});
