/**
 * SYNTHETIC test data and fakes for the event service's tests: a fake `EventHub`, a fake pricing client and one invented
 * bracket event that the pricing core proves. Only tests import this.
 */
import type { CoreToUi, FeedState, LiveBook, LiveMarketStatus, LiveQuote } from '@improvedbroccoli/protocol';
import { KalshiHttpError } from '../kalshi/client';
import { market, series, syntheticEvent, syntheticMarket } from '../kalshi/fixtures';
import { parseEventWithMarkets } from '../kalshi/parse';
import type { Priority } from '../kalshi/rate-limiter';
import type { CountedList, Market } from '../kalshi/types';
import { FRESH_READ_CACHE_MS } from '../live/constants';
import type { EventChange, LiveMarketInfo, LiveTrade } from '../live/hub';
import type { PricingClient, ReadDeps } from '../pricing/reads';
import { parseResolutions } from '../pricing/resolutions';
import type { EventHub } from './event-live';

export const SERIES = 'KXSYNHIGH';
export const EVENT = `${SERIES}-26NOV12`;

type Raw = Record<string, unknown>;

/** E1, a grid example on whole units: proven when everything is read. */
export const E1: [string, Raw][] = [
  ['A', { strike_type: 'less', floor_strike: null, cap_strike: 71, yes_sub_title: '70 or below' }],
  ['B', { strike_type: 'between', floor_strike: 71, cap_strike: 72, yes_sub_title: '71 to 72' }],
  ['C', { strike_type: 'between', floor_strike: 73, cap_strike: 74, yes_sub_title: '73 to 74' }],
  ['D', { strike_type: 'between', floor_strike: 75, cap_strike: 76, yes_sub_title: '75 to 76' }],
  ['E', { strike_type: 'greater', floor_strike: 76, cap_strike: null, yes_sub_title: '77 or above' }],
];

export const tickerOf = (letter: string): string => `${EVENT}-${letter}`;

/** E1 after Kalshi added F, [77, 78], and moved E's floor to 78: still proven. */
export const E1_WITH_F: [string, Raw][] = [
  ...E1.slice(0, 4),
  ['F', { strike_type: 'between', floor_strike: 77, cap_strike: 78, yes_sub_title: '77 to 78' }],
  ['E', { strike_type: 'greater', floor_strike: 78, cap_strike: null, yes_sub_title: '79 or above' }],
];

export const RESOLUTIONS = parseResolutions({ version: 1, entries: [{ series: SERIES, resolution: '1', source: 'invented for a test', checked: '2026-11-11' }] });

const list = <T>(items: T[], skipped = 0): CountedList<T> => Object.assign(items, { skipped });

export function eventRaw(markets: [string, Raw][], event: Raw = {}): Raw {
  return {
    event: { ...syntheticEvent({ event_ticker: EVENT, series_ticker: SERIES, title: 'Synthetic high', sub_title: 'On Nov 12', ...event }) },
    markets: markets.map(([k, m]) => syntheticMarket({ ticker: tickerOf(k), event_ticker: EVENT, settlement_bounds_type: 'default', ...m })),
  };
}

/** Settled markets of `n` past events, each on 72 (on the grid of 1). */
export function settledEvents(n: number): Market[] {
  const out: Market[] = [];
  for (let e = 0; e < n; e++) {
    out.push(market({ ticker: `${SERIES}-P${e}-M`, event_ticker: `${SERIES}-P${e}`, status: 'finalized', result: 'yes', expiration_value: '72' }));
  }
  return out;
}

const failWith = (status: number, what: string): never => {
  throw new KalshiHttpError(status, `/${what}`, 'failed');
};

/**
 * A fake pricing client. The event's market list and event fields are taken when the request is made, so a read held back
 * (`hold`) answers with what it was asked for. `calls` logs each method with its priority and the clock when it was called.
 */
export function fakeClient() {
  const calls: { method: keyof PricingClient; priority: Priority | undefined; at: number }[] = [];
  const state = {
    markets: E1 as [string, Raw][],
    event: {} as Raw,
    fail: new Set<keyof PricingClient>(),
    /** The HTTP status a failing method answers with (503 busy by default; 404 for an event Kalshi doesn't know). */
    failStatus: 503,
    hold: false,
    pastEvents: 12,
  };
  const held: (() => void)[] = [];
  const pages = <T>(name: keyof PricingClient, priority: Priority | undefined, page: () => CountedList<T>): AsyncIterable<CountedList<T>> => ({
    async *[Symbol.asyncIterator]() {
      calls.push({ method: name, priority, at: Date.now() });
      if (state.fail.has(name)) failWith(state.failStatus, name);
      yield page();
    },
  });
  const client: PricingClient = {
    eventWithMarkets: async (_t, priority) => {
      calls.push({ method: 'eventWithMarkets', priority, at: Date.now() });
      const raw = eventRaw(state.markets, state.event);
      const failing = state.fail.has('eventWithMarkets');
      if (state.hold) await new Promise<void>((resolve) => held.push(resolve));
      return failing ? failWith(state.failStatus, 'event') : parseEventWithMarkets(raw);
    },
    series: async (_t, priority) => {
      calls.push({ method: 'series', priority, at: Date.now() });
      return state.fail.has('series') ? failWith(state.failStatus, 'series') : series({ ticker: SERIES, category: 'Climate' });
    },
    seriesFeeChanges: async (_q, priority) => {
      calls.push({ method: 'seriesFeeChanges', priority, at: Date.now() });
      return state.fail.has('seriesFeeChanges') ? failWith(state.failStatus, 'series fee changes') : list([]);
    },
    eventFeeChanges: (_q, priority) => pages('eventFeeChanges', priority, () => list([])),
    markets: (_q, priority) => pages('markets', priority, () => list(settledEvents(state.pastEvents))),
    historicalMarkets: (_q, priority) => pages('historicalMarkets', priority, () => list([])),
  };
  return {
    client,
    calls,
    state,
    /** How many times a method was called. */
    count: (method: keyof PricingClient) => calls.filter((c) => c.method === method).length,
    /** Lets the oldest held event read answer (`first`) or the newest. */
    release: (which: 'first' | 'last' = 'first') => (which === 'first' ? held.shift() : held.pop())?.(),
    held: () => held.length,
  };
}

/** Reads on the fake clock (`vi.useFakeTimers` fakes `Date`); `nowMs` can be replaced to give a request time that isn't a number. */
export function depsOf(client: PricingClient, nowMs: () => number = () => Date.now()): ReadDeps {
  return { client, now: () => Math.floor(Date.now() / 1000), nowMs };
}

type Live = Extract<CoreToUi, { type: 'live' }>;

/** A fake hub: it logs what the service asks, and the test pushes what a real hub would. */
export function fakeHub(initialFeed: FeedState = 'live') {
  const log: string[] = [];
  const subs = new Map<number, { id: number; spec: Parameters<EventHub['subscribe']>[1]; push: (m: CoreToUi) => void }>();
  const eventL = new Map<string, Set<(c: EventChange) => void>>();
  const marketL = new Map<string, Set<(i: LiveMarketInfo) => void>>();
  const tradeL = new Map<string, Set<(t: LiveTrade) => void>>();
  const feedL = new Set<(s: FeedState, d: string) => void>();
  const missedL = new Set<() => void>();
  const lifecycleL = new Set<() => void>();
  /** Subscriptions already released, kept so a test can deliver a late push through one. */
  const released: { id: number; spec: Parameters<EventHub['subscribe']>[1]; push: (m: CoreToUi) => void }[] = [];
  /**
   * Faults a test switches on (the hub's own bugs, as far as the service can tell). `subscribe` and `onTrade` are one-shot: the next
   * call for a ticker in the set throws, and the ticker leaves the set. `release`, `releaseFeedListener`, `onTradesMissed` and
   * `noteFreshRead` stay on, throwing at every call, until the test clears them.
   */
  const faults = {
    noteFreshRead: false,
    subscribe: new Set<string>(),
    onTrade: new Set<string>(),
    /** The release of a market's subscription throws (and the subscription stays held), for as long as the ticker is in the set. */
    release: new Set<string>(),
    /** The release of the feed-state listener throws (after it is gone), as long as it is set. */
    releaseFeedListener: false,
    /** Taking the trades-missed listener throws, as long as it is set: the last of the service's start-up registrations. */
    onTradesMissed: false,
  };
  const infos = new Map<string, LiveMarketInfo>();
  /** When each mark of a market was set (the clock `Date` fakes), so `noteFreshRead` applies the real hub's cutoff to it. */
  const markedAt = new Map<string, Map<string, number>>();
  const noted: { ticker: string; readable: readonly string[]; requestedAtMs: number }[] = [];
  let feed = initialFeed;
  const add = <L>(map: Map<string, Set<L>>, key: string, l: L): (() => void) => {
    const set = map.get(key) ?? new Set<L>();
    map.set(key, set);
    set.add(l);
    return () => void set.delete(l);
  };
  const hub: EventHub = {
    subscribe(id, spec, push) {
      if (faults.subscribe.delete(spec.ticker)) throw new Error('the hub failed to subscribe');
      log.push(`subscribe ${spec.ticker}`);
      subs.set(id, { id, spec, push });
      return () => {
        if (faults.release.has(spec.ticker)) throw new Error('the hub failed to release a subscription');
        if (subs.delete(id)) {
          log.push(`release ${spec.ticker}`);
          released.push({ id, spec, push });
        }
      };
    },
    onEventChange: (t, l) => add(eventL, t, l),
    marketInfo(t) {
      log.push(`marketInfo ${t}`);
      const i = infos.get(t);
      return i && { ...i, strikes: { ...i.strikes }, unreadable: [...i.unreadable] };
    },
    onMarketChange: (t, l) => add(marketL, t, l),
    noteFreshRead(ticker, readable, requestedAtMs) {
      if (faults.noteFreshRead) throw new Error('the hub failed to note a read');
      log.push(`noteFreshRead ${ticker}`);
      noted.push({ ticker, readable, requestedAtMs });
      // As the real hub: a mark set before `requestedAtMs` less Kalshi's cache is cleared when the read gave its field readable; one
      // set at or after the cutoff stays. The listeners are told when one is cleared.
      const prev = infos.get(ticker);
      const marks = markedAt.get(ticker);
      if (!prev || !marks || !Number.isFinite(requestedAtMs)) return;
      const cutoff = requestedAtMs - FRESH_READ_CACHE_MS;
      let changed = false;
      for (const field of readable) {
        const at = marks.get(field);
        if (at === undefined || at >= cutoff) continue;
        marks.delete(field);
        changed = true;
      }
      if (!changed) return;
      const info = { ...prev, unreadable: [...marks.keys()] };
      infos.set(ticker, info);
      for (const l of [...(marketL.get(ticker) ?? [])]) l(info);
    },
    onFeedState(l) {
      feedL.add(l);
      l(feed, '');
      return () => {
        feedL.delete(l);
        if (faults.releaseFeedListener) throw new Error('the hub failed to release a listener');
      };
    },
    onTrade(t, l) {
      if (faults.onTrade.delete(t)) throw new Error('the hub failed to take a trade listener');
      return add(tradeL, t, l);
    },
    onTradesMissed(l) {
      if (faults.onTradesMissed) throw new Error('the hub failed to take a trades-missed listener');
      missedL.add(l);
      return () => void missedL.delete(l);
    },
    onLifecycleMissed(l) {
      lifecycleL.add(l);
      return () => void lifecycleL.delete(l);
    },
  };
  const count = (m: Map<string, Set<unknown>>) => [...m.values()].reduce((n, s) => n + s.size, 0);
  return {
    hub,
    log,
    noted,
    infos,
    subs,
    faults,
    released,
    /** A `live` push for a market, to every subscription of it, as the hub's flush would send it. */
    live(ticker: string, fields: { quote?: LiveQuote; marketStatus?: LiveMarketStatus | null; book?: LiveBook | null }) {
      for (const s of [...subs.values()]) if (s.spec.ticker === ticker) s.push({ type: 'live', id: s.id, ticker, ...fields } satisfies Live);
    },
    trade(ticker: string, t: Partial<LiveTrade> & { count: number; takerSide: LiveTrade['takerSide'] }) {
      const trade: LiveTrade = { ticker, yesPrice: 5000, ts: null, tsMs: null, ...t };
      for (const l of [...(tradeL.get(ticker) ?? [])]) l(trade);
    },
    change(eventTicker: string, c: EventChange) {
      for (const l of [...(eventL.get(eventTicker) ?? [])]) l(c);
    },
    marketChanged(ticker: string, info: LiveMarketInfo) {
      infos.set(ticker, info);
      // As the real hub: every message that carries a field unreadable stamps its mark with a new time; one that left is forgotten.
      const marks = markedAt.get(ticker) ?? new Map<string, number>();
      markedAt.set(ticker, marks);
      for (const field of [...marks.keys()]) if (!info.unreadable.includes(field)) marks.delete(field);
      for (const field of info.unreadable) marks.set(field, Date.now());
      for (const l of [...(marketL.get(ticker) ?? [])]) l(info);
    },
    /** The feed saw a gap in the trade stream. */
    missTrades() {
      for (const l of [...missedL]) l();
    },
    /** The feed saw a gap in the lifecycle channel. */
    missLifecycle() {
      for (const l of [...lifecycleL]) l();
    },
    /** A `live` push through a subscription that was already released (a hub that delivers late). */
    liveLate(ticker: string, fields: { quote?: LiveQuote; marketStatus?: LiveMarketStatus | null; book?: LiveBook | null }) {
      for (const s of released) if (s.spec.ticker === ticker) s.push({ type: 'live', id: s.id, ticker, ...fields } satisfies Live);
    },
    setFeed(state: FeedState) {
      feed = state;
      for (const l of [...feedL]) l(state, '');
    },
    /** What is still held: market subscriptions, and listeners of every kind. */
    active: () => ({ subs: subs.size, listeners: count(eventL) + count(marketL) + count(tradeL) + feedL.size + missedL.size + lifecycleL.size }),
  };
}

/** A created message for a market of the event, with nothing unreadable. */
export function createdChange(ticker: string): EventChange {
  return { kind: 'market-created', ticker, openTs: null, closeTs: null, priceLevelStructure: null, priceRanges: null, strikes: null, unreadable: [] };
}

/** A live book in YES terms; `levels` as [price, qty] pairs. */
export function liveBook(bids: [number, number][], asks: [number, number][], flags: Partial<Pick<LiveBook, 'synced' | 'reliable' | 'unavailable'>> = {}): LiveBook {
  return {
    bids: bids.map(([price, qty]) => ({ price, qty })),
    asks: asks.map(([price, qty]) => ({ price, qty })),
    synced: true,
    reliable: true,
    unavailable: false,
    ...flags,
  };
}

/** Hub info with nothing said but the given unreadable marks. */
export function infoWithMarks(unreadable: string[]): LiveMarketInfo {
  return { openTs: null, closeTs: null, priceLevelStructure: null, priceRanges: null, strikes: { strikeType: null, floorStrike: null, capStrike: null, customStrike: null }, unreadable };
}
