/**
 * The event ladder's reads in the core: the data channel's `next-events` and `event-history` requests, answered through the REST client
 * (`ladderReads` in core-control.ts, built on `createLadderReads`). The live module, the REST client and the catalog are stand-ins; the
 * data channel and the ladder's reads are the real ones. Synthetic data only.
 */
import type { CoreToMain, CoreToUi } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCore, type ControlPort, type CoreDeps, type DataPort } from './core-control';
import { fakeHub } from './events/fixtures';
import { NEXT_EVENTS_READ_LIMIT, type LadderCandleBar } from './events/ladder-reads';
import { syntheticEvent, syntheticMarket } from './kalshi/fixtures';
import { parseEventWithMarkets } from './kalshi/parse';
import { Priority } from './kalshi/rate-limiter';
import type { EventWithMarkets } from './kalshi/types';
import type { LiveWiring } from './live-wiring';
import { useTempDir } from './test-support/temp-dir';
import { settle, until } from './test-support/wait';

const tmp = useTempDir('improvedbroccoli-core-ladder-');

const SERIES = 'KXSYNHIGH';
const T0 = 1_800_000_000; // a Unix second on the hour

class FakeControl implements ControlPort {
  posted: CoreToMain[] = [];
  private handler: ((e: { data: unknown; ports: DataPort[] }) => void) | undefined;
  postMessage(message: CoreToMain): void {
    this.posted.push(message);
  }
  on(_event: 'message', listener: (e: { data: unknown; ports: DataPort[] }) => void): void {
    this.handler = listener;
  }
  deliver(data: unknown, ports: DataPort[] = []): void {
    this.handler!({ data, ports });
  }
  count(type: CoreToMain['type']): number {
    return this.posted.filter((m) => m.type === type).length;
  }
}

class FakePort implements DataPort {
  posted: CoreToUi[] = [];
  private message: ((e: { data: unknown }) => void) | undefined;
  postMessage(message: CoreToUi): void {
    this.posted.push(message);
  }
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): void {
    if (event === 'message') this.message = listener as (e: { data: unknown }) => void;
  }
  start(): void {}
  close(): void {}
  send(data: unknown): void {
    this.message!({ data });
  }
  async reply(id: number): Promise<CoreToUi> {
    await until(() => this.posted.some((m) => 'id' in m && m.id === id), `a reply for ${id}`);
    return this.posted.find((m) => 'id' in m && m.id === id)!;
  }
  repliesFor(id: number): CoreToUi[] {
    return this.posted.filter((m) => 'id' in m && m.id === id);
  }
}

const iso = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');

/** One synthetic event with one market per letter, all closing at `closeTs`. */
function event(ticker: string, closeTs: number, letters: string[] = ['A']): EventWithMarkets {
  return parseEventWithMarkets({
    event: syntheticEvent({ event_ticker: ticker, series_ticker: SERIES, title: `Title of ${ticker}`, sub_title: 'On a day' }),
    markets: letters.map((k) =>
      syntheticMarket({ ticker: `${ticker}-${k}`, event_ticker: ticker, yes_sub_title: `Outcome ${k}`, status: 'active', yes_bid_dollars: '0.4000', yes_ask_dollars: '0.4600', close_time: iso(closeTs) }),
    ),
  });
}

interface ListCall {
  seriesTicker: string;
  status: 'unopened' | 'open';
  limit: number;
  minCloseTs?: number;
  priority: Priority | undefined;
}
interface CandleCall {
  seriesTicker: string;
  eventTicker: string;
  q: { periodMinutes: 1 | 60 | 1440; startTs: number; endTs: number };
  priority: Priority | undefined;
}

let control: FakeControl;
let logs: string[];
let exit: ReturnType<typeof vi.fn<(code: number) => void>>;
let listCalls: ListCall[];
let candleCalls: CandleCall[];
/** The signal each stand-in read was given, in the order the reads were made. */
let signals: AbortSignal[];
/** While set, each stand-in read waits for `release()` before it answers. */
let hold: boolean;
let held: (() => void)[];
/** While set, the candles read answers as one cut short with 3,000 markets, so that the history read must ask again for its newest slots (a second call to the client). */
let cutShort: boolean;
let nextId: number;

beforeEach(() => {
  control = new FakeControl();
  logs = [];
  exit = vi.fn<(code: number) => void>();
  listCalls = [];
  candleCalls = [];
  signals = [];
  hold = false;
  held = [];
  cutShort = false;
  nextId = 1;
});
// Registered after the temp folder's, so it runs first: the core's files are flushed before the folder goes.
afterEach(async () => {
  release();
  if (control.count('shutdown-complete') > 0) return;
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
});

/** Lets every read held so far answer. */
function release(): void {
  hold = false;
  const waiting = held;
  held = [];
  for (const go of waiting) go();
}
const gate = async (): Promise<void> => {
  if (hold) await new Promise<void>((resolve) => held.push(resolve));
};

/** The bars the history read answers with: market `A` quoted 0.40 / 0.46 at the end of the first hour. */
const BARS: LadderCandleBar[] = [{ endTs: T0 + 3600, yesBidClose: 4000, yesAskClose: 4600 }];

/** The REST client the core is given: only the ladder's two reads (recording what they were asked and at which priority), and what the core's start-up calls. */
function restClient(): unknown {
  return {
    eventsWithMarkets: async (q: { seriesTicker: string; status: 'unopened' | 'open'; limit: number; minCloseTs?: number }, priority?: Priority, signal?: AbortSignal) => {
      listCalls.push({ ...q, priority });
      if (signal) signals.push(signal);
      await gate();
      const events = q.status === 'open' ? [event(`${SERIES}-OPEN`, T0 + 1800)] : [event(`${SERIES}-LATER`, T0 + 7200), event(`${SERIES}-SOON`, T0 + 3600)];
      return { events, skipped: 0 };
    },
    eventCandles: async (seriesTicker: string, eventTicker: string, q: CandleCall['q'], priority?: Priority, signal?: AbortSignal) => {
      candleCalls.push({ seriesTicker, eventTicker, q, priority });
      if (signal) signals.push(signal);
      await gate();
      if (cutShort) return { markets: Array.from({ length: 3000 }, (_, i) => ({ ticker: `${eventTicker}-M${i}`, bars: [] })), adjustedEndTs: q.startTs + 3599 };
      return { markets: [{ ticker: `${eventTicker}-A`, bars: BARS }], adjustedEndTs: null };
    },
    exchangeStatus: () => Promise.reject(new Error('no exchange status in these tests')),
  };
}

/** The live module as a stand-in: the event tests' hub, and nothing else the ladder needs. */
function standInLive(): LiveWiring {
  return {
    hub: fakeHub().hub as never,
    setReadKey: () => undefined,
    resume: () => undefined,
    stopSync: () => undefined,
    stop: async () => undefined,
    storageReady: () => undefined,
    onSettings: () => undefined,
    onRecorded: () => undefined,
    stopRecorder: async () => undefined,
    simulatedRest: async () => undefined,
    privateLive: () => false,
    privateSilentMs: () => undefined,
    recordRest: () => undefined,
    watchBook: () => () => undefined,
    bookForOrders: () => undefined,
    onPrivate: () => () => undefined,
  } as unknown as LiveWiring;
}

function start(over: Partial<CoreDeps> = {}): void {
  startCore({
    control,
    parentPid: 4242,
    exit,
    heartbeat: false,
    log: (line) => logs.push(line),
    pid: 777,
    parentProbe: () => undefined, // the parent is there
    parentWatchMs: 60_000,
    startLive: standInLive,
    // A storage that starts (so the REST client is built, as the core builds it in a real run), the stand-in client, and no real catalog or order client.
    storageWorkerPath: 'storage-worker.cjs',
    startStorage: () => ({ service: { api: {} } as never, stop: async () => undefined }),
    createKalshiRest: () => ({ client: restClient() as never, limiter: {} as never }),
    createPerpsRest: () => ({ client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }), // the perps' list read never answers: no test reads Kalshi
    startCatalog: () => ({ services: () => undefined, marketReads: () => undefined, status: { subscribe: () => () => undefined }, storageReady: () => undefined, stopSync: () => undefined, stop: async () => undefined }) as never,
    createOrderClient: () => {
      throw new Error('no order client in these tests');
    },
    startupRetryDelayMs: () => 60_000,
    ...over,
  });
}

/** A good `init`, then a turn for the simulated run's REST client to be built. */
const init = async (): Promise<void> => {
  control.deliver({ type: 'init', environment: 'production', latched: false, dataDir: tmp.dir, synthetic: true });
  await settle();
};

function attach(): FakePort {
  const port = new FakePort();
  control.deliver({ type: 'attach-data-port' }, [port]);
  return port;
}

const nextEventsRequest = (id: number = nextId++): Record<string, unknown> => ({ type: 'next-events', id, seriesTicker: SERIES, excludeEventTicker: null, afterTs: null, limit: 3 });
const historyRequest = (id: number = nextId++): Record<string, unknown> => ({
  type: 'event-history',
  id,
  seriesTicker: SERIES,
  eventTicker: `${SERIES}-SOON`,
  periodMinutes: 60,
  fromTs: T0,
  toTs: T0 + 7200,
});

describe('the event ladder in the core', () => {
  it('answers next-events with next-events-result after a good init, reading both lists through the REST client at the interactive priority', async () => {
    start();
    await init();
    const port = attach();
    port.send(nextEventsRequest(1));
    const reply = await port.reply(1);
    expect(reply).toMatchObject({ type: 'next-events-result', id: 1, seriesTicker: SERIES, skipped: 0 });
    // The earliest closing first, each listed as the list it came from.
    const events = (reply as Extract<CoreToUi, { type: 'next-events-result' }>).events;
    expect(events.map((e) => [e.eventTicker, e.listed])).toEqual([
      [`${SERIES}-OPEN`, 'open'],
      [`${SERIES}-SOON`, 'unopened'],
      [`${SERIES}-LATER`, 'unopened'],
    ]);
    expect(listCalls.map((c) => c.status).sort()).toEqual(['open', 'unopened']);
    for (const c of listCalls) expect(c).toMatchObject({ seriesTicker: SERIES, limit: NEXT_EVENTS_READ_LIMIT, priority: Priority.Interactive });
    expect(candleCalls).toEqual([]);
    expect(port.posted.filter((m) => m.type === 'error')).toEqual([]);
  });

  it('answers event-history with event-history-result after a good init, reading the candles through the REST client at the interactive priority', async () => {
    start();
    await init();
    const port = attach();
    port.send(historyRequest(1));
    expect(await port.reply(1)).toEqual({
      type: 'event-history-result',
      id: 1,
      eventTicker: `${SERIES}-SOON`,
      periodMinutes: 60,
      markets: [
        {
          ticker: `${SERIES}-SOON-A`,
          // Slot 1 ends at the bar's end (mid 0.43); the quiet slot 2 carries it forward.
          points: [
            { ts: T0 + 3600, mid: 0.43 },
            { ts: T0 + 7200, mid: 0.43 },
          ],
        },
      ],
      incomplete: false,
    });
    expect(candleCalls).toEqual([{ seriesTicker: SERIES, eventTicker: `${SERIES}-SOON`, q: { periodMinutes: 60, startTs: T0 + 1, endTs: T0 + 7200 }, priority: Priority.Interactive }]);
    expect(listCalls).toEqual([]);
  });

  it('answers each request with the channel\'s own error, and does not crash, before the REST client exists, then reads once it does', async () => {
    start();
    // A port that came before `init`: no REST client yet.
    const port = attach();
    port.send(nextEventsRequest(1));
    port.send(historyRequest(2));
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the request failed' });
    expect(await port.reply(2)).toEqual({ type: 'error', id: 2, message: 'the request failed' });
    expect(listCalls).toEqual([]);
    expect(candleCalls).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
    // The failure is logged by its class name only.
    expect(logs).toContain('data-channel request failed: next-events: Error');
    expect(logs).toContain('data-channel request failed: event-history: Error');
    expect(logs.join('\n')).not.toContain('not chosen');
    // The same channel reads once the client has been built.
    await init();
    port.send(nextEventsRequest(3));
    port.send(historyRequest(4));
    expect(await port.reply(3)).toMatchObject({ type: 'next-events-result', id: 3 });
    expect(await port.reply(4)).toMatchObject({ type: 'event-history-result', id: 4 });
    // The core stands, and answers a ping.
    control.deliver({ type: 'ping', id: 9 });
    expect(control.posted.at(-1)).toEqual({ type: 'pong', id: 9 });
  });

  it('a cancel for a next-events request reaches both of its reads through the signal the client is given, the answer that comes after it is dropped, and the channel still answers the next request', async () => {
    start();
    await init();
    const port = attach();
    hold = true;
    port.send(nextEventsRequest(1));
    await until(() => listCalls.length === 2, 'both list reads to start');
    expect(signals.map((s) => s.aborted)).toEqual([false, false]);
    port.send({ type: 'cancel', id: 1 });
    expect(signals.map((s) => s.aborted)).toEqual([true, true]); // the client saw it, so that it can cut its request and stop its retries
    release();
    await settle();
    await settle();
    // Nothing is said for a cancelled request: no result and no error.
    expect(port.repliesFor(1)).toEqual([]);
    // The same channel serves the next one.
    port.send(nextEventsRequest(2));
    expect(await port.reply(2)).toMatchObject({ type: 'next-events-result', id: 2 });
    expect(port.repliesFor(1)).toEqual([]);
  });

  it('a cancel for an event-history request reaches its read: the read does not go on to ask again, and no answer is sent', async () => {
    start();
    await init();
    const port = attach();
    cutShort = true;
    hold = true;
    port.send(historyRequest(1));
    await until(() => candleCalls.length === 1, 'the candles read to start');
    port.send({ type: 'cancel', id: 1 });
    release();
    await settle();
    await settle();
    // The first answer was cut short, so an uncancelled read asks again for its newest slots: the cancelled one stops at the first.
    expect(candleCalls).toHaveLength(1);
    expect(port.repliesFor(1)).toEqual([]);
    // Left alone, the same read does ask again (so the check above shows the signal's effect), and answers.
    port.send(historyRequest(2));
    expect(await port.reply(2)).toMatchObject({ type: 'event-history-result', id: 2 });
    expect(candleCalls).toHaveLength(3);
    expect(port.repliesFor(1)).toEqual([]);
  });

  it('a shutdown that begins while a read is in flight aborts it: its signal fires, it does not go on to ask again, no reply reaches the page, and the shutdown completes', async () => {
    start();
    await init();
    const port = attach();
    cutShort = true;
    hold = true;
    port.send(historyRequest(1));
    await until(() => candleCalls.length === 1, 'the candles read to start');
    expect(signals[0]!.aborted).toBe(false);
    control.deliver({ type: 'shutdown' });
    await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
    expect(signals[0]!.aborted).toBe(true);
    release();
    await settle();
    await settle();
    // The first answer was cut short, so a read left running would ask again for its newest slots.
    expect(candleCalls).toHaveLength(1);
    expect(port.repliesFor(1)).toEqual([]);
  });
});
