import { FakeCore, MAX_FOLLOWED_SERIES as FAKE_MAX_FOLLOWED, MAX_LIVE_SUBSCRIPTIONS as FAKE_MAX_LIVE, TOO_MANY_LIVE } from '@improvedbroccoli/fake-core/core';
import type { AccountReadState, CoreToUi } from '@improvedbroccoli/protocol';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DataChannel, MAX_LIVE_SUBSCRIPTIONS, type DataChannelOptions } from '../data-channel';
import { dir, dropped, failures, idle, NOW, reply, sent, services, useChannelFixture } from '../data-channel-test-support';
import { FollowedSeriesStore, MAX_FOLLOWED_SERIES } from '../track/followed-series-store';
import { notReadyMessage } from '../value/owner-probabilities';
import { shapeDifference } from './shape';

// The cross-check of the requests the event grid's window makes beside its live view (KaDesk's decision 62 point 4): the followed
// series, the value refresh and the owner's probabilities. The real `DataChannel`, with the real followed-series store
// in a temporary folder (as data-channel-stores.test.ts builds them) and the account's reads and the owner's probabilities as small stand-ins,
// beside the fake core (packages/fake-core, `FakeEvents`). Both are sent the same window messages; each pair of replies must have the same
// shape (shape.ts) and, where the words or values must agree (an error's message, a list, a limit), the case compares them whole. The
// limits and words the fake core keeps are checked against the real ones too. Synthetic data only.

useChannelFixture();

const EVENT = 'KXSYNEVENT-26NOV22';

type Reply = CoreToUi;

interface Rig {
  channel: DataChannel;
  fake: { core: FakeCore; out: CoreToUi[] };
  /** What the owner's probabilities file says, for the real channel (the fake core's is `core.events.ownerState`). */
  owner: { state: 'loading' | 'ready' | 'failed' };
  /** What the account's refresh answers on the real channel (the fake core's is `core.events.valueRefresh`). */
  refresh: { portfolio: AccountReadState; positions: AccountReadState };
  followed: FollowedSeriesStore;
  /** The same message to both cores, and the real core's reply and the fake core's. */
  both(message: { id: number } & Record<string, unknown>): Promise<{ real: Reply; fake: Reply }>;
}

function rig(): Rig {
  const followed = new FollowedSeriesStore({ dir: path.join(dir, 'followed') });
  const owner: Rig['owner'] = { state: 'ready' };
  const refresh: Rig['refresh'] = { portfolio: 'read', positions: 'read' };
  const options: DataChannelOptions = {
    send: (m) => sent.push(m),
    services: () => services,
    followed: () => followed,
    probabilities: () => ({ state: () => owner.state, setValues: async () => undefined, setMethod: async () => undefined }),
    account: () => ({ refresh: async () => ({ ...refresh }) }),
    onDrop: (r) => dropped.push(r),
    onFailure: (f) => failures.push(f),
  };
  const channel = new DataChannel(options);
  const out: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => out.push(m), now: () => NOW * 1000 });
  return {
    channel,
    fake: { core, out },
    owner,
    refresh,
    followed,
    async both(message) {
      channel.handle(message);
      core.receive(message);
      const real = await reply(message.id);
      const fake = out.find((m) => 'id' in m && m.id === message.id);
      if (fake === undefined) throw new Error(`the fake core sent nothing for ${message.id}`);
      return { real, fake };
    },
  };
}

/** Fails with the pair's name and the first path that differs in shape. */
function expectSameShape(pair: string, real: unknown, fake: unknown): void {
  expect(shapeDifference(real, fake), `the pair "${pair}": real vs fake`).toBeUndefined();
}

describe('the limits the fake core keeps are the real core\'s', () => {
  it('the live subscriptions, the followed series', () => {
    expect(FAKE_MAX_LIVE).toBe(MAX_LIVE_SUBSCRIPTIONS);
    expect(FAKE_MAX_FOLLOWED).toBe(MAX_FOLLOWED_SERIES);
  });

  it('the live-subscription limit\'s words: the real channel refuses the 101st live subscription with the fake core\'s', async () => {
    // The real channel's refusal (data-channel.ts): every id held by a stand-in subscription, so the 101st is the one refused.
    const c = new DataChannel({
      send: (m) => sent.push(m),
      services: () => services,
      live: { subscribe: () => () => undefined, onFeedState: () => () => undefined } as unknown as DataChannelOptions['live'],
      onDrop: (r) => dropped.push(r),
      onFailure: (f) => failures.push(f),
    });
    for (let id = 1; id <= MAX_LIVE_SUBSCRIPTIONS; id++) c.handle({ type: 'live-subscribe', id, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 1, book: false });
    c.handle({ type: 'live-subscribe', id: 1000, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 1, book: false });
    expect(await reply(1000)).toEqual({ type: 'error', id: 1000, message: TOO_MANY_LIVE });
    await idle(c);
  });
});

describe('the followed series requests, real core against the fake core', () => {
  it('followed-load and followed-set: the same shape, the same list and the same limit', async () => {
    const r = rig();
    const load = await r.both({ type: 'followed-load', id: 1 });
    expectSameShape('followed-load', load.real, load.fake);
    expect(load.fake).toEqual(load.real);
    expect(load.real).toEqual({ type: 'followed', id: 1, series: [], limit: MAX_FOLLOWED_SERIES });

    const follow = await r.both({ type: 'followed-set', id: 2, seriesTicker: 'KXSYNA', follow: true });
    expectSameShape('followed-set (follow)', follow.real, follow.fake);
    const list = (m: Reply) => (m.type === 'followed' ? m.series.map((s) => s.seriesTicker) : m);
    expect(list(follow.fake)).toEqual(list(follow.real));
    expect(list(follow.real)).toEqual(['KXSYNA']);

    const unfollow = await r.both({ type: 'followed-set', id: 3, seriesTicker: 'KXSYNA', follow: false });
    expectSameShape('followed-set (unfollow)', unfollow.real, unfollow.fake);
    expect(list(unfollow.fake)).toEqual([]);
    expect(list(unfollow.real)).toEqual([]);
    await idle(r.channel);
  });

  it('a follow past the limit is refused with the same words', async () => {
    const r = rig();
    // The real store starts from a file holding the limit's worth of series (200 writes would only slow the run); the fake core is filled alike.
    const series = Array.from({ length: MAX_FOLLOWED_SERIES }, (_, i) => ({ seriesTicker: `KXSYN${i}`, followedAt: 1 }));
    await mkdir(path.join(dir, 'followed'), { recursive: true });
    await writeFile(path.join(dir, 'followed', 'followed-series.json'), JSON.stringify({ version: 1, series }));
    r.fake.core.events.followed = series.map((s) => ({ ...s }));
    const { real, fake } = await r.both({ type: 'followed-set', id: 1, seriesTicker: 'KXSYNNEW', follow: true });
    expect(real).toMatchObject({ type: 'error', id: 1 });
    expect(fake).toEqual(real);
    await idle(r.channel);
  });
});

describe('the value refresh and the owner\'s probabilities, real core against the fake core', () => {
  it('value-refresh: the same shape, and each read\'s state as the account gave it', async () => {
    const r = rig();
    const read = await r.both({ type: 'value-refresh', id: 1, eventTicker: EVENT });
    expectSameShape('value-refresh', read.real, read.fake);
    expect(read.fake).toEqual(read.real);
    r.refresh.portfolio = 'failed';
    r.refresh.positions = 'no-key';
    r.fake.core.events.valueRefresh = { portfolio: 'failed', positions: 'no-key' };
    const failed = await r.both({ type: 'value-refresh', id: 2, eventTicker: EVENT });
    expectSameShape('value-refresh (failed)', failed.real, failed.fake);
    expect(failed.fake).toEqual(failed.real);
    expect(failed.real).toEqual({ type: 'value-refreshed', id: 2, portfolio: 'failed', positions: 'no-key' });
    await idle(r.channel);
  });

  it('probabilities-set and probabilities-method: the same answer when the file is ready, the same words when it is not', async () => {
    const r = rig();
    const values = [{ marketTicker: `${EVENT}-A`, value: 250 }];
    const set = await r.both({ type: 'probabilities-set', id: 1, eventTicker: EVENT, values });
    expectSameShape('probabilities-set', set.real, set.fake);
    expect(set.fake).toEqual(set.real);
    const method = await r.both({ type: 'probabilities-method', id: 2, eventTicker: EVENT, method: 'shin' });
    expectSameShape('probabilities-method', method.real, method.fake);
    expect(method.fake).toEqual(method.real);

    let id = 10;
    for (const file of ['loading', 'failed'] as const) {
      r.owner.state = file;
      r.fake.core.events.ownerState = file;
      for (const message of [
        { type: 'probabilities-set', id: ++id, eventTicker: EVENT, values },
        { type: 'probabilities-method', id: ++id, eventTicker: EVENT, method: 'power' },
      ]) {
        const { real, fake } = await r.both(message);
        expect(real, `${file}: ${message.type}`).toEqual({ type: 'error', id: message.id, message: notReadyMessage(file) });
        expect(fake, `${file}: ${message.type}`).toEqual(real);
      }
    }
    await idle(r.channel);
  });
});
