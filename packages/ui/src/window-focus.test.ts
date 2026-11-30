import { afterEach, describe, expect, it, vi } from 'vitest';
import { onWindowFocus } from './window-focus';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('onWindowFocus', () => {
  it('adds a focus listener with the given handler, and the returned function removes that same handler', () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    vi.stubGlobal('window', { addEventListener, removeEventListener });
    const handler = () => undefined;
    const off = onWindowFocus(handler);
    expect(addEventListener).toHaveBeenCalledTimes(1);
    expect(addEventListener).toHaveBeenCalledWith('focus', handler);
    expect(removeEventListener).not.toHaveBeenCalled();
    off();
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(removeEventListener).toHaveBeenCalledWith('focus', handler);
  });

  it('with no window it returns a function that does nothing and does not throw', () => {
    expect(typeof window).toBe('undefined');
    let off: () => void = () => undefined;
    expect(() => {
      off = onWindowFocus(() => undefined);
    }).not.toThrow();
    expect(typeof off).toBe('function');
    expect(() => off()).not.toThrow();
  });
});
