import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CoreToUi, OwnerFill, Workspace } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel } from './data-channel';
import { dir, sent, dropped, failures, services, reply, idle, useChannelFixture } from './data-channel-test-support';
import { WorkspaceStore } from './workspace-store';

// The data channel's workspace and fills requests (the page phase's wave A). Synthetic data only.

useChannelFixture();

const ws = (n: number, active: number | null = null): Workspace => ({
  version: 1,
  tabs: Array.from({ length: n }, (_, i) => ({ eventTicker: `KXE-${i}`, selectedMarket: null, view: 'yes' as const, interval: 60 as const })),
  active,
});

describe('the workspace on the data channel', () => {
  const make = (store: WorkspaceStore | null) => new DataChannel({ send: (m) => sent.push(m), services: () => services, workspace: () => store ?? undefined, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
  const open = () => new WorkspaceStore({ dir: path.join(dir, 'ws'), readRetryMs: 1 });

  it('loads none on a first start, saves one, and loads it again through a new store (it is kept in the file)', async () => {
    const c = make(open());
    c.handle({ type: 'workspace-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'workspace', id: 1, workspace: null });
    c.handle({ type: 'workspace-save', id: 2, workspace: ws(3, 1) });
    expect(await reply(2)).toEqual({ type: 'workspace-saved', id: 2 });
    await idle(c);
    const again = make(open());
    again.handle({ type: 'workspace-load', id: 3 });
    expect(await reply(3)).toEqual({ type: 'workspace', id: 3, workspace: ws(3, 1) });
    await idle(again);
  });

  it('saves 10 tabs and refuses 11, a bad interval and a bad ticker before they reach the store (nothing is kept)', async () => {
    const store = open();
    const c = make(store);
    c.handle({ type: 'workspace-save', id: 1, workspace: ws(10, 9) });
    expect(await reply(1)).toEqual({ type: 'workspace-saved', id: 1 });
    const badInterval = ws(1);
    (badInterval.tabs[0] as { interval: number }).interval = 30;
    const badTicker = ws(1);
    badTicker.tabs[0]!.eventTicker = '../x';
    for (const [id, workspace] of [[2, ws(11)], [3, badInterval], [4, badTicker]] as const) {
      c.handle({ type: 'workspace-save', id, workspace });
      expect(await reply(id)).toEqual({ type: 'error', id, message: 'invalid request' });
    }
    expect(dropped.filter((d) => d.includes('workspace-save: bad workspace'))).toHaveLength(3);
    expect((await store.get()).workspace).toEqual(ws(10, 9));
    await idle(c);
  });

  it('keeps two tabs of one event on the way in (a tab duplicated: decision 60, 193a): the save is answered and a load shows both', async () => {
    const c = make(open());
    const twice = ws(2);
    twice.tabs[1]!.eventTicker = twice.tabs[0]!.eventTicker;
    c.handle({ type: 'workspace-save', id: 1, workspace: twice });
    expect(await reply(1)).toEqual({ type: 'workspace-saved', id: 1 });
    c.handle({ type: 'workspace-load', id: 2 });
    expect(((await reply(2)) as Extract<CoreToUi, { type: 'workspace' }>).workspace!.tabs).toHaveLength(2);
    await idle(c);
  });

  it('says so when the store is not there yet, for a load and for a save', async () => {
    const c = make(null);
    c.handle({ type: 'workspace-load', id: 1 });
    c.handle({ type: 'workspace-save', id: 2, workspace: ws(1) });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the workspace is not available yet' });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'the workspace is not available yet' });
    await idle(c);
  });

  it('answers a load with the notice when the file was damaged', async () => {
    await mkdir(path.join(dir, 'ws'), { recursive: true });
    await writeFile(path.join(dir, 'ws', 'workspace.json'), '{not json');
    const c = make(open());
    c.handle({ type: 'workspace-load', id: 1 });
    expect(await reply(1)).toEqual({ type: 'workspace', id: 1, workspace: null, notice: 'started-empty' });
    await idle(c);
  });
});

describe("the owner's fills on the data channel", () => {
  const fill: OwnerFill = { ts: 1_800_000_000, side: 'yes', action: 'buy', price: 4000, count: 100 };
  const make = (fills?: (ticker: string, fromTs: number) => Promise<OwnerFill[]> | undefined, records?: object) => new DataChannel({ send: (m) => sent.push(m), services: () => services, fills, records: records && (() => records as never), onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });

  it("answers with the ledger's fills for the market and time asked, and hands a records request to its reads", async () => {
    const asked: unknown[][] = [];
    const c = make(async (...a) => (asked.push(a), [fill]), { year: () => Promise.resolve({ year: 2026 }) as never });
    for (const m of [{ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 1_799_000_000 }, { type: 'records-year', id: 2, year: null }] as const) c.handle(m);
    expect([await reply(1), await reply(2), asked]).toEqual([{ type: 'fills-result', id: 1, ticker: 'KXE-1-A', fills: [fill] }, { type: 'records-year-result', id: 2, figures: { year: 2026 } }, [['KXE-1-A', 1_799_000_000]]]);
    await idle(c);
  });

  it('refuses a bad ticker or time before the read, and says so when the ledger cannot be read yet', async () => {
    const asked: unknown[][] = [];
    const c = make((...a) => (asked.push(a), undefined));
    c.handle({ type: 'fills', id: 1, ticker: '../x', fromTs: 0 });
    c.handle({ type: 'fills', id: 2, ticker: 'KXE-1', fromTs: -1 });
    c.handle({ type: 'fills', id: 3, ticker: 'KXE-1', fromTs: 1.5 });
    for (const id of [1, 2, 3]) expect(await reply(id)).toEqual({ type: 'error', id, message: 'invalid request' });
    for (const m of [{ type: 'fills', id: 4, ticker: 'KXE-1', fromTs: 0 }, { type: 'ledger-export', id: 5 }] as const) c.handle(m); // the records requests with no reads wired
    expect([await reply(4), await reply(5)]).toEqual([{ type: 'error', id: 4, message: 'the fills are not available' }, { type: 'error', id: 5, message: 'the ledger is not available' }]);
    expect(asked).toEqual([['KXE-1', 0]]); // only the valid request reached the read
    await idle(c);
  });

  it('a failed read is answered in our own words and logged without the fills', async () => {
    const c = make(async () => {
      throw new Error('ledger said KXE-1 4000');
    });
    c.handle({ type: 'fills', id: 1, ticker: 'KXE-1', fromTs: 0 });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the request failed' });
    expect(failures).toEqual(['fills: Error']);
    await idle(c);
  });

  it('a cancel drops the answer', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const c = make(async () => (await held, [fill]));
    c.handle({ type: 'fills', id: 1, ticker: 'KXE-1', fromTs: 0 });
    c.handle({ type: 'cancel', id: 1 });
    release();
    await idle(c);
    expect(sent.some((m) => 'id' in m && m.id === 1)).toBe(false);
  });
});
