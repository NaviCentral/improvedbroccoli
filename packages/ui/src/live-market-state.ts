/**
 * What the ticker box keeps for its one market, as pure functions: a push changes only the fields it carries, a refusal clears the
 * data and sets a note (the catalog's answer stays), and a lost port clears everything, the catalog's answer included (what an old port said is
 * old; the watch asks the catalog again on the next port). The hook holds this in React state.
 * Prices are $0.0001 units as the protocol gives them; the only work done on them here is turning them into text.
 */
import type { LiveBook, LiveMarketStatus, LiveQuote } from '@improvedbroccoli/protocol';
import { NO_CATALOG, type CatalogOutcome } from './market-reply';
import type { LiveEvent } from './request-client';

export interface LiveMarketState {
  quote: LiveQuote | null;
  status: LiveMarketStatus | null;
  recording: boolean;
  /**
   * The latest order book the core pushed on the current subscription, in YES terms (null: none yet, or the core said it has none).
   * Like the quote it belongs to the current subscription only: a reset or a refusal clears it, so an old port's book is never kept.
   * It is not counted as data for `received` (the quote and status decide that).
   */
  book: LiveBook | null;
  /**
   * A push with real data has come on the current subscription: a price, an update time or a market status. The core's first push for
   * every new subscription is all-null (a quote of nulls, no status), so a push alone proves nothing; for a ticker that does not
   * exist that empty push is all that ever comes. Until real data comes there is nothing to show.
   */
  received: boolean;
  /** The core refused the subscription: a fixed phrase for the owner, empty when it did not. */
  note: string;
  /** No data has come for a while, though some was asked for: the ticker may not exist. */
  silent: boolean;
  /**
   * What the catalog said about the market (its status, or that Kalshi has no such market). It only fills in a status the live pushes do
   * not carry (`effectiveStatus`), and never stands over Kalshi's word: a push that says Kalshi has no status, after it gave one, clears
   * it. A refusal of the subscription leaves it; a lost port clears it with the rest (it is asked for again on the next port).
   */
  catalog: CatalogOutcome;
}

export const NO_LIVE: LiveMarketState = { quote: null, status: null, recording: false, book: null, received: false, note: '', silent: false, catalog: NO_CATALOG };

export type StateEvent = LiveEvent | { kind: 'silent' } | { kind: 'catalog'; outcome: CatalogOutcome };

/** The core's refusal words, in the page's own fixed phrases. */
export function refusalNote(message: string): string {
  if (message === 'too many live subscriptions') return 'Too many live markets are open.';
  if (message === 'live data is not available') return 'Live data is not available.';
  return 'The core refused this ticker.';
}

/** Whether a push carries something real: a non-null price or update time in its quote, or a non-null market status. */
export function pushHasData(m: Extract<LiveEvent, { kind: 'push' }>['message']): boolean {
  const q = m.quote;
  if (q && (q.last !== null || q.yesBid !== null || q.yesAsk !== null || q.ts !== null)) return true;
  return m.marketStatus !== undefined && m.marketStatus !== null;
}

/** An event applied to the state. */
export function applyEvent(prev: LiveMarketState, e: StateEvent): LiveMarketState {
  switch (e.kind) {
    case 'catalog':
      return { ...prev, catalog: e.outcome };
    case 'reset':
      return NO_LIVE;
    case 'refused':
      return { ...NO_LIVE, note: refusalNote(e.message), catalog: prev.catalog };
    case 'silent':
      return prev.received || prev.note !== '' ? prev : { ...prev, silent: true };
    case 'push': {
      const m = e.message;
      const received = prev.received || pushHasData(m);
      return {
        quote: m.quote ?? prev.quote,
        status: m.marketStatus !== undefined ? m.marketStatus : prev.status,
        recording: m.recording !== undefined ? m.recording : prev.recording,
        book: m.book !== undefined ? m.book : prev.book,
        received,
        note: '',
        // An empty first push is not data: the silence stays what it was until real data comes.
        silent: received ? false : prev.silent,
        // A status Kalshi once gave is never replaced by an older catalog one: when its word goes back to none, so does the catalog's.
        catalog: prev.status !== null && m.marketStatus === null ? NO_CATALOG : prev.catalog,
      };
    }
  }
}

/** What is held, and the market it is for. */
export interface Held {
  ticker: string | undefined;
  value: LiveMarketState;
}

/** The state for `ticker`: what is held if it is for that market, nothing otherwise (never an old market's data under a new ticker). */
export function forTicker(held: Held, ticker: string | undefined): LiveMarketState {
  return held.ticker === ticker ? held.value : NO_LIVE;
}

/** An event for the market held changes the held state; one for another market (a late one from before a switch) is ignored. */
export function holdEvent(held: Held, ticker: string, e: StateEvent): Held {
  return held.ticker === ticker ? { ticker, value: applyEvent(held.value, e) } : held;
}

// ---- Display --------------------------------------------------------------------------------------------------------

const NO_PRICE = '—';

/**
 * A price in $0.0001 units as dollars, with at least two decimals ($0.42, $0.425, $0.0001). A whole number from 1 to 9999 is a price;
 * anything else, a $0 bid and a $1 ask (Kalshi's empty-side placeholders, docs/order-entry.md) included, is no price: a dash.
 */
export function priceText(units: number | null | undefined): string {
  if (typeof units !== 'number' || !Number.isInteger(units) || units < 1 || units > 9999) return NO_PRICE;
  // The four decimals, with trailing zeros dropped down to two.
  const digits = String(units).padStart(4, '0');
  const trimmed = digits.endsWith('00') ? digits.slice(0, 2) : digits.endsWith('0') ? digits.slice(0, 3) : digits;
  return `$0.${trimmed}`;
}

/** The message for a ticker that is not a market: after 8 s of silence, or at once when Kalshi says it has no such market. */
const NOT_A_MARKET = "No data came for this ticker. Check it is a market's ticker, not an event's: a market adds a suffix, such as -IND or -T50.";

const STATUS_WORDS: Record<string, string> = {
  active: 'open',
  inactive: 'paused',
  closed: 'closed, awaiting settlement',
  finalized: 'settled',
  initialized: 'not yet open',
  determined: 'determined, awaiting settlement',
};

/** The market status in plain words: a dash with none, "unknown" for a word the page does not know. A decided result is added. */
export function statusText(status: LiveMarketStatus | null): string {
  if (!status) return NO_PRICE;
  const words = STATUS_WORDS[status.status] ?? 'unknown';
  return status.result === 'yes' || status.result === 'no' ? `${words} (result ${status.result})` : words;
}

/** How far along a market's outcome is (as the core's hub reckons it): 0 not settled, 1 determined, 2 finalized or settled. */
const settledStage = (status: string): number => (status === 'determined' ? 1 : status === 'finalized' || status === 'settled' ? 2 : 0);

/**
 * The status the box shows: the live one when a push carried one (Kalshi's own word wins), otherwise the catalog's, otherwise none.
 * The catalog's is shown even before the first live push: it is a real record, though not a live one.
 */
export function effectiveStatus(state: LiveMarketState): LiveMarketStatus | null {
  if (state.status) {
    // A settled market whose live status has no result takes the catalog's result (an outcome never changes, whoever read it).
    const c = state.catalog.kind === 'known' ? state.catalog.status : null;
    if (state.status.result === null && settledStage(state.status.status) > 0 && c && c.result !== null && settledStage(c.status) > 0) {
      return { status: state.status.status, result: c.result };
    }
    return state.status;
  }
  return state.catalog.kind === 'known' ? state.catalog.status : null;
}

/** A quote whose last update is older than this (seconds, as of the page's clock) is shown as old. */
export const OLD_QUOTE_SECONDS = 60;

const two = (n: number): string => String(n).padStart(2, '0');

/** Kalshi's last-update time (`LiveQuote.ts`, Unix seconds) as local "HH:MM:SS", or empty when there is none. */
export function updateTime(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts * 1000);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** Whether the quote's update time is older than `OLD_QUOTE_SECONDS` at `nowMs` (the page's clock, in milliseconds). */
export function quoteIsOld(ts: number | null | undefined, nowMs: number): boolean {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return false;
  return nowMs / 1000 - ts > OLD_QUOTE_SECONDS;
}

export interface LiveView {
  last: string;
  bid: string;
  ask: string;
  status: string;
  /** The "recording" mark: only while the feed is live and the core says this market is recorded. */
  recording: boolean;
  /** Grey the values out: no data has come yet, the feed is not live, or the quote's update time is old. */
  stale: boolean;
  /** When the quote was last updated by Kalshi, as "as of HH:MM:SS" in local time, or empty when no time came. */
  asOf: string;
  /** One short fixed line for the owner, or empty. */
  message: string;
}

/**
 * What the box shows: the state's values as text, marked stale when no data came yet, the feed is not live, or the quote's last
 * update (Kalshi's time, as of `nowMs`, the page's clock) is old. Nothing is shown as current that is not known to be.
 */
export function liveView(state: LiveMarketState, feedLive: boolean, nowMs: number): LiveView {
  const old = state.received && quoteIsOld(state.quote?.ts, nowMs);
  const stale = !state.received || !feedLive || old;
  let message = '';
  if (state.note) message = state.note;
  else if (!state.received && state.catalog.kind === 'unknown') message = NOT_A_MARKET; // Kalshi's own answer: no waiting for the silence
  else if (!state.received && state.silent && feedLive && state.catalog.kind !== 'known') message = NOT_A_MARKET;
  else if (!state.received) message = feedLive ? 'Waiting for the first update.' : 'Waiting for the live feed.';
  else if (!feedLive) message = 'The live feed is not live: these values may be old.';
  else if (old) message = 'No update for over a minute: these values may be old.';
  const time = state.received ? updateTime(state.quote?.ts) : '';
  return {
    last: state.received ? priceText(state.quote?.last) : NO_PRICE,
    bid: state.received ? priceText(state.quote?.yesBid) : NO_PRICE,
    ask: state.received ? priceText(state.quote?.yesAsk) : NO_PRICE,
    status: statusText(effectiveStatus(state)),
    recording: state.received && feedLive && state.recording,
    stale,
    asOf: time ? `as of ${time}` : '',
    message,
  };
}
