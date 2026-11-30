import { FakeCore } from '@improvedbroccoli/fake-core/core';
import type { CoreToUi, OwnerFill, Workspace } from '@improvedbroccoli/protocol';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DataChannel, MAX_TICKET_SUBSCRIPTIONS, type DataChannelOptions } from '../data-channel';
import { dir, dropped, failures, idle, NOW, reply, sent, services, T0, useChannelFixture } from '../data-channel-test-support';
import { LedgerStore } from '../ledger/ledger-store';
import { readOwnerFills } from '../ledger/owner-fills';
import type { LedgerFillInput } from '../ledger/types';
import { WorkspaceStore } from '../workspace-store';
import { shapeDifference } from './shape';

// The cross-check of the page phase's requests (wave A): the workspace, the owner's fills, the candles and the ticket subscription limit.
// The real `DataChannel` with the real workspace store in a temporary folder and the real ledger store's market read, beside the fake core
// (packages/fake-core, `FakePageData`). Both are sent the same window messages; each pair of replies must have the same shape (shape.ts)
// and, where the words or values must agree, the case compares them whole. Synthetic data only.

useChannelFixture();

const opened: LedgerStore[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

const tabOf = (n: number) => ({ eventTicker: `KXE-${n}`, selectedMarket: null, view: 'yes' as const, interval: 60 as const });
const ws: Workspace = { version: 1, tabs: [tabOf(1), { ...tabOf(2), selectedMarket: 'KXE-2-A', view: 'no', interval: 1440 }], active: 1 };

function rig(extra: Partial<DataChannelOptions> = {}) {
  const workspace = new WorkspaceStore({ dir: path.join(dir, 'workspace'), readRetryMs: 1 });
  const channel = new DataChannel({ send: (m) => sent.push(m), services: () => services, workspace: () => workspace, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f), ...extra });
  const out: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => out.push(m), now: () => NOW * 1000 });
  return {
    channel,
    core,
    async both(message: { id: number } & Record<string, unknown>): Promise<{ real: CoreToUi; fake: CoreToUi }> {
      channel.handle(message);
      core.receive(message);
      const real = await reply(message.id);
      const fake = out.find((m) => 'id' in m && m.id === message.id);
      if (fake === undefined) throw new Error(`the fake core sent nothing for ${message.id}`);
      return { real, fake };
    },
  };
}

const sameShape = (pair: string, real: unknown, fake: unknown): void => expect(shapeDifference(real, fake), `the pair "${pair}": real vs fake`).toBeUndefined();

describe('the workspace requests, real core against the fake core', () => {
  it('workspace-load, workspace-save and a load again: the same shape and the same workspace', async () => {
    const r = rig();
    const first = await r.both({ type: 'workspace-load', id: 1 });
    sameShape('workspace-load (none)', first.real, first.fake);
    expect(first.fake).toEqual(first.real);
    expect(first.real).toEqual({ type: 'workspace', id: 1, workspace: null });

    const saved = await r.both({ type: 'workspace-save', id: 2, workspace: ws });
    sameShape('workspace-save', saved.real, saved.fake);
    expect(saved.fake).toEqual(saved.real);

    const again = await r.both({ type: 'workspace-load', id: 3 });
    sameShape('workspace-load (saved)', again.real, again.fake);
    expect(again.fake).toEqual(again.real);
    expect(again.real).toEqual({ type: 'workspace', id: 3, workspace: ws });
    await idle(r.channel);
  });

  it('a save the validator refuses (11 tabs, a seventh interval) is answered alike and kept by neither', async () => {
    const r = rig();
    await r.both({ type: 'workspace-save', id: 1, workspace: ws });
    const tooMany = await r.both({ type: 'workspace-save', id: 2, workspace: { ...ws, tabs: Array.from({ length: 11 }, (_, i) => tabOf(i)), active: null } });
    expect(tooMany.real).toEqual({ type: 'error', id: 2, message: 'invalid request' });
    expect(tooMany.fake).toEqual(tooMany.real);
    const badInterval = await r.both({ type: 'workspace-save', id: 3, workspace: { ...ws, tabs: [{ ...tabOf(1), interval: 30 }], active: null } });
    expect(badInterval.fake).toEqual(badInterval.real);
    const kept = await r.both({ type: 'workspace-load', id: 4 });
    expect(kept.real).toMatchObject({ workspace: ws });
    expect(kept.fake).toEqual(kept.real);
    await idle(r.channel);
  });

  it('a repeated event is dropped alike', async () => {
    const r = rig();
    const twice = { ...ws, tabs: [tabOf(1), tabOf(2), { ...tabOf(1), view: 'no' as const }], active: 2 };
    await r.both({ type: 'workspace-save', id: 1, workspace: twice });
    const loaded = await r.both({ type: 'workspace-load', id: 2 });
    expect(loaded.real).toEqual({ type: 'workspace', id: 2, workspace: { version: 1, tabs: [tabOf(1), tabOf(2)], active: null } });
    expect(loaded.fake).toEqual(loaded.real);
    await idle(r.channel);
  });
});

describe("the owner's fills request, real core against the fake core", () => {
  const input = (tradeId: string, tsMs: number, over: { ticker?: string; outcomeSide?: 'yes' | 'no'; postPosition?: number } = {}): LedgerFillInput => ({
    source: 'feed',
    receivedAtMs: 1_800_000_000_900,
    fill: { tradeId, orderId: 'order-1', ticker: over.ticker ?? 'KXE-1-A', isTaker: true, outcomeSide: over.outcomeSide ?? 'yes', yesPrice: 4000, count: 100, fee: 70, tsMs, ...(over.postPosition === undefined ? {} : { postPosition: over.postPosition }) },
    raw: '{"type":"fill"}',
  });

  it('the same fills for a market and a time: filtered by market and time, oldest first', async () => {
    const ledger = LedgerStore.open(path.join(dir, 'ledger', 'ledger.db'), 'production');
    opened.push(ledger);
    for (const f of [input('c', 3_000_000), input('a', 1_000_000), input('b', 2_000_000), input('other', 2_500_000, { ticker: 'KXE-1-B' }), input('sell', 4_000_000, { outcomeSide: 'no', postPosition: 100 })]) ledger.addFill(f);
    const r = rig({ fills: (ticker, fromTs) => readOwnerFills(async (t, from, limit) => ledger.marketFills(t, from, limit, 0), ticker, fromTs) });
    const expected: OwnerFill[] = [
      { ts: 2000, side: 'yes', action: 'buy', price: 4000, count: 100 },
      { ts: 3000, side: 'yes', action: 'buy', price: 4000, count: 100 },
      { ts: 4000, side: 'yes', action: 'sell', price: 4000, count: 100 },
    ];
    r.core.pageData.setFills('KXE-1-A', expected);
    const got = await r.both({ type: 'fills', id: 1, ticker: 'KXE-1-A', fromTs: 2000 });
    sameShape('fills', got.real, got.fake);
    expect(got.real).toEqual({ type: 'fills-result', id: 1, ticker: 'KXE-1-A', fills: expected });
    expect(got.fake).toEqual(got.real);
    const none = await r.both({ type: 'fills', id: 2, ticker: 'KXE-9-Z', fromTs: 0 });
    expect(none.real).toEqual({ type: 'fills-result', id: 2, ticker: 'KXE-9-Z', fills: [] });
    expect(none.fake).toEqual(none.real);
    await idle(r.channel);
  });

  it('a bad request is refused alike', async () => {
    const r = rig();
    const bad = await r.both({ type: 'fills', id: 1, ticker: '../x', fromTs: 0 });
    expect(bad.real).toEqual({ type: 'error', id: 1, message: 'invalid request' });
    expect(bad.fake).toEqual(bad.real);
    await idle(r.channel);
  });
});

describe('the candles request, real core against the fake core', () => {
  it('the same shape of reply, and the same refusal of a range of too many bars', async () => {
    const r = rig();
    const got = await r.both({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, fromTs: T0 - 86_400, toTs: T0 });
    expect(got.real).toMatchObject({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60 });
    expect(got.fake).toMatchObject({ type: 'candles', id: 1, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60 });
    // The two lists differ in values (a quiet bar's nulls); each bar has the same fields.
    const realBars = (got.real as Extract<CoreToUi, { type: 'candles' }>).bars;
    const fakeBars = (got.fake as Extract<CoreToUi, { type: 'candles' }>).bars;
    expect(realBars.length).toBeGreaterThan(0);
    expect(fakeBars.length).toBeGreaterThan(0);
    expect(Object.keys(fakeBars[0]!).sort()).toEqual(Object.keys(realBars[0]!).sort());
    const tooMany = await r.both({ type: 'candles', id: 2, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 1, fromTs: 1000, toTs: 1000 + 50_001 * 60 });
    expect(tooMany.real).toEqual({ type: 'error', id: 2, message: 'that range holds too many bars' });
    expect(tooMany.fake).toEqual(tooMany.real);
    await idle(r.channel);
  });
});

describe('the ticket subscription limit, real core against the fake core', () => {
  it('12 are allowed and the 13th is refused with the same words', async () => {
    expect(MAX_TICKET_SUBSCRIPTIONS).toBe(12);
    const r = rig({ ticket: { subscribe: () => () => undefined } as unknown as DataChannelOptions['ticket'] });
    for (let id = 1; id <= MAX_TICKET_SUBSCRIPTIONS; id++) {
      r.channel.handle({ type: 'ticket-subscribe', id, ticker: 'KXE-1-A' });
      r.core.receive({ type: 'ticket-subscribe', id, ticker: 'KXE-1-A' });
    }
    const refused = await r.both({ type: 'ticket-subscribe', id: 13, ticker: 'KXE-1-A' });
    expect(refused.real).toEqual({ type: 'error', id: 13, message: 'too many ticket subscriptions' });
    expect(refused.fake).toEqual(refused.real);
    await idle(r.channel);
  });
});
