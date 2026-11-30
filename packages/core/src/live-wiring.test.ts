import { generateKeyPairSync } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_SETTINGS, type AppSettings, type CoreToMain } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KalshiFeedSide } from './kalshi-wiring';
import type { RestLine } from './kalshi/rest-recorder';
import type { SyntheticKalshi } from './kalshi/synthetic';
import {
  FEED_SIDE_NOT_READY,
  LIVE_SIDE_FAILED,
  PRIVATE_FEED_FAILED,
  PRIVATE_KEY_HAND_OVER_FAILED,
  READ_KEY_HAND_OVER_FAILED,
  RETENTION_NOT_ALLOWED,
  startLive,
  type LiveWiring,
  type PrivateEvent,
} from './live-wiring';
import { READ_KEY_PROBLEM_TEXT } from './read-signer';
import type { StorageService } from './storage/service';
import { MarketDataStore, marketDataDir } from './storage/store';
import { asyncApi } from './storage/testing';
import { useTempDir } from './test-support/temp-dir';
import { until } from './test-support/wait';

// The real feed, hub, raw recorder and derived recorder are used, wrapped so that a test sees what the wiring gave them, what they were
// told, and in which order they were stopped. With `spy.on` the wrapped feed and recorders do not connect or write (a key given to the
// feed is only recorded, and the derived recorder only notes what it hears); the end-to-end tests turn it off.
const spy = vi.hoisted(() => ({
  on: true,
  throwFeed: false,
  throwHub: false,
  throwSetKey: false,
  throwResume: false,
  throwWatch: false,
  throwRelease: false,
  /** A fixed book for a ticker, instead of the feed's own. Its best prices are null and it is reliable unless it says otherwise. */
  books: new Map<
    string,
    { bids: { price: number; qty: number }[]; asks: { price: number; qty: number }[]; bestBid?: { price: number; qty: number } | null; bestAsk?: { price: number; qty: number } | null; reliable?: boolean }
  >(),
  /** The feed's `bookOf` throws. */
  throwBookOf: false,
  /** The public feed's `silentMs` throws. */
  throwFeedSilentMs: false,
  order: [] as string[],
  throwRecorder: false,
  throwPrivateRaw: false,
  feeds: [] as { options: Record<string, any>; keys: unknown[]; resumed: number; watched: { ticker: string; opts: unknown }[]; released: string[]; bookCalls: unknown[][]; statusCalls: string[] }[],
  hubs: [] as { options: Record<string, any> }[],
  /** The options the default (real) private feed was built with; a `privateFeed` seam's own are `FakePrivate.options`. */
  realPrivates: [] as { options: Record<string, any> }[],
  raws: [] as { options: Record<string, any>; frames: unknown[]; events: unknown[]; rests: unknown[]; pages: unknown[]; stopGate?: Promise<void> }[],
  /** The raw recorder's `rest` throws (a recorder that fails must never fail a request). */
  throwRest: false,
  throwPage: false,
  recorders: [] as { options: Record<string, any>; calls: [string, unknown[]][]; configured: unknown[]; started: number; recording: Set<string> }[],
  rawStopGate: undefined as Promise<void> | undefined,
  /** Holds the private raw recorder's stop (the public one's is `rawStopGate`). */
  privateRawStopGate: undefined as Promise<void> | undefined,
  recorderStopGate: undefined as Promise<void> | undefined,
}));

vi.mock('./live/feed', async (orig) => {
  const actual = await orig<typeof import('./live/feed')>();
  class SpyFeed extends actual.LiveFeed {
    private readonly rec: (typeof spy.feeds)[number];
    constructor(options: ConstructorParameters<typeof actual.LiveFeed>[0]) {
      super(options);
      if (spy.throwFeed) throw new Error('feed');
      this.rec = { options: options as unknown as Record<string, any>, keys: [], resumed: 0, watched: [], released: [], bookCalls: [], statusCalls: [] };
      spy.feeds.push(this.rec);
    }
    override bookOf(ticker: string, maxLevels?: number): ReturnType<import('./live/feed').LiveFeed['bookOf']> {
      this.rec.bookCalls.push([ticker, maxLevels]);
      if (spy.throwBookOf) throw new Error('bookOf');
      const fixed = spy.books.get(ticker);
      if (fixed !== undefined) {
        return { ...fixed, bestBid: fixed.bestBid ?? null, bestAsk: fixed.bestAsk ?? null, synced: true, reliable: fixed.reliable ?? true, unavailable: false } as unknown as ReturnType<
          import('./live/feed').LiveFeed['bookOf']
        >;
      }
      return super.bookOf(ticker, maxLevels);
    }
    override silentMs(): ReturnType<import('./live/feed').LiveFeed['silentMs']> {
      if (spy.throwFeedSilentMs) throw new Error('feed silentMs');
      return super.silentMs();
    }
    override bookStatus(ticker: string): ReturnType<import('./live/feed').LiveFeed['bookStatus']> {
      this.rec.statusCalls.push(ticker);
      return super.bookStatus(ticker);
    }
    override watch(ticker: string, opts: { book: boolean; record?: boolean }): () => void {
      if (spy.throwWatch) throw new Error('watch ' + ticker);
      this.rec.watched.push({ ticker, opts });
      const release = super.watch(ticker, opts);
      return () => {
        this.rec.released.push(ticker);
        spy.order.push(`feed.release:${ticker}`);
        release();
        if (spy.throwRelease) throw new Error('release ' + ticker);
      };
    }
    override setKey(key: Parameters<import('./live/feed').LiveFeed['setKey']>[0]): void {
      spy.order.push('feed.setKey');
      this.rec.keys.push(key);
      if (spy.throwSetKey && key !== null) throw new Error('boom ' + key.keyId);
      if (!spy.on) super.setKey(key);
    }
    override resume(): void {
      this.rec.resumed += 1;
      if (spy.throwResume) throw new Error('public resume');
      if (!spy.on) super.resume();
    }
    override stop(): void {
      spy.order.push('feed.stop');
      super.stop();
    }
  }
  return { ...actual, LiveFeed: SpyFeed };
});

// The real private feed, only noting its options (the seam-less wiring builds this one).
vi.mock('./live/private-feed', async (orig) => {
  const actual = await orig<typeof import('./live/private-feed')>();
  class SpyPrivateFeed extends actual.PrivateFeed {
    constructor(options: ConstructorParameters<typeof actual.PrivateFeed>[0]) {
      super(options);
      spy.realPrivates.push({ options: options as unknown as Record<string, any> });
    }
  }
  return { ...actual, PrivateFeed: SpyPrivateFeed };
});

vi.mock('./live/hub', async (orig) => {
  const actual = await orig<typeof import('./live/hub')>();
  class SpyHub extends actual.LiveHub {
    constructor(options: ConstructorParameters<typeof actual.LiveHub>[0]) {
      super(options);
      if (spy.throwHub) throw new Error('hub');
      spy.hubs.push({ options: options as unknown as Record<string, any> });
    }
    override stop(): void {
      spy.order.push('hub.stop');
      super.stop();
    }
  }
  return { ...actual, LiveHub: SpyHub };
});

vi.mock('./live/raw-recorder', async (orig) => {
  const actual = await orig<typeof import('./live/raw-recorder')>();
  class SpyRaw extends actual.RawRecorder {
    private readonly rec: { options: Record<string, any>; frames: unknown[]; events: unknown[]; rests: unknown[]; pages: unknown[] };
    constructor(options: ConstructorParameters<typeof actual.RawRecorder>[0]) {
      super(options);
      if (spy.throwPrivateRaw && options.stream === 'private') throw new Error('private raw');
      this.rec = { options: options as unknown as Record<string, any>, frames: [], events: [], rests: [], pages: [] };
      spy.raws.push(this.rec);
    }
    override start(): Promise<void> {
      return spy.on ? Promise.resolve() : super.start();
    }
    override frame(f: Parameters<import('./live/raw-recorder').RawRecorder['frame']>[0]): void {
      this.rec.frames.push(f);
      if (!spy.on) super.frame(f);
    }
    override event(e: Parameters<import('./live/raw-recorder').RawRecorder['event']>[0]): void {
      this.rec.events.push(e);
      if (!spy.on) super.event(e);
    }
    override rest(line: Parameters<import('./live/raw-recorder').RawRecorder['rest']>[0]): void {
      this.rec.rests.push(line);
      if (spy.throwRest) throw new Error('rest');
      if (!spy.on) super.rest(line);
    }
    override page(m: string): void {
      this.rec.pages.push(m);
      if (spy.throwPage) throw new Error('page');
      if (!spy.on) super.page(m);
    }
    override async stop(): Promise<void> {
      const tag = this.rec.options.stream === 'private' ? 'raw.private' : 'raw';
      spy.order.push(`${tag}.stop.begin`);
      if (spy.on) await (tag === 'raw.private' ? spy.privateRawStopGate : spy.rawStopGate);
      else await super.stop();
      spy.order.push(`${tag}.stop.end`);
    }
  }
  return { ...actual, RawRecorder: SpyRaw };
});

vi.mock('./live/recorder', async (orig) => {
  const actual = await orig<typeof import('./live/recorder')>();
  type R = import('./live/recorder').Recorder;
  class SpyRecorder extends actual.Recorder {
    private readonly rec: (typeof spy.recorders)[number];
    constructor(options: ConstructorParameters<typeof actual.Recorder>[0]) {
      super(options);
      this.rec = { options: options as unknown as Record<string, any>, calls: [], configured: [], started: 0, recording: new Set() };
      spy.recorders.push(this.rec);
    }
    /** Notes a call and the order; the real recorder hears it too only in the end-to-end tests. */
    private note(name: string, args: unknown[]): boolean {
      spy.order.push(`recorder.${name}`);
      this.rec.calls.push([name, args]);
      if (spy.throwRecorder) throw new Error('recorder ' + String(args[0]));
      return !spy.on;
    }
    override isRecording(ticker: string): boolean {
      return spy.on ? this.rec.recording.has(ticker) : super.isRecording(ticker);
    }
    override configure(settings: Parameters<R['configure']>[0]): void {
      this.rec.configured.push(settings);
      if (!spy.on) super.configure(settings);
    }
    override start(): void {
      this.rec.started += 1;
      spy.order.push('recorder.start');
      if (!spy.on) super.start();
    }
    override onFeedState(state: Parameters<R['onFeedState']>[0]): void {
      if (this.note('onFeedState', [state])) super.onFeedState(state);
    }
    override onTrade(trade: Parameters<R['onTrade']>[0]): void {
      if (this.note('onTrade', [trade])) super.onTrade(trade);
    }
    override bookChanged(ticker: string): void {
      if (this.note('bookChanged', [ticker])) super.bookChanged(ticker);
    }
    override onWatch(ticker: string, kind: Parameters<R['onWatch']>[1], on: boolean): void {
      if (this.note('onWatch', [ticker, kind, on])) super.onWatch(ticker, kind, on);
    }
    override onTradesConfirmed(ticker: string): void {
      if (this.note('onTradesConfirmed', [ticker])) super.onTradesConfirmed(ticker);
    }
    override onSessionEnd(lastAliveMs?: number): void {
      if (this.note('onSessionEnd', [lastAliveMs])) super.onSessionEnd(lastAliveMs);
    }
    override onRefusedTrades(ticker: string): void {
      if (this.note('onRefusedTrades', [ticker])) super.onRefusedTrades(ticker);
    }
    override onMissedTrades(): void {
      if (this.note('onMissedTrades', [])) super.onMissedTrades();
    }
    override beginShutdown(): void {
      spy.order.push('recorder.beginShutdown');
      this.rec.calls.push(['beginShutdown', []]);
      if (!spy.on) super.beginShutdown();
    }
    override async stop(timeoutMs?: number): Promise<void> {
      spy.order.push('recorder.stop.begin');
      this.rec.calls.push(['stop', []]);
      if (spy.on) await spy.recorderStopGate;
      else await super.stop(timeoutMs);
      spy.order.push('recorder.stop.end');
    }
  }
  return { ...actual, Recorder: SpyRecorder };
});

const tmp = useTempDir('improvedbroccoli-live-wiring-');

function makeKey(keyId: string): { keyId: string; pem: string } {
  const { privateKey } = generateKeyPairSync('ed25519');
  return { keyId, pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}
const ID_A = '0a1b2c3d-1111-4222-8333-444455556666';
const ID_B = '0a1b2c3d-9999-4222-8333-444455556666';
const ID_BAD = '0a1b2c3d-7777-4222-8333-444455556666';

/** What the stand-in private feed was given and told. */
interface FakePrivate {
  options: Record<string, any>;
  keys: unknown[];
  resumed: number;
  stopped: number;
  live: boolean;
  throwSetKey: boolean;
  throwResume: boolean;
  throwStop: boolean;
  throwIsLive: boolean;
  /** What the stand-in's `silentMs()` gives (any value, so a test can give one that is not a finite number). */
  silent: unknown;
  throwSilentMs: boolean;
}

interface Harness {
  wiring: LiveWiring;
  privs: FakePrivate[];
  logs: string[];
  sent: CoreToMain[];
  side: KalshiFeedSide & { registered: { keyId: string }[] };
  resolveSide: () => void;
  rejectSide: () => void;
}

/** A wiring over a fake side that is ready only when the test says so. */
function harness(
  over: {
    environment?: 'production';
    autoReady?: boolean;
    throwingLog?: boolean;
    throwingMain?: boolean;
    now?: () => number;
    /** The time both feeds sign their connection with. */
    signNow?: () => number;
    storeApi?: StorageService['api'];
    synthetic?: boolean;
    /** What the fake side offers as the simulated Kalshi's REST fake. */
    fake?: SyntheticKalshi;
    marketReads?: Parameters<typeof startLive>[0]['marketReads'];
    /** The private feed's seam throws when it is asked to build. */
    throwPrivate?: boolean;
    /** The stand-in private feed reports its state `stopped` as it is stopped, as the real one does. */
    stateOnStop?: boolean;
    /** The sockets' factory, given to `startLive` as its `socketFactory`. */
    socketFactory?: Parameters<typeof startLive>[0]['socketFactory'];
  } = {},
): Harness {
  const privs: FakePrivate[] = [];
  const logs: string[] = [];
  const sent: CoreToMain[] = [];
  const registered: { keyId: string }[] = [];
  const side = {
    registered,
    ...(over.fake === undefined ? {} : { fake: over.fake }),
    feedUrl: () => 'ws://127.0.0.1:1/trade-api/ws/v2',
    registerKey: (keyId: string) => {
      spy.order.push('side.register');
      registered.push({ keyId });
    },
    stop: () => {
      spy.order.push('side.stop');
      return Promise.resolve();
    },
  };
  let resolveSide!: () => void;
  let rejectSide!: () => void;
  const gate = new Promise<KalshiFeedSide>((resolve, reject) => {
    resolveSide = () => resolve(side);
    rejectSide = () => reject(new Error('ws://127.0.0.1:4242 could not start'));
  });
  const wiring = startLive({
    environment: over.environment ?? 'production',
    dataDir: tmp.dir,
    synthetic: over.synthetic ?? true,
    ...(over.storeApi === undefined ? {} : { storeApi: over.storeApi }),
    ...(over.marketReads === undefined ? {} : { marketReads: over.marketReads }),
    log: (line) => {
      logs.push(line);
      if (over.throwingLog) throw new Error('log');
    },
    toMain: (m) => {
      sent.push(m);
      if (over.throwingMain) throw new Error('main');
    },
    feedSide: () => gate,
    privateFeed: (options) => {
      if (over.throwPrivate) throw new Error('private');
      const rec: FakePrivate = {
        options: options as unknown as Record<string, any>,
        keys: [],
        resumed: 0,
        stopped: 0,
        live: false,
        throwSetKey: false,
        throwResume: false,
        throwStop: false,
        throwIsLive: false,
        silent: undefined,
        throwSilentMs: false,
      };
      privs.push(rec);
      return {
        setKey: (key) => {
          spy.order.push('private.setKey');
          rec.keys.push(key);
          if (rec.throwSetKey && key !== null) throw new Error('boom ' + key.keyId);
        },
        isLive: () => {
          if (rec.throwIsLive) throw new Error('isLive');
          return rec.live;
        },
        silentMs: () => {
          if (rec.throwSilentMs) throw new Error('silentMs');
          return rec.silent as number | undefined;
        },
        resume: () => {
          rec.resumed += 1;
          if (rec.throwResume) throw new Error('resume');
        },
        stop: () => {
          spy.order.push('private.stop');
          rec.stopped += 1;
          if (over.stateOnStop) rec.options.onState('stopped', 'stopped');
          if (rec.throwStop) throw new Error('stop');
        },
      };
    },
    ...(over.now === undefined ? {} : { now: over.now }),
    ...(over.signNow === undefined ? {} : { signNow: over.signNow }),
    ...(over.socketFactory === undefined ? {} : { socketFactory: over.socketFactory }),
  });
  if (over.autoReady) resolveSide();
  return { wiring, privs, logs, sent, side, resolveSide, rejectSide };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};
const lastFeed = () => spy.feeds[spy.feeds.length - 1]!;
const lastRaw = () => [...spy.raws].reverse().find((r) => r.options.stream === 'public')!;
const lastPrivRaw = () => [...spy.raws].reverse().find((r) => r.options.stream === 'private')!;
const lastRec = () => spy.recorders[spy.recorders.length - 1]!;
const callNames = () => lastRec().calls.map((c) => c[0]);

const RECORDER_METHODS = ['putTrades', 'putBookSnapshots', 'openSpans', 'touchSpans', 'closeSpans', 'closeDanglingSpans', 'runRetentionStep', 'checkpointWal', 'fileStats'];
/** A stand-in for the storage's `api`: each recorder method notes its call and answers with its own name. */
function fakeStore(): { api: StorageService['api']; calls: [string, unknown[]][]; raw: Record<string, (...a: unknown[]) => unknown> } {
  const calls: [string, unknown[]][] = [];
  const raw: Record<string, (...a: unknown[]) => unknown> = {};
  for (const name of RECORDER_METHODS) {
    raw[name] = (...args: unknown[]) => {
      calls.push([name, args]);
      return Promise.resolve(`${name}-result`);
    };
  }
  return { api: raw as unknown as StorageService['api'], calls, raw };
}
/** Replaces what the hub does for the feed's callbacks by notes in the shared order, so a test sees who heard what, and when. */
function trackHub(wiring: LiveWiring): void {
  const hub = wiring.hub as unknown as Record<string, unknown>;
  for (const name of ['onFeed', 'onData', 'onBook', 'refreshBars', 'onRecording']) {
    hub[name] = () => {
      spy.order.push(`hub.${name}`);
    };
  }
}
const diagnostics = (h: Harness): string[] => h.sent.flatMap((m) => (m.type === 'diagnostic' ? [m.detail] : []));

beforeEach(() => {
  spy.on = true;
  spy.throwFeed = false;
  spy.throwHub = false;
  spy.throwSetKey = false;
  spy.throwResume = false;
  spy.throwWatch = false;
  spy.throwRelease = false;
  spy.books.clear();
  spy.throwBookOf = false;
  spy.throwFeedSilentMs = false;
  spy.throwRecorder = false;
  spy.throwPrivateRaw = false;
  spy.throwRest = false;
  spy.throwPage = false;
  spy.recorders.length = 0;
  spy.recorderStopGate = undefined;
  spy.order.length = 0;
  spy.feeds.length = 0;
  spy.hubs.length = 0;
  spy.realPrivates.length = 0;
  spy.raws.length = 0;
  spy.rawStopGate = undefined;
  spy.privateRawStopGate = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('what the wiring builds', () => {
  it('gives the feed and the raw recorder the run\'s environment, and the recorder the shared folder and the public stream', () => {
    const environment = 'production';
    harness({ environment });
    expect(lastFeed().options.environment).toBe(environment);
    expect(lastRaw().options.environment).toBe(environment);
    expect(lastRaw().options.root).toBe(tmp.dir);
    expect(lastRaw().options.stream).toBe('public');
  });

  it('wires the feed\'s raw hooks to the raw recorder', () => {
    harness();
    const frame = { atMs: 1, connection: 1, direction: 'in' as const, data: '{}', binary: false };
    const event = { kind: 'open' as const, atMs: 2, connection: 1 };
    lastFeed().options.onRaw(frame);
    lastFeed().options.onRawEvent(event);
    expect(lastRaw().frames).toEqual([frame]);
    expect(lastRaw().events).toEqual([event]);
  });

  it('gives the hub a live feed with no candles, no schedules and no recording while the catalog side is not up', async () => {
    const h = harness();
    const opts = spy.hubs[0]!.options;
    expect(opts.feed).toBeDefined();
    await expect(opts.forming('T', 1, 0)).resolves.toBeUndefined();
    expect(opts.isRecording('T')).toBe(false);
    expect(typeof opts.scheduleOf).toBe('function');
    expect(opts.onFinished).toBeUndefined();
    expect(h.wiring.hub).toBeDefined();
  });

  it('gives the feed no address until the side is ready, then the side\'s', async () => {
    const h = harness();
    expect(() => lastFeed().options.url()).toThrow(FEED_SIDE_NOT_READY);
    h.resolveSide();
    await flush();
    expect(lastFeed().options.url()).toBe(h.side.feedUrl());
  });

  it('maps the feed\'s log to main as "feed: ..." and the recorder\'s log to the log as "raw feed: ..."', () => {
    const h = harness();
    lastFeed().options.log('something happened');
    expect(diagnostics(h)).toContain('feed: something happened');
    lastRaw().options.log('a write failed');
    expect(h.logs).toContain('raw feed: a write failed');
  });

  it('passes `now` to the feed, the hub and the raw recorder when given, and passes none when not', () => {
    const now = () => 42;
    harness({ now });
    expect(lastFeed().options.now).toBe(now);
    expect(spy.hubs[0]!.options.now).toBe(now);
    expect(lastRaw().options.now).toBe(now);
    harness();
    expect(lastFeed().options.now).toBeUndefined();
    expect(spy.hubs[1]!.options.now).toBeUndefined();
    expect(lastRaw().options.now).toBeUndefined();
  });

  it('passes `signNow` to the public feed (and to nothing else of the public side) when given, and passes none when not', () => {
    const signNow = () => 4242;
    const now = () => 42;
    harness({ now, signNow });
    expect(lastFeed().options.signNow).toBe(signNow);
    expect(lastFeed().options.now).toBe(now); // `now` is still its own option
    expect(spy.hubs[0]!.options.signNow).toBeUndefined();
    expect(lastRaw().options.signNow).toBeUndefined();
    harness({ now });
    expect(lastFeed().options.signNow).toBeUndefined();
    expect('signNow' in lastFeed().options).toBe(false);
    harness();
    expect('signNow' in lastFeed().options).toBe(false);
  });

  it('leaves the feed\'s grace and the hub\'s linger unset, so both stay at the shared default and are equal', () => {
    harness();
    expect(lastFeed().options.graceMs).toBeUndefined();
    expect(spy.hubs[0]!.options.lingerMs).toBeUndefined();
  });

  it('starts no raw recorder when the feed cannot be built', () => {
    spy.throwFeed = true;
    expect(() => harness()).toThrow();
    expect(spy.raws).toHaveLength(0);
  });

  it('starts no raw recorder when the hub cannot be built', () => {
    spy.throwHub = true;
    expect(() => harness()).toThrow();
    expect(spy.raws).toHaveLength(0);
  });

  it('tells the hub the feed\'s state and main a fixed line, and no key is given at the start', () => {
    const h = harness();
    lastFeed().options.onState('no-key', 'no read key');
    expect(h.wiring.hub.currentFeedState).toEqual({ state: 'no-key', detail: 'no read key' });
    expect(diagnostics(h)).toContain('live feed no-key: no read key');
    expect(lastFeed().keys).toEqual([]);
  });
});

describe('the read key', () => {
  it('is applied only after the side is ready, and its public half is registered first', async () => {
    const h = harness();
    h.wiring.setReadKey(makeKey(ID_A));
    await flush();
    expect(lastFeed().keys).toEqual([]);
    expect(h.side.registered).toEqual([]);
    h.resolveSide();
    await flush();
    expect(h.side.registered).toEqual([{ keyId: ID_A }]);
    expect(lastFeed().keys).toHaveLength(1);
    expect((lastFeed().keys[0] as { keyId: string }).keyId).toBe(ID_A);
    const registered = spy.order.indexOf('side.register');
    expect(registered).toBeGreaterThanOrEqual(0);
    expect(spy.order.indexOf('feed.setKey')).toBeGreaterThan(registered);
  });

  it('applies at once when the side is ready already', async () => {
    const h = harness({ autoReady: true });
    await flush();
    h.wiring.setReadKey(makeKey(ID_A));
    expect(h.side.registered).toEqual([{ keyId: ID_A }]);
    expect((lastFeed().keys[0] as { keyId: string }).keyId).toBe(ID_A);
  });

  it('holds only the latest key that arrived before the side was ready', async () => {
    const h = harness();
    h.wiring.setReadKey(makeKey(ID_A));
    h.wiring.setReadKey(makeKey(ID_B));
    h.resolveSide();
    await flush();
    expect(h.side.registered).toEqual([{ keyId: ID_B }]);
    expect(lastFeed().keys.map((k) => (k as { keyId: string }).keyId)).toEqual([ID_B]);
  });

  it('gives the feed null for null, now and not later', async () => {
    const h = harness();
    h.wiring.setReadKey(makeKey(ID_A));
    h.wiring.setReadKey(null);
    expect(lastFeed().keys).toEqual([null]);
    h.resolveSide();
    await flush();
    expect(lastFeed().keys).toEqual([null]); // the held key was dropped by the null
    expect(diagnostics(h)).toEqual([]);
  });

  it('answers a key that cannot be loaded with a fixed phrase to main, and the feed gets null', async () => {
    const h = harness({ autoReady: true });
    await flush();
    h.wiring.setReadKey({ keyId: ID_BAD, pem: 'not a key' });
    expect(lastFeed().keys).toEqual([null]);
    expect(h.logs).not.toContain(READ_KEY_PROBLEM_TEXT.unusable); // one copy: main prints it
    expect(h.sent).toContainEqual({ type: 'diagnostic', detail: READ_KEY_PROBLEM_TEXT.unusable });
    h.wiring.setReadKey('nonsense');
    expect(h.sent).toContainEqual({ type: 'diagnostic', detail: READ_KEY_PROBLEM_TEXT.malformed });
    for (const line of [...h.logs, ...diagnostics(h)]) {
      expect(line).not.toContain(ID_BAD);
      expect(line).not.toContain('not a key');
    }
  });

  it('never leaves an old key in use after a bad one', async () => {
    const h = harness({ autoReady: true });
    await flush();
    h.wiring.setReadKey(makeKey(ID_A));
    h.wiring.setReadKey({ keyId: ID_B, pem: 'junk' });
    const keys = lastFeed().keys;
    expect((keys[0] as { keyId: string }).keyId).toBe(ID_A);
    expect(keys[keys.length - 1]).toBeNull();
  });

  it('drops a key held for the side when a bad one comes after it', async () => {
    const h = harness();
    h.wiring.setReadKey(makeKey(ID_A));
    h.wiring.setReadKey({ keyId: ID_B, pem: 'junk' });
    h.resolveSide();
    await flush();
    expect(h.side.registered).toEqual([]);
    expect(lastFeed().keys).toEqual([null]);
  });

  it('carries no key ID in any line, even for a good key', async () => {
    const h = harness({ autoReady: true });
    await flush();
    h.wiring.setReadKey(makeKey(ID_A));
    for (const line of [...h.logs, ...diagnostics(h)]) {
      expect(line).not.toContain(ID_A);
      expect(line).not.toContain('PRIVATE KEY');
    }
  });

  it('is ignored after stopSync, and a held key is never applied', async () => {
    const h = harness();
    h.wiring.setReadKey(makeKey(ID_A));
    h.wiring.stopSync();
    h.resolveSide();
    await flush();
    h.wiring.setReadKey(makeKey(ID_B));
    h.wiring.setReadKey(null);
    expect(lastFeed().keys).toEqual([]);
    expect(h.side.registered).toEqual([]);
    await h.wiring.stop();
  });

  it('survives a registration that throws: a fixed phrase, and the feed gets null', async () => {
    const h = harness({ autoReady: true });
    await flush();
    h.side.registerKey = () => {
      throw new Error('boom ' + ID_A);
    };
    h.wiring.setReadKey(makeKey(ID_A));
    expect(lastFeed().keys).toEqual([null]);
    expect(h.sent).toContainEqual({ type: 'diagnostic', detail: READ_KEY_HAND_OVER_FAILED });
    expect(h.logs).not.toContain(READ_KEY_HAND_OVER_FAILED);
    for (const line of [...h.logs, ...diagnostics(h)]) expect(line).not.toContain(ID_A);
  });

  it('survives a feed that refuses the key: the same fixed phrase, and the feed gets null', async () => {
    const h = harness({ autoReady: true });
    await flush();
    spy.throwSetKey = true;
    h.wiring.setReadKey(makeKey(ID_A));
    expect(h.side.registered).toEqual([{ keyId: ID_A }]);
    expect(lastFeed().keys[lastFeed().keys.length - 1]).toBeNull();
    expect(h.sent).toContainEqual({ type: 'diagnostic', detail: READ_KEY_HAND_OVER_FAILED });
    for (const line of [...h.logs, ...diagnostics(h)]) expect(line).not.toContain(ID_A);
  });
});

describe("the catalog side's market reads", () => {
  const SCHEDULE = { eventTicker: 'KXEV-1', status: 'open', openTs: 1, closeTs: 2 };
  const BAR = { t: 60, o: 1, h: 2, l: 1, c: 2, v: 3 };

  it('with no reads, says it cannot tell a forming bar and that a market is unknown, and throws nothing', async () => {
    harness();
    const opts = spy.hubs[0]!.options;
    await expect(opts.forming('T', 5, 100)).resolves.toBeUndefined();
    await expect(opts.scheduleOf('T', {})).resolves.toBeUndefined();
    await expect(opts.scheduleOf('T', { refresh: true })).resolves.toBeUndefined();
  });

  it('with reads that say they are not up (undefined), answers the same', async () => {
    harness({ marketReads: () => undefined });
    const opts = spy.hubs[0]!.options;
    await expect(opts.forming('T', 5, 100)).resolves.toBeUndefined();
    await expect(opts.scheduleOf('T', {})).resolves.toBeUndefined();
  });

  it('treats a marketReads that throws as "not up yet", and uses the reads once it stops throwing', async () => {
    let ready = false;
    const forming = vi.fn(() => Promise.resolve(BAR as never));
    harness({
      marketReads: () => {
        if (!ready) throw new Error('not yet');
        return { forming, scheduleOf: () => Promise.resolve(undefined) };
      },
    });
    const opts = spy.hubs[0]!.options;
    await expect(opts.forming('T', 5, 100)).resolves.toBeUndefined();
    await expect(opts.scheduleOf('T', {})).resolves.toBeUndefined();
    ready = true;
    await expect(opts.forming('T', 5, 100)).resolves.toBe(BAR);
  });

  it('logs a marketReads that throws once, in a fixed phrase, and not again', async () => {
    const h = harness({
      marketReads: () => {
        throw new Error('ws://127.0.0.1:4242 secret detail');
      },
    });
    const opts = spy.hubs[0]!.options;
    for (let i = 0; i < 3; i++) {
      await expect(opts.forming('T', 5, 100)).resolves.toBeUndefined();
      await expect(opts.scheduleOf('T', {})).resolves.toBeUndefined();
    }
    expect(h.logs.filter((l) => l === 'market reads: could not be asked')).toHaveLength(1);
    for (const line of h.logs) {
      expect(line).not.toContain('4242');
      expect(line).not.toContain('secret');
    }
  });

  it('logs nothing for reads that are merely not up yet (undefined)', async () => {
    const h = harness({ marketReads: () => undefined });
    const opts = spy.hubs[0]!.options;
    await opts.forming('T', 5, 100);
    expect(h.logs.filter((l) => l.startsWith('market reads'))).toEqual([]);
  });

  it('reaches the reads that arrive late, with the same arguments, and asks for them afresh at each call', async () => {
    const forming = vi.fn((_t: string, _p: number, _at: number) => Promise.resolve(BAR as never));
    const scheduleOf = vi.fn((_t: string, _o: { refresh?: boolean }) => Promise.resolve(SCHEDULE as never));
    let reads: { forming: typeof forming; scheduleOf: typeof scheduleOf } | undefined;
    const marketReads = vi.fn(() => reads);
    harness({ marketReads: marketReads as never });
    const opts = spy.hubs[0]!.options;
    await expect(opts.forming('KXA-1', 15, 1234)).resolves.toBeUndefined(); // before they arrive
    await expect(opts.scheduleOf('KXA-1', {})).resolves.toBeUndefined();
    expect(forming).not.toHaveBeenCalled();
    expect(scheduleOf).not.toHaveBeenCalled();

    reads = { forming, scheduleOf }; // the catalog side comes up
    await expect(opts.forming('KXA-1', 15, 1234)).resolves.toBe(BAR);
    expect(forming).toHaveBeenCalledWith('KXA-1', 15, 1234);
    await expect(opts.scheduleOf('KXB-2', { refresh: true })).resolves.toBe(SCHEDULE);
    expect(scheduleOf).toHaveBeenCalledWith('KXB-2', { refresh: true });
    await expect(opts.scheduleOf('KXB-2', {})).resolves.toBe(SCHEDULE);
    expect(scheduleOf).toHaveBeenLastCalledWith('KXB-2', {});
    expect(marketReads.mock.calls.length).toBe(5); // read afresh at every call, not once
  });

  it('hands a rejection from a read on to the hub, which contains it: the hub counts it and the page goes on', async () => {
    const boom = new Error('catalog down');
    const h = harness({
      marketReads: () => ({ forming: () => Promise.reject(boom), scheduleOf: () => Promise.reject(boom) }),
    });
    const opts = spy.hubs[0]!.options;
    await expect(opts.forming('T', 5, 100)).rejects.toBe(boom);
    await expect(opts.scheduleOf('T', {})).rejects.toBe(boom);
    // A read that throws synchronously becomes a rejection too, never a throw out of the hub's options.
    harness({
      marketReads: () => ({
        forming: () => {
          throw boom;
        },
        scheduleOf: () => {
          throw boom;
        },
      }),
    });
    const opts2 = spy.hubs[1]!.options;
    await expect(opts2.forming('T', 5, 100)).rejects.toBe(boom);
    await expect(opts2.scheduleOf('T', {})).rejects.toBe(boom);

    // The real hub, with a page subscribed to a market: its schedule lookup and its candle read reject, the hub counts both and does not throw.
    const counts = h.wiring.hub as unknown as { scheduleFailures: number; refreshFailures: number };
    const unsubscribe = h.wiring.hub.subscribe(1, { ticker: 'KXA-1', periodMinutes: 5, book: false }, () => undefined);
    await flush();
    expect(counts.scheduleFailures).toBeGreaterThanOrEqual(1);
    expect(counts.refreshFailures).toBeGreaterThanOrEqual(1);
    unsubscribe();
    h.wiring.stopSync();
  });
});

describe('simulatedRest', () => {
  const FAKE = { marker: 'the REST fake' } as unknown as SyntheticKalshi;

  it("resolves with the side's REST fake in a simulated run, once the side is ready, and not before", async () => {
    const h = harness({ fake: FAKE });
    let got: unknown = 'pending';
    void h.wiring.simulatedRest().then((f) => (got = f));
    await flush();
    expect(got).toBe('pending');
    h.resolveSide();
    await flush();
    expect(got).toBe(FAKE);
    await expect(h.wiring.simulatedRest()).resolves.toBe(FAKE); // asking again gives the same
  });

  it('resolves with undefined in a real run, even if the side offers a fake', async () => {
    const h = harness({ synthetic: false, fake: FAKE, autoReady: true });
    await expect(h.wiring.simulatedRest()).resolves.toBeUndefined();
  });

  it('resolves with undefined when a simulated side has no fake', async () => {
    const h = harness({ autoReady: true });
    await expect(h.wiring.simulatedRest()).resolves.toBeUndefined();
  });

  it('resolves with undefined, and never rejects, after the side failed', async () => {
    const h = harness({ fake: FAKE });
    const answer = h.wiring.simulatedRest();
    h.rejectSide();
    await expect(answer).resolves.toBeUndefined();
    await expect(h.wiring.simulatedRest()).resolves.toBeUndefined();
    await h.wiring.stop();
  });
});

describe('a side that cannot start', () => {
  it('puts a fixed phrase in the core\'s own log only when main cannot be told', async () => {
    const h = harness({ throwingMain: true });
    h.rejectSide();
    await flush();
    expect(h.logs).toContain(LIVE_SIDE_FAILED);
  });

  it('is told in a fixed phrase to main, and the feed never gets a key', async () => {
    const h = harness();
    h.wiring.setReadKey(makeKey(ID_A)); // before the failure
    h.rejectSide();
    await flush();
    h.wiring.setReadKey(makeKey(ID_B)); // after it
    expect(h.logs).not.toContain(LIVE_SIDE_FAILED);
    expect(h.sent).toContainEqual({ type: 'diagnostic', detail: LIVE_SIDE_FAILED });
    expect(lastFeed().keys.filter((k) => k !== null)).toEqual([]);
    for (const line of [...h.logs, ...diagnostics(h)]) {
      expect(line).not.toContain('4242');
      expect(line).not.toContain('127.0.0.1');
    }
    await expect(h.wiring.stop()).resolves.toBeUndefined();
  });
});

describe('resume and the shutdown', () => {
  it('forwards resume to the feed, and not after the stop', () => {
    const h = harness();
    h.wiring.resume();
    expect(lastFeed().resumed).toBe(1);
    h.wiring.stopSync();
    h.wiring.resume();
    expect(lastFeed().resumed).toBe(1);
  });

  it('stops the feed first, then the hub, and is idempotent', () => {
    const h = harness();
    h.wiring.stopSync();
    h.wiring.stopSync();
    expect(spy.order).toEqual(['feed.stop', 'private.stop', 'hub.stop']);
  });

  it('waits in stop() for the raw recorder, then stops the side', async () => {
    let release!: () => void;
    spy.rawStopGate = new Promise<void>((r) => (release = r));
    const h = harness({ autoReady: true });
    await flush();
    h.wiring.stopSync();
    let done = false;
    const stopping = h.wiring.stop().then(() => (done = true));
    await flush();
    expect(done).toBe(false);
    // Both recorders are stopped side by side: the private one finishes while the public flush is held, and the side waits for both.
    expect(spy.order).toEqual(['feed.stop', 'private.stop', 'hub.stop', 'raw.stop.begin', 'raw.private.stop.begin', 'raw.private.stop.end']);
    release();
    await stopping;
    expect(spy.order).toEqual(['feed.stop', 'private.stop', 'hub.stop', 'raw.stop.begin', 'raw.private.stop.begin', 'raw.private.stop.end', 'raw.stop.end', 'side.stop']);
    await h.wiring.stop();
    expect(spy.order.filter((x) => x === 'side.stop')).toHaveLength(1);
  });

  it('stop() alone stops the feed and the hub before the recorder', async () => {
    const h = harness({ autoReady: true });
    await flush();
    await h.wiring.stop();
    expect(spy.order).toEqual(['feed.stop', 'private.stop', 'hub.stop', 'raw.stop.begin', 'raw.private.stop.begin', 'raw.stop.end', 'raw.private.stop.end', 'side.stop']);
  });

  it('never rejects when the recorder or the side fail to stop, and goes on to the side', async () => {
    spy.rawStopGate = Promise.reject(new Error('raw'));
    spy.rawStopGate.catch(() => undefined);
    const h = harness({ autoReady: true });
    await flush();
    h.side.stop = () => {
      spy.order.push('side.stop');
      return Promise.reject(new Error('side'));
    };
    await expect(h.wiring.stop()).resolves.toBeUndefined();
    expect(spy.order).toContain('side.stop');
    expect(spy.order).toContain('raw.private.stop.end'); // the private recorder is stopped although the public one failed
  });

  it('is not broken by a log or a main that throws', async () => {
    const h = harness({ throwingLog: true, throwingMain: true, autoReady: true });
    await flush();
    expect(() => h.wiring.setReadKey({ keyId: ID_BAD, pem: 'junk' })).not.toThrow();
    expect(() => lastFeed().options.onState('no-key', 'no read key')).not.toThrow();
    expect(() => h.wiring.stopSync()).not.toThrow();
    await expect(h.wiring.stop()).resolves.toBeUndefined();
  });
});

describe('a simulated run, end to end', () => {
  it('connects the real feed to the simulated Kalshi with a key, and leaves a raw file of JSON lines', async () => {
    spy.on = false;
    const sent: CoreToMain[] = [];
    const logs: string[] = [];
    const wiring = startLive({ environment: 'production', dataDir: tmp.dir, synthetic: true, log: (l) => logs.push(l), toMain: (m) => sent.push(m) });
    try {
      wiring.setReadKey(makeKey(ID_A));
      await until(() => wiring.hub.currentFeedState.state === 'live', 'the feed to be live', 5000);
      // The private feed connects to the simulated Kalshi too, with the same read key.
      await until(() => wiring.privateLive(), 'the private feed to be live', 5000);
    } finally {
      // Also when the wait fails: the fake server, the feeds and the recorders must not be left running.
      wiring.stopSync();
      await wiring.stop();
    }
    expect(wiring.privateLive()).toBe(false);

    const rawDir = path.join(tmp.dir, 'production', 'raw');
    const files = await readdir(rawDir);
    expect(files.length).toBeGreaterThan(0);
    // One file of JSON lines for each stream.
    for (const stream of ['public', 'private']) {
      const ofStream = files.filter((f) => f.endsWith(`.${stream}.jsonl`));
      expect(ofStream.length).toBeGreaterThan(0);
      const kinds = new Set<string>();
      const inOrder: string[] = [];
      const outs: string[] = [];
      for (const file of ofStream.sort()) {
        const text = await readFile(path.join(rawDir, file), 'utf8');
        for (const line of text.split('\n').filter((l) => l.length > 0)) {
          const parsed = JSON.parse(line) as { k: string; m?: unknown };
          kinds.add(parsed.k);
          inOrder.push(parsed.k);
          if (parsed.k === 'out' && typeof parsed.m === 'string') outs.push(parsed.m);
        }
      }
      // What each feed sent: the account's three channels on the private stream, and none of them on the public one.
      const accountChannels = ['fill', 'user_orders', 'order_group_updates'];
      expect(accountChannels.filter((c) => outs.some((m) => m.includes(c)))).toEqual(stream === 'private' ? accountChannels : []);
      expect(kinds.has('start')).toBe(true);
      expect(kinds.has('open')).toBe(true);
      expect(kinds.has('stop')).toBe(true);
      // The feed's close, queued when it stopped, reaches the file before the recorder's stop line.
      expect(kinds.has('close')).toBe(true);
      expect(inOrder.lastIndexOf('close')).toBeLessThan(inOrder.lastIndexOf('stop'));
    }
    for (const line of [...logs, ...sent.flatMap((m) => (m.type === 'diagnostic' ? [m.detail] : []))]) {
      expect(line).not.toContain(ID_A);
      expect(line).not.toMatch(/127\.0\.0\.1|ws:/);
    }
  });
});

describe('the private feed', () => {
  const ACCOUNT = { orderId: 'ord-4f3e-secret', ticker: 'KXPRIVSECRET-26-T1', clientOrderId: 'cli-secret-77', tradeId: 'trd-secret-9' };
  // The frame's text as Kalshi sent it (odd spacing and key order on purpose), with a marker that must never appear in a log line or a diagnostic.
  const RAW = '{ "msg" :{"trade_id":"trd-secret-9",  "marker":"RAWFRAMEMARK-31"},"type":"fill" ,"sid":4}';
  const noData = (lines: string[]): void => {
    for (const line of lines) {
      for (const secret of [...Object.values(ACCOUNT), '4321', '9876', ID_A, 'ws:', '127.0.0.1', 'RAWFRAMEMARK-31']) expect(line).not.toContain(secret);
    }
  };
  const fill = () => ({ ...ACCOUNT, isTaker: true, outcomeSide: 'yes', bookSide: 'yes', yesPrice: 4321, count: 9876, fee: 12, tsMs: 1 });
  const order = (status: string) => ({ ...ACCOUNT, status, bookSide: 'yes', yesPrice: 4321, fillCount: 0, remainingCount: 9876, initialCount: 9876 });

  describe('what is built', () => {
    it('is built with the run\'s environment, beside the public feed', () => {
      const environment = 'production';
      const h = harness({ environment });
      expect(h.privs).toHaveLength(1);
      expect(h.privs[0]!.options.environment).toBe(environment);
      expect(lastFeed().options.environment).toBe(environment);
    });

    it('is given the side\'s address, read at each attempt, as the public feed is', async () => {
      const h = harness();
      const url = h.privs[0]!.options.url as () => string;
      expect(() => url()).toThrow(FEED_SIDE_NOT_READY);
      h.resolveSide();
      await flush();
      expect(url()).toBe(h.side.feedUrl());
      expect(url()).toBe(lastFeed().options.url());
      h.side.feedUrl = () => 'ws://127.0.0.1:2/trade-api/ws/v2';
      expect(url()).toBe('ws://127.0.0.1:2/trade-api/ws/v2'); // asked afresh, not held
    });

    it('is given `now` when the wiring is, and none when not', () => {
      const now = () => 42;
      expect(harness({ now }).privs[0]!.options.now).toBe(now);
      expect(harness().privs[0]!.options.now).toBeUndefined();
    });

    it('is given `signNow` when the wiring is (the same function as the public feed), and none when not', () => {
      const signNow = () => 4242;
      const now = () => 42;
      const h = harness({ now, signNow });
      expect(h.privs[0]!.options.signNow).toBe(signNow);
      expect(h.privs[0]!.options.now).toBe(now);
      expect(h.privs[0]!.options.signNow).toBe(lastFeed().options.signNow);
      const g = harness({ now });
      expect('signNow' in g.privs[0]!.options).toBe(false);
      const k = harness();
      expect('signNow' in k.privs[0]!.options).toBe(false);
    });

    // The replay tests' seam (step 10c-i): the sockets' factory.
    it('gives both feeds the `socketFactory` when the wiring is given one, the seam-built private feed included', () => {
      const socketFactory = vi.fn() as unknown as NonNullable<Parameters<typeof startLive>[0]['socketFactory']>;
      const h = harness({ socketFactory });
      expect(lastFeed().options.socketFactory).toBe(socketFactory);
      expect(h.privs[0]!.options.socketFactory).toBe(socketFactory);
    });

    it('gives neither feed a `socketFactory` when the wiring is given none (their options unchanged)', () => {
      const h = harness();
      expect('socketFactory' in lastFeed().options).toBe(false);
      expect('socketFactory' in h.privs[0]!.options).toBe(false);
    });

    it('gives the default private feed the `socketFactory` too, and none when not given', async () => {
      const socketFactory = vi.fn() as unknown as NonNullable<Parameters<typeof startLive>[0]['socketFactory']>;
      for (const given of [true, false]) {
        spy.realPrivates.length = 0;
        spy.feeds.length = 0;
        const wiring = startLive({ environment: 'production', dataDir: tmp.dir, synthetic: true, log: () => undefined, toMain: () => undefined, ...(given ? { socketFactory } : {}) });
        try {
          expect(spy.realPrivates).toHaveLength(1);
          if (given) {
            expect(spy.realPrivates[0]!.options.socketFactory).toBe(socketFactory);
            expect(lastFeed().options.socketFactory).toBe(socketFactory);
          } else {
            expect('socketFactory' in spy.realPrivates[0]!.options).toBe(false);
            expect('socketFactory' in lastFeed().options).toBe(false);
          }
        } finally {
          wiring.stopSync();
          await wiring.stop();
        }
      }
    });

    it('builds the private feed and its recorder without a failure when no seam is given', async () => {
      // No seam: the wiring builds the real `PrivateFeed`, which has no key and so does not connect.
      const sent: CoreToMain[] = [];
      const toMain = vi.fn((m: CoreToMain) => {
        sent.push(m);
      });
      const wiring = startLive({ environment: 'production', dataDir: tmp.dir, synthetic: true, log: () => undefined, toMain });
      try {
        expect(wiring.privateLive()).toBe(false);
        expect(sent).not.toContainEqual({ type: 'diagnostic', detail: PRIVATE_FEED_FAILED });
        expect(spy.raws.filter((r) => r.options.stream === 'private')).toHaveLength(1); // its recorder was built too
      } finally {
        wiring.stopSync();
        await wiring.stop(); // the simulated Kalshi and both raw recorders do not outlive the test
      }
    });
  });

  describe('the read key', () => {
    it('is given the same key as the public feed, after the side is ready and its public half is registered', async () => {
      const h = harness();
      h.wiring.setReadKey(makeKey(ID_A));
      await flush();
      expect(h.privs[0]!.keys).toEqual([]);
      h.resolveSide();
      await flush();
      expect(h.privs[0]!.keys).toHaveLength(1);
      expect(h.privs[0]!.keys[0]).toBe(lastFeed().keys[0]); // the very key the public feed got
      expect((h.privs[0]!.keys[0] as { keyId: string }).keyId).toBe(ID_A);
      expect(spy.order.indexOf('private.setKey')).toBeGreaterThan(spy.order.indexOf('side.register'));
    });

    it('holds only the latest key for it too, and applies at once when the side is ready', async () => {
      const h = harness();
      h.wiring.setReadKey(makeKey(ID_A));
      h.wiring.setReadKey(makeKey(ID_B));
      h.resolveSide();
      await flush();
      expect(h.privs[0]!.keys.map((k) => (k as { keyId: string }).keyId)).toEqual([ID_B]);
      h.wiring.setReadKey(makeKey(ID_A));
      expect(h.privs[0]!.keys.map((k) => (k as { keyId: string }).keyId)).toEqual([ID_B, ID_A]);
    });

    it('is given null when the public feed is, now and not later', async () => {
      const h = harness();
      h.wiring.setReadKey(makeKey(ID_A));
      h.wiring.setReadKey(null);
      expect(h.privs[0]!.keys).toEqual([null]);
      h.resolveSide();
      await flush();
      expect(h.privs[0]!.keys).toEqual([null]);
      expect(lastFeed().keys).toEqual([null]);
    });

    it('is given null for a key that cannot be loaded, and never leaves an old key in use', async () => {
      const h = harness({ autoReady: true });
      await flush();
      h.wiring.setReadKey(makeKey(ID_A));
      h.wiring.setReadKey({ keyId: ID_BAD, pem: 'not a key' });
      expect(h.privs[0]!.keys.map((k) => (k === null ? null : (k as { keyId: string }).keyId))).toEqual([ID_A, null]);
    });

    it('gets exactly what the public feed gets, key for key, and nothing else', async () => {
      const h = harness({ autoReady: true });
      await flush();
      h.wiring.setReadKey(makeKey(ID_A));
      h.wiring.setReadKey(null);
      h.wiring.setReadKey(makeKey(ID_B));
      h.wiring.setReadKey('nonsense');
      expect(h.privs[0]!.keys).toEqual(lastFeed().keys);
      expect(h.privs[0]!.keys).toHaveLength(4);
    });

    it('is given null when the public feed refuses the key, and never the key', async () => {
      const h = harness({ autoReady: true });
      await flush();
      spy.throwSetKey = true;
      h.wiring.setReadKey(makeKey(ID_A));
      expect(h.privs[0]!.keys).toEqual([null]);
      expect(h.sent).toContainEqual({ type: 'diagnostic', detail: READ_KEY_HAND_OVER_FAILED });
    });

    it('is given null when the registration throws', async () => {
      const h = harness({ autoReady: true });
      await flush();
      h.side.registerKey = () => {
        throw new Error('boom');
      };
      h.wiring.setReadKey(makeKey(ID_A));
      expect(h.privs[0]!.keys).toEqual([null]);
    });

    it('loses a key it refuses, in a fixed phrase, and the public feed keeps its own', async () => {
      const h = harness({ autoReady: true });
      await flush();
      h.privs[0]!.throwSetKey = true;
      h.wiring.setReadKey(makeKey(ID_A));
      expect(h.privs[0]!.keys.map((k) => (k === null ? null : 'key'))).toEqual(['key', null]);
      expect(lastFeed().keys).toHaveLength(1);
      expect(lastFeed().keys[0]).not.toBeNull();
      expect(h.sent).toContainEqual({ type: 'diagnostic', detail: PRIVATE_KEY_HAND_OVER_FAILED });
      expect(h.sent).not.toContainEqual({ type: 'diagnostic', detail: READ_KEY_HAND_OVER_FAILED });
      for (const line of [...h.logs, ...diagnostics(h)]) expect(line).not.toContain(ID_A);
    });

    it('is never given a key after the stop, or when the side could not start', async () => {
      const h = harness();
      h.wiring.setReadKey(makeKey(ID_A));
      h.wiring.stopSync();
      h.resolveSide();
      await flush();
      h.wiring.setReadKey(makeKey(ID_B));
      h.wiring.setReadKey(null);
      expect(h.privs[0]!.keys).toEqual([]);
      await h.wiring.stop();

      const failed = harness();
      failed.wiring.setReadKey(makeKey(ID_A));
      failed.rejectSide();
      await flush();
      failed.wiring.setReadKey(makeKey(ID_B));
      expect(failed.privs[0]!.keys.filter((k) => k !== null)).toEqual([]);
    });
  });

  describe('its raw recorder', () => {
    it('records the private stream, in the shared folder and the run\'s environment, beside the public one', () => {
      const environment = 'production';
      harness({ environment });
      expect(lastPrivRaw().options.stream).toBe('private');
      expect(lastPrivRaw().options.environment).toBe(environment);
      expect(lastPrivRaw().options.root).toBe(tmp.dir);
      expect(lastRaw().options.stream).toBe('public');
      expect(lastRaw()).not.toBe(lastPrivRaw());
    });

    it('is given `now` when the wiring is, and none when not', () => {
      const now = () => 42;
      harness({ now });
      expect(lastPrivRaw().options.now).toBe(now);
      harness();
      expect(lastPrivRaw().options.now).toBeUndefined();
    });

    it('gets the private feed\'s raw frames and events, and the public recorder gets none of them', () => {
      const h = harness();
      const frame = { atMs: 1, connection: 1, direction: 'in' as const, data: '{}', binary: false };
      const event = { kind: 'open' as const, atMs: 2, connection: 1 };
      h.privs[0]!.options.onRaw(frame);
      h.privs[0]!.options.onRawEvent(event);
      expect(lastPrivRaw().frames).toEqual([frame]);
      expect(lastPrivRaw().events).toEqual([event]);
      expect(lastRaw().frames).toEqual([]);
      expect(lastRaw().events).toEqual([]);
      // and the other way round
      lastFeed().options.onRaw(frame);
      lastFeed().options.onRawEvent(event);
      expect(lastPrivRaw().frames).toHaveLength(1);
      expect(lastRaw().frames).toEqual([frame]);
    });

    it('logs as "private raw feed: ..." to the log only, cut and flattened', () => {
      const h = harness();
      lastPrivRaw().options.log('a write failed');
      lastPrivRaw().options.log('x'.repeat(500));
      lastPrivRaw().options.log('a\nb');
      expect(h.logs).toContain('private raw feed: a write failed');
      expect(h.logs).toContain(`private raw feed: ${'x'.repeat(120)}…`);
      expect(h.logs).toContain('private raw feed: a b');
      expect(diagnostics(h).some((d) => d.includes('a write failed'))).toBe(false);
    });
  });

  describe('what main is told', () => {
    it('is each state change, in a fixed phrase, with the detail cut and flattened', () => {
      const h = harness();
      const heard: PrivateEvent[] = [];
      h.wiring.onPrivate((e) => void heard.push(e));
      h.privs[0]!.options.onState('live', 'ok');
      h.privs[0]!.options.onState('auth-failed', 'x'.repeat(500));
      h.privs[0]!.options.onState('refused', 'a\nb');
      expect(diagnostics(h)).toEqual(['private feed live: ok', `private feed auth-failed: ${'x'.repeat(200)}…`, 'private feed refused: a b']);
      expect(heard).toEqual([
        { kind: 'state', state: 'live' },
        { kind: 'state', state: 'auth-failed' },
        { kind: 'state', state: 'refused' },
      ]);
    });

    it('is the private feed\'s own log as "private feed: ...", cut', () => {
      const h = harness();
      h.privs[0]!.options.log('something happened');
      h.privs[0]!.options.log('y'.repeat(500));
      expect(diagnostics(h)).toEqual(['private feed: something happened', `private feed: ${'y'.repeat(120)}…`]);
    });

    it('is one fixed phrase for each fill, with nothing of the fill in it', () => {
      const h = harness();
      h.privs[0]!.options.onFill(fill(), RAW);
      expect(diagnostics(h)).toEqual(['private feed: a fill']);
      noData([...h.logs, ...diagnostics(h)]);
    });

    it.each(['resting', 'canceled', 'executed', 'unknown'])('is one fixed phrase for an order update (%s), with nothing of the order in it', (status) => {
      const h = harness();
      h.privs[0]!.options.onOrder(order(status));
      expect(diagnostics(h)).toEqual([`private feed: an order update (${status})`]);
      noData([...h.logs, ...diagnostics(h)]);
    });

    it('says "unknown" for a status that is not one of the four words, never the word itself', () => {
      const h = harness();
      h.privs[0]!.options.onOrder(order(ACCOUNT.orderId));
      expect(diagnostics(h)).toEqual(['private feed: an order update (unknown)']);
      noData(diagnostics(h));
    });

    it.each(['created', 'triggered', 'reset', 'deleted', 'limit_updated'])('is one fixed phrase for an order group update (%s), with nothing of the group in it', (eventType) => {
      const h = harness();
      h.privs[0]!.options.onGroup({ eventType, orderGroupId: ACCOUNT.orderId, contractsLimit: 9876, tsMs: 4321 });
      expect(diagnostics(h)).toEqual([`private feed: an order group update (${eventType})`]);
      noData(diagnostics(h));
    });

    it('says "unknown" for an order group event that is not one of the five', () => {
      const h = harness();
      h.privs[0]!.options.onGroup({ eventType: ACCOUNT.ticker, orderGroupId: 'g' });
      expect(diagnostics(h)).toEqual(['private feed: an order group update (unknown)']);
    });

    it('has no line of its own for a stream start or a missed message (the state lines and the feed\'s own log say it)', () => {
      const h = harness();
      h.privs[0]!.options.onStreamStart({ channel: 'fill' });
      h.privs[0]!.options.onMissed({ channel: 'user_orders', why: 'gap' });
      h.privs[0]!.options.onMissed({ channel: undefined, why: 'unreadable' });
      expect(diagnostics(h)).toEqual([]);
    });

    it('goes to main only, never to the core\'s log, and a main that throws breaks nothing', () => {
      const h = harness({ throwingMain: true });
      const o = h.privs[0]!.options;
      expect(() => {
        o.onState('live', 'ok');
        o.onFill(fill(), RAW);
        o.onOrder(order('resting'));
        o.onGroup({ eventType: 'created', orderGroupId: 'g' });
        o.onStreamStart({ channel: 'fill' });
        o.onMissed({ channel: undefined, why: 'gap' });
        o.log('x');
      }).not.toThrow();
      expect(h.logs).toEqual([]);
    });
  });

  describe('privateLive', () => {
    it('follows the private feed: false, then true while it is live, then false again', () => {
      const h = harness();
      expect(h.wiring.privateLive()).toBe(false);
      h.privs[0]!.live = true;
      expect(h.wiring.privateLive()).toBe(true);
      h.privs[0]!.live = false;
      expect(h.wiring.privateLive()).toBe(false);
    });

    it('is false once the wiring is stopped, whatever the feed says (even one that cannot stop)', () => {
      const h = harness();
      h.privs[0]!.live = true;
      h.privs[0]!.throwStop = true;
      expect(h.wiring.privateLive()).toBe(true);
      h.wiring.stopSync();
      expect(h.privs[0]!.live).toBe(true); // the stand-in still reports live
      expect(h.wiring.privateLive()).toBe(false);
    });

    it('does not follow the public feed', () => {
      const h = harness();
      lastFeed().options.onState('live', 'ok');
      expect(h.wiring.privateLive()).toBe(false);
    });

    it('is false when the private feed throws when asked, and when it could not be built', () => {
      const h = harness();
      h.privs[0]!.live = true;
      h.privs[0]!.throwIsLive = true;
      expect(h.wiring.privateLive()).toBe(false);
      expect(harness({ throwPrivate: true }).wiring.privateLive()).toBe(false);
    });
  });

  describe('onPrivate', () => {
    const collect = (h: Harness): PrivateEvent[] => {
      const heard: PrivateEvent[] = [];
      h.wiring.onPrivate((e) => void heard.push(e));
      return heard;
    };

    it('hears each fill, order update, order group update, stream start, missed message and state, whole', () => {
      const h = harness();
      const heard = collect(h);
      const o = h.privs[0]!.options;
      const f = fill();
      const ord = order('executed');
      const group = { eventType: 'triggered', orderGroupId: 'g-1', contractsLimit: 5 };
      o.onFill(f, RAW);
      o.onOrder(ord);
      o.onGroup(group);
      o.onStreamStart({ channel: 'user_orders' });
      o.onMissed({ channel: 'order_group_updates', why: 'gap' });
      o.onMissed({ channel: undefined, why: 'unreadable' });
      o.onState('live', 'ok');
      expect(heard).toEqual([
        { kind: 'fill', fill: f, raw: RAW },
        { kind: 'order', order: ord },
        { kind: 'group', update: group },
        { kind: 'stream-start', channel: 'user_orders' },
        { kind: 'missed', channel: 'order_group_updates', why: 'gap' },
        { kind: 'missed', channel: undefined, why: 'unreadable' },
        { kind: 'state', state: 'live' },
      ]);
      expect(heard[0]).toMatchObject({ fill: f });
      expect((heard[0] as { fill: unknown }).fill).toBe(f);
      expect((heard[0] as { raw: unknown }).raw).toBe(RAW); // the very text, not a re-serialisation
      expect((heard[1] as { order: unknown }).order).toBe(ord);
      expect((heard[2] as { update: unknown }).update).toBe(group);
    });

    it('lets every listener hear, and each stop listening on its own', () => {
      const h = harness();
      const a: PrivateEvent[] = [];
      const b: PrivateEvent[] = [];
      const offA = h.wiring.onPrivate((e) => void a.push(e));
      h.wiring.onPrivate((e) => void b.push(e));
      h.privs[0]!.options.onStreamStart({ channel: 'fill' });
      offA();
      offA(); // twice is harmless
      h.privs[0]!.options.onStreamStart({ channel: 'user_orders' });
      expect(a).toEqual([{ kind: 'stream-start', channel: 'fill' }]);
      expect(b).toEqual([{ kind: 'stream-start', channel: 'fill' }, { kind: 'stream-start', channel: 'user_orders' }]);
    });

    it('is not harmed by a listener that throws: the others hear, main is told, and the feed\'s callback does not throw', () => {
      const h = harness();
      h.wiring.onPrivate(() => {
        throw new Error('listener ' + ACCOUNT.orderId);
      });
      const heard = collect(h);
      const o = h.privs[0]!.options;
      expect(() => {
        o.onFill(fill(), RAW);
        o.onOrder(order('resting'));
        o.onGroup({ eventType: 'reset', orderGroupId: 'g' });
        o.onStreamStart({ channel: 'fill' });
      }).not.toThrow();
      expect(heard.map((e) => e.kind)).toEqual(['fill', 'order', 'group', 'stream-start']);
      // Main is told of the failure once (rate-limited), before the fill's own line.
      expect(diagnostics(h)).toEqual([
        'private feed: a listener failed',
        'private feed: a fill',
        'private feed: an order update (resting)',
        'private feed: an order group update (reset)',
      ]);
      noData([...h.logs, ...diagnostics(h)]);
    });

    it('tells main in a fixed phrase when a listener throws or rejects, at most once in 5 s, and an async listener cannot crash the core', async () => {
      let t = 1_000;
      const h = harness({ now: () => t });
      const heard = collect(h);
      h.wiring.onPrivate(() => {
        throw new Error('sync ' + ACCOUNT.orderId);
      });
      h.wiring.onPrivate(() => Promise.reject(new Error('async ' + ACCOUNT.orderId)));
      let okRan = 0;
      h.wiring.onPrivate(async () => {
        okRan += 1; // an async listener that succeeds says nothing
      });
      const failed = () => diagnostics(h).filter((d) => d === 'private feed: a listener failed');
      const o = h.privs[0]!.options;
      o.onStreamStart({ channel: 'fill' });
      await flush();
      expect(failed()).toHaveLength(1); // both failed at once: one line
      t += 4_999;
      o.onStreamStart({ channel: 'user_orders' });
      await flush();
      expect(failed()).toHaveLength(1);
      t += 1;
      o.onStreamStart({ channel: 'order_group_updates' });
      await flush();
      expect(failed()).toHaveLength(2);
      expect(heard).toHaveLength(3); // the other listeners still heard everything
      expect(okRan).toBe(3);
      noData([...h.logs, ...diagnostics(h)]);
    });

    it('tells main when only an async listener rejects, even a rejection that arrives late', async () => {
      const h = harness();
      h.wiring.onPrivate(() => new Promise<void>((_, reject) => setImmediate(() => reject(new Error('late ' + ACCOUNT.orderId)))));
      h.privs[0]!.options.onFill(fill(), RAW);
      expect(diagnostics(h)).toEqual(['private feed: a fill']);
      await flush();
      expect(diagnostics(h)).toEqual(['private feed: a fill', 'private feed: a listener failed']);
    });

    it('a listener added from inside a listener, or removed there, does not disturb the call under way', () => {
      const h = harness();
      const late: PrivateEvent[] = [];
      let off!: () => void;
      off = h.wiring.onPrivate(() => {
        off();
        h.wiring.onPrivate((e) => void late.push(e));
      });
      const heard = collect(h);
      h.privs[0]!.options.onStreamStart({ channel: 'fill' });
      expect(heard).toHaveLength(1);
      expect(late).toEqual([]); // added during the call: hears from the next one
      h.privs[0]!.options.onStreamStart({ channel: 'user_orders' });
      expect(late).toEqual([{ kind: 'stream-start', channel: 'user_orders' }]);
    });

    it('is a no-op to listen to a wiring whose private feed could not be built', () => {
      const h = harness({ throwPrivate: true });
      expect(() => h.wiring.onPrivate(() => undefined)()).not.toThrow();
    });
  });

  describe('resume and the shutdown', () => {
    it('resume reaches both feeds, and neither after the stop', () => {
      const h = harness();
      h.wiring.resume();
      expect(lastFeed().resumed).toBe(1);
      expect(h.privs[0]!.resumed).toBe(1);
      h.wiring.stopSync();
      h.wiring.resume();
      expect(lastFeed().resumed).toBe(1);
      expect(h.privs[0]!.resumed).toBe(1);
    });

    it('resume still reaches the public feed when the private one throws, and the other way round', () => {
      const h = harness();
      h.privs[0]!.throwResume = true;
      expect(() => h.wiring.resume()).not.toThrow();
      expect(lastFeed().resumed).toBe(1);
      expect(h.logs).toContain('private feed: resume failed');
      // The other way round: the public feed throws, and the private one is still resumed.
      const g = harness();
      spy.throwResume = true;
      expect(() => g.wiring.resume()).not.toThrow();
      expect(lastFeed().resumed).toBe(1);
      expect(g.privs[0]!.resumed).toBe(1);
      expect(g.logs).toContain('live feed: resume failed');
      expect(g.logs).not.toContain('private feed: resume failed');
    });

    it('stops the private feed once however often it is asked, right after the public feed and before the hub', () => {
      const h = harness();
      h.wiring.stopSync();
      h.wiring.stopSync();
      expect(h.privs[0]!.stopped).toBe(1);
      expect(spy.order).toEqual(['feed.stop', 'private.stop', 'hub.stop']);
    });

    it('stops the hub even when the private feed cannot stop, and says so in a fixed phrase', () => {
      const h = harness();
      h.privs[0]!.throwStop = true;
      expect(() => h.wiring.stopSync()).not.toThrow();
      expect(spy.order).toEqual(['feed.stop', 'private.stop', 'hub.stop']);
      expect(h.logs.filter((l) => l === 'private feed: stop failed')).toHaveLength(1);
    });

    it('stops both raw recorders side by side, a hung public flush not keeping the private one from stopping, and stops the side after both', async () => {
      let release!: () => void;
      spy.rawStopGate = new Promise<void>((r) => (release = r));
      const h = harness({ autoReady: true });
      await flush();
      let done = false;
      const stopping = h.wiring.stop().then(() => (done = true));
      await flush();
      expect(done).toBe(false);
      expect(spy.order).toContain('raw.private.stop.end'); // the private recorder is stopped while the public flush is still held
      expect(spy.order).not.toContain('raw.stop.end');
      expect(spy.order).not.toContain('side.stop');
      release();
      await stopping;
      expect(spy.order.slice(-3)).toEqual(['raw.private.stop.end', 'raw.stop.end', 'side.stop']);
      await h.wiring.stop();
      expect(spy.order.filter((x) => x === 'raw.private.stop.begin')).toHaveLength(1);
    });

    it("waits in stop() for the private raw recorder's last flush before it stops the side", async () => {
      let release!: () => void;
      spy.privateRawStopGate = new Promise<void>((r) => (release = r));
      const h = harness({ autoReady: true });
      await flush();
      let done = false;
      const stopping = h.wiring.stop().then(() => (done = true));
      await flush();
      expect(done).toBe(false);
      expect(spy.order).toContain('raw.private.stop.begin');
      expect(spy.order).not.toContain('raw.private.stop.end');
      expect(spy.order).not.toContain('side.stop');
      release();
      await stopping;
      expect(spy.order.slice(-3)).toEqual(['raw.stop.end', 'raw.private.stop.end', 'side.stop']);
    });

    it('stop() never rejects when the private recorder cannot stop, says so in a fixed phrase, and goes on to the side', async () => {
      spy.privateRawStopGate = Promise.reject(new Error('raw ' + ACCOUNT.orderId));
      spy.privateRawStopGate.catch(() => undefined);
      const h = harness({ autoReady: true });
      await flush();
      await expect(h.wiring.stop()).resolves.toBeUndefined();
      expect(h.logs).toContain('private raw feed: stop failed');
      expect(h.logs).not.toContain('raw feed: stop failed');
      expect(spy.order).toContain('side.stop');
      noData(h.logs);
    });

    it('stop() never rejects when the public recorder cannot stop, and says so in a fixed phrase, not the private one', async () => {
      spy.rawStopGate = Promise.reject(new Error('raw ' + ACCOUNT.orderId));
      spy.rawStopGate.catch(() => undefined);
      const h = harness({ autoReady: true });
      await flush();
      await expect(h.wiring.stop()).resolves.toBeUndefined();
      expect(h.logs).toContain('raw feed: stop failed');
      expect(h.logs).not.toContain('private raw feed: stop failed');
      expect(spy.order).toContain('raw.private.stop.end');
      expect(spy.order).toContain('side.stop');
      noData(h.logs);
    });
  });

  describe('a private feed that cannot be built', () => {
    it('is told to main in a fixed phrase, and the public feed, its recorder and the hub are built and work', async () => {
      const h = harness({ throwPrivate: true, autoReady: true });
      await flush();
      expect(h.privs).toHaveLength(0);
      expect(h.sent).toContainEqual({ type: 'diagnostic', detail: PRIVATE_FEED_FAILED });
      expect(h.logs).not.toContain(PRIVATE_FEED_FAILED);
      expect(spy.feeds).toHaveLength(1);
      expect(spy.hubs).toHaveLength(1);
      expect(lastRaw().options.stream).toBe('public');
      expect(spy.raws.filter((r) => r.options.stream === 'private')).toHaveLength(0); // no private recorder without its feed
      const frame = { atMs: 1, connection: 1, direction: 'in' as const, data: '{}', binary: false };
      lastFeed().options.onRaw(frame);
      expect(lastRaw().frames).toEqual([frame]); // the public recorder still hears its feed
      h.wiring.setReadKey(makeKey(ID_A));
      expect(lastFeed().keys).toHaveLength(1);
      expect(h.side.registered).toEqual([{ keyId: ID_A }]);
      expect(() => h.wiring.resume()).not.toThrow();
      expect(lastFeed().resumed).toBe(1);
      expect(() => h.wiring.stopSync()).not.toThrow();
      expect(spy.order).toEqual(['side.register', 'feed.setKey', 'feed.stop', 'hub.stop']);
      await expect(h.wiring.stop()).resolves.toBeUndefined();
      expect(spy.order.slice(-3)).toEqual(['raw.stop.begin', 'raw.stop.end', 'side.stop']);
    });

    it('says only PRIVATE_FEED_FAILED when its raw recorder cannot be built, though the feed reports "stopped" as it is stopped', () => {
      spy.throwPrivateRaw = true;
      const h = harness({ stateOnStop: true });
      expect(h.privs[0]!.stopped).toBe(1);
      expect(diagnostics(h)).toEqual([PRIVATE_FEED_FAILED]); // no "private feed stopped: ..." line
    });

    it('also when its raw recorder cannot be built: the private feed is stopped and dropped, with no key, and the public side goes on', async () => {
      spy.throwPrivateRaw = true;
      const h = harness({ autoReady: true });
      await flush();
      expect(h.privs).toHaveLength(1);
      expect(h.privs[0]!.stopped).toBe(1);
      expect(h.sent).toContainEqual({ type: 'diagnostic', detail: PRIVATE_FEED_FAILED });
      const frame = { atMs: 1, connection: 1, direction: 'in' as const, data: '{}', binary: false };
      lastFeed().options.onRaw(frame);
      expect(lastRaw().frames).toEqual([frame]); // the public recorder still hears its feed
      h.wiring.setReadKey(makeKey(ID_A));
      expect(h.privs[0]!.keys).toEqual([]);
      expect(lastFeed().keys).toHaveLength(1);
      expect(h.wiring.privateLive()).toBe(false);
      h.wiring.resume();
      expect(h.privs[0]!.resumed).toBe(0);
      h.wiring.stopSync();
      expect(h.privs[0]!.stopped).toBe(1); // not stopped a second time
      await expect(h.wiring.stop()).resolves.toBeUndefined();
    });
  });
});

const TICKER = 'KXSYNBUSY-TODAY-T55';
const SECRET = 'KXSECRET-TICKER-99';
const tradeMessage = (ticker: string) => ({
  kind: 'trade' as const, sid: 1, seq: 1, ticker, tradeId: 'trade-1', yesPrice: 4300, count: 2, takerSide: 'yes' as const, ts: 1_700_000_000, tsMs: 1_700_000_000_123,
});

describe('the derived recorder: what is built', () => {
  it('builds none without a store, and storageReady, onSettings and onRecorded then do nothing', async () => {
    const h = harness();
    expect(spy.recorders).toHaveLength(0);
    expect(() => h.wiring.storageReady()).not.toThrow();
    expect(() => h.wiring.onSettings(DEFAULT_SETTINGS)).not.toThrow();
    expect(() => h.wiring.onRecorded([TICKER])).not.toThrow();
    expect(lastFeed().watched).toEqual([]);
    await expect(h.wiring.stopRecorder()).resolves.toBeUndefined();
    expect(spy.hubs[0]!.options.isRecording(TICKER)).toBe(false);
  });

  it('builds one with a store, not started, and with the retention held back: retentionUntilConfigured and no retention', () => {
    harness({ storeApi: fakeStore().api });
    expect(spy.recorders).toHaveLength(1);
    expect(lastRec().started).toBe(0);
    expect(lastRec().options.retentionUntilConfigured).toBe(true);
    expect('retention' in lastRec().options).toBe(false);
    expect(lastRec().configured).toEqual([]); // nothing is configured at construction either
  });

  it('gives the feed and the raw recorder the run\'s environment, with a store as without', () => {
    const environment = 'production';
    harness({ environment, storeApi: fakeStore().api });
    expect(lastFeed().options.environment).toBe(environment);
    expect(lastRaw().options.environment).toBe(environment);
  });

  it('passes `now` to the recorder when given, and none when not', () => {
    const now = () => 42;
    harness({ now, storeApi: fakeStore().api });
    expect(lastRec().options.now).toBe(now);
    harness({ storeApi: fakeStore().api });
    expect(lastRec().options.now).toBeUndefined();
  });

  it('gives the recorder the store\'s eight calls that write or read, each reaching the storage with its arguments and giving its answer back', async () => {
    const fs = fakeStore();
    harness({ storeApi: fs.api });
    const store = lastRec().options.store as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const passed = RECORDER_METHODS.filter((name) => name !== 'runRetentionStep');
    for (const name of passed) await expect(store[name]!(name, 1)).resolves.toBe(`${name}-result`);
    expect(fs.calls).toEqual(passed.map((name) => [name, [name, 1]]));
    expect(Object.keys(store).sort()).toEqual([...RECORDER_METHODS].sort()); // only what the recorder needs, nothing more
    expect(store.getTrades).toBeUndefined();
  });

  it('refuses the clean-up in a fixed phrase and never lets it reach the storage: nothing is deleted until the owner decides', async () => {
    const fs = fakeStore();
    harness({ storeApi: fs.api });
    const store = lastRec().options.store as Record<string, (...a: unknown[]) => Promise<unknown>>;
    let promise: Promise<unknown> | undefined;
    expect(() => (promise = store.runRetentionStep!(1_700_000_000, { tradesDays: 1, snapshotFullDays: 1, snapshotThinDays: 1 }, 5000, 0))).not.toThrow();
    await expect(promise).rejects.toThrow(RETENTION_NOT_ALLOWED);
    expect(fs.calls.filter(([name]) => name === 'runRetentionStep')).toEqual([]);
  });

  it('makes a storage that is down, or throws, or lacks the call, a rejection and never a throw', async () => {
    const fs = fakeStore();
    harness({ storeApi: fs.api });
    const store = lastRec().options.store as Record<string, (...a: unknown[]) => Promise<unknown>>;
    fs.raw.putTrades = () => Promise.reject(new Error('storage is unavailable'));
    await expect(store.putTrades!([])).rejects.toThrow('storage is unavailable');
    fs.raw.openSpans = () => {
      throw new Error('sync');
    };
    let promise: Promise<unknown> | undefined;
    expect(() => (promise = store.openSpans!([]))).not.toThrow();
    await expect(promise).rejects.toThrow('sync');
    delete fs.raw.closeSpans;
    await expect(store.closeSpans!([])).rejects.toThrow();
  });

  it('hands the recorder the feed\'s book as it is: the bids as bids and the asks as asks', () => {
    harness({ storeApi: fakeStore().api });
    const bids = [{ price: 4200, qty: 5 }, { price: 4100, qty: 7 }];
    const asks = [{ price: 4400, qty: 3 }];
    spy.books.set(TICKER, { bids, asks });
    const book = lastRec().options.book(TICKER);
    expect(book).toEqual({ bids, asks });
    expect(Object.keys(book).sort()).toEqual(['asks', 'bids']);
    expect(lastRec().options.book('OTHER')).toBeUndefined();
  });

  it('gives the recorder the feed\'s books, and the hub the recorder\'s answer for isRecording and its changes', () => {
    const h = harness({ storeApi: fakeStore().api });
    trackHub(h.wiring);
    expect(lastRec().options.book('NOBOOK')).toBeUndefined();
    expect(lastRec().options.bookStatus('NOBOOK')).toBeUndefined();
    expect(lastFeed().bookCalls).toEqual([['NOBOOK', Number.MAX_SAFE_INTEGER]]); // the whole book, every level
    expect(lastFeed().statusCalls).toEqual(['NOBOOK']);
    const isRecording = spy.hubs[0]!.options.isRecording;
    expect(isRecording(TICKER)).toBe(false);
    lastRec().recording.add(TICKER);
    expect(isRecording(TICKER)).toBe(true);
    expect(isRecording('OTHER')).toBe(false);
    spy.order.length = 0;
    lastRec().options.onChange(TICKER);
    expect(spy.order).toEqual(['hub.onRecording']);
  });

  it('logs the recorder as "recorder: ..." to the log only, and does not put the prefix on a line that has it already', () => {
    const h = harness({ storeApi: fakeStore().api });
    lastRec().options.log('a write failed');
    expect(h.logs).toContain('recorder: a write failed');
    lastRec().options.log('recorder: a storage write failed (1 so far); it will be retried');
    expect(h.logs).toContain('recorder: a storage write failed (1 so far); it will be retried');
    expect(h.logs.some((l) => l.startsWith('recorder: recorder:'))).toBe(false);
    expect(diagnostics(h).some((d) => d.includes('a write failed'))).toBe(false);
  });

  it('cuts a long recorder line and flattens its control characters before logging it', () => {
    const h = harness({ storeApi: fakeStore().api });
    lastRec().options.log('x'.repeat(500));
    lastRec().options.log('a\nb');
    expect(h.logs).toContain(`recorder: ${'x'.repeat(120)}…`);
    expect(h.logs).toContain('recorder: a b');
  });
});

describe('the derived recorder: starting and its settings', () => {
  it('starts when the storage is ready, once however often it is said, and not before', () => {
    const h = harness({ storeApi: fakeStore().api });
    expect(lastRec().started).toBe(0);
    h.wiring.storageReady();
    h.wiring.storageReady();
    h.wiring.storageReady();
    expect(lastRec().started).toBe(1);
  });

  it('does not start after the shutdown began', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.stopSync();
    h.wiring.storageReady();
    expect(lastRec().started).toBe(0);
  });

  it('takes the snapshot interval from the settings, in milliseconds, and nothing else: never a retention', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onSettings({ ...DEFAULT_SETTINGS, snapshotIntervalSec: 30, tradesDays: 7, snapshotFullDays: 1, snapshotThinDays: 2 });
    expect(lastRec().configured).toEqual([{ snapshotEveryMs: 30_000 }]);
    for (const c of lastRec().configured) {
      expect(Object.keys(c as object)).toEqual(['snapshotEveryMs']);
      expect(c).not.toHaveProperty('retention');
    }
  });

  it('takes nothing from settings the file lost or restored from a backup', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onSettings(DEFAULT_SETTINGS, 'started-empty');
    h.wiring.onSettings(DEFAULT_SETTINGS, 'restored-from-backup');
    expect(lastRec().configured).toEqual([]);
  });

  it('takes nothing from an interval that is not a positive number', () => {
    const h = harness({ storeApi: fakeStore().api });
    for (const bad of [0, -15, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      h.wiring.onSettings({ ...DEFAULT_SETTINGS, snapshotIntervalSec: bad as unknown as number });
    }
    expect(lastRec().configured).toEqual([]);
  });

  it('survives settings that cannot be read (a damaged snapshot) and configures nothing', () => {
    const h = harness({ storeApi: fakeStore().api });
    expect(() => h.wiring.onSettings(undefined as unknown as AppSettings)).not.toThrow();
    expect(lastRec().configured).toEqual([]);
  });

  it('is told the settings before the storage is ready as well, and again at each change', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onSettings({ ...DEFAULT_SETTINGS, snapshotIntervalSec: 30 });
    h.wiring.onSettings({ ...DEFAULT_SETTINGS, snapshotIntervalSec: 120 });
    expect(lastRec().configured).toEqual([{ snapshotEveryMs: 30_000 }, { snapshotEveryMs: 120_000 }]);
  });
});

describe('the derived recorder: the markets a watchlist flags', () => {
  it('are watched by the feed, with their order book, and let go when no longer flagged', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onRecorded(['KXA-1', 'KXB-1']);
    expect(lastFeed().watched).toEqual([
      { ticker: 'KXA-1', opts: { book: true } },
      { ticker: 'KXB-1', opts: { book: true } },
    ]);
    h.wiring.onRecorded(['KXA-1']);
    expect(lastFeed().released).toEqual(['KXB-1']);
    expect(lastFeed().watched).toHaveLength(2); // the one that stayed is not watched again
  });

  it('are held to the pins\' limit of 25', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onRecorded(Array.from({ length: 40 }, (_, i) => `KXM-${i}`));
    expect(lastFeed().watched).toHaveLength(25);
    expect(lastFeed().watched[24]!.ticker).toBe('KXM-24');
  });

  it('reach the recorder through the feed as a watch to record', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onRecorded(['KXA-1']);
    expect(lastRec().calls).toContainEqual(['onWatch', ['KXA-1', 'trades', true]]);
  });

  it('are let go at the shutdown, and a later list is ignored', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onRecorded(['KXA-1', 'KXB-1']);
    h.wiring.stopSync();
    expect(lastFeed().released.sort()).toEqual(['KXA-1', 'KXB-1']);
    h.wiring.onRecorded(['KXC-1']);
    expect(lastFeed().watched).toHaveLength(2);
  });

  it('are let go after the recorder is told a quit has begun, and before the feed stops', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onRecorded(['KXA-1', 'KXB-1']);
    spy.order.length = 0;
    h.wiring.stopSync();
    const at = (name: string) => spy.order.indexOf(name);
    expect(at('recorder.beginShutdown')).toBeGreaterThanOrEqual(0);
    expect(at('feed.release:KXA-1')).toBeGreaterThan(at('recorder.beginShutdown'));
    expect(at('feed.release:KXB-1')).toBeGreaterThan(at('recorder.beginShutdown'));
    expect(at('feed.release:KXA-1')).toBeLessThan(at('feed.stop'));
    expect(at('feed.release:KXB-1')).toBeLessThan(at('feed.stop'));
  });

  it('survives a watch that the feed refuses: the flagged list does not throw, and a fixed phrase is logged once', () => {
    const h = harness({ storeApi: fakeStore().api });
    spy.throwWatch = true;
    expect(() => h.wiring.onRecorded([SECRET, 'KXB-1'])).not.toThrow();
    const phrase = 'recorder: the flagged markets could not be watched';
    expect(h.logs.filter((l) => l === phrase)).toHaveLength(1);
    for (const line of [...h.logs, ...diagnostics(h)]) expect(line).not.toContain(SECRET);
  });

  it('survives a pin that cannot be let go at the shutdown: the feed and the hub still stop, and a fixed phrase is logged', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.onRecorded([SECRET]);
    spy.throwRelease = true;
    spy.order.length = 0;
    expect(() => h.wiring.stopSync()).not.toThrow();
    expect(spy.order).toContain('feed.stop');
    expect(spy.order).toContain('hub.stop');
    expect(h.logs.filter((l) => l === 'recorder: the flagged markets could not be let go')).toHaveLength(1);
    for (const line of [...h.logs, ...diagnostics(h)]) expect(line).not.toContain(SECRET);
  });
});

describe('the derived recorder: what the feed tells it, before the hub', () => {
  const cases: [string, (o: Record<string, any>) => void, string[], [string, unknown[]][]][] = [
    ['onState', (o) => o.onState('live', 'ok'), ['recorder.onFeedState', 'hub.onFeed'], [['onFeedState', ['live']]]],
    ['onData (a trade)', (o) => o.onData(tradeMessage('KXT-1')), ['recorder.onTrade', 'hub.onData'], [['onTrade', [{ ticker: 'KXT-1', tradeId: 'trade-1', yesPrice: 4300, count: 2, takerSide: 'yes', ts: 1_700_000_000, tsMs: 1_700_000_000_123 }]]]],
    ['onBook', (o) => o.onBook('KXT-1'), ['recorder.bookChanged', 'hub.onBook'], [['bookChanged', ['KXT-1']]]],
    ['onMissedTrades', (o) => o.onMissedTrades(), ['recorder.onMissedTrades', 'hub.refreshBars'], [['onMissedTrades', []]]],
    ['onWatch', (o) => o.onWatch('KXT-1', 'book', false), ['recorder.onWatch'], [['onWatch', ['KXT-1', 'book', false]]]],
    ['onTradesConfirmed', (o) => o.onTradesConfirmed('KXT-1'), ['recorder.onTradesConfirmed'], [['onTradesConfirmed', ['KXT-1']]]],
    ['onSessionEnd', (o) => o.onSessionEnd(1234), ['recorder.onSessionEnd'], [['onSessionEnd', [1234]]]],
    ['onRefused', (o) => o.onRefused('KXT-1'), ['recorder.onRefusedTrades'], [['onRefusedTrades', ['KXT-1']]]],
  ];

  it.each(cases)('%s goes to the recorder first, then the hub, with what the feed said', (_name, fire, order, calls) => {
    const h = harness({ storeApi: fakeStore().api });
    trackHub(h.wiring);
    spy.order.length = 0;
    fire(lastFeed().options);
    expect(spy.order).toEqual(order);
    expect(lastRec().calls).toEqual(calls);
  });

  it('keeps a message that is not a trade from the recorder, and gives it to the hub', () => {
    const h = harness({ storeApi: fakeStore().api });
    trackHub(h.wiring);
    spy.order.length = 0;
    lastFeed().options.onData({ ...tradeMessage('KXT-1'), kind: 'ticker' });
    expect(spy.order).toEqual(['hub.onData']);
    expect(callNames()).toEqual([]);
  });

  it('gives the hub what it is owed when the recorder throws, and says so once, in a fixed phrase', () => {
    const h = harness({ storeApi: fakeStore().api });
    trackHub(h.wiring);
    spy.throwRecorder = true;
    spy.order.length = 0;
    const o = lastFeed().options;
    expect(() => {
      o.onState('live', 'ok');
      o.onData(tradeMessage(SECRET));
      o.onBook(SECRET);
      o.onMissedTrades();
      o.onWatch(SECRET, 'trades', true);
      o.onTradesConfirmed(SECRET);
      o.onSessionEnd(1);
      o.onRefused(SECRET);
    }).not.toThrow();
    expect(spy.order.filter((x) => x.startsWith('hub.'))).toEqual(['hub.onFeed', 'hub.onData', 'hub.onBook', 'hub.refreshBars']);
    expect(h.logs.filter((l) => l === 'recorder: a call failed')).toHaveLength(1);
  });

  it('puts no ticker in any line the wiring writes, in the log or to main', async () => {
    const h = harness({ storeApi: fakeStore().api, autoReady: true });
    spy.throwRecorder = true;
    const o = lastFeed().options;
    o.onData(tradeMessage(SECRET));
    o.onBook(SECRET);
    o.onWatch(SECRET, 'trades', true);
    h.wiring.onRecorded([SECRET]);
    h.wiring.stopSync();
    await h.wiring.stopRecorder();
    await h.wiring.stop();
    expect(h.logs.length).toBeGreaterThan(0);
    for (const line of [...h.logs, ...diagnostics(h)]) expect(line).not.toContain(SECRET);
  });
});

describe('the derived recorder: the shutdown', () => {
  it('is told a quit has begun before the feed stops, and before the hub', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.stopSync();
    h.wiring.stopSync();
    // The feed's own stop tells its state to the recorder (which ignores it once the quit has begun) before the hub stops.
    expect(spy.order).toEqual(['recorder.beginShutdown', 'feed.stop', 'recorder.onFeedState', 'private.stop', 'hub.stop']);
  });

  it('stopRecorder waits for the recorder\'s stop, and runs it once however often it is asked', async () => {
    let release!: () => void;
    spy.recorderStopGate = new Promise<void>((r) => (release = r));
    const h = harness({ storeApi: fakeStore().api });
    let done = false;
    const first = h.wiring.stopRecorder().then(() => (done = true));
    const second = h.wiring.stopRecorder();
    await flush();
    expect(done).toBe(false);
    expect(spy.order).toEqual(['recorder.stop.begin']);
    release();
    await Promise.all([first, second]);
    expect(done).toBe(true);
    await h.wiring.stopRecorder();
    expect(spy.order.filter((x) => x === 'recorder.stop.begin')).toHaveLength(1);
    expect(spy.order).toContain('recorder.stop.end');
  });

  it('stopRecorder never rejects when the recorder cannot stop, and says so in a fixed phrase', async () => {
    spy.recorderStopGate = Promise.reject(new Error('recorder ' + SECRET));
    spy.recorderStopGate.catch(() => undefined);
    const h = harness({ storeApi: fakeStore().api });
    await expect(h.wiring.stopRecorder()).resolves.toBeUndefined();
    expect(h.logs).toContain('recorder: stop failed');
    for (const line of h.logs) expect(line).not.toContain(SECRET);
  });

  it('stopRecorder is not part of stop(), which the core runs apart', async () => {
    const h = harness({ storeApi: fakeStore().api, autoReady: true });
    await flush();
    await h.wiring.stop();
    expect(spy.order).not.toContain('recorder.stop.begin');
  });
});

describe('the derived recorder, end to end with a real store', () => {
  it('records a flagged market\'s trades into the store, and closes its spans as a shutdown', async () => {
    spy.on = false;
    const store = await MarketDataStore.open(marketDataDir(tmp.dir, 'production'), 'production');
    const logs: string[] = [];
    const wiring = startLive({ environment: 'production', dataDir: tmp.dir, synthetic: true, storeApi: asyncApi(store), log: (l) => logs.push(l), toMain: () => undefined });
    try {
      wiring.setReadKey(makeKey(ID_A));
      wiring.onRecorded([TICKER]);
      wiring.storageReady();
      await until(() => store.getTrades(TICKER, 0, 2e9, 1000).length > 0, 'a trade of the flagged market in the store', 8000);
      // The book the recorder reads from the feed reaches the store too (a snapshot cannot be fetched again).
      await until(() => store.getBookSnapshots(TICKER, 0, 2e9, 1000).length > 0, 'a book snapshot of the flagged market in the store', 8000);
    } finally {
      wiring.stopSync();
      await wiring.stopRecorder();
      await wiring.stop();
    }
    try {
      const spans = store.getSpans(TICKER, 0, 2e9);
      expect(spans.length).toBeGreaterThan(0);
      expect(spans.every((s) => s.endTs !== null)).toBe(true);
      expect(spans.some((s) => s.endReason === 'shutdown')).toBe(true);
      const snapshots = store.getBookSnapshots(TICKER, 0, 2e9, 1000);
      expect(snapshots.length).toBeGreaterThan(0);
      expect(snapshots.some((r) => r.bids.length > 0 || r.asks.length > 0)).toBe(true);
      for (const line of logs) expect(line).not.toContain(TICKER);
    } finally {
      store.close();
    }
  });
});

describe('privateSilentMs (step 9c-ii)', () => {
  it('follows the private feed\'s silentMs: undefined, then a number, whatever the feed\'s own state is', () => {
    const h = harness();
    expect(h.wiring.privateSilentMs()).toBeUndefined();
    h.privs[0]!.silent = 1234;
    expect(h.wiring.privateSilentMs()).toBe(1234);
    h.privs[0]!.silent = 0;
    expect(h.wiring.privateSilentMs()).toBe(0);
    h.privs[0]!.silent = undefined;
    expect(h.wiring.privateSilentMs()).toBeUndefined();
  });

  it.each([['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY], ['-Infinity', Number.NEGATIVE_INFINITY], ['a string', '1234'], ['null', null], ['an object', {}]])(
    'is undefined when the feed gives %s, which is not a finite number',
    (_name, value) => {
      const h = harness();
      h.privs[0]!.silent = value;
      expect(h.wiring.privateSilentMs()).toBeUndefined();
    },
  );

  it('is undefined when the private feed throws when asked, and it does not throw', () => {
    const h = harness();
    h.privs[0]!.silent = 500;
    h.privs[0]!.throwSilentMs = true;
    expect(() => h.wiring.privateSilentMs()).not.toThrow();
    expect(h.wiring.privateSilentMs()).toBeUndefined();
    h.privs[0]!.throwSilentMs = false;
    expect(h.wiring.privateSilentMs()).toBe(500); // asked afresh each time
  });

  it('is undefined when there is no private feed (it could not be built)', () => {
    const h = harness({ throwPrivate: true });
    expect(h.privs).toHaveLength(0);
    expect(h.wiring.privateSilentMs()).toBeUndefined();
  });

  it('is undefined once the wiring is stopped, whatever the feed says (even one that cannot stop)', () => {
    const h = harness();
    h.privs[0]!.silent = 800;
    h.privs[0]!.throwStop = true;
    expect(h.wiring.privateSilentMs()).toBe(800);
    h.wiring.stopSync();
    expect(h.privs[0]!.silent).toBe(800); // the stand-in still reports it
    expect(h.wiring.privateSilentMs()).toBeUndefined();
  });

  it('does not follow the public feed', () => {
    const h = harness();
    lastFeed().options.onState('live', 'ok');
    expect(h.wiring.privateSilentMs()).toBeUndefined();
  });
});

describe('recordRest (step 10b)', () => {
  const LINE: RestLine = { atMs: 1_700_000_000_000, method: 'GET', path: '/trade-api/v2/portfolio/positions', status: 200, m: '{"market_positions":[]}', ms: 12 };

  it("gives the line, unchanged, to the private raw recorder and to no other", () => {
    const h = harness();
    h.wiring.recordRest(LINE);
    expect(lastPrivRaw().rests).toEqual([LINE]);
    expect(lastPrivRaw().rests[0]).toBe(LINE);
    expect(lastRaw().rests).toEqual([]);
    h.wiring.recordRest({ ...LINE, atMs: LINE.atMs + 1 });
    expect(lastPrivRaw().rests).toHaveLength(2);
  });

  it('drops the line when there is no private raw recorder (the private feed could not be built), without throwing', () => {
    const h = harness({ throwPrivate: true });
    expect(spy.raws.some((r) => r.options.stream === 'private')).toBe(false);
    expect(() => h.wiring.recordRest(LINE)).not.toThrow();
    expect(spy.raws.every((r) => r.rests.length === 0)).toBe(true);
  });

  it('drops the line when the private raw recorder could not be built, without throwing', () => {
    spy.throwPrivateRaw = true;
    const h = harness();
    expect(() => h.wiring.recordRest(LINE)).not.toThrow();
    expect(spy.raws.every((r) => r.rests.length === 0)).toBe(true);
  });

  it("still gives a line to the private recorder after stopSync and after the full stop: whether it is written is the recorder's to decide, not the wiring's", async () => {
    const h = harness({ autoReady: true });
    h.wiring.recordRest(LINE);
    h.wiring.stopSync();
    expect(() => h.wiring.recordRest(LINE)).not.toThrow();
    expect(lastPrivRaw().rests).toHaveLength(2);
    expect(lastRaw().rests).toEqual([]);
    await h.wiring.stop();
    expect(() => h.wiring.recordRest(LINE)).not.toThrow();
    expect(lastPrivRaw().rests).toHaveLength(3);
    expect(lastRaw().rests).toEqual([]);
  });

  it('writes a line answered between stopSync and the private recorder stopping, and not one after it stopped (the real recorder)', async () => {
    spy.on = false;
    const wiring = startLive({ environment: 'production', dataDir: tmp.dir, synthetic: true, log: () => undefined, toMain: () => undefined });
    const at = (n: number): RestLine => ({ ...LINE, path: `/trade-api/v2/portfolio/positions?n=${n}` });
    let stopping: Promise<void> | undefined;
    try {
      wiring.recordRest(at(1)); // before the shutdown
      wiring.stopSync(); // the shutdown's first step: the feed and the hub stop, the recorder has not
      wiring.recordRest(at(2)); // answered in between: written
      stopping = wiring.stop(); // the recorders stop
      wiring.recordRest(at(3)); // after the recorder stopped: refused by the recorder
    } finally {
      await (stopping ?? wiring.stop());
    }
    const rawDir = path.join(tmp.dir, 'production', 'raw');
    const written: string[] = [];
    for (const file of (await readdir(rawDir)).filter((f) => f.endsWith('.private.jsonl')).sort()) {
      const text = await readFile(path.join(rawDir, file), 'utf8');
      for (const line of text.split('\n').filter((l) => l.length > 0)) {
        const parsed = JSON.parse(line) as { k: string; path?: string };
        if (parsed.k === 'rest') written.push(parsed.path!);
      }
    }
    expect(written).toEqual([at(1).path, at(2).path]);
  });

  it('never throws, even when the recorder does, and the next line still goes through', () => {
    const h = harness();
    spy.throwRest = true;
    expect(() => h.wiring.recordRest(LINE)).not.toThrow();
    spy.throwRest = false;
    h.wiring.recordRest(LINE);
    expect(lastPrivRaw().rests).toHaveLength(2); // the first was handed over (and refused), the second went through
  });

  it('says nothing to the log or to main', () => {
    const h = harness();
    const logsBefore = h.logs.length;
    const sentBefore = h.sent.length;
    spy.throwRest = true;
    h.wiring.recordRest(LINE);
    expect(h.logs).toHaveLength(logsBefore);
    expect(h.sent).toHaveLength(sentBefore);
  });
});

// The window's subscription messages (KaDesk's decision 66): handed to the private raw recorder as a `page` line, beside `recordRest`.
describe('recordPage (KaDesk\'s decision 66)', () => {
  const MSG = '{"type":"event-subscribe","id":4,"eventTicker":"KXE-1","record":false}';

  it('gives the text, unchanged, to the private raw recorder and to no other', () => {
    const h = harness();
    h.wiring.recordPage(MSG);
    expect(lastPrivRaw().pages).toEqual([MSG]);
    expect(lastRaw().pages).toEqual([]);
  });

  it('drops the line when there is no private raw recorder, without throwing', () => {
    const h = harness({ throwPrivate: true });
    expect(() => h.wiring.recordPage(MSG)).not.toThrow();
    expect(spy.raws.every((r) => r.pages.length === 0)).toBe(true);
  });

  it('never throws, even when the recorder does, and says nothing to the log or to main', () => {
    const h = harness();
    const logsBefore = h.logs.length;
    const sentBefore = h.sent.length;
    spy.throwPage = true;
    expect(() => h.wiring.recordPage(MSG)).not.toThrow();
    expect(h.logs).toHaveLength(logsBefore);
    expect(h.sent).toHaveLength(sentBefore);
  });

  it('is written to the private file and not the public one, and not after the recorder stopped (the real recorder)', async () => {
    spy.on = false;
    const wiring = startLive({ environment: 'production', dataDir: tmp.dir, synthetic: true, log: () => undefined, toMain: () => undefined });
    let stopping: Promise<void> | undefined;
    try {
      wiring.recordPage('{"type":"account-subscribe","id":1}');
      wiring.stopSync();
      wiring.recordPage('{"type":"account-subscribe","id":2}'); // between stopSync and the recorder's stop: written
      stopping = wiring.stop();
      wiring.recordPage('{"type":"account-subscribe","id":3}'); // after the recorder stopped: refused by the recorder
    } finally {
      await (stopping ?? wiring.stop());
    }
    const rawDir = path.join(tmp.dir, 'production', 'raw');
    const pagesIn = async (suffix: string): Promise<string[]> => {
      const got: string[] = [];
      for (const file of (await readdir(rawDir)).filter((f) => f.endsWith(suffix)).sort()) {
        for (const line of (await readFile(path.join(rawDir, file), 'utf8')).split(String.fromCharCode(10)).filter((l) => l.length > 0)) {
          const parsed = JSON.parse(line) as { k: string; m?: string };
          if (parsed.k === 'page') got.push(parsed.m!);
        }
      }
      return got;
    };
    expect(await pagesIn('.private.jsonl')).toEqual(['{"type":"account-subscribe","id":1}', '{"type":"account-subscribe","id":2}']);
    expect(await pagesIn('.public.jsonl')).toEqual([]);
  });
});

describe('watchBook (step 9c-ii)', () => {
  it('watches the market\'s book on the live feed, kept but not recorded', () => {
    const h = harness();
    h.wiring.watchBook(TICKER);
    expect(lastFeed().watched).toEqual([{ ticker: TICKER, opts: { book: true, record: false } }]);
  });

  it('tells the derived recorder nothing about a market watched only for the gateway (it is not recorded)', () => {
    const h = harness({ storeApi: fakeStore().api });
    h.wiring.watchBook(TICKER);
    expect(lastRec().calls.filter((c) => c[0] === 'onWatch')).toEqual([]);
    expect(lastRec().recording.has(TICKER)).toBe(false);
  });

  it('lets go when the returned function is called, once: a second call does nothing', () => {
    const h = harness();
    const release = h.wiring.watchBook(TICKER);
    expect(lastFeed().released).toEqual([]);
    release();
    expect(lastFeed().released).toEqual([TICKER]);
    release();
    release();
    expect(lastFeed().released).toEqual([TICKER]);
  });

  it('keeps each watch apart: letting go of one lets go of one', () => {
    const h = harness();
    const a = h.wiring.watchBook(TICKER);
    const b = h.wiring.watchBook(TICKER);
    expect(lastFeed().watched).toHaveLength(2);
    a();
    a();
    expect(lastFeed().released).toEqual([TICKER]);
    b();
    expect(lastFeed().released).toEqual([TICKER, TICKER]);
  });

  it('swallows a release that throws, and does not try it a second time', () => {
    const h = harness();
    const release = h.wiring.watchBook(TICKER);
    spy.throwRelease = true;
    expect(() => release()).not.toThrow();
    expect(() => release()).not.toThrow();
    expect(lastFeed().released).toEqual([TICKER]);
  });

  it('after the stop, watches nothing and returns a function that does nothing', () => {
    const h = harness();
    h.wiring.stopSync();
    const release = h.wiring.watchBook(TICKER);
    expect(lastFeed().watched).toEqual([]);
    expect(() => release()).not.toThrow();
    expect(lastFeed().released).toEqual([]);
  });

  it('lets go without a throw when the wiring was stopped after the watch was made', () => {
    const h = harness();
    const release = h.wiring.watchBook(TICKER);
    h.wiring.stopSync();
    expect(() => release()).not.toThrow();
    expect(() => release()).not.toThrow();
  });

  it('survives a watch the feed refuses: a no-op comes back, a fixed phrase is logged, and the market is not named', () => {
    const h = harness();
    spy.throwWatch = true;
    let release: (() => void) | undefined;
    expect(() => (release = h.wiring.watchBook(SECRET))).not.toThrow();
    expect(h.logs.filter((l) => l === 'live feed: a book could not be watched')).toHaveLength(1);
    expect(() => release!()).not.toThrow();
    expect(lastFeed().released).toEqual([]);
    for (const line of [...h.logs, ...diagnostics(h)]) expect(line).not.toContain(SECRET);
    spy.throwWatch = false;
    h.wiring.watchBook(SECRET); // and a later watch works
    expect(lastFeed().watched).toEqual([{ ticker: SECRET, opts: { book: true, record: false } }]);
  });
});

describe('bookForOrders (step 9c-ii)', () => {
  const level = (price: number, qty = 5) => ({ price, qty });

  it('is undefined for a market whose book is not watched', () => {
    const h = harness();
    expect(h.wiring.bookForOrders(TICKER)).toBeUndefined();
    h.wiring.watchBook(TICKER);
    expect(h.wiring.bookForOrders('KXOTHER-1')).toBeUndefined(); // another market's
  });

  it('gives an unreliable book with no prices before its snapshot, and a feed that is not live and has not been heard', () => {
    const h = harness();
    h.wiring.watchBook(TICKER);
    expect(h.wiring.bookForOrders(TICKER)).toEqual({ feedLive: false, silentMs: undefined, reliable: false, bestBid: null, bestAsk: null });
  });

  it('reads the book with one level, which is all the best prices need', () => {
    const h = harness();
    h.wiring.watchBook(TICKER);
    h.wiring.bookForOrders(TICKER);
    expect(lastFeed().bookCalls).toEqual([[TICKER, 1]]);
  });

  it('gives the best prices as plain numbers in $0.0001 units', () => {
    const h = harness();
    spy.books.set(TICKER, { bids: [level(4300)], asks: [level(4600)], bestBid: level(4300), bestAsk: level(4600) });
    expect(h.wiring.bookForOrders(TICKER)).toEqual({ feedLive: false, silentMs: undefined, reliable: true, bestBid: 4300, bestAsk: 4600 });
    const b = h.wiring.bookForOrders(TICKER)!;
    expect(typeof b.bestBid).toBe('number');
    expect(typeof b.bestAsk).toBe('number');
  });

  it('gives null for an empty side, each side on its own', () => {
    const h = harness();
    spy.books.set(TICKER, { bids: [level(4300)], asks: [], bestBid: level(4300), bestAsk: null });
    expect(h.wiring.bookForOrders(TICKER)).toMatchObject({ bestBid: 4300, bestAsk: null });
    spy.books.set(TICKER, { bids: [], asks: [level(4600)], bestBid: null, bestAsk: level(4600) });
    expect(h.wiring.bookForOrders(TICKER)).toMatchObject({ bestBid: null, bestAsk: 4600 });
    spy.books.set(TICKER, { bids: [], asks: [] });
    expect(h.wiring.bookForOrders(TICKER)).toMatchObject({ reliable: true, bestBid: null, bestAsk: null });
  });

  it('passes on the feed\'s own word on whether the book is reliable', () => {
    const h = harness();
    spy.books.set(TICKER, { bids: [level(4300)], asks: [level(4600)], bestBid: level(4300), bestAsk: level(4600), reliable: false });
    expect(h.wiring.bookForOrders(TICKER)).toMatchObject({ reliable: false, bestBid: 4300, bestAsk: 4600 });
  });

  it('gives a book that is not live when reading the book throws, and does not throw', () => {
    const h = harness();
    h.wiring.watchBook(TICKER);
    spy.throwBookOf = true;
    expect(() => h.wiring.bookForOrders(TICKER)).not.toThrow();
    const b = h.wiring.bookForOrders(TICKER);
    expect(b).toEqual({ feedLive: false, silentMs: undefined, reliable: false, bestBid: null, bestAsk: null });
    expect(b?.feedLive).toBe(false);
    expect(b?.silentMs).toBeUndefined();
    expect(b?.reliable).toBe(false);
    expect(b?.bestBid).toBeNull();
    expect(b?.bestAsk).toBeNull();
    spy.throwBookOf = false;
    expect(h.wiring.bookForOrders(TICKER)).toBeDefined(); // asked afresh each time
  });

  it('gives a frozen not-live book when reading the book throws, so changing one result cannot change the next', () => {
    const h = harness();
    h.wiring.watchBook(TICKER);
    spy.throwBookOf = true;
    const first = h.wiring.bookForOrders(TICKER) as unknown as Record<string, unknown>;
    expect(Object.isFrozen(first)).toBe(true);
    try {
      first.feedLive = true;
      first.reliable = true;
      first.silentMs = 0;
      first.bestBid = 4300;
      first.bestAsk = 4600;
    } catch {
      // a frozen object refuses the change by throwing in strict mode
    }
    const second = h.wiring.bookForOrders(TICKER);
    expect(second).toEqual({ feedLive: false, silentMs: undefined, reliable: false, bestBid: null, bestAsk: null });
    expect(Object.isFrozen(second)).toBe(true);
  });

  it('gives the same not-live book when reading how long the feed has been silent throws', () => {
    const h = harness();
    h.wiring.watchBook(TICKER);
    spy.books.set(TICKER, { bids: [level(4300)], asks: [level(4600)], bestBid: level(4300), bestAsk: level(4600) });
    spy.throwFeedSilentMs = true;
    expect(() => h.wiring.bookForOrders(TICKER)).not.toThrow();
    expect(h.wiring.bookForOrders(TICKER)).toEqual({ feedLive: false, silentMs: undefined, reliable: false, bestBid: null, bestAsk: null });
    spy.throwFeedSilentMs = false;
    expect(h.wiring.bookForOrders(TICKER)).toMatchObject({ reliable: true, bestBid: 4300, bestAsk: 4600 });
  });

  it('is undefined once the wiring is stopped, although the book is still watched', () => {
    const h = harness();
    h.wiring.watchBook(TICKER);
    spy.books.set(TICKER, { bids: [level(4300)], asks: [level(4600)], bestBid: level(4300), bestAsk: level(4600) });
    expect(h.wiring.bookForOrders(TICKER)).toBeDefined();
    h.wiring.stopSync();
    expect(h.wiring.bookForOrders(TICKER)).toBeUndefined();
  });
});

describe('a simulated run: the gateway\'s book and silence, end to end', () => {
  it('gives a reliable book and the numbers of a live feed, and nothing after the stop', async () => {
    spy.on = false;
    const wiring = startLive({ environment: 'production', dataDir: tmp.dir, synthetic: true, log: () => undefined, toMain: () => undefined });
    let release: (() => void) | undefined;
    try {
      release = wiring.watchBook(TICKER); // before any key: held until the feed is live
      expect(wiring.bookForOrders(TICKER)).toMatchObject({ feedLive: false, silentMs: undefined, reliable: false, bestBid: null, bestAsk: null });
      expect(wiring.privateSilentMs()).toBeUndefined();
      wiring.setReadKey(makeKey(ID_A));
      await until(() => wiring.bookForOrders(TICKER)?.reliable === true, 'a reliable book', 8000);
      const b = wiring.bookForOrders(TICKER)!;
      expect(b.feedLive).toBe(true);
      expect(typeof b.silentMs).toBe('number');
      expect(b.silentMs!).toBeGreaterThanOrEqual(0);
      expect(b.silentMs!).toBeLessThan(5000); // the synthetic Kalshi pings and sends, so it has been heard lately
      for (const side of [b.bestBid, b.bestAsk]) expect(side === null || Number.isInteger(side)).toBe(true);
      expect(b.bestBid !== null || b.bestAsk !== null).toBe(true);
      if (b.bestBid !== null && b.bestAsk !== null) expect(b.bestBid).toBeLessThan(b.bestAsk);
      // The private feed's silence, as the gateway reads it.
      await until(() => wiring.privateLive(), 'the private feed to be live', 8000);
      await until(() => typeof wiring.privateSilentMs() === 'number', 'the private feed\'s silence', 2000);
      const quiet = wiring.privateSilentMs()!;
      expect(Number.isFinite(quiet)).toBe(true);
      expect(quiet).toBeGreaterThanOrEqual(0);
      expect(quiet).toBeLessThan(5000);
    } finally {
      release?.();
      wiring.stopSync();
      await wiring.stop();
    }
    expect(wiring.bookForOrders(TICKER)).toBeUndefined();
    expect(wiring.privateSilentMs()).toBeUndefined();
  });
});
