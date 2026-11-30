import { describe, expect, it } from 'vitest';
import type { CoreState } from '@improvedbroccoli/protocol';
import { CoreStateTracker } from './core-state';

function make() {
  const seen: CoreState[] = [];
  return { seen, tracker: new CoreStateTracker((s) => seen.push(s)) };
}

describe('CoreStateTracker', () => {
  it('starts as starting, without announcing it', () => {
    const { seen, tracker } = make();
    expect(tracker.state).toBe('starting');
    expect(seen).toEqual([]);
  });

  it('announces each change once and ignores a repeat', () => {
    const { seen, tracker } = make();
    expect(tracker.set('ready')).toBe(true);
    expect(tracker.set('ready')).toBe(false);
    expect(tracker.set('restarting')).toBe(true);
    expect(tracker.set('starting')).toBe(true);
    expect(seen).toEqual(['ready', 'restarting', 'starting']);
  });

  it('keeps gave-up until a later set changes it, and nothing else clears it', () => {
    const { seen, tracker } = make();
    tracker.set('restarting');
    tracker.set('gave-up');
    // Reading it, and repeating it, change nothing and announce nothing.
    expect(tracker.state).toBe('gave-up');
    expect(tracker.state).toBe('gave-up');
    expect(tracker.set('gave-up')).toBe(false);
    expect(seen).toEqual(['restarting', 'gave-up']);
    // Unlike stopping, gave-up is not final: a later set moves it and says so.
    expect(tracker.set('starting')).toBe(true);
    expect(tracker.state).toBe('starting');
    expect(seen).toEqual(['restarting', 'gave-up', 'starting']);
  });

  it('lets a later set move gave-up to any other state, stopping included', () => {
    for (const next of ['starting', 'ready', 'restarting', 'stopping'] as const) {
      const { seen, tracker } = make();
      tracker.set('gave-up');
      expect(tracker.set(next)).toBe(true);
      expect(tracker.state).toBe(next);
      expect(seen).toEqual(['gave-up', next]);
    }
  });

  it('treats stopping as final', () => {
    const { seen, tracker } = make();
    tracker.set('ready');
    expect(tracker.set('stopping')).toBe(true);
    expect(tracker.set('ready')).toBe(false);
    expect(tracker.set('restarting')).toBe(false);
    expect(tracker.state).toBe('stopping');
    expect(seen).toEqual(['ready', 'stopping']);
  });
});
