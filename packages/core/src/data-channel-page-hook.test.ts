import { parseUiMessage, type CoreToUi, type UiToCore } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel, PAGE_SUBSCRIPTION_TYPES, type DataChannelOptions } from './data-channel';

// The hook that tells the core each subscription message of the page, for the raw recording (KaDesk's decision 66 point 1): exactly ten types, a message the channel took in, before it is handled.

/** One valid message of each of the ten recorded types. */
const RECORDED: UiToCore[] = [
  { type: 'live-subscribe', id: 1, ticker: 'KXT-1', periodMinutes: 60, book: true },
  { type: 'live-unsubscribe', id: 1 },
  { type: 'event-subscribe', id: 2, eventTicker: 'KXE-1', record: false },
  { type: 'event-unsubscribe', id: 2 },
  { type: 'payoff-subscribe', id: 3, eventTicker: 'KXE-1', legs: [], presets: [] },
  { type: 'payoff-unsubscribe', id: 3 },
  { type: 'account-subscribe', id: 4 },
  { type: 'account-unsubscribe', id: 4 },
  { type: 'ticket-subscribe', id: 5, ticker: 'KXT-1' },
  { type: 'ticket-unsubscribe', id: 5 },
];

/** Valid messages of types that are not recorded: the status stream, a cancel, requests, the payoff's other messages, and a ticket's place-side requests. */
const NOT_RECORDED: UiToCore[] = [
  { type: 'status-subscribe', id: 10 },
  { type: 'status-unsubscribe', id: 10 },
  { type: 'cancel', id: 11 },
  { type: 'search', id: 12, text: 'KX', limit: 5 },
  { type: 'market', id: 13, ticker: 'KXT-1', refresh: false },
  { type: 'payoff-legs', id: 3, legs: [] },
  { type: 'payoff-presets', id: 3, presets: [] },
  { type: 'ticket-close', id: 14, ticker: 'KXT-1' },
  { type: 'ticket-take', id: 19, intent: { ticker: 'KXT-1', side: 'yes', action: 'buy', price: 4000, count: 100 } },
  { type: 'ticket-put-back', id: 15, ticker: 'KXT-1' },
  { type: 'ticket-preview', id: 16, intent: { ticker: 'KXT-1', side: 'yes', action: 'buy', price: 4000, count: 100 } },
  { type: 'ticket-place', id: 17, intent: { ticker: 'KXT-1', side: 'yes', action: 'buy', price: 4000, count: 100 } },
  { type: 'ticket-cancel', id: 18, orderKey: '123e4567-e89b-42d3-a456-426614174000' },
];

function make(over: Partial<DataChannelOptions> = {}): { c: DataChannel; sent: CoreToUi[]; told: UiToCore[]; failures: string[] } {
  const sent: CoreToUi[] = [];
  const told: UiToCore[] = [];
  const failures: string[] = [];
  const c = new DataChannel({ send: (m) => sent.push(m), services: () => undefined, onPageSubscription: (m) => told.push(m), onFailure: (f) => failures.push(f), ...over });
  return { c, sent, told, failures };
}

describe('the page subscription hook', () => {
  it('names exactly the ten subscription types', () => {
    expect([...PAGE_SUBSCRIPTION_TYPES].sort()).toEqual(RECORDED.map((m) => m.type).sort());
  });

  it('is told each of the ten types, the validated message, in order', () => {
    const { c, told } = make();
    for (const m of RECORDED) c.handle(m);
    expect(told).toEqual(RECORDED);
  });

  it('is told the message the channel took in (what the protocol validated), not the raw object', () => {
    const { c, told } = make();
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KXT-1', periodMinutes: 60, book: false, extra: 'x', record: undefined });
    expect(told).toEqual([{ type: 'live-subscribe', id: 1, ticker: 'KXT-1', periodMinutes: 60, book: false }]);
    expect(JSON.stringify(told[0])).not.toContain('extra');
  });

  it('is not told any other type', () => {
    // each one passes the protocol's check, so only its type keeps it out
    for (const m of NOT_RECORDED) expect(parseUiMessage(m).ok).toBe(true);
    const { c, told } = make();
    for (const m of NOT_RECORDED) c.handle(m);
    expect(told).toEqual([]);
  });

  it('is not told a message the channel refused', () => {
    const { c, told } = make();
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KXT-1', periodMinutes: 60 }); // no `book`
    c.handle({ type: 'event-subscribe', id: 2, eventTicker: 'bad ticker!', record: false });
    c.handle({ type: 'account-subscribe', id: 'x' });
    c.handle({ type: 'no-such-type', id: 3 });
    c.handle('not an object');
    c.handle(null);
    expect(told).toEqual([]);
  });

  it('is not told anything once the channel is closed', () => {
    const { c, told } = make();
    c.close();
    c.handle(RECORDED[0]);
    expect(told).toEqual([]);
  });

  it('is told before the message is handled', () => {
    const order: string[] = [];
    const live = {
      subscribe: () => {
        order.push('handled');
        return () => undefined;
      },
      onFeedState: () => () => undefined,
    };
    const { c } = make({ live: live as never, onPageSubscription: () => order.push('told') });
    c.handle(RECORDED[0]);
    expect(order).toEqual(['told', 'handled']);
  });

  it('is told a subscription that is then refused (an id in use, no service): what the page sent is what is recorded', () => {
    const { c, told, sent } = make();
    c.handle({ type: 'account-subscribe', id: 4 }); // no account view: answered with an error
    expect(sent.some((m) => m.type === 'error')).toBe(true);
    expect(told).toEqual([{ type: 'account-subscribe', id: 4 }]);
  });

  it('is not needed: a channel with no hook handles every message as before', () => {
    const sent: CoreToUi[] = [];
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => undefined });
    expect(() => c.handle(RECORDED[6])).not.toThrow();
    expect(sent).toHaveLength(1);
  });

  it('is a hook whose throw changes nothing: the message is still handled, the page is answered as before, one fixed line is reported', () => {
    const handled: number[] = [];
    const live = {
      subscribe: (id: number) => {
        handled.push(id);
        return () => undefined;
      },
      onFeedState: () => () => undefined,
    };
    const { c, sent, failures } = make({
      live: live as never,
      onPageSubscription: () => {
        throw new Error('SECRET KXT-1 text');
      },
    });
    expect(() => c.handle(RECORDED[0])).not.toThrow();
    expect(handled).toEqual([1]);
    expect(c.dropped).toBe(0);
    expect(sent).toEqual([]);
    expect(failures).toEqual(['page subscription hook failed']);
    // an unsubscribe still ends the subscription
    expect(() => c.handle(RECORDED[1])).not.toThrow();
    expect(failures).toHaveLength(2);
  });

  it('is a hook whose throw and a failure report that throws too change nothing', () => {
    const handled: number[] = [];
    const live = {
      subscribe: (id: number) => {
        handled.push(id);
        return () => undefined;
      },
      onFeedState: () => () => undefined,
    };
    const { c } = make({
      live: live as never,
      onPageSubscription: () => {
        throw new Error('hook');
      },
      onFailure: () => {
        throw new Error('report');
      },
    });
    expect(() => c.handle(RECORDED[0])).not.toThrow();
    expect(handled).toEqual([1]);
  });
});
