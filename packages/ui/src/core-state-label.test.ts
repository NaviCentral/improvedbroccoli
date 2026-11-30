import { describe, expect, it } from 'vitest';
import type { CoreState } from '@improvedbroccoli/protocol';
import { coreStateLabel } from './core-state-label';

describe('coreStateLabel', () => {
  it('words every state, and only ready is calm', () => {
    const states: CoreState[] = ['starting', 'ready', 'restarting', 'gave-up', 'stopping'];
    const labels = states.map((s) => coreStateLabel(s));
    expect(new Set(labels.map((l) => l.text)).size).toBe(states.length);
    expect(coreStateLabel('ready').tone).toBe('ok');
    expect(labels.filter((l) => l.tone === 'ok')).toHaveLength(1);
  });

  it('says the core will not restart once it gave up, and marks it bad', () => {
    const l = coreStateLabel('gave-up');
    expect(l.tone).toBe('bad');
    expect(l.text).toMatch(/will not restart/);
  });

  it('says a restart follows a crash', () => {
    expect(coreStateLabel('restarting').text).toMatch(/crash/);
  });

  it('handles not-known-yet and a state it does not know', () => {
    expect(coreStateLabel(null).tone).toBe('wait');
    expect(coreStateLabel('bogus' as CoreState)).toEqual({ text: 'Unknown state', tone: 'bad' });
  });

  it('handles undefined, which main answers to a caller it does not trust, as an unknown state and not as not-known-yet', () => {
    expect(coreStateLabel(undefined as unknown as CoreState)).toEqual({ text: 'Unknown state', tone: 'bad' });
  });
});
