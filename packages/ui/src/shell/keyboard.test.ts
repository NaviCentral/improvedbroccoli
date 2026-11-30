import { describe, expect, it } from 'vitest';
import { keyAction, type KeyLike } from './keyboard';

const key = (k: string, over: Partial<KeyLike> = {}): KeyLike => ({ key: k, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...over });

describe('the page keys', () => {
  it('maps the window keys of rule 11', () => {
    expect(keyAction(key('l'))).toEqual({ kind: 'focus-field' });
    expect(keyAction(key('Tab'))).toEqual({ kind: 'step', dir: 1 });
    expect(keyAction(key('Tab', { shiftKey: true }))).toEqual({ kind: 'step', dir: -1 });
    expect(keyAction(key('1'))).toEqual({ kind: 'go', n: 1 });
    expect(keyAction(key('9'))).toEqual({ kind: 'go', n: 9 });
    expect(keyAction(key('w'))).toEqual({ kind: 'close' });
    expect(keyAction(key('T', { shiftKey: true }))).toEqual({ kind: 'reopen' });
    expect(keyAction(key('='))).toEqual({ kind: 'zoom', op: 'in' });
    expect(keyAction(key('+', { shiftKey: true }))).toEqual({ kind: 'zoom', op: 'in' });
    expect(keyAction(key('-'))).toEqual({ kind: 'zoom', op: 'out' });
    expect(keyAction(key('0'))).toEqual({ kind: 'zoom', op: 'fit' });
  });

  it('answers only to Control, and leaves every other key (Enter included, so nothing here places an order)', () => {
    expect(keyAction(key('l', { ctrlKey: false }))).toBeNull();
    expect(keyAction(key('Tab', { ctrlKey: false }))).toBeNull();
    expect(keyAction(key('w', { altKey: true }))).toBeNull();
    expect(keyAction(key('Enter'))).toBeNull();
    expect(keyAction(key('-', { ctrlKey: false }))).toBeNull();
    expect(keyAction(key('t'))).toBeNull();
    expect(keyAction(key('l', { shiftKey: true }))).toBeNull();
  });
});
