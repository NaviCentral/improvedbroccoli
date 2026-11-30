import { type AccountReadState, type NextEvent, type TrackOutcome, type TrackSnapshot } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { KalshiHttpError } from './kalshi/client';
import type { AccountReads } from './value/account-reads';
import {
  DataChannel,
  MAX_ACTIVE_REQUESTS,
  type DataChannelOptions,
} from './data-channel';
import { sent, dropped, failures, services, setServices, idle, reply, useChannelFixture, withStore } from './data-channel-test-support';

// The data channel's reads that wait on a service: the event ladder, the track record and the account's refresh.

useChannelFixture();

describe('the event ladder requests', () => {
  type Ladder = NonNullable<ConstructorParameters<typeof DataChannel>[0]['ladder']>;
  const NEXT = { type: 'next-events', id: 1, seriesTicker: 'KXSYNHIGH', excludeEventTicker: 'KXSYNHIGH-26NOV12', afterTs: 1_800_000_000, limit: 2 };
  const HISTORY = { type: 'event-history', id: 2, seriesTicker: 'KXSYNHIGH', eventTicker: 'KXSYNHIGH-26NOV12', periodMinutes: 60, fromTs: 3600, toTs: 7200 };
  const SERIES = { type: 'series-events', id: 3, seriesTicker: 'KXSYNHIGH' };
  const nextEvent: NextEvent = { eventTicker: 'KXSYNHIGH-26NOV13', title: 'T', subTitle: null, listed: 'unopened', closeTs: 5, markets: [], skipped: 0 };
  const marketHistory = [{ ticker: 'KXSYNHIGH-26NOV12-A', points: [{ ts: 7200, mid: 0.5 }] }];

  /** A ladder that notes its calls, and holds each answer until the test lets it go. */
  function fakeLadder() {
    const calls: unknown[][] = [];
    const signals: AbortSignal[] = [];
    let release: () => void = () => undefined;
    let fail: Error | undefined;
    let held: Promise<void> | undefined;
    const marks = { skipped: 0, incomplete: false };
    const ladder: Ladder = {
      nextEvents: async (...args) => {
        calls.push(args.slice(0, 4));
        signals.push(args[4]);
        await held;
        if (fail) throw fail;
        return { events: [nextEvent], skipped: marks.skipped };
      },
      seriesEvents: async (_series, signal) => (signals.push(signal), await held, fail ? Promise.reject(fail) : { events: [], truncated: true, skipped: 2 }),
      eventHistory: async (...args) => {
        calls.push(args.slice(0, 5));
        signals.push(args[5]);
        await held;
        if (fail) throw fail;
        return { markets: marketHistory, incomplete: marks.incomplete };
      },
    };
    return {
      ladder,
      calls,
      signals,
      marks,
      hold: () => void (held = new Promise<void>((r) => (release = r))),
      release: () => release(),
      failWith: (e: Error) => void (fail = e),
    };
  }
  const withLadder = (ladder: Ladder | undefined) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, ladder, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });

  it('describes a Kalshi 404 on a ladder read by what it asked for, not as a missing market', async () => {
    const f = fakeLadder();
    f.failWith(new KalshiHttpError(404, '/x', 'not found: secret text'));
    const c = withLadder(f.ladder);
    c.handle(NEXT);
    c.handle(HISTORY);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'Kalshi has no such series or event', code: 'not-found' });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'Kalshi has no such series or event', code: 'not-found' });
    await idle(c);
  });

  it('answers a next-events request with the next events, handing the service its fields', async () => {
    const f = fakeLadder();
    const c = withLadder(f.ladder);
    c.handle(NEXT);
    expect(await reply(1)).toEqual({ type: 'next-events-result', id: 1, seriesTicker: 'KXSYNHIGH', events: [nextEvent], skipped: 0 });
    expect(f.calls).toEqual([['KXSYNHIGH', 'KXSYNHIGH-26NOV12', 1_800_000_000, 2]]);
    await idle(c);
  });

  it('hands the service a null afterTs as null, and passes on how many events it could not read', async () => {
    const f = fakeLadder();
    f.marks.skipped = 3;
    const c = withLadder(f.ladder);
    c.handle({ ...NEXT, afterTs: null });
    expect(await reply(1)).toMatchObject({ type: 'next-events-result', skipped: 3 });
    expect(f.calls).toEqual([['KXSYNHIGH', 'KXSYNHIGH-26NOV12', null, 2]]);
    await idle(c);
  });

  it('passes on whether the history is incomplete', async () => {
    const f = fakeLadder();
    f.marks.incomplete = true;
    const c = withLadder(f.ladder);
    c.handle(HISTORY);
    expect(await reply(2)).toMatchObject({ type: 'event-history-result', incomplete: true });
    await idle(c);
  });

  it("answers a series search, a series' panel and a series' open events (Kenning's decision 63)", async () => {
    const ref = { seriesTicker: 'KXSYNHIGH', title: 'High' };
    withStore({ seriesRef: async () => ref, seriesOpenEvents: async () => ({ known: true, events: [{ eventTicker: 'KXSYNHIGH-26NOV13', title: 'T' }] }) });
    const c = withLadder(fakeLadder().ladder);
    c.handle({ type: 'search', id: 1, text: ' kxsynhigh', limit: 5 });
    c.handle(SERIES);
    c.handle({ type: 'series-open-events', id: 4, seriesTicker: 'KXSYNHIGH' });
    expect(await reply(1)).toMatchObject({ type: 'search-result', series: ref });
    expect(await reply(3)).toEqual({ type: 'series-events-result', id: 3, series: ref, events: [], truncated: true, skipped: 2 });
    expect(await reply(4)).toEqual({ type: 'series-open-events-result', id: 4, known: true, events: [{ eventTicker: 'KXSYNHIGH-26NOV13', title: 'T' }], filling: false });
    await idle(c);
  });

  it('answers an event-history request with the history, handing the service its fields', async () => {
    const f = fakeLadder();
    const c = withLadder(f.ladder);
    c.handle(HISTORY);
    expect(await reply(2)).toEqual({ type: 'event-history-result', id: 2, eventTicker: 'KXSYNHIGH-26NOV12', periodMinutes: 60, markets: marketHistory, incomplete: false });
    expect(f.calls).toEqual([['KXSYNHIGH', 'KXSYNHIGH-26NOV12', 60, 3600, 7200]]);
    await idle(c);
  });

  it('answers an event-history request with the period it asked for, a minute one as well as an hour one', async () => {
    const f = fakeLadder();
    const c = withLadder(f.ladder);
    c.handle({ ...HISTORY, id: 3, periodMinutes: 1, fromTs: 60, toTs: 120 });
    expect(await reply(3)).toMatchObject({ type: 'event-history-result', id: 3, periodMinutes: 1 });
    expect(f.calls).toEqual([['KXSYNHIGH', 'KXSYNHIGH-26NOV12', 1, 60, 120]]);
    await idle(c);
  });

  it('needs no storage: it answers before the core has its services', async () => {
    setServices(undefined);
    const c = withLadder(fakeLadder().ladder);
    c.handle(NEXT);
    expect(await reply(1)).toMatchObject({ type: 'next-events-result' });
    await idle(c);
  });

  it('counts against the limit of requests in flight, and frees its place when answered', async () => {
    const f = fakeLadder();
    f.hold();
    const c = withLadder(f.ladder);
    for (let id = 1; id <= MAX_ACTIVE_REQUESTS; id++) c.handle({ ...NEXT, id });
    expect(c.inFlight).toBe(MAX_ACTIVE_REQUESTS);
    c.handle({ ...HISTORY, id: 100 });
    expect(sent).toEqual([{ type: 'error', id: 100, message: 'too many requests at once; try again shortly' }]);
    f.release();
    await idle(c);
    c.handle({ ...HISTORY, id: 101 });
    expect(await reply(101)).toMatchObject({ type: 'event-history-result' });
  });

  it('shares its ids with the other requests', async () => {
    const f = fakeLadder();
    f.hold();
    const c = withLadder(f.ladder);
    c.handle(NEXT);
    c.handle({ ...HISTORY, id: 1 });
    expect(dropped).toEqual(['event-history: id 1 is already in use']);
    f.release();
    await idle(c);
  });

  it('stops on cancel: the service is told through its signal, and no reply is sent', async () => {
    const f = fakeLadder();
    f.hold();
    const c = withLadder(f.ladder);
    c.handle(NEXT);
    c.handle(HISTORY);
    c.handle({ type: 'cancel', id: 1 });
    expect(f.signals.map((s) => s.aborted)).toEqual([true, false]);
    f.release();
    await idle(c);
    expect(sent.map((m) => ('id' in m ? m.id : null))).toEqual([2]); // only the history was answered
  });

  it('stops a history on cancel: the service is told through its signal', async () => {
    const f = fakeLadder();
    f.hold();
    const c = withLadder(f.ladder);
    c.handle(NEXT);
    c.handle(HISTORY);
    c.handle({ type: 'cancel', id: 2 });
    expect(f.signals.map((s) => s.aborted)).toEqual([false, true]);
    f.release();
    await idle(c);
    expect(sent.map((m) => ('id' in m ? m.id : null))).toEqual([1]);
  });

  it.each([
    ['next-events', 1],
    ['event-history', 2],
  ] as const)('frees the place of a cancelled %s request at once, while its read is still pending', async (_type, id) => {
    const f = fakeLadder();
    f.hold();
    const c = withLadder(f.ladder);
    for (let n = 1; n <= MAX_ACTIVE_REQUESTS; n++) c.handle(n % 2 === 1 ? { ...NEXT, id: n } : { ...HISTORY, id: n });
    expect(c.inFlight).toBe(MAX_ACTIVE_REQUESTS);
    c.handle({ ...HISTORY, id: 100 });
    expect(sent).toEqual([{ type: 'error', id: 100, message: 'too many requests at once; try again shortly' }]);
    sent.length = 0;
    c.handle({ type: 'cancel', id });
    await new Promise((r) => setTimeout(r, 0)); // the request ends in a later turn; the read (still held) has not returned
    expect(c.inFlight).toBe(MAX_ACTIVE_REQUESTS - 1);
    c.handle({ ...HISTORY, id: 101 });
    expect(sent).toEqual([]); // taken, not refused
    expect(c.inFlight).toBe(MAX_ACTIVE_REQUESTS);
    f.release();
    await idle(c);
    // The cancelled one's late answer is dropped; the others are answered.
    expect(sent.some((m) => 'id' in m && m.id === id)).toBe(false);
    expect(failures).toEqual([]);
  });

  it('sends no reply for a read that finished after its cancel, even without throwing', async () => {
    const f = fakeLadder();
    f.hold();
    const c = withLadder(f.ladder);
    c.handle(HISTORY);
    c.handle({ type: 'cancel', id: 2 });
    f.release();
    await idle(c);
    expect(sent).toEqual([]);
    expect(failures).toEqual([]);
  });

  it.each([
    ['next-events', NEXT],
    ['series-events', SERIES],
    ['event-history', HISTORY],
  ] as const)('sends no reply and logs no failure for a %s read that rejects with an AbortError after its cancel', async (_type, request) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const f = fakeLadder();
      f.hold();
      f.failWith(new DOMException('This operation was aborted', 'AbortError'));
      const c = withLadder(f.ladder);
      c.handle(request);
      c.handle({ type: 'cancel', id: request.id });
      f.release();
      await idle(c);
      await new Promise((r) => setTimeout(r, 20));
      expect(sent).toEqual([]);
      expect(failures).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('close() aborts what is in flight and silences the channel', async () => {
    const f = fakeLadder();
    f.hold();
    const c = withLadder(f.ladder);
    c.handle(NEXT);
    c.close();
    expect(f.signals[0]!.aborted).toBe(true);
    f.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([]);
  });

  it('reports a failed read with our own words, never Kalshi\'s text', async () => {
    const f = fakeLadder();
    f.failWith(new KalshiHttpError(500, '/events', 'secret response body'));
    const c = withLadder(f.ladder);
    c.handle(NEXT);
    c.handle(HISTORY);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'Kalshi returned an error (500)' });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'Kalshi returned an error (500)' });
    expect(JSON.stringify(sent)).not.toContain('secret');
    expect(failures.sort()).toEqual(['event-history: KalshiHttpError', 'next-events: KalshiHttpError']);
    await idle(c);
  });

  it('gives a fixed phrase for a failure of any other kind, even one whose message quotes data', async () => {
    const f = fakeLadder();
    f.failWith(new Error('the body said: secret'));
    const c = withLadder(f.ladder);
    c.handle(NEXT);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the request failed' });
    await idle(c);
  });

  it('answers the error other live requests give when the service is missing', async () => {
    const c = withLadder(undefined);
    c.handle(NEXT);
    c.handle(HISTORY);
    c.handle(SERIES);
    expect(sent).toEqual([
      { type: 'error', id: 1, message: 'live data is not available' },
      { type: 'error', id: 2, message: 'live data is not available' },
      { type: 'error', id: 3, message: 'live data is not available' },
    ]);
    await idle(c);
  });

  it('answers a malformed request like any bad request, without calling the service', () => {
    const f = fakeLadder();
    const c = withLadder(f.ladder);
    c.handle({ ...NEXT, limit: 4 });
    c.handle({ ...HISTORY, id: 2, periodMinutes: 5 });
    expect(sent).toEqual([
      { type: 'error', id: 1, message: 'invalid request' },
      { type: 'error', id: 2, message: 'invalid request' },
    ]);
    expect(f.calls).toEqual([]);
  });
});

describe('the track record request', () => {
  type Reader = NonNullable<ConstructorParameters<typeof DataChannel>[0]['trackRecord']>;
  const REQUEST = { type: 'track-record', id: 1, seriesTicker: 'KXSYNHIGH' };
  const snapshot: TrackSnapshot = {
    v: 1,
    eventTicker: 'KXSYNHIGH-26NOV12',
    seriesTicker: 'KXSYNHIGH',
    horizonSec: 3600,
    closeTs: 1_800_000_000,
    takenTs: 1_799_996_400,
    requestedAtMs: 1_799_996_400_000,
    observed: true,
    notObservedReason: null,
    proof: { kind: 'proven' },
    method: 'power',
    markets: [{ ticker: 'KXSYNHIGH-26NOV12-T70', strikeLo: null, strikeHi: 70, yesBid: 4000, yesAsk: 4200, probability: 0.41 }],
    distribution: [{ lo: null, hi: 70, p: 0.41 }, { lo: 70, hi: null, p: 0.59 }],
  };
  const outcome: TrackOutcome = { eventTicker: 'KXSYNHIGH-26NOV12', settledValue: 71, markets: [{ ticker: 'KXSYNHIGH-26NOV12-T70', result: 'no' }] };

  /** A reader that notes its calls, and holds each answer until the test lets it go. */
  function fakeReader() {
    const calls: string[] = [];
    const signals: AbortSignal[] = [];
    let release: () => void = () => undefined;
    let fail: Error | undefined;
    let held: Promise<void> | undefined;
    const marks: { outcomesRead: 'read' | 'partial' | 'failed'; truncated: boolean; skipped: number } = { outcomesRead: 'read', truncated: false, skipped: 0 };
    const reader: Reader = {
      read: async (seriesTicker, signal) => {
        calls.push(seriesTicker);
        signals.push(signal);
        await held;
        if (fail) throw fail;
        return { snapshots: [snapshot], truncated: marks.truncated, outcomes: marks.outcomesRead === 'read' ? [outcome] : [], outcomesRead: marks.outcomesRead, skipped: marks.skipped };
      },
    };
    return {
      reader,
      calls,
      signals,
      marks,
      hold: () => void (held = new Promise<void>((r) => (release = r))),
      release: () => release(),
      failWith: (e: Error) => void (fail = e),
    };
  }
  const withReader = (trackRecord: Reader | undefined) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, trackRecord, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });

  it('describes a Kalshi 404 as a missing series, not a missing market', async () => {
    const f = fakeReader();
    f.failWith(new KalshiHttpError(404, '/x', 'not found: secret text'));
    const c = withReader(f.reader);
    c.handle(REQUEST);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'Kalshi has no such series', code: 'not-found' });
    await idle(c);
  });

  it('answers with the snapshots and the outcomes, handing the reader its series', async () => {
    const f = fakeReader();
    const c = withReader(f.reader);
    c.handle(REQUEST);
    expect(await reply(1)).toEqual({ type: 'track-record-result', id: 1, seriesTicker: 'KXSYNHIGH', snapshots: [snapshot], truncated: false, outcomes: [outcome], outcomesRead: 'read', skipped: 0 });
    expect(f.calls).toEqual(['KXSYNHIGH']);
    await idle(c);
  });

  it("passes on the reader's skipped count", async () => {
    const f = fakeReader();
    f.marks.skipped = 3;
    const c = withReader(f.reader);
    c.handle(REQUEST);
    expect(await reply(1)).toMatchObject({ type: 'track-record-result', id: 1, skipped: 3 });
    await idle(c);
  });

  it('passes on a failed outcomes read and a truncated list, with the snapshots', async () => {
    const f = fakeReader();
    f.marks.outcomesRead = 'failed';
    f.marks.truncated = true;
    const c = withReader(f.reader);
    c.handle(REQUEST);
    expect(await reply(1)).toMatchObject({ type: 'track-record-result', snapshots: [snapshot], truncated: true, outcomes: [], outcomesRead: 'failed' });
    await idle(c);
  });

  it('needs no storage: it answers before the core has its services', async () => {
    setServices(undefined);
    const c = withReader(fakeReader().reader);
    c.handle(REQUEST);
    expect((await reply(1)).type).toBe('track-record-result');
    await idle(c);
  });

  it('counts against the limit of requests in flight, frees its place when answered, and shares its ids', async () => {
    const f = fakeReader();
    f.hold();
    const c = withReader(f.reader);
    for (let id = 1; id <= MAX_ACTIVE_REQUESTS; id++) c.handle({ ...REQUEST, id });
    expect(c.inFlight).toBe(MAX_ACTIVE_REQUESTS);
    c.handle({ ...REQUEST, id: 100 });
    expect(sent).toEqual([{ type: 'error', id: 100, message: 'too many requests at once; try again shortly' }]);
    c.handle({ type: 'followed-load', id: 1 });
    expect(dropped).toEqual(['followed-load: id 1 is already in use']);
    f.release();
    await idle(c);
    c.handle({ ...REQUEST, id: 101 });
    expect((await reply(101)).type).toBe('track-record-result');
  });

  it('stops on cancel: the reader is told through its signal, and no reply is sent', async () => {
    const f = fakeReader();
    f.hold();
    const c = withReader(f.reader);
    c.handle(REQUEST);
    c.handle({ ...REQUEST, id: 2 });
    c.handle({ type: 'cancel', id: 1 });
    expect(f.signals.map((s) => s.aborted)).toEqual([true, false]);
    f.release();
    await idle(c);
    expect(sent.map((m) => ('id' in m ? m.id : null))).toEqual([2]);
    expect(failures).toEqual([]);
  });

  it('close() aborts what is in flight and silences the channel', async () => {
    const f = fakeReader();
    f.hold();
    const c = withReader(f.reader);
    c.handle(REQUEST);
    c.close();
    expect(f.signals[0]!.aborted).toBe(true);
    f.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([]);
  });

  it("reports a failure with our own words, never Kalshi's text or the reader's", async () => {
    const f = fakeReader();
    f.failWith(new KalshiHttpError(500, '/markets', 'secret response body'));
    const c = withReader(f.reader);
    c.handle(REQUEST);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'Kalshi returned an error (500)' });
    f.failWith(new Error('the storage said: secret'));
    c.handle({ ...REQUEST, id: 2 });
    expect(await reply(2)).toEqual({ type: 'error', id: 2, message: 'the request failed' });
    expect(JSON.stringify(sent)).not.toContain('secret');
    expect(failures).toEqual(['track-record: KalshiHttpError', 'track-record: Error']);
    await idle(c);
  });

  it('answers the error other unavailable services give when there is no reader', async () => {
    const c = withReader(undefined);
    c.handle(REQUEST);
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'the track record is not available' }]);
    await idle(c);
  });

  it('answers a malformed request like any bad request, without calling the reader', () => {
    const f = fakeReader();
    const c = withReader(f.reader);
    c.handle({ ...REQUEST, seriesTicker: 'a b' });
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'invalid request' }]);
    expect(f.calls).toEqual([]);
  });
});

describe("the account's refresh on the data channel", () => {
  const REFRESH = { type: 'value-refresh', id: 1, eventTicker: 'KXEV' } as const;
  const READ_OK = { portfolio: 'read', positions: 'read' } as const;
  const aChannel = (account: DataChannelOptions['account']) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => undefined, account, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });

  it('reads again for the event and answers value-refreshed only once the reads have answered', async () => {
    const asked: string[] = [];
    let finish!: (r: { portfolio: AccountReadState; positions: AccountReadState }) => void;
    const c = aChannel(() => ({ refresh: (t) => (asked.push(t), new Promise((resolve) => (finish = resolve))) }));
    c.handle(REFRESH);
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toEqual(['KXEV']);
    expect(sent).toEqual([]); // still reading: no answer yet
    finish(READ_OK);
    expect(await reply(1)).toEqual({ type: 'value-refreshed', id: 1, portfolio: 'read', positions: 'read' });
    await idle(c);
  });

  it('carries how each read ended, each state as the reads gave it', async () => {
    const states: AccountReadState[] = ['reading', 'read', 'failed', 'no-key'];
    let id = 0;
    for (const portfolio of states) {
      for (const positions of states) {
        const c = aChannel(() => ({ refresh: async () => ({ portfolio, positions }) }));
        c.handle({ ...REFRESH, id: ++id });
        expect(await reply(id)).toEqual({ type: 'value-refreshed', id, portfolio, positions });
        await idle(c);
      }
    }
  });

  it('does not wait for the storage services, which are not up here', async () => {
    const c = aChannel(() => ({ refresh: async () => READ_OK }));
    c.handle(REFRESH);
    expect(await reply(1)).toEqual({ type: 'value-refreshed', id: 1, portfolio: 'read', positions: 'read' });
    await idle(c);
    expect(sent).toEqual([{ type: 'value-refreshed', id: 1, portfolio: 'read', positions: 'read' }]); // one answer only: the request does not go on to the services' requests
  });

  it('answers an error when the account reads do not exist yet, and works once they do', async () => {
    let held: Pick<AccountReads, 'refresh'> | undefined;
    const c = aChannel(() => held);
    c.handle(REFRESH);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the account reads are not available yet' });
    await idle(c);
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'the account reads are not available yet' }]); // one answer: no read is tried after it
    held = { refresh: async () => READ_OK };
    c.handle({ ...REFRESH, id: 2 });
    expect(await reply(2)).toEqual({ type: 'value-refreshed', id: 2, portfolio: 'read', positions: 'read' });
    await idle(c);
  });

  it('answers the same error when the channel was given no account reads at all', async () => {
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => undefined, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
    c.handle(REFRESH);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the account reads are not available yet' });
    await idle(c);
    expect(sent).toHaveLength(1);
  });

  it('answers an error, with no detail of ours, if the refresh itself throws', async () => {
    const c = aChannel(() => ({ refresh: () => Promise.reject(new Error('secret detail')) }));
    c.handle(REFRESH);
    expect(await reply(1)).toEqual({ type: 'error', id: 1, message: 'the request failed' });
    await idle(c);
  });

  it('gives no answer to a request the page cancelled', async () => {
    let finish!: (r: { portfolio: AccountReadState; positions: AccountReadState }) => void;
    const c = aChannel(() => ({ refresh: () => new Promise((resolve) => (finish = resolve)) }));
    c.handle(REFRESH);
    c.handle({ type: 'cancel', id: 1 });
    finish(READ_OK);
    await idle(c);
    expect(sent).toEqual([]);
  });

  it('refuses a malformed request without asking the reads', () => {
    const asked: string[] = [];
    const c = aChannel(() => ({ refresh: async (t) => (asked.push(t), READ_OK) }));
    c.handle({ ...REFRESH, eventTicker: '' });
    c.handle({ ...REFRESH, id: 2, eventTicker: 'KX A' });
    expect(sent).toEqual([
      { type: 'error', id: 1, message: 'invalid request' },
      { type: 'error', id: 2, message: 'invalid request' },
    ]);
    expect(asked).toEqual([]);
  });
});
