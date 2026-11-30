import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_SETTINGS, type AppSettings, type CoreToUi } from '@improvedbroccoli/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { SettingsStore } from './settings-store';
import { FollowedSeriesStore, MAX_FOLLOWED_SERIES } from './track/followed-series-store';
import { ProbabilitiesError, type OwnerProbabilities } from './value/owner-probabilities';
import { WatchlistStore } from './watchlist-store';
import {
  DataChannel,
  MAX_ACTIVE_REQUESTS,
} from './data-channel';
import { dir, store, sent, dropped, failures, services, setServices, withStore, gate, channel, idle, reply, useChannelFixture } from './data-channel-test-support';

// The data channel's requests that read and write improvedbroccoli's stores: the catalog browser, watchlists, settings, followed series and the owner's probabilities.

useChannelFixture();

describe('browsing the catalog', () => {
  const browse = { type: 'browse' as const, text: '', category: null, status: 'open' as const, closing: 'any' as const, sort: 'volume' as const, offset: 0, limit: 5 };

  it('answers a browse request with a page of rows and whether another follows', async () => {
    const c = channel();
    c.handle({ ...browse, id: 1, text: 'synthetic busy' });
    const r = (await reply(1)) as Extract<CoreToUi, { type: 'browse-result' }>;
    expect(r.type).toBe('browse-result');
    expect(r.rows.map((x) => x.ticker)).toContain('KXSYNBUSY-TODAY-T55');
    expect(r.rows[0]).toMatchObject({ status: 'active', category: expect.any(String), title: expect.any(String) });
    expect(typeof r.hasMore).toBe('boolean');
    await idle(c);
  });

  it('pages: with a limit of one, there is more and the next page is another market', async () => {
    const c = channel();
    c.handle({ ...browse, id: 1, limit: 1 });
    c.handle({ ...browse, id: 2, limit: 1, offset: 1 });
    const a = (await reply(1)) as Extract<CoreToUi, { type: 'browse-result' }>;
    const b = (await reply(2)) as Extract<CoreToUi, { type: 'browse-result' }>;
    expect(a.rows).toHaveLength(1);
    expect(a.hasMore).toBe(true);
    expect(b.rows[0]!.ticker).not.toBe(a.rows[0]!.ticker);
    await idle(c);
  });

  it('lists the categories, and the rows of the markets asked for, in the order asked', async () => {
    const c = channel();
    c.handle({ type: 'categories', id: 1 });
    c.handle({ type: 'market-rows', id: 2, tickers: ['KXSYNQUIET-WEEK-T20', 'KXSYNBUSY-TODAY-T55', 'KXNOPE-1'] });
    const cats = (await reply(1)) as Extract<CoreToUi, { type: 'categories-result' }>;
    expect(cats.categories.length).toBeGreaterThan(0);
    expect([...cats.categories].sort()).toEqual(cats.categories);
    const rows = (await reply(2)) as Extract<CoreToUi, { type: 'market-rows-result' }>;
    expect(rows.rows.map((x) => x.ticker)).toEqual(['KXSYNQUIET-WEEK-T20', 'KXSYNBUSY-TODAY-T55']);
    await idle(c);
  });

  it('hands the catalog every field of the request and the time in seconds, and answers with the page as it came', async () => {
    const seen: { q: unknown; now: number }[] = [];
    withStore({
      browseMarkets: async (q, now) => {
        seen.push({ q, now });
        return { rows: [], hasMore: false };
      },
    });
    const c = channel();
    const before = Math.floor(Date.now() / 1000);
    c.handle({ type: 'browse', id: 1, text: 'fed cut', category: 'Economics', status: 'settled', closing: 'week', sort: 'closing', offset: 10, limit: 20 });
    expect(await reply(1)).toEqual({ type: 'browse-result', id: 1, rows: [], hasMore: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.q).toEqual({ text: 'fed cut', category: 'Economics', status: 'settled', closing: 'week', sort: 'closing', offset: 10, limit: 20 });
    expect(seen[0]!.now).toBeGreaterThanOrEqual(before);
    expect(seen[0]!.now).toBeLessThanOrEqual(before + 5);
    await idle(c);
  });

  it.each([
    ['browse', 'browseMarkets', { ...browse }, { rows: [], hasMore: false }],
    ['categories', 'catalogCategories', { type: 'categories' }, []],
    ['market-rows', 'marketRows', { type: 'market-rows', tickers: ['KXA-1'] }, []],
  ])('sends no answer to a %s request the page cancelled while the catalog was still reading', async (_name, method, request, result) => {
    const g = gate();
    withStore({
      [method as string]: async () => {
        await g.wait;
        return result;
      },
    } as never);
    const c = channel();
    c.handle({ ...request, id: 1 } as never);
    c.handle({ type: 'cancel', id: 1 });
    g.open();
    await idle(c);
    expect(sent).toEqual([]);
    c.handle({ ...request, id: 2 } as never); // the same read, not cancelled, is answered
    expect((await reply(2)).type).toMatch(/-result$/);
    await idle(c);
  });

  it('refuses a bad browse request with "invalid request", like any other', async () => {
    const c = channel();
    c.handle({ ...browse, id: 1, limit: 1000 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'invalid request' });
    expect(dropped).toHaveLength(1);
    await idle(c);
  });

  it('says "storage is not running" before the core has storage', async () => {
    setServices(undefined);
    const c = channel();
    c.handle({ ...browse, id: 1 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'storage is not running' });
    await idle(c);
  });
});

describe('the watchlists on the data channel', () => {
  let wl: WatchlistStore;
  let recorded: string[][];
  const wlChannel = (store: WatchlistStore | null = wl, onRecorded: ((t: string[]) => void) | undefined = (t) => void recorded.push(t)) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, watchlists: () => store ?? undefined, onRecorded, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
  type Lists = Extract<CoreToUi, { type: 'watchlists' }>;

  beforeEach(() => {
    wl = new WatchlistStore({ dir: path.join(dir, 'wl') });
    recorded = [];
  });

  it('loads the lists (one empty list on a first start), with the record limit', async () => {
    const c = wlChannel();
    c.handle({ type: 'watchlist-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'watchlists', id: 1, lists: [{ name: 'Watchlist', items: [] }], recorded: [], recordLimit: 25 });
    await idle(c);
  });

  it('creates, adds, flags, renames, removes and deletes, answering each with every list', async () => {
    const c = wlChannel();
    let id = 0;
    const ask = async (m: Record<string, unknown>): Promise<Lists> => {
      id += 1;
      c.handle({ ...m, id } as never);
      return (await reply(id)) as Lists;
    };
    await ask({ type: 'watchlist-create', name: 'Games' });
    await ask({ type: 'watchlist-add', list: 'Games', ticker: 'KXSYNBUSY-TODAY-T55' });
    const flagged = await ask({ type: 'watchlist-record', list: 'Games', ticker: 'KXSYNBUSY-TODAY-T55', record: true });
    expect(flagged.recorded).toEqual(['KXSYNBUSY-TODAY-T55']);
    expect(flagged.lists.find((l) => l.name === 'Games')!.items).toEqual([{ ticker: 'KXSYNBUSY-TODAY-T55', record: true }]);
    const renamed = await ask({ type: 'watchlist-rename', name: 'Games', newName: 'Sports' });
    expect(renamed.lists.map((l) => l.name)).toEqual(['Watchlist', 'Sports']);
    const removed = await ask({ type: 'watchlist-remove', list: 'Sports', ticker: 'KXSYNBUSY-TODAY-T55' });
    expect(removed.recorded).toEqual([]);
    const deleted = await ask({ type: 'watchlist-delete', name: 'Sports' });
    expect(deleted.lists.map((l) => l.name)).toEqual(['Watchlist']);
    await idle(c);
  });

  it('unflags a market: the flag follows what the page sent, and the core is told it is no longer recorded', async () => {
    await wl.add('Watchlist', 'KXA-1');
    await wl.setRecord('Watchlist', 'KXA-1', true);
    const c = wlChannel();
    c.handle({ type: 'watchlist-record', id: 1, list: 'Watchlist', ticker: 'KXA-1', record: false });
    const r = (await reply(1)) as Lists;
    expect(r.recorded).toEqual([]);
    expect(r.lists[0]!.items).toEqual([{ ticker: 'KXA-1', record: false }]);
    expect(recorded).toEqual([[]]);
    await idle(c);
  });

  it('answers a damaged file with the notice', async () => {
    await mkdir(path.join(dir, 'wl'), { recursive: true });
    await writeFile(path.join(dir, 'wl', 'watchlists.json'), 'garbage');
    const c = wlChannel();
    c.handle({ type: 'watchlist-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'watchlists', id: 1, lists: [{ name: 'Watchlist', items: [] }], recorded: [], recordLimit: 25, notice: 'started-empty' });
    await idle(c);
  });

  it('tells the core what is recorded after a load too (the start-up read may have failed): what the page shows ticked is what is recorded', async () => {
    await wl.add('Watchlist', 'KXA-1');
    await wl.setRecord('Watchlist', 'KXA-1', true);
    const c = wlChannel();
    c.handle({ type: 'watchlist-load', id: 1 });
    expect(((await reply(1)) as Lists).recorded).toEqual(['KXA-1']);
    expect(recorded).toEqual([['KXA-1']]);
    await idle(c);
  });

  it('shows and hides a list\'s chip: answered with every list, and the core is not told about recording', async () => {
    const c = wlChannel();
    await wl.create('G');
    c.handle({ type: 'watchlist-visible', id: 1, name: 'G', visible: false });
    const r = (await reply(1)) as Lists;
    expect(r.lists.map((l) => [l.name, l.hidden])).toEqual([['Watchlist', undefined], ['G', true]]);
    expect(recorded).toEqual([]);
    c.handle({ type: 'watchlist-visible', id: 2, name: 'Nope', visible: true });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'no such list' });
    await idle(c);
  });

  it('tells the core what is recorded after a change that may alter it (a flag, a removal, a delete), and not after a create or a rename', async () => {
    const c = wlChannel();
    let id = 0;
    const ask = async (m: Record<string, unknown>) => {
      id += 1;
      c.handle({ ...m, id } as never);
      await reply(id);
    };
    await ask({ type: 'watchlist-load' });
    await ask({ type: 'watchlist-create', name: 'G' });
    await ask({ type: 'watchlist-rename', name: 'G', newName: 'H' });
    expect(recorded).toEqual([[]]); // only the load's
    await ask({ type: 'watchlist-add', list: 'H', ticker: 'KXA-1' });
    await ask({ type: 'watchlist-record', list: 'H', ticker: 'KXA-1', record: true });
    expect(recorded.at(-1)).toEqual(['KXA-1']);
    await ask({ type: 'watchlist-remove', list: 'H', ticker: 'KXA-1' });
    expect(recorded.at(-1)).toEqual([]);
    await ask({ type: 'watchlist-delete', name: 'H' });
    expect(recorded.at(-1)).toEqual([]);
    await idle(c);
  });

  it('does not fail the request when applying the recorded markets fails, and says fixed phrases when a change is refused', async () => {
    const c = wlChannel(wl, () => {
      throw new Error('feed is gone');
    });
    c.handle({ type: 'watchlist-add', id: 1, list: 'Watchlist', ticker: 'KXA-1' });
    expect((await reply(1)).type).toBe('watchlists'); // saved, and answered
    expect(failures.join('|')).toContain('applying the recorded markets failed');
    c.handle({ type: 'watchlist-add', id: 2, list: 'Nope', ticker: 'KXA-1' });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'no such list' });
    c.handle({ type: 'watchlist-record', id: 3, list: 'Watchlist', ticker: 'KXZ-9', record: true });
    expect(await reply(3)).toEqual({ type: 'error', id: 3, message: 'that market is not on the list' });
    await idle(c);
  });

  it('says "not available yet" before the core has a store, and works without the storage worker', async () => {
    const none = wlChannel(null);
    none.handle({ type: 'watchlist-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'watchlists are not available yet' });
    await idle(none);
    setServices(undefined);
    const c = wlChannel();
    c.handle({ type: 'watchlist-load', id: 2 });
    expect((await reply(2)).type).toBe('watchlists');
    await idle(c);
  });
});

describe('the settings and the recorded band', () => {
  let st: SettingsStore;
  let applied: AppSettings[];
  const settingsChannel = (store: SettingsStore | null = st, onSettings: ((s: AppSettings, notice?: 'restored-from-backup' | 'started-empty') => void) | undefined = (s) => void applied.push(s)) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, settings: () => store ?? undefined, onSettings, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
  const changed: AppSettings = { snapshotIntervalSec: 30, tradesDays: 90, snapshotFullDays: 7, snapshotThinDays: 60, renderer: 'always', upDownColors: 'blue-orange', bankroll: 50_000_000, kellyFraction: 0.5, spreadThreshold: 500, referenceSize: 1000, interestRate: 0.05, gridColumns: ['price', 'value'], valueAgainst: 'mine', replaceDefault: 'new', alertSounds: false };
  type Reply = Extract<CoreToUi, { type: 'settings' }>;

  beforeEach(() => {
    st = new SettingsStore({ dir: path.join(dir, 'settings'), readRetryMs: 1 });
    applied = [];
  });

  it('loads the settings (the defaults on a first start) and applies them too: what the page shows is what the recorder uses', async () => {
    const c = settingsChannel();
    c.handle({ type: 'settings-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'settings', id: 1, settings: DEFAULT_SETTINGS });
    expect(applied).toEqual([DEFAULT_SETTINGS]);
    await idle(c);
  });

  it('tells what was applied about a damaged file, so the core can leave settings the file lost unapplied', async () => {
    await mkdir(path.join(dir, 'settings'), { recursive: true });
    await writeFile(path.join(dir, 'settings', 'settings.json'), '{not json');
    const seen: (string | undefined)[] = [];
    const c = settingsChannel(st, (_s, notice) => void seen.push(notice));
    c.handle({ type: 'settings-load', id: 1 });
    expect(await reply(1)).toMatchObject({ type: 'settings', notice: 'started-empty' });
    expect(seen).toEqual(['started-empty']);
    c.handle({ type: 'settings-save', id: 2, settings: changed });
    await reply(2);
    expect(seen).toEqual(['started-empty', undefined]); // saved by the owner: no longer news
    await idle(c);
  });

  it('saves settings, answers with them, and tells the core to apply them', async () => {
    const c = settingsChannel();
    c.handle({ type: 'settings-save', id: 1, settings: changed });
    expect((await reply(1)) as Reply).toEqual({ type: 'settings', id: 1, settings: changed });
    expect(applied).toEqual([changed]);
    expect((await st.get()).settings).toEqual(changed);
    await idle(c);
  });

  it('does not apply a set the validator refused; applying that fails does not fail the request', async () => {
    const c = settingsChannel();
    c.handle({ type: 'settings-save', id: 1, settings: { ...changed, snapshotIntervalSec: 1 } as never });
    expect(dropped.join('|')).toContain('settings-save: bad settings'); // the validator refused it before it got here
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'invalid request' });
    expect(applied).toEqual([]);
    const fails = settingsChannel(st, () => {
      throw new Error('recorder is gone');
    });
    fails.handle({ type: 'settings-save', id: 2, settings: changed });
    expect(((await reply(2)) as Reply).settings).toEqual(changed); // saved, and answered
    expect(failures.join('|')).toContain('applying the settings failed');
    await idle(c);
    await idle(fails);
  });

  it('says the settings are not available before the core is ready', async () => {
    const none = settingsChannel(null);
    none.handle({ type: 'settings-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'settings are not available yet' });
    await idle(none);
  });

  it('answers a band request from the stored book snapshots', async () => {
    const base = 1_800_000_000;
    const level = (price: number) => [{ price, qty: 100 }];
    store.putBookSnapshots([
      { ticker: 'KXSYNBUSY-TODAY-T55', ts: base, bids: level(4100), asks: level(4200) },
      { ticker: 'KXSYNBUSY-TODAY-T55', ts: base + 60, bids: level(4150), asks: [] },
    ]);
    const c = channel();
    c.handle({ type: 'band', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 1, fromTs: base, toTs: base + 600 });
    expect(await reply(1)).toEqual({
      type: 'band-result',
      id: 1,
      ticker: 'KXSYNBUSY-TODAY-T55',
      periodMinutes: 1,
      points: [
        { ts: base, bid: 4100, ask: 4200 },
        { ts: base + 60, bid: 4150, ask: null },
      ],
      truncated: false,
    });
    c.handle({ type: 'band', id: 2, ticker: 'KXNONE-1', periodMinutes: 60, fromTs: base, toTs: base + 600 });
    expect(await reply(2)).toMatchObject({ type: 'band-result', points: [], truncated: false });
    await idle(c);
  });

  it('asks for the period it was given and answers with it, and passes on a band that was cut', async () => {
    const asked: unknown[][] = [];
    withStore({
      getBand: async (...args) => {
        asked.push(args);
        return { points: [{ ts: 1_800_000_000, bid: 40, ask: 45 }], truncated: true };
      },
    });
    const c = channel();
    c.handle({ type: 'band', id: 1, ticker: 'KXA-1', periodMinutes: 60, fromTs: 1_800_000_000, toTs: 1_800_003_600 });
    expect(await reply(1)).toEqual({ type: 'band-result', id: 1, ticker: 'KXA-1', periodMinutes: 60, points: [{ ts: 1_800_000_000, bid: 40, ask: 45 }], truncated: true });
    expect(asked).toEqual([['KXA-1', 1_800_000_000, 1_800_003_600, 60]]);
    await idle(c);
  });

  it('sends no answer to a band request the page cancelled while the store was still reading', async () => {
    const g = gate();
    withStore({
      getBand: async () => {
        await g.wait;
        return { points: [], truncated: false };
      },
    });
    const c = channel();
    c.handle({ type: 'band', id: 1, ticker: 'KXA-1', periodMinutes: 1, fromTs: 1_800_000_000, toTs: 1_800_000_600 });
    c.handle({ type: 'cancel', id: 1 });
    g.open();
    await idle(c);
    expect(sent).toEqual([]);
    c.handle({ type: 'band', id: 2, ticker: 'KXA-1', periodMinutes: 1, fromTs: 1_800_000_000, toTs: 1_800_000_600 });
    expect((await reply(2)).type).toBe('band-result');
    await idle(c);
  });
});

describe('the followed series on the data channel', () => {
  let fs: FollowedSeriesStore;
  const fsChannel = (store: FollowedSeriesStore | null = fs) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, followed: () => store ?? undefined, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
  type Followed = Extract<CoreToUi, { type: 'followed' }>;

  beforeEach(() => {
    fs = new FollowedSeriesStore({ dir: path.join(dir, 'fs'), readRetryMs: 1 });
  });

  it('loads the followed series (none on a first start), with the limit', async () => {
    const c = fsChannel();
    c.handle({ type: 'followed-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'followed', id: 1, series: [], limit: MAX_FOLLOWED_SERIES });
    await idle(c);
  });

  it('follows and unfollows, answering each with the whole list and stamping a new follow with the time', async () => {
    const c = fsChannel();
    const before = Math.floor(Date.now() / 1000);
    c.handle({ type: 'followed-set', id: 1, seriesTicker: 'KXSYNHIGH', follow: true });
    const first = (await reply(1)) as Followed;
    expect(first.series).toHaveLength(1);
    expect(first.series[0]!.seriesTicker).toBe('KXSYNHIGH');
    expect(first.series[0]!.followedAt).toBeGreaterThanOrEqual(before);
    expect(first.series[0]!.followedAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    c.handle({ type: 'followed-set', id: 2, seriesTicker: 'KXSYNHIGH', follow: false });
    expect(await reply(2)).toEqual({ type: 'followed', id: 2, series: [], limit: MAX_FOLLOWED_SERIES });
    await idle(c);
  });

  it('answers a damaged file with the notice', async () => {
    await mkdir(path.join(dir, 'fs'), { recursive: true });
    await writeFile(path.join(dir, 'fs', 'followed-series.json'), 'garbage');
    const c = fsChannel();
    c.handle({ type: 'followed-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'followed', id: 1, series: [], limit: MAX_FOLLOWED_SERIES, notice: 'started-empty' });
    await idle(c);
  });

  it('answers a follow beyond the limit with a fixed phrase', async () => {
    // 199 are put in the file by hand (200 serial writes would only make the test slow); the follow that reaches the limit and
    // the one beyond it go through the channel.
    await mkdir(path.join(dir, 'fs'), { recursive: true });
    const seeded = Array.from({ length: MAX_FOLLOWED_SERIES - 1 }, (_, i) => ({ seriesTicker: `KXS${i}`, followedAt: 100 }));
    await writeFile(path.join(dir, 'fs', 'followed-series.json'), JSON.stringify({ version: 1, series: seeded }));
    const c = fsChannel();
    c.handle({ type: 'followed-set', id: 1, seriesTicker: 'KXLAST', follow: true });
    expect((await reply(1)).type).toBe('followed');
    c.handle({ type: 'followed-set', id: 2, seriesTicker: 'KXONE-MORE', follow: true });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: `at most ${MAX_FOLLOWED_SERIES} series can be followed` });
    await idle(c);
  });

  it('says so when the store is not there yet, and answers once it is', async () => {
    let store: FollowedSeriesStore | undefined;
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, followed: () => store, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
    c.handle({ type: 'followed-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'followed series are not available yet' });
    store = fs;
    c.handle({ type: 'followed-load', id: 2 });
    expect((await reply(2)).type).toBe('followed');
    await idle(c);
  });

  it('needs no storage worker: it answers before the core has its services', async () => {
    setServices(undefined);
    const c = fsChannel();
    c.handle({ type: 'followed-load', id: 1 });
    expect((await reply(1)).type).toBe('followed');
    await idle(c);
  });

  it('describes an unexpected failure with our own words, never its text', async () => {
    const broken = { get: async () => Promise.reject(new Error('the file said: secret')), set: async () => Promise.reject(new Error('secret')) } as unknown as FollowedSeriesStore;
    const c = fsChannel(broken);
    c.handle({ type: 'followed-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the request failed' });
    expect(failures).toEqual(['followed-load: Error']);
    await idle(c);
  });

  it('counts against the limit of requests in flight and shares its ids with the other requests', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const slow = {
      get: async () => {
        await held;
        return { series: [] };
      },
      set: async () => ({ series: [] }),
    } as unknown as FollowedSeriesStore;
    const c = fsChannel(slow);
    for (let id = 1; id <= MAX_ACTIVE_REQUESTS; id++) c.handle({ type: 'followed-load', id });
    expect(c.inFlight).toBe(MAX_ACTIVE_REQUESTS);
    c.handle({ type: 'followed-load', id: 100 });
    expect(sent).toEqual([{ type: 'error', id: 100, message: 'too many requests at once; try again shortly' }]);
    c.handle({ type: 'followed-set', id: 1, seriesTicker: 'KXA', follow: true });
    expect(dropped).toEqual(['followed-set: id 1 is already in use']);
    release();
    await idle(c);
  });

  it('answers a malformed request like any bad request', () => {
    const c = fsChannel();
    c.handle({ type: 'followed-set', id: 1, seriesTicker: 'KXA', follow: 'yes' });
    c.handle({ type: 'followed-set', id: 2, seriesTicker: 'a b', follow: true });
    expect(sent).toEqual([
      { type: 'error', id: 1, message: 'invalid request' },
      { type: 'error', id: 2, message: 'invalid request' },
    ]);
  });
});

describe("the owner's probabilities on the data channel", () => {
  type Store = Pick<OwnerProbabilities, 'state' | 'setValues' | 'setMethod'>;
  const SET = { type: 'probabilities-set', id: 1, eventTicker: 'KXEV', values: [{ marketTicker: 'KXEV-A', value: 250 }, { marketTicker: 'KXEV-B', value: null }] } as const;
  const METHOD = { type: 'probabilities-method', id: 2, eventTicker: 'KXEV', method: 'shin' } as const;
  let calls: string[];
  let owner: Store;
  const pChannel = (get: () => Store | undefined = () => owner) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, probabilities: get, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });

  beforeEach(() => {
    calls = [];
    owner = {
      state: () => 'ready',
      setValues: async (ticker, values) => void calls.push(`values ${ticker} ${JSON.stringify(values)}`),
      setMethod: async (ticker, method) => void calls.push(`method ${ticker} ${method}`),
    };
  });

  it('refuses to save before the probabilities exist, and while they are still being read or could not be read', async () => {
    const none = pChannel(() => undefined);
    none.handle(SET);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'your probabilities are not available yet' });
    await idle(none);
    for (const [state, message] of [
      ['loading', 'your probabilities are still being read; try again in a moment'],
      ['failed', 'your probabilities could not be read, so nothing can be saved yet'],
    ] as const) {
      sent.length = 0;
      owner = { ...owner, state: () => state };
      const c = pChannel();
      c.handle(METHOD);
      expect(await reply(2)).toEqual({ type: 'error', id: 2, message });
      await idle(c);
    }
    expect(calls).toEqual([]);
  });

  it('saves the values and the method, and answers each with probabilities-saved', async () => {
    const c = pChannel();
    c.handle(SET);
    c.handle(METHOD);
    expect(await reply(1)).toEqual({ type: 'probabilities-saved', id: 1 });
    expect(await reply(2)).toEqual({ type: 'probabilities-saved', id: 2 });
    expect(calls).toEqual([`values KXEV ${JSON.stringify(SET.values)}`, 'method KXEV shin']);
    await idle(c);
  });

  it('needs no storage worker: it answers before the core has its services', async () => {
    setServices(undefined);
    const c = pChannel();
    c.handle(SET);
    expect((await reply(1)).type).toBe('probabilities-saved');
    await idle(c);
    expect(sent.filter((m) => 'id' in m && m.id === 1)).toHaveLength(1); // and nothing more is said about it
  });

  it('answers a full file with its own words', async () => {
    owner.setValues = async () => Promise.reject(new ProbabilitiesError('the probabilities file is full'));
    const c = pChannel();
    c.handle(SET);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the probabilities file is full' });
    await idle(c);
  });

  it('describes a failed write with our own words, never its text', async () => {
    owner.setValues = async () => Promise.reject(new Error('EPERM: secret-path'));
    owner.setMethod = async () => Promise.reject(new Error('EPERM: secret-path'));
    const c = pChannel();
    c.handle(SET);
    c.handle(METHOD);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the request failed' });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'the request failed' });
    expect(failures).toEqual(['probabilities-set: Error', 'probabilities-method: Error']);
    await idle(c);
  });

  it("adds the error's errno code to the failure log, and nothing else of the error", async () => {
    const failWith = (code: unknown, text: string) => Object.assign(new Error(text), { code });
    // [the error's code, what the log says]: only a code of capital letters that begins with E and is 3 to 15 characters long is an errno code
    const cases: [unknown, string][] = [
      ['EPERM', 'Error EPERM'],
      ['EBUSY', 'Error EBUSY'],
      ['EAB', 'Error EAB'], // the shortest
      ['EPROTONOSUPPORT', 'Error EPROTONOSUPPORT'], // the longest (15)
      ['EPROTONOSUPPORTX', 'Error'], // one too long
      ['EA', 'Error'], // one too short
      ['ERR_SECRET_THING', 'Error'],
      ['ERR_FS_EISDIR', 'Error'], // short enough for the length, but not an errno code
      ['E_SECRET', 'Error'],
      ['eperm', 'Error'],
      ['eBUSY', 'Error'], // a small e, then capitals
      ['Eperm', 'Error'],
      ['EPERm', 'Error'],
      ['EPERM1', 'Error'],
      ['EPERM secret-path', 'Error'],
      ['EPERM\n', 'Error'],
      ['xEPERM', 'Error'],
      ['\nEPERM', 'Error'],
      ['PERM', 'Error'],
      ['insufficient_balance', 'Error'],
      ['', 'Error'],
      [42, 'Error'],
      [['EPERM'], 'Error'], // an array that reads as the text of a code
      [undefined, 'Error'],
    ];
    const errors = cases.map(([code]) => failWith(code, `${String(code)}: C:\secret\path`));
    owner.setValues = async () => Promise.reject(errors.shift());
    const c = pChannel();
    for (let id = 1; id <= cases.length; id++) {
      c.handle({ ...SET, id });
      await reply(id);
    }
    expect(failures).toEqual(cases.map(([, said]) => `probabilities-set: ${said}`));
    await idle(c);
  });

  it('refuses both requests, in our own words, while the file is not ready, without calling the store; a file still loading is not called unreadable', async () => {
    let state: ReturnType<Store['state']> = 'failed';
    owner.state = () => state;
    const c = pChannel();
    const messages = [
      ['failed', 'your probabilities could not be read, so nothing can be saved yet'],
      ['loading', 'your probabilities are still being read; try again in a moment'],
    ] as const;
    for (const [i, [s, message]] of messages.entries()) {
      state = s;
      c.handle({ ...SET, id: 10 + i });
      c.handle({ ...METHOD, id: 20 + i });
      for (const id of [10 + i, 20 + i]) expect(await reply(id)).toEqual({ type: 'error', id, message });
    }
    expect(calls).toEqual([]);
    state = 'ready';
    c.handle({ ...SET, id: 3 });
    expect((await reply(3)).type).toBe('probabilities-saved');
    await idle(c);
  });

  it('answers an error before the core has the store, and works once it does', async () => {
    let held: Store | undefined;
    const c = pChannel(() => held);
    c.handle(SET);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'your probabilities are not available yet' });
    held = owner;
    c.handle(METHOD);
    expect((await reply(2)).type).toBe('probabilities-saved');
    await idle(c);
  });

  it('refuses a malformed request without touching the store', () => {
    const c = pChannel();
    c.handle({ ...SET, values: [{ marketTicker: 'KXEV-A', value: 1001 }] });
    c.handle({ ...METHOD, method: 'reference' });
    expect(sent).toEqual([
      { type: 'error', id: 1, message: 'invalid request' },
      { type: 'error', id: 2, message: 'invalid request' },
    ]);
    expect(calls).toEqual([]);
  });
});
