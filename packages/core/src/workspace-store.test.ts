import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import type { Workspace, WorkspaceEventTab, WorkspaceTab } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { useTempDir } from './test-support/temp-dir';
import { WorkspaceError, WorkspaceStore } from './workspace-store';

const tmp = useTempDir('improvedbroccoli-ws-');
const open = (now?: () => number) => new WorkspaceStore({ dir: tmp.dir, readRetryMs: 1, ...(now ? { now } : {}) });
const { file } = tmp;
const tab = (n: number | string, over: Partial<WorkspaceEventTab> = {}): WorkspaceTab => ({ eventTicker: `KXE-${n}`, selectedMarket: null, view: 'yes', interval: 60, ...over });
const ws = (tabs: WorkspaceTab[], active: number | null = null): Workspace => ({ version: 1, tabs, active });
const hasBad = async () => (await readdir(tmp.dir)).some((f) => f.startsWith('workspace.json.bad'));

describe('the workspace', () => {
  it('a first start has none, and writes nothing until one is saved', async () => {
    expect(await open().get()).toEqual({ workspace: null });
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('keeps tabs, their markets, sides, intervals, the tab in view, the history and the favorites across a restart', async () => {
    const w = { ...ws([tab(1, { selectedMarket: 'KXE-1-A', view: 'no', interval: 5 }), tab(2, { interval: 1440 })], 1), history: [{ eventTicker: 'KXE-3', title: 'Three' }], favorites: [{ eventTicker: 'KXE-4', title: 'Four', status: 'closed' as const }], favoriteSeries: [{ seriesTicker: 'KXS', title: 'S', seen: ['KXS-1'] }, { seriesTicker: 'KXT', title: '', seen: null }], favoritesSort: 'held' as const, seriesSort: 'closes' as const, favoritesOnly: 'series' as const };
    expect((await open().save(w)).workspace).toEqual(w);
    expect((await open().get()).workspace).toEqual(w);
    expect(ws([], null)).toEqual((await open().save(ws([], null))).workspace); // none open is a workspace too
  });

  it("keeps the side panel's state, the sections' dragged sizes included, across a restart, and hands out copies of its own", async () => {
    const w = { ...ws([tab(1)], 0), panel: { width: 400, closed: ['favorites'], sizes: { outcomes: 4.25, book: 0.75 } } };
    const store = open();
    expect((await store.save(w)).workspace).toEqual(w);
    // What a caller is handed is its own: changing it changes nothing the store holds.
    const handed = (await store.get()).workspace!;
    handed.panel!.sizes!.outcomes = 1;
    handed.panel!.closed!.push('book');
    expect((await store.get()).workspace).toEqual(w);
    expect((await open().get()).workspace).toEqual(w);
  });

  it("keeps each tab's indicators (decision 55, 170b) across a restart, and hands out copies of its own", async () => {
    const w = ws([tab(1, { indicators: [{ id: 1, kind: 'sma', params: { length: 20 }, hidden: true, colors: { ma: '#ff0000' } }] }), { kind: 'perp', ticker: 'KXBTCPERP', interval: 15, indicators: [{ id: 2, kind: 'sma', params: { length: 9 } }] }], 0);
    const store = open();
    expect((await store.save(w)).workspace).toEqual(w);
    // What a caller is handed is its own, down to an indicator's inputs and colours.
    const handed = (await store.get()).workspace!;
    handed.tabs[0]!.indicators![0]!.params.length = 99;
    handed.tabs[0]!.indicators![0]!.colors!.ma = '#000000';
    handed.tabs[1]!.indicators!.push({ id: 3, kind: 'sma', params: {} });
    expect((await store.get()).workspace).toEqual(w);
    expect((await open().get()).workspace).toEqual(w);
  });

  it("keeps each tab's detectors' switches (decision 55) across a restart, and hands out copies of its own", async () => {
    const w = ws([tab(1, { detectors: [{ kind: 'engulfing', on: true, interrupt: true }, { kind: 'doji', shown: true }] }), { kind: 'perp', ticker: 'KXBTCPERP', interval: 15, detectors: [{ kind: 'doji', on: true }] }], 0);
    const store = open();
    expect((await store.save(w)).workspace).toEqual(w);
    const handed = (await store.get()).workspace!;
    delete handed.tabs[0]!.detectors![0]!.interrupt;
    handed.tabs[0]!.detectors!.push({ kind: 'stars', on: true });
    handed.tabs[1]!.detectors![0]!.shown = true;
    expect((await store.get()).workspace).toEqual(w);
    expect((await open().get()).workspace).toEqual(w);
  });

  it('keeps the starred perps (the owner, 2026-12-03) across a restart, and hands out copies of its own', async () => {
    const w = { ...ws([{ kind: 'perp', ticker: 'KXBTCPERP', interval: 15 }], 0), favoritePerps: [{ ticker: 'KXETHPERP', title: '0.001 ETH' }, { ticker: 'KXBTCPERP', title: '' }] };
    const store = open();
    expect((await store.save(w)).workspace).toEqual(w);
    const handed = (await store.get()).workspace!;
    handed.favoritePerps![0]!.title = 'changed';
    handed.favoritePerps!.push({ ticker: 'KXSOLPERP', title: 'x' });
    expect((await store.get()).workspace).toEqual(w);
    expect((await open().get()).workspace).toEqual(w);
  });

  it('keeps at most 10 tabs: 10 are kept, 11 are refused and the file is not changed', async () => {
    const ten = ws(Array.from({ length: 10 }, (_, i) => tab(i)), 9);
    await open().save(ten);
    const eleven = ws(Array.from({ length: 11 }, (_, i) => tab(i)), 0);
    await expect(open().save(eleven)).rejects.toThrow(new WorkspaceError('that workspace is not usable'));
    expect((await open().get()).workspace).toEqual(ten);
  });

  it('accepts only the six intervals', async () => {
    for (const interval of [1, 5, 15, 60, 240, 1440]) expect((await open().save(ws([tab(1, { interval: interval as 1 })]))).workspace!.tabs[0]!.interval).toBe(interval);
    for (const interval of [0, 2, 30, 120, 720, '60', null]) await expect(open().save(ws([tab(1, { interval: interval as 1 })]))).rejects.toThrow('that workspace is not usable');
  });

  it('refuses what is not usable (fixed phrase): tickers, view, active, version and shape', async () => {
    const s = open();
    const bad: unknown[] = [
      ws([tab(1, { eventTicker: '../x' })]),
      ws([tab(1, { eventTicker: '' })]),
      ws([tab(1, { selectedMarket: 'a b' })]),
      ws([tab(1, { view: 'maybe' as 'yes' })]),
      ws([tab(1)], 1),
      ws([tab(1)], -1),
      { ...ws([tab(1)]), version: 2 },
      { version: 1, tabs: 'x', active: null },
      { version: 1, tabs: [null], active: null },
      null,
      [],
    ];
    for (const w of bad) await expect(s.save(w as Workspace)).rejects.toThrow('that workspace is not usable');
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  it('drops a repeated event (the first stays) and the tab in view follows its tab', async () => {
    const saved = await open().save(ws([tab(1, { interval: 5 }), tab(2), tab(1, { interval: 240 }), tab(3)], 3));
    expect(saved.workspace).toEqual(ws([tab(1, { interval: 5 }), tab(2), tab(3)], 2));
    const droppedActive = await open().save(ws([tab(1), tab(1, { view: 'no' })], 1));
    expect(droppedActive.workspace).toEqual(ws([tab(1)], null)); // its tab was the dropped one: the Account tab
  });

  it('a file with a repeated event is read with it dropped: not damage', async () => {
    await writeFile(file('workspace.json'), JSON.stringify({ version: 1, workspace: ws([tab(1), tab(1), tab(2)], 2) }));
    expect(await open().get()).toEqual({ workspace: ws([tab(1), tab(2)], 1) });
    expect(await hasBad()).toBe(false);
  });
});

describe('a file that is not as it should be', () => {
  const good = { version: 1, workspace: ws([tab('OLD')], 0) };

  it('keeps a damaged file as .bad, uses the backup and tells the page', async () => {
    const damaged: unknown[] = [
      '{not json',
      JSON.stringify({ version: 2, workspace: null }),
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, workspace: ws(Array.from({ length: 11 }, (_, i) => tab(i))) }),
      JSON.stringify({ version: 1, workspace: ws([tab(1, { interval: 30 as 1 })]) }),
      JSON.stringify({ version: 1, workspace: ws([tab(1, { eventTicker: '../x' })]) }),
      JSON.stringify({ version: 1, workspace: ws([tab(1)], 4) }),
      '[]',
    ];
    for (const text of damaged) {
      await tmp.reset();
      await writeFile(file('workspace.json'), text as string);
      await writeFile(file('workspace.json.bak'), JSON.stringify(good));
      const got = await open().get();
      expect(got).toEqual({ workspace: good.workspace, notice: 'restored-from-backup' });
      expect(await hasBad()).toBe(true);
    }
  });

  it('with no backup, a damaged file starts empty and the page is told', async () => {
    await writeFile(file('workspace.json'), '{not json');
    expect(await open().get()).toEqual({ workspace: null, notice: 'started-empty' });
    expect(await hasBad()).toBe(true);
  });

  it('a main file that vanished leaves a backup that is used; a save ends the news', async () => {
    const s = open();
    await s.save(ws([tab(1)]));
    await rm(file('workspace.json'));
    await writeFile(file('workspace.json.bak'), JSON.stringify(good));
    const again = open();
    expect((await again.get()).notice).toBe('restored-from-backup');
    expect((await again.save(ws([tab(3)]))).notice).toBeUndefined();
    expect((await open().get()).notice).toBeUndefined();
  });

  it('refreshes the backups at most once an hour, so the version before is kept', async () => {
    let t = 1_000_000;
    const s = open(() => t);
    const bak = async () => JSON.parse(await readFile(file('workspace.json.bak'), 'utf8')).workspace.tabs[0].eventTicker;
    await s.save(ws([tab(1)])); // nothing to rotate: this very version is kept as the first backup
    expect(await bak()).toBe('KXE-1');
    t += 60_000;
    await s.save(ws([tab(2)])); // within the hour: no refresh
    expect(await bak()).toBe('KXE-1');
    t += 3_600_000;
    await s.save(ws([tab(3)])); // an hour on: the file as it was is kept
    expect(await bak()).toBe('KXE-2');
  });

  it('a first save leaves a backup, so a main file that then vanishes is noticed and the backup used', async () => {
    await open().save(ws([tab(1)]));
    await rm(file('workspace.json'));
    expect(await open().get()).toEqual({ workspace: ws([tab(1)]), notice: 'restored-from-backup' });
  });
});
