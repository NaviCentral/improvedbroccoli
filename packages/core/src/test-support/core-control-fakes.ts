/**
 * The recording fakes of the core's wiring tests (decision 48): each stands in for one part of `CoreDeps` and records what the core gave it
 * and asked of it, in order, with switches a test sets to make a call throw, reject or hang. A test file builds fresh ones in its `beforeEach`
 * and passes them over the harness's inert defaults (`coreDeps` in `core-control-harness.ts`).
 */
import type { AccountViewService } from '../account/account-view';
import type { CatalogWiring } from '../catalog-wiring';
import type { CoreDeps } from '../core-control';
import type { Gateway } from '../gateway/gateway';
import type { OneActionClose } from '../gateway/one-action-close';
import type { RestLine } from '../kalshi/rest-recorder';
import type { SyntheticKalshi } from '../kalshi/synthetic';
import type { BookForOrders, LiveWiring, PrivateEvent } from '../live-wiring';
import type { TicketService } from '../ticket/ticket-service';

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
  /** What `privateSilentMs()` answers. */
  privateSilentNow: number | undefined;
  /** What `bookForOrders(ticker)` answers, by ticker (absent: undefined), and the tickers it was asked about. */
  books: Record<string, BookForOrders | undefined>;
  bookAsked: string[];
  /** The tickers `watchBook` was given, in order; how many releases were called; and a record of watches and releases in order. */
  watched: string[];
  releases: number;
  /** The order path's REST lines `recordRest` was given, in order (step 10b). */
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
    privateSilentNow: undefined,
    books: {},
    bookAsked: [],
    watched: [],
    releases: 0,
    restLines: [],
    pageLines: [],
    throwOnPage: false,
    start: (o) => {
      if (f.failStart) throw new Error('C:\\Users\\someone\\secret\\raw.jsonl is locked');
      f.started.push(o);
      const wiring: LiveWiring = {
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
        } as unknown as LiveWiring['hub'],
        setReadKey: (read) => {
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
        onSettings: (settings, notice) => {
          f.settingsGiven.push({ settings, notice });
          if (f.throwOnForward) throw new Error('settings failed');
        },
        onRecorded: (tickers) => {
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
        // The private feed's surface: the ledger listens to it.
        privateLive: () => f.privateLiveNow,
        privateSilentMs: () => f.privateSilentNow,
        watchBook: (ticker) => {
          f.watched.push(ticker);
          return () => {
            f.releases += 1;
          };
        },
        bookForOrders: (ticker) => {
          f.bookAsked.push(ticker);
          return f.books[ticker];
        },
        recordRest: (line) => {
          f.restLines.push(line);
        },
        recordPage: (message) => {
          f.pageLines.push(message);
          if (f.throwOnPage) throw new Error('SECRET page');
        },
        onPrivate: (listener) => {
          if (f.throwOnPrivateListen) throw new Error('listen failed');
          if (f.privateListenFailsFrom !== undefined && f.privateListeners.length >= f.privateListenFailsFrom) throw new Error('listen failed');
          f.privateListeners.push(listener);
          f.readKeysAtPrivateListen.push(f.readKeys.length);
          return () => undefined;
        },
      };
      return wiring;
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
export const ORDER_CLIENT = { sentinel: 'the order client' };

export interface FakeWriter {
  stopped: number;
  throwOnStop: boolean;
  stop: () => void;
}
export interface FakeOrders {
  clients: Parameters<NonNullable<CoreDeps['createOrderClient']>>[0][];
  writers: FakeWriter[];
  writerOptions: Parameters<NonNullable<CoreDeps['createPriorityWriter']>>[0][];
  /** Makes the builder throw (with a ticker in its message). */
  throwOnClient: boolean;
  createClient: NonNullable<CoreDeps['createOrderClient']>;
  createWriter: NonNullable<CoreDeps['createPriorityWriter']>;
}

export function makeFakeOrders(): FakeOrders {
  const f: FakeOrders = {
    clients: [],
    writers: [],
    writerOptions: [],
    throwOnClient: false,
    createWriter: (o) => {
      f.writerOptions.push(o);
      const w: FakeWriter = {
        stopped: 0,
        throwOnStop: false,
        stop: () => {
          w.stopped += 1;
          if (w.throwOnStop) throw new Error('stop failed for KXSECRET-1');
        },
      };
      f.writers.push(w);
      return w as never;
    },
    createClient: (o) => {
      if (f.throwOnClient) throw new Error('no order client for KXSECRET-1');
      f.clients.push(o);
      return ORDER_CLIENT as never;
    },
  };
  return f;
}

/** What the stand-in for the order group's keeper was given and asked, in order. */
export interface FakeKeeper {
  builds: Parameters<NonNullable<CoreDeps['createGroupKeepers']>>[0][];
  /** The keeper's own calls, as `'name'` or `'name arg'`, in order. */
  calls: string[];
  updates: unknown[];
  saved: unknown[];
  /** Makes the builder throw; or makes `stop` or `onUpdate` throw (once). */
  throwOnBuild: boolean;
  throwOnStop: boolean;
  throwOnUpdateOnce: boolean;
  /** Makes `keysChanged` throw. */
  throwOnKeysChanged: boolean;
  /** Makes `capsChanged` throw. */
  throwOnCapsChanged: boolean;
  /** Called at each call of the keeper, before it is recorded (a test sees what else had happened by then). */
  onCall?: (call: string) => void;
  create: NonNullable<CoreDeps['createGroupKeepers']>;
}

export function makeFakeKeeper(): FakeKeeper {
  const f: FakeKeeper = {
    builds: [],
    calls: [],
    updates: [],
    saved: [],
    throwOnBuild: false,
    throwOnStop: false,
    throwOnUpdateOnce: false,
    throwOnKeysChanged: false,
    throwOnCapsChanged: false,
    create: (o) => {
      if (f.throwOnBuild) throw new Error('no keeper for KXSECRET-1');
      f.builds.push(o);
      const call = (name: string): void => {
        f.onCall?.(name);
        f.calls.push(name);
      };
      return {
        orderGroupId: () => undefined,
        orderGroupIds: () => [],
        isTripped: () => false,
        onSaved: (id) => {
          call('onSaved');
          f.saved.push(id);
        },
        onUpdate: (update) => {
          call('onUpdate');
          if (f.throwOnUpdateOnce) {
            f.throwOnUpdateOnce = false;
            throw new Error('update failed for KXSECRET-1');
          }
          f.updates.push(update);
        },
        onOrderRefused: () => undefined,
        keysChanged: () => {
          call('keysChanged');
          if (f.throwOnKeysChanged) throw new Error('keys changed failed for KXSECRET-1');
        },
        capsChanged: () => {
          call('capsChanged');
          if (f.throwOnCapsChanged) throw new Error('caps changed failed for KXSECRET-1');
        },
        stop: () => {
          call('stop');
          if (f.throwOnStop) throw new Error('stop failed for KXSECRET-1');
        },
      };
    },
  };
  return f;
}

/** What the stand-ins for the order gateway's builder were given and asked, in order. */
export interface FakeGateway {
  builds: Parameters<NonNullable<CoreDeps['createGateway']>>[0][];
  /** The gateways built, in order. */
  gateways: Gateway[];
  stops: number;
  /** Called at each `stop`, first (a test records the order against other stops). */
  onStop?: () => void;
  /** Makes the builder throw, or `stop` throw (with a ticker in its message). */
  throwOnBuild: boolean;
  throwOnStop: boolean;
  /** How many times each gateway's `lookUpOpen` was called (the stand-in's), and what it does (a test makes it throw or reject). */
  lookUpOpens: number;
  lookUpOpenImpl: () => Promise<void>;
  create: NonNullable<CoreDeps['createGateway']>;
}

/** What the stand-in for the ticket service's builder was given, and the services it built, in order (ticket-i, KaDesk's decision 47). */
export interface FakeTicket {
  builds: Parameters<NonNullable<CoreDeps['createTicketService']>>[0][];
  services: TicketService[];
  stops: number;
  /** Called at each `stop`, first (a test records the order against other stops). */
  onStop?: () => void;
  /** Makes the builder throw, or a stop throw (with a ticker in its message). */
  throwOnBuild: boolean;
  throwOnStop: boolean;
  create: NonNullable<CoreDeps['createTicketService']>;
}

export function makeFakeTicket(): FakeTicket {
  const f: FakeTicket = {
    builds: [],
    services: [],
    stops: 0,
    throwOnBuild: false,
    throwOnStop: false,
    create: (o) => {
      if (f.throwOnBuild) throw new Error('no ticket for KXSECRET-1');
      f.builds.push(o);
      const s: TicketService = {
        preview: async () => ({ kind: 'unavailable', reason: 'stand-in' }),
        place: async () => ({ kind: 'unknown' }),
        take: async () => ({ kind: 'unknown' }),
        cancel: async () => ({ kind: 'not-confirmed' }),
        amend: async () => ({ kind: 'unknown' }),
        close: async () => ({ kind: 'blocked' }),
        putBack: async () => ({ kind: 'none' }),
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

/** What the stand-in for the one-action Close's builder was given, and what each Close it built was asked, in order (step 9e-iii). */
export interface FakeOneClose {
  builds: Parameters<NonNullable<CoreDeps['createOneActionClose']>>[0][];
  closes: OneActionClose[];
  stops: number;
  /** Called at each `stop`, first (a test records the order against other stops). */
  onStop?: () => void;
  /** Makes the builder throw, or a stop throw (with a ticker in its message). */
  throwOnBuild: boolean;
  throwOnStop: boolean;
  create: NonNullable<CoreDeps['createOneActionClose']>;
}

export function makeFakeOneClose(): FakeOneClose {
  const f: FakeOneClose = {
    builds: [],
    closes: [],
    stops: 0,
    throwOnBuild: false,
    throwOnStop: false,
    create: (o) => {
      if (f.throwOnBuild) throw new Error('no close for KXSECRET-1');
      f.builds.push(o);
      const c: OneActionClose = {
        close: async () => ({ kind: 'flat', fractionLeft: false }),
        putBack: async () => ({ kind: 'none' }),
        offered: () => 0,
        stop: () => {
          f.onStop?.();
          f.stops += 1;
          if (f.throwOnStop) throw new Error('stop failed for KXSECRET-1');
        },
      };
      f.closes.push(c);
      return c;
    },
  };
  return f;
}

/** What the stand-in for the never-flip guard's builder was given, and what each guard it built was asked, in order (step 9d-iii). */
export interface FakeFlip {
  builds: Parameters<NonNullable<CoreDeps['createFlipGuard']>>[0][];
  /** The tickers given to each guard's `afterFill`, and how many times `recheckAll` and `stop` were called. */
  afterFills: string[];
  rechecks: number;
  stops: number;
  /** Called at each `stop`, first (a test records the order against other stops). */
  onStop?: () => void;
  /** Makes the builder throw, or a call to the guard throw (with a ticker in its message). */
  throwOnBuild: boolean;
  throwOnCall: boolean;
  throwOnStop: boolean;
  create: NonNullable<CoreDeps['createFlipGuard']>;
}

export function makeFakeFlip(): FakeFlip {
  const f: FakeFlip = {
    builds: [],
    afterFills: [],
    rechecks: 0,
    stops: 0,
    throwOnBuild: false,
    throwOnCall: false,
    throwOnStop: false,
    create: (o) => {
      if (f.throwOnBuild) throw new Error('no guard for KXSECRET-1');
      f.builds.push(o);
      return {
        afterFill: (ticker) => {
          f.afterFills.push(ticker);
          if (f.throwOnCall) throw new Error('afterFill failed for KXSECRET-1');
        },
        recheckAll: () => {
          f.rechecks += 1;
          if (f.throwOnCall) throw new Error('recheckAll failed for KXSECRET-1');
        },
        stop: () => {
          f.onStop?.();
          f.stops += 1;
          if (f.throwOnStop) throw new Error('stop failed for KXSECRET-1');
        },
      };
    },
  };
  return f;
}

export function makeFakeGateway(): FakeGateway {
  const f: FakeGateway = {
    builds: [],
    gateways: [],
    stops: 0,
    throwOnBuild: false,
    throwOnStop: false,
    lookUpOpens: 0,
    lookUpOpenImpl: async () => undefined,
    create: (o) => {
      if (f.throwOnBuild) throw new Error('no gateway for KXSECRET-1');
      f.builds.push(o);
      const g: Gateway = {
        place: async () => ({ kind: 'refused', reason: 'stopped' }) as never,
        cancel: async () => ({ kind: 'refused', reason: 'stopped' }) as never,
        amend: async () => ({ kind: 'refused', reason: 'stopped' }),
        lookUpOpen: () => {
          f.lookUpOpens += 1;
          return f.lookUpOpenImpl();
        },
        lookUp: () => undefined,
        stop: () => {
          f.onStop?.();
          f.stops += 1;
          if (f.throwOnStop) throw new Error('stop failed for KXSECRET-1');
        },
      };
      f.gateways.push(g);
      return g;
    },
  };
  return f;
}

/** What the stand-ins for the kill switch's sweep were given and asked, in order (step 9d-ii). */
export interface FakeSweepState {
  starts: number;
  stops: number;
  nudges: number;
  halts: number;
  /** What `sweeping()` and `current()` answer; a test sets them. */
  sweeping: boolean;
  current: Promise<void> | undefined;
  /** Called by `nudge`, after it is counted (a test makes a round appear, as the real nudge does). */
  onNudge?: () => void;
  throwOnStart: boolean;
  throwOnStop: boolean;
  throwOnNudge: boolean;
  throwOnHalt: boolean;
}
export interface FakeSweep {
  builds: Parameters<NonNullable<CoreDeps['createSweep']>>[0][];
  sweeps: FakeSweepState[];
  /** Makes the builder throw (with a ticker in its message). */
  throwOnBuild: boolean;
  /** Called at each `start` and `stop`, first (a test records the order against other stops). */
  onCall?: (call: 'start' | 'stop' | 'nudge' | 'halt') => void;
  create: NonNullable<CoreDeps['createSweep']>;
}

export function makeFakeSweep(): FakeSweep {
  const f: FakeSweep = {
    builds: [],
    sweeps: [],
    throwOnBuild: false,
    create: (o) => {
      if (f.throwOnBuild) throw new Error('no sweep for KXSECRET-1');
      f.builds.push(o);
      const s: FakeSweepState = {
        starts: 0,
        stops: 0,
        nudges: 0,
        halts: 0,
        sweeping: false,
        current: undefined,
        throwOnStart: false,
        throwOnStop: false,
        throwOnNudge: false,
        throwOnHalt: false,
      };
      f.sweeps.push(s);
      return {
        start: () => {
          f.onCall?.('start');
          s.starts += 1;
          if (s.throwOnStart) throw new Error('start failed for KXSECRET-1');
        },
        nudge: () => {
          f.onCall?.('nudge');
          s.nudges += 1;
          if (s.throwOnNudge) throw new Error('nudge failed for KXSECRET-1');
          s.onNudge?.();
        },
        halt: () => {
          f.onCall?.('halt');
          s.halts += 1;
          if (s.throwOnHalt) throw new Error('halt failed for KXSECRET-1');
        },
        sweeping: () => s.sweeping,
        current: () => s.current,
        stop: () => {
          f.onCall?.('stop');
          s.stops += 1;
          if (s.throwOnStop) throw new Error('stop failed for KXSECRET-1');
        },
      };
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
