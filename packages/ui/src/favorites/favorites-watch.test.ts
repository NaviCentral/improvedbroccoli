import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceFavorite } from '@improvedbroccoli/protocol';
import type { FavoriteChange } from '../workspace/workspace-model';
import { createFavoritesWatch, favoriteChangeText, type FavoriteLook } from './favorites-watch';

const fav = (eventTicker: string): WorkspaceFavorite => ({ eventTicker, title: '', status: null });
const timers = { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
const change: FavoriteChange = { eventTicker: 'KXA', title: 'Rain in NYC', from: 'open', to: 'closed' };

function setup(looks: Record<string, FavoriteLook | null | 'throw'>, changes: FavoriteChange[] = []) {
  const applied: ReadonlyMap<string, FavoriteLook>[] = [];
  const onChange = vi.fn();
  const look = vi.fn(async (t: string) => {
    const l = looks[t];
    if (l === 'throw') throw new Error('catalog');
    return l ?? null;
  });
  const apply = (seen: ReadonlyMap<string, FavoriteLook>): FavoriteChange[] => {
    applied.push(seen);
    return changes;
  };
  const watch = createFavoritesWatch({ favorites: () => Object.keys(looks).map(fav), look, apply, onChange, timers });
  return { watch, applied, onChange, look };
}

describe('the favorites watch (Kenning\'s decision 58)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('looks at start and a minute after each round, and passes the changes on', async () => {
    const { watch, look, onChange } = setup({ KXA: { status: 'closed', title: 'Rain', closeTs: null } }, [change]);
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(look).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(change);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(look).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(look).toHaveBeenCalledTimes(2);
    watch.stop();
  });

  it('leaves out a look that is null or throws, and applies nothing with no favorites', async () => {
    const { watch, applied } = setup({ A: { status: 'open', title: 'a', closeTs: null }, B: null, C: 'throw' });
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect([...applied[0]!.keys()]).toEqual(['A']);
    watch.stop();
    const empty = setup({});
    empty.watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(empty.applied).toHaveLength(0);
    empty.watch.stop();
  });

  it('does nothing after stop', async () => {
    const { watch, look } = setup({ KXA: { status: 'open', title: '', closeTs: null } });
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    watch.stop();
    watch.poke();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(look).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('words a change with the title, or the ticker when there is none', () => {
    expect(favoriteChangeText(change)).toBe('Rain in NYC is now closed (was open)');
    expect(favoriteChangeText({ ...change, title: '', to: 'unknown' })).toBe('KXA is now not in the catalog (was open)');
  });
});
