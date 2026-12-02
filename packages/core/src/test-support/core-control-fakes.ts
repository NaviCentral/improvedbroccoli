/**
 * The recording fakes of the core's wiring tests (decision 48): each stands in for one part of `CoreDeps` and records what the core gave it
 * and asked of it, in order, with switches a test sets to make a call throw, reject or hang. A test file builds fresh ones in its `beforeEach`
 * and passes them over the harness's inert defaults (`coreDeps` in `core-control-harness.ts`).
 */
import type { AccountViewService } from '../account/account-view';
import type { CatalogWiring } from '../catalog-wiring';
import type { CoreDeps } from '../core-control';
import type { RestLine } from '../kalshi/rest-recorder';
import type { SyntheticKalshi } from '../kalshi/synthetic';
import type { LiveWiring, PrivateEvent } from '../live-wiring';

/** What the stand-in live module was asked, in order, across all its calls. */
export interface FakeLive {
  started: Parameters<NonNullable<CoreDeps['startLive']>>[0][];
  calls: string[];
  readKeys: unknown[];
  feedListeners: number;
  feedListenersEnded: number;
  hubSubscribes: number[];
  /** What `stop` does; a test makes it slow or never-ending. */
  stopImpl: () => Promise<void>;
  /** Makes `startLive` throw. */
  failStart: boolean;
  /** Makes `stopSync` throw. */
  throwOnStopSync: boolean;
  /** Makes `setReadKey` throw with the key in its message. */
  throwOnSetReadKey: boolean;
  /** Makes the hub's `onFeedState` throw, so building a data channel with the hub fails (a step of `init` after the module started). */
  throwOnFeedListen: boolean;
  /** How many feed listeners had ended (channels closed) when `stopSync` ran. */
  endedAtStopSync: number | undefined;
  /** What the derived recorder's side was told: `storageReady` calls, the settings, the recorded tickers; and how often its recorder was stopped. */
  storageReadyCalls: number;
  settingsGiven: { settings: unknown; notice: unknown }[];
  recordedGiven: string[][];
  recorderStops: number;
  /** What `stopRecorder` does; a test makes it slow or never-ending. */
  stopRecorderImpl: () => Promise<void>;
  /** Makes `onSettings` and `onRecorded` throw. */
  throwOnForward: boolean;
  /** What `simulatedRest` resolves to (a test holds it back or makes it fail); and how often it was asked. */
  simulatedRestImpl: () => Promise<SyntheticKalshi | undefined>;
  simulatedRestCalls: number;
  /** The private feed's listeners, and how many keys the feed had been given when each registered. */
  privateListeners: ((e: PrivateEvent) => void | Promise<void>)[];
  readKeysAtPrivateListen: number[];
  /** Makes `onPrivate` throw. */
  throwOnPrivateListen: boolean;
  /** Makes `onPrivate` throw only once this many listeners are registered (the later ones fail, the earlier ones keep working). */
  privateListenFailsFrom?: number;
  /** What `privateLive()` answers. */
  privateLiveNow: boolean;
  /** The REST lines `recordRest` was given, in order (step 10b). */
  restLines: RestLine[];
  /** The text of each subscription message `recordPage` was given, in order (KaDesk's decision 66), and whether it throws. */
  pageLines: string[];
  throwOnPage: boolean;
  start: NonNullable<CoreDeps['startLive']>;
}

export function makeFakeLive(): FakeLive {
  const f: FakeLive = {
    started: [],
    calls: [],
    readKeys: [],
    feedListeners: 0,
    feedListenersEnded: 0,
    hubSubscribes: [],
    stopImpl: async () => undefined,
    failStart: false,
    throwOnStopSync: false,
    throwOnSetReadKey: false,
    throwOnFeedListen: false,
    endedAtStopSync: undefined,
    storageReadyCalls: 0,
    settingsGiven: [],
    recordedGiven: [],
    recorderStops: 0,
    stopRecorderImpl: async () => undefined,
    throwOnForward: false,
    simulatedRestImpl: async () => undefined,
    simulatedRestCalls: 0,
    privateListeners: [],
    readKeysAtPrivateListen: [],
    throwOnPrivateListen: false,
    privateLiveNow: false,
    restLines: [],
    pageLines: [],
    throwOnPage: false,
    start: (o) => {
      if (f.failStart) throw new Error('C:\\Users\\someone\\secret\\raw.jsonl is locked');
      f.started.push(o);
      const wiring = {
        hub: {
          subscribe: (id: number) => {
            f.hubSubscribes.push(id);
            return () => undefined;
          },
          onFeedState: () => {
            if (f.throwOnFeedListen) throw new Error('listen failed');
            f.feedListeners += 1;
            return () => {
              f.feedListenersEnded += 1;
            };
          },
        },
        setReadKey: (read: unknown) => {
          f.calls.push('setReadKey');
          f.readKeys.push(read);
          if (f.throwOnSetReadKey) throw new Error(`bad key ${JSON.stringify(read)}`);
        },
        resume: () => {
          f.calls.push('resume');
        },
        stopSync: () => {
          f.calls.push('stopSync');
          f.endedAtStopSync = f.feedListenersEnded;
          if (f.throwOnStopSync) throw new Error('stopSync failed');
        },
        stop: () => {
          f.calls.push('stop');
          return f.stopImpl();
        },
        storageReady: () => {
          f.storageReadyCalls += 1;
        },
        onSettings: (settings: unknown, notice: unknown) => {
          f.settingsGiven.push({ settings, notice });
          if (f.throwOnForward) throw new Error('settings failed');
        },
        onRecorded: (tickers: string[]) => {
          f.recordedGiven.push(tickers);
          if (f.throwOnForward) throw new Error('recorded failed');
        },
        stopRecorder: () => {
          f.recorderStops += 1;
          return f.stopRecorderImpl();
        },
        simulatedRest: () => {
          f.simulatedRestCalls += 1;
          return f.simulatedRestImpl();
        },
        // The private feed's surface: the ledger and the account reads listen to it.
        privateLive: () => f.privateLiveNow,
        recordRest: (line: RestLine) => {
          f.restLines.push(line);
        },
        recordPage: (message: string) => {
          f.pageLines.push(message);
          if (f.throwOnPage) throw new Error('SECRET page');
        },
        onPrivate: (listener: (e: PrivateEvent) => void | Promise<void>) => {
          if (f.throwOnPrivateListen) throw new Error('listen failed');
          if (f.privateListenFailsFrom !== undefined && f.privateListeners.length >= f.privateListenFailsFrom) throw new Error('listen failed');
          f.privateListeners.push(listener);
          f.readKeysAtPrivateListen.push(f.readKeys.length);
          return () => undefined;
        },
      };
      return wiring as unknown as LiveWiring;
    },
  };
  return f;
}

/** What the stand-ins for the REST client's builder and the catalog's start were given and asked, in order. */
export interface FakeCatalog {
  restCalls: Parameters<NonNullable<CoreDeps['createKalshiRest']>>[0][];
  starts: Parameters<NonNullable<CoreDeps['startCatalog']>>[0][];
  /** The catalog's own calls, and whatever else a test records in the same list to see the order. */
  calls: string[];
  statusSubscribes: number[];
  /** Makes the builder throw (with a ticker in its message), or `startCatalog` throw, or `storageReady` / `stopSync` throw, or `stop` reject. */
  throwOnRest: boolean;
  throwOnStart: boolean;
  throwOnStorageReady: boolean;
  throwOnStopSync: boolean;
  /** What `stop` does; a test makes it slow or never-ending. */
  stopImpl: () => Promise<void>;
  createRest: NonNullable<CoreDeps['createKalshiRest']>;
  start: NonNullable<CoreDeps['startCatalog']>;
}

export const REST_CLIENT = { sentinel: 'the REST client' };
export const MARKET_READS = { sentinel: 'the market reads' };
export const REST_LIMITER = { sentinel: 'the read limiter' };

/** What the stand-in for the account view's builder was given, and the services it built, in order (step 14). */
export interface FakeAccountView {
  builds: Parameters<NonNullable<CoreDeps['createAccountView']>>[0][];
  services: AccountViewService[];
  stops: number;
  /** Called at each `stop`, first (a test records the order against other stops). */
  onStop?: () => void;
  /** Makes the builder throw, or a stop throw (with a ticker in its message). */
  throwOnBuild: boolean;
  throwOnStop: boolean;
  create: NonNullable<CoreDeps['createAccountView']>;
}

export function makeFakeAccountView(): FakeAccountView {
  const f: FakeAccountView = {
    builds: [],
    services: [],
    stops: 0,
    throwOnBuild: false,
    throwOnStop: false,
    create: (o) => {
      if (f.throwOnBuild) throw new Error('no account view for KXSECRET-1');
      f.builds.push(o);
      const s: AccountViewService = {
        subscribe: () => () => undefined,
        stop: () => {
          f.onStop?.();
          f.stops += 1;
          if (f.throwOnStop) throw new Error('stop failed for KXSECRET-1');
        },
      };
      f.services.push(s);
      return s;
    },
  };
  return f;
}

export function makeFakeCatalog(): FakeCatalog {
  const f: FakeCatalog = {
    restCalls: [],
    starts: [],
    calls: [],
    statusSubscribes: [],
    throwOnRest: false,
    throwOnStart: false,
    throwOnStorageReady: false,
    throwOnStopSync: false,
    stopImpl: async () => undefined,
    // Like the real builder: a simulated run without the simulated Kalshi's fake is refused, never given a real address.
    createRest: (o) => {
      f.restCalls.push(o);
      if (f.throwOnRest || (o.synthetic && o.fake === undefined)) throw new Error('no REST for KXSECRET-1');
      return { client: REST_CLIENT as never, limiter: REST_LIMITER as never };
    },
    start: (o) => {
      if (f.throwOnStart) throw new Error('catalog for KXSECRET-1 failed');
      f.starts.push(o);
      const wiring: CatalogWiring = {
        services: () =>
          ({
            store: { catalogCategories: async () => [{ category: 'Politics', count: 1 }] },
            candles: {},
          }) as never,
        marketReads: () => MARKET_READS as never,
        status: {
          subscribe: (id) => {
            f.statusSubscribes.push(id);
            return () => undefined;
          },
        },
        storageReady: () => {
          f.calls.push('catalog storageReady');
          if (f.throwOnStorageReady) throw new Error('not ready for KXSECRET-1');
        },
        stopSync: () => {
          f.calls.push('catalog stopSync');
          if (f.throwOnStopSync) throw new Error('stopSync failed for KXSECRET-1');
        },
        stop: () => {
          f.calls.push('catalog stop');
          return f.stopImpl();
        },
      };
      return wiring;
    },
  };
  return f;
}
