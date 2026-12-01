import { describe, expect, it } from 'vitest';
import { createStoppingState, stoppingView } from './stopping-state';

describe('the core\'s stopping state (decision 43)', () => {
  it('starts from the value it is given', () => {
    expect(createStoppingState(true).isStopping()).toBe(true);
    expect(createStoppingState(false).isStopping()).toBe(false);
  });

  it('starts stopping when the first value is not a boolean', () => {
    for (const bad of ['false', 0, 1, null, undefined, {}, []]) {
      expect(createStoppingState(bad as never).isStopping()).toBe(true);
    }
  });

  it('is set by a boolean, both ways (kill, then kill-over)', () => {
    const s = createStoppingState(false);
    s.set(true);
    expect(s.isStopping()).toBe(true);
    s.set(false);
    expect(s.isStopping()).toBe(false);
  });

  it('counts anything but a boolean as stopping, and stays stopping', () => {
    for (const bad of ['false', '', 0, 1, null, undefined, {}, [], NaN]) {
      const s = createStoppingState(false);
      s.set(bad as never);
      expect(s.isStopping()).toBe(true);
      s.set(bad as never);
      expect(s.isStopping()).toBe(true);
    }
  });

  it('is not cleared by a value that merely looks false', () => {
    const s = createStoppingState(true);
    for (const bad of ['false', 0, null, undefined, '']) s.set(bad as never);
    expect(s.isStopping()).toBe(true);
  });

  it('tells its listeners only when the state changes, and the new state', () => {
    const s = createStoppingState(false);
    const seen: boolean[] = [];
    s.onChange((v) => seen.push(v));
    s.set(false);
    s.set(true);
    s.set(true);
    s.set('x' as never);
    s.set(false);
    expect(seen).toEqual([true, false]);
  });

  it('tells its listeners when a bad value turns a clear state to stopping', () => {
    const s = createStoppingState(false);
    const seen: boolean[] = [];
    s.onChange((v) => seen.push(v));
    s.set(undefined as never);
    expect(seen).toEqual([true]);
  });

  it('stops telling a listener that was removed', () => {
    const s = createStoppingState(false);
    const seen: boolean[] = [];
    const off = s.onChange((v) => seen.push(v));
    off();
    s.set(true);
    expect(seen).toEqual([]);
  });

  it('is not harmed by a listener that throws: the state is set and the others are told', () => {
    const s = createStoppingState(false);
    const seen: boolean[] = [];
    s.onChange(() => {
      throw new Error('boom');
    });
    s.onChange((v) => seen.push(v));
    expect(() => s.set(true)).not.toThrow();
    expect(s.isStopping()).toBe(true);
    expect(seen).toEqual([true]);
  });

  it('gives a read-only view: it follows the state and tells listeners, and has no set', () => {
    const s = createStoppingState(false);
    const view = stoppingView(s);
    expect('set' in view).toBe(false);
    expect(Object.keys(view).sort()).toEqual(['isStopping', 'onChange']);
    const seen: boolean[] = [];
    const off = view.onChange((v) => seen.push(v));
    s.set(true);
    expect(view.isStopping()).toBe(true);
    expect(seen).toEqual([true]);
    off();
    s.set(false);
    expect(view.isStopping()).toBe(false);
    expect(seen).toEqual([true]);
  });
});
