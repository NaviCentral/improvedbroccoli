import { describe, expect, it } from 'vitest';
import { createLatchState, latchView } from './latch-state';

describe('the core\'s latch state (docs/stopping.md)', () => {
  it('starts from init\'s value', () => {
    expect(createLatchState(true).isLatched()).toBe(true);
    expect(createLatchState(false).isLatched()).toBe(false);
  });

  it('starts latched when the first value is not a boolean', () => {
    for (const bad of ['false', 0, 1, null, undefined, {}, []]) {
      expect(createLatchState(bad as never).isLatched()).toBe(true);
    }
  });

  it('is set by a boolean, both ways', () => {
    const s = createLatchState(false);
    s.set(true);
    expect(s.isLatched()).toBe(true);
    s.set(false);
    expect(s.isLatched()).toBe(false);
  });

  it('latches on anything but a boolean, and stays latched', () => {
    for (const bad of ['false', '', 0, 1, null, undefined, {}, [], NaN]) {
      const s = createLatchState(false);
      s.set(bad as never);
      expect(s.isLatched()).toBe(true);
      s.set(bad as never);
      expect(s.isLatched()).toBe(true);
    }
  });

  it('is not cleared by a value that merely looks false', () => {
    const s = createLatchState(true);
    for (const bad of ['false', 0, null, undefined, '']) s.set(bad as never);
    expect(s.isLatched()).toBe(true);
  });

  it('tells its listeners only when the state changes, and the new state', () => {
    const s = createLatchState(false);
    const seen: boolean[] = [];
    s.onChange((v) => seen.push(v));
    s.set(false);
    s.set(true);
    s.set(true);
    s.set('x' as never);
    s.set(false);
    expect(seen).toEqual([true, false]);
  });

  it('tells its listeners when a bad value latches an unlatched state', () => {
    const s = createLatchState(false);
    const seen: boolean[] = [];
    s.onChange((v) => seen.push(v));
    s.set(undefined as never);
    expect(seen).toEqual([true]);
  });

  it('stops telling a listener that was removed', () => {
    const s = createLatchState(false);
    const seen: boolean[] = [];
    const off = s.onChange((v) => seen.push(v));
    off();
    s.set(true);
    expect(seen).toEqual([]);
  });

  it('is not harmed by a listener that throws: the state is set and the others are told', () => {
    const s = createLatchState(false);
    const seen: boolean[] = [];
    s.onChange(() => {
      throw new Error('boom');
    });
    s.onChange((v) => seen.push(v));
    expect(() => s.set(true)).not.toThrow();
    expect(s.isLatched()).toBe(true);
    expect(seen).toEqual([true]);
  });

  it('gives a read-only view: it follows the state and tells listeners, and has no set', () => {
    const s = createLatchState(false);
    const view = latchView(s);
    expect('set' in view).toBe(false);
    expect(Object.keys(view).sort()).toEqual(['isLatched', 'onChange']);
    const seen: boolean[] = [];
    const off = view.onChange((v) => seen.push(v));
    s.set(true);
    expect(view.isLatched()).toBe(true);
    expect(seen).toEqual([true]);
    off();
    s.set(false);
    expect(view.isLatched()).toBe(false);
    expect(seen).toEqual([true]);
  });
});
