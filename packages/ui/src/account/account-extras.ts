/**
 * What the Account tab adds to the panel (Kenning's decision 53, item 9; a guarded path with the panel): each market's name in words, and the live
 * bids that value the positions. It holds nothing the owner could mistake for the account's own state.
 *
 * Names come from the core's one-market request with `refresh: false`: answered from the catalog when it has the market fresh, but the
 * core reads the market from Kalshi when its catalog row is missing or stale (candle service, `market`), so a lookup may cost a Kalshi
 * read. At most `MAX_NAMES` are asked for (positions first, then improvedbroccoli's orders, then orders placed elsewhere; the rest show their
 * ticker), three at a time. A name is kept for the life of the window: the event's title shortened (`eventWords`) and the market's own
 * label, "High temp New York City, Nov 25 · 49° to 50°"; a lookup that failed is asked again after `NAME_RETRY_MS`. The bids
 * come from the live feed the ticker box uses, a quote-only subscription per held market while the tab is in view, at most
 * `MAX_LIVE_POSITIONS` (the core allows 100 live subscriptions in all); a position beyond them has no quote, so its value shows "—".
 */
import { useEffect, useRef, useState } from 'react';
import type { AccountView } from '@improvedbroccoli/protocol';
import { applyEvent, NO_LIVE, type LiveMarketState } from '../live-market-state';
import type { LiveClient } from '../request-client';
import { eventWords } from '../shell/toolbar-model';
import type { MarketInfoClient } from '../watch-market';
import type { BidQuote } from './position-marks';

export const MAX_LIVE_POSITIONS = 40;
export const MAX_NAMES = 60;
export const NAME_RETRY_MS = 60_000;
const NAME_PARALLEL = 3;
const TICKER_FORM = /^[A-Z0-9][A-Z0-9._-]{0,99}$/;

export type ExtrasClient = LiveClient & MarketInfoClient;

/** What the Account tab gives its panel to look up names and bids. */
export interface ExtrasSource {
  client: ExtrasClient;
  /** The data feed is live now (the page's own marker). */
  feedLive: boolean;
  /** The Account tab is on screen: nothing is asked of the core while it isn't. */
  inView: boolean;
}

/** The market's name in words: the event shortened, then the market's own label; whichever is missing is left out; "" when neither is known. */
export function marketName(info: { eventTitle?: unknown; yesSubTitle?: unknown; title?: unknown }): string {
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const event = eventWords(text(info.eventTitle) || text(info.title));
  const label = text(info.yesSubTitle);
  return [event, label].filter((x) => x !== '').join(' · ');
}

const names = new Map<string, string>();
/** Tickers whose lookup failed, with when (Unix ms): asked again once `NAME_RETRY_MS` has passed. */
const failed = new Map<string, number>();
const inFlight = new Set<string>();

/** The names kept so far (the window's life). */
export const keptNames: ReadonlyMap<string, string> = names;

/** The tickers whose names are wanted: the view's positions, then improvedbroccoli's orders, then orders placed elsewhere; at most `MAX_NAMES`. */
export function nameTickers(view: AccountView | undefined): string[] {
  const out = new Set<string>();
  const add = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      const t = (e as { ticker?: unknown } | null)?.ticker;
      if (typeof t === 'string' && TICKER_FORM.test(t)) out.add(t);
    }
  };
  add(view?.positions);
  add(view?.orders);
  add(view?.elsewhere);
  return [...out].slice(0, MAX_NAMES);
}

/** The held positions' tickers a live quote is wanted for: the first `MAX_LIVE_POSITIONS` distinct ones that are tickers. */
export function liveTickers(view: AccountView | undefined): string[] {
  const out: string[] = [];
  if (!Array.isArray(view?.positions)) return out;
  for (const p of view.positions) {
    if (out.length >= MAX_LIVE_POSITIONS) break;
    if (p && typeof p.ticker === 'string' && TICKER_FORM.test(p.ticker) && p.position !== 0 && !out.includes(p.ticker)) out.push(p.ticker);
  }
  return out;
}

/** The quote that may value a position: data has come on this subscription and the market is open (or its status isn't known). */
export function usableQuote(state: LiveMarketState | undefined): BidQuote | undefined {
  if (state === undefined || !state.received || state.quote === null) return undefined;
  if (state.status !== null && state.status.status !== 'active') return undefined;
  return { yesBid: state.quote.yesBid, yesAsk: state.quote.yesAsk };
}

export interface Extras {
  names: ReadonlyMap<string, string>;
  quotes: ReadonlyMap<string, BidQuote>;
}

const NO_EXTRAS: Extras = { names: new Map(), quotes: new Map() };

/** The quotes to show: none while the feed isn't live, so a value never stands on a quote from before an outage. */
export function shownQuotes(held: ReadonlyMap<string, LiveMarketState>, feedLive: boolean): ReadonlyMap<string, BidQuote> {
  const next = new Map<string, BidQuote>();
  if (!feedLive) return next;
  for (const [t, st] of held) {
    const q = usableQuote(st);
    if (q) next.set(t, q);
  }
  return next;
}

/** Names for the tickers (from what is kept, and asked of the core a few at a time); `onNew` tells when a name arrives. Returns the stop. */
export function loadNames(client: MarketInfoClient, tickers: string[], onNew: () => void, now: () => number = Date.now): () => void {
  let stopped = false;
  const todo = tickers.filter((t) => {
    const failedAt = failed.get(t);
    return !names.has(t) && (failedAt === undefined || now() - failedAt >= NAME_RETRY_MS) && !inFlight.has(t);
  });
  const next = async (): Promise<void> => {
    for (let t = todo.shift(); t !== undefined && !stopped; t = todo.shift()) {
      inFlight.add(t);
      try {
        const reply = await client.request({ type: 'market', ticker: t, refresh: false }, 'market');
        const name = reply.market?.ticker === t ? marketName(reply.market) : '';
        if (name !== '') {
          names.set(t, name);
          failed.delete(t);
        } else failed.set(t, now());
      } catch {
        failed.set(t, now());
      } finally {
        inFlight.delete(t);
      }
      if (!stopped) onNew();
    }
  };
  for (let i = 0; i < NAME_PARALLEL; i++) void next();
  return () => {
    stopped = true;
  };
}

/**
 * The names and bids for the view's markets. With no `source`, or while the tab is out of view, nothing is subscribed or asked: the held
 * quotes are dropped (a quote from before is never shown as current).
 */
export function useAccountExtras(view: AccountView | undefined, source: ExtrasSource | undefined): Extras {
  const [, bump] = useState(0);
  const [quotes, setQuotes] = useState<ReadonlyMap<string, BidQuote>>(NO_EXTRAS.quotes);
  const client = source?.client;
  const inView = source?.inView === true;
  const feedLive = source?.feedLive === true;

  const nameKey = nameTickers(view).join(' ');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!client || !inView || nameKey === '') return;
    const stop = loadNames(client, nameKey.split(' '), () => bump((n) => n + 1));
    // A lookup that failed is asked again after NAME_RETRY_MS: look again once a minute while any has.
    const timer = setInterval(() => {
      if (failed.size > 0) setRetry((n) => n + 1);
    }, NAME_RETRY_MS);
    return () => {
      stop();
      clearInterval(timer);
    };
  }, [client, inView, nameKey, retry]);

  const liveKey = liveTickers(view).join(' ');
  const states = useRef(new Map<string, LiveMarketState>());
  const feedLiveNow = useRef(feedLive);
  feedLiveNow.current = feedLive;
  // When the feed stops being live the held quotes are dropped; the next push after it returns starts them again.
  useEffect(() => {
    if (feedLive) return;
    for (const t of states.current.keys()) states.current.set(t, NO_LIVE);
    setQuotes(NO_EXTRAS.quotes);
  }, [feedLive]);
  useEffect(() => {
    const held = states.current;
    held.clear();
    setQuotes(NO_EXTRAS.quotes);
    if (!client || !inView || liveKey === '') return;
    const publish = (): void => setQuotes(shownQuotes(held, feedLiveNow.current));
    const stops = liveKey.split(' ').map((ticker) => {
      held.set(ticker, NO_LIVE);
      return client.live({ ticker, periodMinutes: 60, book: false, bars: false }, (event) => {
        held.set(ticker, applyEvent(held.get(ticker) ?? NO_LIVE, event));
        publish();
      });
    });
    return () => {
      for (const stop of stops) stop();
      held.clear();
    };
  }, [client, inView, liveKey]);

  return { names, quotes: feedLive ? quotes : NO_EXTRAS.quotes };
}

/**
 * Whether the element is on screen: a tab the page hides (`hidden`, no layout) is not. Without an observer (no browser) it counts as in
 * view. The Account tab stays mounted while another tab is shown, so this is what ends its subscriptions.
 */
export function useInView(ref: { current: Element | null }): boolean {
  const [inView, setInView] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const watcher = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last) setInView(last.isIntersecting);
    });
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [ref]);
  return inView;
}
