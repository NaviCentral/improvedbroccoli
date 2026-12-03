import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_SWITCH, PANEL_WINDOW_SWITCH, SYNTHETIC_SWITCH, readEnvironment, readSynthetic, readWindowKind } from './preload-args';

describe('readEnvironment', () => {
  it('reads production', () => {
    expect(readEnvironment(['electron', `${ENVIRONMENT_SWITCH}production`])).toBe('production');
  });

  it('fails closed on anything else', () => {
    expect(readEnvironment(['electron', `${ENVIRONMENT_SWITCH}demo`])).toBeUndefined();
    expect(readEnvironment(['electron', `${ENVIRONMENT_SWITCH}Production`])).toBeUndefined();
    expect(readEnvironment(['electron', `${ENVIRONMENT_SWITCH}`])).toBeUndefined();
    expect(readEnvironment(['electron', 'something-else'])).toBeUndefined();
    expect(readEnvironment([])).toBeUndefined();
    expect(readEnvironment(['electron', '--improvedbroccoli-environment'])).toBeUndefined();
    expect(readEnvironment(['electron', '--improvedbroccoli-environment', 'demo'])).toBeUndefined();
    expect(readEnvironment(['electron', `${ENVIRONMENT_SWITCH}demo `])).toBeUndefined();
    expect(readEnvironment(['electron', `${ENVIRONMENT_SWITCH}production `])).toBeUndefined();
  });

  it('lets the first switch decide', () => {
    expect(readEnvironment([`${ENVIRONMENT_SWITCH}production`, `${ENVIRONMENT_SWITCH}demo`])).toBe('production');
    // An invalid first switch is still the one that decides: no fallback to a later valid one.
    expect(readEnvironment([`${ENVIRONMENT_SWITCH}demo`, `${ENVIRONMENT_SWITCH}production`])).toBeUndefined();
  });
});

describe('readSynthetic', () => {
  it('is true when the switch is there', () => {
    expect(readSynthetic(['electron', SYNTHETIC_SWITCH])).toBe(true);
  });

  it('is false when it is absent, or says anything but 1', () => {
    expect(readSynthetic(['electron'])).toBe(false);
    expect(readSynthetic([])).toBe(false);
    expect(readSynthetic(['electron', '--improvedbroccoli-synthetic=0'])).toBe(false);
    expect(readSynthetic(['electron', '--improvedbroccoli-synthetic'])).toBe(false);
  });
});

describe('readWindowKind', () => {
  it('is the pop-out only with the switch exactly; anything else is the main window', () => {
    expect(readWindowKind(['electron', PANEL_WINDOW_SWITCH])).toBe('panel');
    for (const argv of [['electron'], ['electron', '--improvedbroccoli-window=PANEL'], ['electron', `${PANEL_WINDOW_SWITCH}x`], ['electron', '--improvedbroccoli-window=main']]) {
      expect(readWindowKind(argv)).toBe('main');
    }
  });
});
