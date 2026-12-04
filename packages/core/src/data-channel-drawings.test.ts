import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Drawing } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel } from './data-channel';
import { dir, sent, dropped, failures, services, reply, idle, useChannelFixture } from './data-channel-test-support';
import { DrawingsError, DrawingsStore } from './drawings-store';

// The data channel's drawings requests (decision 57, 177a). Synthetic data only.

useChannelFixture();

const line = (id: string, price: number): Drawing => ({ id, kind: 'horizontalLine', points: [{ time: 1_767_225_600, price }] });

describe("an instrument's drawings on the data channel", () => {
  const make = (store: Pick<DrawingsStore, 'get' | 'save'> | null) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, drawings: () => store ?? undefined, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
  const open = () => new DrawingsStore({ dir: path.join(dir, 'drawings'), readRetryMs: 1 });

  it("loads none, saves an instrument's, and loads them again through a new store, each instrument its own", async () => {
    const c = make(open());
    c.handle({ type: 'drawings-load', id: 1, ticker: 'KXBTCPERP' });
    expect(await reply(1)).toEqual({ type: 'drawings', id: 1, ticker: 'KXBTCPERP', drawings: [], alerts: [] });
    c.handle({ type: 'drawings-save', id: 2, ticker: 'KXBTCPERP', drawings: [line('d1', 50_000)], alerts: [] });
    expect(await reply(2)).toEqual({ type: 'drawings-saved', id: 2 });
    await idle(c);
    const again = make(open());
    again.handle({ type: 'drawings-load', id: 3, ticker: 'KXBTCPERP' });
    again.handle({ type: 'drawings-load', id: 4, ticker: 'KXETHPERP' });
    expect(await reply(3)).toEqual({ type: 'drawings', id: 3, ticker: 'KXBTCPERP', drawings: [line('d1', 50_000)], alerts: [] });
    expect(await reply(4)).toEqual({ type: 'drawings', id: 4, ticker: 'KXETHPERP', drawings: [], alerts: [] });
    await idle(again);
  });

  it('refuses a save with a drawing not usable before it reaches the store, and passes the store\'s own refusal on in its words', async () => {
    const store = open();
    const c = make(store);
    c.handle({ type: 'drawings-save', id: 1, ticker: 'KXBTCPERP', drawings: [line('d1', 1), line('d1', 2)], alerts: [] });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'invalid request' });
    expect(dropped.filter((d) => d.includes('drawings-save: bad drawings'))).toHaveLength(1);
    expect(await store.get('KXBTCPERP')).toEqual({ drawings: [], alerts: [] });
    await idle(c);
    const full = make({ get: async () => ({ drawings: [], alerts: [] }), save: async () => Promise.reject(new DrawingsError('too many instruments have drawings')) });
    full.handle({ type: 'drawings-save', id: 2, ticker: 'KXBTCPERP', drawings: [line('d1', 1)], alerts: [] });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'too many instruments have drawings' });
    await idle(full);
  });

  it("answers a load with the store's notice when its file was damaged", async () => {
    await mkdir(path.join(dir, 'drawings'), { recursive: true });
    await writeFile(path.join(dir, 'drawings', 'drawings.json'), '{not json');
    const c = make(open());
    c.handle({ type: 'drawings-load', id: 1, ticker: 'KXBTCPERP' });
    expect(await reply(1)).toEqual({ type: 'drawings', id: 1, ticker: 'KXBTCPERP', drawings: [], alerts: [], notice: 'started-empty' });
    await idle(c);
  });

  it("passes an instrument's alerts through with its drawings, and refuses an alert on a drawing not there before it reaches the store", async () => {
    const store = open();
    const c = make(store);
    const alert = { id: 'a1', drawing: 'd1', condition: 'crossing' as const, trigger: 'perBar' as const };
    c.handle({ type: 'drawings-save', id: 1, ticker: 'KXBTCPERP', drawings: [line('d1', 1)], alerts: [alert] });
    expect(await reply(1)).toEqual({ type: 'drawings-saved', id: 1 });
    c.handle({ type: 'drawings-load', id: 2, ticker: 'KXBTCPERP' });
    expect(await reply(2)).toEqual({ type: 'drawings', id: 2, ticker: 'KXBTCPERP', drawings: [line('d1', 1)], alerts: [alert] });
    c.handle({ type: 'drawings-save', id: 3, ticker: 'KXBTCPERP', drawings: [], alerts: [alert] });
    expect(await reply(3)).toEqual({ type: 'error', id: 3, message: 'invalid request' });
    expect(dropped.filter((d) => d.includes('drawings-save: bad alerts'))).toHaveLength(1);
    await idle(c);
  });

  it('says so when the store is not there yet, for a load and for a save', async () => {
    const c = make(null);
    c.handle({ type: 'drawings-load', id: 1, ticker: 'KXBTCPERP' });
    c.handle({ type: 'drawings-save', id: 2, ticker: 'KXBTCPERP', drawings: [], alerts: [] });
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the drawings are not available yet' });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'the drawings are not available yet' });
    await idle(c);
  });
});
