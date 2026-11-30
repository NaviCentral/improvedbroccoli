/**
 * Pins the path from the page's ticker box to the recorder: a market a page watches is recorded (the owner's decision, 2026-11-17).
 *
 * The page's `live-subscribe` message goes through the real `DataChannel` into a real `LiveHub`, `LiveFeed` and `Recorder` (with an in-memory
 * store), wired like the three links of `live-wiring.ts` that matter here: the feed's `onWatch` goes to the recorder, the recorder's `onChange`
 * to `hub.onRecording`, and the hub's `isRecording` to the recorder. It is not the whole of that wiring: the feed's other callbacks are called
 * on the recorder directly by the tests. No socket: the feed's session is faked by telling the recorder the feed is live and the trade
 * subscription confirmed, which is what a good session does. The feed's grace is short (20 ms), so the end of a subscription can be seen.
 *
 * Why it exists: a quote-only subscription (no bars, no book), like a watchlist row, does not ask for recording by the hub's own rule
 * (`LiveSpec.record`), so the box once subscribed the market without the recorder ever being told and its RECORDING mark never appeared.
 * The box now says `record: true` and shows the book, so the trade watch and the book watch both reach the recorder. The message here is a literal: the box's `tickerBoxSpec` (packages/ui/src/use-live-market.ts) written out.
 * `packages/ui/src/use-live-market.test.ts` pins that spec to the same fields with `toStrictEqual`; change the fields in both tests together.
 */
import { describe, expect, it } from 'vitest';
import type { CoreToUi } from '@improvedbroccoli/protocol';
import { DataChannel } from './data-channel';
import { LiveFeed } from './live/feed';
import { LiveHub } from './live/hub';
import { Recorder, type RecorderStore } from './live/recorder';
import { until } from './test-support/wait';

const TICKER = 'KXSYNBUSY-TODAY-T50';

function build() {
  const watchCalls: [string, string, boolean][] = [];
  const pushes: CoreToUi[] = [];
  let hub: LiveHub | undefined;
  let recorder: Recorder | undefined;
  const closed: { id: number; ts: number; reason: string }[] = [];
  const store = {
    putTrades: async (rows: unknown[]) => rows.length,
    putBookSnapshots: async () => undefined,
    openSpans: async (spans: unknown[]) => spans.map((_, i) => i + 1),
    touchSpans: async () => undefined,
    closeSpans: async (spans: { id: number; ts: number; reason: string }[]) => { closed.push(...spans); },
    closeDanglingSpans: async () => 0,
    runRetentionStep: async () => { throw new Error('no'); },
    checkpointWal: async () => ({ complete: true }),
    fileStats: async () => ({ bytes: 0, freeBytes: 0 }),
  };
  const feed = new LiveFeed({
    environment: 'production',
    url: () => 'ws://127.0.0.1:1',
    graceMs: 20,
    onWatch: (ticker, kind, on) => {
      watchCalls.push([ticker, kind, on]);
      recorder!.onWatch(ticker, kind, on);
    },
  });
  recorder = new Recorder({
    store: store as unknown as RecorderStore,
    flushMs: 5,
    retentionFirstDelayMs: 3_600_000, // no clean-up within these tests (its store refuses one)
    book: () => undefined,
    bookStatus: () => 'reliable', // the book is in step, so a watched book opens its span (no snapshot: `book` has none)
    onChange: (t) => hub!.onRecording(t),
  });
  hub = new LiveHub({ feed, forming: async () => undefined, isRecording: (t) => recorder!.isRecording(t), pushIntervalMs: 10 });
  const channel = new DataChannel({ send: (m) => pushes.push(m), services: () => undefined, live: hub });
  recorder.start();
  recorder.onFeedState('live'); // a good session
  return {
    channel, hub, recorder, watchCalls, pushes, closed,
    stop: async () => { recorder!.beginShutdown(); channel.close(); hub!.stop(); feed.stop(); await recorder!.stop(); },
  };
}

const recordingPush = (m: CoreToUi): boolean => (m as { recording?: boolean }).recording === true;

describe('the ticker box is recorded: the page message, through the data channel, hub, feed and recorder', () => {
  it('the box\'s message (book: true, no bars, record: true) tells the recorder, for the trades and for the book, and a push with recording: true reaches the page', async () => {
    const { channel, recorder, watchCalls, pushes, stop } = build();
    try {
      channel.handle({ type: 'live-subscribe', id: 1, ticker: TICKER, periodMinutes: 60, book: true, bars: false, record: true });
      expect(watchCalls).toEqual([[TICKER, 'trades', true], [TICKER, 'book', true]]);
      recorder.onTradesConfirmed(TICKER);
      await until(() => pushes.some(recordingPush), 'a push with recording: true');
      expect(recorder.isRecording(TICKER)).toBe(true);
    } finally {
      await stop();
    }
  });

  it('the end of the subscription: after the grace the recorder is told, the market is no longer recorded and its span closes as unwatched', async () => {
    const { channel, recorder, watchCalls, pushes, closed, stop } = build();
    try {
      channel.handle({ type: 'live-subscribe', id: 1, ticker: TICKER, periodMinutes: 60, book: true, bars: false, record: true });
      recorder.onTradesConfirmed(TICKER);
      await until(() => pushes.some(recordingPush), 'a push with recording: true');
      channel.handle({ type: 'live-unsubscribe', id: 1 });
      await until(() => watchCalls.some((c) => c[2] === false), 'the recorder told the watch ended');
      await until(() => watchCalls.length === 4, 'both ends told');
      expect(watchCalls).toEqual([[TICKER, 'trades', true], [TICKER, 'book', true], [TICKER, 'trades', false], [TICKER, 'book', false]]);
      expect(recorder.isRecording(TICKER)).toBe(false);
      await until(() => closed.length >= 2, 'both spans closed in the store');
      expect(closed).toHaveLength(2);
      expect(closed.map((c) => c.reason)).toEqual(['unwatched', 'unwatched']);
    } finally {
      await stop();
    }
  });

  it('two subscriptions of the same market keep it recorded until both have gone', async () => {
    const { channel, recorder, watchCalls, pushes, closed, stop } = build();
    try {
      channel.handle({ type: 'live-subscribe', id: 1, ticker: TICKER, periodMinutes: 60, book: true, bars: false, record: true });
      channel.handle({ type: 'live-subscribe', id: 2, ticker: TICKER, periodMinutes: 60, book: true, bars: false, record: true });
      expect(watchCalls).toEqual([[TICKER, 'trades', true], [TICKER, 'book', true]]); // one watch of each kind, told once
      recorder.onTradesConfirmed(TICKER);
      await until(() => pushes.some(recordingPush), 'a push with recording: true');
      channel.handle({ type: 'live-unsubscribe', id: 1 });
      await new Promise((r) => setTimeout(r, 100)); // several graces: a wrong end would have come by now
      expect(watchCalls).toEqual([[TICKER, 'trades', true], [TICKER, 'book', true]]);
      expect(recorder.isRecording(TICKER)).toBe(true);
      expect(closed).toEqual([]);
      channel.handle({ type: 'live-unsubscribe', id: 2 });
      await until(() => watchCalls.filter((c) => c[2] === false).length === 2, 'the recorder told both watches ended');
      expect(recorder.isRecording(TICKER)).toBe(false);
      await until(() => closed.length >= 2, 'both spans closed in the store');
      expect(closed.map((c) => c.reason)).toEqual(['unwatched', 'unwatched']);
    } finally {
      await stop();
    }
  });

  it('a quote-only subscription without record (a watchlist row) is not recorded: the recorder is never told and no push says recording: true', async () => {
    const { channel, recorder, watchCalls, pushes, stop } = build();
    try {
      channel.handle({ type: 'live-subscribe', id: 1, ticker: TICKER, periodMinutes: 60, book: false, bars: false });
      // the session confirms the trade subscription and a trade arrives (what the simulated feed does)
      recorder.onTradesConfirmed(TICKER);
      recorder.onTrade({ ticker: TICKER, tradeId: 't1', yesPrice: 50, count: 1, takerSide: 'yes', ts: null, tsMs: null });
      await until(() => pushes.some((p) => p.type === 'live'), 'a quote push'); // the page does get its quote pushes
      expect(watchCalls).toEqual([]);
      expect(recorder.isRecording(TICKER)).toBe(false);
      expect(recorder.stats().spansOpened).toBe(0);
      expect(pushes.some(recordingPush)).toBe(false);
    } finally {
      await stop();
    }
  });

  it('a subscription that shows bars is recorded without asking (the hub\s default), so only the quote-only one needs record: true', async () => {
    const { channel, recorder, watchCalls, pushes, stop } = build();
    try {
      channel.handle({ type: 'live-subscribe', id: 1, ticker: TICKER, periodMinutes: 60, book: false, bars: true });
      expect(watchCalls).toEqual([[TICKER, 'trades', true]]);
      recorder.onTradesConfirmed(TICKER);
      await until(() => pushes.some(recordingPush), 'a push with recording: true');
    } finally {
      await stop();
    }
  });
});
