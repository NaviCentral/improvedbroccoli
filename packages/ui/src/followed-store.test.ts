import type { FollowedSeries } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { createFollowedStore, isFollowed, type FollowedApi } from './followed-store';
import { fakeApiKit, gate } from './test-support/fake-api';
import { tick } from './test-support/wait';

const F = (seriesTicker: string, followedAt = 1000): FollowedSeries => ({ seriesTicker, followedAt });

/** A fake core that holds the followed series and refuses a follow beyond its limit, as the real one does. */
function fakeApi(initial: FollowedSeries[] = [], limit = 2) {
  let series = initial;
  const { calls } = fakeApiKit();
  let failLoads = 0;
  // One gate per load asked for, in the order the loads are asked: each `hold()` holds back the next load, so two loads can be released in either order.
  const loadGates: Promise<void>[] = [];
  const reply = () => ({ series, limit });
  const api: FollowedApi = {
    load: async () => {
      calls.push('load');
      const gate = loadGates.shift();
      const answer = reply(); // what the core held when it was asked
      await gate;
      if (failLoads > 0) {
        failLoads--;
        throw new Error('the followed series could not be read');
      }
      return answer;
    },
    set: async (seriesTicker, follow) => {
      calls.push(`set ${seriesTicker} ${follow}`);
      if (follow) {
        if (series.some((s) => s.seriesTicker === seriesTicker)) return reply();
        if (series.length >= limit) throw new Error(`you can follow at most ${limit} series`);
        series = [...series, F(seriesTicker)];
      } else series = series.filter((s) => s.seriesTicker !== seriesTicker);
      return reply();
    },
  };
  return {
    api,
    calls,
    failLoads: (n: number) => (failLoads = n),
    hold: () => {
      const g = gate();
      loadGates.push(g.promise);
      return g.open;
    },
  };
}

describe('the followed series the page holds', () => {
  it('loads once however often it is asked, and is then ready with the core series', async () => {
    const f = fakeApi([F('KXA')]);
    const s = createFollowedStore(f.api);
    expect(s.getSnapshot().state).toBe('loading');
    s.ensureLoaded();
    s.ensureLoaded();
    await tick();
    s.ensureLoaded();
    expect(f.calls).toEqual(['load']);
    expect(s.getSnapshot()).toMatchObject({ state: 'ready', series: [{ seriesTicker: 'KXA' }], limit: 2, error: '' });
    expect(isFollowed(s.getSnapshot(), 'KXA')).toBe(true);
    expect(isFollowed(s.getSnapshot(), 'KXB')).toBe(false);
    expect(isFollowed(s.getSnapshot(), undefined)).toBe(false);
  });

  it('follows and unfollows through the core and tells its listeners each time', async () => {
    const f = fakeApi();
    const s = createFollowedStore(f.api);
    let heard = 0;
    s.subscribe(() => heard++);
    expect(await s.set('KXA', true)).toBeUndefined();
    expect(isFollowed(s.getSnapshot(), 'KXA')).toBe(true);
    expect(await s.set('KXA', false)).toBeUndefined();
    expect(isFollowed(s.getSnapshot(), 'KXA')).toBe(false);
    expect(heard).toBe(2);
  });

  it('stops telling a listener that unsubscribed', async () => {
    const f = fakeApi();
    const s = createFollowedStore(f.api);
    let heard = 0;
    const stop = s.subscribe(() => heard++);
    stop();
    await s.set('KXA', true);
    expect(heard).toBe(0);
  });

  it('returns the core reason for a refusal at the limit and keeps the series as they were', async () => {
    const f = fakeApi([F('KXA'), F('KXB')]);
    const s = createFollowedStore(f.api);
    s.ensureLoaded();
    await tick();
    let heard = 0;
    s.subscribe(() => heard++);
    expect(await s.set('KXC', true)).toBe('you can follow at most 2 series');
    expect(s.getSnapshot().series.map((x) => x.seriesTicker)).toEqual(['KXA', 'KXB']);
    expect(heard).toBe(0);
  });

  /** A fake whose `set` the core applies and then the page loses the answer (a timeout): the core's list has the series, the page's does not. */
  function lostAnswer() {
    const f = fakeApi([F('KXA')]);
    const lose = (): Error => new Error('the core did not answer');
    const api: FollowedApi = {
      load: f.api.load,
      set: async (seriesTicker, follow) => {
        await f.api.set(seriesTicker, follow);
        throw lose();
      },
    };
    return { f, api, lose };
  }

  it('reads the list again after a set that failed without the core refusing, and shows the core list', async () => {
    const { f, api } = lostAnswer();
    const s = createFollowedStore(api, { isRefusal: () => false });
    s.ensureLoaded();
    await tick();
    expect(isFollowed(s.getSnapshot(), 'KXB')).toBe(false);
    expect(await s.set('KXB', true)).toBe('the core did not answer');
    await tick();
    expect(f.calls.filter((c) => c === 'load').length).toBe(2);
    expect(isFollowed(s.getSnapshot(), 'KXB')).toBe(true);
    expect(s.getSnapshot().state).toBe('ready');
  });

  it('does not read the list again after the core refused a set', async () => {
    const f = fakeApi([F('KXA'), F('KXB')]);
    const s = createFollowedStore(f.api, { isRefusal: () => true });
    s.ensureLoaded();
    await tick();
    expect(await s.set('KXC', true)).toBe('you can follow at most 2 series');
    await tick();
    expect(f.calls.filter((c) => c === 'load').length).toBe(1);
  });

  it('does not read the list again after a failed set when no isRefusal is given', async () => {
    const { f, api } = lostAnswer();
    const s = createFollowedStore(api);
    s.ensureLoaded();
    await tick();
    expect(await s.set('KXB', true)).toBe('the core did not answer');
    await tick();
    expect(f.calls.filter((c) => c === 'load').length).toBe(1);
    expect(isFollowed(s.getSnapshot(), 'KXB')).toBe(false);
  });

  it('retries a failed load, and shows the failure meanwhile', async () => {
    const f = fakeApi([F('KXA')]);
    f.failLoads(2);
    const s = createFollowedStore(f.api, { retryMs: 5 });
    s.ensureLoaded();
    await tick();
    expect(s.getSnapshot()).toMatchObject({ state: 'failed', error: 'the followed series could not be read' });
    await new Promise((r) => setTimeout(r, 60));
    expect(f.calls.filter((c) => c === 'load').length).toBe(3);
    expect(s.getSnapshot()).toMatchObject({ state: 'ready', error: '' });
    expect(isFollowed(s.getSnapshot(), 'KXA')).toBe(true);
  });

  it('keeps the old series while a failed load is shown, and loads again when asked', async () => {
    const f = fakeApi([F('KXA')]);
    const s = createFollowedStore(f.api, { retryMs: 60_000 });
    s.ensureLoaded();
    await tick();
    f.failLoads(1);
    s.reload();
    await tick();
    expect(s.getSnapshot().state).toBe('failed');
    expect(isFollowed(s.getSnapshot(), 'KXA')).toBe(true);
    s.ensureLoaded();
    await tick();
    expect(s.getSnapshot().state).toBe('ready');
  });

  it('drops the answer of a load that a core replacement made old', async () => {
    const f = fakeApi([F('KXOLD')]);
    const s = createFollowedStore(f.api);
    const openOld = f.hold();
    s.ensureLoaded(); // asked of the old core: its answer (KXOLD) comes late
    await tick();
    await f.api.set('KXNEW', true); // the new core holds another list
    await f.api.set('KXOLD', false);
    const openNew = f.hold();
    s.reload();
    // The new core answers first and the old one after it: only the guard keeps the late old answer from putting the old list back.
    openNew();
    await tick();
    expect(isFollowed(s.getSnapshot(), 'KXNEW')).toBe(true);
    openOld();
    await tick();
    await tick();
    expect(s.getSnapshot().state).toBe('ready');
    expect(isFollowed(s.getSnapshot(), 'KXNEW')).toBe(true);
    expect(isFollowed(s.getSnapshot(), 'KXOLD')).toBe(false);
  });

  it('does not let a load that was in flight undo a change made after it was asked', async () => {
    const f = fakeApi([]);
    const s = createFollowedStore(f.api);
    const open = f.hold();
    s.ensureLoaded(); // the core answers it with the empty list, late
    await tick();
    await s.set('KXA', true);
    open();
    await tick();
    expect(isFollowed(s.getSnapshot(), 'KXA')).toBe(true);
    expect(s.getSnapshot().state).toBe('ready');
  });
});

describe('the notice about a damaged followed-series file', () => {
  it('is kept from the core load and stays through a follow, as the core keeps reporting it', async () => {
    const reply = { series: [F('KXA')], limit: 2, notice: 'restored-from-backup' as const };
    const api: FollowedApi = { load: async () => reply, set: async () => reply };
    const s = createFollowedStore(api);
    s.ensureLoaded();
    await tick();
    expect(s.getSnapshot().notice).toBe('restored-from-backup');
    await s.set('KXA', true);
    expect(s.getSnapshot().notice).toBe('restored-from-backup');
  });

  it('is absent when the core says nothing', async () => {
    const f = fakeApi([F('KXA')]);
    const s = createFollowedStore(f.api);
    s.ensureLoaded();
    await tick();
    expect(s.getSnapshot().notice).toBeNull();
  });
});
