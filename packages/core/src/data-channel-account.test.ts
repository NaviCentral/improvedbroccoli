import { type AccountView } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { AccountViewService } from './account/account-view';
import { DataChannel, MAX_ACCOUNT_SUBSCRIPTIONS } from './data-channel';
import { sent, dropped, failures, services, useChannelFixture } from './data-channel-test-support';

// The account-wide orders and positions panel's state subscription on the data channel (step 14).

useChannelFixture();

const VIEW: AccountView = { account: 0, orders: [], ordersCount: 0, positions: [], balance: null, readAtMs: 1_000, perpPositions: [], perpOrders: [], perpOrdersCount: 0, perpEquity: null };

/** An account view service that records every subscription's push and whether it was ended. */
function fakeAccount() {
  const subs: { push: (v: AccountView) => void; ended: boolean }[] = [];
  const f = {
    subs,
    throwOnSubscribe: false,
    throwOnEnd: false,
    service: undefined as unknown as AccountViewService,
  };
  f.service = {
    subscribe: (push) => {
      if (f.throwOnSubscribe) throw new Error('no subscription for KXSECRET-1');
      const s = { push, ended: false };
      subs.push(s);
      return () => {
        s.ended = true;
        if (f.throwOnEnd) throw new Error('end failed for KXSECRET-1');
      };
    },
    stop: () => undefined,
  };
  return f;
}

const channelWith = (account: AccountViewService | undefined) =>
  new DataChannel({ send: (m) => sent.push(m), services: () => services, ...(account ? { accountView: account } : {}), onDrop: (r) => dropped.push(r), onFailure: (x) => failures.push(x) });

describe('the account view subscription', () => {
  it('starts a subscription, passes each pushed view to the page with its id, and ends it on request', () => {
    const f = fakeAccount();
    const c = channelWith(f.service);
    c.handle({ type: 'account-subscribe', id: 5 });
    expect(f.subs).toHaveLength(1);
    f.subs[0]!.push(VIEW);
    expect(sent).toEqual([{ type: 'account-state', id: 5, state: VIEW }]);
    c.handle({ type: 'account-unsubscribe', id: 5 });
    expect(f.subs[0]!.ended).toBe(true);
    // the id is free again
    c.handle({ type: 'account-subscribe', id: 5 });
    expect(f.subs).toHaveLength(2);
    expect(dropped).toEqual([]);
  });

  it('passes a view the service pushes at once, before it has handed back its release', () => {
    const service: AccountViewService = {
      subscribe: (push) => {
        push(VIEW);
        return () => undefined;
      },
      stop: () => undefined,
    };
    channelWith(service).handle({ type: 'account-subscribe', id: 1 });
    expect(sent).toEqual([{ type: 'account-state', id: 1, state: VIEW }]);
  });

  it('ignores an unsubscribe for an id that is no account subscription, and ends nothing else', () => {
    const f = fakeAccount();
    const ended: number[] = [];
    const live = { subscribe: (id: number) => () => void ended.push(id), onFeedState: () => () => undefined };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, accountView: f.service });
    c.handle({ type: 'live-subscribe', id: 3, ticker: 'KXA-1', periodMinutes: 60, book: false });
    c.handle({ type: 'account-unsubscribe', id: 3 });
    c.handle({ type: 'account-unsubscribe', id: 77 });
    expect(ended).toEqual([]);
  });

  it('drops a subscription with an id in use and leaves the first alone', () => {
    const f = fakeAccount();
    const c = channelWith(f.service);
    c.handle({ type: 'account-subscribe', id: 1 });
    c.handle({ type: 'account-subscribe', id: 1 });
    c.handle({ type: 'search', id: 1, text: 'x', limit: 5 });
    expect(dropped.filter((d) => d.includes('already in use'))).toHaveLength(2);
    expect(f.subs).toHaveLength(1);
    expect(f.subs[0]!.ended).toBe(false);
    expect(sent).toEqual([]);
  });

  it('refuses an account subscription whose id a live subscription uses', () => {
    const f = fakeAccount();
    const live = { subscribe: () => () => undefined, onFeedState: () => () => undefined };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, accountView: f.service, onDrop: (r) => dropped.push(r) });
    c.handle({ type: 'live-subscribe', id: 2, ticker: 'KXA-1', periodMinutes: 60, book: false });
    c.handle({ type: 'account-subscribe', id: 2 });
    expect(dropped.some((d) => d.includes('account-subscribe: id 2 is already in use'))).toBe(true);
    expect(f.subs).toHaveLength(0);
  });

  it('answers more than the allowed number with an error and does not subscribe', () => {
    const f = fakeAccount();
    const c = channelWith(f.service);
    expect(MAX_ACCOUNT_SUBSCRIPTIONS).toBe(4);
    for (let i = 1; i <= MAX_ACCOUNT_SUBSCRIPTIONS; i++) c.handle({ type: 'account-subscribe', id: i });
    expect(f.subs).toHaveLength(MAX_ACCOUNT_SUBSCRIPTIONS);
    c.handle({ type: 'account-subscribe', id: 99 });
    expect(sent.at(-1)).toEqual({ type: 'error', id: 99, message: 'too many account subscriptions' });
    expect(f.subs).toHaveLength(MAX_ACCOUNT_SUBSCRIPTIONS);
    // one ended frees a place
    c.handle({ type: 'account-unsubscribe', id: 1 });
    c.handle({ type: 'account-subscribe', id: 100 });
    expect(f.subs).toHaveLength(MAX_ACCOUNT_SUBSCRIPTIONS + 1);
  });

  it('answers a subscription with the error when there is no account service', () => {
    const c = channelWith(undefined);
    c.handle({ type: 'account-subscribe', id: 1 });
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'the account view is not available' }]);
  });

  it('reads the service at each request: one handed over after the channel was built is used from then on', () => {
    const f = fakeAccount();
    let current: AccountViewService | undefined;
    const c = new DataChannel({
      send: (m) => sent.push(m),
      services: () => services,
      get accountView() {
        return current;
      },
    });
    c.handle({ type: 'account-subscribe', id: 1 });
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'the account view is not available' }]);
    current = f.service;
    c.handle({ type: 'account-subscribe', id: 1 });
    expect(f.subs).toHaveLength(1);
  });

  it('answers a subscription the service could not start with a fixed message, and the id stays free', () => {
    const f = fakeAccount();
    f.throwOnSubscribe = true;
    const c = channelWith(f.service);
    expect(() => c.handle({ type: 'account-subscribe', id: 2 })).not.toThrow();
    expect(sent).toEqual([{ type: 'error', id: 2, message: 'the request failed' }]);
    expect(failures).toEqual(['account-subscribe: Error']);
    expect(JSON.stringify([sent, failures])).not.toContain('KXSECRET');
    f.throwOnSubscribe = false;
    c.handle({ type: 'account-subscribe', id: 2 });
    expect(f.subs).toHaveLength(1);
    expect(dropped).toEqual([]);
  });

  it('ends every account subscription when the channel closes, even if one cannot end, and sends nothing after', () => {
    const f = fakeAccount();
    const c = channelWith(f.service);
    c.handle({ type: 'account-subscribe', id: 1 });
    c.handle({ type: 'account-subscribe', id: 2 });
    f.throwOnEnd = true;
    expect(() => c.close()).not.toThrow();
    expect(f.subs.map((s) => s.ended)).toEqual([true, true]);
    expect(failures).toEqual(['close: ending a subscription failed', 'close: ending a subscription failed']);
    f.subs[0]!.push(VIEW);
    expect(sent).toEqual([]);
    c.handle({ type: 'account-subscribe', id: 3 });
    expect(f.subs).toHaveLength(2);
  });

  it('logs and swallows an end that throws on unsubscribe, and frees the id', () => {
    const f = fakeAccount();
    const c = channelWith(f.service);
    c.handle({ type: 'account-subscribe', id: 4 });
    f.throwOnEnd = true;
    expect(() => c.handle({ type: 'account-unsubscribe', id: 4 })).not.toThrow();
    expect(failures).toEqual(['account-unsubscribe: ending the subscription failed']);
    f.throwOnEnd = false;
    c.handle({ type: 'account-subscribe', id: 4 });
    expect(dropped).toEqual([]);
  });

  it('keeps a pushed view with the id of the subscription it belongs to', () => {
    const f = fakeAccount();
    const c = channelWith(f.service);
    c.handle({ type: 'account-subscribe', id: 1 });
    c.handle({ type: 'account-subscribe', id: 2 });
    const other: AccountView = { ...VIEW, account: null, orders: null };
    f.subs[1]!.push(other);
    f.subs[0]!.push(VIEW);
    expect(sent).toEqual([
      { type: 'account-state', id: 2, state: other },
      { type: 'account-state', id: 1, state: VIEW },
    ]);
  });
});
