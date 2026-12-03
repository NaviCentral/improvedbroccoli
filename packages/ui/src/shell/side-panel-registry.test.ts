import { describe, expect, it } from 'vitest';
import { PanelRegistry, SHARED_SCOPE } from './side-panel-registry';

describe("the side panel's registry (decision 54)", () => {
  it('lists a tab\'s sections in the order registered, keeps a re-registered one in its place, and drops one unregistered', () => {
    const r = new PanelRegistry<object>();
    r.register('t1', 'outcomes', 'Outcomes');
    r.register('t1', 'book', 'Book');
    r.register('t2', 'book', 'Book');
    expect(r.sectionsOf('t1').map((e) => e.id)).toEqual(['outcomes', 'book']);
    expect(r.sectionsOf('t2').map((e) => e.id)).toEqual(['book']);
    expect(r.sectionsOf('account')).toEqual([]);
    r.register('t1', 'outcomes', 'The outcomes');
    expect(r.sectionsOf('t1').map((e) => e.title)).toEqual(['The outcomes', 'Book']);
    r.unregister('t1', 'outcomes');
    expect(r.sectionsOf('t1').map((e) => e.id)).toEqual(['book']);
    expect(r.sectionsOf('t2').map((e) => e.id)).toEqual(['book']);
  });

  it("shows the page's shared sections on every tab after the tab's own, in the order registered, and not on the tab one is excepted from", () => {
    const r = new PanelRegistry<object>();
    // The page's sections mount first (the shell's tree), a tab's later: the tab's still lead.
    r.register(SHARED_SCOPE, 'account', 'Account', 'account');
    r.register(SHARED_SCOPE, 'favorites', 'Favorites');
    r.register(SHARED_SCOPE, 'detections', 'Detections');
    r.register('t1', 'outcomes', 'Outcomes');
    r.register('t1', 'book', 'Book');
    r.register('t2', 'book', 'Book');
    const ids = (tabId: string) => r.sectionsOf(tabId).map((e) => `${e.tabId === SHARED_SCOPE ? 'shared' : e.tabId}:${e.id}`);
    expect(ids('t1')).toEqual(['t1:outcomes', 't1:book', 'shared:account', 'shared:favorites', 'shared:detections']);
    expect(ids('t2')).toEqual(['t2:book', 'shared:account', 'shared:favorites', 'shared:detections']);
    // The Account tab has no sections of its own and is excepted from the Account section.
    expect(ids('account')).toEqual(['shared:favorites', 'shared:detections']);

    // A shared one registered again (its title, or the tab it is excepted from) keeps its place; `except` is a shared section's only.
    r.register(SHARED_SCOPE, 'account', 'The account', null);
    expect(ids('account')).toEqual(['shared:account', 'shared:favorites', 'shared:detections']);
    r.register(SHARED_SCOPE, 'account', 'Account', 'account');
    expect(ids('account')).toEqual(['shared:favorites', 'shared:detections']);
    r.register('t2', 'chart-notes', 'Notes', 't2');
    expect(r.sectionsOf('t2').find((e) => e.id === 'chart-notes')?.except).toBeNull();
    expect(ids('t2')).toEqual(['t2:book', 't2:chart-notes', 'shared:account', 'shared:favorites', 'shared:detections']);

    // A shared one unregistered leaves every tab; a tab's own leaves only that tab.
    r.unregister(SHARED_SCOPE, 'favorites');
    r.unregister('t1', 'outcomes');
    expect(ids('t1')).toEqual(['t1:book', 'shared:account', 'shared:detections']);
    expect(ids('t2')).toEqual(['t2:book', 't2:chart-notes', 'shared:account', 'shared:detections']);
    // A new shared one goes last, whenever it registers.
    r.register(SHARED_SCOPE, 'favorites', 'Favorites');
    expect(ids('t1')).toEqual(['t1:book', 'shared:account', 'shared:detections', 'shared:favorites']);
  });

  it('tells its listeners when a shared section\'s except changes, and not on a repeat', () => {
    const r = new PanelRegistry<object>();
    let told = 0;
    r.subscribe(() => told++);
    r.register(SHARED_SCOPE, 'account', 'Account', 'account');
    r.register(SHARED_SCOPE, 'account', 'Account', 'account');
    expect(told).toBe(1);
    r.register(SHARED_SCOPE, 'account', 'Account');
    expect(told).toBe(2);
  });

  it("carries each section's share of the height (1 unless given; 0 for its content's height), and a changed share re-registers it in place", () => {
    const r = new PanelRegistry<object>();
    let told = 0;
    r.subscribe(() => (told += 1));
    r.register('t1', 'outcomes', 'Outcomes', null, 3);
    r.register('t1', 'book', 'Book');
    r.register(SHARED_SCOPE, 'detections', 'Detections', null, 0);
    expect(r.sectionsOf('t1').map((e) => [e.id, e.size])).toEqual([['outcomes', 3], ['book', 1], ['detections', 0]]);
    const before = told;
    r.register('t1', 'book', 'Book', null, 1);
    expect(told).toBe(before);
    r.register('t1', 'book', 'Book', null, 2);
    expect(told).toBe(before + 1);
    expect(r.sectionsOf('t1').map((e) => [e.id, e.size])).toEqual([['outcomes', 3], ['book', 2], ['detections', 0]]);
  });

  it('keeps a slot per section until the panel takes it down or the section goes, and tells its listeners of each change', () => {
    const r = new PanelRegistry<object>();
    let told = 0;
    const off = r.subscribe(() => told++);
    const slot = {};
    r.register('t1', 'book', 'Book');
    r.setSlot('t1', 'book', slot);
    expect(r.slotOf('t1', 'book')).toBe(slot);
    expect(told).toBe(2);
    r.setSlot('t1', 'book', slot); // no change, nothing told
    r.register('t1', 'book', 'Book');
    expect(told).toBe(2);
    const v = r.snapshot();
    r.setSlot('t1', 'book', null);
    expect(r.slotOf('t1', 'book')).toBeNull();
    expect(r.snapshot()).not.toBe(v);
    r.setSlot('t1', 'book', slot);
    r.unregister('t1', 'book');
    expect(r.slotOf('t1', 'book')).toBeNull();
    off();
    r.register('t1', 'book', 'Book');
    expect(told).toBe(5);
  });
});
