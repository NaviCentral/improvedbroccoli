import type { Bar, CoreToUi } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, vi } from 'vitest';
import { LiveHub, type MarketSchedule } from './hub';
import type { ServerMessage } from './messages';

export const NOW = Date.UTC(2026, 10, 7, 12, 34, 30);
export const OPEN = Math.floor(NOW / 1000 / 60) * 60; // the 1-minute bar that is forming

/** The fake clock every hub test runs on, set to NOW: call it once at the top of a test file. */
export function useFakeClock() {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

export type Live = Extract<CoreToUi, { type: 'live' }>;

export function harness(over: {
  forming?: (t: string, p: number, at: number) => Promise<Bar | null | undefined>;
  isRecording?: (t: string) => boolean;
  onFinished?: (t: string, p: number, bar: Bar) => void;
  scheduleOf?: (t: string, o: { refresh?: boolean }) => Promise<MarketSchedule | undefined>;
  now?: () => number;
} = {}) {
  const watched: { ticker: string; book: boolean; record: boolean | undefined; released: boolean }[] = [];
  /** The feed's event watches the hub made. */
  const events: { eventTicker: string; released: boolean }[] = [];
  /** The `max` each call to the feed's `bookOf` was made with. */
  const bookMaxes: number[] = [];
  let book: ReturnType<ConstructorParameters<typeof LiveHub>[0]['feed']['bookOf']> = undefined;
  const hub = new LiveHub({
    feed: {
      watch: (ticker, opts) => {
        const w = { ticker, book: opts.book, record: opts.record, released: false };
        watched.push(w);
        return () => (w.released = true);
      },
      bookOf: (_ticker, max) => {
        bookMaxes.push(max ?? -1);
        return book;
      },
      watchEvent: (eventTicker) => {
        const e = { eventTicker, released: false };
        events.push(e);
        return () => void (e.released = true);
      },
    },
    forming: over.forming ?? (async () => undefined),
    isRecording: over.isRecording,
    onFinished: over.onFinished,
    scheduleOf: over.scheduleOf,
    now: over.now,
    pushIntervalMs: 250,
    refreshMs: 60_000,
  });
  const pushes: Live[] = [];
  const subscribe = (id = 1, spec: { ticker?: string; periodMinutes?: Parameters<ConstructorParameters<typeof LiveHub>[0]['forming']>[1]; book?: boolean; bars?: boolean; bookLevels?: number; record?: boolean } = {}) =>
    hub.subscribe(id, { ticker: 'M1', periodMinutes: 1, book: false, ...spec }, (m) => pushes.push(m as Live));
  return { hub, pushes, watched, events, bookMaxes, subscribe, setBook: (b: typeof book) => (book = b) };
}

export const ticker = (over: Partial<Extract<ServerMessage, { kind: 'ticker' }>> = {}): Extract<ServerMessage, { kind: 'ticker' }> => ({
  kind: 'ticker', sid: 1, ticker: 'M1', last: 4500, yesBid: 4400, yesAsk: 4600, volume: 1000, openInterest: 500, ts: 1, ...over,
});
export const trade = (over: Partial<Extract<ServerMessage, { kind: 'trade' }>> = {}): Extract<ServerMessage, { kind: 'trade' }> => ({
  kind: 'trade', sid: 2, seq: null, ticker: 'M1', tradeId: 't', yesPrice: 4500, count: 100, takerSide: 'yes', ts: OPEN + 5, tsMs: null, ...over,
});
export type Lifecycle = Extract<ServerMessage, { kind: 'lifecycle' }>;
/** A lifecycle message for M1 that says nothing but its event. */
export const lifecycle = (event: string, over: Partial<Lifecycle> = {}): Lifecycle => ({
  kind: 'lifecycle', sid: 3, seq: null, ticker: 'M1', event, isDeactivated: null, result: null, openTs: null, closeTs: null, eventTicker: null, priceLevelStructure: null, priceRanges: null, strikes: null, unreadable: [], ...over,
});

/** The strikes of a market that is a band between two prices. */
export const strikes = { strikeType: 'between', floorStrike: '95000', capStrike: '95249.99', customStrike: null };
