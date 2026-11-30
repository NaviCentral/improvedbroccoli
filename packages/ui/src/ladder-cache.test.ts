import { describe, expect, it } from 'vitest';
import { cacheHeld, cacheLanded, cacheLastRead, LADDER_CACHE_CAP, type LadderCache } from './ladder-cache';
import { readDue, SHOW_REREAD_MS } from './ladder-model';

const fresh = (): LadderCache<string> => new Map();

describe('the ladder cache', () => {
  it('holds an answer under its own key only', () => {
    const c = fresh();
    cacheLanded(c, 'E1|S', { value: 'a' }, 1000);
    expect(cacheHeld(c, 'E1|S')).toEqual({ key: 'E1|S', value: 'a', error: '' });
    expect(cacheHeld(c, 'E2|S')).toEqual({ key: 'E2|S', value: undefined, error: '' });
    expect(cacheHeld(c, undefined).value).toBeUndefined();
    expect(cacheLastRead(c, 'E2|S')).toBeUndefined();
  });

  it('keeps the earlier answer through a failure and clears the error with the next answer', () => {
    const c = fresh();
    cacheLanded(c, 'k', { value: 'a' }, 1000);
    cacheLanded(c, 'k', { error: 'down' }, 2000);
    expect(cacheHeld(c, 'k')).toEqual({ key: 'k', value: 'a', error: 'down' });
    expect(cacheLastRead(c, 'k')).toEqual({ key: 'k', at: 2000 });
    cacheLanded(c, 'k', { value: 'b' }, 3000);
    expect(cacheHeld(c, 'k')).toEqual({ key: 'k', value: 'b', error: '' });
  });

  it('counts a failure with no answer as a read, for the interval rule', () => {
    const c = fresh();
    cacheLanded(c, 'k', { error: 'down' }, 1000);
    expect(cacheHeld(c, 'k').value).toBeUndefined();
    expect(readDue(cacheLastRead(c, 'k'), 'k', 1000 + SHOW_REREAD_MS)).toBe(false);
  });

  it('is due at once for a key never read and once the interval has passed', () => {
    const c = fresh();
    expect(readDue(cacheLastRead(c, 'k'), 'k', 5000)).toBe(true);
    cacheLanded(c, 'k', { value: 'a' }, 5000);
    expect(readDue(cacheLastRead(c, 'k'), 'k', 5000 + SHOW_REREAD_MS)).toBe(false);
    expect(readDue(cacheLastRead(c, 'k'), 'k', 5000 + SHOW_REREAD_MS + 1)).toBe(true);
  });

  it('drops the oldest key past the cap, and a re-read key becomes the newest', () => {
    const c = fresh();
    for (let i = 0; i < LADDER_CACHE_CAP; i++) cacheLanded(c, `k${i}`, { value: `v${i}` }, i);
    cacheLanded(c, 'k0', { value: 'again' }, 100); // k0 is now the newest, so k1 is the oldest
    cacheLanded(c, 'extra', { value: 'x' }, 101);
    expect(c.size).toBe(LADDER_CACHE_CAP);
    expect(c.has('k1')).toBe(false);
    expect(c.has('k0')).toBe(true);
    expect(c.has('extra')).toBe(true);
  });

  it('honours a smaller cap', () => {
    const c = fresh();
    cacheLanded(c, 'a', { value: '1' }, 1, 2);
    cacheLanded(c, 'b', { value: '2' }, 2, 2);
    cacheLanded(c, 'c', { value: '3' }, 3, 2);
    expect([...c.keys()]).toEqual(['b', 'c']);
  });
});
