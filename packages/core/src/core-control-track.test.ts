/**
 * The track record in the core (docs/track-record.md, "Wiring it into the core"): the snapshot tracking, started once the storage is all up (writer and reader) and the event
 * service exists, and stopped and flushed at the shutdown ahead of the storage; and the data channel's `track-record`, answered through the reader
 * (`startTracking`, `flushTracking` and `trackRecordReader` in core-control.ts). The live module, the storage, the REST client and the catalog are stand-ins; the event
 * service, the snapshot file, the reader and the data channel are the real ones, and so is the tracking unless a test gives a stand-in. Synthetic data only.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_TRACK_SNAPSHOTS, type CoreToMain, type CoreToUi, type TrackSnapshot } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCore, type ControlPort, type CoreDeps, type DataPort } from './core-control';
import { EVENT, SERIES, fakeClient, fakeHub } from './events/fixtures';
import { Priority } from './kalshi/rate-limiter';
import type { CountedList, Market } from './kalshi/types';
import type { LiveWiring } from './live-wiring';
import { keyText, snapshotKey, toRow, type SnapshotKey, type SnapshotRow } from './track/snapshot-format';
import { startSnapshotTracking, type SnapshotTrackingOptions } from './track/snapshot-wiring';
import { useTempDir } from './test-support/temp-dir';
import { settle, until } from './test-support/wait';

// The event service is wrapped so a test can see where its stop comes in the shutdown (a note into `probe.order`); without that it is the real one.
const probe = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock('./events/event-live', async (importOriginal) => {
  const real = await importOriginal<typeof import('./events/event-live')>();
  class ProbedEventLive extends real.EventLive {
    override stop(): void {
      probe.order.push('events stop');
      super.stop();
    }
  }
  return { ...real, EventLive: ProbedEventLive };
});

const tmp = useTempDir('improvedbroccoli-core-track-');

/** A past event of the synthetic series, closed two hours ago: old enough for its outcome to be asked for. */
const PAST = `${SERIES}-PAST`;
const nowSec = (): number => Math.floor(Date.now() / 1000);

function snapshot(eventTicker: string, closeTs: number, horizonSec = 3600): TrackSnapshot {
  return {
    v: 1,
    eventTicker,
    seriesTicker: SERIES,
    horizonSec,
    closeTs,
    takenTs: closeTs - horizonSec,
    requestedAtMs: (closeTs - horizonSec) * 1000,
    observed: true,
    notObservedReason: null,
    proof: { kind: 'proven' },
    method: 'power',
    markets: [{ ticker: `${eventTicker}-A`, strikeLo: null, strikeHi: 70, yesBid: 4000, yesAsk: 4200, probability: 0.41 }],
    distribution: [
      { lo: null, hi: 70, p: 0.41 },
      { lo: 70, hi: null, p: 0.59 },
    ],
  };
}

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
}

type StorageStart = Parameters<NonNullable<CoreDeps['startStorage']>>[0];

let control: FakeControl;
let logs: string[];
let exit: ReturnType<typeof vi.fn<(code: number) => void>>;
let hub: ReturnType<typeof fakeHub>;
let pricing: ReturnType<typeof fakeClient>;
let storageStarts: StorageStart[];
/** The stand-in store's snapshot rows, and what it was asked. */
let rows: SnapshotRow[];
let seriesReads: [string, number][];
let failSeriesRead: boolean;
/** The REST client's series listings and settled-market reads, each with the priority it was asked at. */
let listCalls: { seriesTicker: string; status: string; priority: Priority | undefined }[];
let marketCalls: { status: string | undefined; priority: Priority | undefined }[];
let tracked: SnapshotTrackingOptions[];

beforeEach(() => {
  control = new FakeControl();
  logs = [];
  exit = vi.fn<(code: number) => void>();
  hub = fakeHub();
  pricing = fakeClient();
  storageStarts = [];
  rows = [];
  seriesReads = [];
  failSeriesRead = false;
  listCalls = [];
  marketCalls = [];
  tracked = [];
  probe.order = [];
});
// Registered after the temp folder's, so it runs first: the core's files are flushed before the folder goes.
afterEach(async () => {
  if (control.count('shutdown-complete') > 0) return;
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
});

const keyOf = (r: SnapshotKey): string => keyText({ eventTicker: r.eventTicker, horizonSec: r.horizonSec, closeTs: r.closeTs, source: r.source });

/** The storage's api as a stand-in: the four snapshot methods the track record uses, over `rows`. */
const api = {
  snapshotKeys: async (): Promise<SnapshotKey[]> => rows.map((r) => ({ eventTicker: r.eventTicker, horizonSec: r.horizonSec, closeTs: r.closeTs, source: r.source })),
  snapshotRows: async (keys: SnapshotKey[]): Promise<SnapshotRow[]> => rows.filter((r) => keys.some((k) => keyOf(k) === keyOf(r))),
  insertSnapshots: async (add: SnapshotRow[]): Promise<number> => {
    const fresh = add.filter((r) => !rows.some((have) => keyOf(have) === keyOf(r)));
    rows.push(...fresh);
    return fresh.length;
  },
  snapshotsForSeries: async (seriesTicker: string, limit: number): Promise<{ rows: SnapshotRow[]; truncated: boolean }> => {
    seriesReads.push([seriesTicker, limit]);
    if (failSeriesRead) throw new Error('storage is unavailable');
    return { rows: [...rows], truncated: false };
  },
};

/** The REST client the core is given: the pricing's reads (the event tests' fake), the series listing, and the settled markets of `PAST`. */
function restClient(): unknown {
  return {
    ...pricing.client,
    eventsWithMarkets: async (q: { seriesTicker: string; status: string }, priority?: Priority) => {
      listCalls.push({ seriesTicker: q.seriesTicker, status: q.status, priority });
      return { events: [], skipped: 0 };
    },
    markets: (q: { status?: string }, priority?: Priority) => ({
      async *[Symbol.asyncIterator]() {
        marketCalls.push({ status: q.status, priority });
        const settled = [{ ticker: `${PAST}-A`, eventTicker: PAST, result: 'yes', expirationValue: '71', closeTs: nowSec() - 7200 } as Market];
        yield Object.assign(settled, { skipped: 0 }) as CountedList<Market>;
      },
    }),
    exchangeStatus: () => Promise.reject(new Error('no exchange status in these tests')),
  };
}

/** The live module as a stand-in: the event tests' hub, and a note into `probe.order` when the hub stops. */
function standInLive(): LiveWiring {
  return {
    hub: hub.hub as never,
    setReadKey: () => undefined,
    resume: () => undefined,
    stopSync: () => void probe.order.push('hub stop'),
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

/** The file the tracking must write: `snapshots.jsonl` in the environment's market-data folder. */
const fileOf = (environment: 'production'): string => path.join(tmp.dir, environment, 'snapshots.jsonl');

/** A storage that starts, and notes its stop with whether the line the stand-in tracking queued (`PAST`) is on disk by then. */
const standInStorage: NonNullable<CoreDeps['startStorage']> = (o) => {
  storageStarts.push(o);
  return {
    service: { api } as never,
    stop: async () => {
      const onDisk = existsSync(fileOf(o.environment)) && readFileSync(fileOf(o.environment), 'utf8').includes(PAST);
      probe.order.push(onDisk ? 'storage stop (line on disk)' : 'storage stop (line not on disk)');
    },
  };
};

/** A stand-in tracking: it keeps what it was given, and notes its stop and its flush (which queues one line on the real file and does not wait for it). */
const standInTracking: NonNullable<CoreDeps['startSnapshotTracking']> = (o) => {
  tracked.push(o);
  return {
    stop: () => void probe.order.push('tracking stop'),
    flush: async () => {
      probe.order.push('tracking flush');
      void o.file.append([snapshot(PAST, nowSec() - 7200)]);
    },
  };
};

/**
 * A stand-in tracking whose stop and flush do what a test says after their note into `probe.order`. Its flush queues the same line on the real file as `standInTracking`'s
 * (unless `queue` is false), before it does anything else, so a test can see whether the line was still waited for.
 */
function trackingWith(parts: { stop?: () => void; flush?: () => Promise<void>; queue?: boolean } = {}): NonNullable<CoreDeps['startSnapshotTracking']> {
  return (o) => {
    tracked.push(o);
    return {
      stop: () => {
        probe.order.push('tracking stop');
        parts.stop?.();
      },
      flush: async () => {
        probe.order.push('tracking flush');
        if (parts.queue !== false) void o.file.append([snapshot(PAST, nowSec() - 7200)]);
        await parts.flush?.();
      },
    };
  };
}

/** The core's timers as a test collects them (`setTimer`): none is run until the test says. */
function collectTimers(): { timers: { fn: () => void; ms: number }[]; setTimer: NonNullable<CoreDeps['setTimer']> } {
  const timers: { fn: () => void; ms: number }[] = [];
  return {
    timers,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
  };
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
    storageWorkerPath: 'storage-worker.cjs',
    startStorage: standInStorage,
    createKalshiRest: () => ({ client: restClient() as never, limiter: {} as never }),
    createPerpsRest: () => ({ client: { get: () => new Promise(() => undefined) } as never, limiter: {} as never }), // the perps' list read never answers: no test reads Kalshi
    createMarginFeed: () => ({ setKey: () => undefined, isLive: () => false, stop: () => undefined }) as never, // no test connects to Kalshi's margin feed
    // Nor the perps side's real parts (step 5e-2): the real margin order client would send to Kalshi's production address with the global `fetch`. These
    // stand-ins do no I/O; core-control-perps.test.ts checks the wiring.
    createMarginOrderClient: () => ({}) as never,
    createPerpsReads: () => ({}) as never,
    createPerpsSide: () => ({
      place: async () => ({ kind: 'refused', reason: 'failed' }),
      close: async () => ({ kind: 'stopped' }),
      onFill: () => undefined,
      onOrderUpdate: () => undefined,
      onGroupUpdate: () => undefined,
      onFeedState: () => undefined,
      onSaved: () => undefined,
      onHeldKnown: () => undefined,
      onKeysChanged: () => undefined,
      stop: () => undefined,
    }),
    startCatalog: () => ({ services: () => undefined, marketReads: () => undefined, status: { subscribe: () => () => undefined }, storageReady: () => undefined, stopSync: () => undefined, stop: async () => undefined }) as never,
    createOrderClient: () => {
      throw new Error('no order client in these tests');
    },
    startupRetryDelayMs: () => 60_000,
    ...over,
  });
}

/** A good `init`, then a turn for the simulated run's REST client to be built. */
const init = async (over: Record<string, unknown> = {}): Promise<void> => {
  control.deliver({ type: 'init', environment: 'production', dataDir: tmp.dir, synthetic: true, ...over });
  await settle();
};
// The storage's writer says ready, and the reader follows it: the order the wiring reports them in.
const writerReady = (): void => storageStarts[0]!.onWriterReady!();
const allUp = (): void => {
  writerReady();
  storageStarts[0]!.onAllUp!();
};

function attach(): FakePort {
  const port = new FakePort();
  control.deliver({ type: 'attach-data-port' }, [port]);
  return port;
}

const shutdown = async (): Promise<void> => {
  control.deliver({ type: 'shutdown' });
  await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
};

describe('the snapshot tracking in the core', () => {
  it('starts once, when the storage is first all up after a good init, with the core\'s parts', async () => {
    start({ startSnapshotTracking: standInTracking });
    await init();
    expect(tracked).toEqual([]); // the storage is not up
    writerReady();
    expect(tracked).toEqual([]); // the writer alone is not enough: the reconcile reads through the reader, which starts after it
    allUp();
    expect(tracked).toHaveLength(1);
    allUp(); // a restarted writer
    expect(tracked).toHaveLength(1);
    const o = tracked[0]!;

    // Kalshi's reads go through the core's REST client at the background priority, whatever the wiring asks.
    await o.client.eventsWithMarkets({ seriesTicker: SERIES, status: 'open', limit: 200 }, Priority.Interactive);
    expect(listCalls).toEqual([{ seriesTicker: SERIES, status: 'open', priority: Priority.Background }]);
    pricing.calls.length = 0;
    await o.client.eventWithMarkets(EVENT, Priority.Interactive);
    await o.client.series(SERIES, Priority.Interactive);
    await o.client.seriesFeeChanges({ seriesTicker: SERIES }, Priority.Interactive);
    for await (const page of o.client.eventFeeChanges({ eventTicker: EVENT }, Priority.Interactive)) void page;
    expect(pricing.calls.map((c) => [c.method, c.priority])).toEqual([
      ['eventWithMarkets', Priority.Background],
      ['series', Priority.Background],
      ['seriesFeeChanges', Priority.Background],
      ['eventFeeChanges', Priority.Background],
    ]);

    // The store's snapshot methods go to the storage's api.
    const row = toRow(snapshot(PAST, nowSec() - 7200));
    expect(await o.store.insertSnapshots([row])).toBe(1);
    expect(await o.store.snapshotKeys()).toEqual([snapshotKey(snapshot(PAST, nowSec() - 7200))]);
    expect(await o.store.snapshotRows([row])).toEqual([row]);

    // The followed series store is the core's own: a follow made through the data channel is what it reads.
    const port = attach();
    port.send({ type: 'followed-set', id: 1, seriesTicker: SERIES, follow: true });
    expect(await port.reply(1)).toMatchObject({ type: 'followed' });
    expect((await o.followedStore.get()).series.map((s) => s.seriesTicker)).toEqual([SERIES]);

    // The live events are the event service's: an event open in a view is one of its open events.
    expect(o.eventLive.openEvents()).toEqual([]);
    port.send({ type: 'event-subscribe', id: 2, eventTicker: EVENT, record: false });
    await until(() => o.eventLive.openEvents().includes(EVENT), 'the event to be open');

    // The event service's resolutions and the core's log.
    expect(o.resolutions().valid).toBe(true);
    // The core's log: a line that names its module goes out as it is, and one of the service's bare phrases gets the module's name.
    o.log?.('snapshots: a fixed phrase');
    o.log?.('snapshot: another fixed phrase');
    o.log?.('start failed');
    expect(logs).toEqual(expect.arrayContaining(['snapshots: a fixed phrase', 'snapshot: another fixed phrase', 'snapshots: start failed']));
    expect(logs).not.toContain('start failed');
    expect(logs).not.toContain('snapshots: snapshots: a fixed phrase');
  });

  it.each([['production', false]] as const)('gives it a file in the %s market-data folder, the store\'s own, never the shared one', async (environment, synthetic) => {
    start({ startSnapshotTracking: standInTracking });
    await init({ environment, synthetic });
    allUp();
    expect(storageStarts[0]).toMatchObject({ dataDir: tmp.dir, environment });
    await tracked[0]!.file.append([snapshot(PAST, nowSec() - 7200)]);
    expect(readFileSync(fileOf(environment), 'utf8')).toContain(PAST);
    expect(existsSync(path.join(tmp.dir, 'snapshots.jsonl'))).toBe(false);
  });

  it('starts right after the event service when the storage was all up before it', async () => {
    start({
      startSnapshotTracking: standInTracking,
      startStorage: (o) => {
        const handle = standInStorage(o);
        o.onWriterReady!(); // the writer reports ready while the storage is still being started, before the event service exists
        o.onAllUp!(); // and the reader after it
        return handle;
      },
    });
    await init();
    expect(tracked).toHaveLength(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it('starts nothing after the event service when only the writer was ready before it; the reader\'s ready then starts it', async () => {
    start({
      startSnapshotTracking: standInTracking,
      startStorage: (o) => {
        const handle = standInStorage(o);
        o.onWriterReady!(); // the writer reports ready while the storage is still being started, before the event service exists; the reader not yet
        return handle;
      },
    });
    await init();
    // The event service now exists and asked for the tracking: the reader isn't up, so the reconcile couldn't read the store yet.
    expect(tracked).toEqual([]);
    storageStarts[0]!.onAllUp!();
    expect(tracked).toHaveLength(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it('a writer that is ready before the reader starts no tracking; the reader\'s ready does', async () => {
    start({ startSnapshotTracking: standInTracking });
    await init();
    writerReady();
    writerReady(); // a restarted writer, the reader still down
    expect(tracked).toEqual([]);
    storageStarts[0]!.onAllUp!();
    expect(tracked).toHaveLength(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it('starts nothing without a storage, for a refused init, or once the shutdown began', async () => {
    start({ startSnapshotTracking: standInTracking, storageWorkerPath: undefined });
    await init();
    expect(storageStarts).toEqual([]);
    expect(tracked).toEqual([]);
    await shutdown();

    control = new FakeControl();
    start({ startSnapshotTracking: standInTracking });
    control.deliver({ type: 'init', environment: 'staging', dataDir: tmp.dir, synthetic: true });
    expect(storageStarts).toEqual([]);
    expect(tracked).toEqual([]);
    await shutdown();

    control = new FakeControl();
    start({ startSnapshotTracking: standInTracking });
    await init();
    control.deliver({ type: 'shutdown' });
    allUp();
    expect(tracked).toEqual([]);
    await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
  });

  it('a build that throws is one fixed line, is not tried again, and leaves the core standing', async () => {
    let builds = 0;
    start({
      startSnapshotTracking: () => {
        builds += 1;
        throw new Error(`${PAST} could not be tracked at C:\\secret`);
      },
    });
    await init();
    allUp();
    allUp();
    expect(builds).toBe(1);
    expect(logs.filter((l) => l === 'snapshots: the tracking could not be started')).toHaveLength(1);
    expect(logs.join('\n')).not.toContain(PAST);
    expect(exit).not.toHaveBeenCalled();
    control.deliver({ type: 'ping', id: 9 });
    expect(control.posted.at(-1)).toEqual({ type: 'pong', id: 9 });
    await shutdown();
  });

  it('stops in the shutdown\'s synchronous step ahead of the event service, then flushes and waits for the file\'s queue before the storage stops', async () => {
    start({ startSnapshotTracking: standInTracking });
    await init();
    allUp();
    await shutdown();
    // The flush queued a line on the file and returned at once: the storage stops only once that line is on disk.
    expect(probe.order).toEqual(['tracking stop', 'events stop', 'hub stop', 'tracking flush', 'storage stop (line on disk)']);
  });

  it('with the real tracking: reconciles the store into the file in the environment\'s market-data folder, logs counts only, and ends at the shutdown', async () => {
    rows = [toRow(snapshot(PAST, nowSec() - 7200))];
    // The real tracking, with its `stop` and `flush` watched: each is noted into `probe.order` and then goes on to the real one.
    start({
      startSnapshotTracking: (o) => {
        const real = startSnapshotTracking(o);
        return {
          stop: () => {
            probe.order.push('tracking stop');
            real.stop();
          },
          flush: async () => {
            probe.order.push('tracking flush');
            await real.flush();
          },
        };
      },
    });
    await init();
    allUp();
    await until(() => logs.includes('snapshots: reconciled, 0 added to the database, 1 added to the file, 0 unreadable'), 'the reconciliation');
    expect(readFileSync(fileOf('production'), 'utf8')).toContain(PAST);
    expect(logs.filter((l) => l.startsWith('snapshot')).join('\n')).not.toContain(SERIES);
    await shutdown();
    expect(probe.order).toEqual(['tracking stop', 'events stop', 'hub stop', 'tracking flush', 'storage stop (line on disk)']);
  });
});

describe('the snapshot tracking in the core: reads before the Kalshi client exists, and a failed init', () => {
  const NO_KALSHI = 'the Kalshi client is not chosen yet';
  /** A simulated run whose Kalshi never arrives, so the run's REST client is never built. */
  const noRestYet = (): Partial<CoreDeps> => ({ startLive: () => ({ ...standInLive(), simulatedRest: () => new Promise(() => undefined) }) as never });

  it('rejects the tracking\'s reads while the REST client does not exist: a read of one answer fails, a read of pages fails on its first page, none is an empty answer', async () => {
    start({ startSnapshotTracking: standInTracking, ...noRestYet() });
    await init();
    allUp();
    const c = tracked[0]!.client;
    await expect(c.eventWithMarkets(EVENT)).rejects.toThrow(NO_KALSHI);
    await expect(c.series(SERIES)).rejects.toThrow(NO_KALSHI);
    await expect(c.seriesFeeChanges({ seriesTicker: SERIES })).rejects.toThrow(NO_KALSHI);
    await expect(c.eventsWithMarkets({ seriesTicker: SERIES, status: 'open', limit: 200 })).rejects.toThrow(NO_KALSHI);
    const first = async (pages: AsyncIterable<unknown>): Promise<void> => {
      for await (const page of pages) void page;
    };
    await expect(first(c.eventFeeChanges({ eventTicker: EVENT }))).rejects.toThrow(NO_KALSHI);
    expect(pricing.calls).toEqual([]);
    expect(marketCalls).toEqual([]);
  });

  it('a failed init stops a tracking that had started, in the backstop ahead of the event service, once', async () => {
    start({
      startSnapshotTracking: trackingWith(),
      startStorage: (o) => {
        const handle = standInStorage(o);
        o.onWriterReady!(); // the writer is ready before the event service exists: the tracking starts right after the event service, inside `init`
        o.onAllUp!(); // and the reader after it
        return handle;
      },
    });
    // A port that came before `init`: its channel is built again inside `init`'s try, after the tracking started, and the hub fails to take its listener there.
    attach();
    hub.hub.onFeedState = () => {
      throw new Error('the hub failed to take a feed listener');
    };
    await init();
    expect(tracked).toHaveLength(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(probe.order.slice(0, 3)).toEqual(['tracking stop', 'events stop', 'hub stop']); // then the backstop's own stop of the storage
    // The shutdown that follows does not stop it again (and the flush still runs, ahead of the storage's stop).
    await shutdown();
    expect(probe.order.filter((e) => e === 'tracking stop')).toHaveLength(1);
    expect(probe.order.at(-1)).toMatch(/^storage stop/);
  });
});

describe('the snapshot tracking at the shutdown: what fails or hangs', () => {
  const BOOM = `${PAST} failed at C:\\secret`;
  const STOP_LINE = 'snapshots: the tracking could not be stopped cleanly';
  const FLUSH_LINE = 'snapshots: the file could not be flushed';
  const NORMAL = ['tracking stop', 'events stop', 'hub stop', 'tracking flush', 'storage stop (line on disk)'];
  const noErrorText = (): void => {
    expect(logs.join('\n')).not.toContain(PAST);
    expect(logs.join('\n')).not.toContain('secret');
  };

  it('a stop that throws is one fixed line, with no error text; the flush, the event service and the storage still go on', async () => {
    start({
      startSnapshotTracking: trackingWith({
        stop: () => {
          throw new Error(BOOM);
        },
      }),
    });
    await init();
    allUp();
    await shutdown();
    expect(logs.filter((l) => l === STOP_LINE)).toHaveLength(1);
    noErrorText();
    expect(probe.order).toEqual(NORMAL);
  });

  it('a flush that rejects is one fixed line, with no error text; the file\'s queue is still waited for, and the event service and the storage still stop', async () => {
    start({ startSnapshotTracking: trackingWith({ flush: () => Promise.reject(new Error(BOOM)) }) });
    await init();
    allUp();
    await shutdown();
    expect(logs.filter((l) => l === FLUSH_LINE)).toHaveLength(1);
    noErrorText();
    // The line the stand-in queued ahead of its rejection is on disk when the storage stops: the wait for the queue did not depend on the flush.
    expect(probe.order).toEqual(NORMAL);
  });

  it('a file whose queue rejects is one fixed line, with no error text, and the storage still stops', async () => {
    start({ startSnapshotTracking: trackingWith({ queue: false }) });
    await init();
    allUp();
    const append = vi.spyOn(tracked[0]!.file, 'append').mockRejectedValue(new Error(BOOM));
    await shutdown();
    expect(append).toHaveBeenCalledWith([]);
    expect(logs.filter((l) => l === FLUSH_LINE)).toHaveLength(1);
    noErrorText();
    expect(probe.order).toEqual(['tracking stop', 'events stop', 'hub stop', 'tracking flush', 'storage stop (line not on disk)']);
  });

  it('a flush that never settles holds the storage\'s stop back for 2 s from the flush\'s start, and no longer', async () => {
    const { timers, setTimer } = collectTimers();
    start({ startSnapshotTracking: trackingWith({ flush: () => new Promise<void>(() => undefined) }), setTimer });
    await init();
    allUp();
    control.deliver({ type: 'shutdown' });
    await until(() => probe.order.includes('tracking flush'), 'the flush to begin');
    expect(timers.map((t) => t.ms)).toEqual([2000]);
    await settle();
    await settle();
    expect(probe.order).toEqual(['tracking stop', 'events stop', 'hub stop', 'tracking flush']); // the storage waits
    expect(control.count('shutdown-complete')).toBe(0);
    timers[0]!.fn();
    await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
    expect(probe.order.at(-1)).toMatch(/^storage stop/);
    noErrorText();
  });

  it('a flush that finishes in time sets the 2 s bound and the storage stops without it being fired; with no tracking built no timer is set', async () => {
    const { timers, setTimer } = collectTimers();
    start({ startSnapshotTracking: standInTracking, setTimer });
    await init();
    allUp();
    await shutdown();
    expect(timers.map((t) => t.ms)).toEqual([2000]);
    expect(probe.order).toEqual(NORMAL);

    control = new FakeControl();
    probe.order = [];
    const second = collectTimers();
    start({ startSnapshotTracking: standInTracking, setTimer: second.setTimer });
    await init(); // the writer never reports ready: no tracking
    await shutdown();
    expect(second.timers).toEqual([]);
    expect(probe.order).toEqual(['events stop', 'hub stop', expect.stringMatching(/^storage stop/)]); // no tracking stop or flush: none was built
  });
});

describe('a quit that waits for the kill switch\'s sweep (the shutdown has begun, its synchronous step has not run)', () => {
  /** The owner's quit, held back by a sweep under way in a real run with a press of the kill switch under way, with every stand-in the order side and the sweep need. */
  function startStoppingRun(setTimer: NonNullable<CoreDeps['setTimer']>): void {
    const never = (): never => {
      throw new Error('not built in this test');
    };
    const none = { start: () => undefined, stop: () => undefined };
    start({
      startSnapshotTracking: standInTracking,
      setTimer,
      createSweep: () =>
        ({ start: () => undefined, nudge: () => undefined, halt: () => undefined, stop: () => undefined, sweeping: () => true, current: () => new Promise<void>(() => undefined) }) as never,
      createOrderClient: () => ({}) as never,
      createPriorityWriter: () => ({ stop: () => undefined, capacity: () => 10 }) as never,
      startLedger: () => ({ begin: () => undefined, record: () => undefined, isReady: () => true, pending: () => 0, stop: async () => undefined }) as never,
      startOrderTracker: () => ({ onPrivate: () => undefined, record: () => undefined, pending: () => 0, holds: () => false, stop: () => undefined }),
      startOrderReconciler: () => ({ ...none, onLacked: () => undefined, onUpdate: () => undefined, recheck: () => undefined, ready: () => false }) as never,
      startFillCatchUp: () => ({ ...none, recheck: () => undefined, stats: () => ({}) }) as never,
      startAccountRecords: () => none,
      startYearEnd: () => none,
      startLedgerBackups: () => none,
      createGroupKeepers: never,
      createGateway: never,
      createFlipGuard: never,
      createOneActionClose: never,
      createTicketService: never,
      createAccountView: never,
    });
  }

  it('builds no tracking and hands out no track-record reader meanwhile, and the quit goes on when the wait ends', async () => {
    const { timers, setTimer } = collectTimers();
    startStoppingRun(setTimer);
    await init({ synthetic: false });
    control.deliver({ type: 'kill', id: 1 }); // a press of the kill switch: the core stops, and its sweep is under way
    const port = attach();
    // Before the quit the reader answers (a real run's REST client exists).
    port.send({ type: 'track-record', id: 1, seriesTicker: SERIES });
    expect(await port.reply(1)).toMatchObject({ type: 'track-record-result', id: 1 });

    control.deliver({ type: 'shutdown', reason: 'user' });
    await settle();
    // `shuttingDown` is set and the synchronous step (which sets `trackingStopped`, stops the event service and closes the channel) waits for the sweep: the quit's timer is set.
    expect(timers.map((t) => t.ms)).toHaveLength(1);
    expect(probe.order).toEqual([]);
    expect(control.count('shutdown-complete')).toBe(0);

    // In this window the guards that tell a shutdown has begun are the only ones in play: `trackingStopped` is not set yet. The tracking's own guard on `shuttingDown` cannot
    // be told apart from `eventsOpen()`, which answers nothing from the shutdown on, so what is shown is that the two together build nothing.
    allUp();
    expect(tracked).toEqual([]);
    // The channel is still open, and the reader is refused: `trackRecordOpen` itself looks at `shuttingDown`.
    port.send({ type: 'track-record', id: 2, seriesTicker: SERIES });
    expect(await port.reply(2)).toEqual({ type: 'error', id: 2, message: 'the track record is not available' });

    timers[0]!.fn();
    await until(() => control.count('shutdown-complete') > 0, 'the shutdown');
    expect(tracked).toEqual([]);
  });
});

describe('the track-record request in the core', () => {
  const request = (port: FakePort, id: number): void => port.send({ type: 'track-record', id, seriesTicker: SERIES });

  it('is refused with the channel\'s words before init, and without a storage', async () => {
    start();
    const port = attach();
    request(port, 1);
    expect(await port.reply(1)).toEqual({ type: 'error', id: 1, message: 'the track record is not available' });
    await shutdown();

    control = new FakeControl();
    start({ storageWorkerPath: undefined });
    await init();
    const second = attach();
    request(second, 2);
    expect(await second.reply(2)).toEqual({ type: 'error', id: 2, message: 'the track record is not available' });
    expect(seriesReads).toEqual([]);
  });

  it('is answered through the reader after a good init: the store\'s snapshots, and the outcomes read through the REST client at the interactive priority', async () => {
    rows = [toRow(snapshot(PAST, nowSec() - 7200))];
    start();
    await init();
    const port = attach();
    request(port, 1);
    expect(await port.reply(1)).toEqual({
      type: 'track-record-result',
      id: 1,
      seriesTicker: SERIES,
      snapshots: [snapshot(PAST, rows[0]!.closeTs)],
      truncated: false,
      outcomes: [{ eventTicker: PAST, settledValue: 71, markets: [{ ticker: `${PAST}-A`, result: 'yes' }] }],
      outcomesRead: 'read',
      skipped: 0,
    });
    expect(seriesReads).toEqual([[SERIES, MAX_TRACK_SNAPSHOTS]]);
    expect(marketCalls).toEqual([{ status: 'settled', priority: Priority.Interactive }]);
  });

  it('asks the historical tier, for the markets the live tier did not return, at the interactive priority too', async () => {
    // `OLD` is not among the settled markets the stand-in REST client lists, so the reader asks the historical tier for its market.
    const OLD = `${SERIES}-OLD`;
    rows = [toRow(snapshot(PAST, nowSec() - 7200)), toRow(snapshot(OLD, nowSec() - 7300))];
    start();
    await init();
    const port = attach();
    request(port, 1);
    expect(await port.reply(1)).toMatchObject({ type: 'track-record-result', id: 1, outcomesRead: 'read' });
    expect(pricing.calls.filter((c) => c.method === 'historicalMarkets').map((c) => c.priority)).toEqual([Priority.Interactive]);
  });

  it('logs a fixed phrase, never the series, for rows it could not read, and answers a failed store read with the storage\'s words', async () => {
    rows = [{ ...toRow(snapshot(PAST, nowSec() - 7200)), payload: '{ not json' }];
    start();
    await init();
    const port = attach();
    request(port, 1);
    expect(await port.reply(1)).toMatchObject({ type: 'track-record-result', id: 1, snapshots: [], skipped: 1 });
    expect(logs).toContain('track record: stored rows that could not be read were left out');
    expect(logs.join('\n')).not.toContain(SERIES);
    failSeriesRead = true;
    request(port, 2);
    expect(await port.reply(2)).toEqual({ type: 'error', id: 2, message: 'storage is not running' });
  });

  it('returns the snapshots with the outcomes `failed` while the REST client does not exist yet', async () => {
    rows = [toRow(snapshot(PAST, nowSec() - 7200))];
    // The simulated Kalshi never arrives, so the simulated run's REST client is never built.
    start({ startLive: () => ({ ...standInLive(), simulatedRest: () => new Promise(() => undefined) }) as never });
    await init();
    const port = attach();
    request(port, 1);
    expect(await port.reply(1)).toMatchObject({ type: 'track-record-result', id: 1, snapshots: [snapshot(PAST, rows[0]!.closeTs)], outcomes: [], outcomesRead: 'failed' });
    expect(marketCalls).toEqual([]);
  });
});
