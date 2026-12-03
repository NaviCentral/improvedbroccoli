import { describe, expect, it } from 'vitest';
import { PanelRegistry } from './side-panel-registry';

describe("the side panel's registry (decision 54)", () => {
  it('lists a tab\'s sections in the order registered, keeps a re-registered one in its place, and drops one unregistered', () => {
    const r = new PanelRegistry<object>();
    r.register('t1', 'book', 'Book');
    r.register('t1', 'event', 'This event');
    r.register('t2', 'book', 'Book');
    expect(r.sectionsOf('t1').map((e) => e.id)).toEqual(['book', 'event']);
    expect(r.sectionsOf('t2').map((e) => e.id)).toEqual(['book']);
    expect(r.sectionsOf('account')).toEqual([]);
    r.register('t1', 'book', 'Order book');
    expect(r.sectionsOf('t1').map((e) => e.title)).toEqual(['Order book', 'This event']);
    r.unregister('t1', 'book');
    expect(r.sectionsOf('t1').map((e) => e.id)).toEqual(['event']);
    expect(r.sectionsOf('t2').map((e) => e.id)).toEqual(['book']);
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
